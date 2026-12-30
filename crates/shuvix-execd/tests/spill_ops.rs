//! Integration & behavioral tests for execution-plane in-place `spill_uri`
//! (`crates/shuvix-execd/src/spill.rs`, `ssh_ops.rs`, `mcp_ops.rs`, and SEP framing).
//!
//! Covers EXD-SP-01 ~ EXD-SP-12, EXD-SSH-01 ~ EXD-SSH-02, and EXD-MCP-01 ~ EXD-MCP-03.

use serde_json::{json, Value};
use shuvix_execd::mcp_ops::{
    McpCallToolParams, McpCallToolResult, McpManager, McpServerSpec,
};
use shuvix_execd::protocol::{
    read_frame, write_frame, Frame, FrameKind, DEFAULT_MAX_FRAME_BYTES,
};
use shuvix_execd::spill::{
    maybe_spill_mcp_content, resolve_spill_uri, SshOutputCapture, DEFAULT_INLINE_MAX_BYTES,
    DEFAULT_PREVIEW_HEAD_BYTES, DEFAULT_PREVIEW_HEAD_LINES, DEFAULT_PREVIEW_TAIL_BYTES,
    DEFAULT_PREVIEW_TAIL_LINES, MAX_SPILL_FILE_BYTES,
};
use shuvix_execd::ssh_ops::{SshExecParams, SshExecResult, SshManager};
use shuvix_execd::sys_ops::tool_results_directory;
use std::collections::HashMap;
use std::fs;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::PathBuf;
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::thread;

const EXECD_BIN: &str = env!("CARGO_BIN_EXE_shuvix-execd");
static COUNTER: AtomicU64 = AtomicU64::new(0);

struct TempDir(PathBuf);

