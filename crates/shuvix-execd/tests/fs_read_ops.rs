use encoding_rs::{GB18030, GBK, SHIFT_JIS};
use image::{ImageBuffer, ImageFormat, Rgb};
use serde_json::{json, Value};
use shuvix_execd::fs_ops::resolve_execd_path;
use shuvix_execd::protocol::{
    read_frame, write_frame, Frame, FrameKind, DEFAULT_MAX_FRAME_BYTES,
};
use shuvix_execd::read_ops::{
    handle_read_image, handle_read_text, ReadImageParams, ReadTextParams,
};
use std::fs::{self, File};
use std::io::Write;
use std::path::PathBuf;
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};

const EXECD_BIN: &str = env!("CARGO_BIN_EXE_shuvix-execd");
static COUNTER: AtomicU64 = AtomicU64::new(0);

struct TempDir(PathBuf);

impl TempDir {
    fn new(prefix: &str) -> Self {
        let seq = COUNTER.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "shuvix-execd-readops-{prefix}-{}-{seq}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).expect("create temp dir");
        Self(dir)
    }

    fn path(&self) -> &PathBuf {
        &self.0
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
    fn spawn(tool_results_dir_env: Option<&str>, max_frame_bytes: Option<usize>) -> (Self, Value) {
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
        let mut hello_params = json!({ "protocol_min": 1, "protocol_max": 1 });
        if let Some(mfb) = max_frame_bytes {
            hello_params["max_frame_bytes"] = json!(mfb);
        }
        let hello = sess.req_ok("sys.hello", hello_params, Vec::new());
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

    fn send_cancel(&mut self, stream_id: u32) {
        let frame = Frame::with_json(
            FrameKind::Cancel,
            stream_id,
            &json!({ "reason": "test cancel" }),
            Vec::new(),
        );
        write_frame(&mut self.stdin, &frame).expect("write cancel frame");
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

    fn req_err_code(&mut self, method: &str, params: Value, body: Vec<u8>) -> (String, String) {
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

fn read_text_simple(path: &std::path::Path) -> shuvix_execd::read_ops::ReadTextResult {
    let cancel = AtomicBool::new(false);
    handle_read_text(
        ReadTextParams {
            path: path.to_string_lossy().into_owned(),
            offset: None,
            limit: None,
            max_bytes: None,
            max_line_chars: None,
        },
        &cancel,
    )
    .expect("handle_read_text succeeded")
}

fn encode_utf16(text: &str, be: bool, with_bom: bool) -> Vec<u8> {
    let mut out = Vec::new();
    if with_bom {
        out.extend_from_slice(if be { &[0xfe, 0xff] } else { &[0xff, 0xfe] });
    }
    for u in text.encode_utf16() {
        out.extend_from_slice(&if be { u.to_be_bytes() } else { u.to_le_bytes() });
    }
    out
}

/// Build a PNG with a valid IHDR (so header dimension sniffing succeeds) and a corrupt IDAT
/// (so full pixel decoding via `image::load_from_memory` fails).
fn make_corrupt_idat_png(width: u32, height: u32, extra_garbage_bytes: usize) -> Vec<u8> {
    fn crc32(data: &[u8]) -> u32 {
        let mut crc: u32 = 0xffff_ffff;
        for &b in data {
            crc ^= b as u32;
            for _ in 0..8 {
                let mask = (crc & 1).wrapping_neg();
                crc = (crc >> 1) ^ (0xedb8_8320 & mask);
            }
        }
        !crc
    }

    fn push_chunk(out: &mut Vec<u8>, chunk_type: &[u8; 4], payload: &[u8]) {
        out.extend_from_slice(&(payload.len() as u32).to_be_bytes());
        let start = out.len();
        out.extend_from_slice(chunk_type);
        out.extend_from_slice(payload);
        let crc = crc32(&out[start..]);
        out.extend_from_slice(&crc.to_be_bytes());
    }

    let mut out = vec![0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a];
    let mut ihdr = Vec::with_capacity(13);
    ihdr.extend_from_slice(&width.to_be_bytes());
    ihdr.extend_from_slice(&height.to_be_bytes());
    ihdr.extend_from_slice(&[8, 2, 0, 0, 0]); // 8-bit RGB, deflate, standard filter, non-interlaced
    push_chunk(&mut out, b"IHDR", &ihdr);

    let mut idat = vec![0xde, 0xad, 0xbe, 0xef, 0x01, 0x02, 0x03, 0x04];
    if extra_garbage_bytes > 0 {
        idat.resize(idat.len() + extra_garbage_bytes, 0xa5);
    }
    push_chunk(&mut out, b"IDAT", &idat);
    push_chunk(&mut out, b"IEND", &[]);
    out
}

/// Deterministic pseudo-random high-entropy RGB image (hard to compress for JPEG).
fn make_noisy_image(width: u32, height: u32) -> ImageBuffer<Rgb<u8>, Vec<u8>> {
    let mut state: u64 = 0x1234_5678_9abc_def0;
    ImageBuffer::from_fn(width, height, |_, _| {
        state = state.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
        let r = ((state >> 16) & 0xff) as u8;
        state = state.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
        let g = ((state >> 16) & 0xff) as u8;
        state = state.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
        let b = ((state >> 16) & 0xff) as u8;
        Rgb([r, g, b])
    })
}

// ===========================================================================
// Text reading tests (RS-TXT-01 .. RS-TXT-16)
// ===========================================================================

#[test]
fn rs_txt_01_utf8_pagination_and_line_endings() {
    let dir = TempDir::new("txt01");
    let cancel = AtomicBool::new(false);

    // LF, CRLF, standalone CR, and no trailing newline
    let p_mixed = dir.path().join("endings.txt");
    fs::write(&p_mixed, "alpha\nbeta\r\ngamma\rdelta").unwrap();
    let res = read_text_simple(&p_mixed);
    assert_eq!(res.kind, "text");
    assert_eq!(res.encoding.as_deref(), Some("UTF-8"));
    assert_eq!(res.lines, vec!["alpha", "beta", "gamma", "delta"]);
    assert_eq!(res.total_lines, Some(4));
    assert!(!res.has_more_lines);
    assert!(!res.truncated_by_bytes);

    // Trailing newline does not produce an extra phantom empty line
    let p_trail = dir.path().join("trailing.txt");
    fs::write(&p_trail, "one\ntwo\r\nthree\n").unwrap();
    let res_trail = read_text_simple(&p_trail);
    assert_eq!(res_trail.lines, vec!["one", "two", "three"]);
    assert_eq!(res_trail.total_lines, Some(3));
    assert!(!res_trail.has_more_lines);

    // 1-based offset + limit pagination
    let page = handle_read_text(
        ReadTextParams {
            path: p_mixed.to_string_lossy().into_owned(),
            offset: Some(2),
            limit: Some(2),
            max_bytes: None,
            max_line_chars: None,
        },
        &cancel,
    )
    .unwrap();
    assert_eq!(page.offset, 2);
    assert_eq!(page.lines, vec!["beta", "gamma"]);
    assert_eq!(page.total_lines, Some(4));
    assert!(page.has_more_lines);
    assert!(!page.truncated_by_bytes);
}

#[test]
fn rs_txt_02_empty_file() {
    let dir = TempDir::new("txt02");
    let p = dir.path().join("empty.txt");
    fs::write(&p, b"").unwrap();
    let res = read_text_simple(&p);
    assert_eq!(res.kind, "text");
    assert_eq!(res.file_size, 0);
    assert!(res.lines.is_empty());
    assert_eq!(res.total_lines, Some(0));
    assert!(!res.has_more_lines);
    assert!(!res.truncated_by_bytes);
    assert_eq!(res.encoding.as_deref(), Some("UTF-8"));
    assert_eq!(res.header_note, None);
}

#[test]
fn rs_txt_03_utf8_bom_stripped_on_line1_preserved_later() {
    let dir = TempDir::new("txt03");
    let p = dir.path().join("bom.txt");
    let mut data = vec![0xef, 0xbb, 0xbf];
    data.extend_from_slice("first line\nsecond \u{feff} line\n\u{feff}third".as_bytes());
    fs::write(&p, &data).unwrap();

    let res = read_text_simple(&p);
    assert_eq!(res.kind, "text");
    assert_eq!(res.encoding.as_deref(), Some("UTF-8"));
    assert_eq!(res.header_note, None);
    assert_eq!(res.lines.len(), 3);
    assert_eq!(res.lines[0], "first line");
    assert_eq!(res.lines[1], "second \u{feff} line");
    assert_eq!(res.lines[2], "\u{feff}third");
}

#[test]
fn rs_txt_04_utf16_le_and_be_with_and_without_bom() {
    let dir = TempDir::new("txt04");
    let cancel = AtomicBool::new(false);
    let content = "Hello 世界 🚀\nLine 2 ASCII + 中文\nLine 3 🎉";

    for (name, be, with_bom, expected_enc) in [
        ("le_bom.txt", false, true, "UTF-16LE"),
        ("be_bom.txt", true, true, "UTF-16BE"),
        ("le_nobom.txt", false, false, "UTF-16LE"),
        ("be_nobom.txt", true, false, "UTF-16BE"),
    ] {
        let p = dir.path().join(name);
        fs::write(&p, encode_utf16(content, be, with_bom)).unwrap();

        let res = read_text_simple(&p);
        assert_eq!(res.kind, "text", "case {name}");
        assert_eq!(res.encoding.as_deref(), Some(expected_enc), "case {name}");
        assert!(
            res.header_note
                .as_deref()
                .is_some_and(|n| n.contains(expected_enc)),
            "case {name}: header_note={:?}",
            res.header_note
        );
        assert_eq!(res.escaped_control_chars, None, "case {name}");
        assert_eq!(
            res.lines,
            vec!["Hello 世界 🚀", "Line 2 ASCII + 中文", "Line 3 🎉"],
            "case {name}"
        );
        assert!(
            !res.lines.iter().any(|l| l.contains('\u{fffd}') || l.contains('\u{feff}')),
            "case {name}: no U+FFFD or BOM leak"
        );

        // Verify pagination on UTF-16
        let page = handle_read_text(
            ReadTextParams {
                path: p.to_string_lossy().into_owned(),
                offset: Some(2),
                limit: Some(1),
                max_bytes: None,
                max_line_chars: None,
            },
            &cancel,
        )
        .unwrap();
        assert_eq!(page.lines, vec!["Line 2 ASCII + 中文"], "case {name}");
        assert_eq!(page.total_lines, Some(3), "case {name}");
        assert!(page.has_more_lines, "case {name}");
    }
}

#[test]
fn rs_txt_05_utf16_no_bom_pure_cjk_fallback() {
    let dir = TempDir::new("txt05");
    // Pure CJK text with newlines (very low NUL ratio so NUL skew heuristic won't fire,
    // exercising fallback_utf16_plan).
    let content = "天地玄黄宇宙洪荒\n日月盈昃辰宿列张\n寒来暑往秋收冬藏\n闰余成岁律吕调阳";
    for (name, be, expected_enc) in [
        ("cjk_le.txt", false, "UTF-16LE"),
        ("cjk_be.txt", true, "UTF-16BE"),
    ] {
        let p = dir.path().join(name);
        fs::write(&p, encode_utf16(content, be, false)).unwrap();
        let res = read_text_simple(&p);
        assert_eq!(res.kind, "text", "case {name}");
        assert_eq!(res.encoding.as_deref(), Some(expected_enc), "case {name}");
        assert_eq!(
            res.lines,
            vec![
                "天地玄黄宇宙洪荒",
                "日月盈昃辰宿列张",
                "寒来暑往秋收冬藏",
                "闰余成岁律吕调阳"
            ],
            "case {name}"
        );
    }
}

#[test]
fn rs_txt_06_legacy_encodings_gb18030_gbk_shift_jis() {
    let dir = TempDir::new("txt06");

    // GB18030 including 4-byte supplementary ideograph 𠀋 (U+2000B)
    let gb18030_text = "你好世界这是简体中文编码测试\n四字节扩展汉字𠀋测试内容\n第三行依然包含大量中文字符以触发编码检测";
    let (gb18030_bytes, _, had_errors) = GB18030.encode(gb18030_text);
    assert!(!had_errors);
    let p_gb18030 = dir.path().join("gb18030.txt");
    fs::write(&p_gb18030, &*gb18030_bytes).unwrap();
    let res = read_text_simple(&p_gb18030);
    assert_eq!(res.kind, "text");
    let gb18030_enc = res.encoding.as_deref().unwrap_or("");
    assert!(
        gb18030_enc == "GB18030" || gb18030_enc == "GBK",
        "unexpected GB18030 encoding: {gb18030_enc}"
    );
    assert!(res
        .header_note
        .as_deref()
        .is_some_and(|n| n.contains(gb18030_enc)));
    assert_eq!(res.lines[0], "你好世界这是简体中文编码测试");
    assert_eq!(res.lines[1], "四字节扩展汉字𠀋测试内容");
    assert!(!res.lines.iter().any(|l| l.contains('\u{fffd}')));

    // GBK (standard 2-byte Chinese) — encoding_rs / chardetng maps GBK to GBK or GB18030 (superset)
    let gbk_text = "中文文本测试第一行\n中文文本测试第二行\n更多中文内容确保识别稳定";
    let (gbk_bytes, _, had_errors) = GBK.encode(gbk_text);
    assert!(!had_errors);
    let p_gbk = dir.path().join("gbk.txt");
    fs::write(&p_gbk, &*gbk_bytes).unwrap();
    let res_gbk = read_text_simple(&p_gbk);
    assert_eq!(res_gbk.kind, "text");
    let gbk_enc = res_gbk.encoding.as_deref().unwrap_or("");
    assert!(
        gbk_enc == "GBK" || gbk_enc == "GB18030",
        "unexpected GBK encoding: {gbk_enc}"
    );
    assert!(res_gbk
        .header_note
        .as_deref()
        .is_some_and(|n| n.contains(gbk_enc)));
    assert_eq!(res_gbk.lines[0], "中文文本测试第一行");
    assert_eq!(res_gbk.lines[1], "中文文本测试第二行");
    assert!(!res_gbk.lines.iter().any(|l| l.contains('\u{fffd}')));

    // Shift_JIS (Japanese text)
    let sjis_text = "日本語のテスト文字列です\nシフトジスで正しく復号されること\n漢字とひらがなとカタカナ";
    let (sjis_bytes, _, had_errors) = SHIFT_JIS.encode(sjis_text);
    assert!(!had_errors);
    let p_sjis = dir.path().join("shift_jis.txt");
    fs::write(&p_sjis, &*sjis_bytes).unwrap();
    let res_sjis = read_text_simple(&p_sjis);
    assert_eq!(res_sjis.kind, "text");
    assert_eq!(res_sjis.encoding.as_deref(), Some("Shift_JIS"));
    assert!(res_sjis
        .header_note
        .as_deref()
        .is_some_and(|n| n.contains("Shift_JIS")));
    assert_eq!(res_sjis.lines[0], "日本語のテスト文字列です");
    assert_eq!(res_sjis.lines[1], "シフトジスで正しく復号されること");
    assert!(!res_sjis.lines.iter().any(|l| l.contains('\u{fffd}')));
}

#[test]
fn rs_txt_07_multibyte_straddling_64k_sample_boundary() {
    let dir = TempDir::new("txt07");
    let cancel = AtomicBool::new(false);

    // UTF-8: 4-byte emoji 🚀 starting at byte 65535 (1 byte inside 64 KiB sample, 3 bytes after)
    let mut utf8_data = vec![b'a'; 65534];
    utf8_data.push(b'\n'); // index 65534
    utf8_data.extend_from_slice("🚀boundary-ok\n".as_bytes()); // starts at 65535
    let p_utf8 = dir.path().join("utf8_64k.txt");
    fs::write(&p_utf8, &utf8_data).unwrap();

    let res_utf8 = handle_read_text(
        ReadTextParams {
            path: p_utf8.to_string_lossy().into_owned(),
            offset: Some(2),
            limit: Some(1),
            max_bytes: None,
            max_line_chars: None,
        },
        &cancel,
    )
    .unwrap();
    assert_eq!(res_utf8.kind, "text");
    assert_eq!(res_utf8.encoding.as_deref(), Some("UTF-8"));
    assert_eq!(res_utf8.header_note, None);
    assert_eq!(res_utf8.lines, vec!["🚀boundary-ok"]);

    // UTF-16LE (no BOM): surrogate pair 🚀 (2 code units = 4 bytes) split at 65536 boundary
    // 32766 ASCII chars (65532 bytes) + '\n' (2 bytes -> 65534) + high surrogate (2 bytes -> 65536) + low surrogate (2 bytes)
    let mut u16_text = "a".repeat(32766);
    u16_text.push('\n');
    u16_text.push_str("🚀utf16-ok\n");
    let p_u16 = dir.path().join("utf16_64k.txt");
    fs::write(&p_u16, encode_utf16(&u16_text, false, false)).unwrap();

    let res_u16 = handle_read_text(
        ReadTextParams {
            path: p_u16.to_string_lossy().into_owned(),
            offset: Some(2),
            limit: Some(1),
            max_bytes: None,
            max_line_chars: None,
        },
        &cancel,
    )
    .unwrap();
    assert_eq!(res_u16.kind, "text");
    assert_eq!(res_u16.encoding.as_deref(), Some("UTF-16LE"));
    assert_eq!(res_u16.lines, vec!["🚀utf16-ok"]);
}

#[test]
fn rs_txt_08_mixed_utf8_invalid_bytes_threshold() {
    let dir = TempDir::new("txt08");

    // <= 2% invalid UTF-8 bytes -> allowed as mixed UTF-8 with U+FFFD replacement
    let mut mild = b"clean ascii text line with plenty of valid characters ".repeat(4);
    mild.push(0xff); // 1 invalid byte out of ~217 bytes (~0.46% <= 2%)
    mild.extend_from_slice(b" tail\n");
    let p_mild = dir.path().join("mild_mixed.txt");
    fs::write(&p_mild, &mild).unwrap();
    let res_mild = read_text_simple(&p_mild);
    assert_eq!(res_mild.kind, "text");
    assert_eq!(res_mild.encoding.as_deref(), Some("UTF-8"));
    let note = res_mild.header_note.as_deref().unwrap_or("");
    assert!(note.contains("mixed text"), "note={note}");
    assert!(
        note.contains("invalid sequences replaced with U+FFFD"),
        "note={note}"
    );
    assert!(res_mild.lines[0].contains('\u{fffd}'));

    // > 2% invalid UTF-8 bytes mixed with high raw C1 bytes -> rejected as binary
    let mut bad = Vec::new();
    for i in 0..400 {
        if i % 5 == 0 {
            bad.push(0x80 + (i % 32) as u8); // 20% raw 0x80..0x9F + invalid UTF-8
        } else {
            bad.push(b'a');
        }
    }
    let p_bad = dir.path().join("too_many_invalid.bin");
    fs::write(&p_bad, &bad).unwrap();
    let res_bad = read_text_simple(&p_bad);
    assert_eq!(res_bad.kind, "binary");
}

#[test]
fn rs_txt_09_control_character_escaping_and_post_64k_controls() {
    let dir = TempDir::new("txt09");
    let cancel = AtomicBool::new(false);

    // Allowed controls (\t, \r, \n, \x1b) must NOT be escaped or set escaped_control_chars
    let p_ansi = dir.path().join("ansi.txt");
    fs::write(&p_ansi, "col1\tcol2\n\x1b[31mred\x1b[0m\r\nplain").unwrap();
    let res_ansi = read_text_simple(&p_ansi);
    assert_eq!(res_ansi.kind, "text");
    assert_eq!(res_ansi.escaped_control_chars, None);
    assert_eq!(res_ansi.header_note, None);
    assert_eq!(res_ansi.lines[0], "col1\tcol2");
    assert_eq!(res_ansi.lines[1], "\x1b[31mred\x1b[0m");

    // Disallowed C0/C1 controls (<= 5% ratio) are escaped
    let mut ctrl = b"padding text to keep disallowed control ratio well under five percent ".repeat(4);
    ctrl.extend_from_slice(b"\nA\x00B\x01C\x07D\x7fE");
    ctrl.extend_from_slice("\u{0085}F\n".as_bytes());
    let p_ctrl = dir.path().join("controls.txt");
    fs::write(&p_ctrl, &ctrl).unwrap();
    let res_ctrl = read_text_simple(&p_ctrl);
    assert_eq!(res_ctrl.kind, "text");
    assert_eq!(res_ctrl.escaped_control_chars, Some(true));
    assert!(res_ctrl
        .header_note
        .as_deref()
        .is_some_and(|n| n.contains("control characters escaped")));
    assert_eq!(res_ctrl.lines[1], r"A\0B\x01C\x07D\x7fE\x85F");

    // Defect #5 regression: clean first 64 KiB, sparse disallowed control chars AFTER 64 KiB
    let mut late = String::new();
    for i in 0..1100 {
        // ~70 bytes/line -> ~77 KiB > 64 KiB
        late.push_str(&format!(
            "line-{i:04}-clean-ascii-content-padding-0123456789-abcdefghij\n"
        ));
    }
    late.push_str("after64k-\x00-bell-\x07-del-\x7f\n");
    let p_late = dir.path().join("late_controls.txt");
    fs::write(&p_late, late.as_bytes()).unwrap();
    let res_late = handle_read_text(
        ReadTextParams {
            path: p_late.to_string_lossy().into_owned(),
            offset: Some(1101),
            limit: Some(5),
            max_bytes: None,
            max_line_chars: None,
        },
        &cancel,
    )
    .unwrap();
    assert_eq!(res_late.kind, "text");
    assert_eq!(res_late.lines, vec![r"after64k-\0-bell-\x07-del-\x7f"]);
    assert_eq!(res_late.escaped_control_chars, Some(true));
    assert!(res_late
        .header_note
        .as_deref()
        .is_some_and(|n| n.contains("control characters escaped")));
}

#[test]
fn rs_txt_10_binary_rejection_including_high_byte_random_binary() {
    let dir = TempDir::new("txt10");

    // 1. All zeros
    let p_zero = dir.path().join("zeros.bin");
    fs::write(&p_zero, vec![0u8; 512]).unwrap();
    let r_zero = read_text_simple(&p_zero);
    assert_eq!(r_zero.kind, "binary");
    assert!(r_zero.lines.is_empty());
    assert_eq!(r_zero.encoding, None);
    assert_eq!(r_zero.total_lines, None);
    assert_eq!(r_zero.file_size, 512);

    // 2. High-density NUL
    let mut nul_heavy = b"ELFheader".to_vec();
    nul_heavy.extend_from_slice(&[0u8; 64]);
    let p_nul = dir.path().join("nul_heavy.bin");
    fs::write(&p_nul, &nul_heavy).unwrap();
    let r_nul = read_text_simple(&p_nul);
    assert_eq!(r_nul.kind, "binary");
    assert_eq!(r_nul.file_size, nul_heavy.len() as u64);

    // 3. Control chars > 5% (6% \x01)
    let mut ctrl_heavy = vec![b'x'; 940];
    ctrl_heavy.extend_from_slice(&[0x01; 60]); // 6%
    let p_ctrl = dir.path().join("ctrl6pct.bin");
    fs::write(&p_ctrl, &ctrl_heavy).unwrap();
    let r_ctrl = read_text_simple(&p_ctrl);
    assert_eq!(r_ctrl.kind, "binary");
    assert_eq!(r_ctrl.file_size, 1000);

    // 4. Defect #1 regression: high-byte random binary (control chars <= 5%, but lots of 0x80..=0x9F / high bytes)
    let mut high_bin = Vec::with_capacity(4096);
    let mut state: u64 = 0xdead_beef_cafe_babe;
    for _ in 0..4096 {
        state = state
            .wrapping_mul(6364136223846793005)
            .wrapping_add(1442695040888963407);
        // Generate bytes strictly in 0x20..=0x7E and 0x80..=0xFF so C0 control ratio is 0%,
        // while 0x80..=0x9F and random high bytes dominate (simulating compressed/encrypted payload).
        let raw = ((state >> 24) & 0xff) as u8;
        let b = if raw < 0x20 || raw == 0x7f {
            0x80 + (raw & 0x1f)
        } else {
            raw
        };
        high_bin.push(b);
    }
    let p_high = dir.path().join("random_high_bytes.bin");
    fs::write(&p_high, &high_bin).unwrap();
    let r_high = read_text_simple(&p_high);
    assert_eq!(r_high.kind, "binary");
    assert!(r_high.lines.is_empty());
    assert_eq!(r_high.encoding, None);
    assert_eq!(r_high.total_lines, None);
    assert_eq!(r_high.file_size, 4096);
}

#[test]
fn rs_txt_11_single_line_truncation_utf16_code_units() {
    let dir = TempDir::new("txt11");
    let cancel = AtomicBool::new(false);

    // 1. Long ASCII
    let p_ascii = dir.path().join("long_ascii.txt");
    fs::write(&p_ascii, "a".repeat(2500)).unwrap();
    let r_ascii = read_text_simple(&p_ascii);
    assert!(r_ascii.lines[0].ends_with("... (line truncated to 2000 chars)"));
    assert!(r_ascii.lines[0].starts_with(&"a".repeat(2000)));

    // 2. Long CJK (2100 Han characters, each 1 UTF-16 code unit, 3 UTF-8 bytes)
    let p_cjk = dir.path().join("long_cjk.txt");
    fs::write(&p_cjk, "汉".repeat(2100)).unwrap();
    let r_cjk = read_text_simple(&p_cjk);
    assert_eq!(
        r_cjk.lines[0],
        format!("{}... (line truncated to 2000 chars)", "汉".repeat(2000))
    );

    // 3. Surrogate pair emoji boundary: 🚀 is 2 UTF-16 code units; with max_line_chars=5,
    // "abc🚀z" -> "abc" (3 units) + "🚀" (2 units = 5) fits, "z" triggers truncation;
    // with max_line_chars=4, "abc" (3 units) + "🚀" (would be 5 > 4) cuts cleanly before 🚀.
    let p_emoji = dir.path().join("emoji.txt");
    fs::write(&p_emoji, "abc🚀z").unwrap();
    let r_fit = handle_read_text(
        ReadTextParams {
            path: p_emoji.to_string_lossy().into_owned(),
            offset: None,
            limit: None,
            max_bytes: None,
            max_line_chars: Some(5),
        },
        &cancel,
    )
    .unwrap();
    assert_eq!(r_fit.lines[0], "abc🚀... (line truncated to 5 chars)");

    let r_cut = handle_read_text(
        ReadTextParams {
            path: p_emoji.to_string_lossy().into_owned(),
            offset: None,
            limit: None,
            max_bytes: None,
            max_line_chars: Some(4),
        },
        &cancel,
    )
    .unwrap();
    assert_eq!(r_cut.lines[0], "abc... (line truncated to 4 chars)");

    // 4. max_line_chars = 0 disables truncation
    let r_unlim = handle_read_text(
        ReadTextParams {
            path: p_ascii.to_string_lossy().into_owned(),
            offset: None,
            limit: None,
            max_bytes: None,
            max_line_chars: Some(0),
        },
        &cancel,
    )
    .unwrap();
    assert_eq!(r_unlim.lines[0].len(), 2500);
}

#[test]
fn rs_txt_12_max_bytes_cap_resume_and_tiny_bounds() {
    let dir = TempDir::new("txt12");
    let cancel = AtomicBool::new(false);

    let mut content = String::new();
    for i in 1..=30 {
        content.push_str(&format!("line-{i:02}-payload-0123456789abcdef\n"));
    }
    let p = dir.path().join("capped.txt");
    fs::write(&p, &content).unwrap();

    // First window capped at 200 bytes
    let page1 = handle_read_text(
        ReadTextParams {
            path: p.to_string_lossy().into_owned(),
            offset: Some(1),
            limit: Some(100),
            max_bytes: Some(200),
            max_line_chars: None,
        },
        &cancel,
    )
    .unwrap();
    assert!(page1.truncated_by_bytes);
    assert!(page1.has_more_lines);
    // Defect #4 regression: total_lines must be None when truncated early by max_bytes
    assert_eq!(page1.total_lines, None);
    let joined_bytes = page1.lines.join("\n").len();
    assert!(joined_bytes <= 200, "joined_bytes={joined_bytes}");
    assert!(!page1.lines.is_empty());

    // Seamless resume using offset = offset + lines.len()
    let next_offset = page1.offset + page1.lines.len();
    let page2 = handle_read_text(
        ReadTextParams {
            path: p.to_string_lossy().into_owned(),
            offset: Some(next_offset),
            limit: Some(100),
            max_bytes: Some(200),
            max_line_chars: None,
        },
        &cancel,
    )
    .unwrap();
    assert_eq!(page2.offset, next_offset);
    assert_eq!(
        page2.lines[0],
        format!("line-{next_offset:02}-payload-0123456789abcdef")
    );

    // Defect #6 regression: limit=0 & max_bytes=0 clamped to >= 1, and tiny max_bytes on
    // multi-byte UTF-8 still truncates on valid UTF-8 boundary and makes forward progress.
    let p_utf8 = dir.path().join("utf8_tiny.txt");
    fs::write(&p_utf8, "你好世界\n第二行\n").unwrap();
    let tiny = handle_read_text(
        ReadTextParams {
            path: p_utf8.to_string_lossy().into_owned(),
            offset: Some(1),
            limit: Some(0),
            max_bytes: Some(5), // "你" is 3 bytes, "你好" is 6 bytes -> must clip cleanly to "你"
            max_line_chars: None,
        },
        &cancel,
    )
    .unwrap();
    assert_eq!(tiny.lines, vec!["你"]);
    assert!(tiny.truncated_by_bytes);
    assert!(tiny.has_more_lines);
}

#[test]
fn rs_txt_13_large_file_8mib_trailing_scan_cap() {
    let dir = TempDir::new("txt13");
    let cancel = AtomicBool::new(false);

    // ~9.5 MiB file (> 8 MiB scan cap)
    let p_huge = dir.path().join("huge.log");
    {
        let mut f = File::create(&p_huge).unwrap();
        let line = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcde\n"; // 64 bytes
        let chunk = line.repeat(1024); // 64 KiB
        for _ in 0..152 {
            // 152 * 64 KiB = 9.5 MiB
            f.write_all(chunk.as_bytes()).unwrap();
        }
    }
    let res_huge = handle_read_text(
        ReadTextParams {
            path: p_huge.to_string_lossy().into_owned(),
            offset: Some(1),
            limit: Some(5),
            max_bytes: None,
            max_line_chars: None,
        },
        &cancel,
    )
    .unwrap();
    assert_eq!(res_huge.kind, "text");
    assert_eq!(res_huge.lines.len(), 5);
    assert!(res_huge.has_more_lines);
    assert_eq!(res_huge.total_lines, None);

    // Control: ~2 MiB file (<= 8 MiB scan cap) returns exact total_lines
    let p_med = dir.path().join("medium.log");
    let expected_lines = 32 * 1024usize; // 32768 lines * 64 bytes = 2 MiB
    {
        let mut f = File::create(&p_med).unwrap();
        let line = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcde\n";
        let chunk = line.repeat(1024);
        for _ in 0..32 {
            f.write_all(chunk.as_bytes()).unwrap();
        }
    }
    let res_med = handle_read_text(
        ReadTextParams {
            path: p_med.to_string_lossy().into_owned(),
            offset: Some(1),
            limit: Some(5),
            max_bytes: None,
            max_line_chars: None,
        },
        &cancel,
    )
    .unwrap();
    assert_eq!(res_med.lines.len(), 5);
    assert!(res_med.has_more_lines);
    assert_eq!(res_med.total_lines, Some(expected_lines));
}

#[test]
fn rs_txt_14_offset_boundaries() {
    let dir = TempDir::new("txt14");
    let cancel = AtomicBool::new(false);
    let p = dir.path().join("three.txt");
    fs::write(&p, "one\ntwo\nthree\n").unwrap();

    // offset = 0 treated as 1
    let r0 = handle_read_text(
        ReadTextParams {
            path: p.to_string_lossy().into_owned(),
            offset: Some(0),
            limit: Some(2),
            max_bytes: None,
            max_line_chars: None,
        },
        &cancel,
    )
    .unwrap();
    assert_eq!(r0.offset, 1);
    assert_eq!(r0.lines, vec!["one", "two"]);
    assert!(r0.has_more_lines);

    // offset > total_lines -> empty lines, has_more_lines=false
    let r_past = handle_read_text(
        ReadTextParams {
            path: p.to_string_lossy().into_owned(),
            offset: Some(100),
            limit: Some(10),
            max_bytes: None,
            max_line_chars: None,
        },
        &cancel,
    )
    .unwrap();
    assert_eq!(r_past.offset, 100);
    assert!(r_past.lines.is_empty());
    assert!(!r_past.has_more_lines);
    assert_eq!(r_past.total_lines, Some(3));
}

#[test]
fn rs_txt_15_tool_result_uri_and_traversal_rejection() {
    let tr_root = TempDir::new("txt15-tr");
    let sid_dir = tr_root.path().join("sess-abc");
    fs::create_dir_all(&sid_dir).unwrap();
    fs::write(sid_dir.join("out.txt"), "r1\nr2\nr3\nr4\n").unwrap();

    // Via spawned execd with SHUVIX_TOOL_RESULTS_DIR isolated to temp dir
    let (mut sess, _) = ExecdSession::spawn(Some(tr_root.path().to_str().unwrap()), None);
    let (res, _) = sess.req_ok(
        "fs.read_text",
        json!({
            "path": "shuvix://tool-result/sess-abc/out.txt",
            "offset": 2,
            "limit": 2
        }),
        Vec::new(),
    );
    assert_eq!(res["kind"], "text");
    assert_eq!(res["lines"], json!(["r2", "r3"]));
    assert_eq!(res["total_lines"], 4);
    assert_eq!(res["has_more_lines"], true);

    // Reject path traversal & unsupported schemes with EINVAL
    for bad_uri in [
        "shuvix://tool-result/../secret.txt",
        "shuvix://tool-result/sess-abc/..%2fsecret.txt",
        "shuvix://tool-result/sess-abc/%2e%2e/secret.txt",
        "shuvix://tool-result/sess-abc\\out.txt",
        "shuvix://tool-result/sess-abc/sub/out.txt",
        "shuvix://tool-result/sess-abc/out.txt?raw=1",
        "shuvix://tool-result/sess-abc/out.txt#frag",
        "shuvix://file/abc",
        "shuvix://knowledge/default/index.md",
    ] {
        let err = resolve_execd_path(bad_uri).expect_err(&format!("must reject {bad_uri}"));
        assert_eq!(err.code, "EINVAL", "uri={bad_uri}, err={err:?}");

        let (code, _) = sess.req_err_code("fs.read_text", json!({ "path": bad_uri }), Vec::new());
        assert_eq!(code, "EINVAL", "sep uri={bad_uri}");
    }
}

#[test]
fn rs_txt_16_errors_and_cooperative_cancellation() {
    let dir = TempDir::new("txt16");
    let cancel = AtomicBool::new(false);

    // Directory -> EISDIR
    let err_dir = handle_read_text(
        ReadTextParams {
            path: dir.path().to_string_lossy().into_owned(),
            offset: None,
            limit: None,
            max_bytes: None,
            max_line_chars: None,
        },
        &cancel,
    )
    .unwrap_err();
    assert_eq!(err_dir.code, "EISDIR");

    // Nonexistent -> ENOENT
    let err_missing = handle_read_text(
        ReadTextParams {
            path: dir.path().join("missing.txt").to_string_lossy().into_owned(),
            offset: None,
            limit: None,
            max_bytes: None,
            max_line_chars: None,
        },
        &cancel,
    )
    .unwrap_err();
    assert_eq!(err_missing.code, "ENOENT");

    // Pre-set cancel=true on handle_read_text -> CANCELLED
    let p_file = dir.path().join("sample.txt");
    fs::write(&p_file, "hello\nworld\n").unwrap();
    let cancelled = AtomicBool::new(true);
    let err_cancel = handle_read_text(
        ReadTextParams {
            path: p_file.to_string_lossy().into_owned(),
            offset: None,
            limit: None,
            max_bytes: None,
            max_line_chars: None,
        },
        &cancelled,
    )
    .unwrap_err();
    assert_eq!(err_cancel.code, "CANCELLED");

    // Pre-set cancel=true on handle_read_image -> CANCELLED (Defect #3 fix)
    let p_img = dir.path().join("small.png");
    let img: ImageBuffer<Rgb<u8>, Vec<u8>> = ImageBuffer::from_pixel(32, 32, Rgb([1, 2, 3]));
    img.save(&p_img).unwrap();
    let err_img_cancel = handle_read_image(
        ReadImageParams {
            path: p_img.to_string_lossy().into_owned(),
            max_width: None,
            max_bytes: None,
            min_token_saving_ratio: None,
            max_edge: None,
            preserve_png: None,
            max_original_bytes: None,
        },
        DEFAULT_MAX_FRAME_BYTES,
        &cancelled,
    )
    .unwrap_err();
    assert_eq!(err_img_cancel.code, "CANCELLED");

    // In-flight SEP Cancel frame on large file streaming read_text
    let p_big = dir.path().join("big_cancel.txt");
    {
        let mut f = File::create(&p_big).unwrap();
        let block = "x".repeat(64 * 1024 - 1) + "\n";
        for _ in 0..400 {
            // 25 MiB
            f.write_all(block.as_bytes()).unwrap();
        }
    }
    let (mut sess, _) = ExecdSession::spawn(None, None);
    let req_id = sess.send_req(
        "fs.read_text",
        json!({
            "path": p_big.to_string_lossy(),
            "offset": 100_000,
            "limit": 10
        }),
        Vec::new(),
    );
    sess.send_cancel(req_id);
    let resp = loop {
        let f = sess.read_next_frame();
        if f.stream_id == req_id {
            break f;
        }
    };
    // Because scheduling may finish fast on NVMe, accept either CANCELLED or ResOk,
    // and ensure subsequent request on the same connection works cleanly.
    if resp.kind == FrameKind::ResErr {
        let meta: Value = serde_json::from_slice(&resp.meta).unwrap();
        assert_eq!(meta["error"]["code"], "CANCELLED");
    } else {
        assert_eq!(resp.kind, FrameKind::ResOk);
    }
    let (stat_res, _) = sess.req_ok("fs.stat", json!({ "path": p_file.to_string_lossy() }), Vec::new());
    assert_eq!(stat_res["exists"], true);
}

// ===========================================================================
// Image reading tests (RS-IMG-01 .. RS-IMG-08)
// ===========================================================================

#[test]
fn rs_img_01_five_formats_small_passthrough() {
    let dir = TempDir::new("img01");
    let cancel = AtomicBool::new(false);
    let img: ImageBuffer<Rgb<u8>, Vec<u8>> = ImageBuffer::from_pixel(120, 80, Rgb([20, 140, 220]));

    let cases = [
        ("s.png", ImageFormat::Png, "image/png", "PNG"),
        ("s.jpg", ImageFormat::Jpeg, "image/jpeg", "JPEG"),
        ("s.gif", ImageFormat::Gif, "image/gif", "GIF"),
        ("s.webp", ImageFormat::WebP, "image/webp", "WEBP"),
        ("s.bmp", ImageFormat::Bmp, "image/bmp", "BMP"),
    ];

    for (filename, fmt, expected_mime, expected_fmt) in cases {
        let p = dir.path().join(filename);
        img.save_with_format(&p, fmt).expect("save image");
        let original = fs::read(&p).unwrap();

        let (meta, bytes) = handle_read_image(
            ReadImageParams {
                path: p.to_string_lossy().into_owned(),
                max_width: None,
                max_bytes: None,
                min_token_saving_ratio: None,
            max_edge: None,
            preserve_png: None,
            max_original_bytes: None,
            },
            DEFAULT_MAX_FRAME_BYTES,
            &cancel,
        )
        .unwrap();

        assert_eq!(meta.mime_type, expected_mime, "case {filename}");
        assert_eq!(meta.format, expected_fmt, "case {filename}");
        assert_eq!(meta.width, Some(120), "case {filename}");
        assert_eq!(meta.height, Some(80), "case {filename}");
        assert_eq!(meta.original_width, Some(120), "case {filename}");
        assert_eq!(meta.original_height, Some(80), "case {filename}");
        assert!(!meta.resized, "case {filename}");
        assert!(!meta.reencoded, "case {filename}");
        assert!(!meta.full_page_capped, "case {filename}");
        assert_eq!(meta.decode_fallback, None, "case {filename}");
        assert_eq!(bytes, original, "case {filename}: exact passthrough bytes");
    }
}

#[test]
fn rs_img_02_wide_image_downscales_and_reencodes_to_jpeg() {
    let dir = TempDir::new("img02");
    let cancel = AtomicBool::new(false);
    let p = dir.path().join("wide.png");
    let img: ImageBuffer<Rgb<u8>, Vec<u8>> = ImageBuffer::from_pixel(1440, 900, Rgb([60, 120, 180]));
    img.save(&p).unwrap();

    let (meta, bytes) = handle_read_image(
        ReadImageParams {
            path: p.to_string_lossy().into_owned(),
            max_width: None,
            max_bytes: None,
            min_token_saving_ratio: None,
            max_edge: None,
            preserve_png: None,
            max_original_bytes: None,
        },
        DEFAULT_MAX_FRAME_BYTES,
        &cancel,
    )
    .unwrap();

    assert_eq!(meta.mime_type, "image/jpeg");
    assert_eq!(meta.format, "JPEG");
    assert!(meta.resized);
    assert!(meta.reencoded);
    assert!(!meta.full_page_capped);
    assert_eq!(meta.original_width, Some(1440));
    assert_eq!(meta.original_height, Some(900));
    assert_eq!(meta.width, Some(1024));
    assert_eq!(meta.height, Some(640));
    assert_eq!(meta.bytes, bytes.len());
    assert!(bytes.len() <= 1024 * 1024);

    let decoded = image::load_from_memory(&bytes).expect("returned JPEG decodable");
    assert_eq!(decoded.width(), 1024);
    assert_eq!(decoded.height(), 640);
}

#[test]
fn rs_img_03_tall_full_page_screenshot_passthrough_with_cap_flag() {
    let dir = TempDir::new("img03");
    let cancel = AtomicBool::new(false);
    let p = dir.path().join("fullpage.png");
    // 2428x3484 solid PNG is tiny in bytes (<< 1MB) and provider 1568px/1.15MP cap already
    // constrains tokens so shrinking to 1024 saves < 15% tokens -> passthrough + full_page_capped.
    let img: ImageBuffer<Rgb<u8>, Vec<u8>> = ImageBuffer::from_pixel(2428, 3484, Rgb([240, 240, 240]));
    img.save(&p).unwrap();
    let original = fs::read(&p).unwrap();
    assert!(original.len() <= 1024 * 1024);

    let (meta, bytes) = handle_read_image(
        ReadImageParams {
            path: p.to_string_lossy().into_owned(),
            max_width: None,
            max_bytes: None,
            min_token_saving_ratio: None,
            max_edge: None,
            preserve_png: None,
            max_original_bytes: None,
        },
        DEFAULT_MAX_FRAME_BYTES,
        &cancel,
    )
    .unwrap();

    assert!(!meta.resized);
    assert!(!meta.reencoded);
    assert!(meta.full_page_capped);
    assert_eq!(meta.width, Some(2428));
    assert_eq!(meta.height, Some(3484));
    assert_eq!(bytes, original);
}

#[test]
fn rs_img_04_heavy_image_quality_ladder_and_extra_downscale() {
    let dir = TempDir::new("img04");
    let cancel = AtomicBool::new(false);

    // 800x600 uncompressed BMP = ~1.44 MB (> 1 MB default, width <= 1024)
    let p_bmp = dir.path().join("noisy.bmp");
    let noisy = make_noisy_image(800, 600);
    noisy.save_with_format(&p_bmp, ImageFormat::Bmp).unwrap();
    let raw_size = fs::metadata(&p_bmp).unwrap().len();
    assert!(raw_size > 1024 * 1024);

    // Case A: default 1 MB cap -> JPEG quality step fits without changing resolution
    let (meta_q, bytes_q) = handle_read_image(
        ReadImageParams {
            path: p_bmp.to_string_lossy().into_owned(),
            max_width: None,
            max_bytes: None,
            min_token_saving_ratio: None,
            max_edge: None,
            preserve_png: None,
            max_original_bytes: None,
        },
        DEFAULT_MAX_FRAME_BYTES,
        &cancel,
    )
    .unwrap();
    assert_eq!(meta_q.mime_type, "image/jpeg");
    assert!(meta_q.reencoded);
    assert!(!meta_q.resized);
    assert_eq!(meta_q.width, Some(800));
    assert_eq!(meta_q.height, Some(600));
    assert!(bytes_q.len() <= 1024 * 1024);

    // Case B: tighter max_bytes so quality 85..55 at 800x600 cannot fit -> triggers 0.75 or 0.5 downscale
    // Measure minimum JPEG size at 800x600 quality 55, then pick a budget below it but above 0.5x q55.
    let mut q55_full = Vec::new();
    image::codecs::jpeg::JpegEncoder::new_with_quality(&mut q55_full, 55)
        .encode(noisy.as_raw(), 800, 600, image::ColorType::Rgb8.into())
        .unwrap();
    let tight_budget = (q55_full.len() * 7) / 10; // ~70% of 800x600 q55 -> forces downscale (0.75 or 0.5)

    let (meta_ds, bytes_ds) = handle_read_image(
        ReadImageParams {
            path: p_bmp.to_string_lossy().into_owned(),
            max_width: None,
            max_bytes: Some(tight_budget),
            min_token_saving_ratio: None,
            max_edge: None,
            preserve_png: None,
            max_original_bytes: None,
        },
        DEFAULT_MAX_FRAME_BYTES,
        &cancel,
    )
    .unwrap();
    assert!(meta_ds.reencoded);
    assert!(meta_ds.resized);
    assert!(
        meta_ds.width == Some(600) || meta_ds.width == Some(400),
        "expected downscale to 600 or 400, got {:?}",
        meta_ds.width
    );
    assert!(bytes_ds.len() <= tight_budget);
}

#[test]
fn rs_img_05_impossible_max_bytes_returns_efbig() {
    let dir = TempDir::new("img05");
    let cancel = AtomicBool::new(false);
    let p = dir.path().join("impossible.png");
    let img = make_noisy_image(400, 300);
    img.save(&p).unwrap();

    let err = handle_read_image(
        ReadImageParams {
            path: p.to_string_lossy().into_owned(),
            max_width: None,
            max_bytes: Some(50),
            min_token_saving_ratio: None,
            max_edge: None,
            preserve_png: None,
            max_original_bytes: None,
        },
        DEFAULT_MAX_FRAME_BYTES,
        &cancel,
    )
    .unwrap_err();
    assert_eq!(err.code, "EFBIG");
    assert!(
        err.message.contains("too large to compress"),
        "unexpected msg: {}",
        err.message
    );
}

#[test]
fn rs_img_06_corrupt_idat_fallback_and_oversize_eio() {
    let dir = TempDir::new("img06");
    let cancel = AtomicBool::new(false);

    // (a) Valid 1440x900 PNG IHDR + corrupt IDAT, size <= max_bytes -> decode_fallback passthrough
    let small_corrupt = make_corrupt_idat_png(1440, 900, 0);
    let p_small = dir.path().join("corrupt_small.png");
    fs::write(&p_small, &small_corrupt).unwrap();
    let (meta_fb, bytes_fb) = handle_read_image(
        ReadImageParams {
            path: p_small.to_string_lossy().into_owned(),
            max_width: None,
            max_bytes: None,
            min_token_saving_ratio: None,
            max_edge: None,
            preserve_png: None,
            max_original_bytes: None,
        },
        DEFAULT_MAX_FRAME_BYTES,
        &cancel,
    )
    .unwrap();
    assert_eq!(meta_fb.decode_fallback, Some(true));
    assert!(!meta_fb.resized);
    assert!(!meta_fb.reencoded);
    assert_eq!(meta_fb.width, Some(1440));
    assert_eq!(meta_fb.height, Some(900));
    assert_eq!(bytes_fb, small_corrupt);

    // (b) Same corrupt PNG but > max_bytes (1.1 MB) -> EIO with cannot be decoded for compression
    let big_corrupt = make_corrupt_idat_png(1440, 900, 1100 * 1024);
    let p_big = dir.path().join("corrupt_big.png");
    fs::write(&p_big, &big_corrupt).unwrap();
    let err = handle_read_image(
        ReadImageParams {
            path: p_big.to_string_lossy().into_owned(),
            max_width: None,
            max_bytes: None,
            min_token_saving_ratio: None,
            max_edge: None,
            preserve_png: None,
            max_original_bytes: None,
        },
        DEFAULT_MAX_FRAME_BYTES,
        &cancel,
    )
    .unwrap_err();
    assert_eq!(err.code, "EIO");
    assert!(
        err.message.contains("cannot be decoded for compression"),
        "unexpected msg: {}",
        err.message
    );
}

#[test]
fn rs_img_07_over_64mib_raw_file_rejected_before_read() {
    let dir = TempDir::new("img07");
    let cancel = AtomicBool::new(false);
    let p = dir.path().join("huge_sparse.png");
    let f = File::create(&p).unwrap();
    f.set_len(64 * 1024 * 1024 + 1).unwrap();

    let err = handle_read_image(
        ReadImageParams {
            path: p.to_string_lossy().into_owned(),
            max_width: None,
            max_bytes: None,
            min_token_saving_ratio: None,
            max_edge: None,
            preserve_png: None,
            max_original_bytes: None,
        },
        DEFAULT_MAX_FRAME_BYTES,
        &cancel,
    )
    .unwrap_err();
    assert_eq!(err.code, "EFBIG");
    assert!(err.message.contains("Image too large"), "msg={}", err.message);
}

#[test]
fn rs_img_08_errors_uri_extension_precedence_and_min_frame_margin() {
    let dir = TempDir::new("img08");
    let cancel = AtomicBool::new(false);

    // Nonexistent -> ENOENT
    let err_missing = handle_read_image(
        ReadImageParams {
            path: dir.path().join("nope.png").to_string_lossy().into_owned(),
            max_width: None,
            max_bytes: None,
            min_token_saving_ratio: None,
            max_edge: None,
            preserve_png: None,
            max_original_bytes: None,
        },
        DEFAULT_MAX_FRAME_BYTES,
        &cancel,
    )
    .unwrap_err();
    assert_eq!(err_missing.code, "ENOENT");

    // Directory -> EISDIR
    let err_dir = handle_read_image(
        ReadImageParams {
            path: dir.path().to_string_lossy().into_owned(),
            max_width: None,
            max_bytes: None,
            min_token_saving_ratio: None,
            max_edge: None,
            preserve_png: None,
            max_original_bytes: None,
        },
        DEFAULT_MAX_FRAME_BYTES,
        &cancel,
    )
    .unwrap_err();
    assert_eq!(err_dir.code, "EISDIR");

    // Extension takes precedence over content sniff (.jpeg extension on PNG bytes)
    let p_ext = dir.path().join("actually_png.jpeg");
    let small: ImageBuffer<Rgb<u8>, Vec<u8>> = ImageBuffer::from_pixel(64, 64, Rgb([10, 20, 30]));
    small.save_with_format(&p_ext, ImageFormat::Png).unwrap();
    let (meta_ext, _) = handle_read_image(
        ReadImageParams {
            path: p_ext.to_string_lossy().into_owned(),
            max_width: None,
            max_bytes: None,
            min_token_saving_ratio: None,
            max_edge: None,
            preserve_png: None,
            max_original_bytes: None,
        },
        DEFAULT_MAX_FRAME_BYTES,
        &cancel,
    )
    .unwrap();
    assert_eq!(meta_ext.format, "JPEG");
    assert_eq!(meta_ext.mime_type, "image/jpeg");

    // Defect #7 regression: 64 KiB minimum max_frame_bytes deducts only 4096 margin (allowing <= 60 KiB image)
    let (meta_64k, bytes_64k) = handle_read_image(
        ReadImageParams {
            path: p_ext.to_string_lossy().into_owned(),
            max_width: None,
            max_bytes: None,
            min_token_saving_ratio: None,
            max_edge: None,
            preserve_png: None,
            max_original_bytes: None,
        },
        64 * 1024,
        &cancel,
    )
    .unwrap();
    assert!(!meta_64k.reencoded);
    assert!(bytes_64k.len() <= 64 * 1024 - 4096);

    // shuvix://tool-result/<sid>/img.png via ExecdSession + traversal rejection
    let tr_root = TempDir::new("img08-tr");
    let sid_dir = tr_root.path().join("s1");
    fs::create_dir_all(&sid_dir).unwrap();
    let tr_img = sid_dir.join("img.png");
    small.save_with_format(&tr_img, ImageFormat::Png).unwrap();
    let expected_bytes = fs::read(&tr_img).unwrap();

    let (mut sess, _) = ExecdSession::spawn(Some(tr_root.path().to_str().unwrap()), Some(64 * 1024));
    let (res, body) = sess.req_ok(
        "fs.read_image",
        json!({ "path": "shuvix://tool-result/s1/img.png" }),
        Vec::new(),
    );
    assert_eq!(res["format"], "PNG");
    assert_eq!(res["mime_type"], "image/png");
    assert_eq!(body, expected_bytes);

    let (bad_code, _) = sess.req_err_code(
        "fs.read_image",
        json!({ "path": "shuvix://tool-result/s1/../escape.png" }),
        Vec::new(),
    );
    assert_eq!(bad_code, "EINVAL");
}

// ===========================================================================
// Image reading tests (RS-IMG-09 .. RS-IMG-18): max_edge / preserve_png /
// max_original_bytes execution-plane knobs
// ===========================================================================

fn read_image_defaults(path: &std::path::Path) -> ReadImageParams {
    ReadImageParams {
        path: path.to_string_lossy().into_owned(),
        max_width: None,
        max_edge: None,
        max_bytes: Some(4 * 1024 * 1024),
        min_token_saving_ratio: Some(0.0),
        preserve_png: None,
        max_original_bytes: None,
    }
}

fn save_rgb_png(path: &std::path::Path, width: u32, height: u32) {
    let img: ImageBuffer<Rgb<u8>, Vec<u8>> =
        ImageBuffer::from_pixel(width, height, Rgb([90, 140, 200]));
    img.save_with_format(path, ImageFormat::Png).unwrap();
}

fn save_split_rgba_png(path: &std::path::Path, width: u32, height: u32) {
    let img = image::RgbaImage::from_fn(width, height, |x, _| {
        if x < width / 2 {
            image::Rgba([10u8, 20, 30, 0])
        } else {
            image::Rgba([200u8, 100, 50, 128])
        }
    });
    img.save_with_format(path, ImageFormat::Png).unwrap();
}

#[test]
fn rs_img_09_max_edge_landscape_and_exact_boundary() {
    let dir = TempDir::new("img09");
    let cancel = AtomicBool::new(false);

    // (1) 3000x1000 -> 2048x683
    let p_land = dir.path().join("landscape.png");
    save_rgb_png(&p_land, 3000, 1000);
    let (meta1, bytes1) = handle_read_image(
        ReadImageParams {
            max_edge: Some(2048),
            ..read_image_defaults(&p_land)
        },
        DEFAULT_MAX_FRAME_BYTES,
        &cancel,
    )
    .unwrap();
    assert!(meta1.resized);
    assert!(meta1.reencoded);
    assert_eq!(meta1.width, Some(2048));
    assert_eq!(meta1.height, Some(683));
    assert_eq!(meta1.bytes, bytes1.len());
    let decoded1 = image::load_from_memory(&bytes1).unwrap();
    assert_eq!((decoded1.width(), decoded1.height()), (2048, 683));

    // (2) 2048x1000 exact boundary -> passthrough
    let p_exact = dir.path().join("exact.png");
    save_rgb_png(&p_exact, 2048, 1000);
    let raw_exact = fs::read(&p_exact).unwrap();
    let (meta2, bytes2) = handle_read_image(
        ReadImageParams {
            max_edge: Some(2048),
            ..read_image_defaults(&p_exact)
        },
        DEFAULT_MAX_FRAME_BYTES,
        &cancel,
    )
    .unwrap();
    assert_eq!(meta2.width, Some(2048));
    assert_eq!(meta2.height, Some(1000));
    assert!(!meta2.resized);
    assert!(!meta2.reencoded);
    assert!(!meta2.full_page_capped);
    assert_eq!(bytes2, raw_exact);

    // (3) 2049x1000 -> long edge <= 2048
    let p_over = dir.path().join("just_over.png");
    save_rgb_png(&p_over, 2049, 1000);
    let (meta3, bytes3) = handle_read_image(
        ReadImageParams {
            max_edge: Some(2048),
            ..read_image_defaults(&p_over)
        },
        DEFAULT_MAX_FRAME_BYTES,
        &cancel,
    )
    .unwrap();
    assert!(meta3.width.unwrap() <= 2048);
    assert_eq!(meta3.width.unwrap().max(meta3.height.unwrap()), 2048);
    let decoded3 = image::load_from_memory(&bytes3).unwrap();
    assert_eq!(decoded3.width(), meta3.width.unwrap());
    assert_eq!(decoded3.height(), meta3.height.unwrap());
}

#[test]
fn rs_img_10_max_edge_portrait_and_narrow_aspect() {
    let dir = TempDir::new("img10");
    let cancel = AtomicBool::new(false);

    // (1) 1000x3000 portrait -> 683x2048 (no overflow on portrait scale math)
    let p_port = dir.path().join("portrait.png");
    save_rgb_png(&p_port, 1000, 3000);
    let (meta1, bytes1) = handle_read_image(
        ReadImageParams {
            max_edge: Some(2048),
            ..read_image_defaults(&p_port)
        },
        DEFAULT_MAX_FRAME_BYTES,
        &cancel,
    )
    .unwrap();
    assert_eq!(meta1.width, Some(683));
    assert_eq!(meta1.height, Some(2048));
    assert!(meta1.resized);
    let decoded1 = image::load_from_memory(&bytes1).unwrap();
    assert_eq!((decoded1.width(), decoded1.height()), (683, 2048));

    // (2) 10x30000 extreme aspect -> long edge <= 2048, both dims >= 1, no overflow
    let p_narrow = dir.path().join("narrow.png");
    save_rgb_png(&p_narrow, 10, 30000);
    let (meta2, bytes2) = handle_read_image(
        ReadImageParams {
            max_edge: Some(2048),
            ..read_image_defaults(&p_narrow)
        },
        DEFAULT_MAX_FRAME_BYTES,
        &cancel,
    )
    .unwrap();
    let w2 = meta2.width.unwrap();
    let h2 = meta2.height.unwrap();
    assert!(w2.max(h2) <= 2048, "got {w2}x{h2}");
    assert!(w2 >= 1 && h2 >= 1, "got {w2}x{h2}");
    let decoded2 = image::load_from_memory(&bytes2).unwrap();
    assert_eq!(decoded2.width(), w2);
    assert_eq!(decoded2.height(), h2);
}

#[test]
fn rs_img_11_max_edge_no_default_1024_width_leak() {
    let dir = TempDir::new("img11");
    let cancel = AtomicBool::new(false);

    // (1) 1440x900 long edge 1440 <= 2048: max_edge must not leak default max_width=1024
    let p_a = dir.path().join("1440x900.png");
    save_rgb_png(&p_a, 1440, 900);
    let raw_a = fs::read(&p_a).unwrap();
    let (meta_a, bytes_a) = handle_read_image(
        ReadImageParams {
            max_edge: Some(2048),
            max_width: None,
            ..read_image_defaults(&p_a)
        },
        DEFAULT_MAX_FRAME_BYTES,
        &cancel,
    )
    .unwrap();
    assert_eq!(meta_a.width, Some(1440));
    assert_eq!(meta_a.height, Some(900));
    assert!(!meta_a.resized);
    assert!(!meta_a.reencoded);
    assert_eq!(bytes_a, raw_a);

    // (2) 4000x2000 -> 2048x1024
    let p_b = dir.path().join("4000x2000.png");
    save_rgb_png(&p_b, 4000, 2000);
    let (meta_b, bytes_b) = handle_read_image(
        ReadImageParams {
            max_edge: Some(2048),
            max_width: None,
            ..read_image_defaults(&p_b)
        },
        DEFAULT_MAX_FRAME_BYTES,
        &cancel,
    )
    .unwrap();
    assert_eq!(meta_b.width, Some(2048));
    assert_eq!(meta_b.height, Some(1024));
    let decoded_b = image::load_from_memory(&bytes_b).unwrap();
    assert_eq!((decoded_b.width(), decoded_b.height()), (2048, 1024));
}

#[test]
fn rs_img_12_max_edge_explicit_max_width_stricter() {
    let dir = TempDir::new("img12");
    let cancel = AtomicBool::new(false);
    let p = dir.path().join("wide4000.png");
    save_rgb_png(&p, 4000, 2000);

    // (1) explicit max_width 1024 is stricter than max_edge 2048 -> 1024x512
    let (meta1, _) = handle_read_image(
        ReadImageParams {
            max_edge: Some(2048),
            max_width: Some(1024),
            ..read_image_defaults(&p)
        },
        DEFAULT_MAX_FRAME_BYTES,
        &cancel,
    )
    .unwrap();
    assert_eq!((meta1.width, meta1.height), (Some(1024), Some(512)));

    // (2) explicit max_width 4096 looser than max_edge 2048 -> still 2048x1024
    let (meta2, _) = handle_read_image(
        ReadImageParams {
            max_edge: Some(2048),
            max_width: Some(4096),
            ..read_image_defaults(&p)
        },
        DEFAULT_MAX_FRAME_BYTES,
        &cancel,
    )
    .unwrap();
    assert_eq!((meta2.width, meta2.height), (Some(2048), Some(1024)));
}

#[test]
fn rs_img_13_min_token_saving_zero_forces_scale() {
    let dir = TempDir::new("img13");
    let cancel = AtomicBool::new(false);
    let p = dir.path().join("solid_tall.png");
    let solid: ImageBuffer<Rgb<u8>, Vec<u8>> =
        ImageBuffer::from_pixel(2428, 3484, Rgb([240, 240, 240]));
    solid.save_with_format(&p, ImageFormat::Png).unwrap();
    let original = fs::read(&p).unwrap();

    // (1) min_token_saving_ratio = 0.0 -> forced downscale to 1427x2048
    let (meta_forced, bytes_forced) = handle_read_image(
        ReadImageParams {
            max_edge: Some(2048),
            min_token_saving_ratio: Some(0.0),
            ..read_image_defaults(&p)
        },
        DEFAULT_MAX_FRAME_BYTES,
        &cancel,
    )
    .unwrap();
    assert_eq!((meta_forced.width, meta_forced.height), (Some(1427), Some(2048)));
    assert!(meta_forced.resized);
    assert!(meta_forced.reencoded);
    assert_eq!(meta_forced.bytes, bytes_forced.len());

    // (2) min_token_saving_ratio = None (default 0.15) -> skip scale, passthrough
    let (meta_default, bytes_default) = handle_read_image(
        ReadImageParams {
            max_edge: Some(2048),
            min_token_saving_ratio: None,
            ..read_image_defaults(&p)
        },
        DEFAULT_MAX_FRAME_BYTES,
        &cancel,
    )
    .unwrap();
    assert_eq!((meta_default.width, meta_default.height), (Some(2428), Some(3484)));
    assert!(!meta_default.resized);
    assert!(!meta_default.reencoded);
    assert!(meta_default.full_page_capped);
    assert_eq!(bytes_default, original);
}

#[test]
fn rs_img_14_preserve_png_transparent_alpha_and_passthrough() {
    let dir = TempDir::new("img14");
    let cancel = AtomicBool::new(false);
    let p_big = dir.path().join("alpha_big.png");
    save_split_rgba_png(&p_big, 2400, 1200);

    // (1) preserve_png = true on large PNG -> lossless PNG with alpha preserved
    let (meta1, bytes1) = handle_read_image(
        ReadImageParams {
            max_edge: Some(2048),
            preserve_png: Some(true),
            ..read_image_defaults(&p_big)
        },
        DEFAULT_MAX_FRAME_BYTES,
        &cancel,
    )
    .unwrap();
    assert_eq!(meta1.mime_type, "image/png");
    assert_eq!(meta1.format, "PNG");
    assert!(meta1.reencoded);
    assert!(meta1.resized);
    assert_eq!((meta1.width, meta1.height), (Some(2048), Some(1024)));
    assert_eq!(
        &bytes1[..8],
        &[0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]
    );
    assert!(bytes1.len() <= 4 * 1024 * 1024);
    let rgba = image::load_from_memory(&bytes1).unwrap().to_rgba8();
    let left_alpha = rgba.get_pixel(100, 512)[3];
    let right_alpha = rgba.get_pixel(1900, 512)[3];
    assert!(left_alpha.abs_diff(0) <= 1, "left alpha={left_alpha}");
    assert!(right_alpha.abs_diff(128) <= 2, "right alpha={right_alpha}");

    // (2) Small 1024x512 RGBA PNG <= budget -> passthrough byte-for-byte
    let p_small = dir.path().join("alpha_small.png");
    save_split_rgba_png(&p_small, 1024, 512);
    let raw_small = fs::read(&p_small).unwrap();
    let (meta2, bytes2) = handle_read_image(
        ReadImageParams {
            max_edge: Some(2048),
            preserve_png: Some(true),
            ..read_image_defaults(&p_small)
        },
        DEFAULT_MAX_FRAME_BYTES,
        &cancel,
    )
    .unwrap();
    assert!(!meta2.reencoded);
    assert!(!meta2.resized);
    assert_eq!(meta2.format, "PNG");
    assert_eq!(bytes2, raw_small);

    // (3) Same big image with preserve_png = false -> JPEG branch
    let (meta3, bytes3) = handle_read_image(
        ReadImageParams {
            max_edge: Some(2048),
            preserve_png: Some(false),
            ..read_image_defaults(&p_big)
        },
        DEFAULT_MAX_FRAME_BYTES,
        &cancel,
    )
    .unwrap();
    assert_eq!(meta3.format, "JPEG");
    assert_eq!(meta3.mime_type, "image/jpeg");
    assert_eq!(&bytes3[..2], &[0xff, 0xd8]);
}

#[test]
fn rs_img_15_preserve_png_oversize_falls_back_jpeg() {
    let dir = TempDir::new("img15");
    let cancel = AtomicBool::new(false);
    let p = dir.path().join("noisy_alpha.png");
    let base = make_noisy_image(1600, 1200);
    let rgba_img = image::RgbaImage::from_fn(1600, 1200, |x, y| {
        let px = base.get_pixel(x, y);
        image::Rgba([px[0], px[1], px[2], (x % 256) as u8])
    });
    rgba_img.save_with_format(&p, ImageFormat::Png).unwrap();
    let raw = fs::read(&p).unwrap();
    assert!(
        raw.len() > 2 * 1024 * 1024,
        "expected source PNG > 2MiB, got {}",
        raw.len()
    );

    let (meta, bytes) = handle_read_image(
        ReadImageParams {
            path: p.to_string_lossy().into_owned(),
            max_width: None,
            max_edge: Some(1024),
            max_bytes: Some(512 * 1024),
            min_token_saving_ratio: Some(0.0),
            preserve_png: Some(true),
            max_original_bytes: None,
        },
        DEFAULT_MAX_FRAME_BYTES,
        &cancel,
    )
    .unwrap();
    assert_eq!(meta.format, "JPEG");
    assert_eq!(meta.mime_type, "image/jpeg");
    assert!(meta.reencoded);
    assert_eq!(&bytes[..2], &[0xff, 0xd8]);
    assert!(bytes.len() <= 512 * 1024);
    let decoded = image::load_from_memory(&bytes).unwrap();
    assert!(decoded.width().max(decoded.height()) <= 1024);
    assert_eq!(decoded.width(), meta.width.unwrap());
    assert_eq!(decoded.height(), meta.height.unwrap());
}

#[test]
fn rs_img_16_preserve_png_ignored_for_non_png_content() {
    let dir = TempDir::new("img16");
    let cancel = AtomicBool::new(false);

    let jpg = dir.path().join("photo.jpg");
    let img: ImageBuffer<Rgb<u8>, Vec<u8>> =
        ImageBuffer::from_pixel(2400, 1200, Rgb([30, 160, 90]));
    img.save_with_format(&jpg, ImageFormat::Jpeg).unwrap();
    let jpg_bytes = fs::read(&jpg).unwrap();

    let misleading = dir.path().join("misleading.png");
    fs::write(&misleading, &jpg_bytes).unwrap();

    for p in [&jpg, &misleading] {
        let (meta, bytes) = handle_read_image(
            ReadImageParams {
                max_edge: Some(1024),
                preserve_png: Some(true),
                ..read_image_defaults(p)
            },
            DEFAULT_MAX_FRAME_BYTES,
            &cancel,
        )
        .unwrap();
        assert_eq!(meta.format, "JPEG", "path={}", p.display());
        assert_eq!(meta.mime_type, "image/jpeg", "path={}", p.display());
        assert!(meta.reencoded);
        assert_eq!((meta.width, meta.height), (Some(1024), Some(512)));
        assert_eq!(&bytes[..2], &[0xff, 0xd8]);
    }
}

#[test]
fn rs_img_17_max_original_bytes_20mib_gate() {
    let dir = TempDir::new("img17");
    let cancel = AtomicBool::new(false);

    // (1) 21 MiB sparse file with 20 MiB cap -> EFBIG "Image too large ... 21.0MB"
    let sparse21 = dir.path().join("sparse21.png");
    File::create(&sparse21)
        .unwrap()
        .set_len(21 * 1024 * 1024)
        .unwrap();
    let err1 = handle_read_image(
        ReadImageParams {
            max_original_bytes: Some(20 * 1024 * 1024),
            ..read_image_defaults(&sparse21)
        },
        DEFAULT_MAX_FRAME_BYTES,
        &cancel,
    )
    .unwrap_err();
    assert_eq!(err1.code, "EFBIG");
    assert!(err1.message.contains("Image too large"), "msg={}", err1.message);
    assert!(err1.message.contains("21.0MB"), "msg={}", err1.message);
    assert!(
        !err1.message.contains("cannot be decoded for compression"),
        "msg={}",
        err1.message
    );

    // (2) Exact N-byte PNG: max_original_bytes = N -> Ok; N-1 -> EFBIG
    let small = dir.path().join("exact_size.png");
    save_rgb_png(&small, 40, 30);
    let n = fs::metadata(&small).unwrap().len();
    assert!(n > 1);
    let ok = handle_read_image(
        ReadImageParams {
            max_original_bytes: Some(n),
            ..read_image_defaults(&small)
        },
        DEFAULT_MAX_FRAME_BYTES,
        &cancel,
    );
    assert!(ok.is_ok(), "exact cap N must pass: {ok:?}");
    let err2 = handle_read_image(
        ReadImageParams {
            max_original_bytes: Some(n - 1),
            ..read_image_defaults(&small)
        },
        DEFAULT_MAX_FRAME_BYTES,
        &cancel,
    )
    .unwrap_err();
    assert_eq!(err2.code, "EFBIG");

    // (3) 64 MiB + 1 sparse file with max_original_bytes 128 MiB -> still clamped to 64 MiB hard cap
    let sparse64 = dir.path().join("sparse64plus1.png");
    File::create(&sparse64)
        .unwrap()
        .set_len(64 * 1024 * 1024 + 1)
        .unwrap();
    let err3 = handle_read_image(
        ReadImageParams {
            max_original_bytes: Some(128 * 1024 * 1024),
            ..read_image_defaults(&sparse64)
        },
        DEFAULT_MAX_FRAME_BYTES,
        &cancel,
    )
    .unwrap_err();
    assert_eq!(err3.code, "EFBIG");
}

#[test]
fn rs_img_18_json_snake_case_and_legacy_omission() {
    let dir = TempDir::new("img18");
    let cancel = AtomicBool::new(false);
    let p = dir.path().join("legacy_1440.png");
    save_rgb_png(&p, 1440, 900);
    let path_str = p.to_string_lossy().into_owned();

    // (1) New snake_case fields deserialize into Some(...)
    let full: ReadImageParams = serde_json::from_value(json!({
        "path": path_str,
        "max_edge": 2048,
        "preserve_png": true,
        "max_original_bytes": 20971520,
        "min_token_saving_ratio": 0.0
    }))
    .unwrap();
    assert_eq!(full.max_edge, Some(2048));
    assert_eq!(full.preserve_png, Some(true));
    assert_eq!(full.max_original_bytes, Some(20971520));
    assert_eq!(full.min_token_saving_ratio, Some(0.0));

    // (2) Legacy payload omitting new keys -> None and legacy 1024x640 JPEG behavior
    let legacy: ReadImageParams = serde_json::from_value(json!({
        "path": path_str,
        "max_width": 1024
    }))
    .unwrap();
    assert_eq!(legacy.max_edge, None);
    assert_eq!(legacy.preserve_png, None);
    assert_eq!(legacy.max_original_bytes, None);

    let (meta, _) = handle_read_image(legacy, DEFAULT_MAX_FRAME_BYTES, &cancel).unwrap();
    assert_eq!((meta.width, meta.height), (Some(1024), Some(640)));
    assert_eq!(meta.format, "JPEG");
    assert_eq!(meta.mime_type, "image/jpeg");
    assert!(meta.reencoded);
    assert!(meta.resized);
}
