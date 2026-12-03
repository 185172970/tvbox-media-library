use std::collections::HashMap;
use std::net::{IpAddr, SocketAddr};
use std::sync::{Arc, LazyLock, RwLock};
use std::time::Duration;

use axum::body::Body;
use axum::extract::{Query, Request, State};
use axum::http::{HeaderMap, HeaderName, HeaderValue, Method, StatusCode};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::Router;
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use regex::Regex;
use ring::{
    hmac,
    rand::{SecureRandom, SystemRandom},
};
use serde::Deserialize;
use tokio::net::{lookup_host, TcpListener};
use tokio::sync::Semaphore;
use url::{Host, Url};

const MAX_PLAYLIST_BYTES: usize = 4 * 1024 * 1024;
const MAX_REWRITTEN_BYTES: usize = 16 * 1024 * 1024;
const MAX_URL_BYTES: usize = 8192;

pub const DEFAULT_UA: &str =
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";

#[derive(Debug, Clone, Deserialize, Default)]
pub struct HeaderRule {
    pub host: String,
    #[serde(default)]
    pub header: HashMap<String, String>,
}

#[derive(Clone)]
pub struct ProxyState {
    pub port: u16,
    signing_key: Arc<hmac::Key>,
    pub client: reqwest::Client,
    pub rules: Arc<RwLock<Vec<HeaderRule>>>,
    playlists: Arc<Semaphore>,
}

#[derive(Deserialize)]
struct ProxyQuery {
    url: String,
    #[serde(rename = "ref")]
    referer: Option<String>,
    sig: String,
}

pub fn match_header_rules(target_url: &str, rules: &[HeaderRule]) -> HashMap<String, String> {
    let Ok(url) = Url::parse(target_url) else {
        return HashMap::new();
    };
    let Some(host) = url.host_str() else {
        return HashMap::new();
    };
    let authority = url.port().map(|port| format!("{host}:{port}"));
    let mut merged = HashMap::new();
    for rule in rules {
        let pattern = rule.host.trim();
        if pattern.is_empty() || pattern.len() > 1024 {
            continue;
        }
        let host = if pattern.contains(':') {
            authority.as_deref().unwrap_or(host)
        } else {
            host
        };
        if matches_host(&host.to_ascii_lowercase(), &pattern.to_ascii_lowercase()) {
            merged.extend(rule.header.iter().map(|(k, v)| (k.clone(), v.clone())));
        }
    }
    merged
}

fn matches_host(host: &str, pattern: &str) -> bool {
    let Some((prefix, rest)) = pattern.split_once('*') else {
        return host == pattern;
    };
    let (middle, suffix) = rest.rsplit_once('*').unwrap_or(("", rest));
    let Some(mut host) = host
        .strip_prefix(prefix)
        .and_then(|h| h.strip_suffix(suffix))
    else {
        return false;
    };
    for literal in middle.split('*').filter(|part| !part.is_empty()) {
        let Some((_, remaining)) = host.split_once(literal) else {
            return false;
        };
        host = remaining;
    }
    true
}

fn allowed_origin(origin: &str) -> bool {
    matches!(
        origin,
        "tauri://localhost" | "http://tauri.localhost" | "https://tauri.localhost"
    ) || (cfg!(debug_assertions)
        && matches!(origin, "http://localhost:1420" | "http://127.0.0.1:1420"))
}

