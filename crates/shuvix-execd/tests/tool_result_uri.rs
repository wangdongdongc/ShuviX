use serde_json::{json, Value};
use shuvix_execd::protocol::{
    read_frame, write_frame, Frame, FrameKind, DEFAULT_MAX_FRAME_BYTES,
};
use std::fs;
use std::path::PathBuf;
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};

const EXECD_BIN: &str = env!("CARGO_BIN_EXE_shuvix-execd");
static COUNTER: AtomicU64 = AtomicU64::new(0);

struct TempDir(PathBuf);

impl TempDir {
    fn new(prefix: &str) -> Self {
        let seq = COUNTER.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "shuvix-execd-tr-{prefix}-{}-{seq}",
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

    fn read_stream_all(&mut self, params: Value) -> Result<(Vec<u8>, Value), (String, String)> {
        let id = self.send_req("fs.read_stream", params, Vec::new());
        let mut out = Vec::new();
        loop {
            let f = self.read_next_frame();
            if f.stream_id != id {
                continue;
            }
            match f.kind {
                FrameKind::StreamData => {
                    let n = f.body.len() as u32;
                    out.extend_from_slice(&f.body);
                    // replenish credit so large streams never stall
                    let credit = Frame::with_json(
                        FrameKind::Credit,
                        id,
                        &json!({ "bytes": n }),
                        Vec::new(),
                    );
                    let _ = write_frame(&mut self.stdin, &credit);
                }
                FrameKind::StreamEnd => {
                    let meta: Value = serde_json::from_slice(&f.meta).unwrap();
                    if let Some(err) = meta.get("error") {
                        return Err((
                            err["code"].as_str().unwrap_or("").to_string(),
                            err["message"].as_str().unwrap_or("").to_string(),
                        ));
                    }
                    return Ok((out, meta["result"].clone()));
                }
                FrameKind::ResErr => {
                    let meta: Value = serde_json::from_slice(&f.meta).unwrap();
                    return Err((
                        meta["error"]["code"].as_str().unwrap_or("").to_string(),
                        meta["error"]["message"].as_str().unwrap_or("").to_string(),
                    ));
                }
                other => panic!("unexpected frame kind during read_stream: {other:?}"),
            }
        }
    }

    fn wait_exec_exit(&mut self, proc_id: u32) -> Value {
        loop {
            let f = self.read_next_frame();
            if f.kind == FrameKind::Notify {
                let meta: Value = serde_json::from_slice(&f.meta).unwrap();
                if meta["event"] == "exec.exit" && meta["params"]["proc_id"] == proc_id {
                    return meta["params"].clone();
                }
            }
        }
    }
}

impl Drop for ExecdSession {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

#[test]
fn tr_rs_01_sys_hello_tool_results_dir() {
    let default_expected = std::env::temp_dir()
        .join("shuvix-tool-results")
        .to_string_lossy()
        .into_owned();

    // 1. Unset -> <temp_dir>/shuvix-tool-results
    let (_s1, h1) = ExecdSession::spawn(None);
    assert_eq!(h1["tool_results_dir"], default_expected);

    // 2. Absolute path -> exact path returned
    let custom = TempDir::new("custom-root");
    let custom_str = custom.0.to_string_lossy().into_owned();
    let (_s2, h2) = ExecdSession::spawn(Some(&custom_str));
    assert_eq!(h2["tool_results_dir"], custom_str);

    // 3. Relative path -> fallback to default
    let (_s3, h3) = ExecdSession::spawn(Some("relative/tool-results"));
    assert_eq!(h3["tool_results_dir"], default_expected);

    // 4. Blank / whitespace -> fallback to default
    let (_s4, h4) = ExecdSession::spawn(Some("   "));
    assert_eq!(h4["tool_results_dir"], default_expected);
}

#[test]
fn tr_rs_02_fs_ops_in_place_mapping() {
    let root = TempDir::new("fs-ops");
    let (mut sess, _) = ExecdSession::spawn(Some(&root.0.to_string_lossy()));

    let uri = "shuvix://tool-result/sess-a/call-1.log";
    let payload = b"0123456789abcdefghij\nline2\n".to_vec();

    // fs.write_bytes(create_dirs: true)
    let (w_res, _) = sess.req_ok(
        "fs.write_bytes",
        json!({ "path": uri, "create_dirs": true }),
        payload.clone(),
    );
    assert_eq!(w_res["bytes_written"], payload.len());
    let physical = root.0.join("sess-a").join("call-1.log");
    assert_eq!(fs::read(&physical).expect("physical file created"), payload);

    // fs.stat
    let (st, _) = sess.req_ok("fs.stat", json!({ "path": uri }), Vec::new());
    assert_eq!(st["exists"], true);
    assert_eq!(st["is_file"], true);
    assert_eq!(st["size"], payload.len() as u64);
    assert!(st["mtime_ms"].as_f64().unwrap_or(0.0) > 0.0);

    // fs.read_bytes with offset/length
    let (rb_meta, rb_body) = sess.req_ok(
        "fs.read_bytes",
        json!({ "path": uri, "offset": 10, "length": 10 }),
        Vec::new(),
    );
    assert_eq!(rb_meta["bytes_read"], 10);
    assert_eq!(rb_meta["total_size"], payload.len() as u64);
    assert_eq!(rb_meta["eof"], false);
    assert_eq!(rb_body, b"abcdefghij");

    // fs.read_stream
    let (stream_bytes, summary) = sess
        .read_stream_all(json!({ "path": uri, "chunk_size": 4096 }))
        .expect("read_stream succeeds");
    assert_eq!(stream_bytes, payload);
    assert_eq!(summary["total_bytes"], payload.len() as u64);

    // Write a second file and verify fs.readdir
    sess.req_ok(
        "fs.write_bytes",
        json!({ "path": "shuvix://tool-result/sess-a/call-2.txt", "create_dirs": true }),
        b"second".to_vec(),
    );
    let (rd, _) = sess.req_ok(
        "fs.readdir",
        json!({ "path": "shuvix://tool-result/sess-a" }),
        Vec::new(),
    );
    let mut names: Vec<String> = rd["entries"]
        .as_array()
        .unwrap()
        .iter()
        .map(|e| e["name"].as_str().unwrap().to_string())
        .collect();
    names.sort();
    assert_eq!(names, vec!["call-1.log", "call-2.txt"]);

    // fs.remove single file
    sess.req_ok("fs.remove", json!({ "path": uri }), Vec::new());
    assert!(!physical.exists());

    // fs.remove session dir with recursive: true
    sess.req_ok(
        "fs.remove",
        json!({ "path": "shuvix://tool-result/sess-a", "recursive": true }),
        Vec::new(),
    );
    assert!(!root.0.join("sess-a").exists());
}

#[test]
fn tr_rs_03_fs_grep_and_list_files() {
    let root = TempDir::new("grep-list");
    let root_str = root.0.to_string_lossy().into_owned();
    let (mut sess, _) = ExecdSession::spawn(Some(&root_str));

    sess.req_ok(
        "fs.write_bytes",
        json!({ "path": "shuvix://tool-result/sess-g/alpha.log", "create_dirs": true }),
        b"first line\nneedle here\nlast line\n".to_vec(),
    );
    sess.req_ok(
        "fs.write_bytes",
        json!({ "path": "shuvix://tool-result/sess-g/beta.txt", "create_dirs": true }),
        b"another needle\n".to_vec(),
    );

    // Directory grep
    let (g_dir, _) = sess.req_ok(
        "fs.grep",
        json!({ "cwd": "shuvix://tool-result/sess-g", "pattern": "needle" }),
        Vec::new(),
    );
    let mut matched_files: Vec<String> = g_dir["matches"]
        .as_array()
        .unwrap()
        .iter()
        .map(|m| m["file"].as_str().unwrap().to_string())
        .collect();
    matched_files.sort();
    assert_eq!(matched_files, vec!["alpha.log", "beta.txt"]);

    // Single-file target grep
    let (g_target, _) = sess.req_ok(
        "fs.grep",
        json!({
            "cwd": "shuvix://tool-result/sess-g",
            "target": "alpha.log",
            "pattern": "needle"
        }),
        Vec::new(),
    );
    let m_arr = g_target["matches"].as_array().unwrap();
    assert_eq!(m_arr.len(), 1);
    assert_eq!(m_arr[0]["file"], "alpha.log");
    assert_eq!(m_arr[0]["line"], 2);

    // Include filter
    let (g_inc, _) = sess.req_ok(
        "fs.grep",
        json!({
            "cwd": "shuvix://tool-result/sess-g",
            "pattern": "needle",
            "include": "*.log"
        }),
        Vec::new(),
    );
    let inc_files: Vec<&str> = g_inc["matches"]
        .as_array()
        .unwrap()
        .iter()
        .map(|m| m["file"].as_str().unwrap())
        .collect();
    assert_eq!(inc_files, vec!["alpha.log"]);

    // fs.list_files
    let (lf, _) = sess.req_ok(
        "fs.list_files",
        json!({ "cwd": "shuvix://tool-result/sess-g" }),
        Vec::new(),
    );
    let mut listed: Vec<String> = lf["files"]
        .as_array()
        .unwrap()
        .iter()
        .map(|f| f["path"].as_str().unwrap().to_string())
        .collect();
    listed.sort();
    assert_eq!(listed, vec!["alpha.log", "beta.txt"]);

    // Missing target error must not leak physical tool_results_dir
    let (code, msg) = sess.req_err_code(
        "fs.grep",
        json!({
            "cwd": "shuvix://tool-result/sess-g",
            "target": "missing.log",
            "pattern": "needle"
        }),
        Vec::new(),
    );
    assert_eq!(code, "ENOENT");
    assert!(
        !msg.contains(&root_str),
        "error message leaked physical tool_results_dir: {msg}"
    );
}

#[test]
fn tr_rs_04_exec_spawn_with_tool_result_log_path() {
    let root = TempDir::new("exec-log");
    let (mut sess, _) = ExecdSession::spawn(Some(&root.0.to_string_lossy()));

    let log_uri = "shuvix://tool-result/sess-e/task-42.log";
    #[cfg(unix)]
    let argv = vec!["/bin/sh", "-c", "printf 'out-line\\n'; printf 'err-line\\n' >&2"];
    #[cfg(windows)]
    let argv = vec!["cmd", "/C", "echo out-line & echo err-line 1>&2"];

    let (spawn_res, _) = sess.req_ok(
        "exec.spawn",
        json!({
            "argv": argv,
            "cwd": root.0.to_string_lossy(),
            "merge_stderr": true,
            "log_path": log_uri
        }),
        Vec::new(),
    );
    let proc_id = spawn_res["proc_id"].as_u64().unwrap() as u32;

    let exit = sess.wait_exec_exit(proc_id);
    assert_eq!(exit["exit_code"], 0);
    let log_bytes = exit["log_bytes"].as_u64().expect("log_bytes present");
    assert!(log_bytes > 0);

    // Physical file exists in tool_results_dir
    let physical = root.0.join("sess-e").join("task-42.log");
    let disk_bytes = fs::read(&physical).expect("physical log written");
    assert_eq!(disk_bytes.len() as u64, log_bytes);

    // Directly readable back via fs.read_bytes using the URI
    let (rb_meta, rb_body) = sess.req_ok(
        "fs.read_bytes",
        json!({ "path": log_uri, "offset": 0, "length": 4096 }),
        Vec::new(),
    );
    assert_eq!(rb_meta["bytes_read"].as_u64().unwrap(), log_bytes);
    let text = String::from_utf8_lossy(&rb_body);
    assert!(text.contains("out-line"), "missing stdout: {text}");
    assert!(text.contains("err-line"), "missing stderr: {text}");
}

#[test]
fn tr_rs_05_missing_target_semantics() {
    let root = TempDir::new("missing");
    let (mut sess, _) = ExecdSession::spawn(Some(&root.0.to_string_lossy()));

    let missing_file = "shuvix://tool-result/no-sess/no-file.log";
    let missing_dir = "shuvix://tool-result/no-sess";

    // fs.stat -> ResOk { exists: false }
    let (st, _) = sess.req_ok("fs.stat", json!({ "path": missing_file }), Vec::new());
    assert_eq!(st["exists"], false);

    // fs.read_bytes -> ENOENT
    let (c, _) = sess.req_err_code(
        "fs.read_bytes",
        json!({ "path": missing_file, "offset": 0, "length": 100 }),
        Vec::new(),
    );
    assert_eq!(c, "ENOENT");

    // fs.read_stream -> ENOENT
    let err = sess
        .read_stream_all(json!({ "path": missing_file }))
        .expect_err("read_stream on missing must error");
    assert_eq!(err.0, "ENOENT");

    // fs.readdir -> ENOENT
    let (c, _) = sess.req_err_code("fs.readdir", json!({ "path": missing_dir }), Vec::new());
    assert_eq!(c, "ENOENT");

    // fs.remove -> ENOENT
    let (c, _) = sess.req_err_code("fs.remove", json!({ "path": missing_file }), Vec::new());
    assert_eq!(c, "ENOENT");

    // fs.grep -> ENOENT
    let (c, _) = sess.req_err_code(
        "fs.grep",
        json!({ "cwd": missing_dir, "pattern": "x" }),
        Vec::new(),
    );
    assert_eq!(c, "ENOENT");
}

#[test]
fn tr_rs_06_invalid_uris_and_unsupported_kinds_rejected_with_einval() {
    let root = TempDir::new("einval");
    let (mut sess, _) = ExecdSession::spawn(Some(&root.0.to_string_lossy()));

    // Ensure session dir exists for grep target traversal tests
    sess.req_ok(
        "fs.write_bytes",
        json!({ "path": "shuvix://tool-result/s1/ok.log", "create_dirs": true }),
        b"ok".to_vec(),
    );

    let invalid_uris = [
        "shuvix://tool-result/..",
        "shuvix://tool-result/.",
        "shuvix://tool-result/s1/..",
        "shuvix://tool-result/s1/.",
        "shuvix://tool-result/%2e%2e",
        "shuvix://tool-result/s1/%2e%2e",
        "shuvix://tool-result/s1/a%2fb.log",
        "shuvix://tool-result/s1/a%5cb.log",
        "shuvix://tool-result/s1/a\\b.log",
        "shuvix://tool-result/s1/a\0b.log",
        "shuvix://tool-result/s1/a%00b.log",
        "shuvix://tool-result/s1/a.log?q=1",
        "shuvix://tool-result/s1/a.log#frag",
        "shuvix://tool-result/s1//a.log",
        "shuvix://tool-result/s1/%ZZ.log",
        "shuvix://tool-result/s1/%2",
        "shuvix://tool-result/s1/sub/a.log",
        "shuvix://knowledge/project/a.md",
        "shuvix://artifact/a.svg",
        "shuvix://file/123",
        "shuvix://unknown/x",
        "shuvix://",
    ];

    for bad in invalid_uris {
        let (c_stat, _) = sess.req_err_code("fs.stat", json!({ "path": bad }), Vec::new());
        assert_eq!(c_stat, "EINVAL", "fs.stat should reject {bad}");

        let (c_write, _) = sess.req_err_code(
            "fs.write_bytes",
            json!({ "path": bad, "create_dirs": true }),
            b"x".to_vec(),
        );
        assert_eq!(c_write, "EINVAL", "fs.write_bytes should reject {bad}");

        let (c_read, _) = sess.req_err_code(
            "fs.read_bytes",
            json!({ "path": bad, "offset": 0, "length": 10 }),
            Vec::new(),
        );
        assert_eq!(c_read, "EINVAL", "fs.read_bytes should reject {bad}");

        let (c_spawn, _) = sess.req_err_code(
            "exec.spawn",
            json!({
                "argv": ["/bin/sh", "-c", "echo hi"],
                "cwd": root.0.to_string_lossy(),
                "log_path": bad
            }),
            Vec::new(),
        );
        assert_eq!(c_spawn, "EINVAL", "exec.spawn(log_path) should reject {bad}");
    }

    // fs.grep target with .. or absolute path
    for bad_target in ["../escape.log", "/etc/passwd"] {
        let (c, _) = sess.req_err_code(
            "fs.grep",
            json!({
                "cwd": "shuvix://tool-result/s1",
                "target": bad_target,
                "pattern": "ok"
            }),
            Vec::new(),
        );
        assert_eq!(c, "EINVAL", "fs.grep target={bad_target} should be EINVAL");
    }

    // fs.symlink rejects shuvix:// in path or target
    let (c_sym1, _) = sess.req_err_code(
        "fs.symlink",
        json!({
            "target": root.0.join("x").to_string_lossy(),
            "path": "shuvix://tool-result/s1/link.log"
        }),
        Vec::new(),
    );
    assert_eq!(c_sym1, "EINVAL");

    let (c_sym2, _) = sess.req_err_code(
        "fs.symlink",
        json!({
            "target": "shuvix://tool-result/s1/ok.log",
            "path": root.0.join("link.log").to_string_lossy()
        }),
        Vec::new(),
    );
    assert_eq!(c_sym2, "EINVAL");
}

#[test]
fn tr_rs_07_percent_encoded_name_and_case_insensitive_scheme() {
    let root = TempDir::new("pct");
    let (mut sess, _) = ExecdSession::spawn(Some(&root.0.to_string_lossy()));

    let uri = "SHUVIX://Tool-Result/sess-1/hello%20world.log";
    sess.req_ok(
        "fs.write_bytes",
        json!({ "path": uri, "create_dirs": true }),
        b"spaced payload".to_vec(),
    );

    // Physical decoded filename on disk
    let physical = root.0.join("sess-1").join("hello world.log");
    assert_eq!(fs::read(&physical).expect("decoded file exists"), b"spaced payload");

    // Readable back via URI
    let (_, body) = sess.req_ok(
        "fs.read_bytes",
        json!({ "path": uri, "offset": 0, "length": 100 }),
        Vec::new(),
    );
    assert_eq!(body, b"spaced payload");

    // Non-UTF-8 percent sequence (%FF) -> EINVAL
    let (c, _) = sess.req_err_code(
        "fs.stat",
        json!({ "path": "shuvix://tool-result/sess-1/bad%FF.log" }),
        Vec::new(),
    );
    assert_eq!(c, "EINVAL");
}
