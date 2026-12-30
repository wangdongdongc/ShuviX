use serde_json::{json, Value};
use shuvix_execd::edit_ops::{handle_edit_text, EditTextParams, EditTextResult};
use shuvix_execd::protocol::{
    read_frame, write_frame, Frame, FrameKind, DEFAULT_MAX_FRAME_BYTES,
};
use shuvix_execd::server::serve_connection;
use std::fs::{self, File};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::thread;

const EXECD_BIN: &str = env!("CARGO_BIN_EXE_shuvix-execd");
static COUNTER: AtomicU64 = AtomicU64::new(0);

struct TempDir(PathBuf);

impl TempDir {
    fn new(prefix: &str) -> Self {
        let seq = COUNTER.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "shuvix-execd-editops-{prefix}-{}-{seq}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).expect("create temp dir");
        Self(dir)
    }

    fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

/// In-process SEP connection over loopback TCP backed directly by `serve_connection`.
struct InProcessSepClient {
    reader: TcpStream,
    writer: TcpStream,
    server_handle: Option<thread::JoinHandle<()>>,
    next_id: u32,
}

impl InProcessSepClient {
    fn start() -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind loopback");
        let addr = listener.local_addr().unwrap();
        let server_handle = thread::spawn(move || {
            let (srv_stream, _) = listener.accept().expect("accept client");
            let srv_read = srv_stream.try_clone().expect("clone server stream");
            let _ = serve_connection(srv_read, srv_stream, None);
        });
        let client_stream = TcpStream::connect(addr).expect("connect loopback");
        let client_read = client_stream.try_clone().expect("clone client stream");
        let mut client = Self {
            reader: client_read,
            writer: client_stream,
            server_handle: Some(server_handle),
            next_id: 1,
        };
        client.req_ok(
            "sys.hello",
            json!({ "protocol_min": 1, "protocol_max": 1 }),
            Vec::new(),
        );
        client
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
        write_frame(&mut self.writer, &frame).expect("write frame");
        id
    }

    fn send_cancel(&mut self, stream_id: u32) {
        let frame = Frame::with_json(
            FrameKind::Cancel,
            stream_id,
            &json!({ "reason": "test cancel" }),
            Vec::new(),
        );
        write_frame(&mut self.writer, &frame).expect("write cancel frame");
    }

