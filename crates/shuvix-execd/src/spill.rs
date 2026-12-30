//! Execution-plane in-place output spilling (`shuvix://tool-result/<sid>/<file>`).
//!
//! Shared by `ssh.exec` (streaming spill while receiving channel chunks) and `mcp.call_tool`
//! (spilling oversized text content blocks in-place). Prevents multi-megabyte tool results from
//! making a 2x round-trip through the control plane or hitting the 16 MiB SEP single-frame ceiling.

use crate::fs_ops::resolve_execd_path;
use crate::protocol::SepError;
use std::borrow::Cow;
use std::collections::VecDeque;
use std::fs::{self, File};
use std::io::{BufWriter, Write};
use std::path::{Path, PathBuf};

pub const DEFAULT_INLINE_MAX_BYTES: usize = 50 * 1024;
pub const DEFAULT_PREVIEW_HEAD_BYTES: usize = 4 * 1024;
pub const DEFAULT_PREVIEW_TAIL_BYTES: usize = 4 * 1024;
/// Cap head/tail preview lines so even 1-char lines never exceed control-plane `maxLines` (2000)
/// and trigger a boomerang re-spill that would overwrite the full file on disk.
pub const DEFAULT_PREVIEW_HEAD_LINES: usize = 80;
pub const DEFAULT_PREVIEW_TAIL_LINES: usize = 80;
/// Hard cap on bytes written to a single spill file so runaway remote output cannot fill disk.
pub const MAX_SPILL_FILE_BYTES: u64 = 512 * 1024 * 1024;
/// Safety ceiling on in-memory fallback when opening the spill file fails.
const MAX_FALLBACK_MEMORY_BYTES: usize = 8 * 1024 * 1024;

/// Resolve and validate a `spill_uri`. Strictly requires a 2-segment
/// `shuvix://tool-result/<sessionId>/<fileName>` URI (no 0-segment, 1-segment, trailing slash,
/// traversal, or drive/ADS colons) so spill targets can never overwrite arbitrary paths or dirs.
pub fn resolve_spill_uri(uri: &str) -> Result<PathBuf, SepError> {
    const PREFIX: &str = "shuvix://tool-result/";
    let Some(tail) = uri.strip_prefix(PREFIX) else {
        return Err(SepError::new(
            "EINVAL",
            format!("spill_uri must be a shuvix://tool-result/<session>/<file> URI: {uri}"),
        ));
    };
    if tail.is_empty()
        || tail.ends_with('/')
        || tail.contains('?')
        || tail.contains('#')
        || tail.contains('\\')
        || tail.contains('\0')
    {
        return Err(SepError::new(
            "EINVAL",
            format!("Invalid spill_uri format: {uri}"),
        ));
    }
    let segments: Vec<&str> = tail.split('/').collect();
    if segments.len() != 2 || segments.iter().any(|s| s.is_empty()) {
        return Err(SepError::new(
            "EINVAL",
            format!("spill_uri must have exactly 2 segments (<session>/<file>): {uri}"),
        ));
    }
    for seg in &segments {
        let lower = seg.to_ascii_lowercase();
        if *seg == "."
            || *seg == ".."
            || seg.contains(':')
            || lower.contains("%3a")
            || lower.contains("%2f")
            || lower.contains("%5c")
        {
            return Err(SepError::new(
                "EINVAL",
                format!("Invalid spill_uri segment: {uri}"),
            ));
        }
    }
    resolve_execd_path(uri)
}

fn format_size_short(bytes: u64) -> String {
    if bytes < 1024 {
        format!("{bytes}B")
    } else if bytes < 1024 * 1024 {
        format!("{:.1}KB", bytes as f64 / 1024.0)
    } else {
        format!("{:.1}MB", bytes as f64 / (1024.0 * 1024.0))
    }
}

/// Expected UTF-8 byte length for a leading byte (1..=4), or 0 for continuation/invalid bytes.
fn utf8_lead_len(b: u8) -> usize {
    if b < 0x80 {
        1
    } else if (b & 0b1110_0000) == 0b1100_0000 {
        2
    } else if (b & 0b1111_0000) == 0b1110_0000 {
        3
    } else if (b & 0b1111_1000) == 0b1111_0000 {
        4
    } else {
        0
    }
}

