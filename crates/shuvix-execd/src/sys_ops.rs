use crate::protocol::{constant_time_eq, SepError, DEFAULT_MAX_FRAME_BYTES, PROTOCOL_VERSION};
use serde::{Deserialize, Serialize};
use std::env;

#[derive(Debug, Deserialize)]
pub struct HelloParams {
    pub protocol_min: u8,
    pub protocol_max: u8,
    #[serde(default)]
    pub auth_token: Option<String>,
    #[serde(default)]
    pub max_frame_bytes: Option<usize>,
}

#[derive(Debug, Serialize)]
pub struct HelloResult {
    pub protocol: u8,
    pub version: String,
    pub os: String,
    pub arch: String,
    pub shell: String,
    pub home_dir: String,
    pub temp_dir: String,
    pub tool_results_dir: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub workspace_root: Option<String>,
    pub pid: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub uid: Option<u32>,
    pub max_frame_bytes: usize,
    pub capabilities: Vec<String>,
}

pub fn handle_hello(
    params: HelloParams,
    expected_token: Option<&str>,
) -> Result<(HelloResult, usize), SepError> {
    if params.protocol_min > PROTOCOL_VERSION || params.protocol_max < PROTOCOL_VERSION {
        return Err(SepError::new(
            "EINVAL",
            format!(
                "incompatible SEP protocol range [{}, {}]; daemon supports {}",
                params.protocol_min, params.protocol_max, PROTOCOL_VERSION
            ),
        ));
    }

    if let Some(expected) = expected_token {
        let provided = params.auth_token.as_deref().unwrap_or("");
        if !constant_time_eq(expected.as_bytes(), provided.as_bytes()) {
            return Err(SepError::new("AUTH_FAILED", "invalid auth token"));
        }
    }

    let max_frame = params
        .max_frame_bytes
        .unwrap_or(DEFAULT_MAX_FRAME_BYTES)
        .clamp(64 * 1024, 64 * 1024 * 1024);

    let os = match env::consts::OS {
        "macos" => "darwin",
        other => other,
    }
    .to_string();

    let arch = match env::consts::ARCH {
        "aarch64" => "arm64",
        "x86_64" => "x64",
        other => other,
    }
    .to_string();

    let shell = default_shell();
    let home_dir = home_directory();
    let temp_dir = env::temp_dir().to_string_lossy().into_owned();
    let tool_results_dir = tool_results_directory().to_string_lossy().into_owned();
    let workspace_root = env::var("SHUVIX_WORKSPACE_DIR")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());

    #[cfg(unix)]
    let uid = Some(unsafe { libc::geteuid() });
    #[cfg(not(unix))]
    let uid = None;

    #[allow(unused_mut)]
    let mut capabilities = vec![
        "fs".to_string(),
        "grep".to_string(),
        "list_files".to_string(),
        "exec".to_string(),
        "pty".to_string(),
    ];
    #[cfg(target_os = "macos")]
    capabilities.push("seatbelt_wrap".to_string());
    #[cfg(windows)]
    capabilities.push("job_object".to_string());

    Ok((
        HelloResult {
            protocol: PROTOCOL_VERSION,
            version: env!("CARGO_PKG_VERSION").to_string(),
            os,
            arch,
            shell,
            home_dir,
            temp_dir,
            tool_results_dir,
            workspace_root,
            pid: std::process::id(),
            uid,
            max_frame_bytes: max_frame,
            capabilities,
        },
        max_frame,
    ))
}

pub fn default_shell() -> String {
    #[cfg(windows)]
    {
        env::var("COMSPEC").unwrap_or_else(|_| "powershell.exe".to_string())
    }
    #[cfg(not(windows))]
    {
        if let Ok(sh) = env::var("SHELL") {
            if !sh.trim().is_empty() && std::path::Path::new(&sh).exists() {
                return sh;
            }
        }
        for candidate in ["/bin/zsh", "/bin/bash", "/bin/sh"] {
            if std::path::Path::new(candidate).exists() {
                return candidate.to_string();
            }
        }
        "/bin/sh".to_string()
    }
}

pub fn home_directory() -> String {
    #[cfg(windows)]
    {
        env::var("USERPROFILE")
            .or_else(|_| env::var("HOME"))
            .unwrap_or_else(|_| "C:\\".to_string())
    }
    #[cfg(not(windows))]
    {
        env::var("HOME").unwrap_or_else(|_| "/".to_string())
    }
}

/// Execution-plane root directory for `shuvix://tool-result/...` files.
/// Honors `SHUVIX_TOOL_RESULTS_DIR` when set to an absolute path; otherwise defaults to
/// `<temp_dir>/shuvix-tool-results`.
pub fn tool_results_directory() -> std::path::PathBuf {
    if let Ok(raw) = env::var("SHUVIX_TOOL_RESULTS_DIR") {
        let trimmed = raw.trim();
        if !trimmed.is_empty() {
            let p = std::path::PathBuf::from(trimmed);
            if p.is_absolute() {
                return p;
            }
        }
    }
    env::temp_dir().join("shuvix-tool-results")
}
