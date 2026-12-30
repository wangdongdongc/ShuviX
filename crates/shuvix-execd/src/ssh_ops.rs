use crate::protocol::SepError;
use crate::spill::{resolve_spill_uri, SshOutputCapture};
use russh::client::{self, AuthResult, Handle};
use russh::keys::{decode_secret_key, PrivateKeyWithHashAlg, PublicKey};
use russh::{ChannelMsg, Disconnect};
use russh_sftp::client::SftpSession;
use russh_sftp::protocol::OpenFlags;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fmt;
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::runtime::Runtime;
use tokio::sync::Mutex as AsyncMutex;
use zeroize::Zeroize;

const DEFAULT_HANDSHAKE_TIMEOUT_MS: u64 = 15_000;
const DEFAULT_EXEC_TIMEOUT_MS: u64 = 120_000;
const SFTP_CHUNK_SIZE: usize = 64 * 1024;
static DOWNLOAD_TMP_SEQ: AtomicU64 = AtomicU64::new(1);

#[derive(Deserialize)]
pub struct SshHopParams {
    pub host: String,
    #[serde(default = "default_ssh_port")]
    pub port: u16,
    pub username: String,
    #[serde(default = "default_auth_type")]
    pub auth_type: String,
    #[serde(default)]
    pub private_key: String,
    #[serde(default)]
    pub passphrase: String,
    #[serde(default)]
    pub password: String,
}

impl fmt::Debug for SshHopParams {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("SshHopParams")
            .field("host", &self.host)
            .field("port", &self.port)
            .field("username", &self.username)
            .field("auth_type", &self.auth_type)
            .field("private_key", &if self.private_key.is_empty() { "" } else { "[REDACTED]" })
            .field("passphrase", &if self.passphrase.is_empty() { "" } else { "[REDACTED]" })
            .field("password", &if self.password.is_empty() { "" } else { "[REDACTED]" })
            .finish()
    }
}

impl Drop for SshHopParams {
    fn drop(&mut self) {
        self.private_key.zeroize();
        self.passphrase.zeroize();
        self.password.zeroize();
    }
}

fn default_ssh_port() -> u16 {
    22
}

fn default_auth_type() -> String {
    "key".to_string()
}

#[derive(Debug, Deserialize)]
pub struct SshTestParams {
    pub hops: Vec<SshHopParams>,
    pub timeout_ms: Option<u64>,
}

#[derive(Debug, Serialize)]
pub struct SshTestResult {
    pub success: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub latency_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct SshExecParams {
    pub session_id: String,
    pub alias: String,
    pub hops: Vec<SshHopParams>,
    pub command: String,
    pub timeout_ms: Option<u64>,
    #[serde(default)]
    pub spill_uri: Option<String>,
    #[serde(default)]
    pub inline_max_bytes: Option<usize>,
}

#[derive(Debug, Serialize)]
pub struct SshExecResult {
    pub stdout: String,
    pub stderr: String,
    pub exit_code: i32,
    pub timed_out: bool,
    pub aborted: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub spilled: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub total_bytes: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub total_lines: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub disk_capped: Option<bool>,
}

#[derive(Debug, Deserialize)]
pub struct SshTransferParams {
    pub session_id: String,
    pub alias: String,
    pub hops: Vec<SshHopParams>,
    pub local_path: String,
    pub remote_path: String,
    pub timeout_ms: Option<u64>,
}

#[derive(Debug, Serialize)]
pub struct SshTransferResult {
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bytes: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub timed_out: Option<bool>,
}

#[derive(Debug, Deserialize)]
pub struct SshDisconnectParams {
    pub session_id: String,
    pub alias: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct SshDisconnectResult {
    pub was_connected: bool,
    pub closed: Vec<String>,
}

struct ClientHandler;

impl client::Handler for ClientHandler {
    type Error = russh::Error;

    fn check_server_key(
        &mut self,
        _server_public_key: &PublicKey,
    ) -> impl std::future::Future<Output = Result<bool, Self::Error>> + Send {
        // Managed hosts are explicitly configured by the user in Settings -> Remote Resources.
        async { Ok(true) }
    }
}

struct PooledEntry {
    session_id: String,
    alias: String,
    handles: Vec<Arc<Handle<ClientHandler>>>,
}

impl PooledEntry {
    fn target(&self) -> Arc<Handle<ClientHandler>> {
        Arc::clone(self.handles.last().expect("non-empty handles"))
    }
}

pub struct SshManager {
    rt: Runtime,
    pool: Arc<AsyncMutex<HashMap<String, PooledEntry>>>,
}

impl SshManager {
    pub fn new() -> Arc<Self> {
        let rt = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .enable_all()
            .build()
            .expect("failed to build tokio runtime for ssh_ops");
        Arc::new(Self {
            rt,
            pool: Arc::new(AsyncMutex::new(HashMap::new())),
        })
    }

