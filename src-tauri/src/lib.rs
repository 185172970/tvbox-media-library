mod players;
mod proxy;

use std::collections::HashMap;
use std::fs;
use std::path::PathBuf;
use std::sync::{Arc, RwLock};
use std::time::Duration;

use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine;
use futures_util::StreamExt;
use reqwest::header::{HeaderMap, HeaderName, HeaderValue};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager, State, WebviewWindow};
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_opener::OpenerExt;

use crate::players::{detect_players, open_in_player, OpenPlayerRequest, OpenPlayerResult, PlayerInfo};
use crate::proxy::{new_signing_key, sign_media_link, start_proxy_server, HeaderRule, SigningKey, DEFAULT_UA};

struct AppState {
    data_dir: PathBuf,
    http_client: reqwest::Client,
    proxy_port: u16,
    proxy_key: SigningKey,
    header_rules: Arc<RwLock<Vec<HeaderRule>>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct NativeHttpRequest {
    url: String,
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
    let method_str = req.method.unwrap_or_else(|| "GET".to_string()).to_uppercase();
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

    let timeout = Duration::from_millis(req.timeout_ms.unwrap_or(12_000).max(500));
    let mut builder = state
        .http_client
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

    let body_bytes = match req.max_bytes {
        Some(0) => Vec::new(),
        Some(limit) => {
            let mut buf = Vec::with_capacity(limit.min(65_536));
            let mut stream = resp.bytes_stream();
            while let Some(chunk) = stream.next().await {
                let chunk = chunk.map_err(|e| e.to_string())?;
                let remain = limit.saturating_sub(buf.len());
                if remain == 0 {
                    break;
                }
                if chunk.len() >= remain {
                    buf.extend_from_slice(&chunk[..remain]);
                    break;
                }
                buf.extend_from_slice(&chunk);
            }
            buf
        }
        None => resp
            .bytes()
            .await
            .map_err(|e| e.to_string())?
            .to_vec(),
    };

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

#[tauri::command]
async fn native_store_write(
    state: State<'_, AppState>,
    name: String,
    content: String,
) -> Result<(), String> {
    let safe = sanitize_store_name(&name)?;
    tokio::fs::create_dir_all(&state.data_dir)
        .await
        .map_err(|e| format!("创建数据目录失败：{}", e))?;
    let path = state.data_dir.join(format!("{}.json", safe));
    let tmp = state.data_dir.join(format!("{}.json.tmp", safe));
    tokio::fs::write(&tmp, content.as_bytes())
        .await
        .map_err(|e| format!("写入 {}.json.tmp 失败：{}", safe, e))?;
    tokio::fs::rename(&tmp, &path)
        .await
        .map_err(|e| format!("落盘 {}.json 失败：{}", safe, e))?;
    Ok(())
}

#[tauri::command]
async fn native_read_text_file(path: String) -> Result<String, String> {
    tokio::fs::read_to_string(&path)
        .await
        .map_err(|e| format!("读取本地文件失败（{}）：{}", path, e))
}

#[tauri::command]
fn native_proxy_info(state: State<'_, AppState>) -> ProxyInfo {
    ProxyInfo {
        port: state.proxy_port,
        base_url: format!("http://127.0.0.1:{}", state.proxy_port),
    }
}

#[tauri::command]
fn native_proxy_link(state: State<'_, AppState>, url: String, referer: Option<String>) -> Option<String> {
    sign_media_link(state.proxy_port, &state.proxy_key, &url, referer.as_deref())
}

#[tauri::command]
fn native_set_header_rules(state: State<'_, AppState>, rules: Vec<HeaderRule>) {
    if let Ok(mut guard) = state.header_rules.write() {
        *guard = rules;
    }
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
async fn native_pick_file(app: AppHandle) -> Result<Option<String>, String> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    app.dialog()
        .file()
        .set_title("选择配置文件")
        .add_filter("JSON 配置", &["json"])
        .pick_file(move |picked| {
            let result = picked.and_then(|fp| fp.into_path().ok().map(|p| p.to_string_lossy().to_string()));
            let _ = tx.send(result);
        });
    rx.await.map_err(|_| "文件选择已取消".to_string())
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
            let http_client = reqwest::Client::builder()
                .redirect(reqwest::redirect::Policy::limited(10))
                .build()
                .expect("failed to build reqwest client");
            let header_rules = Arc::new(RwLock::new(Vec::<HeaderRule>::new()));

            let proxy_key = new_signing_key()?;
            let proxy_port = tauri::async_runtime::block_on(start_proxy_server(
                proxy_key.clone(),
                header_rules.clone(),
            ))
            .unwrap_or(0);

            app.manage(AppState {
                data_dir,
                http_client,
                proxy_port,
                proxy_key,
                header_rules,
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            native_http_request,
            native_store_read,
            native_store_write,
            native_read_text_file,
            native_proxy_info,
            native_proxy_link,
            native_set_header_rules,
            native_app_info,
            native_open_external,
            native_window_get_top,
            native_window_set_top,
            native_pick_file,
            native_detect_players,
            native_open_player,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
