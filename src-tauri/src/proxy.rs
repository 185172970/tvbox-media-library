use std::collections::HashMap;
use std::sync::{Arc, RwLock};
use std::time::Duration;

use axum::body::Body;
use axum::extract::{Query, State};
use axum::http::{HeaderMap, HeaderName, HeaderValue, Method, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::Router;
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use ring::{hmac, rand::{SecureRandom, SystemRandom}};
use regex::Regex;
use serde::Deserialize;
use tokio::net::TcpListener;
use url::Url;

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
}

#[derive(Deserialize)]
struct ProxyQuery {
    url: String,
    #[serde(rename = "ref")]
    referer: Option<String>,
    sig: String,
}

pub fn match_header_rules(target_url: &str, rules: &[HeaderRule]) -> HashMap<String, String> {
    let host = match Url::parse(target_url).ok().and_then(|u| u.host_str().map(|s| s.to_string())) {
        Some(h) => h,
        None => return HashMap::new(),
    };
    let mut merged = HashMap::new();
    for rule in rules {
        let pattern = rule.host.trim();
        if pattern.is_empty() {
            continue;
        }
        let escaped = regex::escape(pattern).replace(r"\*", ".*");
        if let Ok(re) = Regex::new(&format!("(?i)^{}$", escaped)) {
            if re.is_match(&host) {
                for (k, v) in &rule.header {
                    merged.insert(k.clone(), v.clone());
                }
            }
        }
    }
    merged
}

fn cors_headers(mut builder: axum::http::response::Builder) -> axum::http::response::Builder {
    builder = builder
        .header("Access-Control-Allow-Origin", "*")
        .header("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS")
        .header("Access-Control-Allow-Headers", "*")
        .header(
            "Access-Control-Expose-Headers",
            "Content-Length, Content-Range, Accept-Ranges, Content-Type",
        );
    builder
}

pub type SigningKey = Arc<hmac::Key>;

pub fn new_signing_key() -> std::io::Result<SigningKey> {
    let mut secret = [0u8; 32];
    SystemRandom::new().fill(&mut secret)
        .map_err(|_| std::io::Error::other("无法初始化本机代理签名"))?;
    Ok(Arc::new(hmac::Key::new(hmac::HMAC_SHA256, &secret)))
}

fn signature_input(url: &str, referer: Option<&str>) -> Vec<u8> {
    serde_json::to_vec(&(url, referer.filter(|r| !r.is_empty()))).expect("serializable strings")
}

fn parse_target(target: &str) -> Option<Url> {
    let url = Url::parse(target).ok()?;
    (matches!(url.scheme(), "http" | "https")
        && url.host_str().is_some() && url.username().is_empty() && url.password().is_none())
        .then_some(url)
}

pub fn sign_media_link(port: u16, key: &SigningKey, target: &str, referer: Option<&str>) -> Option<String> {
    if port == 0 { return None; }
    parse_target(target)?;
    Some(make_proxy_link(port, key, target, referer))
}

fn make_proxy_link(port: u16, key: &SigningKey, target: &str, referer: Option<&str>) -> String {
    let mut url = Url::parse(&format!("http://127.0.0.1:{}/proxy", port))
        .expect("valid local proxy url");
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

fn resolve_abs(base: &Url, raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.starts_with("data:") || trimmed.starts_with("blob:") {
        return None;
    }
    if trimmed.starts_with("http://") || trimmed.starts_with("https://") {
        return Some(trimmed.to_string());
    }
    base.join(trimmed).ok().filter(|u| parse_target(u.as_str()).is_some()).map(|u| u.to_string())
}

fn rewrite_m3u8(body: &str, base_url: &str, port: u16, key: &SigningKey, referer: Option<&str>) -> String {
    let base = match Url::parse(base_url) {
        Ok(u) => u,
        Err(_) => return body.to_string(),
    };
    let uri_attr_re = Regex::new(r#"URI="([^"]+)""#).expect("valid regex");
    let mut out = String::with_capacity(body.len() + 256);

    for line in body.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            out.push('\n');
            continue;
        }
        if trimmed.starts_with('#') {
            if trimmed.contains("URI=\"") {
                let replaced = uri_attr_re.replace_all(line, |caps: &regex::Captures| {
                    let raw = &caps[1];
                    match resolve_abs(&base, raw) {
                        Some(abs) => format!("URI=\"{}\"", make_proxy_link(port, key, &abs, referer)),
                        None => caps[0].to_string(),
                    }
                });
                out.push_str(&replaced);
            } else {
                out.push_str(line);
            }
            out.push('\n');
            continue;
        }

        if let Some(abs) = resolve_abs(&base, trimmed) {
            out.push_str(&make_proxy_link(port, key, &abs, referer));
        } else {
            out.push_str(line);
        }
        out.push('\n');
    }

    out
}

async fn handle_options() -> Response {
    cors_headers(Response::builder())
        .status(StatusCode::NO_CONTENT)
        .body(Body::empty())
        .unwrap_or_else(|_| StatusCode::NO_CONTENT.into_response())
}