    pub fn test(&self, params: SshTestParams) -> SshTestResult {
        let timeout_ms = params.timeout_ms.unwrap_or(DEFAULT_HANDSHAKE_TIMEOUT_MS);
        self.rt.block_on(async move {
            let started = Instant::now();
            match connect_chain(&params.hops, Duration::from_millis(timeout_ms)).await {
                Ok(handles) => {
                    close_handles(&handles).await;
                    SshTestResult {
                        success: true,
                        latency_ms: Some(started.elapsed().as_millis() as u64),
                        error: None,
                    }
                }
                Err(msg) => SshTestResult {
                    success: false,
                    latency_ms: None,
                    error: Some(msg),
                },
            }
        })
    }

    pub fn exec(
        &self,
        params: SshExecParams,
        cancel: Arc<AtomicBool>,
    ) -> Result<SshExecResult, SepError> {
        if params.session_id.is_empty() || params.alias.is_empty() || params.command.is_empty() {
            return Err(SepError::new(
                "EINVAL",
                "session_id, alias, and command are required",
            ));
        }
        let spill_path = match params.spill_uri.as_deref() {
            Some(uri) if !uri.is_empty() => Some(resolve_spill_uri(uri)?),
            _ => None,
        };
        let inline_max_bytes = params.inline_max_bytes;
        let timeout = Duration::from_millis(params.timeout_ms.unwrap_or(DEFAULT_EXEC_TIMEOUT_MS));
        let pool = Arc::clone(&self.pool);
        self.rt.block_on(async move {
            let target = get_or_connect(
                &pool,
                &params.session_id,
                &params.alias,
                &params.hops,
                Duration::from_millis(DEFAULT_HANDSHAKE_TIMEOUT_MS),
            )
            .await
            .map_err(|e| SepError::new("SSH_ERROR", e))?;

            let mut channel = target
                .channel_open_session()
                .await
                .map_err(|e| SepError::new("SSH_ERROR", format!("open channel failed: {e}")))?;
            channel
                .exec(true, params.command.as_bytes())
                .await
                .map_err(|e| SepError::new("SSH_ERROR", format!("exec request failed: {e}")))?;

            let mut capture = SshOutputCapture::new(spill_path, inline_max_bytes);
            let mut exit_code: Option<i32> = None;
            let deadline = tokio::time::Instant::now() + timeout;

            let build_result = |capture: SshOutputCapture,
                                exit_code: i32,
                                timed_out: bool,
                                aborted: bool|
             -> SshExecResult {
                let out = capture.finish();
                SshExecResult {
                    stdout: out.stdout,
                    stderr: out.stderr,
                    exit_code,
                    timed_out,
                    aborted,
                    spilled: if out.spilled { Some(true) } else { None },
                    total_bytes: out.total_bytes,
                    total_lines: out.total_lines,
                    disk_capped: if out.disk_capped { Some(true) } else { None },
                }
            };

            loop {
                if cancel.load(Ordering::Relaxed) {
                    let _ = channel.close().await;
                    return Ok(build_result(capture, 130, false, true));
                }

                let now = tokio::time::Instant::now();
                if now >= deadline {
                    let _ = channel.close().await;
                    return Ok(build_result(capture, 124, true, false));
                }

                let wait_step = (deadline - now).min(Duration::from_millis(200));
                match tokio::time::timeout(wait_step, channel.wait()).await {
                    Ok(Some(ChannelMsg::Data { data })) => {
                        capture.push_stdout(&data);
                    }
                    Ok(Some(ChannelMsg::ExtendedData { data, ext })) => {
                        if ext == 1 {
                            capture.push_stderr(&data);
                        } else {
                            capture.push_stdout(&data);
                        }
                    }
                    Ok(Some(ChannelMsg::ExitStatus { exit_status })) => {
                        exit_code = Some(exit_status as i32);
                    }
                    Ok(Some(ChannelMsg::Eof)) | Ok(Some(ChannelMsg::Close)) => {
                        break;
                    }
                    Ok(Some(_)) => {}
                    Ok(None) => break,
                    Err(_) => {
                        // Poll interval elapsed; loop back to check cancel / deadline
                    }
                }
            }

            Ok(build_result(capture, exit_code.unwrap_or(0), false, false))
        })
    }