/// Convert a leading byte slice to UTF-8 without splitting a trailing multi-byte UTF-8 character,
/// even when earlier bytes contain non-UTF-8 binary data.
fn decode_head_utf8(bytes: &[u8]) -> String {
    let mut end = bytes.len();
    // Inspect up to the last 3 bytes to see if the slice ends in an incomplete UTF-8 sequence.
    let back_limit = end.min(3);
    for back in 1..=back_limit {
        let idx = end - back;
        let b = bytes[idx];
        if (b & 0b1100_0000) == 0b1000_0000 {
            continue;
        }
        let expected = utf8_lead_len(b);
        if expected > back {
            end = idx;
        }
        break;
    }
    String::from_utf8_lossy(&bytes[..end]).into_owned()
}

/// Convert a trailing byte slice to UTF-8 without starting mid-character.
fn decode_tail_utf8(bytes: &[u8]) -> String {
    let mut start = 0usize;
    let max_skip = bytes.len().min(3);
    while start < max_skip && (bytes[start] & 0b1100_0000) == 0b1000_0000 {
        start += 1;
    }
    String::from_utf8_lossy(&bytes[start..]).into_owned()
}

fn cap_head_lines(text: &str, max_lines: usize) -> &str {
    if max_lines == 0 {
        return "";
    }
    let mut newlines = 0usize;
    for (idx, b) in text.bytes().enumerate() {
        if b == b'\n' {
            newlines += 1;
            if newlines == max_lines {
                return &text[..idx];
            }
        }
    }
    text
}

fn cap_tail_lines(text: &str, max_lines: usize) -> &str {
    if max_lines == 0 {
        return "";
    }
    let trimmed = text.trim_end_matches('\n');
    let mut newlines = 0usize;
    for (idx, b) in trimmed.bytes().enumerate().rev() {
        if b == b'\n' {
            newlines += 1;
            if newlines == max_lines {
                return &trimmed[idx + 1..];
            }
        }
    }
    trimmed
}

fn build_middle_preview(
    head: &[u8],
    tail: &[u8],
    total_bytes: u64,
    disk_capped: bool,
    disk_failed: bool,
) -> String {
    let head_decoded = decode_head_utf8(head);
    let tail_decoded = decode_tail_utf8(tail);
    let head_str = cap_head_lines(head_decoded.trim_end_matches('\n'), DEFAULT_PREVIEW_HEAD_LINES);
    let tail_str = cap_tail_lines(tail_decoded.trim_start_matches('\n'), DEFAULT_PREVIEW_TAIL_LINES);
    let shown = (head_str.len() + tail_str.len()) as u64;
    let omitted = total_bytes.saturating_sub(shown);
    let mut extra = String::new();
    if disk_capped {
        extra.push_str(&format!(
            "; spill file capped at {}",
            format_size_short(MAX_SPILL_FILE_BYTES)
        ));
    }
    if disk_failed {
        extra.push_str("; warning: failed to persist full output to disk");
    }
    format!(
        "{head_str}\n\n... [omitted {} from middle of {} total output{extra}] ...\n\n{tail_str}",
        format_size_short(omitted),
        format_size_short(total_bytes),
    )
}

fn create_spill_writer(path: &Path) -> Result<BufWriter<File>, SepError> {
    if let Some(parent) = path.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent).map_err(SepError::from_io)?;
        }
    }
    let file = File::create(path).map_err(SepError::from_io)?;
    Ok(BufWriter::with_capacity(64 * 1024, file))
}

// ---------------------------------------------------------------------------
// Streaming spill buffer for ssh.exec (keeps stdout/stderr separate while inline)
// ---------------------------------------------------------------------------

struct ActiveDiskSpill {
    path: PathBuf,
    writer: BufWriter<File>,
    head: Vec<u8>,
    tail: VecDeque<u8>,
    head_cap: usize,
    tail_cap: usize,
    disk_written: u64,
    disk_capped: bool,
    disk_failed: bool,
    total_bytes: u64,
    newline_count: u64,
    last_byte_nl: bool,
}

impl ActiveDiskSpill {
    fn open(path: &Path, head_cap: usize, tail_cap: usize) -> Result<Self, SepError> {
        let writer = create_spill_writer(path)?;
        Ok(Self {
            path: path.to_path_buf(),
            writer,
            head: Vec::with_capacity(head_cap),
            tail: VecDeque::with_capacity(tail_cap),
            head_cap,
            tail_cap,
            disk_written: 0,
            disk_capped: false,
            disk_failed: false,
            total_bytes: 0,
            newline_count: 0,
            last_byte_nl: false,
        })
    }

