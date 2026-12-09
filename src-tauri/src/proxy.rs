use std::collections::{HashMap, VecDeque};
use std::net::{IpAddr, SocketAddr};
use std::sync::{Arc, LazyLock, Mutex, RwLock};
use std::time::{Duration, Instant};

use axum::body::{Body, Bytes};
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
use tokio::sync::{watch, Semaphore};
use url::{Host, Url};

const MAX_PLAYLIST_BYTES: usize = 4 * 1024 * 1024;
const MAX_REWRITTEN_BYTES: usize = 16 * 1024 * 1024;
const MAX_URL_BYTES: usize = 8192;

const MAX_PREFETCH_AHEAD: usize = 10;
const MAX_PREFETCH_CONCURRENCY: usize = 4;
const MIN_CACHE_BYTES: usize = 16 * 1024 * 1024;
const MAX_CACHE_BYTES: usize = 256 * 1024 * 1024;
const DEFAULT_CACHE_BYTES: usize = 128 * 1024 * 1024;
const MAX_SEGMENT_CACHE_BYTES: usize = 24 * 1024 * 1024;
const MAX_PLAYLIST_HISTORY: usize = 6;
const VOD_SEGMENT_HEURISTIC: usize = 12;

pub const DEFAULT_UA: &str =
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";

#[derive(Debug, Clone, Deserialize, Default)]
pub struct HeaderRule {
    pub host: String,
    #[serde(default)]
    pub header: HashMap<String, String>,
}

fn default_prefetch_ahead() -> usize {
    4
}

fn default_prefetch_concurrency() -> usize {
    3
}