    fn read_next_frame(&mut self) -> Frame {
        read_frame(&mut self.reader, DEFAULT_MAX_FRAME_BYTES)
            .expect("read frame")
            .expect("unexpected EOF from serve_connection")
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

impl Drop for InProcessSepClient {
    fn drop(&mut self) {
        let _ = self.writer.shutdown(std::net::Shutdown::Both);
        if let Some(h) = self.server_handle.take() {
            let _ = h.join();
        }
    }
}

/// Real `shuvix-execd --stdio` child session (isolated env vars such as `SHUVIX_TOOL_RESULTS_DIR`).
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

fn edit_direct(
    path: &Path,
    old_text: &str,
    new_text: &str,
    dry_run: bool,
    expected_sha256: Option<String>,
    context_lines: Option<usize>,
) -> Result<EditTextResult, shuvix_execd::protocol::SepError> {
    let cancel = AtomicBool::new(false);
    handle_edit_text(
        EditTextParams {
            path: path.to_string_lossy().into_owned(),
            old_text: old_text.into(),
            new_text: new_text.into(),
            dry_run,
            expected_sha256,
            context_lines,
        },
        &cancel,
    )
}

// ---------------------------------------------------------------------------
// RS-ET-01: serve_connection SEP two-phase closed loop (dry_run -> apply)
// ---------------------------------------------------------------------------

#[test]
fn rs_et_01_sep_two_phase_edit_and_direct_apply() {
    let tmp = TempDir::new("rs-et-01");
    let file = tmp.path().join("app.ts");
    let original = "const a = 1;\nconst b = 2;\nconst c = 3;\n";
    fs::write(&file, original).unwrap();

    let mut client = InProcessSepClient::start();

    // Phase 1: dry_run = true -> returns diff + original sha256, disk untouched
    let (preview, body) = client.req_ok(
        "fs.edit_text",
        json!({
            "path": file.to_string_lossy(),
            "old_text": "const b = 2;",
            "new_text": "const b = 200;",
            "dry_run": true
        }),
        Vec::new(),
    );
    assert!(body.is_empty());
    assert_eq!(preview["applied"], json!(false));
    assert_eq!(preview["replacer_name"], json!("Exact"));
    assert_eq!(preview["first_changed_line"], json!(2));
    assert_eq!(preview["file_size"], json!(original.len() as u64));
    assert_eq!(preview["is_shuvix_md"], json!(false));
    assert!(preview["mtime_ms"].as_f64().unwrap() > 0.0);
    let preview_sha = preview["content_sha256"].as_str().unwrap().to_string();
    assert_eq!(preview_sha.len(), 64);
    assert!(preview["diff"].as_str().unwrap().contains("-2 const b = 2;"));
    assert!(preview["diff"].as_str().unwrap().contains("+2 const b = 200;"));
    assert_eq!(fs::read_to_string(&file).unwrap(), original);

    // Phase 2: dry_run = false + uppercase expected_sha256 (case-insensitive check)
    let (applied, _) = client.req_ok(
        "fs.edit_text",
        json!({
            "path": file.to_string_lossy(),
            "old_text": "const b = 2;",
            "new_text": "const b = 200;",
            "dry_run": false,
            "expected_sha256": preview_sha.to_uppercase()
        }),
        Vec::new(),
    );
    let expected_after = "const a = 1;\nconst b = 200;\nconst c = 3;\n";
    assert_eq!(applied["applied"], json!(true));
    assert_eq!(applied["replacer_name"], json!("Exact"));
    assert_eq!(applied["first_changed_line"], json!(2));
    assert_eq!(applied["file_size"], json!(expected_after.len() as u64));
    assert_eq!(applied["is_shuvix_md"], json!(false));
    assert_ne!(applied["content_sha256"].as_str().unwrap(), preview_sha);
    assert_eq!(fs::read_to_string(&file).unwrap(), expected_after);

    // Direct apply without expected_sha256 (and omitted dry_run defaults to false)
    let (direct, _) = client.req_ok(
        "fs.edit_text",
        json!({
            "path": file.to_string_lossy(),
            "old_text": "const c = 3;",
            "new_text": "const c = 300;"
        }),
        Vec::new(),
    );
    assert_eq!(direct["applied"], json!(true));
    assert_eq!(
        fs::read_to_string(&file).unwrap(),
        "const a = 1;\nconst b = 200;\nconst c = 300;\n"
    );
}

// ---------------------------------------------------------------------------
// RS-ET-02: ECONFLICT optimistic concurrency guard
// ---------------------------------------------------------------------------

#[test]
fn rs_et_02_econflict_on_external_modification_and_precedence() {
    let tmp = TempDir::new("rs-et-02");
    let file = tmp.path().join("shared.txt");
    fs::write(&file, "line 1\nline 2\n").unwrap();

    let mut client = InProcessSepClient::start();
    let (preview, _) = client.req_ok(
        "fs.edit_text",
        json!({
            "path": file.to_string_lossy(),
            "old_text": "line 2",
            "new_text": "line TWO",
            "dry_run": true
        }),
        Vec::new(),
    );
    let orig_sha = preview["content_sha256"].as_str().unwrap().to_string();

    // External writer modifies the file completely (old_text no longer even exists)
    fs::write(&file, "completely rewritten externally\n").unwrap();

    // Apply with stale sha256 must reject with ECONFLICT (NOT EEDIT_NOT_FOUND) and preserve disk
    let (code, msg) = client.req_err(
        "fs.edit_text",
        json!({
            "path": file.to_string_lossy(),
            "old_text": "line 2",
            "new_text": "line TWO",
            "dry_run": false,
            "expected_sha256": orig_sha
        }),
        Vec::new(),
    );
    assert_eq!(code, "ECONFLICT");
    assert!(msg.contains("modified externally"));
    assert_eq!(
        fs::read_to_string(&file).unwrap(),
        "completely rewritten externally\n"
    );

    // dry_run with mismatched expected_sha256 also rejects with ECONFLICT
    let (dry_code, _) = client.req_err(
        "fs.edit_text",
        json!({
            "path": file.to_string_lossy(),
            "old_text": "completely",
            "new_text": "partially",
            "dry_run": true,
            "expected_sha256": "f".repeat(64)
        }),
        Vec::new(),
    );
    assert_eq!(dry_code, "ECONFLICT");
}

// ---------------------------------------------------------------------------
// RS-ET-03: BOM / CRLF / LF / CR preservation
// ---------------------------------------------------------------------------

#[test]
fn rs_et_03_bom_and_line_ending_preservation() {
    let tmp = TempDir::new("rs-et-03");

    // 1. UTF-8 BOM + CRLF edited with LF old_text / new_text (including line 1 match without BOM)
    let bom_crlf = tmp.path().join("bom_crlf.txt");
    fs::write(&bom_crlf, "\u{feff}first\r\nsecond\r\nthird\r\n").unwrap();
    let res1 = edit_direct(&bom_crlf, "first\nsecond", "FIRST\nSECOND", false, None, None).unwrap();
    assert!(res1.applied);
    assert_eq!(
        fs::read(&bom_crlf).unwrap(),
        "\u{feff}FIRST\r\nSECOND\r\nthird\r\n".as_bytes()
    );

    // 2. UTF-8 BOM + LF preserves BOM and stays LF even if new_text contains CRLF
    let bom_lf = tmp.path().join("bom_lf.txt");
    fs::write(&bom_lf, "\u{feff}alpha\nbeta\n").unwrap();
    edit_direct(&bom_lf, "beta", "BETA\r\ngamma", false, None, None).unwrap();
    assert_eq!(
        fs::read(&bom_lf).unwrap(),
        "\u{feff}alpha\nBETA\ngamma\n".as_bytes()
    );

    // 3. Plain CRLF (no BOM) preserves CRLF without introducing BOM
    let plain_crlf = tmp.path().join("plain_crlf.txt");
    fs::write(&plain_crlf, "a\r\nb\r\n").unwrap();
    edit_direct(&plain_crlf, "a\nb", "A\nB\nC", false, None, None).unwrap();
    assert_eq!(fs::read(&plain_crlf).unwrap(), b"A\r\nB\r\nC\r\n");

    // 4. Standalone CR normalized to LF during matching and written as LF (no CRLF detected)
    let cr_file = tmp.path().join("cr.txt");
    fs::write(&cr_file, "one\rtwo\rthree").unwrap();
    edit_direct(&cr_file, "one\ntwo", "ONE\nTWO", false, None, None).unwrap();
    assert_eq!(fs::read(&cr_file).unwrap(), b"ONE\nTWO\nthree");
}

// ---------------------------------------------------------------------------
// RS-ET-04: 6-level fallback replacer chain boundaries & priority
// ---------------------------------------------------------------------------

#[test]
fn rs_et_04_six_level_replacer_chain_boundaries_and_priority() {
    let tmp = TempDir::new("rs-et-04");

    // Level 1: Exact takes priority over lower matchers & handles multibyte UTF-8
    let f1 = tmp.path().join("l1.txt");
    fs::write(&f1, "你好世界\nhello\n").unwrap();
    let r1 = edit_direct(&f1, "你好", "再见", false, None, None).unwrap();
    assert_eq!(r1.replacer_name, "Exact");
    assert_eq!(fs::read_to_string(&f1).unwrap(), "再见世界\nhello\n");

    // Level 1 priority over Level 2: when file contains both exact `"hello"` and smart `“hello”`,
    // Exact uniquely matches `"hello"` and does not fall through to UnicodeNormalized (which would see 2)
    let f1_prio = tmp.path().join("l1_prio.txt");
    fs::write(&f1_prio, "exact \"hello\"\nsmart \u{201C}hello\u{201D}\n").unwrap();
    let r1_prio = edit_direct(&f1_prio, "\"hello\"", "\"world\"", false, None, None).unwrap();
    assert_eq!(r1_prio.replacer_name, "Exact");
    assert_eq!(
        fs::read_to_string(&f1_prio).unwrap(),
        "exact \"world\"\nsmart \u{201C}hello\u{201D}\n"
    );

    // Non-overlapping duplicates across Exact / LineTrimmed / WhitespaceNormalized -> EEDIT_MULTIPLE
    let f1_dup = tmp.path().join("l1_dup.txt");
    fs::write(&f1_dup, "aa\naa\n").unwrap();
    let err_dup = edit_direct(&f1_dup, "aa", "bb", true, None, None).unwrap_err();
    assert_eq!(err_dup.code, "EEDIT_MULTIPLE");
    assert!(err_dup.message.contains("Found 2 matches"));

    // Level 2: UnicodeNormalized (smart quotes, em/en dashes, NBSP / ideographic space)
    let f2 = tmp.path().join("l2.txt");
    fs::write(
        &f2,
        "say \u{201C}hello\u{201D} \u{2014} it\u{2019}s\u{00A0}fine\u{3000}ok\n",
    )
    .unwrap();
    let r2 = edit_direct(
        &f2,
        "say \"hello\" - it's fine ok",
        "say \"hi\" - it's great",
        false,
        None,
        None,
    )
    .unwrap();
    assert_eq!(r2.replacer_name, "UnicodeNormalized");
    assert_eq!(fs::read_to_string(&f2).unwrap(), "say \"hi\" - it's great\n");

    // Level 3: LineTrimmed (trailing whitespace mismatch per line)
    let f3 = tmp.path().join("l3.txt");
    fs::write(&f3, "alpha   \t\nbeta  \ngamma\n").unwrap();
    let r3 = edit_direct(&f3, "alpha\nbeta", "ALPHA\nBETA", false, None, None).unwrap();
    assert_eq!(r3.replacer_name, "LineTrimmed");
    assert_eq!(fs::read_to_string(&f3).unwrap(), "ALPHA\nBETA\ngamma\n");

    // Level 3 boundary: all-whitespace old_text must not match via LineTrimmed or WhitespaceNormalized
    let f3_ws = tmp.path().join("l3_ws.txt");
    fs::write(&f3_ws, "foo\nbar\n").unwrap();
    let err_ws = edit_direct(&f3_ws, "   \n  ", "x", true, None, None).unwrap_err();
    assert_eq!(err_ws.code, "EEDIT_NOT_FOUND");

    // Level 4: WhitespaceNormalized (collapsed internal spaces & line breaks)
    let f4 = tmp.path().join("l4.txt");
    fs::write(&f4, "const   total\t=\n    price   +\n    tax;\n").unwrap();
    let r4 = edit_direct(
        &f4,
        "const total = price + tax;",
        "const total = price * 2;",
        false,
        None,
        None,
    )
    .unwrap();
    assert_eq!(r4.replacer_name, "WhitespaceNormalized");
    assert_eq!(fs::read_to_string(&f4).unwrap(), "const total = price * 2;\n");

    // Level 5: IndentationFlexible (disambiguates 2 WhitespaceNormalized matches by relative indent
    // pattern, including proportional 2-space vs 4-space GCD scaling & blank line preservation)
    let f5 = tmp.path().join("l5.txt");
    fs::write(
        &f5,
        concat!(
            "fn flat() {\n",
            "  if ready {\n",
            "  \n",
            "  go();\n",
            "  }\n",
            "}\n",
            "fn nested() {\n",
            "    if ready {\n",
            "\n",
            "        go();\n",
            "    }\n",
            "}\n",
        ),
    )
    .unwrap();
    let r5 = edit_direct(
        &f5,
        "if ready {\n\n  go();\n}",
        "    if ready {\n\n        run_now();\n    }",
        false,
        None,
        None,
    )
    .unwrap();
    assert_eq!(r5.replacer_name, "IndentationFlexible");
    let after5 = fs::read_to_string(&f5).unwrap();
    assert!(after5.contains("fn flat() {\n  if ready {\n  \n  go();\n  }\n}"));
    assert!(after5.contains("run_now();"));

    // Level 5 boundary: single-line old_text never falls into IndentationFlexible
    let f5_single = tmp.path().join("l5_single.txt");
    fs::write(&f5_single, "  item();\n    item();\n").unwrap();
    let err_single = edit_direct(&f5_single, "item();", "other();", true, None, None).unwrap_err();
    assert_eq!(err_single.code, "EEDIT_MULTIPLE");

    // Level 6: BlockAnchor (>=3 lines, matching first & last line; multiple candidates pick best
    // similarity >= 0.3)
    let f6 = tmp.path().join("l6.txt");
    fs::write(
        &f6,
        concat!(
            "begin_block()\n",
            "  completely_unrelated_xyz_123()\n",
            "end_block()\n",
            "begin_block()\n",
            "  process_payment_order(order_id)\n",
            "end_block()\n",
        ),
    )
    .unwrap();
    let r6 = edit_direct(
        &f6,
        "begin_block()\n  process_payment_ordr(order_id)\nend_block()",
        "begin_block()\n  process_payment_v2(order_id)\nend_block()",
        false,
        None,
        None,
    )
    .unwrap();
    assert_eq!(r6.replacer_name, "BlockAnchor");
    let after6 = fs::read_to_string(&f6).unwrap();
    assert!(after6.contains("completely_unrelated_xyz_123()"));
    assert!(after6.contains("process_payment_v2(order_id)"));

    // Level 6 boundary: multiple BlockAnchor candidates where best middle similarity < 0.3 -> EEDIT_NOT_FOUND
    let f6_low = tmp.path().join("l6_low.txt");
    fs::write(
        &f6_low,
        "start\n  aaaaaaaaaa\nfinish\nstart\n  bbbbbbbbbb\nfinish\n",
    )
    .unwrap();
    let err_low = edit_direct(
        &f6_low,
        "start\n  zzzzzzzzzz\nfinish",
        "start\n  new\nfinish",
        true,
        None,
        None,
    )
    .unwrap_err();
    assert_eq!(err_low.code, "EEDIT_NOT_FOUND");
}

// ---------------------------------------------------------------------------
// RS-ET-05: Full error code matrix including 128 MiB sparse file EFBIG
// ---------------------------------------------------------------------------

#[test]
fn rs_et_05_error_codes_including_eisdir_efbig_invalid_utf8_noop() {
    let tmp = TempDir::new("rs-et-05");
    let mut client = InProcessSepClient::start();

    // 1. ENOENT
    let missing = tmp.path().join("does-not-exist.txt");
    let (code, _) = client.req_err(
        "fs.edit_text",
        json!({ "path": missing.to_string_lossy(), "old_text": "a", "new_text": "b" }),
        Vec::new(),
    );
    assert_eq!(code, "ENOENT");

    // 2. EISDIR (metadata checked before open)
    let dir = tmp.path().join("subdir");
    fs::create_dir(&dir).unwrap();
    let (code, _) = client.req_err(
        "fs.edit_text",
        json!({ "path": dir.to_string_lossy(), "old_text": "a", "new_text": "b" }),
        Vec::new(),
    );
    assert_eq!(code, "EISDIR");

    // 3. EFBIG (128 MiB + 1 byte sparse file)
    let huge = tmp.path().join("huge.log");
    let f = File::create(&huge).unwrap();
    f.set_len(128 * 1024 * 1024 + 1).unwrap();
    drop(f);
    let (code, msg) = client.req_err(
        "fs.edit_text",
        json!({ "path": huge.to_string_lossy(), "old_text": "a", "new_text": "b" }),
        Vec::new(),
    );
    assert_eq!(code, "EFBIG");
    assert!(msg.contains("File too large"));

    // 4. EINVAL: empty old_text
    let normal = tmp.path().join("normal.txt");
    fs::write(&normal, "hello world\n").unwrap();
    let (code, msg) = client.req_err(
        "fs.edit_text",
        json!({ "path": normal.to_string_lossy(), "old_text": "", "new_text": "x" }),
        Vec::new(),
    );
    assert_eq!(code, "EINVAL");
    assert!(msg.contains("oldText is empty"));

    // 5. EINVAL: non-UTF-8 binary file
    let bin = tmp.path().join("binary.dat");
    fs::write(&bin, [0xffu8, 0xfe, 0x80, 0x81, 0x00]).unwrap();
    let (code, msg) = client.req_err(
        "fs.edit_text",
        json!({ "path": bin.to_string_lossy(), "old_text": "a", "new_text": "b" }),
        Vec::new(),
    );
    assert_eq!(code, "EINVAL");
    assert!(msg.contains("not valid UTF-8"));

    // 6. EEDIT_NOT_FOUND
    let (code, _) = client.req_err(
        "fs.edit_text",
        json!({ "path": normal.to_string_lossy(), "old_text": "absent", "new_text": "x" }),
        Vec::new(),
    );
    assert_eq!(code, "EEDIT_NOT_FOUND");

    // 7. EEDIT_MULTIPLE
    let multi = tmp.path().join("multi.txt");
    fs::write(&multi, "dup\ndup\ndup\n").unwrap();
    let (code, msg) = client.req_err(
        "fs.edit_text",
        json!({ "path": multi.to_string_lossy(), "old_text": "dup", "new_text": "one" }),
        Vec::new(),
    );
    assert_eq!(code, "EEDIT_MULTIPLE");
    assert!(msg.contains("Found 3 matches"));

    // 8. EEDIT_NOOP (identical text and CRLF-vs-LF equivalent no-op)
    let noop = tmp.path().join("noop.txt");
    fs::write(&noop, "a\nb\n").unwrap();
    let (code, _) = client.req_err(
        "fs.edit_text",
        json!({ "path": noop.to_string_lossy(), "old_text": "a\nb", "new_text": "a\nb" }),
        Vec::new(),
    );
    assert_eq!(code, "EEDIT_NOOP");

    let (code_crlf, _) = client.req_err(
        "fs.edit_text",
        json!({ "path": noop.to_string_lossy(), "old_text": "a\nb", "new_text": "a\r\nb" }),
        Vec::new(),
    );
    assert_eq!(code_crlf, "EEDIT_NOOP");
}

// ---------------------------------------------------------------------------
// RS-ET-06: Diff format, trailing newline add/remove (Fix #4), >1200 lines & >256 KiB UTF-16 cap
// ---------------------------------------------------------------------------

#[test]
fn rs_et_06_diff_format_trailing_newline_and_truncation_caps() {
    let tmp = TempDir::new("rs-et-06");

    // 1. Unified diff format, context_lines ellipsis, right-aligned line numbers
    let ctx_file = tmp.path().join("ctx.txt");
    let lines: Vec<String> = (1..=15).map(|i| format!("line-{i}")).collect();
    fs::write(&ctx_file, lines.join("\n") + "\n").unwrap();
    let res = edit_direct(&ctx_file, "line-8", "LINE-8", true, None, Some(2)).unwrap();
    assert_eq!(res.first_changed_line, Some(8));
    assert!(res.diff.contains("    ..."));
    assert!(res.diff.contains("  6 line-6"));
    assert!(res.diff.contains("  7 line-7"));
    assert!(res.diff.contains("- 8 line-8"));
    assert!(res.diff.contains("+ 8 LINE-8"));
    assert!(res.diff.contains("  9 line-9"));
    assert!(res.diff.contains(" 10 line-10"));
    assert!(!res.diff.contains("line-5"));
    assert!(!res.diff.contains("line-11"));

    // 2. Fix #4: adding a trailing newline at EOF ("a\nb" -> "a\nb\n") produces non-empty diff
    let add_nl = tmp.path().join("add_nl.txt");
    fs::write(&add_nl, "a\nb").unwrap();
    let res_add = edit_direct(&add_nl, "b", "b\n", false, None, None).unwrap();
    assert!(
        !res_add.diff.is_empty(),
        "adding trailing \\n must yield non-empty diff"
    );
    assert_eq!(res_add.first_changed_line, Some(2));
    assert!(res_add.diff.contains("-2 b"));
    assert!(res_add.diff.contains("+2 b"));
    assert_eq!(fs::read_to_string(&add_nl).unwrap(), "a\nb\n");

    // 3. Fix #4: removing a trailing newline at EOF ("a\nb\n" -> "a\nb") produces non-empty diff
    let rm_nl = tmp.path().join("rm_nl.txt");
    fs::write(&rm_nl, "a\nb\n").unwrap();
    let res_rm = edit_direct(&rm_nl, "b\n", "b", false, None, None).unwrap();
    assert!(
        !res_rm.diff.is_empty(),
        "removing trailing \\n must yield non-empty diff"
    );
    assert_eq!(res_rm.first_changed_line, Some(2));
    assert!(res_rm.diff.contains("-2 b"));
    assert!(res_rm.diff.contains("+2 b"));
    assert_eq!(fs::read_to_string(&rm_nl).unwrap(), "a\nb");

    // 4. >1200 lines diff truncation (also exercises >MAX_LCS_CELLS fallback when replacing 1500 lines)
    let many_lines = tmp.path().join("many_lines.txt");
    let old_block: String = (1..=1500).map(|i| format!("old-{i}\n")).collect();
    let new_block: String = (1..=1500).map(|i| format!("new-{i}\n")).collect();
    fs::write(&many_lines, &old_block).unwrap();
    let res_lines = edit_direct(&many_lines, &old_block, &new_block, true, None, None).unwrap();
    assert_eq!(res_lines.first_changed_line, Some(1));
    let diff_lines: Vec<&str> = res_lines.diff.split('\n').collect();
    // 1200 kept lines + 1 truncation footer line
    assert_eq!(diff_lines.len(), 1201);
    assert!(
        diff_lines
            .last()
            .unwrap()
            .starts_with("[diff truncated — "),
        "got footer: {}",
        diff_lines.last().unwrap()
    );
    assert!(diff_lines.last().unwrap().ends_with(" more lines]"));

    // 5. >256 KiB UTF-16 truncation: multi-line cut at newline boundary
    let wide_multi = tmp.path().join("wide_multi.txt");
    let chunk_line = "x".repeat(4000);
    let old_multi: String = (0..80).map(|i| format!("o{i:02}-{chunk_line}\n")).collect();
    let new_multi: String = (0..80).map(|i| format!("n{i:02}-{chunk_line}\n")).collect();
    fs::write(&wide_multi, &old_multi).unwrap();
    let res_multi = edit_direct(&wide_multi, &old_multi, &new_multi, true, None, None).unwrap();
    assert!(res_multi.diff.contains("[diff truncated — "));
    assert!(res_multi.diff.ends_with(" more lines]"));
    let body_before_footer = res_multi
        .diff
        .rsplit_once('\n')
        .map(|(b, _)| b)
        .unwrap_or("");
    let utf16_units: usize = body_before_footer.chars().map(char::len_utf16).sum();
    assert!(utf16_units <= 256 * 1024);

    // 6. >256 KiB UTF-16 truncation: single huge line with surrogate-pair emoji (2 UTF-16 units each)
    let huge_single = tmp.path().join("huge_single.txt");
    // 150_000 emoji = 300_000 UTF-16 code units (> 256 KiB = 262_144)
    let old_single = "😀".repeat(150_000);
    let new_single = "🚀".repeat(150_000);
    fs::write(&huge_single, &old_single).unwrap();
    let res_single = edit_direct(&huge_single, &old_single, &new_single, true, None, None).unwrap();
    assert!(
        res_single.diff.contains("[diff truncated — line too long"),
        "expected mid-line truncation marker, got tail: {:?}",
        &res_single.diff[res_single.diff.len().saturating_sub(80)..]
    );
    let body_before = res_single
        .diff
        .rsplit_once('\n')
        .map(|(b, _)| b)
        .unwrap_or("");
    let single_utf16: usize = body_before.chars().map(char::len_utf16).sum();
    assert!(single_utf16 <= 256 * 1024);
    assert!(single_utf16 > 250 * 1024);
}

// ---------------------------------------------------------------------------
// RS-ET-07: is_shuvix_md detection, flip, `shuvix :` whitespace (Fix #5), 500-line / 64 KiB cap
// ---------------------------------------------------------------------------

#[test]
fn rs_et_07_is_shuvix_md_detection_flip_whitespace_and_limits() {
    let tmp = TempDir::new("rs-et-07");

    // 1. Plain markdown -> false, then add `shuvix : agent v1` (Fix #5 whitespace before colon) -> flips true
    let md = tmp.path().join("note.md");
    fs::write(&md, "# Plain\n\nBody.\n").unwrap();
    let r_plain = edit_direct(&md, "Body.", "Updated.", true, None, None).unwrap();
    assert!(!r_plain.is_shuvix_md);

    let r_to_shuvix = edit_direct(
        &md,
        "# Plain",
        "---\nshuvix : agent v1\nname: demo\n---\n# Plain",
        false,
        None,
        None,
    )
    .unwrap();
    assert!(r_to_shuvix.is_shuvix_md);

    // 2. Tab before colon (`shuvix\t:`) and BOM + leading blank lines -> true
    let md_tab = tmp.path().join("tab.md");
    fs::write(&md_tab, "\u{feff}\n\n---\nshuvix\t: policy v1\n---\nhello\n").unwrap();
    let r_tab = edit_direct(&md_tab, "hello", "world", true, None, None).unwrap();
    assert!(r_tab.is_shuvix_md);

    // 3. `shuvix-tools:` marker -> true; removing it flips back to false
    let md_flip = tmp.path().join("flip.md");
    fs::write(&md_flip, "---\nshuvix-tools: [read]\n---\nbody\n").unwrap();
    let r_has = edit_direct(&md_flip, "body", "body2", true, None, None).unwrap();
    assert!(r_has.is_shuvix_md);
    let r_removed = edit_direct(&md_flip, "shuvix-tools: [read]", "title: plain", false, None, None)
        .unwrap();
    assert!(!r_removed.is_shuvix_md);

    // 4. Unclosed frontmatter (<= 500 lines) -> false
    let md_unclosed = tmp.path().join("unclosed.md");
    fs::write(&md_unclosed, "---\nshuvix: agent v1\nno closing fence\n").unwrap();
    let r_unclosed = edit_direct(&md_unclosed, "no closing fence", "still open", true, None, None)
        .unwrap();
    assert!(!r_unclosed.is_shuvix_md);

    // 5. Huge frontmatter (> 500 lines without closing `---` yet) -> conservatively true
    let md_500 = tmp.path().join("huge_500.md");
    let mut big_fm = String::from("---\n");
    for i in 0..505 {
        big_fm.push_str(&format!("k{i}: v{i}\n"));
    }
    big_fm.push_str("---\nbody\n");
    fs::write(&md_500, &big_fm).unwrap();
    let r_500 = edit_direct(&md_500, "body", "body2", true, None, None).unwrap();
    assert!(r_500.is_shuvix_md);

    // 6. Huge frontmatter (> 64 KiB within < 500 lines) -> conservatively true
    let md_64k = tmp.path().join("huge_64k.md");
    let mut wide_fm = String::from("---\n");
    let val = "a".repeat(2000);
    for i in 0..40 {
        wide_fm.push_str(&format!("k{i}: {val}\n"));
    }
    wide_fm.push_str("---\nbody\n");
    fs::write(&md_64k, &wide_fm).unwrap();
    let r_64k = edit_direct(&md_64k, "body", "body2", true, None, None).unwrap();
    assert!(r_64k.is_shuvix_md);
}

// ---------------------------------------------------------------------------
// RS-ET-08: CANCELLED & shuvix://tool-result/... URI resolution
// ---------------------------------------------------------------------------

#[test]
fn rs_et_08_cancelled_and_tool_result_uri_resolution() {
    let tmp = TempDir::new("rs-et-08");

    // 1. Pre-cancelled AtomicBool -> CANCELLED immediately without touching disk
    let f = tmp.path().join("cancel.txt");
    fs::write(&f, "before\n").unwrap();
    let cancel = AtomicBool::new(true);
    let err = handle_edit_text(
        EditTextParams {
            path: f.to_string_lossy().into_owned(),
            old_text: "before".into(),
            new_text: "after".into(),
            dry_run: false,
            expected_sha256: None,
            context_lines: None,
        },
        &cancel,
    )
    .unwrap_err();
    assert_eq!(err.code, "CANCELLED");
    assert_eq!(fs::read_to_string(&f).unwrap(), "before\n");

    // 2. SEP Cancel frame during/before fs.edit_text leaves server healthy for subsequent calls
    let mut sep = InProcessSepClient::start();
    let big = tmp.path().join("big.txt");
    let big_content = "alpha line\n".repeat(50_000) + "TARGET_NEEDLE\n";
    fs::write(&big, &big_content).unwrap();
    let sid = sep.send_req(
        "fs.edit_text",
        json!({
            "path": big.to_string_lossy(),
            "old_text": "TARGET_NEEDLE",
            "new_text": "REPLACED_NEEDLE",
            "dry_run": true
        }),
        Vec::new(),
    );
    sep.send_cancel(sid);
    let reply = sep.read_next_frame();
    assert_eq!(reply.stream_id, sid);
    if reply.kind == FrameKind::ResErr {
        let meta: Value = serde_json::from_slice(&reply.meta).unwrap();
        assert_eq!(meta["error"]["code"], json!("CANCELLED"));
    } else {
        assert_eq!(reply.kind, FrameKind::ResOk);
    }
    // Subsequent request on same connection still succeeds
    let (health, _) = sep.req_ok(
        "fs.stat",
        json!({ "path": f.to_string_lossy() }),
        Vec::new(),
    );
    assert_eq!(health["exists"], json!(true));

    // 3. shuvix://tool-result/<session>/<file> resolved inside execd via SHUVIX_TOOL_RESULTS_DIR
    let tr_root = tmp.path().join("tool_results");
    let tr_sess = tr_root.join("sess-42");
    fs::create_dir_all(&tr_sess).unwrap();
    let tr_file = tr_sess.join("output.log");
    fs::write(&tr_file, "status=pending\ncount=1\n").unwrap();

    let (mut execd, _) = ExecdSession::spawn(Some(tr_root.to_str().unwrap()));
    let uri = "shuvix://tool-result/sess-42/output.log";

    let (tr_preview, _) = execd.req_ok(
        "fs.edit_text",
        json!({
            "path": uri,
            "old_text": "status=pending",
            "new_text": "status=done",
            "dry_run": true
        }),
        Vec::new(),
    );
    assert_eq!(tr_preview["applied"], json!(false));
    assert_eq!(fs::read_to_string(&tr_file).unwrap(), "status=pending\ncount=1\n");

    let (tr_apply, _) = execd.req_ok(
        "fs.edit_text",
        json!({
            "path": uri,
            "old_text": "status=pending",
            "new_text": "status=done",
            "dry_run": false,
            "expected_sha256": tr_preview["content_sha256"]
        }),
        Vec::new(),
    );
    assert_eq!(tr_apply["applied"], json!(true));
    assert_eq!(fs::read_to_string(&tr_file).unwrap(), "status=done\ncount=1\n");

    // 4. Traversal in shuvix://tool-result URI is rejected with EINVAL
    let (bad_code, _) = execd.req_err(
        "fs.edit_text",
        json!({
            "path": "shuvix://tool-result/sess-42/../../escape.txt",
            "old_text": "a",
            "new_text": "b",
            "dry_run": true
        }),
        Vec::new(),
    );
    assert_eq!(bad_code, "EINVAL");
}