    fn write_chunk(&mut self, data: &[u8]) {
        if data.is_empty() {
            return;
        }
        self.total_bytes = self.total_bytes.saturating_add(data.len() as u64);
        for &b in data {
            if b == b'\n' {
                self.newline_count += 1;
            }
        }
        self.last_byte_nl = *data.last().unwrap() == b'\n';

        // Fill head preview up to head_cap
        if self.head.len() < self.head_cap {
            let take = (self.head_cap - self.head.len()).min(data.len());
            self.head.extend_from_slice(&data[..take]);
        }

        // Maintain rolling tail preview of last tail_cap bytes
        if self.tail_cap > 0 {
            if data.len() >= self.tail_cap {
                self.tail.clear();
                self.tail
                    .extend(data[data.len() - self.tail_cap..].iter().copied());
            } else {
                let overflow = (self.tail.len() + data.len()).saturating_sub(self.tail_cap);
                if overflow > 0 {
                    self.tail.drain(..overflow);
                }
                self.tail.extend(data.iter().copied());
            }
        }

        // Stream to disk up to MAX_SPILL_FILE_BYTES
        if !self.disk_capped && !self.disk_failed {
            let remaining = MAX_SPILL_FILE_BYTES.saturating_sub(self.disk_written);
            if remaining == 0 {
                self.disk_capped = true;
            } else {
                let to_write = (data.len() as u64).min(remaining) as usize;
                if self.writer.write_all(&data[..to_write]).is_err() {
                    self.disk_failed = true;
                } else {
                    self.disk_written += to_write as u64;
                    if (to_write as u64) < (data.len() as u64) {
                        self.disk_capped = true;
                    }
                }
            }
        }
    }

    fn finish(mut self) -> (String, u64, u64, bool, bool) {
        if !self.disk_failed && self.writer.flush().is_err() {
            self.disk_failed = true;
        }
        drop(self.writer);
        if self.disk_failed {
            let _ = fs::remove_file(&self.path);
        }
        let tail_vec: Vec<u8> = self.tail.into_iter().collect();
        let total_lines = if self.total_bytes == 0 {
            0
        } else if self.last_byte_nl {
            self.newline_count
        } else {
            self.newline_count + 1
        };
        let preview = build_middle_preview(
            &self.head,
            &tail_vec,
            self.total_bytes,
            self.disk_capped,
            self.disk_failed,
        );
        (
            preview,
            self.total_bytes,
            total_lines,
            self.disk_capped,
            !self.disk_failed,
        )
    }
}

pub struct SshStreamOutcome {
    pub stdout: String,
    pub stderr: String,
    pub spilled: bool,
    pub total_bytes: Option<u64>,
    pub total_lines: Option<u64>,
    pub disk_capped: bool,
}

/// Captures `ssh.exec` stdout/stderr inline while total size <= `inline_max_bytes`, and
/// transparently switches to streaming directly into `spill_path` when exceeded.
pub struct SshOutputCapture {
    spill_path: Option<PathBuf>,
    inline_max_bytes: usize,
    stdout: Vec<u8>,
    stderr: Vec<u8>,
    disk: Option<ActiveDiskSpill>,
    disk_open_failed: bool,
    fallback_truncated: bool,
}

impl SshOutputCapture {
    pub fn new(spill_path: Option<PathBuf>, inline_max_bytes: Option<usize>) -> Self {
        let cap = inline_max_bytes
            .unwrap_or(DEFAULT_INLINE_MAX_BYTES)
            .max(1024);
        Self {
            spill_path,
            inline_max_bytes: cap,
            stdout: Vec::new(),
            stderr: Vec::new(),
            disk: None,
            disk_open_failed: false,
            fallback_truncated: false,
        }
    }

    pub fn push_stdout(&mut self, data: &[u8]) {
        self.push(false, data);
    }

    pub fn push_stderr(&mut self, data: &[u8]) {
        self.push(true, data);
    }

