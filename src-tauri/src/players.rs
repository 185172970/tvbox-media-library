use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::process::Command;

use serde::{Deserialize, Serialize};
use url::Url;

#[derive(Debug, Clone, Serialize)]
pub struct PlayerInfo {
    pub name: String,
    pub path: String,
    pub source: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenPlayerRequest {
    pub url: String,
    pub title: Option<String>,
    pub command: Option<String>,
    pub args: Option<Vec<String>>,
    pub prefer: Option<Vec<String>>,
}

#[derive(Debug, Serialize)]
pub struct OpenPlayerResult {
    pub player: String,
    pub args: Vec<String>,
}

const DEFAULT_PREFER: &[&str] = &[
    "PotPlayer",
    "mpv",
    "VLC",
    "IINA",
    "MPC-HC",
    "MPC-BE",
    "KMPlayer",
    "SMPlayer",
];

fn program_roots() -> Vec<PathBuf> {
    let mut roots = Vec::new();
    for key in [
        "ProgramFiles",
        "ProgramFiles(x86)",
        "ProgramW6432",
        "LOCALAPPDATA",
    ] {
        if let Ok(val) = std::env::var(key) {
            if !val.is_empty() {
                roots.push(PathBuf::from(&val));
                if key == "LOCALAPPDATA" {
                    roots.push(PathBuf::from(&val).join("Programs"));
                }
            }
        }
    }
    roots
}

fn path_dirs() -> Vec<PathBuf> {
    let sep = if cfg!(windows) { ';' } else { ':' };
    std::env::var("PATH")
        .unwrap_or_default()
        .split(sep)
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
        .filter(|p| p.is_absolute())
        .collect()
}

fn candidates() -> Vec<(&'static str, Vec<PathBuf>)> {
    let roots = program_roots();
    let paths = path_dirs();
    let under = |parts: &[&str]| -> Vec<PathBuf> {
        roots
            .iter()
            .map(|r| {
                let mut p = r.clone();
                for seg in parts {
                    p.push(seg);
                }
                p
            })
            .collect()
    };
    let on_path = |exe: &str| -> Vec<PathBuf> { paths.iter().map(|d| d.join(exe)).collect() };

    if cfg!(windows) {
        vec![
            (
                "PotPlayer",
                [
                    under(&["DAUM", "PotPlayer", "PotPlayerMini64.exe"]),
                    under(&["DAUM", "PotPlayer", "PotPlayerMini.exe"]),
                    under(&["PotPlayer", "PotPlayerMini64.exe"]),
                    under(&["PotPlayer", "PotPlayerMini.exe"]),
                    on_path("PotPlayerMini64.exe"),
                ]
                .concat(),
            ),
            (
                "mpv",
                [
                    under(&["mpv", "mpv.exe"]),
                    under(&["mpv-player", "mpv.exe"]),
                    under(&["mpv.net", "mpvnet.exe"]),
                    on_path("mpv.exe"),
                ]
                .concat(),
            ),
            (
                "VLC",
                [under(&["VideoLAN", "VLC", "vlc.exe"]), on_path("vlc.exe")].concat(),
            ),
            (
                "MPC-HC",
                [
                    under(&["MPC-HC", "mpc-hc64.exe"]),
                    under(&["MPC-HC64", "mpc-hc64.exe"]),
                    under(&["K-Lite Codec Pack", "MPC-HC64", "mpc-hc64.exe"]),
                    on_path("mpc-hc64.exe"),
                ]
                .concat(),
            ),
            (
                "MPC-BE",
                [
                    under(&["MPC-BE x64", "mpc-be64.exe"]),
                    on_path("mpc-be64.exe"),
                ]
                .concat(),
            ),
            (
                "KMPlayer",
                [
                    under(&["The KMPlayer", "KMPlayer64.exe"]),
                    under(&["KMPlayer", "KMPlayer.exe"]),
                    on_path("KMPlayer64.exe"),
                ]
                .concat(),
            ),
            (
                "SMPlayer",
                [
                    under(&["SMPlayer", "smplayer.exe"]),
                    on_path("smplayer.exe"),
                ]
                .concat(),
            ),
        ]
    } else {
        let mut app_roots = Vec::new();
        if cfg!(target_os = "macos") {
            app_roots.push(PathBuf::from("/Applications"));
            if let Some(home) = std::env::var_os("HOME") {
                app_roots.push(PathBuf::from(home).join("Applications"));
            }
        }
        let app_bins = |bundle: &str, binary: &str| -> Vec<PathBuf> {
            app_roots
                .iter()
                .map(|root| root.join(bundle).join("Contents/MacOS").join(binary))
                .collect()
        };
        vec![
            ("mpv", [on_path("mpv"), app_bins("mpv.app", "mpv")].concat()),
            ("VLC", [on_path("vlc"), app_bins("VLC.app", "VLC")].concat()),
            ("IINA", app_bins("IINA.app", "iina-cli")),
            ("SMPlayer", on_path("smplayer")),
        ]
    }
}

#[cfg(target_os = "windows")]
fn detect_registry_players() -> Vec<PlayerInfo> {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;

    let mut found = Vec::new();
    let mut seen_paths = HashSet::new();

    for ext in [".mkv", ".mp4", ".ts", ".flv"] {
        let key = format!(
            r"HKCU\Software\Microsoft\Windows\CurrentVersion\Explorer\FileExts\{}\UserChoice",
            ext
        );
        let out = Command::new("reg")
            .args(["query", &key, "/v", "ProgId"])
            .creation_flags(CREATE_NO_WINDOW)
            .output();
        let stdout = match out {
            Ok(o) if o.status.success() => String::from_utf8_lossy(&o.stdout).to_string(),
            _ => continue,
        };
        let prog_id = stdout.lines().find_map(|line| {
            let parts: Vec<&str> = line.split_whitespace().collect();
            if parts.len() >= 3 && parts[0].eq_ignore_ascii_case("ProgId") {
                Some(parts[2].to_string())
            } else {
                None
            }
        });
        let Some(prog_id) = prog_id else { continue };
        let lower = prog_id.to_ascii_lowercase();
        if lower.starts_with("msedge")
            || lower.starts_with("chrome")
            || lower.starts_with("firefox")
            || lower.starts_with("wmp11")
            || lower.starts_with("appx")
        {
            continue;
        }
        let cmd_key = format!(r"HKCR\{}\shell\open\command", prog_id);
        let cmd_out = Command::new("reg")
            .args(["query", &cmd_key, "/ve"])
            .creation_flags(CREATE_NO_WINDOW)
            .output();
        let cmd_stdout = match cmd_out {
            Ok(o) if o.status.success() => String::from_utf8_lossy(&o.stdout).to_string(),
            _ => continue,
        };
        if let Some(exe) = extract_exe_from_reg(&cmd_stdout) {
            let path = Path::new(&exe);
            let name = path
                .file_name()
                .and_then(|value| value.to_str())
                .map(str::to_ascii_lowercase);
            let Some(name) = name.as_deref().and_then(known_windows_player) else {
                continue;
            };
            if path.is_absolute() && path.is_file() && seen_paths.insert(exe.to_ascii_lowercase()) {
                found.push(PlayerInfo {
                    name: name.to_string(),
                    path: exe,
                    source: "registry".to_string(),
                });
            }
        }
    }
    found
}

#[cfg(target_os = "windows")]
fn known_windows_player(binary: &str) -> Option<&'static str> {
    match binary {
        "potplayermini64.exe" | "potplayermini.exe" => Some("PotPlayer"),
        "mpv.exe" | "mpvnet.exe" => Some("mpv"),
        "vlc.exe" => Some("VLC"),
        "mpc-hc64.exe" | "mpc-hc.exe" => Some("MPC-HC"),
        "mpc-be64.exe" | "mpc-be.exe" => Some("MPC-BE"),
        "kmplayer64.exe" | "kmplayer.exe" => Some("KMPlayer"),
        "smplayer.exe" => Some("SMPlayer"),
        _ => None,
    }
}

