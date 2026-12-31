#![cfg(all(unix, not(target_os = "ios")))]

use serde_json::{json, Value};
use shuvix_execd::protocol::{read_frame, write_frame, Frame, FrameKind, DEFAULT_MAX_FRAME_BYTES};
use std::fs;
use std::process::{Child, Command, Stdio};
use std::sync::mpsc::{self, Receiver};
use std::time::Duration;
use tempfile::TempDir;

struct Session {
    root: TempDir,
    child: Child,
    frames: Receiver<Frame>,
    next_id: u32,
}

impl Session {
    fn new() -> Self {
        let root = tempfile::Builder::new()
            .prefix("execd standalone ")
            .tempdir()
            .unwrap();
        let bin = root.path().join("shuvix-execd");
        fs::copy(env!("CARGO_BIN_EXE_shuvix-execd"), &bin).unwrap();
        let empty = root.path().join("empty");
        fs::create_dir(&empty).unwrap();
        let mut child = Command::new(bin)
            .arg("--stdio")
            .env("PATH", empty)
            .env_remove("BASH_ENV")
            .env_remove("RIPGREP_CONFIG_PATH")
            .env("TMPDIR", root.path())
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        let mut stdout = child.stdout.take().unwrap();
        let (tx, frames) = mpsc::channel();
        std::thread::spawn(move || {
            while let Some(frame) = read_frame(&mut stdout, DEFAULT_MAX_FRAME_BYTES).unwrap() {
                if tx.send(frame).is_err() {
                    break;
                }
            }
        });
        let mut session = Self {
            root,
            child,
            frames,
            next_id: 1,
        };
        session.request("sys.hello", json!({"protocol_min": 1, "protocol_max": 1}));
        session
    }

    fn request(&mut self, method: &str, params: Value) -> Value {
        let id = self.next_id;
        self.next_id += 1;
        let req = Frame::with_json(
            FrameKind::Req,
            id,
            &json!({"method": method, "params": params}),
            vec![],
        );
        write_frame(self.child.stdin.as_mut().unwrap(), &req).unwrap();
        // A short-lived command may finish before we receive the spawn response.
        let mut result = None;
        let mut exit = None;
        loop {
            let frame = self
                .frames
                .recv_timeout(Duration::from_secs(15))
                .unwrap_or_else(|err| panic!("waiting for {method}: {err}"));
            let meta: Value = serde_json::from_slice(&frame.meta).unwrap();
            match frame.kind {
                FrameKind::ResOk if frame.stream_id == id => {
                    if method != "exec.spawn" {
                        return meta["result"].clone();
                    }
                    result = Some(meta["result"].clone());
                }
                FrameKind::Notify if meta["event"] == "exec.exit" => {
                    exit = Some(meta["params"].clone())
                }
                _ => panic!("unexpected response for {method}: {meta}"),
            }
            if let (Some(result), Some(exit)) = (&result, &exit) {
                assert_eq!(exit["proc_id"], result["proc_id"]);
                return exit.clone();
            }
        }
    }

    fn bash(&mut self, script: &str, clear_env: bool, expected_code: i32) -> String {
        let log = self.root.path().join(format!("{}.log", self.next_id));
        let mut params = json!({
            "argv": ["/bin/bash", "--noprofile", "--norc", "-c", script],
            "cwd": self.root.path(),
            "merge_stderr": true,
            "log_path": log
        });
        if clear_env {
            params["clear_env"] = json!(true);
            params["env"] = json!({"PATH": self.root.path().join("empty")});
        }
        let exit = self.request("exec.spawn", params);
        let output = fs::read_to_string(log).unwrap();
        assert_eq!(exit["exit_code"], expected_code, "{script}: {output}");
        output
    }
}

impl Drop for Session {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

#[test]
fn rg_01_standalone_version_with_explicit_path() {
    let output = Session::new().bash("rg --version", true, 0);
    assert_eq!(output.lines().next(), Some("ripgrep 16.0.0"));
}

#[test]
fn rg_02_pipeline_with_inherited_path() {
    let output = Session::new().bash(
        r"printf 'skip\nneedle 42\n' | rg -n 'needle [0-9]+' | rg -F '42'",
        false,
        0,
    );
    assert_eq!(output, "2:needle 42\n");
}

#[test]
fn rg_03_cwd_exit_codes_and_subsequent_fs_grep() {
    let mut session = Session::new();
    fs::write(session.root.path().join("a b.txt"), "axb\na.b\n").unwrap();
    assert_eq!(
        session.bash("rg -n -F 'a.b' 'a b.txt'", false, 0),
        "2:a.b\n"
    );
    assert_eq!(session.bash("rg missing 'a b.txt'", false, 1), "");
    let diagnostic = session.bash("rg '[' 'a b.txt'", false, 2);
    assert!(diagnostic.contains("regex parse error"), "{diagnostic}");

    let result = session.request(
        "fs.grep",
        json!({
            "cwd": session.root.path(), "target": "a b.txt", "pattern": "a\\.b"
        }),
    );
    let matches = result["matches"].as_array().unwrap();
    assert_eq!(matches.len(), 1);
    assert_eq!(matches[0]["file"], "a b.txt");
    assert_eq!(matches[0]["line"], 2);
}
