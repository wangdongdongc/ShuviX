use shuvix_execd::{crypto, server};

use std::env;
use std::fs;
use std::io::{self, Read, Write};
use std::net::TcpListener;
#[cfg(unix)]
use std::os::unix::fs::PermissionsExt;
#[cfg(unix)]
use std::os::unix::net::UnixListener;
use std::path::Path;
use std::process::ExitCode;
use std::time::Duration;
use zeroize::Zeroize;

enum Mode {
    Stdio,
    ListenTcp(String),
    ListenUnix(String),
}

fn serve_stream<R, W, F>(
    reader: R,
    writer: W,
    psk: Option<[u8; crypto::PSK_LEN]>,
    token: Option<String>,
    on_authed: F,
) where
    R: Read + Send + 'static,
    W: Write + Send + 'static,
    F: FnMut() + Send + 'static,
{
    std::thread::spawn(move || {
        let res = if let Some(mut key) = psk {
            let hs = crypto::server_handshake(reader, writer, &key);
            key.zeroize();
            match hs {
                Ok((enc_r, enc_w)) => {
                    server::serve_connection_with_hook(enc_r, enc_w, token, on_authed)
                }
                Err(e) => Err(e),
            }
        } else {
            server::serve_connection_with_hook(reader, writer, token, on_authed)
        };
        if let Err(e) = res {
            eprintln!("[shuvix-execd] connection error: {e}");
        }
    });
}