#[cfg(target_os = "windows")]
fn extract_exe_from_reg(stdout: &str) -> Option<String> {
    for line in stdout.lines() {
        if !line.contains("REG_") {
            continue;
        }
        if let Some(start) = line.find('"') {
            let rest = &line[start + 1..];
            if let Some(end) = rest.find('"') {
                let candidate = &rest[..end];
                if candidate.to_ascii_lowercase().ends_with(".exe") {
                    return Some(candidate.to_string());
                }
            }
        }
    }
    None
}

#[cfg(not(target_os = "windows"))]
fn detect_registry_players() -> Vec<PlayerInfo> {
    Vec::new()
}

pub fn detect_players() -> Vec<PlayerInfo> {
    let mut found = Vec::new();
    let mut seen = HashSet::new();

    for (name, paths) in candidates() {
        for p in paths {
            if p.is_absolute() && p.is_file() {
                let s = p.to_string_lossy().to_string();
                if seen.insert(s.to_ascii_lowercase()) {
                    found.push(PlayerInfo {
                        name: name.to_string(),
                        path: s,
                        source: "scan".to_string(),
                    });
                }
                break;
            }
        }
    }

    for reg_player in detect_registry_players() {
        if seen.insert(reg_player.path.to_ascii_lowercase()) {
            found.push(reg_player);
        }
    }

    found
}