async fn proxy_boundary(State(port): State<u16>, req: Request, next: Next) -> Response {
    let host = format!("127.0.0.1:{port}");
    if req.headers().get("host").and_then(|v| v.to_str().ok()) != Some(host.as_str()) {
        return StatusCode::FORBIDDEN.into_response();
    }
    let origin = req.headers().get("origin").cloned();
    if origin
        .as_ref()
        .is_some_and(|v| !v.to_str().is_ok_and(allowed_origin))
    {
        return StatusCode::FORBIDDEN.into_response();
    }
    let private_network = req
        .headers()
        .contains_key("access-control-request-private-network");
    let mut response = next.run(req).await;
    let headers = response.headers_mut();
    headers.insert("vary", HeaderValue::from_static("Origin"));
    headers.insert(
        "cache-control",
        HeaderValue::from_static("private, no-store"),
    );
    headers.insert(
        "x-content-type-options",
        HeaderValue::from_static("nosniff"),
    );
    headers.insert("referrer-policy", HeaderValue::from_static("no-referrer"));
    headers.insert(
        "content-security-policy",
        HeaderValue::from_static("default-src 'none'; sandbox"),
    );
    if let Some(origin) = origin {
        headers.insert("access-control-allow-origin", origin);
        headers.insert(
            "access-control-allow-methods",
            HeaderValue::from_static("GET, HEAD, OPTIONS"),
        );
        headers.insert(
            "access-control-allow-headers",
            HeaderValue::from_static("Range"),
        );
        headers.insert(
            "access-control-expose-headers",
            HeaderValue::from_static("Content-Length, Content-Range, Accept-Ranges, Content-Type"),
        );
        if private_network {
            headers.insert(
                "access-control-allow-private-network",
                HeaderValue::from_static("true"),
            );
        }
    }
    response
}

fn is_public_ip(address: IpAddr) -> bool {
    match address.to_canonical() {
        IpAddr::V4(ip) => {
            let [a, b, c, _] = ip.octets();
            !(ip.is_private()
                || ip.is_loopback()
                || ip.is_link_local()
                || ip.is_documentation()
                || a == 0
                || a >= 224
                || (a == 100 && (64..=127).contains(&b))
                || (a == 192 && b == 0 && c == 0)
                || (a == 198 && matches!(b, 18 | 19)))
        }
        IpAddr::V6(ip) => {
            let [a, b, ..] = ip.segments();
            a & 0xe000 == 0x2000
                && a != 0x2002
                && !(a == 0x2001 && (b < 0x0200 || b == 0x0db8))
                && !(a == 0x3fff && b < 0x1000)
        }
    }
}

fn is_fake_ip(address: IpAddr) -> bool {
    matches!(address.to_canonical(), IpAddr::V4(ip) if matches!(ip.octets(), [198, 18 | 19, ..]))
}

#[derive(Deserialize)]
struct DnsAnswer {
    #[serde(rename = "type")]
    kind: u16,
    data: String,
}

#[derive(Deserialize)]
struct DnsResponse {
    #[serde(rename = "Status")]
    status: u16,
    #[serde(rename = "Answer", default)]
    answers: Vec<DnsAnswer>,
}

static FALLBACK_DNS: LazyLock<Result<reqwest::Client, reqwest::Error>> = LazyLock::new(|| {
    // Bootstrap at a known resolver address so the system's Fake-IP result cannot affect this query.
    let addresses = [
        SocketAddr::from(([1, 1, 1, 1], 443)),
        SocketAddr::from(([1, 0, 0, 1], 443)),
    ];
    reqwest::Client::builder()
        .no_proxy()
        .resolve_to_addrs("cloudflare-dns.com", &addresses)
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(4))
        .build()
});

fn public_dns_answers(body: &[u8], kind: u16) -> Vec<SocketAddr> {
    let Ok(result) = serde_json::from_slice::<DnsResponse>(body) else {
        return Vec::new();
    };
    if result.status != 0 {
        return Vec::new();
    }
    result
        .answers
        .into_iter()
        .filter(|answer| answer.kind == kind)
        .filter_map(|answer| answer.data.parse::<IpAddr>().ok())
        .filter(|address| is_public_ip(*address))
        .map(|address| SocketAddr::new(address, 0))
        .collect()
}

