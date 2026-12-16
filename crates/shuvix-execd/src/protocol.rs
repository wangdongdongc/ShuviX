use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashMap;
use std::io::{self, Read, Write};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex};

pub const MAGIC: [u8; 2] = [b'S', b'X'];
pub const PROTOCOL_VERSION: u8 = 1;
pub const HEADER_AFTER_TOTAL_LEN: usize = 13; // 2 magic + 1 ver + 1 kind + 1 flags + 4 stream_id + 4 meta_len
pub const DEFAULT_MAX_FRAME_BYTES: usize = 16 * 1024 * 1024;
pub const INITIAL_STREAM_CREDIT: usize = 256 * 1024;

pub const FLAG_END_STREAM: u8 = 0x01;
pub const FLAG_HAS_BINARY: u8 = 0x02;

#[repr(u8)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FrameKind {
    Req = 0x01,
    ResOk = 0x02,
    ResErr = 0x03,
    StreamData = 0x04,
    StreamEnd = 0x05,
    Cancel = 0x06,
    Credit = 0x07,
    Notify = 0x08,
    Ping = 0x09,
    Pong = 0x0A,
}

impl FrameKind {
    pub fn from_u8(v: u8) -> Option<Self> {
        match v {
            0x01 => Some(Self::Req),
            0x02 => Some(Self::ResOk),
            0x03 => Some(Self::ResErr),
            0x04 => Some(Self::StreamData),
            0x05 => Some(Self::StreamEnd),
            0x06 => Some(Self::Cancel),
            0x07 => Some(Self::Credit),
            0x08 => Some(Self::Notify),
            0x09 => Some(Self::Ping),
            0x0A => Some(Self::Pong),
            _ => None,
        }
    }
}

#[derive(Debug, Clone)]
pub struct Frame {
    pub kind: FrameKind,
    pub flags: u8,
    pub stream_id: u32,
    pub meta: Vec<u8>,
    pub body: Vec<u8>,
}

impl Frame {
    pub fn with_json<T: Serialize>(kind: FrameKind, stream_id: u32, meta: &T, body: Vec<u8>) -> Self {
        let meta_bytes = serde_json::to_vec(meta).unwrap_or_else(|_| b"{}".to_vec());
        let mut flags = 0u8;
        if !body.is_empty() {
            flags |= FLAG_HAS_BINARY;
        }
        Self {
            kind,
            flags,
            stream_id,
            meta: meta_bytes,
            body,
        }
    }

    pub fn res_ok<T: Serialize>(stream_id: u32, result: &T, body: Vec<u8>) -> Self {
        #[derive(Serialize)]
        struct Wrap<'a, T> {
            result: &'a T,
        }
        Self::with_json(FrameKind::ResOk, stream_id, &Wrap { result }, body)
    }

    pub fn res_err(stream_id: u32, err: &SepError) -> Self {
        #[derive(Serialize)]
        struct Wrap<'a> {
            error: &'a SepError,
        }
        Self::with_json(FrameKind::ResErr, stream_id, &Wrap { error: err }, Vec::new())
    }

    pub fn stream_data(stream_id: u32, seq: u64, body: Vec<u8>) -> Self {
        #[derive(Serialize)]
        struct Meta {
            seq: u64,
        }
        Self::with_json(FrameKind::StreamData, stream_id, &Meta { seq }, body)
    }

    pub fn stream_end_ok<T: Serialize>(stream_id: u32, result: Option<&T>) -> Self {
        #[derive(Serialize)]
        struct Wrap<'a, T> {
            #[serde(skip_serializing_if = "Option::is_none")]
            result: Option<&'a T>,
        }
        let mut f = Self::with_json(FrameKind::StreamEnd, stream_id, &Wrap { result }, Vec::new());
        f.flags |= FLAG_END_STREAM;
        f
    }

    pub fn stream_end_err(stream_id: u32, err: &SepError) -> Self {
        #[derive(Serialize)]
        struct Wrap<'a> {
            error: &'a SepError,
        }
        let mut f = Self::with_json(FrameKind::StreamEnd, stream_id, &Wrap { error: err }, Vec::new());
        f.flags |= FLAG_END_STREAM;
        f
    }

    pub fn notify<T: Serialize>(event: &str, params: &T) -> Self {
        #[derive(Serialize)]
        struct Wrap<'a, T> {
            event: &'a str,
            params: &'a T,
        }
        Self::with_json(FrameKind::Notify, 0, &Wrap { event, params }, Vec::new())
    }

    pub fn pong(ts: u64) -> Self {
        #[derive(Serialize)]
        struct Wrap {
            ts: u64,
        }
        Self::with_json(FrameKind::Pong, 0, &Wrap { ts }, Vec::new())
    }
}

