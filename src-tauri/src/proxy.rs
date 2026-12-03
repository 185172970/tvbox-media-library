use std::collections::HashMap;
use std::sync::{Arc, RwLock};
use std::time::Duration;

use axum::body::Body;
use axum::extract::{Query, State};
use axum::http::{HeaderMap, HeaderName, HeaderValue, Method, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::Router;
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
    pub client: reqwest::Client,
    pub rules: Arc<RwLock<Vec<HeaderRule>>>,
}

#[derive(Deserialize)]
struct ProxyQuery {
    url: String,
    #[serde(rename = "ref")]
    referer: Option<String>,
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

fn make_proxy_link(port: u16, target: &str, referer: Option<&str>) -> String {
    let mut url = Url::parse(&format!("http://127.0.0.1:{}/proxy", port))
        .expect("valid local proxy url");
    {
        let mut pairs = url.query_pairs_mut();
        pairs.append_pair("url", target);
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
    base.join(trimmed).ok().map(|u| u.to_string())
}

fn rewrite_m3u8(body: &str, base_url: &str, port: u16, referer: Option<&str>) -> String {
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
                        Some(abs) => format!("URI=\"{}\"", make_proxy_link(port, &abs, referer)),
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
            out.push_str(&make_proxy_link(port, &abs, referer));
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
    let target = query.url.trim().to_string();
    if !target.starts_with("http://") && !target.starts_with("https://") {
        return (StatusCode::BAD_REQUEST, "Invalid target url").into_response();
    }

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
        match_header_rules(&target, &guard)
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

    let resp = match state
        .client
        .request(req_method, &target)
        .headers(outbound)
        .timeout(Duration::from_secs(25))
        .send()
        .await
    {
        Ok(r) => r,
        Err(err) => {
            return cors_headers(Response::builder())
                .status(StatusCode::BAD_GATEWAY)
                .body(Body::from(format!("Upstream error: {}", err)))
                .unwrap_or_else(|_| StatusCode::BAD_GATEWAY.into_response());
        }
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
        || target.to_ascii_lowercase().contains(".m3u8");
    let ct_looks_m3u8 = content_type.to_ascii_lowercase().contains("mpegurl");

    if method != Method::HEAD && status.is_success() && (url_looks_m3u8 || ct_looks_m3u8) {
        match resp.bytes().await {
            Ok(bytes) => {
                if bytes.starts_with(b"#EXTM3U") || ct_looks_m3u8 {
                    let text = String::from_utf8_lossy(&bytes);
                    let rewritten =
                        rewrite_m3u8(&text, &final_url, state.port, query.referer.as_deref());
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
            Err(err) => {
                return cors_headers(Response::builder())
                    .status(StatusCode::BAD_GATEWAY)
                    .body(Body::from(format!("Failed reading playlist: {}", err)))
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
    client: reqwest::Client,
    rules: Arc<RwLock<Vec<HeaderRule>>>,
) -> Result<u16, String> {
    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .map_err(|e| format!("无法绑定本机流媒体代理端口：{}", e))?;
    let port = listener
        .local_addr()
        .map_err(|e| format!("无法读取代理端口：{}", e))?
        .port();

    let state = ProxyState {
        port,
        client,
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
            Some("https://vid.example.com/"),
        );
        assert!(out.contains("http://127.0.0.1:9999/proxy?url=https%3A%2F%2Fvid.example.com%2Fpath%2Fkey.bin"));
        assert!(out.contains("http://127.0.0.1:9999/proxy?url=https%3A%2F%2Fvid.example.com%2Fpath%2Fseg001.ts"));
        assert!(out.contains("http://127.0.0.1:9999/proxy?url=https%3A%2F%2Fcdn.example.com%2Fseg002.ts"));
    }
}

