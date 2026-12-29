use crate::protocol::{CreditGate, Frame, SepError};
use crate::sys_ops::tool_results_directory;
use globset::{GlobBuilder, GlobSetBuilder};
use grep_regex::RegexMatcherBuilder;
use grep_searcher::sinks::UTF8;
use grep_searcher::{BinaryDetection, SearcherBuilder};
use ignore::overrides::OverrideBuilder;
use ignore::WalkBuilder;
use serde::{Deserialize, Serialize};
use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Seek, SeekFrom, Write};
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::SyncSender;
use std::time::{SystemTime, UNIX_EPOCH};

fn time_to_ms(t: io::Result<SystemTime>) -> Option<f64> {
    t.ok()
        .and_then(|ts| ts.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_secs_f64() * 1000.0)
}

fn mtime_ms(meta: &fs::Metadata) -> f64 {
    time_to_ms(meta.modified()).unwrap_or(0.0)
}

fn strip_trailing_noop(p: &str) -> String {
    let mut s = p;
    loop {
        if s.len() <= 1 {
            break;
        }
        #[cfg(windows)]
        let trimmed = s
            .strip_suffix("\\.")
            .or_else(|| s.strip_suffix("/."))
            .or_else(|| s.strip_suffix('\\'))
            .or_else(|| s.strip_suffix('/'));
        #[cfg(not(windows))]
        let trimmed = s.strip_suffix("/.").or_else(|| s.strip_suffix('/'));
        match trimmed {
            Some(next) if !next.is_empty() => s = next,
            _ => break,
        }
    }
    s.to_string()
}

fn normalize_lexical(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for comp in path.components() {
        match comp {
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            other => out.push(other),
        }
    }
    out
}

/// Resolve a path following all symlinks (including intermediate and final chains)
/// even when the final target does not exist yet — matching Node `resolveRealPath`.
pub fn realpath_loose(path: &Path) -> PathBuf {
    let mut current = if path.is_absolute() {
        path.to_path_buf()
    } else if let Ok(cwd) = std::env::current_dir() {
        cwd.join(path)
    } else {
        path.to_path_buf()
    };

    for _hop in 0..40 {
        if let Ok(canon) = fs::canonicalize(&current) {
            return canon;
        }
        // Walk components from root, resolving symlinks as we encounter them
        let mut resolved = PathBuf::new();
        let mut restarted = false;
        let comps: Vec<Component<'_>> = current.components().collect();
        for (idx, comp) in comps.iter().enumerate() {
            match comp {
                Component::Prefix(p) => resolved.push(p.as_os_str()),
                Component::RootDir => resolved.push(comp.as_os_str()),
                Component::CurDir => {}
                Component::ParentDir => {
                    // Resolve parent physically first before popping
                    if let Ok(canon) = fs::canonicalize(&resolved) {
                        resolved = canon;
                    }
                    resolved.pop();
                }
                Component::Normal(seg) => {
                    resolved.push(seg);
                    if let Ok(lmeta) = fs::symlink_metadata(&resolved) {
                        if lmeta.file_type().is_symlink() {
                            if let Ok(target) = fs::read_link(&resolved) {
                                let base = if target.is_absolute() {
                                    target
                                } else {
                                    let parent = resolved.parent().unwrap_or_else(|| Path::new("/"));
                                    let phys_parent =
                                        fs::canonicalize(parent).unwrap_or_else(|_| parent.to_path_buf());
                                    phys_parent.join(target)
                                };
                                let mut next = base;
                                for rest in &comps[idx + 1..] {
                                    next.push(rest.as_os_str());
                                }
                                current = next;
                                restarted = true;
                                break;
                            }
                        }
                    }
                }
            }
        }
        if !restarted {
            return normalize_lexical(&resolved);
        }
    }
    normalize_lexical(&current)
}

// ─── fs.stat ──────────────────────────────────────────────────────────

#[derive(Debug, Deserialize)]
pub struct StatParams {
    pub path: String,
    #[serde(default = "default_true")]
    pub follow_symlinks: bool,
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Serialize)]
pub struct StatResult {
    pub exists: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub is_file: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub is_dir: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub is_symlink: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub size: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mtime_ms: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub atime_ms: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ctime_ms: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mode: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ino: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub dev: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub nlink: Option<u64>,
}

const SHUVIX_SCHEME: &str = "shuvix://";

fn is_shuvix_uri(raw: &str) -> bool {
    raw.len() >= SHUVIX_SCHEME.len()
        && raw.is_char_boundary(SHUVIX_SCHEME.len())
        && raw[..SHUVIX_SCHEME.len()].eq_ignore_ascii_case(SHUVIX_SCHEME)
}

fn percent_decode_segment(raw: &str) -> Result<String, SepError> {
    let bytes = raw.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            if i + 2 >= bytes.len() {
                return Err(SepError::new("EINVAL", "invalid percent-encoding in shuvix:// URI"));
            }
            let hi = (bytes[i + 1] as char).to_digit(16);
            let lo = (bytes[i + 2] as char).to_digit(16);
            match (hi, lo) {
                (Some(h), Some(l)) => {
                    out.push(((h << 4) | l) as u8);
                    i += 3;
                }
                _ => {
                    return Err(SepError::new("EINVAL", "invalid percent-encoding in shuvix:// URI"));
                }
            }
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out)
        .map_err(|_| SepError::new("EINVAL", "non-UTF-8 percent-encoding in shuvix:// URI"))
}