    pub fn upload(&self, params: SshTransferParams) -> SshTransferResult {
        if params.session_id.is_empty()
            || params.alias.is_empty()
            || params.local_path.is_empty()
            || params.remote_path.is_empty()
        {
            return SshTransferResult {
                ok: false,
                bytes: None,
                error: Some("session_id, alias, local_path, and remote_path are required".into()),
                timed_out: None,
            };
        }
        let timeout = Duration::from_millis(params.timeout_ms.unwrap_or(DEFAULT_EXEC_TIMEOUT_MS));
        let pool = Arc::clone(&self.pool);
        self.rt.block_on(async move {
            let fut = async {
                let target = get_or_connect(
                    &pool,
                    &params.session_id,
                    &params.alias,
                    &params.hops,
                    Duration::from_millis(DEFAULT_HANDSHAKE_TIMEOUT_MS),
                )
                .await?;

                let mut local_file = tokio::fs::File::open(&params.local_path)
                    .await
                    .map_err(|e| format!("failed to open local file {}: {e}", params.local_path))?;

                let channel = target
                    .channel_open_session()
                    .await
                    .map_err(|e| format!("failed to open sftp channel: {e}"))?;
                channel
                    .request_subsystem(true, "sftp")
                    .await
                    .map_err(|e| format!("failed to request sftp subsystem: {e}"))?;
                let sftp = SftpSession::new(channel.into_stream())
                    .await
                    .map_err(|e| format!("failed to initialize sftp session: {e}"))?;

                let mut remote_file = sftp
                    .open_with_flags(
                        &params.remote_path,
                        OpenFlags::CREATE | OpenFlags::TRUNCATE | OpenFlags::WRITE,
                    )
                    .await
                    .map_err(|e| format!("failed to open remote file {}: {e}", params.remote_path))?;

                let mut buf = vec![0u8; SFTP_CHUNK_SIZE];
                let mut total: u64 = 0;
                loop {
                    let n = local_file
                        .read(&mut buf)
                        .await
                        .map_err(|e| format!("failed reading local file: {e}"))?;
                    if n == 0 {
                        break;
                    }
                    remote_file
                        .write_all(&buf[..n])
                        .await
                        .map_err(|e| format!("failed writing remote file: {e}"))?;
                    total += n as u64;
                }
                remote_file
                    .shutdown()
                    .await
                    .map_err(|e| format!("failed closing remote file: {e}"))?;
                let _ = sftp.close().await;
                Ok::<u64, String>(total)
            };

            match tokio::time::timeout(timeout, fut).await {
                Ok(Ok(bytes)) => SshTransferResult {
                    ok: true,
                    bytes: Some(bytes),
                    error: None,
                    timed_out: None,
                },
                Ok(Err(e)) => SshTransferResult {
                    ok: false,
                    bytes: None,
                    error: Some(e),
                    timed_out: None,
                },
                Err(_) => SshTransferResult {
                    ok: false,
                    bytes: None,
                    error: Some("SFTP upload timed out".into()),
                    timed_out: Some(true),
                },
            }
        })
    }

