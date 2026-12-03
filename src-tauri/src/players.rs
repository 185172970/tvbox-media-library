use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::process::Command;

use serde::{Deserialize, Serialize};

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
    "MPC-HC",
    "MPC-BE",
    "KMPlayer",
    "SMPlayer",
];

fn program_roots() -> Vec<PathBuf> {
    let mut roots = Vec::new();
    for key in ["ProgramFiles", "ProgramFiles(x86)", "ProgramW6432", "LOCALAPPDATA"] {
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
                [under(&["SMPlayer", "smplayer.exe"]), on_path("smplayer.exe")].concat(),
            ),
        ]
    } else {
        vec![
            ("mpv", on_path("mpv")),
            ("VLC", on_path("vlc")),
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
        let prog_id = stdout
            .lines()
            .find_map(|line| {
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
            if Path::new(&exe).is_file() && seen_paths.insert(exe.to_ascii_lowercase()) {
                let name = Path::new(&exe)
                    .file_stem()
                    .and_then(|s| s.to_str())
                    .unwrap_or("外部播放器")
                    .to_string();
                found.push(PlayerInfo {
                    name,
                    path: exe,
                    source: "registry".to_string(),
                });
            }
        }
    }
    found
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
            if p.is_file() {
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

pub fn open_in_player(req: OpenPlayerRequest) -> Result<OpenPlayerResult, String> {
    let url = req.url.trim();
    if url.is_empty() {
        return Err("播放地址为空".to_string());
    }
    let title = req.title.unwrap_or_else(|| "TVBox".to_string());

    let (exe_path, player_name) = if let Some(custom) = req.command.filter(|s| !s.trim().is_empty())
    {
        let trimmed = custom.trim().to_string();
        let label = Path::new(&trimmed)
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or(&trimmed)
            .to_string();
        (trimmed, label)
    } else {
        let detected = detect_players();
        if detected.is_empty() {
            return Err("未检测到本机播放器（PotPlayer / mpv / VLC），请在「设置」里填写播放器路径".to_string());
        }
        let prefer: Vec<String> = req
            .prefer
            .filter(|v| !v.is_empty())
            .unwrap_or_else(|| DEFAULT_PREFER.iter().map(|s| s.to_string()).collect());
        let picked = prefer
            .iter()
            .find_map(|want| {
                detected
                    .iter()
                    .find(|d| d.name.eq_ignore_ascii_case(want))
            })
            .unwrap_or(&detected[0]);
        (picked.path.clone(), picked.name.clone())
    };

    let template = req
        .args
        .filter(|v| !v.is_empty())
        .unwrap_or_else(|| vec!["{url}".to_string()]);
    let args: Vec<String> = template
        .into_iter()
        .map(|a| a.replace("{url}", url).replace("{title}", &title))
        .collect();

    spawn_detached(&exe_path, &args)?;
    Ok(OpenPlayerResult {
        player: player_name,
        args,
    })
}