/// Resolve an incoming SEP path parameter.
///
/// - Regular filesystem paths are returned verbatim.
/// - `shuvix://tool-result[/<sessionId>[/<relPath...>]]` URIs are mapped directly to the
///   execution-plane `tool_results_directory()`, strictly rejecting traversal or malformed segments.
/// - Any other `shuvix://` URI is rejected with `EINVAL`.
pub fn resolve_execd_path(raw: &str) -> Result<PathBuf, SepError> {
    let trimmed = raw.trim();
    if !is_shuvix_uri(trimmed) {
        return Ok(PathBuf::from(raw));
    }
    if trimmed.contains('?') || trimmed.contains('#') || trimmed.contains('\\') || trimmed.contains('\0') {
        return Err(SepError::new("EINVAL", format!("invalid shuvix:// URI: {raw}")));
    }
    let rest = &trimmed[SHUVIX_SCHEME.len()..];
    if rest.is_empty() {
        return Err(SepError::new("EINVAL", format!("invalid shuvix:// URI: {raw}")));
    }
    let (kind, tail) = match rest.find('/') {
        Some(idx) => (&rest[..idx], &rest[idx + 1..]),
        None => (rest, ""),
    };
    if !kind.eq_ignore_ascii_case("tool-result") {
        return Err(SepError::new(
            "EINVAL",
            format!("unsupported shuvix:// resource kind in execd: {raw}"),
        ));
    }

    let root = tool_results_directory();
    let trimmed_tail = tail.trim_end_matches('/');
    if trimmed_tail.is_empty() {
        return Ok(root);
    }

    let mut resolved = root;
    let mut seg_count = 0usize;
    for raw_seg in trimmed_tail.split('/') {
        if raw_seg.is_empty() {
            return Err(SepError::new("EINVAL", format!("invalid shuvix:// URI: {raw}")));
        }
        seg_count += 1;
        if seg_count > 2 {
            return Err(SepError::new(
                "EINVAL",
                format!("shuvix://tool-result URI allows at most 2 segments: {raw}"),
            ));
        }
        let seg = percent_decode_segment(raw_seg)?;
        if seg.is_empty()
            || seg == "."
            || seg == ".."
            || seg.contains('/')
            || seg.contains('\\')
            || seg.contains('\0')
        {
            return Err(SepError::new("EINVAL", format!("invalid shuvix:// URI segment: {raw}")));
        }
        resolved.push(seg);
    }
    Ok(resolved)
}

pub fn handle_stat(params: StatParams) -> Result<StatResult, SepError> {
    let path_buf = resolve_execd_path(&params.path)?;
    let path = path_buf.as_path();
    let meta = if params.follow_symlinks {
        fs::metadata(path)
    } else {
        fs::symlink_metadata(path)
    };
    match meta {
        Ok(m) => {
            let ft = m.file_type();
            #[cfg(unix)]
            let (mode, ino, dev, nlink, ctime_ms) = {
                use std::os::unix::fs::MetadataExt;
                (
                    Some(m.mode() & 0o7777),
                    Some(m.ino()),
                    Some(m.dev()),
                    Some(m.nlink()),
                    Some(m.ctime() as f64 * 1000.0 + (m.ctime_nsec() as f64 / 1_000_000.0)),
                )
            };
            #[cfg(not(unix))]
            let (mode, ino, dev, nlink, ctime_ms) = (None, None, None, None, None);
            Ok(StatResult {
                exists: true,
                is_file: Some(ft.is_file()),
                is_dir: Some(ft.is_dir()),
                is_symlink: Some(ft.is_symlink()),
                size: Some(m.len()),
                mtime_ms: Some(mtime_ms(&m)),
                atime_ms: time_to_ms(m.accessed()),
                ctime_ms,
                mode,
                ino,
                dev,
                nlink,
            })
        }
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(StatResult {
            exists: false,
            is_file: None,
            is_dir: None,
            is_symlink: None,
            size: None,
            mtime_ms: None,
            atime_ms: None,
            ctime_ms: None,
            mode: None,
            ino: None,
            dev: None,
            nlink: None,
        }),
        Err(e) => Err(SepError::from_io(e)),
    }
}

// ─── fs.read_link ─────────────────────────────────────────────────────

#[derive(Debug, Deserialize)]
pub struct ReadLinkParams {
    pub path: String,
}

#[derive(Debug, Serialize)]
pub struct ReadLinkResult {
    pub is_symlink: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub target: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub resolved: Option<String>,
}

pub fn handle_read_link(params: ReadLinkParams) -> Result<ReadLinkResult, SepError> {
    let path_buf = if is_shuvix_uri(params.path.trim()) {
        resolve_execd_path(&params.path)?
    } else {
        PathBuf::from(strip_trailing_noop(&params.path))
    };
    let path = path_buf.as_path();
    let lmeta = match fs::symlink_metadata(path) {
        Ok(m) => m,
        Err(e) => {
            #[cfg(unix)]
            let is_not_found_or_notdir =
                e.kind() == io::ErrorKind::NotFound || e.raw_os_error() == Some(libc::ENOTDIR);
            #[cfg(not(unix))]
            let is_not_found_or_notdir = e.kind() == io::ErrorKind::NotFound;
            if is_not_found_or_notdir {
                return Ok(ReadLinkResult {
                    is_symlink: false,
                    target: None,
                    resolved: None,
                });
            }
            return Err(SepError::from_io(e));
        }
    };
    if !lmeta.file_type().is_symlink() {
        return Ok(ReadLinkResult {
            is_symlink: false,
            target: None,
            resolved: None,
        });
    }
    let target = fs::read_link(path).map_err(SepError::from_io)?;
    let target_str = target.to_string_lossy().into_owned();
    let resolved = realpath_loose(path).to_string_lossy().into_owned();
    Ok(ReadLinkResult {
        is_symlink: true,
        target: Some(target_str),
        resolved: Some(resolved),
    })
}