pub fn read_frame<R: Read>(reader: &mut R, max_frame_bytes: usize) -> io::Result<Option<Frame>> {
    let mut len_buf = [0u8; 4];
    match reader.read_exact(&mut len_buf) {
        Ok(()) => {}
        Err(e) if e.kind() == io::ErrorKind::UnexpectedEof => return Ok(None),
        Err(e) => return Err(e),
    }

    let total = u32::from_be_bytes(len_buf) as usize;
    if total < HEADER_AFTER_TOTAL_LEN || total > max_frame_bytes {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            format!("invalid SEP frame length: {total}"),
        ));
    }

    let mut hdr = [0u8; HEADER_AFTER_TOTAL_LEN];
    reader.read_exact(&mut hdr)?;

    if hdr[0] != MAGIC[0] || hdr[1] != MAGIC[1] {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            format!("invalid SEP frame magic: {:02x} {:02x}", hdr[0], hdr[1]),
        ));
    }
    if hdr[2] != PROTOCOL_VERSION {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            format!("unsupported SEP version: {}", hdr[2]),
        ));
    }
    let kind = FrameKind::from_u8(hdr[3]).ok_or_else(|| {
        io::Error::new(
            io::ErrorKind::InvalidData,
            format!("unknown SEP frame kind: {}", hdr[3]),
        )
    })?;
    let flags = hdr[4];
    let stream_id = u32::from_be_bytes([hdr[5], hdr[6], hdr[7], hdr[8]]);
    let meta_len = u32::from_be_bytes([hdr[9], hdr[10], hdr[11], hdr[12]]) as usize;

    let remaining = total - HEADER_AFTER_TOTAL_LEN;
    if meta_len > remaining {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            format!("meta_len {meta_len} exceeds remaining payload {remaining}"),
        ));
    }
    let body_len = remaining - meta_len;

    let mut meta = vec![0u8; meta_len];
    if meta_len > 0 {
        reader.read_exact(&mut meta)?;
    }
    let mut body = vec![0u8; body_len];
    if body_len > 0 {
        reader.read_exact(&mut body)?;
    }

    Ok(Some(Frame {
        kind,
        flags,
        stream_id,
        meta,
        body,
    }))
}

