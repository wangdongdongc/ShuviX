use aes_gcm::aead::{Aead, KeyInit, Payload};
use aes_gcm::{Aes256Gcm, Nonce};
use hkdf::Hkdf;
use hmac::{Hmac, Mac};
use p256::ecdh::EphemeralSecret;
use p256::elliptic_curve::sec1::ToEncodedPoint;
use p256::PublicKey;
use rand::rngs::OsRng;
use rand::RngCore;
use serde_json::json;
use sha2::{Digest, Sha256};
use shuvix_execd::crypto;
use shuvix_execd::protocol::{
    constant_time_eq, read_frame, write_frame, Frame, FrameKind, DEFAULT_MAX_FRAME_BYTES,
};
use std::fs;
use std::io::{self, BufRead, BufReader, Read, Write};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};

const EXECD_BIN: &str = env!("CARGO_BIN_EXE_shuvix-execd");
static COUNTER: AtomicU64 = AtomicU64::new(0);

type HmacSha256 = Hmac<Sha256>;

struct TempDir(PathBuf);

impl TempDir {
    fn new(prefix: &str) -> Self {
        let seq = COUNTER.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "shuvix-execd-int-{prefix}-{}-{seq}",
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

struct ChildGuard(Child);

impl Drop for ChildGuard {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

#[cfg(unix)]
struct TestClientChannel<R: Read, W: Write> {
    reader: R,
    writer: W,
    c2s: Aes256Gcm,
    s2c: Aes256Gcm,
    c2s_seq: u64,
    s2c_seq: u64,
    read_buf: Vec<u8>,
    read_pos: usize,
}

#[cfg(unix)]
impl<R: Read, W: Write> TestClientChannel<R, W> {
    fn handshake(mut reader: R, mut writer: W, psk: &[u8; crypto::PSK_LEN]) -> io::Result<Self> {
        let client_secret = EphemeralSecret::random(&mut OsRng);
        let client_pub = client_secret.public_key().to_encoded_point(false);
        let e_c = client_pub.as_bytes();
        let mut nonce_c = [0u8; crypto::NONCE_LEN];
        OsRng.fill_bytes(&mut nonce_c);

        let mut init_mac_h = <HmacSha256 as Mac>::new_from_slice(psk).unwrap();
        init_mac_h.update(b"SXSC-V1-INIT");
        init_mac_h.update(e_c);
        init_mac_h.update(&nonce_c);
        let init_mac = init_mac_h.finalize().into_bytes();

        let mut init_buf = [0u8; crypto::HANDSHAKE_MSG_LEN];
        init_buf[0..5].copy_from_slice(crypto::MAGIC);
        init_buf[5..5 + crypto::PUBKEY_LEN].copy_from_slice(e_c);
        init_buf[5 + crypto::PUBKEY_LEN..5 + crypto::PUBKEY_LEN + crypto::NONCE_LEN]
            .copy_from_slice(&nonce_c);
        init_buf[5 + crypto::PUBKEY_LEN + crypto::NONCE_LEN..].copy_from_slice(&init_mac);
        writer.write_all(&init_buf)?;
        writer.flush()?;

        let mut resp_buf = [0u8; crypto::HANDSHAKE_MSG_LEN];
        reader.read_exact(&mut resp_buf)?;
        if &resp_buf[0..5] != crypto::MAGIC {
            return Err(io::Error::new(io::ErrorKind::InvalidData, "bad magic"));
        }
        let e_s = &resp_buf[5..5 + crypto::PUBKEY_LEN];
        let nonce_s = &resp_buf[5 + crypto::PUBKEY_LEN..5 + crypto::PUBKEY_LEN + crypto::NONCE_LEN];
        let server_mac = &resp_buf[5 + crypto::PUBKEY_LEN + crypto::NONCE_LEN..];

        let mut resp_mac_h = <HmacSha256 as Mac>::new_from_slice(psk).unwrap();
        resp_mac_h.update(b"SXSC-V1-RESP");
        resp_mac_h.update(e_c);
        resp_mac_h.update(&nonce_c);
        resp_mac_h.update(e_s);
        resp_mac_h.update(nonce_s);
        let expected_mac = resp_mac_h.finalize().into_bytes();
        if !constant_time_eq(server_mac, &expected_mac) {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                "server PSK auth failed",
            ));
        }

        let server_pub = PublicKey::from_sec1_bytes(e_s)
            .map_err(|_| io::Error::new(io::ErrorKind::InvalidData, "bad server pubkey"))?;
        let shared = client_secret.diffie_hellman(&server_pub);

        let mut transcript_h = Sha256::new();
        transcript_h.update(b"SXSC-V1-TRANSCRIPT");
        transcript_h.update(e_c);
        transcript_h.update(&nonce_c);
        transcript_h.update(e_s);
        transcript_h.update(nonce_s);
        let transcript = transcript_h.finalize();

        let mut ikm = Vec::with_capacity(shared.raw_secret_bytes().len() + psk.len());
        ikm.extend_from_slice(shared.raw_secret_bytes().as_slice());
        ikm.extend_from_slice(psk);
        let hk = Hkdf::<Sha256>::new(Some(&transcript), &ikm);
        let mut k_c2s = [0u8; 32];
        let mut k_s2c = [0u8; 32];
        hk.expand(b"SXSC-V1-C2S-KEY", &mut k_c2s).unwrap();
        hk.expand(b"SXSC-V1-S2C-KEY", &mut k_s2c).unwrap();

        Ok(Self {
            reader,
            writer,
            c2s: Aes256Gcm::new_from_slice(&k_c2s).unwrap(),
            s2c: Aes256Gcm::new_from_slice(&k_s2c).unwrap(),
            c2s_seq: 0,
            s2c_seq: 0,
            read_buf: Vec::new(),
            read_pos: 0,
        })
    }

    fn send_record(&mut self, plaintext: &[u8]) -> io::Result<()> {
        let mut nonce = [0u8; 12];
        nonce[4..12].copy_from_slice(&self.c2s_seq.to_be_bytes());
        let ct_len = (plaintext.len() + crypto::TAG_LEN) as u32;
        let mut aad = [0u8; 13];
        aad[0] = crypto::RECORD_TYPE_DATA;
        aad[1..5].copy_from_slice(&ct_len.to_be_bytes());
        aad[5..13].copy_from_slice(&self.c2s_seq.to_be_bytes());

        let ct = self
            .c2s
            .encrypt(
                Nonce::from_slice(&nonce),
                Payload {
                    msg: plaintext,
                    aad: &aad,
                },
            )
            .map_err(|_| io::Error::new(io::ErrorKind::Other, "encrypt failed"))?;
        self.c2s_seq += 1;

        let mut hdr = [0u8; crypto::RECORD_HEADER_LEN];
        hdr[0] = crypto::RECORD_TYPE_DATA;
        hdr[1..5].copy_from_slice(&(ct.len() as u32).to_be_bytes());
        self.writer.write_all(&hdr)?;
        self.writer.write_all(&ct)?;
        self.writer.flush()
    }

    fn recv_record(&mut self) -> io::Result<Vec<u8>> {
        let mut hdr = [0u8; crypto::RECORD_HEADER_LEN];
        self.reader.read_exact(&mut hdr)?;
        let rec_type = hdr[0];
        let ct_len = u32::from_be_bytes([hdr[1], hdr[2], hdr[3], hdr[4]]) as usize;
        let mut ct = vec![0u8; ct_len];
        self.reader.read_exact(&mut ct)?;

        let mut nonce = [0u8; 12];
        nonce[4..12].copy_from_slice(&self.s2c_seq.to_be_bytes());
        let mut aad = [0u8; 13];
        aad[0] = rec_type;
        aad[1..5].copy_from_slice(&(ct_len as u32).to_be_bytes());
        aad[5..13].copy_from_slice(&self.s2c_seq.to_be_bytes());
        self.s2c_seq += 1;

        self.s2c
            .decrypt(
                Nonce::from_slice(&nonce),
                Payload {
                    msg: &ct,
                    aad: &aad,
                },
            )
            .map_err(|_| io::Error::new(io::ErrorKind::InvalidData, "decrypt failed"))
    }
}

#[cfg(unix)]
impl<R: Read, W: Write> Read for TestClientChannel<R, W> {
    fn read(&mut self, out: &mut [u8]) -> io::Result<usize> {
        if out.is_empty() {
            return Ok(0);
        }
        while self.read_pos >= self.read_buf.len() {
            self.read_buf = self.recv_record()?;
            self.read_pos = 0;
            if self.read_buf.is_empty() {
                return Ok(0);
            }
        }
        let avail = &self.read_buf[self.read_pos..];
        let n = avail.len().min(out.len());
        out[..n].copy_from_slice(&avail[..n]);
        self.read_pos += n;
        Ok(n)
    }
}

#[test]
fn f05_sys_hello_workspace_root_present_and_absent() {
    // 1. With SHUVIX_WORKSPACE_DIR set (including whitespace to verify trim)
    let mut child = ChildGuard(
        Command::new(EXECD_BIN)
            .arg("--stdio")
            .env("SHUVIX_WORKSPACE_DIR", "  /workspace/proj  ")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .expect("spawn shuvix-execd --stdio"),
    );

    let mut stdin = child.0.stdin.take().unwrap();
    let mut stdout = child.0.stdout.take().unwrap();

    let req = Frame::with_json(
        FrameKind::Req,
        1,
        &json!({
            "method": "sys.hello",
            "params": { "protocol_min": 1, "protocol_max": 1 }
        }),
        Vec::new(),
    );
    write_frame(&mut stdin, &req).unwrap();
    let resp = read_frame(&mut stdout, DEFAULT_MAX_FRAME_BYTES)
        .unwrap()
        .expect("hello response");
    assert_eq!(resp.kind, FrameKind::ResOk);
    let hello: serde_json::Value = serde_json::from_slice(&resp.meta).unwrap();
    assert_eq!(hello["result"]["protocol"], 1);
    assert_eq!(hello["result"]["workspace_root"], "/workspace/proj");

    let shutdown = Frame::with_json(
        FrameKind::Req,
        2,
        &json!({ "method": "sys.shutdown", "params": { "kill_children": true } }),
        Vec::new(),
    );
    write_frame(&mut stdin, &shutdown).unwrap();
    let _ = read_frame(&mut stdout, DEFAULT_MAX_FRAME_BYTES);
    drop(stdin);
    let status = child.0.wait().unwrap();
    assert!(status.success());

    // 2. Without SHUVIX_WORKSPACE_DIR (blank / removed) -> workspace_root omitted from JSON
    let mut child2 = ChildGuard(
        Command::new(EXECD_BIN)
            .arg("--stdio")
            .env_remove("SHUVIX_WORKSPACE_DIR")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .expect("spawn shuvix-execd --stdio without workspace"),
    );
    let mut stdin2 = child2.0.stdin.take().unwrap();
    let mut stdout2 = child2.0.stdout.take().unwrap();
    write_frame(&mut stdin2, &req).unwrap();
    let resp2 = read_frame(&mut stdout2, DEFAULT_MAX_FRAME_BYTES)
        .unwrap()
        .expect("hello response 2");
    assert_eq!(resp2.kind, FrameKind::ResOk);
    let hello2: serde_json::Value = serde_json::from_slice(&resp2.meta).unwrap();
    assert!(
        hello2["result"].get("workspace_root").is_none(),
        "expected workspace_root omitted when unset, got: {}",
        hello2["result"]
    );
}

#[cfg(unix)]
#[test]
fn f05_unix_socket_listen_mode_and_psk_file_handshake() {
    use std::os::unix::fs::PermissionsExt;
    use std::os::unix::net::UnixStream;
    use std::time::Duration;

    let tmp = TempDir::new("uds");
    let sock_path = tmp.0.join("execd.sock");
    let psk_path = tmp.0.join("psk");
    let psk_hex = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
    let psk = crypto::parse_psk_hex(psk_hex).unwrap();
    fs::write(&psk_path, format!("{psk_hex}\n")).unwrap();

    let mut child = ChildGuard(
        Command::new(EXECD_BIN)
            .args([
                "--listen",
                &format!("unix://{}", sock_path.display()),
                "--unix-mode",
                "0600",
                "--psk-file",
                &psk_path.to_string_lossy(),
            ])
            .env("SHUVIX_WORKSPACE_DIR", "/workspace/uds-root")
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .expect("spawn shuvix-execd unix listener"),
    );

    // Wait for EXECD_READY readiness line
    let stdout = child.0.stdout.take().unwrap();
    let mut reader = BufReader::new(stdout);
    let mut ready_line = String::new();
    reader.read_line(&mut ready_line).unwrap();
    assert_eq!(ready_line.trim(), "EXECD_READY");

    // Verify Unix socket permissions match --unix-mode 0600
    let mode = fs::metadata(&sock_path).unwrap().permissions().mode() & 0o777;
    assert_eq!(mode, 0o600, "expected socket mode 0600, got {:o}", mode);

    // Connect with matching PSK and run sys.hello
    let stream = UnixStream::connect(&sock_path).expect("connect unix socket");
    stream
        .set_read_timeout(Some(Duration::from_secs(5)))
        .unwrap();
    let read_half = stream.try_clone().unwrap();
    let mut ch = TestClientChannel::handshake(read_half, stream, &psk).unwrap();

    let hello_req = Frame::with_json(
        FrameKind::Req,
        1,
        &json!({
            "method": "sys.hello",
            "params": { "protocol_min": 1, "protocol_max": 1 }
        }),
        Vec::new(),
    );
    let mut req_bytes = Vec::new();
    write_frame(&mut req_bytes, &hello_req).unwrap();
    ch.send_record(&req_bytes).unwrap();

    let resp = read_frame(&mut ch, DEFAULT_MAX_FRAME_BYTES)
        .unwrap()
        .expect("encrypted hello response");
    assert_eq!(resp.kind, FrameKind::ResOk);
    let hello: serde_json::Value = serde_json::from_slice(&resp.meta).unwrap();
    assert_eq!(hello["result"]["protocol"], 1);
    assert_eq!(hello["result"]["workspace_root"], "/workspace/uds-root");

    // Verify wrong PSK is rejected during handshake
    let wrong_psk =
        crypto::parse_psk_hex("ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff")
            .unwrap();
    let bad_stream = UnixStream::connect(&sock_path).expect("connect unix socket for bad psk");
    bad_stream
        .set_read_timeout(Some(Duration::from_secs(5)))
        .unwrap();
    let bad_read = bad_stream.try_clone().unwrap();
    assert!(
        TestClientChannel::handshake(bad_read, bad_stream, &wrong_psk).is_err(),
        "handshake with wrong PSK must fail"
    );
}

#[test]
fn f05_conflicting_and_invalid_cli_args_exit_code_2() {
    let tmp = TempDir::new("cli-err");
    let valid_psk = tmp.0.join("valid.psk");
    let valid_hex = "a".repeat(64);
    fs::write(&valid_psk, &valid_hex).unwrap();
    let invalid_psk = tmp.0.join("invalid.psk");
    fs::write(&invalid_psk, "not-a-valid-psk\n").unwrap();
    let missing_psk = tmp.0.join("missing.psk");

    let cases: Vec<(&str, Vec<String>, Vec<(&str, &str)>)> = vec![
        (
            "conflicting --psk-env and --psk-file",
            vec![
                "--psk-env".into(),
                "TEST_PSK".into(),
                "--psk-file".into(),
                valid_psk.to_string_lossy().into_owned(),
            ],
            vec![("TEST_PSK", valid_hex.as_str())],
        ),
        (
            "--listen tcp with --psk-stdin-line",
            vec![
                "--listen".into(),
                "tcp://127.0.0.1:0".into(),
                "--psk-stdin-line".into(),
            ],
            vec![],
        ),
        (
            "--listen unix with --psk-stdin-line",
            vec![
                "--listen".into(),
                format!("unix://{}", tmp.0.join("x.sock").display()),
                "--psk-stdin-line".into(),
            ],
            vec![],
        ),
        (
            "empty unix socket path",
            vec!["--listen".into(), "unix://".into()],
            vec![],
        ),
        (
            "invalid octal --unix-mode 999",
            vec!["--unix-mode".into(), "999".into()],
            vec![],
        ),
        (
            "out-of-range --unix-mode 01000",
            vec!["--unix-mode".into(), "01000".into()],
            vec![],
        ),
        (
            "missing --psk-file",
            vec![
                "--psk-file".into(),
                missing_psk.to_string_lossy().into_owned(),
            ],
            vec![],
        ),
        (
            "invalid hex in --psk-file",
            vec![
                "--psk-file".into(),
                invalid_psk.to_string_lossy().into_owned(),
            ],
            vec![],
        ),
    ];

    for (label, args, envs) in cases {
        let mut cmd = Command::new(EXECD_BIN);
        cmd.args(&args).stdin(Stdio::null());
        for (k, v) in envs {
            cmd.env(k, v);
        }
        let out = cmd.output().expect("run shuvix-execd");
        assert_eq!(
            out.status.code(),
            Some(2),
            "case '{label}' expected exit code 2, got {:?}; stderr={}",
            out.status.code(),
            String::from_utf8_lossy(&out.stderr)
        );
    }
}