    fn push(&mut self, is_stderr: bool, data: &[u8]) {
        if data.is_empty() {
            return;
        }
        if let Some(ref mut disk) = self.disk {
            disk.write_chunk(data);
            return;
        }

        let new_total = self.stdout.len() + self.stderr.len() + data.len();
        if self.spill_path.is_some() && !self.disk_open_failed && new_total > self.inline_max_bytes
        {
            let path = self.spill_path.as_ref().unwrap();
            let head_cap = DEFAULT_PREVIEW_HEAD_BYTES.min(self.inline_max_bytes / 2);
            let tail_cap = DEFAULT_PREVIEW_TAIL_BYTES.min(self.inline_max_bytes / 2);
            match ActiveDiskSpill::open(path, head_cap, tail_cap) {
                Ok(mut disk) => {
                    if !self.stdout.is_empty() {
                        let need_sep =
                            !self.stderr.is_empty() && *self.stdout.last().unwrap() != b'\n';
                        disk.write_chunk(&self.stdout);
                        if need_sep {
                            disk.write_chunk(b"\n");
                        }
                    }
                    if !self.stderr.is_empty() {
                        disk.write_chunk(&self.stderr);
                    }
                    self.stdout = Vec::new();
                    self.stderr = Vec::new();
                    disk.write_chunk(data);
                    self.disk = Some(disk);
                    return;
                }
                Err(_) => {
                    // Never retry open on every subsequent chunk; cap memory safely below 16 MiB.
                    self.disk_open_failed = true;
                }
            }
        }

        if self.disk_open_failed {
            let current = self.stdout.len() + self.stderr.len();
            let remaining = MAX_FALLBACK_MEMORY_BYTES.saturating_sub(current);
            if remaining == 0 {
                self.fallback_truncated = true;
                return;
            }
            let take = data.len().min(remaining);
            if take < data.len() {
                self.fallback_truncated = true;
            }
            if is_stderr {
                self.stderr.extend_from_slice(&data[..take]);
            } else {
                self.stdout.extend_from_slice(&data[..take]);
            }
            return;
        }

        if is_stderr {
            self.stderr.extend_from_slice(data);
        } else {
            self.stdout.extend_from_slice(data);
        }
    }

    pub fn finish(self) -> SshStreamOutcome {
        if let Some(disk) = self.disk {
            let (preview, total_bytes, total_lines, disk_capped, persisted) = disk.finish();
            return SshStreamOutcome {
                stdout: preview,
                stderr: String::new(),
                spilled: persisted,
                total_bytes: Some(total_bytes),
                total_lines: Some(total_lines),
                disk_capped,
            };
        }
        let mut stdout = String::from_utf8_lossy(&self.stdout).into_owned();
        if self.fallback_truncated {
            stdout.push_str("\n\n[Output truncated in memory: failed to open spill file]");
        }
        SshStreamOutcome {
            stdout,
            stderr: String::from_utf8_lossy(&self.stderr).into_owned(),
            spilled: false,
            total_bytes: None,
            total_lines: None,
            disk_capped: false,
        }
    }
}

// ---------------------------------------------------------------------------
// In-place spill for mcp.call_tool content blocks
// ---------------------------------------------------------------------------

pub struct McpSpillOutcome {
    pub content: Vec<serde_json::Value>,
    pub spilled: bool,
    pub total_bytes: Option<u64>,
    pub total_lines: Option<u64>,
    pub disk_capped: bool,
}

fn extract_mcp_text_block<'a>(val: &'a serde_json::Value) -> Option<Cow<'a, str>> {
    let kind = val.get("type")?.as_str()?;
    if kind == "text" {
        return val.get("text")?.as_str().map(Cow::Borrowed);
    }
    if kind == "resource" {
        let resource = val.get("resource")?;
        let text = resource.get("text")?.as_str()?;
        if let Some(uri) = resource.get("uri").and_then(|v| v.as_str()) {
            if !uri.is_empty() {
                return Some(Cow::Owned(format!("[resource: {uri}]\n{text}")));
            }
        }
        return Some(Cow::Borrowed(text));
    }
    None
}