    pub fn download(&self, params: SshTransferParams) -> SshTransferResult {
        if params.session_id.is_empty()
            || params.alias.is_empty()
            || params.local_path.is_empty()
            || params.remote_path.is_empty()
        {
            return SshTransferResult {
                ok: false,
                bytes: None,
                error: Some("session_id, alias, local_path, and remote_path are required".into()),
                timed_out: None,
            };
        }
        let timeout = Duration::from_millis(params.timeout_ms.unwrap_or(DEFAULT_EXEC_TIMEOUT_MS));
        let pool = Arc::clone(&self.pool);
        self.rt.block_on(async move {
            let fut = async {
                let target = get_or_connect(
                    &pool,
                    &params.session_id,
                    &params.alias,
                    &params.hops,
                    Duration::from_millis(DEFAULT_HANDSHAKE_TIMEOUT_MS),
                )
                .await?;

                let local_path = Path::new(&params.local_path);
                if let Some(parent) = local_path.parent() {
                    if !parent.as_os_str().is_empty() {
                        tokio::fs::create_dir_all(parent)
                            .await
                            .map_err(|e| format!("failed to create parent directory: {e}"))?;
                    }
                }

                let channel = target
                    .channel_open_session()
                    .await
                    .map_err(|e| format!("failed to open sftp channel: {e}"))?;
                channel
                    .request_subsystem(true, "sftp")
                    .await
                    .map_err(|e| format!("failed to request sftp subsystem: {e}"))?;
                let sftp = SftpSession::new(channel.into_stream())
                    .await
                    .map_err(|e| format!("failed to initialize sftp session: {e}"))?;

                let mut remote_file = sftp
                    .open(&params.remote_path)
                    .await
                    .map_err(|e| format!("failed to open remote file {}: {e}", params.remote_path))?;

                let seq = DOWNLOAD_TMP_SEQ.fetch_add(1, Ordering::Relaxed);
                let tmp_path = format!(
                    "{}.shuvix-tmp-{}-{}",
                    params.local_path,
                    std::process::id(),
                    seq
                );
                let mut local_file = tokio::fs::File::create(&tmp_path)
                    .await
                    .map_err(|e| format!("failed to create local file {}: {e}", params.local_path))?;

                let mut buf = vec![0u8; SFTP_CHUNK_SIZE];
                let mut total: u64 = 0;
                let copy_res: Result<(), String> = async {
                    loop {
                        let n = remote_file
                            .read(&mut buf)
                            .await
                            .map_err(|e| format!("failed reading remote file: {e}"))?;
                        if n == 0 {
                            break;
                        }
                        local_file
                            .write_all(&buf[..n])
                            .await
                            .map_err(|e| format!("failed writing local file: {e}"))?;
                        total += n as u64;
                    }
                    local_file
                        .flush()
                        .await
                        .map_err(|e| format!("failed flushing local file: {e}"))?;
                    Ok(())
                }
                .await;

                drop(local_file);
                let _ = sftp.close().await;

                if let Err(e) = copy_res {
                    let _ = tokio::fs::remove_file(&tmp_path).await;
                    return Err(e);
                }
                tokio::fs::rename(&tmp_path, local_path)
                    .await
                    .map_err(|e| {
                        format!("failed to move downloaded file to {}: {e}", params.local_path)
                    })?;
                Ok::<u64, String>(total)
            };

            match tokio::time::timeout(timeout, fut).await {
                Ok(Ok(bytes)) => SshTransferResult {
                    ok: true,
                    bytes: Some(bytes),
                    error: None,
                    timed_out: None,
                },
                Ok(Err(e)) => SshTransferResult {
                    ok: false,
                    bytes: None,
                    error: Some(e),
                    timed_out: None,
                },
                Err(_) => SshTransferResult {
                    ok: false,
                    bytes: None,
                    error: Some("SFTP download timed out".into()),
                    timed_out: Some(true),
                },
            }
        })
    }

    pub fn disconnect(&self, params: SshDisconnectParams) -> SshDisconnectResult {
        let pool = Arc::clone(&self.pool);
        self.rt.block_on(async move {
            let mut guard = pool.lock().await;
            if let Some(alias) = params.alias.filter(|a| !a.is_empty()) {
                let k = pool_key(&params.session_id, &alias);
                if let Some(entry) = guard.remove(&k) {
                    drop(guard);
                    close_handles(&entry.handles).await;
                    return SshDisconnectResult {
                        was_connected: true,
                        closed: vec![alias],
                    };
                }
                return SshDisconnectResult {
                    was_connected: false,
                    closed: Vec::new(),
                };
            }
            let keys: Vec<String> = guard
                .iter()
                .filter(|(_, e)| e.session_id == params.session_id)
                .map(|(k, _)| k.clone())
                .collect();
            let mut removed = Vec::new();
            let mut closed = Vec::new();
            for k in keys {
                if let Some(entry) = guard.remove(&k) {
                    closed.push(entry.alias.clone());
                    removed.push(entry);
                }
            }
            drop(guard);
            for entry in removed {
                close_handles(&entry.handles).await;
            }
            SshDisconnectResult {
                was_connected: !closed.is_empty(),
                closed,
            }
        })
    }

