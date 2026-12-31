//! `shuvix-execd` 库形态 —— 与 `main.rs` 二进制共用同一套协议、握手与服务循环。
//! 同时编译为 `staticlib` 供 iOS 内嵌（宿主环境）链接。

pub mod crypto;
pub mod exec_ops;
pub mod rg_path;
pub mod fs_ops;
pub mod http_ops;
pub mod mcp_ops;
pub mod protocol;
pub mod pty_ops;
pub mod edit_ops;
pub mod read_ops;
pub mod spill;
pub mod server;
pub mod ssh_ops;
pub mod sys_ops;

#[cfg(unix)]
pub mod ffi;

use std::io::{self, Read, Write};
use zeroize::Zeroize;

pub fn read_psk_line<R: Read>(reader: &mut R) -> Result<[u8; crypto::PSK_LEN], String> {
    let mut line = Vec::with_capacity(crypto::PSK_LEN * 2 + 2);
    let mut byte = [0u8; 1];
    loop {
        match reader.read(&mut byte) {
            Ok(0) => break,
            Ok(_) => {
                if byte[0] == b'\n' {
                    break;
                }
                if line.len() > crypto::PSK_LEN * 2 + 8 {
                    line.zeroize();
                    return Err("PSK line is too long".into());
                }
                line.push(byte[0]);
            }
            Err(e) => {
                line.zeroize();
                return Err(format!("failed reading PSK line: {e}"));
            }
        }
    }
    let res = match std::str::from_utf8(&line) {
        Ok(s) => crypto::parse_psk_hex(s),
        Err(_) => Err("PSK line is not valid UTF-8".into()),
    };
    line.zeroize();
    res
}

/// 已拿 PSK 后的加密握手 + 服务循环（bin 与内嵌 ffi 共用）。
pub fn serve_with_psk<R, W>(
    reader: R,
    writer: W,
    mut key: [u8; crypto::PSK_LEN],
    allow_process: bool,
) -> io::Result<()>
where
    R: Read + Send + 'static,
    W: Write + Send + 'static,
{
    let hs = crypto::server_handshake(reader, writer, &key);
    key.zeroize();
    let (enc_r, enc_w) = hs?;
    server::serve_connection_with_options(enc_r, enc_w, None, || {}, allow_process)
}
