//! Only the standalone daemon installs the fallback. Library users (including iOS)
//! must not assume their own executable implements ripgrep.
use std::collections::HashMap;
use std::env;
use std::path::PathBuf;
use std::sync::OnceLock;

static RG_BIN: OnceLock<PathBuf> = OnceLock::new();

/// Keep this private directory alive for the lifetime of the daemon. In particular,
/// never write next to the executable (signed app bundles and read-only guests).
#[cfg(not(target_os = "ios"))]
pub fn install() -> std::io::Result<tempfile::TempDir> {
    let exe = env::current_exe()?;
    let mut builder = tempfile::Builder::new();
    builder.prefix("shuvix-bin-");
    #[cfg(unix)]
    builder.permissions(std::os::unix::fs::PermissionsExt::from_mode(0o700));
    let dir = builder.tempdir()?;
    #[cfg(unix)]
    std::os::unix::fs::symlink(exe, dir.path().join("rg"))?;
    #[cfg(windows)]
    {
        // Hard links require no developer mode. TEMP can be on another volume.
        let link = dir.path().join("rg.exe");
        if std::fs::hard_link(&exe, &link).is_err() {
            std::fs::copy(exe, link)?;
        }
    }
    RG_BIN
        .set(dir.path().to_owned())
        .map_err(|_| std::io::Error::other("rg already installed"))?;
    Ok(dir)
}

/// The desktop sends a complete environment, remote shells usually inherit one.
/// Keep user-installed ripgrep first and honor an explicitly cleared environment.
pub(crate) fn add_fallback(vars: &mut HashMap<String, String>, clear_env: bool) {
    let Some(dir) = RG_BIN.get() else { return };
    let name = vars
        .keys()
        .find(|k| *k == "PATH" || (cfg!(windows) && k.eq_ignore_ascii_case("PATH")))
        .cloned()
        .unwrap_or_else(|| "PATH".into());
    let path = match vars.get(&name) {
        Some(value) => value.clone(),
        None if clear_env => return,
        None => env::var("PATH").unwrap_or_else(|_| {
            if cfg!(unix) {
                "/usr/local/bin:/usr/bin:/bin".into()
            } else {
                String::new()
            }
        }),
    };
    let mut paths: Vec<_> = if path.is_empty() {
        vec![]
    } else {
        env::split_paths(&path).collect()
    };
    if paths.contains(dir) {
        return;
    }
    paths.push(dir.clone());
    if let Ok(updated) = env::join_paths(paths) {
        if let Ok(updated) = updated.into_string() {
            vars.insert(name, updated);
        }
    }
}