fn main() -> ExitCode {
    // Prevent same-UID child processes (e.g. bash inside Unkernel) from inspecting execd memory via /proc/<pid>/mem or ptrace.
    #[cfg(target_os = "linux")]
    unsafe {
        libc::prctl(libc::PR_SET_DUMPABLE, 0, 0, 0, 0);
    }

    // Dispatch before parsing SEP flags or reading authentication material.
    #[cfg(not(target_os = "ios"))]
    if env::args_os().next().is_some_and(|arg| {
        let name = Path::new(&arg).file_name().and_then(|s| s.to_str());
        name == Some("rg") || (cfg!(windows) && name.is_some_and(|s| s.eq_ignore_ascii_case("rg.exe")))
    }) {
        return shuvix_ripgrep_cli::main();
    }

    let mut mode = Mode::Stdio;
    let mut auth_token_env: Option<String> = None;
    let mut psk_env: Option<String> = None;
    let mut psk_file: Option<String> = None;
    let mut psk_stdin_line = false;
    let mut unix_mode: Option<u32> = None;

    let mut args = env::args().skip(1);
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--stdio" => mode = Mode::Stdio,
            "--listen" => {
                let Some(addr) = args.next() else {
                    eprintln!("[shuvix-execd] missing value for --listen");
                    return ExitCode::from(2);
                };
                if let Some(path) = addr.strip_prefix("unix://") {
                    if path.trim().is_empty() {
                        eprintln!("[shuvix-execd] empty unix socket path for --listen");
                        return ExitCode::from(2);
                    }
                    mode = Mode::ListenUnix(path.to_string());
                } else {
                    let stripped = addr.strip_prefix("tcp://").unwrap_or(&addr).to_string();
                    mode = Mode::ListenTcp(stripped);
                }
            }
            "--unix-mode" => {
                let Some(raw) = args.next() else {
                    eprintln!("[shuvix-execd] missing value for --unix-mode");
                    return ExitCode::from(2);
                };
                match u32::from_str_radix(raw.trim_start_matches("0o"), 8) {
                    Ok(m) if m <= 0o777 => unix_mode = Some(m),
                    _ => {
                        eprintln!("[shuvix-execd] invalid octal mode for --unix-mode: {raw}");
                        return ExitCode::from(2);
                    }
                }
            }
            "--auth-token-env" => {
                let Some(name) = args.next() else {
                    eprintln!("[shuvix-execd] missing value for --auth-token-env");
                    return ExitCode::from(2);
                };
                auth_token_env = Some(name);
            }
            "--psk-env" => {
                let Some(name) = args.next() else {
                    eprintln!("[shuvix-execd] missing value for --psk-env");
                    return ExitCode::from(2);
                };
                psk_env = Some(name);
            }
            "--psk-file" => {
                let Some(path) = args.next() else {
                    eprintln!("[shuvix-execd] missing value for --psk-file");
                    return ExitCode::from(2);
                };
                psk_file = Some(path);
            }
            "--psk-stdin-line" => {
                psk_stdin_line = true;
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

    if psk_env.is_some() && psk_file.is_some() {
        eprintln!("[shuvix-execd] cannot specify both --psk-env and --psk-file");
        return ExitCode::from(2);
    }

    // Read secrets before spawning any threads, and immediately scrub them from process env
    // so spawned bash/pty child processes never inherit them.
    let expected_token = auth_token_env.and_then(|name| {
        let val = env::var(&name).ok();
        env::remove_var(&name);
        val
    });

    let mut psk: Option<[u8; crypto::PSK_LEN]> = None;
    if let Some(name) = psk_env {
        let mut raw = match env::var(&name) {
            Ok(v) => v,
            Err(_) => {
                eprintln!("[shuvix-execd] missing env var for --psk-env: {name}");
                return ExitCode::from(2);
            }
        };
        env::remove_var(&name);
        let parsed = crypto::parse_psk_hex(&raw);
        raw.zeroize();
        match parsed {
            Ok(k) => psk = Some(k),
            Err(e) => {
                eprintln!("[shuvix-execd] invalid PSK in {name}: {e}");
                return ExitCode::from(2);
            }
        }
    } else if let Some(path) = psk_file {
        let mut raw = match fs::read_to_string(&path) {
            Ok(v) => v,
            Err(e) => {
                eprintln!("[shuvix-execd] failed to read --psk-file {path}: {e}");
                return ExitCode::from(2);
            }
        };
        let parsed = crypto::parse_psk_hex(raw.trim());
        raw.zeroize();
        match parsed {
            Ok(k) => psk = Some(k),
            Err(e) => {
                eprintln!("[shuvix-execd] invalid PSK in {path}: {e}");
                return ExitCode::from(2);
            }
        }
    }

    #[cfg(not(target_os = "ios"))]
    let _rg_dir = shuvix_execd::rg_path::install()
        .inspect_err(|e| eprintln!("[shuvix-execd] embedded rg unavailable: {e}"));

    match mode {
        Mode::Stdio => {
            let mut stdin = io::stdin();
            let stdout = io::stdout();
            if psk_stdin_line {
                match shuvix_execd::read_psk_line(&mut stdin) {
                    Ok(k) => psk = Some(k),
                    Err(e) => {
                        eprintln!("[shuvix-execd] {e}");
                        return ExitCode::from(2);
                    }
                }
            }
            let res = if let Some(ref mut key) = psk {
                match crypto::server_handshake(stdin, stdout, key) {
                    Ok((enc_r, enc_w)) => {
                        key.zeroize();
                        server::serve_connection(enc_r, enc_w, expected_token)
                    }
                    Err(e) => {
                        key.zeroize();
                        Err(e)
                    }
                }
            } else {
                server::serve_connection(stdin, stdout, expected_token)
            };
            if let Err(e) = res {
                eprintln!("[shuvix-execd] stdio error: {e}");
                return ExitCode::from(1);
            }
        }
        Mode::ListenTcp(addr) => {
            if psk_stdin_line {
                eprintln!("[shuvix-execd] --psk-stdin-line is only supported with --stdio");
                return ExitCode::from(2);
            }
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
                        let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
                        let reader = match stream.try_clone() {
                            Ok(r) => r,
                            Err(e) => {
                                eprintln!("[shuvix-execd] clone tcp stream failed: {e}");
                                continue;
                            }
                        };
                        let reader_for_hook = stream.try_clone().ok();
                        serve_stream(reader, stream, psk, expected_token.clone(), move || {
                            if let Some(ref s) = reader_for_hook {
                                let _ = s.set_read_timeout(None);
                            }
                        });
                    }
                    Err(e) => {
                        eprintln!("[shuvix-execd] accept error: {e}");
                    }
                }
            }
        }
        Mode::ListenUnix(sock_path) => {
            if psk_stdin_line {
                eprintln!("[shuvix-execd] --psk-stdin-line is only supported with --stdio");
                return ExitCode::from(2);
            }
            #[cfg(not(unix))]
            {
                let _ = (sock_path, unix_mode);
                eprintln!("[shuvix-execd] --listen unix:// is only supported on Unix platforms");
                return ExitCode::from(2);
            }
            #[cfg(unix)]
            {
                let path = Path::new(&sock_path);
                if let Some(parent) = path.parent() {
                    if !parent.as_os_str().is_empty() {
                        if let Err(e) = fs::create_dir_all(parent) {
                            eprintln!(
                                "[shuvix-execd] failed to create parent dir for {sock_path}: {e}"
                            );
                            return ExitCode::from(1);
                        }
                    }
                }
                if path.exists() {
                    if let Err(e) = fs::remove_file(path) {
                        eprintln!(
                            "[shuvix-execd] failed to remove stale unix socket {sock_path}: {e}"
                        );
                        return ExitCode::from(1);
                    }
                }
                let listener = match UnixListener::bind(path) {
                    Ok(l) => l,
                    Err(e) => {
                        eprintln!("[shuvix-execd] failed to bind unix://{sock_path}: {e}");
                        return ExitCode::from(1);
                    }
                };
                if let Some(mode_bits) = unix_mode {
                    if let Err(e) = fs::set_permissions(path, fs::Permissions::from_mode(mode_bits))
                    {
                        eprintln!(
                            "[shuvix-execd] failed to chmod {sock_path} to {:o}: {e}",
                            mode_bits
                        );
                        return ExitCode::from(1);
                    }
                }
                let mut out = io::stdout();
                let _ = writeln!(out, "EXECD_READY");
                let _ = out.flush();

                for conn in listener.incoming() {
                    match conn {
                        Ok(stream) => {
                            let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
                            let reader = match stream.try_clone() {
                                Ok(r) => r,
                                Err(e) => {
                                    eprintln!("[shuvix-execd] clone unix stream failed: {e}");
                                    continue;
                                }
                            };
                            let reader_for_hook = stream.try_clone().ok();
                            serve_stream(reader, stream, psk, expected_token.clone(), move || {
                                if let Some(ref s) = reader_for_hook {
                                    let _ = s.set_read_timeout(None);
                                }
                            });
                        }
                        Err(e) => {
                            eprintln!("[shuvix-execd] unix accept error: {e}");
                        }
                    }
                }
            }
        }
    }

    ExitCode::SUCCESS
}