// ─── fs.realpath ──────────────────────────────────────────────────────

#[derive(Debug, Deserialize)]
pub struct RealpathParams {
    pub path: String,
    #[serde(default)]
    pub loose: bool,
}

#[derive(Debug, Serialize)]
pub struct RealpathResult {
    pub resolved: String,
}

pub fn handle_realpath(params: RealpathParams) -> Result<RealpathResult, SepError> {
    let path_buf = resolve_execd_path(&params.path)?;
    let path = path_buf.as_path();
    let resolved = if params.loose {
        realpath_loose(path)
    } else {
        fs::canonicalize(path).map_err(SepError::from_io)?
    };
    Ok(RealpathResult {
        resolved: resolved.to_string_lossy().into_owned(),
    })
}

// ─── fs.read_bytes ────────────────────────────────────────────────────

#[derive(Debug, Deserialize)]
pub struct ReadBytesParams {
    pub path: String,
    #[serde(default)]
    pub offset: u64,
    pub length: usize,
}

#[derive(Debug, Serialize)]
pub struct ReadBytesResult {
    pub bytes_read: usize,
    pub total_size: u64,
    pub eof: bool,
}

pub fn handle_read_bytes(
    params: ReadBytesParams,
    max_frame_bytes: usize,
) -> Result<(ReadBytesResult, Vec<u8>), SepError> {
    let path_buf = resolve_execd_path(&params.path)?;
    let mut file = File::open(&path_buf).map_err(SepError::from_io)?;
    let meta = file.metadata().map_err(SepError::from_io)?;
    if meta.is_dir() {
        return Err(SepError::new("EISDIR", format!("{} is a directory", params.path)));
    }
    let total_size = meta.len();
    if params.offset >= total_size || params.length == 0 {
        return Ok((
            ReadBytesResult {
                bytes_read: 0,
                total_size,
                eof: params.offset >= total_size,
            },
            Vec::new(),
        ));
    }
    file.seek(SeekFrom::Start(params.offset))
        .map_err(SepError::from_io)?;
    let max_body = max_frame_bytes.saturating_sub(512).max(1024);
    let to_read = params
        .length
        .min((total_size - params.offset) as usize)
        .min(max_body);
    let mut buf = vec![0u8; to_read];
    let mut filled = 0;
    while filled < to_read {
        let n = file.read(&mut buf[filled..]).map_err(SepError::from_io)?;
        if n == 0 {
            break;
        }
        filled += n;
    }
    buf.truncate(filled);
    let eof = params.offset + filled as u64 >= total_size;
    Ok((
        ReadBytesResult {
            bytes_read: filled,
            total_size,
            eof,
        },
        buf,
    ))
}

// ─── fs.read_stream ───────────────────────────────────────────────────

#[derive(Debug, Deserialize)]
pub struct ReadStreamParams {
    pub path: String,
    #[serde(default)]
    pub offset: u64,
    #[serde(default)]
    pub max_bytes: Option<u64>,
    #[serde(default)]
    pub chunk_size: Option<usize>,
}

#[derive(Debug, Serialize)]
pub struct ReadStreamSummary {
    pub total_bytes: u64,
}

pub fn handle_read_stream(
    stream_id: u32,
    params: ReadStreamParams,
    tx: &SyncSender<Frame>,
    credit: &CreditGate,
    cancel: &AtomicBool,
) {
    let path_buf = match resolve_execd_path(&params.path) {
        Ok(p) => p,
        Err(e) => {
            let _ = tx.send(Frame::stream_end_err(stream_id, &e));
            return;
        }
    };
    let mut file = match File::open(&path_buf) {
        Ok(f) => f,
        Err(e) => {
            let _ = tx.send(Frame::stream_end_err(stream_id, &SepError::from_io(e)));
            return;
        }
    };
    if let Ok(meta) = file.metadata() {
        if meta.is_dir() {
            let _ = tx.send(Frame::stream_end_err(
                stream_id,
                &SepError::new("EISDIR", format!("{} is a directory", params.path)),
            ));
            return;
        }
    }
    if params.offset > 0 {
        if let Err(e) = file.seek(SeekFrom::Start(params.offset)) {
            let _ = tx.send(Frame::stream_end_err(stream_id, &SepError::from_io(e)));
            return;
        }
    }

    let chunk_cap = params.chunk_size.unwrap_or(64 * 1024).clamp(4096, 512 * 1024);
    let mut total_sent = 0u64;
    let mut seq = 0u64;
    let mut buf = vec![0u8; chunk_cap];

    loop {
        if cancel.load(Ordering::Relaxed) {
            let _ = tx.send(Frame::stream_end_err(
                stream_id,
                &SepError::new("CANCELLED", "read_stream cancelled"),
            ));
            return;
        }
        let mut want = chunk_cap;
        if let Some(limit) = params.max_bytes {
            let rem = limit.saturating_sub(total_sent);
            if rem == 0 {
                break;
            }
            want = want.min(rem as usize);
        }
        let allowed = credit.acquire(want, cancel);
        if allowed == 0 {
            let _ = tx.send(Frame::stream_end_err(
                stream_id,
                &SepError::new("CANCELLED", "read_stream closed"),
            ));
            return;
        }
        match file.read(&mut buf[..allowed]) {
            Ok(0) => {
                credit.add_credit(allowed);
                break;
            }
            Ok(n) => {
                if n < allowed {
                    credit.add_credit(allowed - n);
                }
                total_sent += n as u64;
                let frame = Frame::stream_data(stream_id, seq, buf[..n].to_vec());
                seq += 1;
                if tx.send(frame).is_err() {
                    return;
                }
            }
            Err(e) => {
                let _ = tx.send(Frame::stream_end_err(stream_id, &SepError::from_io(e)));
                return;
            }
        }
    }

    let _ = tx.send(Frame::stream_end_ok(
        stream_id,
        Some(&ReadStreamSummary {
            total_bytes: total_sent,
        }),
    ));
}

