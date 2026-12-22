//! SEP Secure Channel v1 (`SXSC\x01`):
//! 1-RTT mutual-authenticated key exchange (P-256 ECDH + 32-byte PSK + HKDF-SHA256)
//! followed by an AES-256-GCM record layer with monotonic 64-bit sequence nonces.
//!
//! Works transparently over any `Read + Write` byte stream (stdio, TCP, vsock, Docker exec, etc.).

use aes_gcm::aead::{Aead, KeyInit, Payload};
use aes_gcm::{Aes256Gcm, Nonce};
use hkdf::Hkdf;
use hmac::{Hmac, Mac};
use p256::ecdh::EphemeralSecret;
use p256::elliptic_curve::sec1::ToEncodedPoint;
use p256::PublicKey;
use rand::rngs::OsRng;
use rand::RngCore;
use sha2::{Digest, Sha256};
use std::io::{self, Read, Write};
use zeroize::Zeroize;

type HmacSha256 = Hmac<Sha256>;

pub const MAGIC: &[u8; 5] = b"SXSC\x01";
pub const PSK_LEN: usize = 32;
pub const PUBKEY_LEN: usize = 65; // Uncompressed SEC1 P-256 point: 0x04 || X(32) || Y(32)
pub const NONCE_LEN: usize = 16;
pub const MAC_LEN: usize = 32;
pub const HANDSHAKE_MSG_LEN: usize = 5 + PUBKEY_LEN + NONCE_LEN + MAC_LEN; // 118 bytes

pub const RECORD_HEADER_LEN: usize = 5; // [1B type] [4B u32_be ct_len]
pub const TAG_LEN: usize = 16;
pub const MAX_RECORD_PLAINTEXT: usize = 65_536; // 64 KiB
pub const MAX_RECORD_CIPHERTEXT: usize = MAX_RECORD_PLAINTEXT + TAG_LEN;

pub const RECORD_TYPE_DATA: u8 = 0x01;
pub const RECORD_TYPE_CLOSE: u8 = 0x02;

const MAX_SEQ: u64 = u64::MAX - 1;

/// Parse a 64-char hex string into a 32-byte PSK.
pub fn parse_psk_hex(hex_str: &str) -> Result<[u8; PSK_LEN], String> {
    let trimmed = hex_str.trim();
    if trimmed.len() != PSK_LEN * 2 {
        return Err(format!(
            "PSK must be {} hex characters (32 bytes), got {}",
            PSK_LEN * 2,
            trimmed.len()
        ));
    }
    let mut out = [0u8; PSK_LEN];
    let bytes = trimmed.as_bytes();
    for i in 0..PSK_LEN {
        let hi = hex_nibble(bytes[i * 2])
            .ok_or_else(|| format!("invalid hex character in PSK at offset {}", i * 2))?;
        let lo = hex_nibble(bytes[i * 2 + 1])
            .ok_or_else(|| format!("invalid hex character in PSK at offset {}", i * 2 + 1))?;
        out[i] = (hi << 4) | lo;
    }
    Ok(out)
}

