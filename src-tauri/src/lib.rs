mod players;
mod proxy;
mod live_bridge;

use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, RwLock};
use std::time::Duration;

use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine;
use reqwest::header::{HeaderMap, HeaderName, HeaderValue};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager, RunEvent, State, WebviewWindow};
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_opener::OpenerExt;

use crate::players::{
    detect_players, open_in_player, OpenPlayerRequest, OpenPlayerResult, PlayerInfo,
};
use crate::proxy::{
    direct_http_client, new_signing_key, prefetch_media_url, read_limited, sign_media_link,
    start_proxy_server, HeaderRule, PrefetchConfig, PrefetchManager, SigningKey, DEFAULT_UA,
};

const MAX_TEXT_BYTES: usize = 16 * 1024 * 1024;
const AUTHORIZED_CONFIGS: &str = ".authorized-config-files.json";

#[tauri::command]
async fn native_live_request(req: live_bridge::LiveBridgeRequest) -> Result<serde_json::Value, String> {
    live_bridge::request(req).await
}

struct AppState {
    data_dir: PathBuf,
    http_client: reqwest::Client,
    direct_client: reqwest::Client,
    http_slots: tokio::sync::Semaphore,
    bg_http_slots: tokio::sync::Semaphore,
    allowed_configs: Arc<Mutex<HashSet<PathBuf>>>,
    proxy_port: u16,
    proxy_key: SigningKey,
    proxy_client: Option<reqwest::Client>,
    proxy_prefetch: Arc<PrefetchManager>,
    header_rules: Arc<RwLock<Vec<HeaderRule>>>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
enum NetworkRoute {
    #[default]
    System,
    Direct,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct NativeHttpRequest {
    url: String,
    #[serde(default)]
    route: NetworkRoute,
    #[serde(default)]
    background: bool,
    method: Option<String>,
    headers: Option<HashMap<String, String>>,
    body: Option<String>,
    timeout_ms: Option<u64>,
    max_bytes: Option<usize>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct NativeHttpResponse {
    ok: bool,
    status: u16,
    status_text: String,
    final_url: String,
    headers: HashMap<String, String>,
    body_base64: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ProxyInfo {
    port: u16,
    base_url: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct AppInfo {
    version: String,
    electron: String,
    chrome: String,
    node: String,
    platform: String,
    user_data: String,
}

#[cfg(target_os = "macos")]
fn resolve_data_dir(app: &AppHandle) -> tauri::Result<PathBuf> {
    // 数据存入 Application Support，避免写入已签名的 .app。
    let data_dir = app.path().app_data_dir()?;
    fs::create_dir_all(&data_dir)?;
    Ok(data_dir)
}

#[cfg(not(target_os = "macos"))]
fn resolve_data_dir(app: &AppHandle) -> tauri::Result<PathBuf> {
    // 优先使用 exe 同级 data/（免安装便携形态）；若安装在只读目录则回退系统 app_data_dir
    let portable = if cfg!(debug_assertions) {
        std::env::current_dir()
            .unwrap_or_else(|_| PathBuf::from("."))
            .join("data")
    } else {
        std::env::current_exe()
            .ok()
            .and_then(|p| p.parent().map(|d| d.join("data")))
            .unwrap_or_else(|| PathBuf::from("data"))
    };

    if fs::create_dir_all(&portable).is_ok() {
        let probe = portable.join(".write-test");
        if fs::write(&probe, b"ok").is_ok() {
            let _ = fs::remove_file(&probe);
            return Ok(portable);
        }
    }

    let fallback = app
        .path()
        .app_data_dir()
        .unwrap_or_else(|_| portable.clone());
    let _ = fs::create_dir_all(&fallback);
    Ok(fallback)
}

fn sanitize_store_name(name: &str) -> Result<String, String> {
    if name.is_empty()
        || !name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
    {
        return Err("非法的存储名称".to_string());
    }
    Ok(name.to_string())
}

#[tauri::command]
async fn native_http_request(
    state: State<'_, AppState>,
    req: NativeHttpRequest,
) -> Result<NativeHttpResponse, String> {
    let _permit = if req.background {
        state.bg_http_slots.acquire().await
    } else {
        state.http_slots.acquire().await
    }
    .map_err(|e| e.to_string())?;
    let method_str = req
        .method
        .unwrap_or_else(|| "GET".to_string())
        .to_uppercase();
    let method = reqwest::Method::from_bytes(method_str.as_bytes())
        .map_err(|e| format!("无效的 HTTP 方法：{}", e))?;

    let mut header_map = HeaderMap::new();
    header_map.insert(
        HeaderName::from_static("user-agent"),
        HeaderValue::from_static(DEFAULT_UA),
    );
    header_map.insert(
        HeaderName::from_static("accept"),
        HeaderValue::from_static("*/*"),
    );

    if let Some(hdrs) = req.headers {
        for (k, v) in hdrs {
            if let (Ok(name), Ok(val)) = (
                HeaderName::from_bytes(k.as_bytes()),
                HeaderValue::from_str(&v),
            ) {
                header_map.insert(name, val);
            }
        }
    }

    let timeout = Duration::from_millis(req.timeout_ms.unwrap_or(12_000).clamp(500, 120_000));
    let client = match req.route {
        NetworkRoute::System => &state.http_client,
        NetworkRoute::Direct => &state.direct_client,
    };
    let mut builder = client
        .request(method, &req.url)
        .headers(header_map)
        .timeout(timeout);

    if let Some(body) = req.body {
        builder = builder.body(body);
    }

    let resp = builder.send().await.map_err(|e| {
        if e.is_timeout() {
            format!("Request timeout ({}ms)", timeout.as_millis())
        } else {
            e.to_string()
        }
    })?;

    let status = resp.status();
    let final_url = resp.url().to_string();
    let mut out_headers = HashMap::new();
    for (k, v) in resp.headers() {
        if let Ok(val) = v.to_str() {
            out_headers.insert(k.as_str().to_ascii_lowercase(), val.to_string());
        }
    }

    let limit = req.max_bytes.unwrap_or(MAX_TEXT_BYTES).min(MAX_TEXT_BYTES);
    let body_bytes = read_limited(resp, limit, req.max_bytes.is_some()).await?;

    Ok(NativeHttpResponse {
        ok: status.is_success(),
        status: status.as_u16(),
        status_text: status.canonical_reason().unwrap_or("").to_string(),
        final_url,
        headers: out_headers,
        body_base64: BASE64.encode(&body_bytes),
    })
}

#[tauri::command]
async fn native_store_read(
    state: State<'_, AppState>,
    name: String,
) -> Result<Option<String>, String> {
    let safe = sanitize_store_name(&name)?;
    let path = state.data_dir.join(format!("{}.json", safe));
    match tokio::fs::read_to_string(&path).await {
        Ok(text) => Ok(Some(text)),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(err) => Err(format!("读取 {}.json 失败：{}", safe, err)),
    }
}

fn write_atomic(path: &Path, content: &[u8]) -> std::io::Result<()> {
    let directory = path
        .parent()
        .ok_or_else(|| std::io::Error::other("缺少数据目录"))?;
    fs::create_dir_all(directory)?;
    let mut file = tempfile::NamedTempFile::new_in(directory)?;
    file.write_all(content)?;
    file.as_file().sync_all()?;
    file.persist(path)?;
    Ok(())
}

#[tauri::command]
async fn native_store_write(
    state: State<'_, AppState>,
    name: String,
    content: String,
) -> Result<(), String> {
    let safe = sanitize_store_name(&name)?;
    let path = state.data_dir.join(format!("{}.json", safe));
    tokio::task::spawn_blocking(move || write_atomic(&path, content.as_bytes()))
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| format!("落盘 {}.json 失败：{}", safe, e))
}

fn canonical_config(path: &Path) -> Result<PathBuf, String> {
    if !path.is_absolute() {
        return Err("请使用文件选择器授权本地 JSON 配置".to_string());
    }
    let path = path
        .canonicalize()
        .map_err(|err| format!("无法访问配置文件：{err}"))?;
    if !path
        .extension()
        .and_then(|ext| ext.to_str())
        .is_some_and(|ext| ext.eq_ignore_ascii_case("json"))
    {
        return Err("仅支持本地 JSON 配置文件".to_string());
    }
    let metadata = fs::metadata(&path).map_err(|err| err.to_string())?;
    if !metadata.is_file() || metadata.len() > MAX_TEXT_BYTES as u64 {
        return Err("请选择 16 MB 以内的 JSON 配置文件".to_string());
    }
    Ok(path)
}

fn read_authorized_config(
    path: PathBuf,
    allowed: &Mutex<HashSet<PathBuf>>,
) -> Result<String, String> {
    let path = canonical_config(&path)?;
    if !allowed.lock().map_err(|e| e.to_string())?.contains(&path) {
        return Err("请使用文件选择器重新授权此本地配置，然后重试同步".to_string());
    }
    let file = fs::File::open(&path).map_err(|e| format!("读取本地配置失败：{e}"))?;
    if !file.metadata().map_err(|e| e.to_string())?.is_file() {
        return Err("本地配置必须是普通文件".to_string());
    }
    let mut bytes = Vec::new();
    file.take((MAX_TEXT_BYTES + 1) as u64)
        .read_to_end(&mut bytes)
        .map_err(|e| e.to_string())?;
    if bytes.len() > MAX_TEXT_BYTES {
        return Err("配置文件超过 16 MB".to_string());
    }
    String::from_utf8(bytes).map_err(|e| format!("配置文件必须以 UTF-8 编码：{e}"))
}

#[tauri::command]
async fn native_read_text_file(state: State<'_, AppState>, path: String) -> Result<String, String> {
    let allowed = Arc::clone(&state.allowed_configs);
    tokio::task::spawn_blocking(move || read_authorized_config(PathBuf::from(path), &allowed))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
fn native_proxy_info(state: State<'_, AppState>) -> ProxyInfo {
    ProxyInfo {
        port: state.proxy_port,
        base_url: format!("http://127.0.0.1:{}", state.proxy_port),
    }
}

#[tauri::command]
fn native_proxy_link(
    state: State<'_, AppState>,
    url: String,
    referer: Option<String>,
) -> Option<String> {
    sign_media_link(state.proxy_port, &state.proxy_key, &url, referer.as_deref())
}

#[tauri::command]
fn native_set_header_rules(state: State<'_, AppState>, rules: Vec<HeaderRule>) {
    if let Ok(mut guard) = state.header_rules.write() {
        *guard = rules;
    }
}

#[tauri::command]
fn native_set_prefetch_config(state: State<'_, AppState>, config: PrefetchConfig) {
    state.proxy_prefetch.update_config(config);
}

#[tauri::command]
fn native_proxy_prefetch(state: State<'_, AppState>, url: String, referer: Option<String>) {
    let Some(client) = state.proxy_client.clone() else {
        return;
    };
    let rules = Arc::clone(&state.header_rules);
    let prefetch = Arc::clone(&state.proxy_prefetch);
    tauri::async_runtime::spawn(async move {
        prefetch_media_url(client, rules, prefetch, url, referer).await;
    });
}

#[tauri::command]
fn native_proxy_cancel_prefetch(state: State<'_, AppState>) {
    state.proxy_prefetch.cancel_all();
}

#[tauri::command]
fn native_app_info(app: AppHandle, state: State<'_, AppState>) -> AppInfo {
    AppInfo {
        version: app.package_info().version.to_string(),
        electron: "Tauri 2".to_string(),
        chrome: "WebView2".to_string(),
        node: format!("Rust {}", env!("CARGO_PKG_VERSION")),
        platform: format!("{} {}", std::env::consts::OS, std::env::consts::ARCH),
        user_data: state.data_dir.to_string_lossy().to_string(),
    }
}

#[tauri::command]
fn native_open_external(app: AppHandle, url: String) -> Result<(), String> {
    if !url.starts_with("http://") && !url.starts_with("https://") {
        return Err("仅支持打开 http/https 链接".to_string());
    }
    app.opener()
        .open_url(&url, None::<&str>)
        .map_err(|e| format!("无法打开外部链接：{}", e))
}

#[tauri::command]
fn native_window_get_top(window: WebviewWindow) -> bool {
    window.is_always_on_top().unwrap_or(false)
}

#[tauri::command]
fn native_window_set_top(window: WebviewWindow, on_top: bool) -> Result<bool, String> {
    window
        .set_always_on_top(on_top)
        .map_err(|e| format!("设置窗口置顶失败：{}", e))?;
    Ok(window.is_always_on_top().unwrap_or(on_top))
}

#[tauri::command]
async fn native_pick_file(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<Option<String>, String> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    app.dialog()
        .file()
        .set_title("选择配置文件")
        .add_filter("JSON 配置", &["json"])
        .pick_file(move |picked| {
            let _ = tx.send(picked.and_then(|file| file.into_path().ok()));
        });
    let picked = rx.await.map_err(|_| "文件选择已取消".to_string())?;
    let Some(path) = picked else { return Ok(None) };
    let allowed = Arc::clone(&state.allowed_configs);
    let manifest = state.data_dir.join(AUTHORIZED_CONFIGS);
    tokio::task::spawn_blocking(move || {
        let canonical = canonical_config(&path)?;
        let mut allowed = allowed.lock().map_err(|e| e.to_string())?;
        if !allowed.contains(&canonical) {
            let mut updated = allowed.clone();
            updated.insert(canonical);
            let json = serde_json::to_vec(&updated).map_err(|e| e.to_string())?;
            write_atomic(&manifest, &json).map_err(|e| format!("无法保存配置文件授权：{e}"))?;
            *allowed = updated;
        }
        Ok(Some(path.to_string_lossy().into_owned()))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
fn native_detect_players() -> Vec<PlayerInfo> {
    detect_players()
}

#[tauri::command]
fn native_open_player(req: OpenPlayerRequest) -> Result<OpenPlayerResult, String> {
    open_in_player(req)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .setup(|app| {
            let data_dir = resolve_data_dir(app.handle())?;
            let allowed_configs = fs::read(data_dir.join(AUTHORIZED_CONFIGS))
                .ok()
                .and_then(|data| serde_json::from_slice(&data).ok())
                .unwrap_or_default();
            let http_client = reqwest::Client::builder()
                .redirect(reqwest::redirect::Policy::limited(10))
                .connect_timeout(Duration::from_secs(10))
                .pool_idle_timeout(Duration::from_secs(60))
                .tcp_keepalive(Duration::from_secs(30))
                .build()
                .expect("failed to build reqwest client");
            let direct_client = direct_http_client()
                .redirect(reqwest::redirect::Policy::limited(10))
                .connect_timeout(Duration::from_secs(10))
                .pool_idle_timeout(Duration::from_secs(60))
                .tcp_keepalive(Duration::from_secs(30))
                .build()
                .expect("failed to build direct reqwest client");
            let header_rules = Arc::new(RwLock::new(Vec::<HeaderRule>::new()));

            let proxy_key = new_signing_key()?;
            let proxy_handle = tauri::async_runtime::block_on(start_proxy_server(
                proxy_key.clone(),
                header_rules.clone(),
            ))
            .ok();
            let (proxy_port, proxy_client, proxy_prefetch) = match proxy_handle {
                Some(handle) => (handle.port, Some(handle.client), handle.prefetch),
                None => (0, None, Arc::new(PrefetchManager::new(PrefetchConfig::default()))),
            };

            app.manage(AppState {
                data_dir,
                http_client,
                direct_client,
                http_slots: tokio::sync::Semaphore::new(12),
                bg_http_slots: tokio::sync::Semaphore::new(6),
                allowed_configs: Arc::new(Mutex::new(allowed_configs)),
                proxy_port,
                proxy_key,
                proxy_client,
                proxy_prefetch,
                header_rules,
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            native_http_request,
            native_live_request,
            native_store_read,
            native_store_write,
            native_read_text_file,
            native_proxy_info,
            native_proxy_link,
            native_set_header_rules,
            native_set_prefetch_config,
            native_proxy_prefetch,
            native_proxy_cancel_prefetch,
            native_app_info,
            native_open_external,
            native_window_get_top,
            native_window_set_top,
            native_pick_file,
            native_detect_players,
            native_open_player,
        ])
        .build(tauri::generate_context!())
        .expect("error while building Tauri application")
        .run(|app, event| {
            if let RunEvent::ExitRequested {
                code: None, api, ..
            } = event
            {
                if let Some(window) = app.get_webview_window("main") {
                    api.prevent_exit();
                    let _ = window.close();
                }
            }
        });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_only_authorized_bounded_json_files() {
        let dir = tempfile::tempdir().unwrap();
        let config = dir.path().join("config.json");
        fs::write(&config, b"{}").unwrap();
        let allowlist = Mutex::new(HashSet::new());
        assert!(read_authorized_config(config.clone(), &allowlist).is_err());
        allowlist
            .lock()
            .unwrap()
            .insert(config.canonicalize().unwrap());
        assert_eq!(
            read_authorized_config(config.clone(), &allowlist).unwrap(),
            "{}"
        );
        fs::OpenOptions::new()
            .write(true)
            .open(&config)
            .unwrap()
            .set_len(MAX_TEXT_BYTES as u64 + 1)
            .unwrap();
        assert!(read_authorized_config(config, &allowlist).is_err());
    }
}