// ─── fs.write_bytes ───────────────────────────────────────────────────

#[derive(Debug, Deserialize)]
pub struct WriteBytesParams {
    pub path: String,
    #[serde(default = "default_true")]
    pub create_dirs: bool,
    #[serde(default)]
    pub atomic: bool,
    #[serde(default)]
    pub append: bool,
    #[serde(default)]
    pub offset: Option<u64>,
    #[serde(default)]
    pub truncate: Option<bool>,
    #[serde(default)]
    pub create_new: Option<bool>,
    #[serde(default)]
    pub mode: Option<u32>,
}

#[derive(Debug, Serialize)]
pub struct WriteBytesResult {
    pub bytes_written: usize,
    pub mtime_ms: f64,
}

pub fn handle_write_bytes(params: WriteBytesParams, body: &[u8]) -> Result<WriteBytesResult, SepError> {
    let target_buf = resolve_execd_path(&params.path)?;
    let target = target_buf.as_path();
    if params.create_dirs {
        if let Some(parent) = target.parent() {
            if !parent.as_os_str().is_empty() {
                fs::create_dir_all(parent).map_err(SepError::from_io)?;
            }
        }
    }

    if params.create_new == Some(true) {
        let mut opts = OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        if let Some(m) = params.mode {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(m & 0o7777);
        }
        let mut f = opts.open(target).map_err(SepError::from_io)?;
        if !body.is_empty() {
            f.write_all(body).map_err(SepError::from_io)?;
        }
    } else if let Some(off) = params.offset {
        let mut opts = OpenOptions::new();
        opts.write(true).create(true);
        if params.truncate == Some(true) {
            opts.truncate(true);
        }
        #[cfg(unix)]
        if let Some(m) = params.mode {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(m & 0o7777);
        }
        let mut f = opts.open(target).map_err(SepError::from_io)?;
        f.seek(SeekFrom::Start(off)).map_err(SepError::from_io)?;
        if !body.is_empty() {
            f.write_all(body).map_err(SepError::from_io)?;
        }
    } else if params.atomic && !params.append {
        let parent = target.parent().unwrap_or_else(|| Path::new("."));
        let file_name = target
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("file");
        let stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let tmp = parent.join(format!(".{file_name}.shuvix-tmp-{}-{stamp}", std::process::id()));
        let write_res = (|| -> io::Result<()> {
            let mut f = File::create(&tmp)?;
            f.write_all(body)?;
            f.sync_all()?;
            Ok(())
        })();
        if let Err(e) = write_res {
            let _ = fs::remove_file(&tmp);
            return Err(SepError::from_io(e));
        }
        if let Err(e) = fs::rename(&tmp, target) {
            let _ = fs::remove_file(&tmp);
            return Err(SepError::from_io(e));
        }
    } else if params.append {
        let mut f = OpenOptions::new()
            .create(true)
            .append(true)
            .open(target)
            .map_err(SepError::from_io)?;
        f.write_all(body).map_err(SepError::from_io)?;
    } else {
        fs::write(target, body).map_err(SepError::from_io)?;
    }

    let m = fs::metadata(target).map_err(SepError::from_io)?;
    Ok(WriteBytesResult {
        bytes_written: body.len(),
        mtime_ms: mtime_ms(&m),
    })
}

// ─── fs.readdir ───────────────────────────────────────────────────────

#[derive(Debug, Deserialize)]
pub struct ReaddirParams {
    pub path: String,
}

#[derive(Debug, Serialize)]
pub struct DirEntryItem {
    pub name: String,
    pub is_dir: bool,
    pub is_file: bool,
    pub is_symlink: bool,
}

#[derive(Debug, Serialize)]
pub struct ReaddirResult {
    pub entries: Vec<DirEntryItem>,
}

pub fn handle_readdir(params: ReaddirParams) -> Result<ReaddirResult, SepError> {
    let path_buf = resolve_execd_path(&params.path)?;
    let mut entries = Vec::new();
    for entry_res in fs::read_dir(&path_buf).map_err(SepError::from_io)? {
        let entry = entry_res.map_err(SepError::from_io)?;
        let ft = entry.file_type().map_err(SepError::from_io)?;
        let is_symlink = ft.is_symlink();
        let (is_dir, is_file) = if is_symlink {
            match fs::metadata(entry.path()) {
                Ok(m) => (m.is_dir(), m.is_file()),
                Err(_) => (false, false),
            }
        } else {
            (ft.is_dir(), ft.is_file())
        };
        entries.push(DirEntryItem {
            name: entry.file_name().to_string_lossy().into_owned(),
            is_dir,
            is_file,
            is_symlink,
        });
    }
    Ok(ReaddirResult { entries })
}

// ─── fs.rename ────────────────────────────────────────────────────────

#[derive(Debug, Deserialize)]
pub struct RenameParams {
    pub from: String,
    pub to: String,
    #[serde(default = "default_true")]
    pub no_clobber: bool,
    #[serde(default = "default_true")]
    pub create_dirs: bool,
}