fn hex_nibble(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

fn compute_init_mac(psk: &[u8; PSK_LEN], e_c_pub: &[u8], nonce_c: &[u8]) -> [u8; MAC_LEN] {
    let mut mac = <HmacSha256 as Mac>::new_from_slice(psk).expect("HMAC accepts any key size");
    mac.update(b"SXSC-V1-INIT");
    mac.update(e_c_pub);
    mac.update(nonce_c);
    let mut out = [0u8; MAC_LEN];
    out.copy_from_slice(&mac.finalize().into_bytes());
    out
}

fn compute_resp_mac(
    psk: &[u8; PSK_LEN],
    e_c_pub: &[u8],
    nonce_c: &[u8],
    e_s_pub: &[u8],
    nonce_s: &[u8],
) -> [u8; MAC_LEN] {
    let mut mac = <HmacSha256 as Mac>::new_from_slice(psk).expect("HMAC accepts any key size");
    mac.update(b"SXSC-V1-RESP");
    mac.update(e_c_pub);
    mac.update(nonce_c);
    mac.update(e_s_pub);
    mac.update(nonce_s);
    let mut out = [0u8; MAC_LEN];
    out.copy_from_slice(&mac.finalize().into_bytes());
    out
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

fn derive_session_keys(
    dh_shared: &[u8],
    psk: &[u8; PSK_LEN],
    e_c_pub: &[u8],
    nonce_c: &[u8],
    e_s_pub: &[u8],
    nonce_s: &[u8],
) -> ([u8; 32], [u8; 32]) {
    let mut hasher = Sha256::new();
    hasher.update(b"SXSC-V1-TRANSCRIPT");
    hasher.update(e_c_pub);
    hasher.update(nonce_c);
    hasher.update(e_s_pub);
    hasher.update(nonce_s);
    let transcript = hasher.finalize();

    let mut ikm = Vec::with_capacity(dh_shared.len() + psk.len());
    ikm.extend_from_slice(dh_shared);
    ikm.extend_from_slice(psk);

    let hk = Hkdf::<Sha256>::new(Some(&transcript), &ikm);
    let mut k_c2s = [0u8; 32];
    let mut k_s2c = [0u8; 32];
    hk.expand(b"SXSC-V1-C2S-KEY", &mut k_c2s)
        .expect("32-byte HKDF expand");
    hk.expand(b"SXSC-V1-S2C-KEY", &mut k_s2c)
        .expect("32-byte HKDF expand");

    ikm.zeroize();
    (k_c2s, k_s2c)
}

fn build_nonce(seq: u64) -> [u8; 12] {
    let mut n = [0u8; 12];
    n[4..12].copy_from_slice(&seq.to_be_bytes());
    n
}

fn build_aad(rec_type: u8, ct_len: u32, seq: u64) -> [u8; 13] {
    let mut aad = [0u8; 13];
    aad[0] = rec_type;
    aad[1..5].copy_from_slice(&ct_len.to_be_bytes());
    aad[5..13].copy_from_slice(&seq.to_be_bytes());
    aad
}

pub struct EncryptedReader<R: Read> {
    inner: R,
    cipher: Aes256Gcm,
    key_material: [u8; 32],
    seq: u64,
    buf: Vec<u8>,
    pos: usize,
    eof: bool,
    failed: bool,
}

impl<R: Read> Drop for EncryptedReader<R> {
    fn drop(&mut self) {
        self.key_material.zeroize();
        self.buf.zeroize();
    }
}

impl<R: Read> EncryptedReader<R> {
    fn new(inner: R, key: [u8; 32]) -> Self {
        let cipher = Aes256Gcm::new_from_slice(&key).expect("AES-256-GCM key");
        Self {
            inner,
            cipher,
            key_material: key,
            seq: 0,
            buf: Vec::new(),
            pos: 0,
            eof: false,
            failed: false,
        }
    }

    fn read_next_record(&mut self) -> io::Result<()> {
        if self.failed {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "encrypted channel already failed",
            ));
        }
        let mut hdr = [0u8; RECORD_HEADER_LEN];
        let mut hdr_read = 0usize;
        while hdr_read < RECORD_HEADER_LEN {
            match self.inner.read(&mut hdr[hdr_read..]) {
                Ok(0) => {
                    if hdr_read == 0 {
                        // Clean transport close at record boundary
                        self.eof = true;
                        return Ok(());
                    }
                    self.failed = true;
                    return Err(io::Error::new(
                        io::ErrorKind::UnexpectedEof,
                        format!(
                            "truncated encrypted record header ({hdr_read}/{RECORD_HEADER_LEN} bytes)"
                        ),
                    ));
                }
                Ok(n) => hdr_read += n,
                Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
                Err(e) => {
                    self.failed = true;
                    return Err(e);
                }
            }
        }

        let rec_type = hdr[0];
        let ct_len = u32::from_be_bytes([hdr[1], hdr[2], hdr[3], hdr[4]]) as usize;
        if (rec_type != RECORD_TYPE_DATA && rec_type != RECORD_TYPE_CLOSE)
            || !(TAG_LEN..=MAX_RECORD_CIPHERTEXT).contains(&ct_len)
        {
            self.failed = true;
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                format!("invalid encrypted record header: type={rec_type} ct_len={ct_len}"),
            ));
        }
        if self.seq >= MAX_SEQ {
            self.failed = true;
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "encrypted channel sequence counter exhausted",
            ));
        }

        let mut ct = vec![0u8; ct_len];
        if let Err(e) = self.inner.read_exact(&mut ct) {
            self.failed = true;
            return Err(e);
        }

        let nonce_bytes = build_nonce(self.seq);
        let aad = build_aad(rec_type, ct_len as u32, self.seq);
        let pt = self
            .cipher
            .decrypt(
                Nonce::from_slice(&nonce_bytes),
                Payload {
                    msg: &ct,
                    aad: &aad,
                },
            )
            .map_err(|_| {
                self.failed = true;
                io::Error::new(
                    io::ErrorKind::InvalidData,
                    "AES-256-GCM authentication failed (tampered or corrupted record)",
                )
            })?;
        self.seq += 1;

        if rec_type == RECORD_TYPE_CLOSE {
            self.eof = true;
            self.buf.clear();
            self.pos = 0;
            return Ok(());
        }

        self.buf = pt;
        self.pos = 0;
        Ok(())
    }
}

impl<R: Read> Read for EncryptedReader<R> {
    fn read(&mut self, out: &mut [u8]) -> io::Result<usize> {
        if out.is_empty() {
            return Ok(0);
        }
        while self.pos >= self.buf.len() {
            if self.eof {
                return Ok(0);
            }
            self.read_next_record()?;
        }
        let avail = &self.buf[self.pos..];
        let n = avail.len().min(out.len());
        out[..n].copy_from_slice(&avail[..n]);
        self.pos += n;
        Ok(n)
    }
}

pub struct EncryptedWriter<W: Write> {
    inner: W,
    cipher: Aes256Gcm,
    key_material: [u8; 32],
    seq: u64,
    closed: bool,
}

impl<W: Write> Drop for EncryptedWriter<W> {
    fn drop(&mut self) {
        let _ = self.send_close();
        self.key_material.zeroize();
    }
}

impl<W: Write> EncryptedWriter<W> {
    fn new(inner: W, key: [u8; 32]) -> Self {
        let cipher = Aes256Gcm::new_from_slice(&key).expect("AES-256-GCM key");
        Self {
            inner,
            cipher,
            key_material: key,
            seq: 0,
            closed: false,
        }
    }