#[cfg(test)]
mod tests {
    use super::server::serve_connection;
    use shuvix_execd::protocol::*;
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

    #[test]
    fn execd_ssh_06_wire_dispatch_for_ssh_methods() {
        let (c2s_r, mut c2s_w) = make_pipe();
        let (mut s2c_r, s2c_w) = make_pipe();

        let server_thread = thread::spawn(move || {
            serve_connection(c2s_r, s2c_w, None).unwrap();
        });

        let send_req = |w: &mut PipeWriter, id: u32, method: &str, params: serde_json::Value| {
            let meta = json!({ "method": method, "params": params });
            let frame = Frame::with_json(FrameKind::Req, id, &meta, Vec::new());
            write_frame(w, &frame).unwrap();
        };

        // 1. Handshake
        send_req(
            &mut c2s_w,
            1,
            "sys.hello",
            json!({ "protocol_min": 1, "protocol_max": 1 }),
        );
        let resp = read_frame(&mut s2c_r, DEFAULT_MAX_FRAME_BYTES).unwrap().unwrap();
        assert_eq!(resp.kind, FrameKind::ResOk);

        // 2. ssh.disconnect -> ResOk { was_connected: false, closed: [] }
        send_req(
            &mut c2s_w,
            2,
            "ssh.disconnect",
            json!({ "session_id": "wire-s1", "alias": "prod" }),
        );
        let resp = read_frame(&mut s2c_r, DEFAULT_MAX_FRAME_BYTES).unwrap().unwrap();
        assert_eq!(resp.kind, FrameKind::ResOk);
        assert_eq!(resp.stream_id, 2);
        let v: serde_json::Value = serde_json::from_slice(&resp.meta).unwrap();
        assert_eq!(v["result"]["was_connected"], false);
        assert_eq!(v["result"]["closed"], json!([]));

        // 3. ssh.test with empty hops -> ResOk { success: false, error: ... }
        send_req(&mut c2s_w, 3, "ssh.test", json!({ "hops": [] }));
        let resp = read_frame(&mut s2c_r, DEFAULT_MAX_FRAME_BYTES).unwrap().unwrap();
        assert_eq!(resp.kind, FrameKind::ResOk);
        assert_eq!(resp.stream_id, 3);
        let v: serde_json::Value = serde_json::from_slice(&resp.meta).unwrap();
        assert_eq!(v["result"]["success"], false);
        assert!(v["result"]["error"]
            .as_str()
            .unwrap_or("")
            .contains("At least one SSH hop is required"));

        // 4. ssh.exec with malformed params -> ResErr(EINVAL)
        send_req(&mut c2s_w, 4, "ssh.exec", json!({ "bad": true }));
        let resp = read_frame(&mut s2c_r, DEFAULT_MAX_FRAME_BYTES).unwrap().unwrap();
        assert_eq!(resp.kind, FrameKind::ResErr);
        assert_eq!(resp.stream_id, 4);
        let v: serde_json::Value = serde_json::from_slice(&resp.meta).unwrap();
        assert_eq!(v["error"]["code"], "EINVAL");

        // 5. ssh.unknown -> ResErr(UNSUPPORTED)
        send_req(&mut c2s_w, 5, "ssh.unknown", json!({}));
        let resp = read_frame(&mut s2c_r, DEFAULT_MAX_FRAME_BYTES).unwrap().unwrap();
        assert_eq!(resp.kind, FrameKind::ResErr);
        assert_eq!(resp.stream_id, 5);
        let v: serde_json::Value = serde_json::from_slice(&resp.meta).unwrap();
        assert_eq!(v["error"]["code"], "UNSUPPORTED");

        // 6. Shutdown cleanly
        send_req(
            &mut c2s_w,
            6,
            "sys.shutdown",
            json!({ "kill_children": true }),
        );
        let resp = read_frame(&mut s2c_r, DEFAULT_MAX_FRAME_BYTES).unwrap().unwrap();
        assert_eq!(resp.kind, FrameKind::ResOk);

        drop(c2s_w);
        server_thread.join().unwrap();
    }