#[derive(Debug, Serialize)]
pub struct OkResult {
    pub ok: bool,
}

fn same_file_identity(a: &Path, b: &Path) -> bool {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        match (fs::symlink_metadata(a), fs::symlink_metadata(b)) {
            (Ok(ma), Ok(mb)) => ma.dev() == mb.dev() && ma.ino() == mb.ino(),
            _ => false,
        }
    }
    #[cfg(windows)]
    {
        match (fs::canonicalize(a), fs::canonicalize(b)) {
            (Ok(ca), Ok(cb)) => ca.to_string_lossy().eq_ignore_ascii_case(&cb.to_string_lossy()),
            _ => false,
        }
    }
}

fn copy_recursive(src: &Path, dst: &Path) -> io::Result<()> {
    let meta = fs::symlink_metadata(src)?;
    if meta.file_type().is_symlink() {
        let target = fs::read_link(src)?;
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(target, dst)?;
        }
        #[cfg(windows)]
        {
            if fs::metadata(src).map(|m| m.is_dir()).unwrap_or(false) {
                std::os::windows::fs::symlink_dir(target, dst)?;
            } else {
                std::os::windows::fs::symlink_file(target, dst)?;
            }
        }
        return Ok(());
    }
    if meta.is_dir() {
        fs::create_dir_all(dst)?;
        for entry in fs::read_dir(src)? {
            let entry = entry?;
            copy_recursive(&entry.path(), &dst.join(entry.file_name()))?;
        }
        Ok(())
    } else {
        fs::copy(src, dst)?;
        Ok(())
    }
}

pub fn handle_rename(params: RenameParams) -> Result<OkResult, SepError> {
    let from_buf = resolve_execd_path(&params.from)?;
    let to_buf = resolve_execd_path(&params.to)?;
    let from = from_buf.as_path();
    let to = to_buf.as_path();

    if fs::symlink_metadata(from).is_err() {
        return Err(SepError::new("ENOENT", format!("Path not found: {}", params.from)));
    }

    if params.no_clobber && fs::symlink_metadata(to).is_ok() && !same_file_identity(from, to) {
        return Err(SepError::new(
            "EEXIST",
            format!("Destination already exists: {}", params.to),
        ));
    }

    if params.create_dirs {
        if let Some(parent) = to.parent() {
            if !parent.as_os_str().is_empty() {
                fs::create_dir_all(parent).map_err(SepError::from_io)?;
            }
        }
    }

    match fs::rename(from, to) {
        Ok(()) => Ok(OkResult { ok: true }),
        Err(e) => {
            #[cfg(unix)]
            let is_exdev = e.raw_os_error() == Some(libc::EXDEV);
            #[cfg(windows)]
            let is_exdev = e.raw_os_error() == Some(17); // ERROR_NOT_SAME_DEVICE
            if is_exdev {
                copy_recursive(from, to).map_err(SepError::from_io)?;
                let meta = fs::symlink_metadata(from).map_err(SepError::from_io)?;
                if meta.is_dir() && !meta.file_type().is_symlink() {
                    fs::remove_dir_all(from).map_err(SepError::from_io)?;
                } else {
                    fs::remove_file(from).map_err(SepError::from_io)?;
                }
                Ok(OkResult { ok: true })
            } else {
                Err(SepError::from_io(e))
            }
        }
    }
}

// ─── fs.remove ────────────────────────────────────────────────────────

#[derive(Debug, Deserialize)]
pub struct RemoveParams {
    pub path: String,
    #[serde(default)]
    pub recursive: bool,
    #[serde(default)]
    pub dir_only: Option<bool>,
}

pub fn handle_remove(params: RemoveParams) -> Result<OkResult, SepError> {
    let path_buf = resolve_execd_path(&params.path)?;
    let path = path_buf.as_path();
    let meta = fs::symlink_metadata(path).map_err(SepError::from_io)?;
    let is_real_dir = meta.is_dir() && !meta.file_type().is_symlink();
    if let Some(expect_dir) = params.dir_only {
        if expect_dir && !is_real_dir {
            return Err(SepError::new("ENOTDIR", format!("Not a directory: {}", params.path)));
        }
        if !expect_dir && is_real_dir {
            return Err(SepError::new("EISDIR", format!("Is a directory: {}", params.path)));
        }
    }
    if is_real_dir {
        if params.recursive {
            fs::remove_dir_all(path).map_err(SepError::from_io)?;
        } else {
            fs::remove_dir(path).map_err(SepError::from_io)?;
        }
    } else {
        fs::remove_file(path).map_err(SepError::from_io)?;
    }
    Ok(OkResult { ok: true })
}

// ─── fs.mkdir ─────────────────────────────────────────────────────────

#[derive(Debug, Deserialize)]
pub struct MkdirParams {
    pub path: String,
    #[serde(default)]
    pub recursive: bool,
    #[serde(default)]
    pub mode: Option<u32>,
}

pub fn handle_mkdir(params: MkdirParams) -> Result<OkResult, SepError> {
    let path_buf = resolve_execd_path(&params.path)?;
    let path = path_buf.as_path();
    if params.recursive {
        fs::create_dir_all(path).map_err(SepError::from_io)?;
    } else {
        fs::create_dir(path).map_err(SepError::from_io)?;
    }
    #[cfg(unix)]
    if let Some(m) = params.mode {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(path, fs::Permissions::from_mode(m & 0o7777));
    }
    Ok(OkResult { ok: true })
}

// ─── fs.setattr ───────────────────────────────────────────────────────