async fn handle_proxy(
    State(state): State<ProxyState>,
    method: Method,
    req_headers: HeaderMap,
    Query(query): Query<ProxyQuery>,
) -> Response {
    let sig = URL_SAFE_NO_PAD.decode(&query.sig).unwrap_or_default();
    if hmac::verify(state.signing_key.as_ref(), &signature_input(&query.url, query.referer.as_deref()), &sig).is_err() {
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
            outbound.insert(name, val);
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
    let resp = loop {
        let headers = if target.origin() == initial_target.origin() {
            outbound.clone()
        } else {
            // Keep the transport headers but never send source credentials to a new origin.
            let mut safe = HeaderMap::new();
            safe.insert("user-agent", HeaderValue::from_static(DEFAULT_UA));
            if let Some(range) = req_headers.get("range") { safe.insert("range", range.clone()); }
            safe
        };
        let response = match state.client.request(req_method.clone(), target.clone()).headers(headers).send().await {
            Ok(response) => response,
            Err(_) => return cors_headers(Response::builder())
                .status(StatusCode::BAD_GATEWAY)
                .body(Body::from("Upstream connection failed"))
                .unwrap_or_else(|_| StatusCode::BAD_GATEWAY.into_response()),
        };
        if !matches!(response.status().as_u16(), 301 | 302 | 303 | 307 | 308) { break response; }
        let next = response.headers().get("location").and_then(|v| v.to_str().ok())
            .and_then(|loc| target.join(loc).ok())
            .and_then(|u| parse_target(u.as_str()));
        let Some(next) = next.filter(|u| redirects < 10 && !(target.scheme() == "https" && u.scheme() == "http")) else {
            return (StatusCode::BAD_GATEWAY, "Invalid upstream redirect").into_response();
        };
        redirects += 1;
        target = next;
    };

    let status = StatusCode::from_u16(resp.status().as_u16()).unwrap_or(StatusCode::OK);
    let final_url = resp.url().to_string();
    let content_type = resp
        .headers()
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_string();

    let url_looks_m3u8 = final_url.to_ascii_lowercase().contains(".m3u8")
        || initial_target.as_str().to_ascii_lowercase().contains(".m3u8");
    let ct_looks_m3u8 = content_type.to_ascii_lowercase().contains("mpegurl");

    if method != Method::HEAD && status.is_success() && (url_looks_m3u8 || ct_looks_m3u8) {
        match resp.bytes().await {
            Ok(bytes) => {
                if bytes.starts_with(b"#EXTM3U") || ct_looks_m3u8 {
                    let text = String::from_utf8_lossy(&bytes);
                    let rewritten =
                        rewrite_m3u8(&text, &final_url, state.port, &state.signing_key, query.referer.as_deref());
                    return cors_headers(Response::builder())
                        .status(status)
                        .header("Content-Type", "application/vnd.apple.mpegurl; charset=utf-8")
                        .header("Cache-Control", "no-store")
                        .body(Body::from(rewritten))
                        .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response());
                }
                let mut builder = cors_headers(Response::builder()).status(status);
                if !content_type.is_empty() {
                    builder = builder.header("Content-Type", content_type);
                }
                return builder
                    .body(Body::from(bytes))
                    .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response());
            }
            Err(_) => {
                return cors_headers(Response::builder())
                    .status(StatusCode::BAD_GATEWAY)
                    .body(Body::from("Failed reading playlist"))
                    .unwrap_or_else(|_| StatusCode::BAD_GATEWAY.into_response());
            }
        }
    }

    let mut builder = cors_headers(Response::builder()).status(status);
    for key in ["content-type", "content-length", "content-range", "accept-ranges"] {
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

    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(10))
        .read_timeout(Duration::from_secs(25))
        .build()
        .map_err(|e| e.to_string())?;
    let state = ProxyState {
        port,
        client,
        signing_key,
        rules,
    };

    let app = Router::new()
        .route(
            "/proxy",
            get(handle_proxy).head(handle_proxy).options(handle_options),
        )
        .with_state(state);

    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });

    Ok(port)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn wildcard_header_matching_works() {
        let mut h = HashMap::new();
        h.insert("Referer".to_string(), "https://origin.example.com/".to_string());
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
            "https://vid.example.com/path/index.m3u8",
            9999,
            &new_signing_key().unwrap(),
            Some("https://vid.example.com/"),
        );
        assert!(out.contains("http://127.0.0.1:9999/proxy?url=https%3A%2F%2Fvid.example.com%2Fpath%2Fkey.bin"));
        assert!(out.contains("http://127.0.0.1:9999/proxy?url=https%3A%2F%2Fvid.example.com%2Fpath%2Fseg001.ts"));
        assert!(out.contains("http://127.0.0.1:9999/proxy?url=https%3A%2F%2Fcdn.example.com%2Fseg002.ts"));
    }
}