    // RS-RPC-01: Full SEP RPC (sys.hello + fs.stat + sys.shutdown) over encrypted serve_connection pipe
    #[test]
    fn rs_rpc_01_encrypted_serve_connection_roundtrip() {
        let psk = super::crypto::parse_psk_hex(
            "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
        )
        .unwrap();
        let (c2s_r, c2s_w) = make_pipe();
        let (s2c_r, s2c_w) = make_pipe();

        let server_thread = thread::spawn(move || {
            let (enc_r, enc_w) = super::crypto::server_handshake(c2s_r, s2c_w, &psk).unwrap();
            serve_connection(enc_r, enc_w, None).unwrap();
        });

        let (mut enc_r, mut enc_w) = super::crypto::client_handshake(s2c_r, c2s_w, &psk).unwrap();

        let send_req =
            |w: &mut super::crypto::EncryptedWriter<PipeWriter>,
             id: u32,
             method: &str,
             params: serde_json::Value| {
                let meta = json!({ "method": method, "params": params });
                let frame = Frame::with_json(FrameKind::Req, id, &meta, Vec::new());
                write_frame(w, &frame).unwrap();
            };

        // 1. sys.hello
        send_req(
            &mut enc_w,
            1,
            "sys.hello",
            json!({ "protocol_min": 1, "protocol_max": 1 }),
        );
        let resp = read_frame(&mut enc_r, DEFAULT_MAX_FRAME_BYTES)
            .unwrap()
            .unwrap();
        assert_eq!(resp.kind, FrameKind::ResOk);
        let hello: serde_json::Value = serde_json::from_slice(&resp.meta).unwrap();
        assert_eq!(hello["result"]["protocol"], 1);

        // 2. fs.stat on temp dir
        let tmp = std::env::temp_dir();
        send_req(
            &mut enc_w,
            2,
            "fs.stat",
            json!({ "path": tmp.to_string_lossy() }),
        );
        let resp = read_frame(&mut enc_r, DEFAULT_MAX_FRAME_BYTES)
            .unwrap()
            .unwrap();
        assert_eq!(resp.kind, FrameKind::ResOk);
        let stat: serde_json::Value = serde_json::from_slice(&resp.meta).unwrap();
        assert_eq!(stat["result"]["exists"], true);
        assert_eq!(stat["result"]["is_dir"], true);

        // 3. sys.shutdown
        send_req(
            &mut enc_w,
            3,
            "sys.shutdown",
            json!({ "kill_children": true }),
        );
        let resp = read_frame(&mut enc_r, DEFAULT_MAX_FRAME_BYTES)
            .unwrap()
            .unwrap();
        assert_eq!(resp.kind, FrameKind::ResOk);

        enc_w.send_close().unwrap();
        drop(enc_w);
        server_thread.join().unwrap();
    }