#[derive(Debug, Deserialize)]
pub struct SetAttrParams {
    pub path: String,
    #[serde(default)]
    pub mode: Option<u32>,
    #[serde(default)]
    pub size: Option<u64>,
    #[serde(default)]
    pub atime_ms: Option<f64>,
    #[serde(default)]
    pub mtime_ms: Option<f64>,
}

pub fn handle_setattr(params: SetAttrParams) -> Result<OkResult, SepError> {
    let path_buf = resolve_execd_path(&params.path)?;
    let path = path_buf.as_path();
    if let Some(size) = params.size {
        let f = OpenOptions::new()
            .write(true)
            .open(path)
            .map_err(SepError::from_io)?;
        f.set_len(size).map_err(SepError::from_io)?;
    }
    #[cfg(unix)]
    if let Some(m) = params.mode {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(m & 0o7777))
            .map_err(SepError::from_io)?;
    }
    #[cfg(unix)]
    if params.atime_ms.is_some() || params.mtime_ms.is_some() {
        let meta = fs::metadata(path).map_err(SepError::from_io)?;
        let cur_atime = time_to_ms(meta.accessed()).unwrap_or_else(|| mtime_ms(&meta));
        let cur_mtime = mtime_ms(&meta);
        let atime = params.atime_ms.unwrap_or(cur_atime).max(0.0);
        let mtime = params.mtime_ms.unwrap_or(cur_mtime).max(0.0);
        let to_tv = |ms: f64| -> libc::timeval {
            let secs = (ms / 1000.0).floor() as libc::time_t;
            let usecs = (((ms / 1000.0) - (secs as f64)) * 1_000_000.0).round() as libc::suseconds_t;
            libc::timeval {
                tv_sec: secs,
                tv_usec: usecs.clamp(0, 999_999),
            }
        };
        #[cfg(unix)]
        {
            use std::os::unix::ffi::OsStrExt;
            if let Ok(cpath) = std::ffi::CString::new(path.as_os_str().as_bytes()) {
                let times = [to_tv(atime), to_tv(mtime)];
                let rc = unsafe { libc::utimes(cpath.as_ptr(), times.as_ptr()) };
                if rc != 0 {
                    return Err(SepError::from_io(io::Error::last_os_error()));
                }
            }
        }
    }
    Ok(OkResult { ok: true })
}

// ─── fs.symlink ───────────────────────────────────────────────────────

#[derive(Debug, Deserialize)]
pub struct SymlinkParams {
    pub target: String,
    pub path: String,
}

pub fn handle_symlink(params: SymlinkParams) -> Result<OkResult, SepError> {
    if is_shuvix_uri(params.path.trim()) || is_shuvix_uri(params.target.trim()) {
        return Err(SepError::new(
            "EINVAL",
            "symlink is not supported for shuvix:// resource URIs",
        ));
    }
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(&params.target, &params.path).map_err(SepError::from_io)?;
        Ok(OkResult { ok: true })
    }
    #[cfg(not(unix))]
    {
        let _ = params;
        Err(SepError::new("EOPNOTSUPP", "symlink is not supported on this host"))
    }
}

// ─── fs.list_files (replaces rgFilesList) ─────────────────────────────

#[derive(Debug, Deserialize)]
pub struct ListFilesParams {
    pub cwd: String,
    #[serde(default)]
    pub globs: Vec<String>,
    #[serde(default)]
    pub exclude_globs: Vec<String>,
    #[serde(default)]
    pub ignore_gitignore: bool,
    #[serde(default = "default_true")]
    pub include_hidden: bool,
    #[serde(default)]
    pub limit: Option<usize>,
    #[serde(default)]
    pub sort_by_mtime: bool,
    #[serde(default)]
    pub max_depth: Option<usize>,
}

#[derive(Debug, Serialize)]
pub struct ListedFile {
    pub path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mtime_ms: Option<f64>,
}

#[derive(Debug, Serialize)]
pub struct ListFilesResult {
    pub files: Vec<ListedFile>,
    pub truncated: bool,
}

pub fn handle_list_files(
    params: ListFilesParams,
    cancel: &AtomicBool,
) -> Result<ListFilesResult, SepError> {
    let cwd_buf = resolve_execd_path(&params.cwd)?;
    let cwd = cwd_buf.as_path();
    let meta = fs::metadata(cwd).map_err(SepError::from_io)?;
    if !meta.is_dir() {
        return Err(SepError::new("ENOTDIR", format!("{} is not a directory", params.cwd)));
    }

    let mut builder = WalkBuilder::new(cwd);
    builder
        .hidden(!params.include_hidden)
        .follow_links(false)
        .git_ignore(!params.ignore_gitignore)
        .git_global(!params.ignore_gitignore)
        .git_exclude(!params.ignore_gitignore)
        .require_git(false);

    if let Some(depth) = params.max_depth {
        builder.max_depth(Some(depth));
    }

    // Caller globs first; exclusions (.git + caller exclude_globs) MUST come last so they always win.
    let mut ov = OverrideBuilder::new(cwd);
    for g in &params.globs {
        ov.add(g).map_err(|e| SepError::new("EINVAL", format!("invalid glob `{g}`: {e}")))?;
    }
    for g in &params.exclude_globs {
        let pat = if g.starts_with('!') { g.clone() } else { format!("!{g}") };
        ov.add(&pat).map_err(|e| SepError::new("EINVAL", format!("invalid exclude glob `{g}`: {e}")))?;
    }
    let _ = ov.add("!.git");
    let _ = ov.add("!.git/**");
    if let Ok(built) = ov.build() {
        builder.overrides(built);
    }

    let limit = params.limit.unwrap_or(usize::MAX);
    // When sorting by mtime we collect a slightly larger window if capped, or collect all up to a safe ceiling
    let collect_cap = if params.sort_by_mtime && limit < usize::MAX {
        (limit.saturating_mul(5)).max(2000).min(50_000)
    } else {
        limit
    };

    let mut files: Vec<ListedFile> = Vec::new();
    let mut truncated = false;

    for entry_res in builder.build() {
        if cancel.load(Ordering::Relaxed) {
            return Err(SepError::new("CANCELLED", "list_files cancelled"));
        }
        let entry = match entry_res {
            Ok(e) => e,
            Err(_) => continue,
        };
        if !entry.file_type().map(|ft| ft.is_file()).unwrap_or(false) {
            continue;
        }
        let rel = match entry.path().strip_prefix(cwd) {
            Ok(r) => r,
            Err(_) => entry.path(),
        };
        let rel_str = rel.to_string_lossy().replace('\\', "/");
        if files.len() >= collect_cap {
            truncated = true;
            break;
        }
        let mtime = if params.sort_by_mtime {
            entry.metadata().ok().map(|m| mtime_ms(&m))
        } else {
            None
        };
        files.push(ListedFile {
            path: rel_str,
            mtime_ms: mtime,
        });
    }

    if params.sort_by_mtime {
        files.sort_by(|a, b| {
            b.mtime_ms
                .unwrap_or(0.0)
                .partial_cmp(&a.mtime_ms.unwrap_or(0.0))
                .unwrap_or(std::cmp::Ordering::Equal)
        });
        if files.len() > limit {
            files.truncate(limit);
            truncated = true;
        }
    }

    Ok(ListFilesResult { files, truncated })
}