    fn write_record(&mut self, rec_type: u8, plaintext: &[u8]) -> io::Result<()> {
        if self.closed {
            return Err(io::Error::new(
                io::ErrorKind::BrokenPipe,
                "encrypted writer is closed",
            ));
        }
        if self.seq >= MAX_SEQ {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "encrypted channel sequence counter exhausted",
            ));
        }
        let ct_len = (plaintext.len() + TAG_LEN) as u32;
        let nonce_bytes = build_nonce(self.seq);
        let aad = build_aad(rec_type, ct_len, self.seq);
        let ct = self
            .cipher
            .encrypt(
                Nonce::from_slice(&nonce_bytes),
                Payload {
                    msg: plaintext,
                    aad: &aad,
                },
            )
            .map_err(|_| io::Error::other("AES-256-GCM encrypt failed"))?;
        self.seq += 1;

        let mut hdr = [0u8; RECORD_HEADER_LEN];
        hdr[0] = rec_type;
        hdr[1..5].copy_from_slice(&ct_len.to_be_bytes());
        self.inner.write_all(&hdr)?;
        self.inner.write_all(&ct)?;
        Ok(())
    }

    pub fn send_close(&mut self) -> io::Result<()> {
        if self.closed {
            return Ok(());
        }
        let res = self.write_record(RECORD_TYPE_CLOSE, &[]);
        self.closed = true;
        let _ = self.inner.flush();
        res
    }
}

impl<W: Write> Write for EncryptedWriter<W> {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        if buf.is_empty() {
            return Ok(0);
        }
        let chunk_len = buf.len().min(MAX_RECORD_PLAINTEXT);
        self.write_record(RECORD_TYPE_DATA, &buf[..chunk_len])?;
        Ok(chunk_len)
    }

    fn flush(&mut self) -> io::Result<()> {
        self.inner.flush()
    }
}

/// Perform the server side of the 1-RTT `SXSC\x01` handshake and return paired encrypted reader/writer.
pub fn server_handshake<R: Read, W: Write>(
    mut reader: R,
    mut writer: W,
    psk: &[u8; PSK_LEN],
) -> io::Result<(EncryptedReader<R>, EncryptedWriter<W>)> {
    let mut init_buf = [0u8; HANDSHAKE_MSG_LEN];
    reader.read_exact(&mut init_buf)?;

    if &init_buf[0..5] != MAGIC {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "invalid encrypted channel magic",
        ));
    }

    let e_c_pub_bytes = &init_buf[5..5 + PUBKEY_LEN];
    let nonce_c = &init_buf[5 + PUBKEY_LEN..5 + PUBKEY_LEN + NONCE_LEN];
    let client_mac = &init_buf[5 + PUBKEY_LEN + NONCE_LEN..HANDSHAKE_MSG_LEN];

    let expected_mac = compute_init_mac(psk, e_c_pub_bytes, nonce_c);
    if !constant_time_eq(client_mac, &expected_mac) {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "encrypted channel PSK authentication failed",
        ));
    }

    let client_pub = PublicKey::from_sec1_bytes(e_c_pub_bytes).map_err(|_| {
        io::Error::new(
            io::ErrorKind::InvalidData,
            "invalid client P-256 ephemeral public key",
        )
    })?;

    let server_secret = EphemeralSecret::random(&mut OsRng);
    let server_pub_encoded = server_secret.public_key().to_encoded_point(false);
    let e_s_pub_bytes = server_pub_encoded.as_bytes();
    if e_s_pub_bytes.len() != PUBKEY_LEN {
        return Err(io::Error::other("unexpected P-256 public key length"));
    }

    let mut nonce_s = [0u8; NONCE_LEN];
    OsRng.fill_bytes(&mut nonce_s);

    let resp_mac = compute_resp_mac(psk, e_c_pub_bytes, nonce_c, e_s_pub_bytes, &nonce_s);

    let mut resp_buf = [0u8; HANDSHAKE_MSG_LEN];
    resp_buf[0..5].copy_from_slice(MAGIC);
    resp_buf[5..5 + PUBKEY_LEN].copy_from_slice(e_s_pub_bytes);
    resp_buf[5 + PUBKEY_LEN..5 + PUBKEY_LEN + NONCE_LEN].copy_from_slice(&nonce_s);
    resp_buf[5 + PUBKEY_LEN + NONCE_LEN..HANDSHAKE_MSG_LEN].copy_from_slice(&resp_mac);
    writer.write_all(&resp_buf)?;
    writer.flush()?;

    let shared = server_secret.diffie_hellman(&client_pub);
    let (mut k_c2s, mut k_s2c) = derive_session_keys(
        shared.raw_secret_bytes().as_slice(),
        psk,
        e_c_pub_bytes,
        nonce_c,
        e_s_pub_bytes,
        &nonce_s,
    );

    let enc_reader = EncryptedReader::new(reader, k_c2s);
    let enc_writer = EncryptedWriter::new(writer, k_s2c);
    k_c2s.zeroize();
    k_s2c.zeroize();

    Ok((enc_reader, enc_writer))
}

