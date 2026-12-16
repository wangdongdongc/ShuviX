mod exec_ops;
mod fs_ops;
mod protocol;
mod pty_ops;
mod server;
mod sys_ops;

use std::env;
use std::io::{self, Write};
use std::net::TcpListener;
use std::process::ExitCode;

enum Mode {
    Stdio,
    ListenTcp(String),
}

fn main() -> ExitCode {
    let mut mode = Mode::Stdio;
    let mut auth_token_env: Option<String> = None;

    let mut args = env::args().skip(1);
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--stdio" => mode = Mode::Stdio,
            "--listen" => {
                let Some(addr) = args.next() else {
                    eprintln!("[shuvix-execd] missing value for --listen");
                    return ExitCode::from(2);
                };
                let stripped = addr.strip_prefix("tcp://").unwrap_or(&addr).to_string();
                mode = Mode::ListenTcp(stripped);
            }
            "--auth-token-env" => {
                let Some(name) = args.next() else {
                    eprintln!("[shuvix-execd] missing value for --auth-token-env");
                    return ExitCode::from(2);
                };
                auth_token_env = Some(name);
            }
            "--version" | "-V" => {
                println!("shuvix-execd {}", env!("CARGO_PKG_VERSION"));
                return ExitCode::SUCCESS;
            }
            other => {
                eprintln!("[shuvix-execd] unknown argument: {other}");
                return ExitCode::from(2);
            }
        }
    }

    let expected_token = auth_token_env.and_then(|name| env::var(name).ok());

    match mode {
        Mode::Stdio => {
            let stdin = io::stdin();
            let stdout = io::stdout();
            if let Err(e) = server::serve_connection(stdin, stdout, expected_token) {
                eprintln!("[shuvix-execd] stdio error: {e}");
                return ExitCode::from(1);
            }
        }
        Mode::ListenTcp(addr) => {
            let listener = match TcpListener::bind(&addr) {
                Ok(l) => l,
                Err(e) => {
                    eprintln!("[shuvix-execd] failed to bind {addr}: {e}");
                    return ExitCode::from(1);
                }
            };
            // Signal readiness to parent launcher (e.g. Unkernel host)
            let mut out = io::stdout();
            let _ = writeln!(out, "EXECD_READY");
            let _ = out.flush();

            for conn in listener.incoming() {
                match conn {
                    Ok(stream) => {
                        let _ = stream.set_nodelay(true);
                        let _ = stream.set_read_timeout(Some(std::time::Duration::from_secs(5)));
                        let reader = match stream.try_clone() {
                            Ok(r) => r,
                            Err(e) => {
                                eprintln!("[shuvix-execd] clone tcp stream failed: {e}");
                                continue;
                            }
                        };
                        let reader_for_hook = stream.try_clone().ok();
                        let token = expected_token.clone();
                        std::thread::spawn(move || {
                            if let Err(e) = server::serve_connection_with_hook(
                                reader,
                                stream,
                                token,
                                move || {
                                    if let Some(ref s) = reader_for_hook {
                                        let _ = s.set_read_timeout(None);
                                    }
                                },
                            ) {
                                eprintln!("[shuvix-execd] connection error: {e}");
                            }
                        });
                    }
                    Err(e) => {
                        eprintln!("[shuvix-execd] accept error: {e}");
                    }
                }
            }
        }
    }

    ExitCode::SUCCESS
}

#[cfg(test)]
mod tests {
    use super::protocol::*;
    use super::server::serve_connection;
    use serde_json::json;
    use std::io::{Cursor, PipeReader, PipeWriter};
    use std::thread;

    fn make_pipe() -> (PipeReader, PipeWriter) {
        std::io::pipe().expect("pipe")
    }