// ─── fs.grep (replaces rgSearch) ──────────────────────────────────────

#[derive(Debug, Deserialize)]
pub struct GrepParams {
    pub cwd: String,
    #[serde(default)]
    pub target: Option<String>,
    pub pattern: String,
    #[serde(default)]
    pub include: Option<String>,
    #[serde(default)]
    pub exclude_globs: Vec<String>,
    #[serde(default = "default_true")]
    pub include_hidden: bool,
    #[serde(default = "default_grep_limit")]
    pub max_matches: usize,
    #[serde(default = "default_max_line_chars")]
    pub max_line_chars: usize,
}

fn default_grep_limit() -> usize {
    100
}
fn default_max_line_chars() -> usize {
    2000
}

#[derive(Debug, Serialize)]
pub struct GrepMatch {
    pub file: String,
    pub line: u64,
    pub text: String,
}

#[derive(Debug, Serialize)]
pub struct GrepResult {
    pub matches: Vec<GrepMatch>,
    pub truncated: bool,
}

fn clip_line(s: &str, max_chars: usize) -> String {
    let trimmed = s.trim_end_matches(&['\r', '\n'][..]);
    let mut chars = trimmed.chars();
    let taken: String = chars.by_ref().take(max_chars).collect();
    if chars.next().is_some() {
        format!("{taken}...")
    } else {
        taken
    }
}