fn spawn_detached(exe: &str, args: &[String]) -> Result<(), String> {
    let mut cmd = Command::new(exe);
    cmd.args(args);
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const DETACHED_PROCESS: u32 = 0x0000_0008;
        cmd.creation_flags(DETACHED_PROCESS);
    }
    cmd.spawn()
        .map(|_| ())
        .map_err(|e| format!("无法启动播放器「{}」：{}", exe, e))
}

fn playback_url(raw: &str) -> Result<Url, String> {
    let raw = raw.trim();
    let url = Url::parse(raw).map_err(|_| "无效的外部播放地址".to_string())?;
    if raw.len() > 8192
        || raw.chars().any(char::is_control)
        || !matches!(url.scheme(), "http" | "https" | "rtsp" | "rtmp" | "rtmps")
        || !url.has_host()
    {
        return Err("仅支持有效的 HTTP、HTTPS、RTSP、RTMP 或 RTMPS 播放地址".to_string());
    }
    Ok(url)
}

fn player_args(player: &str, url: &Url, req: &OpenPlayerRequest) -> Result<Vec<String>, String> {
    let Some(template) = req.args.as_ref().filter(|args| !args.is_empty()) else {
        return Ok(vec![url.to_string()]);
    };
    if template.len() > 8
        || template
            .iter()
            .filter(|arg| arg.as_str() == "{url}")
            .count()
            != 1
    {
        return Err("播放器参数须包含一个独立的 {url}，并且最多 8 项".to_string());
    }
    template
        .iter()
        .map(|arg| match (player, arg.as_str()) {
            (_, "{url}") => Ok(url.to_string()),
            ("mpv", "--fullscreen" | "--no-fullscreen" | "--fs" | "--no-fs")
            | ("VLC", "--fullscreen" | "--no-fullscreen")
            | ("PotPlayer" | "MPC-HC" | "MPC-BE", "/fullscreen") => Ok(arg.clone()),
            ("mpv", "--force-media-title={title}") => {
                let title: String = req
                    .title
                    .as_deref()
                    .unwrap_or("TVBox")
                    .chars()
                    .filter(|ch| !ch.is_control())
                    .take(512)
                    .collect();
                Ok(format!("--force-media-title={title}"))
            }
            _ => Err(format!("{} 不支持该播放器参数，请在设置中调整", player)),
        })
        .collect()
}

pub fn open_in_player(req: OpenPlayerRequest) -> Result<OpenPlayerResult, String> {
    let url = playback_url(&req.url)?;
    let detected = detect_players();
    let picked = if let Some(command) = req
        .command
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let command = Path::new(command);
        if !command.is_absolute() {
            return Err("请从设置中选择已检测到的本机播放器".to_string());
        }
        let selected = command
            .canonicalize()
            .map_err(|_| "原播放器路径不可用，请重新检测".to_string())?;
        detected
            .iter()
            .find(|player| {
                Path::new(&player.path)
                    .canonicalize()
                    .is_ok_and(|path| path == selected)
            })
            .ok_or_else(|| "请从设置中选择已检测到的本机播放器".to_string())?
    } else {
        let prefer = req.prefer.as_ref().filter(|v| !v.is_empty());
        let names: Vec<&str> = prefer
            .map(|names| names.iter().map(String::as_str).collect())
            .unwrap_or_else(|| DEFAULT_PREFER.to_vec());
        names
            .iter()
            .find_map(|want| detected.iter().find(|d| d.name.eq_ignore_ascii_case(want)))
            .or_else(|| detected.first())
            .ok_or_else(|| "未检测到受支持的本机播放器，请在设置中重新检测".to_string())?
    };

    let args = player_args(&picked.name, &url, &req)?;
    spawn_detached(&picked.path, &args)?;
    Ok(OpenPlayerResult {
        player: picked.name.clone(),
        args,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_media_protocol_and_fixed_arguments() {
        assert!(playback_url("file:///movie.mp4").is_err());
        assert!(playback_url("invalid-media-address").is_err());
        let url = playback_url("https://media.example/video.mp4").unwrap();
        let mut req = OpenPlayerRequest {
            url: url.to_string(),
            title: Some("电影 标题".into()),
            command: None,
            args: Some(vec!["--fullscreen".into(), "{url}".into()]),
            prefer: None,
        };
        assert_eq!(
            player_args("VLC", &url, &req).unwrap(),
            ["--fullscreen", url.as_str()]
        );
        req.args = Some(vec!["--fullscreen".into()]);
        assert!(player_args("VLC", &url, &req).is_err());
    }
}