fn default_prefetch_cache_bytes() -> usize {
    DEFAULT_CACHE_BYTES
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PrefetchConfig {
    #[serde(default = "default_prefetch_ahead")]
    pub ahead: usize,
    #[serde(default = "default_prefetch_concurrency")]
    pub concurrency: usize,
    #[serde(default = "default_prefetch_cache_bytes")]
    pub max_cache_bytes: usize,
}

impl Default for PrefetchConfig {
    fn default() -> Self {
        Self {
            ahead: default_prefetch_ahead(),
            concurrency: default_prefetch_concurrency(),
            max_cache_bytes: default_prefetch_cache_bytes(),
        }
    }
}

impl PrefetchConfig {
    fn sanitized(self) -> Self {
        Self {
            ahead: self.ahead.min(MAX_PREFETCH_AHEAD),
            concurrency: self.concurrency.clamp(1, MAX_PREFETCH_CONCURRENCY),
            max_cache_bytes: self.max_cache_bytes.clamp(MIN_CACHE_BYTES, MAX_CACHE_BYTES),
        }
    }
}

type CacheKey = (String, Option<String>);

#[derive(Clone)]
struct CachedSegment {
    bytes: Bytes,
    content_type: String,
}

#[derive(Default)]
struct SegmentLruCache {
    entries: HashMap<CacheKey, (u64, CachedSegment)>,
    total_bytes: usize,
    seq: u64,
}

impl SegmentLruCache {
    fn contains(&self, key: &CacheKey) -> bool {
        self.entries.contains_key(key)
    }

    fn get(&mut self, key: &CacheKey) -> Option<CachedSegment> {
        self.seq = self.seq.wrapping_add(1);
        let seq = self.seq;
        let entry = self.entries.get_mut(key)?;
        entry.0 = seq;
        Some(entry.1.clone())
    }

    fn insert(&mut self, key: CacheKey, seg: CachedSegment, max_bytes: usize) {
        let len = seg.bytes.len();
        if len == 0 || len > MAX_SEGMENT_CACHE_BYTES || len > max_bytes {
            return;
        }
        if let Some((_, existing)) = self.entries.remove(&key) {
            self.total_bytes = self.total_bytes.saturating_sub(existing.bytes.len());
        }
        self.evict_until(max_bytes.saturating_sub(len));
        self.seq = self.seq.wrapping_add(1);
        self.total_bytes += len;
        self.entries.insert(key, (self.seq, seg));
    }

    fn shrink_to(&mut self, max_bytes: usize) {
        self.evict_until(max_bytes);
    }

    fn evict_until(&mut self, target_bytes: usize) {
        while self.total_bytes > target_bytes {
            let Some(oldest_key) = self
                .entries
                .iter()
                .min_by_key(|(_, (seq, _))| *seq)
                .map(|(k, _)| k.clone())
            else {
                break;
            };
            if let Some((_, removed)) = self.entries.remove(&oldest_key) {
                self.total_bytes = self.total_bytes.saturating_sub(removed.bytes.len());
            }
        }
    }
}

#[derive(Default)]
struct PlaylistRegistry {
    next_id: u64,
    order: VecDeque<u64>,
    playlists: HashMap<u64, Vec<CacheKey>>,
    segment_index: HashMap<CacheKey, (u64, usize)>,
}

impl PlaylistRegistry {
    fn register(&mut self, segments: Vec<CacheKey>) -> u64 {
        while self.order.len() >= MAX_PLAYLIST_HISTORY {
            if let Some(evicted_id) = self.order.pop_front() {
                if let Some(old_segs) = self.playlists.remove(&evicted_id) {
                    for seg in old_segs {
                        if self
                            .segment_index
                            .get(&seg)
                            .is_some_and(|(id, _)| *id == evicted_id)
                        {
                            self.segment_index.remove(&seg);
                        }
                    }
                }
            }
        }
        self.next_id = self.next_id.wrapping_add(1).max(1);
        let id = self.next_id;
        for (idx, seg) in segments.iter().enumerate() {
            self.segment_index.insert(seg.clone(), (id, idx));
        }
        self.playlists.insert(id, segments);
        self.order.push_back(id);
        id
    }

    fn lookup(&self, key: &CacheKey) -> Option<(u64, usize)> {
        self.segment_index.get(key).copied()
    }

    fn window(&self, playlist_id: u64, start_idx: usize, count: usize) -> Vec<(usize, CacheKey)> {
        let Some(segs) = self.playlists.get(&playlist_id) else {
            return Vec::new();
        };
        if start_idx >= segs.len() || count == 0 {
            return Vec::new();
        }
        let end = (start_idx + count).min(segs.len());
        (start_idx..end)
            .map(|idx| (idx, segs[idx].clone()))
            .collect()
    }
}

#[derive(Clone)]
enum InFlightState {
    Pending,
    Ready(CachedSegment),
    Failed,
}

struct InFlightEntry {
    rx: watch::Receiver<InFlightState>,
    abort: tokio::task::AbortHandle,
    playlist_id: u64,
    segment_index: usize,
}

struct InFlightGuard {
    manager: Arc<PrefetchManager>,
    key: CacheKey,
    tx: Option<watch::Sender<InFlightState>>,
}

impl InFlightGuard {
    fn finish(mut self, seg: CachedSegment) {
        self.manager.remove_in_flight(&self.key);
        if let Some(tx) = self.tx.take() {
            let _ = tx.send(InFlightState::Ready(seg));
        }
    }
}

impl Drop for InFlightGuard {
    fn drop(&mut self) {
        if let Some(tx) = self.tx.take() {
            self.manager.remove_in_flight(&self.key);
            let _ = tx.send(InFlightState::Failed);
        }
    }
}

pub struct PrefetchManager {
    config: RwLock<PrefetchConfig>,
    slots: RwLock<Arc<Semaphore>>,
    cache: Mutex<SegmentLruCache>,
    playlists: Mutex<PlaylistRegistry>,
    in_flight: Mutex<HashMap<CacheKey, InFlightEntry>>,
}

impl PrefetchManager {
    pub fn new(config: PrefetchConfig) -> Self {
        let config = config.sanitized();
        let concurrency = config.concurrency;
        Self {
            config: RwLock::new(config),
            slots: RwLock::new(Arc::new(Semaphore::new(concurrency))),
            cache: Mutex::new(SegmentLruCache::default()),
            playlists: Mutex::new(PlaylistRegistry::default()),
            in_flight: Mutex::new(HashMap::new()),
        }
    }

    pub fn update_config(&self, config: PrefetchConfig) {
        let config = config.sanitized();
        let concurrency = config.concurrency;
        let max_cache_bytes = config.max_cache_bytes;
        if let Ok(mut guard) = self.config.write() {
            *guard = config;
        }
        if let Ok(mut guard) = self.slots.write() {
            *guard = Arc::new(Semaphore::new(concurrency));
        }
        if let Ok(mut cache) = self.cache.lock() {
            cache.shrink_to(max_cache_bytes);
        }
    }

    fn current_config(&self) -> PrefetchConfig {
        self.config
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    fn current_slots(&self) -> Arc<Semaphore> {
        self.slots
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    fn remove_in_flight(&self, key: &CacheKey) {
        if let Ok(mut guard) = self.in_flight.lock() {
            guard.remove(key);
        }
    }

    pub fn cancel_all(&self) {
        let handles: Vec<tokio::task::AbortHandle> = {
            let mut guard = self.in_flight.lock().unwrap_or_else(|e| e.into_inner());
            guard.drain().map(|(_, entry)| entry.abort).collect()
        };
        for handle in handles {
            handle.abort();
        }
    }

    fn cancel_outside_window(&self, playlist_id: u64, min_idx: usize, max_idx: usize) {
        let mut stale_handles = Vec::new();
        {
            let mut guard = self.in_flight.lock().unwrap_or_else(|e| e.into_inner());
            let stale_keys: Vec<CacheKey> = guard
                .iter()
                .filter(|(_, entry)| {
                    entry.playlist_id == playlist_id
                        && (entry.segment_index < min_idx || entry.segment_index > max_idx)
                })
                .map(|(k, _)| k.clone())
                .collect();
            for key in stale_keys {
                if let Some(entry) = guard.remove(&key) {
                    stale_handles.push(entry.abort);
                }
            }
        }
        for handle in stale_handles {
            handle.abort();
        }
    }

    fn register_and_prefetch_initial(
        self: &Arc<Self>,
        client: &reqwest::Client,
        rules: &Arc<RwLock<Vec<HeaderRule>>>,
        segments: Vec<CacheKey>,
        initial_count: usize,
    ) -> u64 {
        let playlist_id = {
            let mut guard = self.playlists.lock().unwrap_or_else(|e| e.into_inner());
            guard.register(segments)
        };
        let cfg = self.current_config();
        let count = initial_count.min(cfg.ahead);
        if count > 0 {
            self.spawn_window(client, rules, playlist_id, 0, count);
        }
        playlist_id
    }

    fn schedule_after_segment(
        self: &Arc<Self>,
        client: &reqwest::Client,
        rules: &Arc<RwLock<Vec<HeaderRule>>>,
        key: &CacheKey,
    ) {
        let cfg = self.current_config();
        if cfg.ahead == 0 {
            return;
        }
        let lookup = {
            let guard = self.playlists.lock().unwrap_or_else(|e| e.into_inner());
            guard.lookup(key)
        };
        let Some((playlist_id, idx)) = lookup else {
            return;
        };
        // User may have seeked: cancel prefetches outside [idx, idx + ahead + 2].
        self.cancel_outside_window(playlist_id, idx, idx.saturating_add(cfg.ahead + 2));
        self.spawn_window(client, rules, playlist_id, idx + 1, cfg.ahead);
    }

    fn spawn_window(
        self: &Arc<Self>,
        client: &reqwest::Client,
        rules: &Arc<RwLock<Vec<HeaderRule>>>,
        playlist_id: u64,
        start_idx: usize,
        count: usize,
    ) {
        let targets = {
            let guard = self.playlists.lock().unwrap_or_else(|e| e.into_inner());
            guard.window(playlist_id, start_idx, count)
        };
        for (seg_idx, key) in targets {
            let already_cached = {
                let cache = self.cache.lock().unwrap_or_else(|e| e.into_inner());
                cache.contains(&key)
            };
            if already_cached {
                continue;
            }
            let (tx, rx) = watch::channel(InFlightState::Pending);
            {
                let in_flight = self.in_flight.lock().unwrap_or_else(|e| e.into_inner());
                if in_flight.contains_key(&key) {
                    continue;
                }
            }
            let manager = Arc::clone(self);
            let client = client.clone();
            let rules = Arc::clone(rules);
            let slots = self.current_slots();
            let task_key = key.clone();
            let handle = tokio::spawn(async move {
                let guard = InFlightGuard {
                    manager: Arc::clone(&manager),
                    key: task_key.clone(),
                    tx: Some(tx),
                };
                let Ok(_permit) = slots.acquire_owned().await else {
                    return;
                };
                // Double-check cache after waiting for a concurrency slot.
                if let Some(seg) = manager
                    .cache
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .get(&task_key)
                {
                    guard.finish(seg);
                    return;
                }
                let Some(target) = parse_target(&task_key.0) else {
                    return;
                };
                let Ok((resp, _same_origin)) = fetch_upstream(
                    &client,
                    &rules,
                    reqwest::Method::GET,
                    &target,
                    task_key.1.as_deref(),
                    None,
                )
                .await
                else {
                    return;
                };
                if resp.status() != reqwest::StatusCode::OK {
                    return;
                }
                let content_type = resp
                    .headers()
                    .get("content-type")
                    .and_then(|v| v.to_str().ok())
                    .unwrap_or("video/mp2t")
                    .to_string();
                let Ok(Ok(raw)) = tokio::time::timeout(
                    Duration::from_secs(25),
                    read_limited(resp, MAX_SEGMENT_CACHE_BYTES, false),
                )
                .await
                else {
                    return;
                };
                if raw.is_empty() {
                    return;
                }
                let seg = CachedSegment {
                    bytes: Bytes::from(raw),
                    content_type,
                };
                let max_bytes = manager.current_config().max_cache_bytes;
                manager
                    .cache
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .insert(task_key, seg.clone(), max_bytes);
                guard.finish(seg);
            });
            let mut in_flight = self.in_flight.lock().unwrap_or_else(|e| e.into_inner());
            if in_flight.contains_key(&key) {
                handle.abort();
            } else {
                in_flight.insert(
                    key,
                    InFlightEntry {
                        rx,
                        abort: handle.abort_handle(),
                        playlist_id,
                        segment_index: seg_idx,
                    },
                );
            }
        }
    }

    fn get_cached(&self, key: &CacheKey) -> Option<CachedSegment> {
        self.cache
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(key)
    }

    async fn get_or_wait(&self, key: &CacheKey) -> Option<CachedSegment> {
        if let Some(seg) = self.get_cached(key) {
            return Some(seg);
        }
        let mut rx = {
            let guard = self.in_flight.lock().unwrap_or_else(|e| e.into_inner());
            guard.get(key).map(|entry| entry.rx.clone())
        }?;
        let wait = tokio::time::timeout(Duration::from_secs(25), async {
            loop {
                let state = rx.borrow().clone();
                match state {
                    InFlightState::Ready(seg) => return Some(seg),
                    InFlightState::Failed => return None,
                    InFlightState::Pending => {
                        if rx.changed().await.is_err() {
                            return None;
                        }
                    }
                }
            }
        })
        .await;
        wait.ok().flatten()
    }
}

#[derive(Clone)]
pub struct ProxyHandle {
    pub port: u16,
    pub client: reqwest::Client,
    pub prefetch: Arc<PrefetchManager>,
}

#[derive(Clone)]
pub struct ProxyState {
    pub port: u16,
    signing_key: Arc<hmac::Key>,
    pub client: reqwest::Client,
    pub rules: Arc<RwLock<Vec<HeaderRule>>>,
    playlists: Arc<Semaphore>,
    prefetch: Arc<PrefetchManager>,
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
    match address.to_canonical() {
        IpAddr::V4(ip) => matches!(ip.octets(), [198, 18 | 19, ..]),
        // Clash / mihomo can return both A and AAAA Fake-IP answers. Only the
        // benchmarking prefix 2001:2::/48 triggers fallback, never arbitrary IPv6 LANs.
        IpAddr::V6(ip) => matches!(ip.segments(), [0x2001, 0x0002, 0, ..]),
    }
}

fn needs_public_dns_fallback(addresses: &[SocketAddr]) -> bool {
    !addresses.is_empty() && addresses.iter().all(|address| is_fake_ip(address.ip()))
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

const DNS_CACHE_TTL: Duration = Duration::from_secs(120);
const DNS_CACHE_MAX_ENTRIES: usize = 256;

struct DnsCacheEntry {
    expires_at: Instant,
    addresses: Vec<SocketAddr>,
}

static FALLBACK_DNS_CACHE: LazyLock<Mutex<HashMap<String, DnsCacheEntry>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

fn dns_cache_get(
    cache: &mut HashMap<String, DnsCacheEntry>,
    host: &str,
    now: Instant,
) -> Option<Vec<SocketAddr>> {
    let key = host.to_ascii_lowercase();
    let expired = match cache.get(&key) {
        Some(entry) if entry.expires_at > now => return Some(entry.addresses.clone()),
        Some(_) => true,
        None => false,
    };
    if expired {
        cache.remove(&key);
    }
    None
}

fn dns_cache_put(
    cache: &mut HashMap<String, DnsCacheEntry>,
    host: &str,
    addresses: Vec<SocketAddr>,
    now: Instant,
) {
    if addresses.is_empty() {
        return;
    }
    let key = host.to_ascii_lowercase();
    if cache.len() >= DNS_CACHE_MAX_ENTRIES && !cache.contains_key(&key) {
        cache.retain(|_, entry| entry.expires_at > now);
        if cache.len() >= DNS_CACHE_MAX_ENTRIES {
            if let Some(oldest) = cache
                .iter()
                .min_by_key(|(_, entry)| entry.expires_at)
                .map(|(k, _)| k.clone())
            {
                cache.remove(&oldest);
            }
        }
    }
    cache.insert(
        key,
        DnsCacheEntry {
            expires_at: now + DNS_CACHE_TTL,
            addresses,
        },
    );
}

static ALIDNS_DOH: LazyLock<Result<reqwest::Client, reqwest::Error>> = LazyLock::new(|| {
    // Prefer a mainland DoH resolver first so domestic video CDNs return nearby mainland nodes.
    let addresses = [
        SocketAddr::from(([223, 5, 5, 5], 443)),
        SocketAddr::from(([223, 6, 6, 6], 443)),
    ];
    reqwest::Client::builder()
        .no_proxy()
        .resolve_to_addrs("dns.alidns.com", &addresses)
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(2))
        .timeout(Duration::from_secs(3))
        .build()
});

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
        .connect_timeout(Duration::from_secs(2))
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

async fn query_doh(
    client: &Result<reqwest::Client, reqwest::Error>,
    endpoint: &str,
    name: &str,
    record: &str,
    kind: u16,
) -> Vec<SocketAddr> {
    let Ok(client) = client.as_ref() else {
        return Vec::new();
    };
    let Ok(response) = client
        .get(endpoint)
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

async fn resolve_public_dns_all(name: &str) -> Vec<SocketAddr> {
    {
        let mut cache = FALLBACK_DNS_CACHE
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if let Some(cached) = dns_cache_get(&mut cache, name, Instant::now()) {
            return cached;
        }
    }
    let (ali_v4, ali_v6) = tokio::join!(
        query_doh(&ALIDNS_DOH, "https://dns.alidns.com/resolve", name, "A", 1),
        query_doh(
            &ALIDNS_DOH,
            "https://dns.alidns.com/resolve",
            name,
            "AAAA",
            28
        ),
    );
    let mut addresses = ali_v4;
    addresses.extend(ali_v6);
    if addresses.is_empty() {
        let (cf_v4, cf_v6) = tokio::join!(
            query_doh(
                &FALLBACK_DNS,
                "https://cloudflare-dns.com/dns-query",
                name,
                "A",
                1
            ),
            query_doh(
                &FALLBACK_DNS,
                "https://cloudflare-dns.com/dns-query",
                name,
                "AAAA",
                28
            ),
        );
        addresses.extend(cf_v4);
        addresses.extend(cf_v6);
    }
    if !addresses.is_empty() {
        let mut cache = FALLBACK_DNS_CACHE
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        dns_cache_put(&mut cache, name, addresses.clone(), Instant::now());
    }
    addresses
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
            // Only the IPv4 / IPv6 benchmarking ranges used by Fake-IP DNS trigger fallback.
            // The media connection uses the vetted public answer, never a synthetic address.
            if addresses.is_empty() && needs_public_dns_fallback(&system) {
                addresses = resolve_public_dns_all(name.as_str()).await;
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

fn resolve_playlist_entry(
    base: &Url,
    raw: &str,
    referer: Option<&str>,
) -> Option<(Url, Option<String>)> {
    let url = base
        .join(raw.trim())
        .ok()
        .and_then(|url| parse_target(url.as_str()))?;
    let effective_ref = referer
        .filter(|r| !r.is_empty() && url.origin() == base.origin())
        .map(str::to_string);
    Some((url, effective_ref))
}

fn playlist_link(
    base: &Url,
    raw: &str,
    port: u16,
    key: &SigningKey,
    referer: Option<&str>,
) -> String {
    let Some((url, effective_ref)) = resolve_playlist_entry(base, raw, referer) else {
        return "about:blank".to_string();
    };
    make_proxy_link(port, key, url.as_str(), effective_ref.as_deref())
}

struct RewrittenPlaylist {
    text: String,
    segments: Vec<CacheKey>,
    is_vod: bool,
}

fn rewrite_m3u8_with_segments(
    body: &str,
    base: &Url,
    port: u16,
    key: &SigningKey,
    referer: Option<&str>,
) -> Option<RewrittenPlaylist> {
    static URI_ATTRIBUTE: std::sync::LazyLock<Regex> =
        std::sync::LazyLock::new(|| Regex::new(r#"\bURI="([^"]+)""#).expect("valid regex"));
    let mut out = String::with_capacity(body.len());
    let mut segments = Vec::new();
    let mut has_endlist = false;
    let mut has_vod_type = false;
    let mut has_extinf = false;
    let mut is_master = false;

    for line in body.lines() {
        if line.len() > MAX_URL_BYTES * 2 {
            return None;
        }
        let trimmed = line.trim();
        if trimmed.starts_with('#') {
            if trimmed.starts_with("#EXT-X-ENDLIST") {
                has_endlist = true;
            } else if trimmed.starts_with("#EXT-X-PLAYLIST-TYPE:VOD") {
                has_vod_type = true;
            } else if trimmed.starts_with("#EXTINF:") {
                has_extinf = true;
            } else if trimmed.starts_with("#EXT-X-STREAM-INF") {
                is_master = true;
            }
            let rewritten = URI_ATTRIBUTE.replace_all(line, |caps: &regex::Captures| {
                format!(
                    "URI=\"{}\"",
                    playlist_link(base, &caps[1], port, key, referer)
                )
            });
            out.push_str(&rewritten);
        } else if !trimmed.is_empty() {
            if let Some((url, effective_ref)) = resolve_playlist_entry(base, trimmed, referer) {
                if !is_master && !url.path().to_ascii_lowercase().ends_with(".m3u8") {
                    segments.push((url.to_string(), effective_ref.clone()));
                }
                out.push_str(&make_proxy_link(
                    port,
                    key,
                    url.as_str(),
                    effective_ref.as_deref(),
                ));
            } else {
                out.push_str("about:blank");
            }
        }
        out.push('\n');
        if out.len() > MAX_REWRITTEN_BYTES {
            return None;
        }
    }

    let is_vod = !is_master
        && has_extinf
        && (has_endlist || has_vod_type || segments.len() >= VOD_SEGMENT_HEURISTIC);
    Some(RewrittenPlaylist {
        text: out,
        segments,
        is_vod,
    })
}

#[cfg(test)]
fn rewrite_m3u8(
    body: &str,
    base: &Url,
    port: u16,
    key: &SigningKey,
    referer: Option<&str>,
) -> Option<String> {
    rewrite_m3u8_with_segments(body, base, port, key, referer).map(|p| p.text)
}

fn parse_stream_bandwidth(line: &str) -> u64 {
    let attrs = line.split_once(':').map(|(_, rest)| rest).unwrap_or(line);
    for part in attrs.split(',') {
        let part = part.trim();
        if let Some(value) = part
            .strip_prefix("BANDWIDTH=")
            .or_else(|| part.strip_prefix("bandwidth="))
        {
            if let Ok(bw) = value.trim().parse::<u64>() {
                return bw;
            }
        }
    }
    0
}

fn extract_m3u8_targets(
    body: &str,
    base: &Url,
    referer: Option<&str>,
) -> (bool, bool, Vec<CacheKey>) {
    let mut entries: Vec<(u64, CacheKey)> = Vec::new();
    let mut has_endlist = false;
    let mut has_vod_type = false;
    let mut has_extinf = false;
    let mut is_master = false;
    let mut pending_bandwidth: u64 = 0;

    for line in body.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        if trimmed.starts_with('#') {
            if trimmed.starts_with("#EXT-X-ENDLIST") {
                has_endlist = true;
            } else if trimmed.starts_with("#EXT-X-PLAYLIST-TYPE:VOD") {
                has_vod_type = true;
            } else if trimmed.starts_with("#EXTINF:") {
                has_extinf = true;
            } else if trimmed.starts_with("#EXT-X-STREAM-INF") {
                is_master = true;
                pending_bandwidth = parse_stream_bandwidth(trimmed);
            }
            continue;
        }
        if let Some((url, effective_ref)) = resolve_playlist_entry(base, trimmed, referer) {
            entries.push((pending_bandwidth, (url.to_string(), effective_ref)));
        }
        pending_bandwidth = 0;
    }
    if is_master {
        entries.sort_by(|a, b| b.0.cmp(&a.0));
    }
    let keys: Vec<CacheKey> = entries.into_iter().map(|(_, key)| key).collect();
    let is_vod = !is_master
        && has_extinf
        && (has_endlist || has_vod_type || keys.len() >= VOD_SEGMENT_HEURISTIC);
    (is_master, is_vod, keys)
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
    while let Some(chunk) = response.chunk().await.map_err(|err| {
        if err.is_timeout() {
            "Request timeout while reading body".to_string()
        } else {
            err.to_string()
        }
    })? {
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

fn apply_header_rules(
    headers: &mut HeaderMap,
    target: &Url,
    rules: &Arc<RwLock<Vec<HeaderRule>>>,
) {
    let matched = {
        let guard = rules.read().unwrap_or_else(|e| e.into_inner());
        match_header_rules(target.as_str(), &guard)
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
                headers.insert(name, val);
            }
        }
    }
}

async fn fetch_upstream(
    client: &reqwest::Client,
    rules: &Arc<RwLock<Vec<HeaderRule>>>,
    req_method: reqwest::Method,
    initial_target: &Url,
    referer: Option<&str>,
    range: Option<&HeaderValue>,
) -> Result<(reqwest::Response, bool), (StatusCode, &'static str)> {
    let mut outbound = HeaderMap::new();
    outbound.insert(
        HeaderName::from_static("user-agent"),
        HeaderValue::from_static(DEFAULT_UA),
    );
    outbound.insert(
        HeaderName::from_static("accept"),
        HeaderValue::from_static("*/*"),
    );

    if let Some(r) = referer.filter(|r| !r.is_empty()) {
        if let Ok(val) = HeaderValue::from_str(r) {
            outbound.insert(HeaderName::from_static("referer"), val);
        }
    }

    apply_header_rules(&mut outbound, initial_target, rules);

    if let Some(range) = range {
        outbound.insert(HeaderName::from_static("range"), range.clone());
    }

    let mut target = initial_target.clone();
    let mut redirects = 0;
    let mut same_origin = true;
    loop {
        let headers = if same_origin {
            outbound.clone()
        } else {
            // Keep transport headers and target-matched rules without leaking source credentials.
            let mut safe = HeaderMap::new();
            safe.insert(
                HeaderName::from_static("user-agent"),
                HeaderValue::from_static(DEFAULT_UA),
            );
            safe.insert(
                HeaderName::from_static("accept"),
                HeaderValue::from_static("*/*"),
            );
            apply_header_rules(&mut safe, &target, rules);
            if let Some(range) = range {
                safe.insert(HeaderName::from_static("range"), range.clone());
            }
            safe
        };
        let response = client
            .request(req_method.clone(), target.clone())
            .headers(headers)
            .send()
            .await
            .map_err(|_| (StatusCode::BAD_GATEWAY, "Upstream connection failed"))?;
        if !matches!(response.status().as_u16(), 301 | 302 | 303 | 307 | 308) {
            return Ok((response, same_origin));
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
            return Err((StatusCode::BAD_GATEWAY, "Invalid upstream redirect"));
        };
        redirects += 1;
        same_origin &= next.origin() == initial_target.origin();
        target = next;
    }
}

fn parse_single_byte_range(header: &str, total: usize) -> Option<(usize, usize)> {
    let spec = header.trim().strip_prefix("bytes=")?;
    if spec.contains(',') || total == 0 {
        return None;
    }
    let (start_str, end_str) = spec.split_once('-')?;
    if start_str.is_empty() {
        let suffix: usize = end_str.trim().parse().ok()?;
        if suffix == 0 {
            return None;
        }
        let start = total.saturating_sub(suffix);
        return Some((start, total - 1));
    }
    let start: usize = start_str.trim().parse().ok()?;
    if start >= total {
        return None;
    }
    let end = if end_str.trim().is_empty() {
        total - 1
    } else {
        end_str.trim().parse::<usize>().ok()?.min(total - 1)
    };
    (start <= end).then_some((start, end))
}

fn cached_segment_response(seg: CachedSegment, range_header: Option<&HeaderValue>) -> Option<Response> {
    let total = seg.bytes.len();
    if let Some(range_val) = range_header {
        let range_str = range_val.to_str().ok()?;
        let (start, end) = parse_single_byte_range(range_str, total)?;
        let slice = seg.bytes.slice(start..=end);
        let len = slice.len();
        return Response::builder()
            .status(StatusCode::PARTIAL_CONTENT)
            .header("content-type", seg.content_type)
            .header("content-length", len.to_string())
            .header("content-range", format!("bytes {start}-{end}/{total}"))
            .header("accept-ranges", "bytes")
            .body(Body::from(slice))
            .ok();
    }
    Response::builder()
        .status(StatusCode::OK)
        .header("content-type", seg.content_type)
        .header("content-length", total.to_string())
        .header("accept-ranges", "bytes")
        .body(Body::from(seg.bytes))
        .ok()
}

/// 后台预热指定点播地址（供「下一集预热」调用）：拉取 m3u8 并并发预取前几个分片。
pub async fn prefetch_media_url(
    client: reqwest::Client,
    rules: Arc<RwLock<Vec<HeaderRule>>>,
    prefetch: Arc<PrefetchManager>,
    url: String,
    referer: Option<String>,
) {
    let cfg = prefetch.current_config();
    if cfg.ahead == 0 {
        return;
    }
    let Some(mut target) = parse_target(&url) else {
        return;
    };
    let mut current_ref = referer.filter(|r| !r.is_empty());

    // 最多跟进一次 master -> media variant 播放列表
    for _ in 0..2 {
        let Ok((resp, same_origin)) = fetch_upstream(
            &client,
            &rules,
            reqwest::Method::GET,
            &target,
            current_ref.as_deref(),
            None,
        )
        .await
        else {
            return;
        };
        if !resp.status().is_success() {
            return;
        }
        let final_url = resp.url().clone();
        let content_type = resp
            .headers()
            .get("content-type")
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .to_ascii_lowercase();
        let looks_m3u8 = final_url.path().to_ascii_lowercase().ends_with(".m3u8")
            || target.path().to_ascii_lowercase().ends_with(".m3u8")
            || content_type.contains("mpegurl");
        if !looks_m3u8 {
            return;
        }
        let Ok(Ok(bytes)) = tokio::time::timeout(
            Duration::from_secs(15),
            read_limited(resp, MAX_PLAYLIST_BYTES, false),
        )
        .await
        else {
            return;
        };
        let body_bytes = bytes.strip_prefix(b"\xef\xbb\xbf").unwrap_or(&bytes);
        if !body_bytes.starts_with(b"#EXTM3U") && !content_type.contains("mpegurl") {
            return;
        }
        let text = String::from_utf8_lossy(body_bytes);
        let eff_ref = current_ref.as_deref().filter(|_| same_origin);
        let (is_master, is_vod, entries) = extract_m3u8_targets(&text, &final_url, eff_ref);
        if is_master {
            let Some((variant_url, variant_ref)) = entries.into_iter().next() else {
                return;
            };
            let Some(parsed) = parse_target(&variant_url) else {
                return;
            };
            target = parsed;
            current_ref = variant_ref;
            continue;
        }
        if is_vod && !entries.is_empty() {
            prefetch.register_and_prefetch_initial(&client, &rules, entries, 3);
        }
        return;
    }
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

    let range_header = req_headers.get("range");
    let cache_key: CacheKey = (
        initial_target.to_string(),
        query.referer.clone().filter(|r| !r.is_empty()),
    );

    if method == Method::GET {
        // 先触发后续分片并发预取，再检查本地缓存 / 合并正在进行的预取任务
        state
            .prefetch
            .schedule_after_segment(&state.client, &state.rules, &cache_key);
        if range_header.is_none() {
            if let Some(seg) = state.prefetch.get_or_wait(&cache_key).await {
                if let Some(resp) = cached_segment_response(seg, None) {
                    return resp;
                }
            }
        } else if let Some(seg) = state.prefetch.get_cached(&cache_key) {
            if let Some(resp) = cached_segment_response(seg, range_header) {
                return resp;
            }
        }
    }

    let req_method = if method == Method::HEAD {
        reqwest::Method::HEAD
    } else {
        reqwest::Method::GET
    };

    let (resp, same_origin) = match fetch_upstream(
        &state.client,
        &state.rules,
        req_method,
        &initial_target,
        query.referer.as_deref(),
        range_header,
    )
    .await
    {
        Ok(res) => res,
        Err(err) => return err.into_response(),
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
                rewrite_m3u8_with_segments(&text, &final_url, state.port, &state.signing_key, referer)
            else {
                return (StatusCode::BAD_GATEWAY, "Playlist is too large").into_response();
            };
            if rewritten.is_vod && !rewritten.segments.is_empty() {
                state.prefetch.register_and_prefetch_initial(
                    &state.client,
                    &state.rules,
                    rewritten.segments,
                    2,
                );
            }
            return (
                status,
                [
                    (
                        "Content-Type",
                        "application/vnd.apple.mpegurl; charset=utf-8",
                    ),
                    ("Cache-Control", "no-store"),
                ],
                rewritten.text,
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
) -> Result<ProxyHandle, String> {
    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .map_err(|e| format!("无法绑定本机流媒体代理端口：{}", e))?;
    let port = listener
        .local_addr()
        .map_err(|e| format!("无法读取代理端口：{}", e))?
        .port();

    let client = proxy_client().build().map_err(|e| e.to_string())?;
    let prefetch = Arc::new(PrefetchManager::new(PrefetchConfig::default()));
    serve_proxy(
        listener,
        port,
        signing_key,
        rules,
        client.clone(),
        Arc::clone(&prefetch),
    );
    Ok(ProxyHandle {
        port,
        client,
        prefetch,
    })
}

/// Playback pages, media probes and streaming share a direct connection and public DNS policy.
/// This bypasses HTTP proxies; OS-level TUN routing still requires Clash DIRECT rules.
pub fn direct_http_client() -> reqwest::ClientBuilder {
    reqwest::Client::builder()
        .no_proxy()
        .dns_resolver(Arc::new(PublicDns))
}

fn proxy_client() -> reqwest::ClientBuilder {
    direct_http_client()
        .redirect(reqwest::redirect::Policy::none())
        .pool_max_idle_per_host(6)
        .pool_idle_timeout(Duration::from_secs(60))
        .tcp_keepalive(Duration::from_secs(30))
        .connect_timeout(Duration::from_secs(10))
        .read_timeout(Duration::from_secs(25))
}

fn serve_proxy(
    listener: TcpListener,
    port: u16,
    signing_key: SigningKey,
    rules: Arc<RwLock<Vec<HeaderRule>>>,
    client: reqwest::Client,
    prefetch: Arc<PrefetchManager>,
) {
    let state = ProxyState {
        port,
        client,
        signing_key,
        rules,
        playlists: Arc::new(Semaphore::new(4)),
        prefetch,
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
    use std::sync::atomic::{AtomicUsize, Ordering};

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
            "http://198.18.0.140/playlist.m3u8",
            "http://[2001:2::29]/playlist.m3u8",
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

    #[test]
    fn dual_stack_fake_ip_answers_trigger_public_dns_fallback() {
        let ipv4 = SocketAddr::new("198.18.0.140".parse().unwrap(), 0);
        let ipv6 = SocketAddr::new("2001:2::29".parse().unwrap(), 0);
        assert!(needs_public_dns_fallback(&[ipv4]));
        assert!(needs_public_dns_fallback(&[ipv6]));
        assert!(needs_public_dns_fallback(&[ipv4, ipv6]));
        assert!(!is_public_ip(ipv4.ip()));
        assert!(!is_public_ip(ipv6.ip()));

        // A different /48, private addresses, and empty answers must not enable fallback.
        assert!(!needs_public_dns_fallback(&[]));
        for address in [
            "127.0.0.1",
            "192.168.1.2",
            "::1",
            "fc00::1",
            "fe80::1",
            "2001:2:1::29",
            "2001:db8::29",
            "2606:4700:4700::1111",
        ] {
            let other = SocketAddr::new(address.parse().unwrap(), 0);
            assert!(!needs_public_dns_fallback(&[other]), "{address}");
            assert!(!needs_public_dns_fallback(&[ipv4, other]), "{address}");
        }
    }

    #[tokio::test]
    async fn applies_origin_and_signature_checks_before_upstream() {
        let key = new_signing_key().unwrap();
        let handle = start_proxy_server(key, Arc::new(RwLock::new(Vec::new())))
            .await
            .unwrap();
        let port = handle.port;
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
            Arc::new(PrefetchManager::new(PrefetchConfig::default())),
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
    async fn prefetches_vod_hls_segments_concurrently_into_cache() {
        let seg_hits = Arc::new(AtomicUsize::new(0));
        let hits_clone = Arc::clone(&seg_hits);
        let upstream = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let upstream_address = upstream.local_addr().unwrap();
        let m3u8_body = concat!(
            "#EXTM3U\n",
            "#EXT-X-TARGETDURATION:4\n",
            "#EXT-X-PLAYLIST-TYPE:VOD\n",
            "#EXTINF:4.0,\nseg0.ts\n",
            "#EXTINF:4.0,\nseg1.ts\n",
            "#EXTINF:4.0,\nseg2.ts\n",
            "#EXT-X-ENDLIST\n"
        );
        let app = Router::new()
            .route(
                "/index.m3u8",
                get(move || async move {
                    (
                        [("content-type", "application/vnd.apple.mpegurl")],
                        m3u8_body,
                    )
                }),
            )
            .route(
                "/{seg}",
                get(move |axum::extract::Path(seg): axum::extract::Path<String>| {
                    let hits = Arc::clone(&hits_clone);
                    async move {
                        hits.fetch_add(1, Ordering::SeqCst);
                        ([("content-type", "video/mp2t")], format!("data:{seg}"))
                    }
                }),
            );
        tokio::spawn(async move { axum::serve(upstream, app).await.unwrap() });

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let key = new_signing_key().unwrap();
        let playlist_url = sign_media_link(
            port,
            &key,
            &format!(
                "http://media.example.com:{}/index.m3u8",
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
            Arc::new(PrefetchManager::new(PrefetchConfig {
                ahead: 3,
                concurrency: 2,
                max_cache_bytes: 16 * 1024 * 1024,
            })),
        );

        let local = reqwest::Client::builder().no_proxy().build().unwrap();
        let playlist = local
            .get(&playlist_url)
            .send()
            .await
            .unwrap()
            .text()
            .await
            .unwrap();
        let seg_urls: Vec<&str> = playlist
            .lines()
            .filter(|line| line.starts_with("http://127.0.0.1:"))
            .collect();
        assert_eq!(seg_urls.len(), 3);

        // Wait briefly for initial prefetch, then read all 3 segments; each should hit upstream once.
        tokio::time::sleep(Duration::from_millis(80)).await;
        for (idx, seg_url) in seg_urls.iter().enumerate() {
            let body = local
                .get(*seg_url)
                .send()
                .await
                .unwrap()
                .text()
                .await
                .unwrap();
            assert_eq!(body, format!("data:seg{idx}.ts"));
        }
        // Re-reading seg1 should come straight from cache without incrementing upstream hits.
        let cached_again = local
            .get(seg_urls[1])
            .send()
            .await
            .unwrap()
            .text()
            .await
            .unwrap();
        assert_eq!(cached_again, "data:seg1.ts");
        assert_eq!(seg_hits.load(Ordering::SeqCst), 3);

        // Byte range request on cached segment should also be served with 206 Partial Content.
        let partial = local
            .get(seg_urls[2])
            .header("Range", "bytes=0-3")
            .send()
            .await
            .unwrap();
        assert_eq!(partial.status(), StatusCode::PARTIAL_CONTENT);
        assert_eq!(partial.text().await.unwrap(), "data");
        assert_eq!(seg_hits.load(Ordering::SeqCst), 3);
    }

    #[test]
    fn segment_lru_cache_evicts_oldest_entries_at_capacity() {
        let mut cache = SegmentLruCache::default();
        let k1 = ("https://a/1.ts".to_string(), None);
        let k2 = ("https://a/2.ts".to_string(), None);
        let k3 = ("https://a/3.ts".to_string(), None);
        let seg = |b: &'static [u8]| CachedSegment {
            bytes: Bytes::from_static(b),
            content_type: "video/mp2t".to_string(),
        };
        cache.insert(k1.clone(), seg(b"1111"), 8);
        cache.insert(k2.clone(), seg(b"2222"), 8);
        assert!(cache.get(&k1).is_some()); // touch k1 so k2 becomes LRU
        cache.insert(k3.clone(), seg(b"3333"), 8);
        assert!(cache.contains(&k1));
        assert!(!cache.contains(&k2));
        assert!(cache.contains(&k3));
        assert_eq!(cache.total_bytes, 8);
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

    #[test]
    fn fallback_dns_cache_hits_expires_and_normalizes_host_case() {
        let mut cache = HashMap::new();
        let now = Instant::now();
        let addr = vec![SocketAddr::from(([1, 2, 3, 4], 0))];
        dns_cache_put(&mut cache, "CDN.Example.COM", addr.clone(), now);
        assert_eq!(
            dns_cache_get(&mut cache, "cdn.example.com", now + Duration::from_secs(10)),
            Some(addr)
        );
        assert_eq!(
            dns_cache_get(
                &mut cache,
                "cdn.example.com",
                now + DNS_CACHE_TTL + Duration::from_secs(1),
            ),
            None
        );
        assert!(cache.is_empty());
    }

    #[test]
    fn master_playlist_prefetch_picks_highest_bandwidth_variant() {
        let m3u8 = concat!(
            "#EXTM3U\n",
            "#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=1280x720\n",
            "720p/index.m3u8\n",
            "#EXT-X-STREAM-INF:PROGRAM-ID=1,BANDWIDTH=3200000,RESOLUTION=1920x1080\n",
            "1080p/index.m3u8\n",
        );
        let base = Url::parse("https://cdn.example.com/vod/master.m3u8").unwrap();
        let (is_master, is_vod, entries) = extract_m3u8_targets(m3u8, &base, None);
        assert!(is_master);
        assert!(!is_vod);
        assert_eq!(entries.len(), 2);
        assert_eq!(entries[0].0, "https://cdn.example.com/vod/1080p/index.m3u8");
    }
}