pub fn handle_grep(params: GrepParams, cancel: &AtomicBool) -> Result<GrepResult, SepError> {
    if params.pattern.is_empty() {
        return Err(SepError::new("EINVAL", "pattern is required"));
    }

    if params.pattern.contains('\n') {
        return Err(SepError::new(
            "REGEX_INVALID",
            "rg: the literal '\\n' is not allowed in a regex (enable --multiline)",
        ));
    }

    let matcher = RegexMatcherBuilder::new()
        .line_terminator(Some(b'\n'))
        .build(&params.pattern)
        .map_err(|e| SepError::new("REGEX_INVALID", format!("rg: regex parse error:\n{e}")))?;

    let mut searcher = SearcherBuilder::new()
        .binary_detection(BinaryDetection::quit(b'\x00'))
        .line_number(true)
        .build();

    let cwd_buf = resolve_execd_path(&params.cwd)?;
    let cwd = cwd_buf.as_path();
    let cwd_is_uri = is_shuvix_uri(params.cwd.trim());
    let mut matches: Vec<GrepMatch> = Vec::new();
    let mut truncated = false;
    let limit = params.max_matches.max(1);

    let include_glob = if let Some(inc) = &params.include {
        let mut gb = GlobSetBuilder::new();
        let g = GlobBuilder::new(inc)
            .literal_separator(true)
            .build()
            .map_err(|e| SepError::new("EINVAL", format!("rg: error parsing glob '{inc}': {e}")))?;
        gb.add(g);
        if !inc.contains('/') {
            if let Ok(g2) = GlobBuilder::new(&format!("**/{inc}"))
                .literal_separator(true)
                .build()
            {
                gb.add(g2);
            }
        }
        Some(gb.build().map_err(|e| SepError::new("EINVAL", format!("rg: error parsing glob: {e}")))?)
    } else {
        None
    };

    let mut search_one = |file_path: &Path,
                          display_name: String,
                          matches: &mut Vec<GrepMatch>,
                          truncated: &mut bool|
     -> Result<(), SepError> {
        #[cfg(unix)]
        {
            use std::os::unix::fs::FileTypeExt;
            if let Ok(meta) = fs::metadata(file_path) {
                if meta.file_type().is_fifo() {
                    // Non-blocking poll on FIFO so CANCEL can interrupt immediately without wedging a worker
                    use std::ffi::CString;
                    use std::os::unix::ffi::OsStrExt;
                    if let Ok(c_path) = CString::new(file_path.as_os_str().as_bytes()) {
                        let fd = unsafe { libc::open(c_path.as_ptr(), libc::O_RDONLY | libc::O_NONBLOCK) };
                        if fd >= 0 {
                            let mut buf = [0u8; 4096];
                            let mut data = Vec::new();
                            loop {
                                if cancel.load(Ordering::Relaxed) {
                                    unsafe { libc::close(fd) };
                                    return Err(SepError::new("CANCELLED", "grep cancelled"));
                                }
                                let n = unsafe {
                                    libc::read(fd, buf.as_mut_ptr() as *mut libc::c_void, buf.len())
                                };
                                if n > 0 {
                                    data.extend_from_slice(&buf[..n as usize]);
                                } else if n == 0 {
                                    // On macOS/Linux, O_NONBLOCK read returns 0 when no writer is open;
                                    // sleep briefly and recheck cancel so GR-10b waits for cancel cleanly.
                                    std::thread::sleep(std::time::Duration::from_millis(15));
                                } else {
                                    let err = io::Error::last_os_error();
                                    if err.kind() == io::ErrorKind::WouldBlock
                                        || err.kind() == io::ErrorKind::Interrupted
                                    {
                                        std::thread::sleep(std::time::Duration::from_millis(15));
                                    } else {
                                        break;
                                    }
                                }
                            }
                            unsafe { libc::close(fd) };
                            if !data.is_empty() {
                                let _ = searcher.search_slice(
                                    &matcher,
                                    &data,
                                    UTF8(|lnum, line| {
                                        if matches.len() >= limit {
                                            *truncated = true;
                                            return Ok(false);
                                        }
                                        matches.push(GrepMatch {
                                            file: display_name.clone(),
                                            line: lnum,
                                            text: clip_line(line, params.max_line_chars),
                                        });
                                        Ok(true)
                                    }),
                                );
                            }
                        }
                    }
                    return Ok(());
                }
            }
        }

        let mut hit_limit = false;
        let mut was_cancelled = false;
        let _ = searcher.search_path(
            &matcher,
            file_path,
            UTF8(|lnum, line| {
                if cancel.load(Ordering::Relaxed) {
                    was_cancelled = true;
                    return Ok(false);
                }
                if matches.len() >= limit {
                    hit_limit = true;
                    return Ok(false);
                }
                matches.push(GrepMatch {
                    file: display_name.clone(),
                    line: lnum,
                    text: clip_line(line, params.max_line_chars),
                });
                Ok(true)
            }),
        );
        if was_cancelled {
            return Err(SepError::new("CANCELLED", "grep cancelled"));
        }
        if hit_limit {
            *truncated = true;
        }
        Ok(())
    };

    let walk_root: PathBuf = if let Some(target) = &params.target {
        if cwd_is_uri {
            let target_path = Path::new(target);
            if target_path.is_absolute()
                || target_path
                    .components()
                    .any(|c| matches!(c, Component::ParentDir | Component::Prefix(_)))
            {
                return Err(SepError::new(
                    "EINVAL",
                    format!("invalid target path for shuvix:// grep: {target}"),
                ));
            }
        }
        let full = cwd.join(target);
        let meta = fs::metadata(&full).map_err(|_| {
            let label = if cwd_is_uri {
                format!("{}/{target}", params.cwd.trim_end_matches('/'))
            } else {
                full.display().to_string()
            };
            SepError::new("ENOENT", format!("Path not found: {label}"))
        })?;
        if !meta.is_dir() {
            search_one(&full, target.replace('\\', "/"), &mut matches, &mut truncated)?;
            return Ok(GrepResult { matches, truncated });
        }
        full
    } else {
        let meta = fs::metadata(cwd).map_err(|_| {
            SepError::new("ENOENT", format!("Path not found: {}", params.cwd))
        })?;
        if !meta.is_dir() {
            let display_name = cwd
                .file_name()
                .map(|n| n.to_string_lossy().into_owned())
                .unwrap_or_else(|| params.cwd.clone());
            search_one(cwd, display_name, &mut matches, &mut truncated)?;
            return Ok(GrepResult { matches, truncated });
        }
        cwd.to_path_buf()
    };

    let mut builder = WalkBuilder::new(&walk_root);
    builder
        .hidden(!params.include_hidden)
        .follow_links(false)
        .git_ignore(true)
        .git_global(true)
        .git_exclude(true)
        .require_git(false);

    let mut ov = OverrideBuilder::new(&walk_root);
    for g in &params.exclude_globs {
        let pat = if g.starts_with('!') { g.clone() } else { format!("!{g}") };
        ov.add(&pat)
            .map_err(|e| SepError::new("EINVAL", format!("rg: error parsing glob '{g}': {e}")))?;
    }
    let _ = ov.add("!.git");
    let _ = ov.add("!.git/**");
    if let Ok(built) = ov.build() {
        builder.overrides(built);
    }

    for entry_res in builder.build() {
        if cancel.load(Ordering::Relaxed) {
            return Err(SepError::new("CANCELLED", "grep cancelled"));
        }
        if truncated {
            break;
        }
        let entry = match entry_res {
            Ok(e) => e,
            Err(_) => continue,
        };
        if !entry.file_type().map(|ft| ft.is_file()).unwrap_or(false) {
            continue;
        }
        let rel = match entry.path().strip_prefix(cwd) {
            Ok(r) => r,
            Err(_) => entry.path(),
        };
        let rel_str = rel.to_string_lossy().replace('\\', "/");
        if let Some(gs) = &include_glob {
            if !gs.is_match(&rel_str) {
                continue;
            }
        }
        search_one(entry.path(), rel_str, &mut matches, &mut truncated)?;
    }

    Ok(GrepResult { matches, truncated })
}