pub fn write_frame<W: Write>(writer: &mut W, frame: &Frame) -> io::Result<()> {
    let total = HEADER_AFTER_TOTAL_LEN + frame.meta.len() + frame.body.len();
    let total_u32 = u32::try_from(total).map_err(|_| {
        io::Error::new(io::ErrorKind::InvalidInput, "SEP frame exceeds u32 length")
    })?;
    let meta_len_u32 = u32::try_from(frame.meta.len()).map_err(|_| {
        io::Error::new(io::ErrorKind::InvalidInput, "SEP meta exceeds u32 length")
    })?;

    let mut header = [0u8; 4 + HEADER_AFTER_TOTAL_LEN];
    header[0..4].copy_from_slice(&total_u32.to_be_bytes());
    header[4..6].copy_from_slice(&MAGIC);
    header[6] = PROTOCOL_VERSION;
    header[7] = frame.kind as u8;
    header[8] = frame.flags;
    header[9..13].copy_from_slice(&frame.stream_id.to_be_bytes());
    header[13..17].copy_from_slice(&meta_len_u32.to_be_bytes());

    writer.write_all(&header)?;
    if !frame.meta.is_empty() {
        writer.write_all(&frame.meta)?;
    }
    if !frame.body.is_empty() {
        writer.write_all(&frame.body)?;
    }
    writer.flush()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SepError {
    pub code: String,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub os_errno: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub retryable: Option<bool>,
}

impl SepError {
    pub fn new(code: impl Into<String>, message: impl Into<String>) -> Self {
        Self {
            code: code.into(),
            message: message.into(),
            os_errno: None,
            retryable: None,
        }
    }

    pub fn from_io(err: io::Error) -> Self {
        let os_errno = err.raw_os_error();
        let code = match err.kind() {
            io::ErrorKind::NotFound => "ENOENT",
            io::ErrorKind::PermissionDenied => "EACCES",
            io::ErrorKind::AlreadyExists => "EEXIST",
            io::ErrorKind::InvalidInput => "EINVAL",
            io::ErrorKind::TimedOut => "TIMEOUT",
            _ => match os_errno {
                #[cfg(unix)]
                Some(libc::ENOENT) => "ENOENT",
                #[cfg(unix)]
                Some(libc::EACCES) => "EACCES",
                #[cfg(unix)]
                Some(libc::EPERM) => "EPERM",
                #[cfg(unix)]
                Some(libc::EISDIR) => "EISDIR",
                #[cfg(unix)]
                Some(libc::ENOTDIR) => "ENOTDIR",
                #[cfg(unix)]
                Some(libc::EEXIST) => "EEXIST",
                #[cfg(unix)]
                Some(libc::ENOTEMPTY) => "ENOTEMPTY",
                #[cfg(unix)]
                Some(libc::EXDEV) => "EXDEV",
                _ => "INTERNAL",
            },
        };
        Self {
            code: code.to_string(),
            message: err.to_string(),
            os_errno,
            retryable: None,
        }
    }
}

#[derive(Debug, Deserialize)]
pub struct ReqMeta {
    pub method: String,
    #[serde(default)]
    pub params: Value,
}

#[derive(Debug, Deserialize)]
pub struct CreditMeta {
    pub bytes: u32,
}

#[derive(Debug, Deserialize)]
pub struct PingMeta {
    #[serde(default)]
    pub ts: u64,
}

/// Per-stream credit window for flow-controlled server->client streams.
pub struct CreditGate {
    state: Mutex<(usize, bool)>, // (available_bytes, closed)
    cvar: Condvar,
}

impl CreditGate {
    pub fn new(initial: usize) -> Arc<Self> {
        Arc::new(Self {
            state: Mutex::new((initial, false)),
            cvar: Condvar::new(),
        })
    }

    pub fn add_credit(&self, bytes: usize) {
        let mut guard = self.state.lock().unwrap();
        guard.0 = guard.0.saturating_add(bytes);
        self.cvar.notify_all();
    }

    pub fn close(&self) {
        let mut guard = self.state.lock().unwrap();
        guard.1 = true;
        self.cvar.notify_all();
    }

    /// Wait until at least 1 byte of credit is available or stream is closed/cancelled.
    /// Returns the number of bytes granted (at most `want`), or `0` if closed/cancelled.
    pub fn acquire(&self, want: usize, cancel: &AtomicBool) -> usize {
        if want == 0 {
            return 0;
        }
        let mut guard = self.state.lock().unwrap();
        while guard.0 == 0 && !guard.1 && !cancel.load(Ordering::Relaxed) {
            let (g, _) = self
                .cvar
                .wait_timeout(guard, std::time::Duration::from_millis(50))
                .unwrap();
            guard = g;
        }
        if guard.1 || cancel.load(Ordering::Relaxed) {
            return 0;
        }
        let take = guard.0.min(want);
        guard.0 -= take;
        take
    }
}

#[derive(Default)]
pub struct StreamRegistry {
    inner: Mutex<HashMap<u32, StreamControl>>,
}

pub struct StreamControl {
    pub cancel: Arc<AtomicBool>,
    pub credit: Option<Arc<CreditGate>>,
}

impl StreamRegistry {
    pub fn register(&self, stream_id: u32, with_credit: bool) -> (Arc<AtomicBool>, Option<Arc<CreditGate>>) {
        let cancel = Arc::new(AtomicBool::new(false));
        let credit = if with_credit {
            Some(CreditGate::new(INITIAL_STREAM_CREDIT))
        } else {
            None
        };
        self.inner.lock().unwrap().insert(
            stream_id,
            StreamControl {
                cancel: Arc::clone(&cancel),
                credit: credit.clone(),
            },
        );
        (cancel, credit)
    }

    pub fn cancel(&self, stream_id: u32) {
        if let Some(ctrl) = self.inner.lock().unwrap().get(&stream_id) {
            ctrl.cancel.store(true, Ordering::Relaxed);
            if let Some(gate) = &ctrl.credit {
                gate.close();
            }
        }
    }

    pub fn add_credit(&self, stream_id: u32, bytes: usize) {
        if let Some(ctrl) = self.inner.lock().unwrap().get(&stream_id) {
            if let Some(gate) = &ctrl.credit {
                gate.add_credit(bytes);
            }
        }
    }

    pub fn remove(&self, stream_id: u32) {
        if let Some(ctrl) = self.inner.lock().unwrap().remove(&stream_id) {
            if let Some(gate) = &ctrl.credit {
                gate.close();
            }
        }
    }

    pub fn cancel_all(&self) {
        let map = self.inner.lock().unwrap();
        for ctrl in map.values() {
            ctrl.cancel.store(true, Ordering::Relaxed);
            if let Some(gate) = &ctrl.credit {
                gate.close();
            }
        }
    }
}

/// Constant-time byte comparison to prevent timing side-channels on auth tokens.
pub fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}