    // RS-CLI-01: read_psk_line_from_stdin valid LF/CRLF, trailing bytes preserved, empty EOF, invalid UTF-8, overlong line
    #[test]
    fn rs_cli_01_read_psk_line_from_stdin() {
        let hex = "deadbeef00112233445566778899aabbccddeeff0123456789abcdef00112233";
        let expected = super::crypto::parse_psk_hex(hex).unwrap();

        // Valid LF
        let mut lf = Cursor::new(format!("{hex}\n").into_bytes());
        assert_eq!(super::read_psk_line_from_stdin(&mut lf).unwrap(), expected);

        // Valid CRLF
        let mut crlf = Cursor::new(format!("{hex}\r\n").into_bytes());
        assert_eq!(super::read_psk_line_from_stdin(&mut crlf).unwrap(), expected);

        // Valid LF with trailing handshake bytes left unread
        let mut with_tail = format!("{hex}\n").into_bytes();
        with_tail.extend_from_slice(super::crypto::MAGIC);
        let mut cursor = Cursor::new(with_tail);
        assert_eq!(super::read_psk_line_from_stdin(&mut cursor).unwrap(), expected);
        let mut remaining = Vec::new();
        std::io::Read::read_to_end(&mut cursor, &mut remaining).unwrap();
        assert_eq!(remaining, super::crypto::MAGIC);

        // Empty EOF
        let mut empty = Cursor::new(Vec::<u8>::new());
        assert!(super::read_psk_line_from_stdin(&mut empty).is_err());

        // Invalid UTF-8
        let mut bad_utf8 = Cursor::new(vec![0xff, 0xfe, 0xfd, b'\n']);
        let err = super::read_psk_line_from_stdin(&mut bad_utf8).unwrap_err();
        assert!(err.contains("UTF-8"), "unexpected error: {err}");

        // Overlong line (> PSK_LEN * 2 + 8)
        let mut overlong = Cursor::new(format!("{}\n", "a".repeat(100)).into_bytes());
        let err = super::read_psk_line_from_stdin(&mut overlong).unwrap_err();
        assert!(err.contains("too long"), "unexpected error: {err}");
    }
}