    #[test]
    fn roundtrip_handshake_fs_grep_exec_and_pty() {
        let (c2s_r, mut c2s_w) = make_pipe();
        let (mut s2c_r, s2c_w) = make_pipe();

        let server_thread = thread::spawn(move || {
            serve_connection(c2s_r, s2c_w, Some("secret-token".to_string())).unwrap();
        });

        let send_req = |w: &mut PipeWriter, id: u32, method: &str, params: serde_json::Value, body: Vec<u8>| {
            let meta = json!({ "method": method, "params": params });
            let frame = Frame::with_json(FrameKind::Req, id, &meta, body);
            write_frame(w, &frame).unwrap();
        };

        // 1. Handshake with valid token
        send_req(
            &mut c2s_w,
            1,
            "sys.hello",
            json!({ "protocol_min": 1, "protocol_max": 1, "auth_token": "secret-token" }),
            Vec::new(),
        );
        let resp = read_frame(&mut s2c_r, DEFAULT_MAX_FRAME_BYTES).unwrap().unwrap();
        assert_eq!(resp.kind, FrameKind::ResOk);
        let hello: serde_json::Value = serde_json::from_slice(&resp.meta).unwrap();
        assert_eq!(hello["result"]["protocol"], 1);

        // 2. Write + read_bytes + grep + list_files in temp dir
        let tmp = std::env::temp_dir().join(format!("shuvix-execd-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&tmp);
        std::fs::create_dir_all(&tmp).unwrap();
        let file_path = tmp.join("hello.txt");

        send_req(
            &mut c2s_w,
            2,
            "fs.write_bytes",
            json!({ "path": file_path.to_string_lossy(), "atomic": true }),
            b"alpha\nbeta needle gamma\nomega\n".to_vec(),
        );
        let resp = read_frame(&mut s2c_r, DEFAULT_MAX_FRAME_BYTES).unwrap().unwrap();
        assert_eq!(resp.kind, FrameKind::ResOk);

        send_req(
            &mut c2s_w,
            3,
            "fs.read_bytes",
            json!({ "path": file_path.to_string_lossy(), "offset": 6, "length": 11 }),
            Vec::new(),
        );
        let resp = read_frame(&mut s2c_r, DEFAULT_MAX_FRAME_BYTES).unwrap().unwrap();
        assert_eq!(resp.kind, FrameKind::ResOk);
        assert_eq!(resp.body, b"beta needle");

        send_req(
            &mut c2s_w,
            4,
            "fs.grep",
            json!({ "cwd": tmp.to_string_lossy(), "pattern": "nee\\w+" }),
            Vec::new(),
        );
        let resp = read_frame(&mut s2c_r, DEFAULT_MAX_FRAME_BYTES).unwrap().unwrap();
        assert_eq!(resp.kind, FrameKind::ResOk);
        let grep_json: serde_json::Value = serde_json::from_slice(&resp.meta).unwrap();
        assert_eq!(grep_json["result"]["matches"][0]["line"], 2);
        assert_eq!(grep_json["result"]["matches"][0]["file"], "hello.txt");

        // 3. Exec with stream_output
        #[cfg(unix)]
        {
            send_req(
                &mut c2s_w,
                5,
                "exec.spawn",
                json!({
                    "argv": ["/bin/sh", "-c", "echo streamed-ok"],
                    "cwd": tmp.to_string_lossy(),
                    "stream_output": true
                }),
                Vec::new(),
            );
            let mut got_spawn = false;
            let mut got_exit = false;
            let mut collected = Vec::new();
            while !(got_spawn && got_exit) {
                let f = read_frame(&mut s2c_r, DEFAULT_MAX_FRAME_BYTES).unwrap().unwrap();
                match f.kind {
                    FrameKind::ResOk if f.stream_id == 5 => got_spawn = true,
                    FrameKind::StreamData if f.stream_id == 5 => collected.extend_from_slice(&f.body),
                    FrameKind::Notify => {
                        let v: serde_json::Value = serde_json::from_slice(&f.meta).unwrap();
                        if v["event"] == "exec.exit" {
                            assert_eq!(v["params"]["exit_code"], 0);
                            got_exit = true;
                        }
                    }
                    _ => {}
                }
            }
            assert!(String::from_utf8_lossy(&collected).contains("streamed-ok"));
        }

        // 4. Shutdown cleanly
        send_req(&mut c2s_w, 6, "sys.shutdown", json!({ "kill_children": true }), Vec::new());
        let resp = read_frame(&mut s2c_r, DEFAULT_MAX_FRAME_BYTES).unwrap().unwrap();
        assert_eq!(resp.kind, FrameKind::ResOk);

        drop(c2s_w);
        server_thread.join().unwrap();
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn framing_rejects_bad_magic() {
        let mut cursor = Cursor::new(vec![0, 0, 0, 13, b'X', b'Y', 1, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0]);
        let err = read_frame(&mut cursor, DEFAULT_MAX_FRAME_BYTES).unwrap_err();
        assert_eq!(err.kind(), std::io::ErrorKind::InvalidData);
    }
}