/// If the combined text payload in MCP `content` exceeds `inline_max_bytes`, writes the full text
/// directly to `spill_path` and replaces the oversized text blocks with a single compact middle
/// preview text block while preserving non-text blocks (e.g. images, audio, resource links).
pub fn maybe_spill_mcp_content(
    content: Vec<serde_json::Value>,
    spill_path: &Path,
    inline_max_bytes: Option<usize>,
) -> Result<McpSpillOutcome, SepError> {
    let threshold = inline_max_bytes
        .unwrap_or(DEFAULT_INLINE_MAX_BYTES)
        .max(1024);

    let mut text_count = 0usize;
    let mut total_text_bytes = 0usize;
    for item in &content {
        if let Some(t) = extract_mcp_text_block(item) {
            if text_count > 0 {
                total_text_bytes += 2; // "\n\n" separator between text blocks
            }
            total_text_bytes += t.len();
            text_count += 1;
        }
    }

    if text_count == 0 || total_text_bytes <= threshold {
        return Ok(McpSpillOutcome {
            content,
            spilled: false,
            total_bytes: None,
            total_lines: None,
            disk_capped: false,
        });
    }

    let head_cap = DEFAULT_PREVIEW_HEAD_BYTES.min(threshold / 2);
    let tail_cap = DEFAULT_PREVIEW_TAIL_BYTES.min(threshold / 2);
    let mut disk = ActiveDiskSpill::open(spill_path, head_cap, tail_cap)?;
    let mut non_text: Vec<serde_json::Value> = Vec::new();
    let mut first_text_pos: Option<usize> = None;
    let mut emitted_text = 0usize;

    for item in content {
        if let Some(text) = extract_mcp_text_block(&item) {
            if first_text_pos.is_none() {
                first_text_pos = Some(non_text.len());
            }
            if emitted_text > 0 {
                disk.write_chunk(b"\n\n");
            }
            disk.write_chunk(text.as_bytes());
            emitted_text += 1;
        } else {
            non_text.push(item);
        }
    }

    let (preview, total_bytes, total_lines, disk_capped, persisted) = disk.finish();
    if !persisted {
        return Err(SepError::new("EIO", "Failed to persist spilled MCP output"));
    }

    let preview_block = serde_json::json!({
        "type": "text",
        "text": preview,
    });
    let insert_at = first_text_pos.unwrap_or(0).min(non_text.len());
    non_text.insert(insert_at, preview_block);

    Ok(McpSpillOutcome {
        content: non_text,
        spilled: true,
        total_bytes: Some(total_bytes),
        total_lines: Some(total_lines),
        disk_capped,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "shuvix-spill-{}-{}",
            name,
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn resolve_spill_uri_rejects_non_tool_result_and_traversal() {
        assert!(resolve_spill_uri("/tmp/evil.txt").is_err());
        assert!(resolve_spill_uri("shuvix://file/abc/doc.txt").is_err());
        assert!(resolve_spill_uri("shuvix://tool-result/").is_err());
        assert!(resolve_spill_uri("shuvix://tool-result/only-one").is_err());
        assert!(resolve_spill_uri("shuvix://tool-result/sid/file.txt/").is_err());
        assert!(resolve_spill_uri("shuvix://tool-result/../escape.txt").is_err());
        assert!(resolve_spill_uri("shuvix://tool-result/sid/ok.txt").is_ok());
    }

    #[test]
    fn ssh_output_capture_stays_inline_below_threshold_and_spills_above() {
        let dir = temp_dir("ssh");
        let small_path = dir.join("small.txt");
        let mut small = SshOutputCapture::new(Some(small_path.clone()), Some(1024));
        small.push_stdout(b"hello stdout\n");
        small.push_stderr(b"warn stderr\n");
        let res_small = small.finish();
        assert!(!res_small.spilled);
        assert_eq!(res_small.stdout, "hello stdout\n");
        assert_eq!(res_small.stderr, "warn stderr\n");
        assert!(!small_path.exists());

        let big_path = dir.join("big.txt");
        let mut big = SshOutputCapture::new(Some(big_path.clone()), Some(2048));
        big.push_stdout(b"HEADER-LINE\n");
        for i in 0..300 {
            big.push_stdout(format!("middle line {i:04} payload\n").as_bytes());
        }
        big.push_stderr(b"FOOTER-ERR-LINE\n");
        let res_big = big.finish();
        assert!(res_big.spilled);
        assert!(res_big.stderr.is_empty());
        assert!(res_big.stdout.contains("HEADER-LINE"));
        assert!(res_big.stdout.contains("FOOTER-ERR-LINE"));
        assert!(res_big.stdout.contains("omitted"));
        assert!(res_big.stdout.lines().count() <= DEFAULT_PREVIEW_HEAD_LINES + DEFAULT_PREVIEW_TAIL_LINES + 5);
        assert!(res_big.total_bytes.unwrap() > 6000);
        assert_eq!(res_big.total_lines.unwrap(), 302);
        let disk_text = fs::read_to_string(&big_path).unwrap();
        assert!(disk_text.starts_with("HEADER-LINE\n"));
        assert!(disk_text.ends_with("FOOTER-ERR-LINE\n"));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn mcp_content_spills_oversized_text_and_preserves_images() {
        let dir = temp_dir("mcp");
        let spill_path = dir.join("mcp-out.txt");
        let big_text = format!(
            "START-MARKER\n{}END-MARKER",
            "x".repeat(5000)
        );
        let content = vec![
            serde_json::json!({ "type": "text", "text": big_text }),
            serde_json::json!({ "type": "image", "data": "AA==", "mimeType": "image/png" }),
        ];
        let out = maybe_spill_mcp_content(content, &spill_path, Some(2048)).unwrap();
        assert!(out.spilled);
        assert_eq!(out.content.len(), 2);
        assert_eq!(out.content[1]["type"], "image");
        let preview = out.content[0]["text"].as_str().unwrap();
        assert!(preview.contains("START-MARKER"));
        assert!(preview.contains("END-MARKER"));
        assert!(preview.contains("omitted"));
        assert_eq!(fs::read_to_string(&spill_path).unwrap(), big_text);
        let _ = fs::remove_dir_all(&dir);
    }
}