/// Client side of `SXSC\x01` handshake (used by Rust tests and future Rust clients).
#[cfg(test)]
pub fn client_handshake<R: Read, W: Write>(
    mut reader: R,
    mut writer: W,
    psk: &[u8; PSK_LEN],
) -> io::Result<(EncryptedReader<R>, EncryptedWriter<W>)> {
    let client_secret = EphemeralSecret::random(&mut OsRng);
    let client_pub_encoded = client_secret.public_key().to_encoded_point(false);
    let e_c_pub_bytes = client_pub_encoded.as_bytes();
    let mut nonce_c = [0u8; NONCE_LEN];
    OsRng.fill_bytes(&mut nonce_c);

    let init_mac = compute_init_mac(psk, e_c_pub_bytes, &nonce_c);

    let mut init_buf = [0u8; HANDSHAKE_MSG_LEN];
    init_buf[0..5].copy_from_slice(MAGIC);
    init_buf[5..5 + PUBKEY_LEN].copy_from_slice(e_c_pub_bytes);
    init_buf[5 + PUBKEY_LEN..5 + PUBKEY_LEN + NONCE_LEN].copy_from_slice(&nonce_c);
    init_buf[5 + PUBKEY_LEN + NONCE_LEN..HANDSHAKE_MSG_LEN].copy_from_slice(&init_mac);
    writer.write_all(&init_buf)?;
    writer.flush()?;

    let mut resp_buf = [0u8; HANDSHAKE_MSG_LEN];
    reader.read_exact(&mut resp_buf)?;

    if &resp_buf[0..5] != MAGIC {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "invalid server encrypted channel magic",
        ));
    }

    let e_s_pub_bytes = &resp_buf[5..5 + PUBKEY_LEN];
    let nonce_s = &resp_buf[5 + PUBKEY_LEN..5 + PUBKEY_LEN + NONCE_LEN];
    let server_mac = &resp_buf[5 + PUBKEY_LEN + NONCE_LEN..HANDSHAKE_MSG_LEN];

    let expected_mac = compute_resp_mac(psk, e_c_pub_bytes, &nonce_c, e_s_pub_bytes, nonce_s);
    if !constant_time_eq(server_mac, &expected_mac) {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "server PSK authentication failed",
        ));
    }

    let server_pub = PublicKey::from_sec1_bytes(e_s_pub_bytes).map_err(|_| {
        io::Error::new(
            io::ErrorKind::InvalidData,
            "invalid server P-256 ephemeral public key",
        )
    })?;

    let shared = client_secret.diffie_hellman(&server_pub);
    let (mut k_c2s, mut k_s2c) = derive_session_keys(
        shared.raw_secret_bytes().as_slice(),
        psk,
        e_c_pub_bytes,
        &nonce_c,
        e_s_pub_bytes,
        nonce_s,
    );

    let enc_reader = EncryptedReader::new(reader, k_s2c);
    let enc_writer = EncryptedWriter::new(writer, k_c2s);
    k_c2s.zeroize();
    k_s2c.zeroize();

    Ok((enc_reader, enc_writer))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Cursor, PipeReader, PipeWriter};
    use std::thread;

    fn make_pipe() -> (PipeReader, PipeWriter) {
        std::io::pipe().expect("pipe")
    }

    fn test_psk(seed: u8) -> [u8; PSK_LEN] {
        let mut psk = [0u8; PSK_LEN];
        for (i, b) in psk.iter_mut().enumerate() {
            *b = seed.wrapping_add(i as u8);
        }
        psk
    }

    fn make_encrypted_records(key: [u8; 32], payloads: &[&[u8]]) -> Vec<Vec<u8>> {
        let mut records = Vec::with_capacity(payloads.len());
        let mut w = EncryptedWriter::new(Vec::<u8>::new(), key);
        for p in payloads {
            let before = w.inner.len();
            w.write_all(p).unwrap();
            let after = w.inner.len();
            records.push(w.inner[before..after].to_vec());
        }
        // Mark closed so Drop doesn't write an extra CLOSE record into inner
        w.closed = true;
        records
    }

    // RS-PSK-01: parse_psk_hex valid cases
    #[test]
    fn rs_psk_01_parse_psk_hex_valid() {
        let lower = "00112233445566778899aabbccddeeff0123456789abcdef0011223344556677";
        let expected: [u8; 32] = [
            0x00, 0x11, 0x22, 0x33, 0x44, 0x55, 0x66, 0x77, 0x88, 0x99, 0xaa, 0xbb, 0xcc, 0xdd,
            0xee, 0xff, 0x01, 0x23, 0x45, 0x67, 0x89, 0xab, 0xcd, 0xef, 0x00, 0x11, 0x22, 0x33,
            0x44, 0x55, 0x66, 0x77,
        ];
        assert_eq!(parse_psk_hex(lower).unwrap(), expected);

        let upper = lower.to_uppercase();
        assert_eq!(parse_psk_hex(&upper).unwrap(), expected);

        let mixed_padded = format!("  \t{} \r\n", "00112233445566778899AaBbCcDdEeFf0123456789AbCdEf0011223344556677");
        assert_eq!(parse_psk_hex(&mixed_padded).unwrap(), expected);
    }

    // RS-PSK-02: parse_psk_hex invalid cases
    #[test]
    fn rs_psk_02_parse_psk_hex_invalid() {
        assert!(parse_psk_hex("").is_err());
        assert!(parse_psk_hex(&"a".repeat(63)).is_err());
        assert!(parse_psk_hex(&"a".repeat(65)).is_err());
        // Non-hex at even offset
        let mut bad_even = "a".repeat(64);
        bad_even.replace_range(10..11, "g");
        assert!(parse_psk_hex(&bad_even).is_err());
        // Non-hex at odd offset
        let mut bad_odd = "a".repeat(64);
        bad_odd.replace_range(11..12, "Z");
        assert!(parse_psk_hex(&bad_odd).is_err());
        // 0x prefix
        assert!(parse_psk_hex(&format!("0x{}", "a".repeat(64))).is_err());
        assert!(parse_psk_hex(&format!("0x{}", "a".repeat(62))).is_err());
        // Non-ASCII
        assert!(parse_psk_hex(&format!("é{}", "a".repeat(62))).is_err());
    }

    // RS-HS-01: 1-RTT handshake + bidirectional multi-record (>64 KiB, empty write, small reader buffer)
    #[test]
    fn rs_hs_01_handshake_and_bidirectional_multi_record() {
        let psk = test_psk(0x10);
        let (c2s_r, c2s_w) = make_pipe();
        let (s2c_r, s2c_w) = make_pipe();

        // 150 KiB payload (> 2 * 64 KiB -> 3 records)
        let c2s_payload: Vec<u8> = (0..150_000usize).map(|i| (i % 251) as u8).collect();
        let s2c_payload: Vec<u8> = (0..140_000usize).map(|i| ((i * 7 + 3) % 253) as u8).collect();
        let expected_c2s = c2s_payload.clone();
        let server_send = s2c_payload.clone();

        let server_handle = thread::spawn(move || {
            let (mut enc_r, mut enc_w) = server_handshake(c2s_r, s2c_w, &psk).unwrap();

            // Read empty buffer -> Ok(0)
            assert_eq!(enc_r.read(&mut []).unwrap(), 0);

            // Read using a small 7-byte buffer across multiple 64 KiB records
            let mut got = Vec::with_capacity(expected_c2s.len());
            let mut small = [0u8; 7];
            while got.len() < expected_c2s.len() {
                let n = enc_r.read(&mut small).unwrap();
                assert!(n > 0);
                got.extend_from_slice(&small[..n]);
            }
            assert_eq!(got, expected_c2s);

            // Empty write returns Ok(0) and does not break stream
            assert_eq!(enc_w.write(&[]).unwrap(), 0);
            enc_w.write_all(&server_send).unwrap();
            enc_w.flush().unwrap();
            enc_w.send_close().unwrap();

            // Wait for client close
            let mut eof_buf = [0u8; 16];
            assert_eq!(enc_r.read(&mut eof_buf).unwrap(), 0);
        });

        let (mut enc_r, mut enc_w) = client_handshake(s2c_r, c2s_w, &psk).unwrap();

        // Empty write returns Ok(0)
        assert_eq!(enc_w.write(&[]).unwrap(), 0);
        enc_w.write_all(&c2s_payload).unwrap();
        enc_w.flush().unwrap();

        // Read all server response until authenticated CLOSE
        let mut got_s2c = Vec::new();
        enc_r.read_to_end(&mut got_s2c).unwrap();
        assert_eq!(got_s2c, s2c_payload);

        enc_w.send_close().unwrap();
        server_handle.join().unwrap();
    }

    // RS-HS-02: Wrong PSK rejected server-side
    #[test]
    fn rs_hs_02_wrong_psk_server_side() {
        let psk_client = test_psk(0x01);
        let psk_server = test_psk(0x02);
        let (c2s_r, c2s_w) = make_pipe();
        let (s2c_r, s2c_w) = make_pipe();

        let server_handle = thread::spawn(move || server_handshake(c2s_r, s2c_w, &psk_server));
        let client_res = client_handshake(s2c_r, c2s_w, &psk_client);
        let server_res = server_handle.join().unwrap();

        assert_eq!(
            server_res.err().expect("server should fail").kind(),
            io::ErrorKind::PermissionDenied
        );
        assert!(client_res.is_err());
    }

    // RS-HS-03: Wrong PSK rejected client-side (server responds with wrong PSK MAC)
    #[test]
    fn rs_hs_03_wrong_psk_client_side() {
        let psk_client = test_psk(0x11);
        let psk_wrong = test_psk(0x22);
        let (mut c2s_r, c2s_w) = make_pipe();
        let (s2c_r, mut s2c_w) = make_pipe();

        let fake_server = thread::spawn(move || {
            let mut init_buf = [0u8; HANDSHAKE_MSG_LEN];
            c2s_r.read_exact(&mut init_buf).unwrap();
            let e_c_pub = &init_buf[5..5 + PUBKEY_LEN];
            let nonce_c = &init_buf[5 + PUBKEY_LEN..5 + PUBKEY_LEN + NONCE_LEN];

            let server_secret = EphemeralSecret::random(&mut OsRng);
            let e_s_pub = server_secret.public_key().to_encoded_point(false);
            let nonce_s = [0x5au8; NONCE_LEN];
            // Compute resp MAC with wrong PSK
            let bad_mac = compute_resp_mac(&psk_wrong, e_c_pub, nonce_c, e_s_pub.as_bytes(), &nonce_s);

            let mut resp_buf = [0u8; HANDSHAKE_MSG_LEN];
            resp_buf[0..5].copy_from_slice(MAGIC);
            resp_buf[5..5 + PUBKEY_LEN].copy_from_slice(e_s_pub.as_bytes());
            resp_buf[5 + PUBKEY_LEN..5 + PUBKEY_LEN + NONCE_LEN].copy_from_slice(&nonce_s);
            resp_buf[5 + PUBKEY_LEN + NONCE_LEN..HANDSHAKE_MSG_LEN].copy_from_slice(&bad_mac);
            s2c_w.write_all(&resp_buf).unwrap();
            s2c_w.flush().unwrap();
        });

        let client_res = client_handshake(s2c_r, c2s_w, &psk_client);
        fake_server.join().unwrap();
        assert_eq!(
            client_res.err().expect("client should reject wrong server MAC").kind(),
            io::ErrorKind::PermissionDenied
        );
    }

    // RS-HS-04: Invalid magic rejected on both server and client
    #[test]
    fn rs_hs_04_invalid_magic() {
        let psk = test_psk(0x33);

        // Server-side bad magic
        let mut bad_init = [0u8; HANDSHAKE_MSG_LEN];
        bad_init[0..5].copy_from_slice(b"SXSC\x02");
        let server_res = server_handshake(Cursor::new(bad_init), Vec::<u8>::new(), &psk);
        assert_eq!(
            server_res.err().expect("server should reject bad magic").kind(),
            io::ErrorKind::InvalidData
        );

        // Client-side bad magic
        let (mut c2s_r, c2s_w) = make_pipe();
        let (s2c_r, mut s2c_w) = make_pipe();
        let fake_server = thread::spawn(move || {
            let mut init_buf = [0u8; HANDSHAKE_MSG_LEN];
            c2s_r.read_exact(&mut init_buf).unwrap();
            let mut bad_resp = [0u8; HANDSHAKE_MSG_LEN];
            bad_resp[0..5].copy_from_slice(b"NOPE!");
            s2c_w.write_all(&bad_resp).unwrap();
        });
        let client_res = client_handshake(s2c_r, c2s_w, &psk);
        fake_server.join().unwrap();
        assert_eq!(
            client_res.err().expect("client should reject bad magic").kind(),
            io::ErrorKind::InvalidData
        );
    }

    // RS-HS-05: Invalid P-256 point with valid MAC rejected
    #[test]
    fn rs_hs_05_invalid_p256_point_with_valid_mac() {
        let psk = test_psk(0x44);

        // Server receives invalid point (all 0x04 bytes is not on P-256 curve) with valid MAC
        let bad_pub = [0x04u8; PUBKEY_LEN];
        let nonce_c = [0x12u8; NONCE_LEN];
        let valid_mac = compute_init_mac(&psk, &bad_pub, &nonce_c);
        let mut init_buf = [0u8; HANDSHAKE_MSG_LEN];
        init_buf[0..5].copy_from_slice(MAGIC);
        init_buf[5..5 + PUBKEY_LEN].copy_from_slice(&bad_pub);
        init_buf[5 + PUBKEY_LEN..5 + PUBKEY_LEN + NONCE_LEN].copy_from_slice(&nonce_c);
        init_buf[5 + PUBKEY_LEN + NONCE_LEN..HANDSHAKE_MSG_LEN].copy_from_slice(&valid_mac);

        let server_res = server_handshake(Cursor::new(init_buf), Vec::<u8>::new(), &psk);
        assert_eq!(
            server_res.err().expect("server should reject invalid P-256 point").kind(),
            io::ErrorKind::InvalidData
        );

        // Client receives invalid server point with valid RESP MAC
        let (mut c2s_r, c2s_w) = make_pipe();
        let (s2c_r, mut s2c_w) = make_pipe();
        let fake_server = thread::spawn(move || {
            let mut client_init = [0u8; HANDSHAKE_MSG_LEN];
            c2s_r.read_exact(&mut client_init).unwrap();
            let e_c_pub = &client_init[5..5 + PUBKEY_LEN];
            let c_nonce = &client_init[5 + PUBKEY_LEN..5 + PUBKEY_LEN + NONCE_LEN];

            let bad_s_pub = [0x04u8; PUBKEY_LEN];
            let nonce_s = [0x77u8; NONCE_LEN];
            let valid_resp_mac = compute_resp_mac(&psk, e_c_pub, c_nonce, &bad_s_pub, &nonce_s);
            let mut resp_buf = [0u8; HANDSHAKE_MSG_LEN];
            resp_buf[0..5].copy_from_slice(MAGIC);
            resp_buf[5..5 + PUBKEY_LEN].copy_from_slice(&bad_s_pub);
            resp_buf[5 + PUBKEY_LEN..5 + PUBKEY_LEN + NONCE_LEN].copy_from_slice(&nonce_s);
            resp_buf[5 + PUBKEY_LEN + NONCE_LEN..HANDSHAKE_MSG_LEN].copy_from_slice(&valid_resp_mac);
            s2c_w.write_all(&resp_buf).unwrap();
        });
        let client_res = client_handshake(s2c_r, c2s_w, &psk);
        fake_server.join().unwrap();
        assert_eq!(
            client_res.err().expect("client should reject invalid P-256 point").kind(),
            io::ErrorKind::InvalidData
        );
    }

    // RS-HS-06: Reflection attack (echoing client Init back as Resp) rejected
    #[test]
    fn rs_hs_06_reflection_attack_rejected() {
        let psk = test_psk(0x55);
        let (mut c2s_r, c2s_w) = make_pipe();
        let (s2c_r, mut s2c_w) = make_pipe();

        let reflector = thread::spawn(move || {
            let mut init_buf = [0u8; HANDSHAKE_MSG_LEN];
            c2s_r.read_exact(&mut init_buf).unwrap();
            s2c_w.write_all(&init_buf).unwrap();
            s2c_w.flush().unwrap();
        });

        let client_res = client_handshake(s2c_r, c2s_w, &psk);
        reflector.join().unwrap();
        assert_eq!(
            client_res.err().expect("client should reject reflected Init").kind(),
            io::ErrorKind::PermissionDenied
        );
    }

    // RS-REC-01: Single-bit flip (ciphertext, tag, header rec_type, header ct_len) fails closed & latches failed=true
    #[test]
    fn rs_rec_01_single_bit_flip_fails_closed_and_latches() {
        let key = [0x42u8; 32];
        let records = make_encrypted_records(key, &[b"hello-world-secret-payload", b"second-valid"]);

        let cases: Vec<(&str, Box<dyn Fn(&mut Vec<u8>)>)> = vec![
            (
                "ciphertext bit flip",
                Box::new(|r: &mut Vec<u8>| {
                    r[RECORD_HEADER_LEN] ^= 0x01;
                }),
            ),
            (
                "tag bit flip",
                Box::new(|r: &mut Vec<u8>| {
                    let last = r.len() - 1;
                    r[last] ^= 0x80;
                }),
            ),
            (
                "header rec_type flip (DATA -> CLOSE)",
                Box::new(|r: &mut Vec<u8>| {
                    r[0] = RECORD_TYPE_CLOSE;
                }),
            ),
            (
                "header ct_len tamper (smaller valid ct_len >= TAG_LEN)",
                Box::new(|r: &mut Vec<u8>| {
                    let new_len = (TAG_LEN as u32).to_be_bytes();
                    r[1..5].copy_from_slice(&new_len);
                }),
            ),
        ];

        for (label, mutate) in cases {
            let mut wire = records[0].clone();
            mutate(&mut wire);
            // Append a second valid record to verify reader latches failed=true and won't recover
            wire.extend_from_slice(&records[1]);

            let mut reader = EncryptedReader::new(Cursor::new(wire), key);
            let mut out = [0u8; 64];
            let err1 = reader
                .read(&mut out)
                .expect_err(&format!("{label}: first read must fail"));
            assert_eq!(err1.kind(), io::ErrorKind::InvalidData, "{label}");
            assert!(reader.failed, "{label}: failed flag must be latched");

            let err2 = reader
                .read(&mut out)
                .expect_err(&format!("{label}: second read must stay failed"));
            assert_eq!(err2.kind(), io::ErrorKind::InvalidData, "{label}");
            assert!(
                err2.to_string().contains("already failed"),
                "{label}: expected latched error, got {err2}"
            );
        }
    }

    // RS-REC-02: Replay / reorder / drop / cross-direction reflection rejected
    #[test]
    fn rs_rec_02_replay_reorder_drop_and_cross_direction_rejected() {
        let key = [0x77u8; 32];
        let records = make_encrypted_records(key, &[b"msg-0", b"msg-1"]);

        // 1. Replay: [R0, R0]
        {
            let mut wire = Vec::new();
            wire.extend_from_slice(&records[0]);
            wire.extend_from_slice(&records[0]);
            let mut reader = EncryptedReader::new(Cursor::new(wire), key);
            let mut buf = [0u8; 32];
            let n = reader.read(&mut buf).unwrap();
            assert_eq!(&buf[..n], b"msg-0");
            let err = reader.read(&mut buf).unwrap_err();
            assert_eq!(err.kind(), io::ErrorKind::InvalidData);
            assert!(reader.failed);
        }

        // 2. Reorder: [R1, R0]
        {
            let mut wire = Vec::new();
            wire.extend_from_slice(&records[1]);
            wire.extend_from_slice(&records[0]);
            let mut reader = EncryptedReader::new(Cursor::new(wire), key);
            let mut buf = [0u8; 32];
            let err = reader.read(&mut buf).unwrap_err();
            assert_eq!(err.kind(), io::ErrorKind::InvalidData);
            assert!(reader.failed);
        }

        // 3. Drop: [R1]
        {
            let mut reader = EncryptedReader::new(Cursor::new(records[1].clone()), key);
            let mut buf = [0u8; 32];
            let err = reader.read(&mut buf).unwrap_err();
            assert_eq!(err.kind(), io::ErrorKind::InvalidData);
            assert!(reader.failed);
        }

        // 4. Cross-direction reflection (record encrypted with c2s key fed to s2c reader)
        {
            let psk = test_psk(0x99);
            let (k_c2s, k_s2c) = derive_session_keys(
                &[0xabu8; 32],
                &psk,
                &[0x04u8; PUBKEY_LEN],
                &[0x01u8; NONCE_LEN],
                &[0x04u8; PUBKEY_LEN],
                &[0x02u8; NONCE_LEN],
            );
            assert_ne!(k_c2s, k_s2c);
            let c2s_recs = make_encrypted_records(k_c2s, &[b"from-client"]);
            let mut client_reader = EncryptedReader::new(Cursor::new(c2s_recs[0].clone()), k_s2c);
            let mut buf = [0u8; 32];
            let err = client_reader.read(&mut buf).unwrap_err();
            assert_eq!(err.kind(), io::ErrorKind::InvalidData);
            assert!(client_reader.failed);
        }
    }

    // RS-REC-03: Malformed header (ct_len > MAX, ct_len < TAG_LEN, unknown rec_type)
    #[test]
    fn rs_rec_03_malformed_header_rejected() {
        let key = [0x33u8; 32];
        let bad_headers: Vec<(&str, [u8; RECORD_HEADER_LEN])> = vec![
            (
                "ct_len > MAX_RECORD_CIPHERTEXT",
                [
                    RECORD_TYPE_DATA,
                    ((MAX_RECORD_CIPHERTEXT as u32 + 1) >> 24) as u8,
                    ((MAX_RECORD_CIPHERTEXT as u32 + 1) >> 16) as u8,
                    ((MAX_RECORD_CIPHERTEXT as u32 + 1) >> 8) as u8,
                    (MAX_RECORD_CIPHERTEXT as u32 + 1) as u8,
                ],
            ),
            ("ct_len = 0 (< TAG_LEN)", [RECORD_TYPE_DATA, 0, 0, 0, 0]),
            (
                "ct_len = 15 (< TAG_LEN)",
                [RECORD_TYPE_DATA, 0, 0, 0, (TAG_LEN - 1) as u8],
            ),
            ("unknown rec_type = 0x00", [0x00, 0, 0, 0, TAG_LEN as u8]),
            ("unknown rec_type = 0x03", [0x03, 0, 0, 0, TAG_LEN as u8]),
            ("unknown rec_type = 0xff", [0xff, 0, 0, 0, TAG_LEN as u8]),
        ];

        for (label, hdr) in bad_headers {
            let mut wire = hdr.to_vec();
            wire.extend_from_slice(&[0u8; 32]);
            let mut reader = EncryptedReader::new(Cursor::new(wire), key);
            let mut out = [0u8; 16];
            let err = reader.read(&mut out).expect_err(label);
            assert_eq!(err.kind(), io::ErrorKind::InvalidData, "{label}");
            assert!(reader.failed, "{label}");
            let err2 = reader.read(&mut out).expect_err(label);
            assert_eq!(err2.kind(), io::ErrorKind::InvalidData, "{label}");
        }
    }

    // RS-REC-04: Authenticated CLOSE yields clean Ok(0) & post-close write returns BrokenPipe
    #[test]
    fn rs_rec_04_authenticated_close_and_post_close_write() {
        let key = [0x88u8; 32];
        let mut writer = EncryptedWriter::new(Vec::<u8>::new(), key);
        writer.write_all(b"final-msg").unwrap();
        writer.send_close().unwrap();
        // Idempotent second send_close
        writer.send_close().unwrap();

        // Post-close write must fail with BrokenPipe
        let write_err = writer.write(b"after-close").unwrap_err();
        assert_eq!(write_err.kind(), io::ErrorKind::BrokenPipe);

        let wire = std::mem::take(&mut writer.inner);
        let mut reader = EncryptedReader::new(Cursor::new(wire), key);

        let mut buf = [0u8; 32];
        let n = reader.read(&mut buf).unwrap();
        assert_eq!(&buf[..n], b"final-msg");

        // Authenticated CLOSE -> clean Ok(0)
        assert_eq!(reader.read(&mut buf).unwrap(), 0);
        // Subsequent read stays Ok(0) and not failed
        assert_eq!(reader.read(&mut buf).unwrap(), 0);
        assert!(!reader.failed);
    }

    // RS-REC-05: Truncated record body AND truncated 1..4-byte header return UnexpectedEof & latch failed=true
    #[test]
    fn rs_rec_05_truncated_body_and_header_return_unexpected_eof_and_latch() {
        let key = [0x55u8; 32];
        let records = make_encrypted_records(key, &[b"hello-truncated-record"]);
        let full = &records[0];

        // 1. Truncated record body (header intact, body cut short)
        {
            let truncated_body = full[..RECORD_HEADER_LEN + 5].to_vec();
            let mut reader = EncryptedReader::new(Cursor::new(truncated_body), key);
            let mut buf = [0u8; 32];
            let err = reader.read(&mut buf).unwrap_err();
            assert_eq!(err.kind(), io::ErrorKind::UnexpectedEof);
            assert!(reader.failed);
            let err2 = reader.read(&mut buf).unwrap_err();
            assert_eq!(err2.kind(), io::ErrorKind::InvalidData);
        }

        // 2. Truncated 1..4-byte header
        for trunc_len in 1..RECORD_HEADER_LEN {
            let truncated_hdr = full[..trunc_len].to_vec();
            let mut reader = EncryptedReader::new(Cursor::new(truncated_hdr), key);
            let mut buf = [0u8; 32];
            let err = reader.read(&mut buf).unwrap_err();
            assert_eq!(
                err.kind(),
                io::ErrorKind::UnexpectedEof,
                "truncated header len={trunc_len}"
            );
            assert!(reader.failed, "truncated header len={trunc_len}");
            let err2 = reader.read(&mut buf).unwrap_err();
            assert_eq!(
                err2.kind(),
                io::ErrorKind::InvalidData,
                "latched after truncated header len={trunc_len}"
            );
        }

        // 3. Clean 0-byte EOF at record boundary returns Ok(0)
        {
            let mut reader = EncryptedReader::new(Cursor::new(Vec::<u8>::new()), key);
            let mut buf = [0u8; 32];
            assert_eq!(reader.read(&mut buf).unwrap(), 0);
            assert!(!reader.failed);
        }
    }
}