async fn resolve_public_dns(name: &str, record: &str, kind: u16) -> Vec<SocketAddr> {
    let Ok(client) = FALLBACK_DNS.as_ref() else {
        return Vec::new();
    };
    let Ok(response) = client
        .get("https://cloudflare-dns.com/dns-query")
        .query(&[("name", name), ("type", record)])
        .header("accept", "application/dns-json")
        .send()
        .await
        .and_then(reqwest::Response::error_for_status)
    else {
        return Vec::new();
    };
    let Ok(body) = read_limited(response, 64 * 1024, false).await else {
        return Vec::new();
    };
    public_dns_answers(&body, kind)
}

struct PublicDns;

impl reqwest::dns::Resolve for PublicDns {
    fn resolve(&self, name: reqwest::dns::Name) -> reqwest::dns::Resolving {
        Box::pin(async move {
            let system: Vec<_> = lookup_host((name.as_str(), 0)).await?.collect();
            let mut addresses: Vec<_> = system
                .iter()
                .copied()
                .filter(|address| is_public_ip(address.ip()))
                .collect();
            // Only the benchmarking range used by Fake-IP DNS triggers the public fallback.
            // The media connection uses the vetted public answer, never a synthetic address.
            if addresses.is_empty()
                && !system.is_empty()
                && system.iter().all(|address| is_fake_ip(address.ip()))
            {
                let (ipv4, ipv6) = tokio::join!(
                    resolve_public_dns(name.as_str(), "A", 1),
                    resolve_public_dns(name.as_str(), "AAAA", 28),
                );
                addresses.extend(ipv4);
                addresses.extend(ipv6);
            }
            if addresses.is_empty() {
                return Err(std::io::Error::other("Upstream has no public address").into());
            }
            Ok(Box::new(addresses.into_iter()) as reqwest::dns::Addrs)
        })
    }
}

pub type SigningKey = Arc<hmac::Key>;

pub fn new_signing_key() -> std::io::Result<SigningKey> {
    let mut secret = [0u8; 32];
    SystemRandom::new()
        .fill(&mut secret)
        .map_err(|_| std::io::Error::other("无法初始化本机代理签名"))?;
    Ok(Arc::new(hmac::Key::new(hmac::HMAC_SHA256, &secret)))
}

fn signature_input(url: &str, referer: Option<&str>) -> Vec<u8> {
    serde_json::to_vec(&(url, referer.filter(|r| !r.is_empty()))).expect("serializable strings")
}

fn parse_target(target: &str) -> Option<Url> {
    if target.len() > MAX_URL_BYTES {
        return None;
    }
    let url = Url::parse(target).ok()?;
    if !matches!(url.scheme(), "http" | "https")
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return None;
    }
    let public = match url.host()? {
        Host::Ipv4(ip) => is_public_ip(ip.into()),
        Host::Ipv6(ip) => is_public_ip(ip.into()),
        Host::Domain(host) => {
            let host = host.trim_end_matches('.');
            host.contains('.')
                && host != "localhost"
                && !host.ends_with(".localhost")
                && !host.ends_with(".local")
        }
    };
    public.then_some(url)
}

pub fn sign_media_link(
    port: u16,
    key: &SigningKey,
    target: &str,
    referer: Option<&str>,
) -> Option<String> {
    if port == 0 || referer.is_some_and(|value| value.len() > MAX_URL_BYTES) {
        return None;
    }
    parse_target(target)?;
    Some(make_proxy_link(port, key, target, referer))
}

fn make_proxy_link(port: u16, key: &SigningKey, target: &str, referer: Option<&str>) -> String {
    let mut url =
        Url::parse(&format!("http://127.0.0.1:{}/proxy", port)).expect("valid local proxy url");
    {
        let mut pairs = url.query_pairs_mut();
        pairs.append_pair("url", target);
        let sig = hmac::sign(key.as_ref(), &signature_input(target, referer));
        pairs.append_pair("sig", &URL_SAFE_NO_PAD.encode(sig.as_ref()));
        if let Some(r) = referer {
            if !r.is_empty() {
                pairs.append_pair("ref", r);
            }
        }
    }
    url.to_string()
}