impl TempDir {
    fn new(prefix: &str) -> Self {
        let seq = COUNTER.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "shuvix-execd-spill-{prefix}-{}-{seq}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).expect("create temp dir");
        Self(dir)
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

struct ExecdSession {
    child: Child,
    stdin: ChildStdin,
    stdout: ChildStdout,
    next_id: u32,
}

impl ExecdSession {
    fn spawn(tool_results_dir_env: Option<&str>) -> (Self, Value) {
        let mut cmd = Command::new(EXECD_BIN);
        cmd.arg("--stdio")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        match tool_results_dir_env {
            Some(v) => {
                cmd.env("SHUVIX_TOOL_RESULTS_DIR", v);
            }
            None => {
                cmd.env_remove("SHUVIX_TOOL_RESULTS_DIR");
            }
        }
        let mut child = cmd.spawn().expect("spawn shuvix-execd --stdio");
        let stdin = child.stdin.take().unwrap();
        let stdout = child.stdout.take().unwrap();
        let mut sess = Self {
            child,
            stdin,
            stdout,
            next_id: 1,
        };
        let hello = sess.req_ok(
            "sys.hello",
            json!({ "protocol_min": 1, "protocol_max": 1 }),
            Vec::new(),
        );
        (sess, hello.0)
    }

    fn send_req(&mut self, method: &str, params: Value, body: Vec<u8>) -> u32 {
        let id = self.next_id;
        self.next_id += 1;
        let frame = Frame::with_json(
            FrameKind::Req,
            id,
            &json!({ "method": method, "params": params }),
            body,
        );
        write_frame(&mut self.stdin, &frame).expect("write frame");
        id
    }

    fn read_next_frame(&mut self) -> Frame {
        read_frame(&mut self.stdout, DEFAULT_MAX_FRAME_BYTES)
            .expect("read frame")
            .expect("unexpected EOF from execd")
    }

    fn req_raw(&mut self, method: &str, params: Value, body: Vec<u8>) -> Frame {
        let id = self.send_req(method, params, body);
        loop {
            let f = self.read_next_frame();
            if f.stream_id == id {
                return f;
            }
        }
    }

    fn req_ok(&mut self, method: &str, params: Value, body: Vec<u8>) -> (Value, Vec<u8>) {
        let f = self.req_raw(method, params, body);
        assert_eq!(
            f.kind,
            FrameKind::ResOk,
            "expected ResOk for {method}, got {:?}: {}",
            f.kind,
            String::from_utf8_lossy(&f.meta)
        );
        let meta: Value = serde_json::from_slice(&f.meta).unwrap();
        (meta["result"].clone(), f.body)
    }

    fn req_err(&mut self, method: &str, params: Value, body: Vec<u8>) -> (String, String) {
        let f = self.req_raw(method, params, body);
        assert_eq!(
            f.kind,
            FrameKind::ResErr,
            "expected ResErr for {method}, got {:?}: {}",
            f.kind,
            String::from_utf8_lossy(&f.meta)
        );
        let meta: Value = serde_json::from_slice(&f.meta).unwrap();
        (
            meta["error"]["code"].as_str().unwrap_or("").to_string(),
            meta["error"]["message"].as_str().unwrap_or("").to_string(),
        )
    }
}

impl Drop for ExecdSession {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

// ===========================================================================
// Group A: spill.rs unit/behavioral tests (EXD-SP-01 ~ EXD-SP-12)
// ===========================================================================

#[test]
fn exd_sp_01_resolve_spill_uri_accepts_valid_two_segment_uris() {
    let base = tool_results_directory();
    let cases = [
        ("shuvix://tool-result/sess-01/call_123.txt", "sess-01", "call_123.txt"),
        ("shuvix://tool-result/s1/a.b-c_1.log", "s1", "a.b-c_1.log"),
        ("shuvix://tool-result/019c8e49-31e3/tool-call.txt", "019c8e49-31e3", "tool-call.txt"),
    ];
    for (uri, seg1, seg2) in cases {
        let resolved = resolve_spill_uri(uri).unwrap_or_else(|e| {
            panic!("expected valid spill_uri {uri}, got error: {}: {}", e.code, e.message)
        });
        assert_eq!(resolved, base.join(seg1).join(seg2), "uri={uri}");
    }
}

#[test]
fn exd_sp_02_resolve_spill_uri_rejects_malformed_and_unsafe_uris_with_einval() {
    let invalid_cases = [
        // Non-tool-result schemes / raw paths / case mismatch
        "",
        "/tmp/evil.txt",
        "C:\\evil.txt",
        "relative/path.txt",
        "shuvix://file/abc/doc.txt",
        "shuvix://library/abc/doc.txt",
        "SHUVIX://tool-result/sid/file.txt",
        "shuvix://TOOL-RESULT/sid/file.txt",
        // 0 segments, 1 segment, >2 segments
        "shuvix://tool-result/",
        "shuvix://tool-result/only-one",
        "shuvix://tool-result/sid/sub/file.txt",
        "shuvix://tool-result/sid/a/b/c.txt",
        // Empty segments / double slash / trailing slash
        "shuvix://tool-result//file.txt",
        "shuvix://tool-result/sid/",
        "shuvix://tool-result/sid/file.txt/",
        "shuvix://tool-result/sid//file.txt",
        // Dot & parent traversal
        "shuvix://tool-result/./file.txt",
        "shuvix://tool-result/../escape.txt",
        "shuvix://tool-result/sid/.",
        "shuvix://tool-result/sid/..",
        // Windows drive / ADS colons and percent-encoded variants
        "shuvix://tool-result/C:/file.txt",
        "shuvix://tool-result/sid/file.txt:ads",
        "shuvix://tool-result/sid/a%3Ab.txt",
        "shuvix://tool-result/sid/a%3ab.txt",
        "shuvix://tool-result/c%3a/file.txt",
        // Percent-encoded slashes and backslashes
        "shuvix://tool-result/sid/a%2Fb.txt",
        "shuvix://tool-result/sid/a%2fb.txt",
        "shuvix://tool-result/sid/a%5Cb.txt",
        "shuvix://tool-result/sid/a%5cb.txt",
        "shuvix://tool-result/a%2fb/file.txt",
        // Query, fragment, backslash, NUL
        "shuvix://tool-result/sid/file.txt?foo=1",
        "shuvix://tool-result/sid/file.txt#section",
        "shuvix://tool-result/sid/a\\b.txt",
        "shuvix://tool-result/sid/file.txt\0",
    ];

    for uri in invalid_cases {
        let err = resolve_spill_uri(uri)
            .expect_err(&format!("expected EINVAL for invalid spill_uri: {uri:?}"));
        assert_eq!(
            err.code, "EINVAL",
            "expected EINVAL for {uri:?}, got {} ({})",
            err.code, err.message
        );
    }
}

#[test]
fn exd_sp_03_ssh_capture_inline_at_exact_boundary_and_without_spill_path() {
    let dir = TempDir::new("sp03");

    // 1. Exact inline boundary (stdout + stderr == inline_max_bytes == 2048): stays inline
    let path = dir.0.join("exact-boundary.txt");
    let mut cap = SshOutputCapture::new(Some(path.clone()), Some(2048));
    cap.push_stdout(&vec![b'A'; 1024]);
    cap.push_stderr(&vec![b'B'; 1024]);
    let out = cap.finish();
    assert!(!out.spilled);
    assert_eq!(out.stdout.len(), 1024);
    assert_eq!(out.stderr.len(), 1024);
    assert_eq!(out.total_bytes, None);
    assert_eq!(out.total_lines, None);
    assert!(!out.disk_capped);
    assert!(!path.exists(), "inline output must not touch disk");

    // 2. spill_path = None stays inline even above DEFAULT_INLINE_MAX_BYTES
    let mut no_spill = SshOutputCapture::new(None, None);
    let big = vec![b'X'; DEFAULT_INLINE_MAX_BYTES + 4096];
    no_spill.push_stdout(&big);
    no_spill.push_stderr(b"err-line\n");
    let out_no = no_spill.finish();
    assert!(!out_no.spilled);
    assert_eq!(out_no.stdout.len(), DEFAULT_INLINE_MAX_BYTES + 4096);
    assert_eq!(out_no.stderr, "err-line\n");
    assert_eq!(out_no.total_bytes, None);
    assert_eq!(out_no.total_lines, None);
    assert!(!out_no.disk_capped);

    // 3. Empty output
    let empty_path = dir.0.join("empty.txt");
    let empty = SshOutputCapture::new(Some(empty_path.clone()), Some(1024)).finish();
    assert!(!empty.spilled);
    assert!(empty.stdout.is_empty());
    assert!(empty.stderr.is_empty());
    assert!(!empty_path.exists());
}

#[test]
fn exd_sp_04_ssh_capture_spills_merges_stdout_stderr_and_creates_nested_dirs() {
    let dir = TempDir::new("sp04");

    // Case 1: stdout does NOT end with '\n' before stderr -> inserts '\n' separator on spill
    let path1 = dir.0.join("nested").join("deep").join("merged-sep.txt");
    let mut cap1 = SshOutputCapture::new(Some(path1.clone()), Some(2048));
    cap1.push_stdout(b"HEAD-NO-NL");
    cap1.push_stderr(b"STDERR-PART\n");
    let body = "M".repeat(3000) + "\nTAIL-MARKER\n";
    cap1.push_stdout(body.as_bytes());
    let out1 = cap1.finish();

    assert!(out1.spilled);
    assert!(out1.stderr.is_empty());
    assert!(!out1.disk_capped);
    let expected_disk = format!("HEAD-NO-NL\nSTDERR-PART\n{body}");
    assert_eq!(fs::read_to_string(&path1).unwrap(), expected_disk);
    assert_eq!(out1.total_bytes, Some(expected_disk.len() as u64));
    assert_eq!(out1.total_lines, Some(4));
    assert!(out1.stdout.contains("HEAD-NO-NL"));
    assert!(out1.stdout.contains("TAIL-MARKER"));
    assert!(out1.stdout.contains("... [omitted "));
    assert!(out1.stdout.contains(" total output] ..."));

    // Case 2: stdout ALREADY ends with '\n' before stderr -> no duplicate '\n'
    let path2 = dir.0.join("merged-no-dup.txt");
    let mut cap2 = SshOutputCapture::new(Some(path2.clone()), Some(2048));
    cap2.push_stdout(b"HEAD-WITH-NL\n");
    cap2.push_stderr(b"ERR-LINE\n");
    cap2.push_stdout(&vec![b'z'; 3000]);
    let out2 = cap2.finish();
    assert!(out2.spilled);
    let disk2 = fs::read_to_string(&path2).unwrap();
    assert!(disk2.starts_with("HEAD-WITH-NL\nERR-LINE\nzzz"));
    assert_eq!(out2.total_bytes, Some(disk2.len() as u64));
    assert_eq!(out2.total_lines, Some(3)); // trailing 'z' line has no '\n'
}

#[test]
fn exd_sp_05_ssh_capture_short_lines_30000_caps_preview_lines_and_counts_total_lines() {
    let dir = TempDir::new("sp05");

    // D2 regression: 30,000 lines of "a\n" (60,000 bytes > 50 KiB default threshold)
    let path = dir.0.join("short-lines.txt");
    let mut cap = SshOutputCapture::new(Some(path.clone()), None);
    let chunk = "a\n".repeat(1000);
    for _ in 0..30 {
        cap.push_stdout(chunk.as_bytes());
    }
    let out = cap.finish();

    assert!(out.spilled);
    assert!(!out.disk_capped);
    assert_eq!(out.total_bytes, Some(60_000));
    assert_eq!(out.total_lines, Some(30_000));
    let preview_lines = out.stdout.lines().count();
    assert!(
        preview_lines <= DEFAULT_PREVIEW_HEAD_LINES + DEFAULT_PREVIEW_TAIL_LINES + 5,
        "preview must stay <= 165 lines to never trigger control-plane boomerang re-spill, got {preview_lines}"
    );
    assert!(
        out.stdout.len() <= 9 * 1024,
        "preview byte length must stay compact, got {}",
        out.stdout.len()
    );
    assert_eq!(fs::read_to_string(&path).unwrap().len(), 60_000);

    // Non-trailing-newline line counting accuracy
    let path_nonl = dir.0.join("no-trailing-nl.txt");
    let mut cap_nonl = SshOutputCapture::new(Some(path_nonl.clone()), Some(1024));
    let payload = format!("line1\nline2\n{}", "x".repeat(1200));
    cap_nonl.push_stdout(payload.as_bytes());
    let out_nonl = cap_nonl.finish();
    assert!(out_nonl.spilled);
    assert_eq!(out_nonl.total_bytes, Some(payload.len() as u64));
    assert_eq!(out_nonl.total_lines, Some(3));
}

#[test]
fn exd_sp_06_utf8_with_mixed_binary_boundary_and_open_failure_memory_cap() {
    let dir = TempDir::new("sp06");

    // 1. Mixed invalid binary prefix + trailing multi-byte UTF-8 straddling head_cap (1024)
    //    and continuation bytes at start of tail_cap (1024).
    let bin_path = dir.0.join("utf8-bin.bin");
    let mut cap = SshOutputCapture::new(Some(bin_path.clone()), Some(2048));
    // Construct 1022 bytes ending just before a 4-byte emoji '🚀' (F0 9F 9A 80) so bytes 1022..1024
    // only capture the first 2 bytes of '🚀' inside head_cap=1024.
    let mut raw = Vec::new();
    raw.extend_from_slice(&[0xff, 0xfe, b'H', b'D', b'\n']); // invalid binary bytes early in head
    raw.extend(std::iter::repeat(b'h').take(1022 - raw.len()));
    raw.extend_from_slice("🚀".as_bytes()); // straddles index 1022..1026
    raw.extend_from_slice(&vec![b'm'; 4000]);
    // Put a 3-byte char '中' (E4 B8 AD) straddling the start of the last 1024 bytes:
    // Make tail_len after '中' = 1022 bytes -> tail_cap=1024 captures [B8, AD] + 1022 bytes
    raw.extend_from_slice("中".as_bytes());
    raw.extend_from_slice(b"TAIL-OK");
    raw.extend(std::iter::repeat(b't').take(1022 - b"TAIL-OK".len()));
    cap.push_stdout(&raw);
    let out = cap.finish();

    assert!(out.spilled);
    assert_eq!(fs::read(&bin_path).unwrap(), raw);
    let sep_idx = out.stdout.find("\n\n... [omitted ").expect("omission marker");
    let head_part = &out.stdout[..sep_idx];
    let tail_marker = " total output] ...\n\n";
    let tail_idx = out.stdout.find(tail_marker).expect("tail marker") + tail_marker.len();
    let tail_part = &out.stdout[tail_idx..];

    // Earlier binary bytes produce U+FFFD at the start, but the trailing truncated '🚀'
    // MUST be trimmed cleanly (head_part ends with 'h', NOT U+FFFD).
    assert!(
        head_part.ends_with('h'),
        "head should trim incomplete trailing UTF-8 char even after earlier binary bytes; tail of head={:?}",
        &head_part[head_part.len().saturating_sub(16)..]
    );
    // Tail starts cleanly at "TAIL-OK", NOT U+FFFD from orphaned UTF-8 continuation bytes.
    assert!(
        tail_part.starts_with("TAIL-OK"),
        "tail should skip leading UTF-8 continuation bytes; start of tail={:?}",
        &tail_part[..tail_part.len().min(16)]
    );

    // 2. Open failure retries only once and falls back to 8 MiB in-memory cap
    let existing_dir_as_file = dir.0.join("cannot-open-dir");
    fs::create_dir_all(&existing_dir_as_file).unwrap();
    let mut cap_fail = SshOutputCapture::new(Some(existing_dir_as_file), Some(1024));
    let chunk_256k = vec![b'Z'; 256 * 1024];
    for _ in 0..36 {
        // 9 MiB total > 8 MiB fallback ceiling
        cap_fail.push_stdout(&chunk_256k);
    }
    let out_fail = cap_fail.finish();
    assert!(!out_fail.spilled);
    assert_eq!(out_fail.total_bytes, None);
    assert_eq!(out_fail.total_lines, None);
    assert!(!out_fail.disk_capped);
    assert!(out_fail
        .stdout
        .ends_with("\n\n[Output truncated in memory: failed to open spill file]"));
    let cap_limit = 8 * 1024 * 1024 + 256;
    assert!(
        out_fail.stdout.len() <= cap_limit,
        "in-memory fallback must be capped around 8 MiB, got {}",
        out_fail.stdout.len()
    );
}

#[test]
fn exd_sp_07_threshold_clamped_to_1024_and_mcp_short_line_preview_capped() {
    let dir = TempDir::new("sp07");

    // 1. SshOutputCapture clamps inline_max_bytes < 1024 up to 1024
    let ssh_1024 = dir.0.join("ssh-1024.txt");
    let mut c1 = SshOutputCapture::new(Some(ssh_1024.clone()), Some(16));
    c1.push_stdout(&vec![b'a'; 1024]);
    let o1 = c1.finish();
    assert!(!o1.spilled);
    assert!(!ssh_1024.exists());

    let ssh_1025 = dir.0.join("ssh-1025.txt");
    let mut c2 = SshOutputCapture::new(Some(ssh_1025.clone()), Some(0));
    c2.push_stdout(&vec![b'a'; 1025]);
    let o2 = c2.finish();
    assert!(o2.spilled);
    assert_eq!(o2.total_bytes, Some(1025));
    assert!(ssh_1025.exists());

    // 2. maybe_spill_mcp_content clamps inline_max_bytes < 1024 up to 1024
    let mcp_1024 = dir.0.join("mcp-1024.txt");
    let res_1024 = maybe_spill_mcp_content(
        vec![json!({ "type": "text", "text": "b".repeat(1024) })],
        &mcp_1024,
        Some(10),
    )
    .unwrap();
    assert!(!res_1024.spilled);
    assert!(!mcp_1024.exists());

    let mcp_1025 = dir.0.join("mcp-1025.txt");
    let res_1025 = maybe_spill_mcp_content(
        vec![json!({ "type": "text", "text": "b".repeat(1025) })],
        &mcp_1025,
        Some(10),
    )
    .unwrap();
    assert!(res_1025.spilled);
    assert_eq!(res_1025.total_bytes, Some(1025));
    assert!(mcp_1025.exists());

    // 3. D2 regression on MCP path: 30,000 short lines "a\n"
    let mcp_short = dir.0.join("mcp-short.txt");
    let short_text = "a\n".repeat(30_000);
    let out_short = maybe_spill_mcp_content(
        vec![json!({ "type": "text", "text": short_text })],
        &mcp_short,
        None,
    )
    .unwrap();
    assert!(out_short.spilled);
    assert_eq!(out_short.total_bytes, Some(60_000));
    assert_eq!(out_short.total_lines, Some(30_000));
    let preview = out_short.content[0]["text"].as_str().unwrap();
    assert!(
        preview.lines().count() <= DEFAULT_PREVIEW_HEAD_LINES + DEFAULT_PREVIEW_TAIL_LINES + 5,
        "MCP preview lines must stay <= 165, got {}",
        preview.lines().count()
    );
}

#[test]
fn exd_sp_08_max_spill_file_bytes_constant_is_512_mib() {
    assert_eq!(MAX_SPILL_FILE_BYTES, 512 * 1024 * 1024);
}

#[test]
fn exd_sp_09_mcp_content_no_text_or_below_threshold_stays_inline() {
    let dir = TempDir::new("sp09");

    // Empty content
    let p_empty = dir.0.join("empty.txt");
    let r_empty = maybe_spill_mcp_content(vec![], &p_empty, Some(1024)).unwrap();
    assert!(!r_empty.spilled);
    assert!(r_empty.content.is_empty());
    assert_eq!(r_empty.total_bytes, None);
    assert_eq!(r_empty.total_lines, None);
    assert!(!r_empty.disk_capped);
    assert!(!p_empty.exists());

    // Only non-text blocks (image, audio, resource_link, binary resource blob)
    let p_nontext = dir.0.join("nontext.txt");
    let nontext = vec![
        json!({ "type": "image", "data": "A".repeat(4000), "mimeType": "image/png" }),
        json!({ "type": "audio", "data": "B".repeat(4000), "mimeType": "audio/wav" }),
        json!({ "type": "resource_link", "uri": "file:///a.bin", "name": "a.bin" }),
        json!({ "type": "resource", "resource": { "uri": "file:///b.bin", "blob": "C".repeat(4000) } }),
    ];
    let r_nontext = maybe_spill_mcp_content(nontext.clone(), &p_nontext, Some(1024)).unwrap();
    assert!(!r_nontext.spilled);
    assert_eq!(r_nontext.content, nontext);
    assert!(!p_nontext.exists());

    // Multiple text blocks whose combined length including "\n\n" separator == 1024 -> stays inline
    let p_exact = dir.0.join("exact.txt");
    let exact = vec![
        json!({ "type": "text", "text": "x".repeat(511) }),
        json!({ "type": "text", "text": "y".repeat(511) }), // 511 + 2 + 511 = 1024
    ];
    let r_exact = maybe_spill_mcp_content(exact.clone(), &p_exact, Some(1024)).unwrap();
    assert!(!r_exact.spilled);
    assert_eq!(r_exact.content, exact);
    assert!(!p_exact.exists());
}

#[test]
fn exd_sp_10_mcp_content_spills_multi_text_and_resource_text_preserving_non_text_order() {
    let dir = TempDir::new("sp10");
    let spill_path = dir.0.join("multi.txt");

    let img = json!({ "type": "image", "data": "iVBORw0=", "mimeType": "image/png" });
    let audio = json!({ "type": "audio", "data": "UklGRg==", "mimeType": "audio/wav" });
    let bin_res = json!({ "type": "resource", "resource": { "uri": "file:///bin", "blob": "AA==" } });

    let t1 = format!("FIRST-BLOCK\n{}", "1".repeat(800));
    let r1_text = format!("RES-BODY\n{}", "2".repeat(800));
    let t2 = format!("{}\nLAST-BLOCK", "3".repeat(800));

    let content = vec![
        img.clone(),
        json!({ "type": "text", "text": t1 }),
        json!({ "type": "resource", "resource": { "uri": "file:///doc.md", "text": r1_text } }),
        audio.clone(),
        json!({ "type": "text", "text": t2 }),
        bin_res.clone(),
    ];

    let out = maybe_spill_mcp_content(content, &spill_path, Some(1024)).unwrap();
    assert!(out.spilled);
    assert!(!out.disk_capped);
    // Non-text blocks stay in relative order; single preview text block inserted at first_text_pos (index 1)
    assert_eq!(out.content.len(), 4);
    assert_eq!(out.content[0], img);
    assert_eq!(out.content[1]["type"], "text");
    assert_eq!(out.content[2], audio);
    assert_eq!(out.content[3], bin_res);

    let expected_disk = format!("{t1}\n\n[resource: file:///doc.md]\n{r1_text}\n\n{t2}");
    assert_eq!(fs::read_to_string(&spill_path).unwrap(), expected_disk);
    assert_eq!(out.total_bytes, Some(expected_disk.len() as u64));
    assert_eq!(
        out.total_lines,
        Some(expected_disk.lines().count() as u64)
    );

    let preview = out.content[1]["text"].as_str().unwrap();
    assert!(preview.contains("FIRST-BLOCK"));
    assert!(preview.contains("LAST-BLOCK"));
    assert!(preview.contains("... [omitted "));
}

#[test]
fn exd_sp_11_mcp_resource_uri_prefix_and_unwritable_path_returns_error() {
    let dir = TempDir::new("sp11");

    // Resource with empty URI omits "[resource: ...]" prefix; non-empty URI retains it
    let spill_path = dir.0.join("res-uri.txt");
    let content = vec![
        json!({ "type": "resource", "resource": { "uri": "https://example.test/spec", "text": "A".repeat(700) } }),
        json!({ "type": "resource", "resource": { "uri": "", "text": "B".repeat(700) } }),
        json!({ "type": "resource", "resource": { "text": "C".repeat(700) } }),
    ];
    let out = maybe_spill_mcp_content(content, &spill_path, Some(1024)).unwrap();
    assert!(out.spilled);
    let disk = fs::read_to_string(&spill_path).unwrap();
    assert!(disk.starts_with("[resource: https://example.test/spec]\nAAA"));
    assert!(!disk.contains("[resource: ]"));
    assert!(disk.contains(&format!("\n\n{}\n\n{}", "B".repeat(700), "C".repeat(700))));

    // Unwritable target (existing directory) returns SepError
    let dir_target = dir.0.join("existing-dir");
    fs::create_dir_all(&dir_target).unwrap();
    let err = maybe_spill_mcp_content(
        vec![json!({ "type": "text", "text": "X".repeat(2048) })],
        &dir_target,
        Some(1024),
    )
    .err()
    .expect("expected error when spill_path is an existing directory");
    assert!(!err.code.is_empty());
}

#[test]
fn exd_sp_12_default_constants_and_trailing_newline_line_counts() {
    assert_eq!(DEFAULT_INLINE_MAX_BYTES, 50 * 1024);
    assert_eq!(DEFAULT_PREVIEW_HEAD_BYTES, 4 * 1024);
    assert_eq!(DEFAULT_PREVIEW_TAIL_BYTES, 4 * 1024);
    assert_eq!(DEFAULT_PREVIEW_HEAD_LINES, 80);
    assert_eq!(DEFAULT_PREVIEW_TAIL_LINES, 80);

    let dir = TempDir::new("sp12");
    let p1 = dir.0.join("with-nl.txt");
    let with_nl = "row\n".repeat(400); // 1600 bytes, 400 lines ending in '\n'
    let o1 = maybe_spill_mcp_content(
        vec![json!({ "type": "text", "text": with_nl })],
        &p1,
        Some(1024),
    )
    .unwrap();
    assert_eq!(o1.total_lines, Some(400));

    let p2 = dir.0.join("without-nl.txt");
    let without_nl = format!("{}last", "row\n".repeat(400)); // 401 lines, no trailing '\n'
    let o2 = maybe_spill_mcp_content(
        vec![json!({ "type": "text", "text": without_nl })],
        &p2,
        Some(1024),
    )
    .unwrap();
    assert_eq!(o2.total_lines, Some(401));
}

// ===========================================================================
// Group B: ssh_ops & mcp_ops pre-validation, serde & end-to-end SEP tests
// ===========================================================================

#[test]
fn exd_ssh_01_exec_prevalidates_spill_uri_before_empty_hops_ssh_error() {
    let mgr = SshManager::new();
    let cancel = Arc::new(AtomicBool::new(false));

    // Invalid spill_uri -> EINVAL BEFORE checking hops (which would otherwise be SSH_ERROR)
    let err = mgr
        .exec(
            SshExecParams {
                session_id: "s1".into(),
                alias: "prod".into(),
                hops: vec![],
                command: "echo hi".into(),
                timeout_ms: Some(1000),
                spill_uri: Some("shuvix://tool-result/../escape.txt".into()),
                inline_max_bytes: Some(2048),
            },
            Arc::clone(&cancel),
        )
        .expect_err("expected EINVAL");
    assert_eq!(err.code, "EINVAL");

    // Valid spill_uri passes pre-validation and reaches hop validation -> SSH_ERROR
    let err_ok_uri = mgr
        .exec(
            SshExecParams {
                session_id: "s1".into(),
                alias: "prod".into(),
                hops: vec![],
                command: "echo hi".into(),
                timeout_ms: Some(1000),
                spill_uri: Some("shuvix://tool-result/s1/call-1.txt".into()),
                inline_max_bytes: Some(2048),
            },
            Arc::clone(&cancel),
        )
        .expect_err("expected SSH_ERROR for empty hops");
    assert_eq!(err_ok_uri.code, "SSH_ERROR");

    // Over real SEP framing via shuvix-execd --stdio
    let dir = TempDir::new("ssh01");
    let (mut sess, _) = ExecdSession::spawn(Some(dir.0.to_str().unwrap()));
    let (code, _) = sess.req_err(
        "ssh.exec",
        json!({
            "session_id": "s1",
            "alias": "prod",
            "hops": [],
            "command": "echo hi",
            "spill_uri": "shuvix://tool-result/only-one"
        }),
        Vec::new(),
    );
    assert_eq!(code, "EINVAL");

    let (code2, _) = sess.req_err(
        "ssh.exec",
        json!({
            "session_id": "s1",
            "alias": "prod",
            "hops": [],
            "command": "echo hi",
            "spill_uri": "shuvix://tool-result/s1/valid.txt",
            "inline_max_bytes": 4096
        }),
        Vec::new(),
    );
    assert_eq!(code2, "SSH_ERROR");
}

#[test]
fn exd_ssh_02_ssh_exec_serde_skip_serializing_if_and_param_defaults() {
    // Inline SshExecResult omits optional spill fields
    let inline_res = SshExecResult {
        stdout: "ok\n".into(),
        stderr: String::new(),
        exit_code: 0,
        timed_out: false,
        aborted: false,
        spilled: None,
        total_bytes: None,
        total_lines: None,
        disk_capped: None,
    };
    let inline_val = serde_json::to_value(&inline_res).unwrap();
    let inline_obj = inline_val.as_object().unwrap();
    assert!(!inline_obj.contains_key("spilled"));
    assert!(!inline_obj.contains_key("total_bytes"));
    assert!(!inline_obj.contains_key("total_lines"));
    assert!(!inline_obj.contains_key("disk_capped"));

    // Spilled SshExecResult serializes all 4 fields
    let spilled_res = SshExecResult {
        stdout: "preview".into(),
        stderr: String::new(),
        exit_code: 0,
        timed_out: false,
        aborted: false,
        spilled: Some(true),
        total_bytes: Some(123_456),
        total_lines: Some(4_200),
        disk_capped: Some(true),
    };
    let spilled_val = serde_json::to_value(&spilled_res).unwrap();
    assert_eq!(spilled_val["spilled"], true);
    assert_eq!(spilled_val["total_bytes"], 123_456);
    assert_eq!(spilled_val["total_lines"], 4_200);
    assert_eq!(spilled_val["disk_capped"], true);

    // SshExecParams defaults
    let minimal: SshExecParams = serde_json::from_value(json!({
        "session_id": "s1",
        "alias": "a",
        "hops": [],
        "command": "ls"
    }))
    .unwrap();
    assert_eq!(minimal.spill_uri, None);
    assert_eq!(minimal.inline_max_bytes, None);

    let full: SshExecParams = serde_json::from_value(json!({
        "session_id": "s1",
        "alias": "a",
        "hops": [],
        "command": "ls",
        "spill_uri": "shuvix://tool-result/s1/x.txt",
        "inline_max_bytes": 8192
    }))
    .unwrap();
    assert_eq!(full.spill_uri.as_deref(), Some("shuvix://tool-result/s1/x.txt"));
    assert_eq!(full.inline_max_bytes, Some(8192));
}

#[test]
fn exd_mcp_01_call_tool_prevalidates_spill_uri_before_connecting() {
    let mgr = McpManager::new();
    let cancel = Arc::new(AtomicBool::new(false));
    let dummy_server = McpServerSpec {
        id: "srv-1".into(),
        name: "demo".into(),
        transport: "unsupported-transport".into(),
        command: String::new(),
        args: vec![],
        env: HashMap::new(),
        cwd: None,
        url: String::new(),
        headers: HashMap::new(),
    };

    // Invalid spill_uri rejected BEFORE connect_client sees unsupported transport
    let err = mgr
        .call_tool(
            McpCallToolParams {
                server: dummy_server.clone(),
                tool_name: "run".into(),
                arguments: json!({}),
                timeout_ms: Some(1000),
                spill_uri: Some("/tmp/not-a-uri.txt".into()),
                inline_max_bytes: Some(2048),
            },
            Arc::clone(&cancel),
        )
        .expect_err("expected EINVAL");
    assert_eq!(err.code, "EINVAL");
    assert!(
        err.message.contains("spill_uri"),
        "error should cite spill_uri before transport check: {}",
        err.message
    );

    // Valid spill_uri passes pre-validation and hits transport error
    let err2 = mgr
        .call_tool(
            McpCallToolParams {
                server: dummy_server,
                tool_name: "run".into(),
                arguments: json!({}),
                timeout_ms: Some(1000),
                spill_uri: Some("shuvix://tool-result/s1/mcp-1.txt".into()),
                inline_max_bytes: Some(2048),
            },
            Arc::clone(&cancel),
        )
        .expect_err("expected transport error");
    assert_eq!(err2.code, "EINVAL");
    assert!(
        err2.message.contains("unsupported MCP transport"),
        "expected transport validation error, got: {}",
        err2.message
    );

    // Over real SEP framing via shuvix-execd --stdio
    let dir = TempDir::new("mcp01");
    let (mut sess, _) = ExecdSession::spawn(Some(dir.0.to_str().unwrap()));
    let (code, msg) = sess.req_err(
        "mcp.call_tool",
        json!({
            "server": {
                "id": "srv-1",
                "name": "demo",
                "transport": "http",
                "url": "http://127.0.0.1:1/unreachable"
            },
            "tool_name": "run",
            "arguments": {},
            "spill_uri": "shuvix://tool-result/s1/sub/too-deep.txt"
        }),
        Vec::new(),
    );
    assert_eq!(code, "EINVAL");
    assert!(msg.contains("spill_uri") || msg.contains("2 segments"));
}

#[test]
fn exd_mcp_02_mcp_call_tool_serde_skip_serializing_if_including_disk_capped() {
    // Inline McpCallToolResult omits optional spill fields
    let inline_res = McpCallToolResult {
        content: vec![json!({ "type": "text", "text": "hello" })],
        is_error: false,
        spilled: None,
        total_bytes: None,
        total_lines: None,
        disk_capped: None,
    };
    let inline_val = serde_json::to_value(&inline_res).unwrap();
    let inline_obj = inline_val.as_object().unwrap();
    assert!(!inline_obj.contains_key("spilled"));
    assert!(!inline_obj.contains_key("total_bytes"));
    assert!(!inline_obj.contains_key("total_lines"));
    assert!(!inline_obj.contains_key("disk_capped"));

    // Spilled McpCallToolResult serializes all 4 optional fields including disk_capped (D3)
    let spilled_res = McpCallToolResult {
        content: vec![json!({ "type": "text", "text": "preview" })],
        is_error: false,
        spilled: Some(true),
        total_bytes: Some(98_765),
        total_lines: Some(1_234),
        disk_capped: Some(true),
    };
    let spilled_val = serde_json::to_value(&spilled_res).unwrap();
    assert_eq!(spilled_val["spilled"], true);
    assert_eq!(spilled_val["total_bytes"], 98_765);
    assert_eq!(spilled_val["total_lines"], 1_234);
    assert_eq!(spilled_val["disk_capped"], true);

    // McpCallToolParams defaults
    let minimal: McpCallToolParams = serde_json::from_value(json!({
        "server": { "id": "s", "name": "n", "transport": "http", "url": "http://127.0.0.1/mcp" },
        "tool_name": "ping"
    }))
    .unwrap();
    assert_eq!(minimal.spill_uri, None);
    assert_eq!(minimal.inline_max_bytes, None);

    let full: McpCallToolParams = serde_json::from_value(json!({
        "server": { "id": "s", "name": "n", "transport": "http", "url": "http://127.0.0.1/mcp" },
        "tool_name": "ping",
        "spill_uri": "shuvix://tool-result/s1/call.txt",
        "inline_max_bytes": 4096
    }))
    .unwrap();
    assert_eq!(full.spill_uri.as_deref(), Some("shuvix://tool-result/s1/call.txt"));
    assert_eq!(full.inline_max_bytes, Some(4096));
}

// ===========================================================================
// EXD-MCP-03: Real loopback Streamable HTTP MCP mock server over SEP
// ===========================================================================

fn handle_mock_mcp_http_conn(mut stream: TcpStream, big_payload: Arc<String>) {
    let _ = stream.set_read_timeout(Some(std::time::Duration::from_secs(5)));
    let mut reader = BufReader::new(stream.try_clone().unwrap());

    loop {
        let mut request_line = String::new();
        match reader.read_line(&mut request_line) {
            Ok(0) | Err(_) => return,
            Ok(_) => {}
        }
        let mut content_length: usize = 0;
        loop {
            let mut header_line = String::new();
            match reader.read_line(&mut header_line) {
                Ok(0) | Err(_) => return,
                Ok(_) => {}
            }
            let trimmed = header_line.trim();
            if trimmed.is_empty() {
                break;
            }
            if let Some((k, v)) = trimmed.split_once(':') {
                if k.eq_ignore_ascii_case("content-length") {
                    content_length = v.trim().parse().unwrap_or(0);
                }
            }
        }

        let mut body = vec![0u8; content_length];
        if content_length > 0 && reader.read_exact(&mut body).is_err() {
            return;
        }

        if request_line.starts_with("DELETE ") || request_line.starts_with("GET ") {
            let resp = "HTTP/1.1 405 Method Not Allowed\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
            let _ = stream.write_all(resp.as_bytes());
            let _ = stream.flush();
            return;
        }

        let req: Value = match serde_json::from_slice(&body) {
            Ok(v) => v,
            Err(_) => return,
        };
        let method = req["method"].as_str().unwrap_or("");
        let id = req.get("id").cloned();

        // Notification (no id) -> 202 Accepted
        if id.is_none() || method == "notifications/initialized" {
            let resp = "HTTP/1.1 202 Accepted\r\nContent-Length: 0\r\n\r\n";
            if stream.write_all(resp.as_bytes()).is_err() {
                return;
            }
            let _ = stream.flush();
            continue;
        }

        let id_val = id.unwrap();
        let reply_json = match method {
            "initialize" => json!({
                "jsonrpc": "2.0",
                "id": id_val,
                "result": {
                    "protocolVersion": "2025-03-26",
                    "capabilities": { "tools": {} },
                    "serverInfo": { "name": "mock-http-mcp", "version": "1.0.0" }
                }
            }),
            "tools/call" => {
                let tool_name = req["params"]["name"].as_str().unwrap_or("");
                if tool_name == "big_output" {
                    json!({
                        "jsonrpc": "2.0",
                        "id": id_val,
                        "result": {
                            "content": [
                                { "type": "text", "text": big_payload.as_str() },
                                { "type": "image", "data": "iVBORw0=", "mimeType": "image/png" }
                            ],
                            "isError": false
                        }
                    })
                } else {
                    json!({
                        "jsonrpc": "2.0",
                        "id": id_val,
                        "result": {
                            "content": [
                                { "type": "text", "text": "small inline answer" }
                            ],
                            "isError": false
                        }
                    })
                }
            }
            _ => json!({
                "jsonrpc": "2.0",
                "id": id_val,
                "result": {}
            }),
        };

        let reply_bytes = serde_json::to_vec(&reply_json).unwrap();
        let header = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n",
            reply_bytes.len()
        );
        if stream.write_all(header.as_bytes()).is_err() || stream.write_all(&reply_bytes).is_err() {
            return;
        }
        let _ = stream.flush();
    }
}

#[test]
fn exd_mcp_03_end_to_end_http_mcp_spills_in_place_over_sep_and_readable_via_fs() {
    let big_payload = Arc::new(format!(
        "MCP-HEAD-MARKER\n{}MCP-TAIL-MARKER\n",
        "payload-line\n".repeat(400)
    ));
    let listener = TcpListener::bind("127.0.0.1:0").expect("bind loopback");
    let addr = listener.local_addr().unwrap();
    let stop = Arc::new(AtomicBool::new(false));
    let stop_srv = Arc::clone(&stop);
    let payload_srv = Arc::clone(&big_payload);

    let srv_thread = thread::spawn(move || {
        listener.set_nonblocking(true).unwrap();
        while !stop_srv.load(Ordering::Relaxed) {
            match listener.accept() {
                Ok((stream, _)) => {
                    stream.set_nonblocking(false).unwrap();
                    let p = Arc::clone(&payload_srv);
                    thread::spawn(move || handle_mock_mcp_http_conn(stream, p));
                }
                Err(ref e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                    thread::sleep(std::time::Duration::from_millis(10));
                }
                Err(_) => break,
            }
        }
    });

    let dir = TempDir::new("mcp03");
    let (mut sess, _) = ExecdSession::spawn(Some(dir.0.to_str().unwrap()));
    let server_spec = json!({
        "id": "mock-http-1",
        "name": "mock-http",
        "transport": "http",
        "url": format!("http://127.0.0.1:{}/mcp", addr.port())
    });

    // 1. Oversized call with spill_uri -> spills directly to SHUVIX_TOOL_RESULTS_DIR/sess-e2e/call-big.txt
    let spill_uri = "shuvix://tool-result/sess-e2e/call-big.txt";
    let (res_big, _) = sess.req_ok(
        "mcp.call_tool",
        json!({
            "server": server_spec,
            "tool_name": "big_output",
            "arguments": {},
            "spill_uri": spill_uri,
            "inline_max_bytes": 1024
        }),
        Vec::new(),
    );

    assert_eq!(res_big["is_error"], false);
    assert_eq!(res_big["spilled"], true);
    assert_eq!(res_big["total_bytes"], big_payload.len() as u64);
    assert_eq!(res_big["total_lines"], 402);
    assert!(res_big.get("disk_capped").is_none());

    let content = res_big["content"].as_array().unwrap();
    assert_eq!(content.len(), 2);
    assert_eq!(content[0]["type"], "text");
    assert_eq!(content[1]["type"], "image");
    let preview = content[0]["text"].as_str().unwrap();
    assert!(preview.contains("MCP-HEAD-MARKER"));
    assert!(preview.contains("MCP-TAIL-MARKER"));
    assert!(preview.contains("omitted"));

    // Verify exact file written on disk AND readable back via SEP fs.read_bytes using same spill_uri
    let disk_path = dir.0.join("sess-e2e").join("call-big.txt");
    assert_eq!(fs::read_to_string(&disk_path).unwrap(), *big_payload);

    let (read_meta, read_bytes) = sess.req_ok(
        "fs.read_bytes",
        json!({ "path": spill_uri, "offset": 0, "length": 65536 }),
        Vec::new(),
    );
    assert_eq!(read_meta["total_size"], big_payload.len() as u64);
    assert_eq!(String::from_utf8(read_bytes).unwrap(), *big_payload);

    // 2. Small call with spill_uri -> stays inline, no file created
    let small_uri = "shuvix://tool-result/sess-e2e/call-small.txt";
    let (res_small, _) = sess.req_ok(
        "mcp.call_tool",
        json!({
            "server": server_spec,
            "tool_name": "small_output",
            "arguments": {},
            "spill_uri": small_uri,
            "inline_max_bytes": 1024
        }),
        Vec::new(),
    );
    assert_eq!(res_small["is_error"], false);
    assert!(res_small.get("spilled").is_none());
    assert_eq!(res_small["content"][0]["text"], "small inline answer");
    assert!(!dir.0.join("sess-e2e").join("call-small.txt").exists());

    // Disconnect cleanly & shut down mock HTTP server
    let _ = sess.req_ok(
        "mcp.disconnect",
        json!({ "server_id": "mock-http-1" }),
        Vec::new(),
    );
    drop(sess);
    stop.store(true, Ordering::Relaxed);
    let _ = srv_thread.join();
}
