use serde::{Deserialize, Serialize};
use std::process::Stdio;
use std::time::Duration;
use tokio::io::AsyncWriteExt;

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LiveBridgeRequest {
    operation: String,
    channel_id: Option<String>,
    user_id: String,
}

fn valid_channel_id(id: &str) -> bool {
    let simple = |value: &str, max: usize| !value.is_empty() && value.len() <= max
        && value.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_');
    simple(id, 128) || ["/douyu/", "/yy/", "/huya/"].iter()
        .any(|prefix| id.strip_prefix(prefix).is_some_and(|room| simple(room, 64)))
}

fn validate(req: &LiveBridgeRequest) -> bool {
    req.user_id.len() == 36
        && req.user_id.bytes().all(|b| b.is_ascii_hexdigit() || b == b'-')
        && match req.operation.as_str() {
            "catalog" => true,
            "resolve" => req.channel_id.as_ref().is_some_and(|id| {
                valid_channel_id(id)
            }),
            _ => false,
        }
}

pub async fn request(req: LiveBridgeRequest) -> Result<serde_json::Value, String> {
    if !validate(&req) {
        return Err("无效的直播取流参数".into());
    }
    let exe = if cfg!(windows) { "live-bridge.exe" } else { "live-bridge" };
    let path = if cfg!(debug_assertions) {
        let triple = if cfg!(target_os = "windows") { "x86_64-pc-windows-msvc" }
            else if cfg!(all(target_os = "macos", target_arch = "aarch64")) { "aarch64-apple-darwin" }
            else if cfg!(target_os = "macos") { "x86_64-apple-darwin" }
            else { "x86_64-unknown-linux-gnu" };
        std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("binaries")
            .join(format!("live-bridge-{triple}{}", if cfg!(windows) { ".exe" } else { "" }))
    } else {
        std::env::current_exe().map_err(|_| "无法定位直播桥接组件")?
            .parent().ok_or("无法定位直播桥接组件")?.join(exe)
    };
    let mut command = tokio::process::Command::new(path);
    command.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null()).kill_on_drop(true);
    #[cfg(windows)]
    command.creation_flags(0x08000000); // CREATE_NO_WINDOW
    let mut child = command.spawn().map_err(|_| "直播桥接组件未安装，请重新安装完整桌面版")?;
    let content = serde_json::to_vec(&req).map_err(|_| "直播取流参数无效")?;
    let mut stdin = child.stdin.take().ok_or("无法打开直播桥接组件")?;
    stdin.write_all(&content).await.map_err(|_| "发送直播取流参数失败")?;
    drop(stdin);
    let output = tokio::time::timeout(Duration::from_secs(25), child.wait_with_output()).await
        .map_err(|_| "直播取流超时，请检查 UDP 网络或稍后重试")?
        .map_err(|_| "直播取流组件异常退出")?;
    if !output.status.success() || output.stdout.len() > 4 * 1024 * 1024 + 1024 {
        return Err("直播取流组件返回无效数据".into());
    }
    let mut result: serde_json::Value = serde_json::from_slice(&output.stdout)
        .map_err(|_| "直播取流组件返回无效数据")?;
    if let Some(err) = result.get("error").and_then(|v| v.as_str()) {
        return Err(err.chars().take(160).collect());
    }
    Ok(result.get_mut("data").ok_or("直播服务未返回数据")?.take())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn bridge_accepts_only_catalog_and_channel_ids() {
        let mut req = LiveBridgeRequest { operation: "resolve".into(), channel_id: Some("n88aa83".into()),
            user_id: "00000000-0000-4000-8000-000000000000".into() };
        assert!(validate(&req));
        req.channel_id = Some("/douyu/1226741".into()); assert!(validate(&req));
        for bad in ["../m3u", "x&url=http://127.0.0.1", "", "a\nHeader: value"] {
            req.channel_id = Some(bad.into()); assert!(!validate(&req));
        }
        req.operation = "http://arbitrary-host".into(); assert!(!validate(&req));
    }
}