fn playlist_link(
    base: &Url,
    raw: &str,
    port: u16,
    key: &SigningKey,
    referer: Option<&str>,
) -> String {
    let Some(url) = base
        .join(raw.trim())
        .ok()
        .and_then(|url| parse_target(url.as_str()))
    else {
        return "about:blank".to_string();
    };
    let referer = referer.filter(|_| url.origin() == base.origin());
    make_proxy_link(port, key, url.as_str(), referer)
}

fn rewrite_m3u8(
    body: &str,
    base: &Url,
    port: u16,
    key: &SigningKey,
    referer: Option<&str>,
) -> Option<String> {
    static URI_ATTRIBUTE: std::sync::LazyLock<Regex> =
        std::sync::LazyLock::new(|| Regex::new(r#"\bURI="([^"]+)""#).expect("valid regex"));
    let mut out = String::with_capacity(body.len());

    for line in body.lines() {
        if line.len() > MAX_URL_BYTES * 2 {
            return None;
        }
        let trimmed = line.trim();
        if trimmed.starts_with('#') {
            let rewritten = URI_ATTRIBUTE.replace_all(line, |caps: &regex::Captures| {
                format!(
                    "URI=\"{}\"",
                    playlist_link(base, &caps[1], port, key, referer)
                )
            });
            out.push_str(&rewritten);
        } else if !trimmed.is_empty() {
            out.push_str(&playlist_link(base, trimmed, port, key, referer));
        }
        out.push('\n');
        if out.len() > MAX_REWRITTEN_BYTES {
            return None;
        }
    }
    Some(out)
}

pub async fn read_limited(
    mut response: reqwest::Response,
    limit: usize,
    truncate: bool,
) -> Result<Vec<u8>, String> {
    let mut body = Vec::new();
    if limit == 0 {
        return Ok(body);
    }
    if !truncate
        && response
            .content_length()
            .is_some_and(|length| length > limit as u64)
    {
        return Err(format!("响应超过 {} 字节上限", limit));
    }
    while let Some(chunk) = response.chunk().await.map_err(|err| err.to_string())? {
        let remaining = limit - body.len();
        if !truncate && chunk.len() > remaining {
            return Err(format!("响应超过 {} 字节上限", limit));
        }
        body.extend_from_slice(&chunk[..chunk.len().min(remaining)]);
        if truncate && body.len() == limit {
            break;
        }
    }
    Ok(body)
}

async fn handle_proxy(
    State(state): State<ProxyState>,
    method: Method,
    req_headers: HeaderMap,
    Query(query): Query<ProxyQuery>,
) -> Response {
    if query.sig.len() != 43
        || query
            .referer
            .as_ref()
            .is_some_and(|value| value.len() > MAX_URL_BYTES)
    {
        return StatusCode::FORBIDDEN.into_response();
    }
    let sig = URL_SAFE_NO_PAD.decode(&query.sig).unwrap_or_default();
    if hmac::verify(
        state.signing_key.as_ref(),
        &signature_input(&query.url, query.referer.as_deref()),
        &sig,
    )
    .is_err()
    {
        return (StatusCode::FORBIDDEN, "Invalid media link signature").into_response();
    }
    let Some(initial_target) = parse_target(&query.url) else {
        return (StatusCode::BAD_REQUEST, "Invalid target url").into_response();
    };

    let mut outbound = HeaderMap::new();
    outbound.insert(
        HeaderName::from_static("user-agent"),
        HeaderValue::from_static(DEFAULT_UA),
    );
    outbound.insert(
        HeaderName::from_static("accept"),
        HeaderValue::from_static("*/*"),
    );

    if let Some(ref r) = query.referer {
        if let Ok(val) = HeaderValue::from_str(r) {
            outbound.insert(HeaderName::from_static("referer"), val);
        }
    }

    let matched = {
        let guard = state.rules.read().unwrap_or_else(|e| e.into_inner());
        match_header_rules(initial_target.as_str(), &guard)
    };
    for (k, v) in matched {
        if let (Ok(name), Ok(val)) = (
            HeaderName::from_bytes(k.as_bytes()),
            HeaderValue::from_str(&v),
        ) {
            if !matches!(
                name.as_str(),
                "host"
                    | "connection"
                    | "content-length"
                    | "transfer-encoding"
                    | "upgrade"
                    | "te"
                    | "trailer"
                    | "keep-alive"
                    | "expect"
            ) && !name.as_str().starts_with("proxy-")
            {
                outbound.insert(name, val);
            }
        }
    }

    if let Some(range) = req_headers.get("range") {
        outbound.insert(HeaderName::from_static("range"), range.clone());
    }

    let req_method = if method == Method::HEAD {
        reqwest::Method::HEAD
    } else {
        reqwest::Method::GET
    };

    let mut target = initial_target.clone();
    let mut redirects = 0;
    let mut same_origin = true;
    let resp = loop {
        let headers = if same_origin {
            outbound.clone()
        } else {
            // Keep the transport headers but never send source credentials to a new origin.
            let mut safe = HeaderMap::new();
            safe.insert("user-agent", HeaderValue::from_static(DEFAULT_UA));
            if let Some(range) = req_headers.get("range") {
                safe.insert("range", range.clone());
            }
            safe
        };
        let response = match state
            .client
            .request(req_method.clone(), target.clone())
            .headers(headers)
            .send()
            .await
        {
            Ok(response) => response,
            Err(_) => {
                return (StatusCode::BAD_GATEWAY, "Upstream connection failed").into_response()
            }
        };
        if !matches!(response.status().as_u16(), 301 | 302 | 303 | 307 | 308) {
            break response;
        }
        let next = response
            .headers()
            .get("location")
            .and_then(|v| v.to_str().ok())
            .and_then(|loc| target.join(loc).ok())
            .and_then(|u| parse_target(u.as_str()));
        let Some(next) = next
            .filter(|u| redirects < 10 && !(target.scheme() == "https" && u.scheme() == "http"))
        else {
            return (StatusCode::BAD_GATEWAY, "Invalid upstream redirect").into_response();
        };
        redirects += 1;
        same_origin &= next.origin() == initial_target.origin();
        target = next;
    };

    let status = StatusCode::from_u16(resp.status().as_u16()).unwrap_or(StatusCode::OK);
    let final_url = resp.url().clone();
    let content_type = resp
        .headers()
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_string();

    let url_looks_m3u8 = final_url.path().to_ascii_lowercase().ends_with(".m3u8")
        || initial_target
            .path()
            .to_ascii_lowercase()
            .ends_with(".m3u8");
    let ct_looks_m3u8 = content_type.to_ascii_lowercase().contains("mpegurl");

    if method != Method::HEAD && status.is_success() && (url_looks_m3u8 || ct_looks_m3u8) {
        let Ok(_permit) = state.playlists.try_acquire() else {
            return StatusCode::SERVICE_UNAVAILABLE.into_response();
        };
        let Ok(Ok(bytes)) = tokio::time::timeout(
            Duration::from_secs(30),
            read_limited(resp, MAX_PLAYLIST_BYTES, false),
        )
        .await
        else {
            return (StatusCode::BAD_GATEWAY, "Failed reading playlist").into_response();
        };
        let bytes_without_bom = bytes.strip_prefix(b"\xef\xbb\xbf").unwrap_or(&bytes);
        if bytes_without_bom.starts_with(b"#EXTM3U") || ct_looks_m3u8 {
            let referer = query.referer.as_deref().filter(|_| same_origin);
            let text = String::from_utf8_lossy(bytes_without_bom);
            let Some(rewritten) =
                rewrite_m3u8(&text, &final_url, state.port, &state.signing_key, referer)
            else {
                return (StatusCode::BAD_GATEWAY, "Playlist is too large").into_response();
            };
            return (
                status,
                [
                    (
                        "Content-Type",
                        "application/vnd.apple.mpegurl; charset=utf-8",
                    ),
                    ("Cache-Control", "no-store"),
                ],
                rewritten,
            )
                .into_response();
        }
        return Response::builder()
            .status(status)
            .header("Content-Type", content_type)
            .body(Body::from(bytes))
            .unwrap_or_else(|_| StatusCode::BAD_GATEWAY.into_response());
    }

    let mut builder = Response::builder().status(status);
    for key in [
        "content-type",
        "content-length",
        "content-range",
        "accept-ranges",
    ] {
        if let Some(val) = resp.headers().get(key) {
            if let Ok(v) = val.to_str() {
                builder = builder.header(key, v);
            }
        }
    }

    let stream = resp.bytes_stream();
    builder
        .body(Body::from_stream(stream))
        .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response())
}

pub async fn start_proxy_server(
    signing_key: SigningKey,
    rules: Arc<RwLock<Vec<HeaderRule>>>,
) -> Result<u16, String> {
    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .map_err(|e| format!("无法绑定本机流媒体代理端口：{}", e))?;
    let port = listener
        .local_addr()
        .map_err(|e| format!("无法读取代理端口：{}", e))?
        .port();

    let client = proxy_client().build().map_err(|e| e.to_string())?;
    serve_proxy(listener, port, signing_key, rules, client);
    Ok(port)
}

fn proxy_client() -> reqwest::ClientBuilder {
    reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .no_proxy()
        .dns_resolver(Arc::new(PublicDns))
        .connect_timeout(Duration::from_secs(10))
        .read_timeout(Duration::from_secs(25))
}

fn serve_proxy(
    listener: TcpListener,
    port: u16,
    signing_key: SigningKey,
    rules: Arc<RwLock<Vec<HeaderRule>>>,
    client: reqwest::Client,
) {
    let state = ProxyState {
        port,
        client,
        signing_key,
        rules,
        playlists: Arc::new(Semaphore::new(4)),
    };

    let app = Router::new()
        .route(
            "/proxy",
            get(handle_proxy)
                .head(handle_proxy)
                .options(|| async { StatusCode::NO_CONTENT }),
        )
        .with_state(state)
        .layer(middleware::from_fn_with_state(port, proxy_boundary));

    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_nonpublic_media_addresses() {
        assert!(parse_target("https://media.example.com/playlist.m3u8").is_some());
        for address in [
            "http://localhost/playlist.m3u8",
            "http://127.0.0.1/playlist.m3u8",
            "http://[::ffff:127.0.0.1]/playlist.m3u8",
            "http://192.168.1.2/playlist.m3u8",
            "http://169.254.1.2/playlist.m3u8",
            "http://[fc00::1]/playlist.m3u8",
            "file:///playlist.m3u8",
        ] {
            assert!(parse_target(address).is_none(), "{address}");
        }
    }

    #[test]
    fn filters_private_and_synthetic_addresses_from_fallback_dns() {
        let body = br#"{"Status":0,"Answer":[
            {"type":1,"data":"192.168.1.2"},
            {"type":1,"data":"198.18.4.151"},
            {"type":5,"data":"example.com."},
            {"type":1,"data":"1.2.3.4"}
        ]}"#;
        assert_eq!(
            public_dns_answers(body, 1),
            vec![SocketAddr::from(([1, 2, 3, 4], 0))]
        );
        assert!(public_dns_answers(body, 28).is_empty());
        assert!(is_fake_ip("198.18.4.151".parse().unwrap()));
        assert!(!is_fake_ip("192.168.1.2".parse().unwrap()));
    }

    #[tokio::test]
    async fn applies_origin_and_signature_checks_before_upstream() {
        let key = new_signing_key().unwrap();
        let port = start_proxy_server(key, Arc::new(RwLock::new(Vec::new())))
            .await
            .unwrap();
        let url =
            format!("http://127.0.0.1:{port}/proxy?url=https://media.example.com&sig=invalid");
        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        let response = client
            .get(&url)
            .header("Origin", "tauri://localhost")
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::FORBIDDEN);
        assert_eq!(
            response.headers()["access-control-allow-origin"],
            "tauri://localhost"
        );

        let response = client
            .request(Method::OPTIONS, url)
            .header("Origin", "https://website.example")
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::FORBIDDEN);
        assert!(!response
            .headers()
            .contains_key("access-control-allow-origin"));
    }

    #[tokio::test]
    async fn active_stream_survives_more_than_25_seconds() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        let upstream = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let upstream_address = upstream.local_addr().unwrap();
        tokio::spawn(async move {
            let (mut socket, _) = upstream.accept().await.unwrap();
            let mut headers = Vec::new();
            while !headers.ends_with(b"\r\n\r\n") {
                headers.push(socket.read_u8().await.unwrap());
            }
            socket
                .write_all(
                    b"HTTP/1.1 200 OK\r\nContent-Type: video/mp4\r\nContent-Length: 4\r\n\r\na",
                )
                .await
                .unwrap();
            for byte in [b'b', b'c', b'd'] {
                tokio::time::sleep(Duration::from_secs(9)).await;
                socket.write_u8(byte).await.unwrap();
            }
        });

        // Bind the fixture to this test client only. The production resolver still rejects LAN addresses.
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let key = new_signing_key().unwrap();
        let url = sign_media_link(
            port,
            &key,
            &format!(
                "http://media.example.com:{}/sample.mp4",
                upstream_address.port()
            ),
            None,
        )
        .unwrap();
        let client = proxy_client()
            .resolve("media.example.com", upstream_address)
            .build()
            .unwrap();
        serve_proxy(
            listener,
            port,
            key,
            Arc::new(RwLock::new(Vec::new())),
            client,
        );

        let client = reqwest::Client::builder()
            .no_proxy()
            .timeout(Duration::from_secs(40))
            .build()
            .unwrap();
        let response = client.get(url).send().await.unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(response.bytes().await.unwrap().as_ref(), b"abcd");
    }

    #[tokio::test]
    async fn limits_buffered_text_without_changing_probe_truncation() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let app = Router::new().route("/", get(|| async { "abcdefgh" }));
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        let url = format!("http://{address}/");
        assert!(
            read_limited(client.get(&url).send().await.unwrap(), 4, false)
                .await
                .is_err()
        );
        assert_eq!(
            read_limited(client.get(&url).send().await.unwrap(), 4, true)
                .await
                .unwrap(),
            b"abcd"
        );
    }

    #[test]
    fn wildcard_header_matching_works() {
        let mut h = HashMap::new();
        h.insert(
            "Referer".to_string(),
            "https://origin.example.com/".to_string(),
        );
        let rules = vec![HeaderRule {
            host: "*.cdn.example.com".to_string(),
            header: h,
        }];
        let matched = match_header_rules("https://edge1.cdn.example.com/live/1.m3u8", &rules);
        assert_eq!(
            matched.get("Referer").map(String::as_str),
            Some("https://origin.example.com/")
        );
        assert!(match_header_rules("https://other.org/1.m3u8", &rules).is_empty());
    }

    #[test]
    fn rewrites_m3u8_segments_and_keys() {
        let m3u8 = "#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI=\"key.bin\"\nseg001.ts\nhttps://cdn.example.com/seg002.ts\n";
        let out = rewrite_m3u8(
            m3u8,
            &Url::parse("https://vid.example.com/path/index.m3u8").unwrap(),
            9999,
            &new_signing_key().unwrap(),
            Some("https://vid.example.com/"),
        )
        .unwrap();
        assert!(out.contains(
            "http://127.0.0.1:9999/proxy?url=https%3A%2F%2Fvid.example.com%2Fpath%2Fkey.bin"
        ));
        assert!(out.contains(
            "http://127.0.0.1:9999/proxy?url=https%3A%2F%2Fvid.example.com%2Fpath%2Fseg001.ts"
        ));
        assert!(out
            .contains("http://127.0.0.1:9999/proxy?url=https%3A%2F%2Fcdn.example.com%2Fseg002.ts"));
    }
}