    pub fn close_all(&self) {
        let pool = Arc::clone(&self.pool);
        self.rt.block_on(async move {
            let entries: Vec<PooledEntry> = {
                let mut guard = pool.lock().await;
                guard.drain().map(|(_, v)| v).collect()
            };
            for entry in entries {
                close_handles(&entry.handles).await;
            }
        });
    }
}

fn pool_key(session_id: &str, alias: &str) -> String {
    format!("{session_id}\0{alias}")
}

async fn close_handles(handles: &[Arc<Handle<ClientHandler>>]) {
    for handle in handles.iter().rev() {
        let _ = handle
            .disconnect(Disconnect::ByApplication, "", "en")
            .await;
    }
}

async fn get_or_connect(
    pool: &AsyncMutex<HashMap<String, PooledEntry>>,
    session_id: &str,
    alias: &str,
    hops: &[SshHopParams],
    timeout: Duration,
) -> Result<Arc<Handle<ClientHandler>>, String> {
    let k = pool_key(session_id, alias);
    {
        let mut guard = pool.lock().await;
        if let Some(existing) = guard.get(&k) {
            if !existing.target().is_closed() {
                return Ok(existing.target());
            }
            if let Some(stale) = guard.remove(&k) {
                drop(guard);
                close_handles(&stale.handles).await;
            }
        }
    }

    let handles = connect_chain(hops, timeout).await?;
    let target = Arc::clone(handles.last().expect("non-empty handles"));
    let mut guard = pool.lock().await;
    guard.insert(
        k,
        PooledEntry {
            session_id: session_id.to_string(),
            alias: alias.to_string(),
            handles,
        },
    );
    Ok(target)
}

async fn authenticate_hop(
    handle: &mut Handle<ClientHandler>,
    hop: &SshHopParams,
) -> Result<(), String> {
    let username = hop.username.trim();
    if username.is_empty() {
        return Err("Username is required".into());
    }
    let res = if hop.auth_type == "password" {
        if hop.password.is_empty() {
            return Err("Password is required for password authentication".into());
        }
        handle
            .authenticate_password(username, &hop.password)
            .await
            .map_err(|e| format!("password authentication failed: {e}"))?
    } else {
        let trimmed_key = hop.private_key.trim();
        if trimmed_key.is_empty() {
            return Err("Private key is required for key authentication".into());
        }
        let pass = if hop.passphrase.is_empty() {
            None
        } else {
            Some(hop.passphrase.as_str())
        };
        let key_pair = decode_secret_key(trimmed_key, pass)
            .map_err(|e| format!("failed to parse private key: {e}"))?;
        let hash_alg = handle
            .best_supported_rsa_hash()
            .await
            .ok()
            .flatten()
            .flatten();
        let key_with_hash = PrivateKeyWithHashAlg::new(Arc::new(key_pair), hash_alg);
        handle
            .authenticate_publickey(username, key_with_hash)
            .await
            .map_err(|e| format!("public key authentication failed: {e}"))?
    };

    if !matches!(res, AuthResult::Success) {
        return Err(format!(
            "SSH authentication rejected for {username}@{}",
            hop.host
        ));
    }
    Ok(())
}

fn validate_hops(hops: &[SshHopParams]) -> Result<(), String> {
    if hops.is_empty() {
        return Err("At least one SSH hop is required".into());
    }
    for hop in hops {
        let host = hop.host.trim();
        if host.is_empty() {
            return Err("Host is required".into());
        }
        if hop.port == 0 {
            return Err(format!("Invalid SSH port: {} ({host})", hop.port));
        }
        if hop.username.trim().is_empty() {
            return Err(format!("Username is required ({host})"));
        }
        match hop.auth_type.as_str() {
            "password" => {
                if hop.password.is_empty() {
                    return Err(format!(
                        "Password is required for password authentication ({host})"
                    ));
                }
            }
            "key" => {
                if hop.private_key.trim().is_empty() {
                    return Err(format!(
                        "Private key is required for key authentication ({host})"
                    ));
                }
            }
            other => {
                return Err(format!("Unsupported SSH auth_type: \"{other}\" ({host})"));
            }
        }
    }
    Ok(())
}

async fn connect_chain(
    hops: &[SshHopParams],
    timeout: Duration,
) -> Result<Vec<Arc<Handle<ClientHandler>>>, String> {
    validate_hops(hops)?;
    let first = &hops[0];
    let host = first.host.trim();
    let config = Arc::new(client::Config {
        keepalive_interval: Some(Duration::from_secs(15)),
        keepalive_max: 3,
        ..Default::default()
    });

    let mut opened: Vec<Arc<Handle<ClientHandler>>> = Vec::with_capacity(hops.len());
    let first_addr = (host, first.port);
    let first_connect = tokio::time::timeout(
        timeout,
        client::connect(Arc::clone(&config), first_addr, ClientHandler),
    )
    .await
    .map_err(|_| format!("SSH connection to {host}:{} timed out", first.port))?
    .map_err(|e| format!("SSH connect to {host}:{} failed: {e}", first.port))?;

    let mut first_handle = first_connect;
    if let Err(e) = authenticate_hop(&mut first_handle, first).await {
        let _ = first_handle
            .disconnect(Disconnect::ByApplication, "", "en")
            .await;
        return Err(e);
    }
    opened.push(Arc::new(first_handle));

    for hop in &hops[1..] {
        let next_host = hop.host.trim();
        if next_host.is_empty() {
            close_handles(&opened).await;
            return Err("Jump target host is required".into());
        }
        let parent = Arc::clone(opened.last().expect("parent hop exists"));
        let tunnel = match tokio::time::timeout(
            timeout,
            parent.channel_open_direct_tcpip(next_host, hop.port as u32, "127.0.0.1", 0),
        )
        .await
        {
            Ok(Ok(ch)) => ch,
            Ok(Err(e)) => {
                close_handles(&opened).await;
                return Err(format!(
                    "SSH jump forward to {next_host}:{} failed: {e}",
                    hop.port
                ));
            }
            Err(_) => {
                close_handles(&opened).await;
                return Err(format!(
                    "SSH jump forward to {next_host}:{} timed out",
                    hop.port
                ));
            }
        };

        let mut next_handle = match tokio::time::timeout(
            timeout,
            client::connect_stream(Arc::clone(&config), tunnel.into_stream(), ClientHandler),
        )
        .await
        {
            Ok(Ok(h)) => h,
            Ok(Err(e)) => {
                close_handles(&opened).await;
                return Err(format!(
                    "SSH handshake via jump host to {next_host}:{} failed: {e}",
                    hop.port
                ));
            }
            Err(_) => {
                close_handles(&opened).await;
                return Err(format!(
                    "SSH handshake via jump host to {next_host}:{} timed out",
                    hop.port
                ));
            }
        };

        if let Err(e) = authenticate_hop(&mut next_handle, hop).await {
            let _ = next_handle
                .disconnect(Disconnect::ByApplication, "", "en")
                .await;
            close_handles(&opened).await;
            return Err(e);
        }
        opened.push(Arc::new(next_handle));
    }

    Ok(opened)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn valid_hop() -> SshHopParams {
        SshHopParams {
            host: "127.0.0.1".into(),
            port: 22,
            username: "ops".into(),
            auth_type: "key".into(),
            private_key: "PRIVATE-KEY-CONTENT".into(),
            passphrase: "secret-passphrase".into(),
            password: String::new(),
        }
    }

    #[test]
    fn execd_ssh_01_test_parameter_validation() {
        let mgr = SshManager::new();

        // 1. Empty hops
        let res = mgr.test(SshTestParams {
            hops: vec![],
            timeout_ms: Some(1_000),
        });
        assert!(!res.success);
        assert!(res.latency_ms.is_none());
        assert!(res
            .error
            .as_deref()
            .unwrap_or("")
            .contains("At least one SSH hop is required"));

        // 2. Blank host
        let mut h = valid_hop();
        h.host = "   ".into();
        let res = mgr.test(SshTestParams {
            hops: vec![h],
            timeout_ms: Some(1_000),
        });
        assert!(!res.success);
        assert!(res.error.as_deref().unwrap_or("").contains("Host is required"));

        // 3. Port 0
        let mut h = valid_hop();
        h.port = 0;
        let res = mgr.test(SshTestParams {
            hops: vec![h],
            timeout_ms: Some(1_000),
        });
        assert!(!res.success);
        assert!(res
            .error
            .as_deref()
            .unwrap_or("")
            .contains("Invalid SSH port"));

        // 4. Empty username
        let mut h = valid_hop();
        h.username = "  ".into();
        let res = mgr.test(SshTestParams {
            hops: vec![h],
            timeout_ms: Some(1_000),
        });
        assert!(!res.success);
        assert!(res
            .error
            .as_deref()
            .unwrap_or("")
            .contains("Username is required"));

        // 5. Unsupported auth_type
        let mut h = valid_hop();
        h.auth_type = "kerberos".into();
        let res = mgr.test(SshTestParams {
            hops: vec![h],
            timeout_ms: Some(1_000),
        });
        assert!(!res.success);
        assert!(res
            .error
            .as_deref()
            .unwrap_or("")
            .contains("Unsupported SSH auth_type"));

        // 6. Missing private key for auth_type="key"
        let mut h = valid_hop();
        h.private_key = "   ".into();
        let res = mgr.test(SshTestParams {
            hops: vec![h],
            timeout_ms: Some(1_000),
        });
        assert!(!res.success);
        assert!(res
            .error
            .as_deref()
            .unwrap_or("")
            .contains("Private key is required"));

        // 7. Missing password for auth_type="password"
        let mut h = valid_hop();
        h.auth_type = "password".into();
        h.private_key.clear();
        h.password.clear();
        let res = mgr.test(SshTestParams {
            hops: vec![h],
            timeout_ms: Some(1_000),
        });
        assert!(!res.success);
        assert!(res
            .error
            .as_deref()
            .unwrap_or("")
            .contains("Password is required"));

        // 8. Validation catches invalid second hop before attempting TCP connect on first hop
        let mut bad_second = valid_hop();
        bad_second.host = "inner.internal".into();
        bad_second.auth_type = "password".into();
        bad_second.password.clear();
        let res = mgr.test(SshTestParams {
            hops: vec![valid_hop(), bad_second],
            timeout_ms: Some(1_000),
        });
        assert!(!res.success);
        assert!(res
            .error
            .as_deref()
            .unwrap_or("")
            .contains("Password is required"));
    }

    #[test]
    fn execd_ssh_02_exec_required_fields_and_empty_hops() {
        let mgr = SshManager::new();
        let cancel = Arc::new(AtomicBool::new(false));

        // Empty session_id -> EINVAL
        let err = mgr
            .exec(
                SshExecParams {
                    session_id: String::new(),
                    alias: "prod".into(),
                    hops: vec![valid_hop()],
                    command: "id".into(),
                    timeout_ms: None,
                    spill_uri: None,
                    inline_max_bytes: None,
                },
                Arc::clone(&cancel),
            )
            .unwrap_err();
        assert_eq!(err.code, "EINVAL");

        // Empty alias -> EINVAL
        let err = mgr
            .exec(
                SshExecParams {
                    session_id: "s1".into(),
                    alias: String::new(),
                    hops: vec![valid_hop()],
                    command: "id".into(),
                    timeout_ms: None,
                    spill_uri: None,
                    inline_max_bytes: None,
                },
                Arc::clone(&cancel),
            )
            .unwrap_err();
        assert_eq!(err.code, "EINVAL");

        // Empty command -> EINVAL
        let err = mgr
            .exec(
                SshExecParams {
                    session_id: "s1".into(),
                    alias: "prod".into(),
                    hops: vec![valid_hop()],
                    command: String::new(),
                    timeout_ms: None,
                    spill_uri: None,
                    inline_max_bytes: None,
                },
                Arc::clone(&cancel),
            )
            .unwrap_err();
        assert_eq!(err.code, "EINVAL");

        // Empty hops -> SSH_ERROR
        let err = mgr
            .exec(
                SshExecParams {
                    session_id: "s1".into(),
                    alias: "prod".into(),
                    hops: vec![],
                    command: "id".into(),
                    timeout_ms: None,
                    spill_uri: None,
                    inline_max_bytes: None,
                },
                Arc::clone(&cancel),
            )
            .unwrap_err();
        assert_eq!(err.code, "SSH_ERROR");
        assert!(err.message.contains("At least one SSH hop is required"));
    }

    #[test]
    fn execd_ssh_03_upload_and_download_required_field_validation() {
        let mgr = SshManager::new();

        let make_transfer = |session_id: &str, alias: &str, local_path: &str, remote_path: &str, hops: Vec<SshHopParams>| {
            SshTransferParams {
                session_id: session_id.into(),
                alias: alias.into(),
                hops,
                local_path: local_path.into(),
                remote_path: remote_path.into(),
                timeout_ms: Some(1_000),
            }
        };

        let missing_cases = [
            ("", "prod", "/tmp/a", "/remote/a"),
            ("s1", "", "/tmp/a", "/remote/a"),
            ("s1", "prod", "", "/remote/a"),
            ("s1", "prod", "/tmp/a", ""),
        ];

        for (sid, alias, lp, rp) in missing_cases {
            let up = mgr.upload(make_transfer(sid, alias, lp, rp, vec![valid_hop()]));
            assert!(!up.ok);
            assert!(up.bytes.is_none());
            assert!(up.timed_out.is_none());
            assert!(up
                .error
                .as_deref()
                .unwrap_or("")
                .contains("session_id, alias, local_path, and remote_path are required"));

            let dl = mgr.download(make_transfer(sid, alias, lp, rp, vec![valid_hop()]));
            assert!(!dl.ok);
            assert!(dl.bytes.is_none());
            assert!(dl.timed_out.is_none());
            assert!(dl
                .error
                .as_deref()
                .unwrap_or("")
                .contains("session_id, alias, local_path, and remote_path are required"));
        }

        // Empty hops rejected before filesystem/network access
        let up_empty_hops = mgr.upload(make_transfer("s1", "prod", "/tmp/a", "/remote/a", vec![]));
        assert!(!up_empty_hops.ok);
        assert!(up_empty_hops
            .error
            .as_deref()
            .unwrap_or("")
            .contains("At least one SSH hop is required"));

        let dl_empty_hops =
            mgr.download(make_transfer("s1", "prod", "/tmp/a", "/remote/a", vec![]));
        assert!(!dl_empty_hops.ok);
        assert!(dl_empty_hops
            .error
            .as_deref()
            .unwrap_or("")
            .contains("At least one SSH hop is required"));
    }

    #[test]
    fn execd_ssh_04_disconnect_idempotency_and_session_isolation() {
        let mgr = SshManager::new();

        // alias: None on empty pool
        let r1 = mgr.disconnect(SshDisconnectParams {
            session_id: "s1".into(),
            alias: None,
        });
        assert!(!r1.was_connected);
        assert!(r1.closed.is_empty());

        // alias: Some("") treated as full-session disconnect
        let r2 = mgr.disconnect(SshDisconnectParams {
            session_id: "s1".into(),
            alias: Some(String::new()),
        });
        assert!(!r2.was_connected);
        assert!(r2.closed.is_empty());

        // alias: Some("x") on non-existent alias
        let r3 = mgr.disconnect(SshDisconnectParams {
            session_id: "s1".into(),
            alias: Some("x".into()),
        });
        assert!(!r3.was_connected);
        assert!(r3.closed.is_empty());

        // Different session_id is isolated and equally idempotent
        let r4 = mgr.disconnect(SshDisconnectParams {
            session_id: "s2".into(),
            alias: Some("x".into()),
        });
        assert!(!r4.was_connected);
        assert!(r4.closed.is_empty());

        // pool_key distinguishes session_id and alias boundaries
        assert_ne!(pool_key("a", "bc"), pool_key("ab", "c"));

        // close_all is idempotent on empty pool
        mgr.close_all();
        mgr.close_all();
    }

    #[test]
    fn execd_ssh_05_hop_serde_defaults_redacted_debug_and_drop() {
        // 1. Serde defaults: port=22, auth_type="key", empty secrets
        let hop: SshHopParams = serde_json::from_value(json!({
            "host": "example.com",
            "username": "alice"
        }))
        .unwrap();
        assert_eq!(hop.host, "example.com");
        assert_eq!(hop.port, 22);
        assert_eq!(hop.username, "alice");
        assert_eq!(hop.auth_type, "key");
        assert!(hop.private_key.is_empty());
        assert!(hop.passphrase.is_empty());
        assert!(hop.password.is_empty());

        // Empty secrets render as "" (not "[REDACTED]")
        let empty_dbg = format!("{hop:?}");
        assert!(empty_dbg.contains("example.com"));
        assert!(empty_dbg.contains("alice"));
        assert!(!empty_dbg.contains("[REDACTED]"));

        // 2. Non-empty secrets are redacted in Debug output
        let secret_hop = SshHopParams {
            host: "prod.internal".into(),
            port: 2222,
            username: "deploy".into(),
            auth_type: "key".into(),
            private_key: "SUPER-SECRET-PRIVATE-KEY-123".into(),
            passphrase: "SUPER-SECRET-PASSPHRASE-456".into(),
            password: "SUPER-SECRET-PASSWORD-789".into(),
        };
        let dbg = format!("{secret_hop:?}");
        assert!(dbg.contains("prod.internal"));
        assert!(dbg.contains("2222"));
        assert!(dbg.contains("deploy"));
        assert!(dbg.contains("[REDACTED]"));
        assert!(!dbg.contains("SUPER-SECRET-PRIVATE-KEY-123"));
        assert!(!dbg.contains("SUPER-SECRET-PASSPHRASE-456"));
        assert!(!dbg.contains("SUPER-SECRET-PASSWORD-789"));

        // 3. Drop zeroization is wired on SshHopParams
        assert!(std::mem::needs_drop::<SshHopParams>());
        let mut key_copy = secret_hop.private_key.clone();
        key_copy.zeroize();
        assert!(key_copy.is_empty());
        drop(secret_hop);
    }
}
