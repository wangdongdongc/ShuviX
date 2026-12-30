use crate::protocol::SepError;
use crate::spill::{maybe_spill_mcp_content, resolve_spill_uri};
use http::{HeaderName, HeaderValue};
use rmcp::model::CallToolRequestParams;
use rmcp::service::{RoleClient, RunningService, ServiceExt};
use rmcp::transport::child_process::{process_wrap::tokio::CommandWrap, TokioChildProcess};
use rmcp::transport::streamable_http_client::{
    StreamableHttpClientTransport, StreamableHttpClientTransportConfig,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::fmt;
use std::str::FromStr;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Once};
use std::time::{Duration, Instant};
use tokio::runtime::Runtime;
use tokio::sync::Mutex as AsyncMutex;
use zeroize::Zeroize;

const DEFAULT_LIST_TIMEOUT_MS: u64 = 30_000;
const DEFAULT_CALL_TIMEOUT_MS: u64 = 120_000;
const IDLE_TTL: Duration = Duration::from_secs(600);

static INIT_RUSTLS: Once = Once::new();

pub(crate) fn ensure_rustls_provider() {
    INIT_RUSTLS.call_once(|| {
        let _ = rustls_rustcrypto::provider().install_default();
    });
}

#[derive(Deserialize, Clone)]
pub struct McpServerSpec {
    pub id: String,
    pub name: String,
    /// `"stdio"` or `"http"`
    pub transport: String,
    #[serde(default)]
    pub command: String,
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(default)]
    pub env: HashMap<String, String>,
    #[serde(default)]
    pub cwd: Option<String>,
    #[serde(default)]
    pub url: String,
    #[serde(default)]
    pub headers: HashMap<String, String>,
}

impl fmt::Debug for McpServerSpec {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("McpServerSpec")
            .field("id", &self.id)
            .field("name", &self.name)
            .field("transport", &self.transport)
            .field("command", &self.command)
            .field("args", &self.args)
            .field("env_keys", &self.env.keys().collect::<Vec<_>>())
            .field("cwd", &self.cwd)
            .field("url", &self.url)
            .field("header_keys", &self.headers.keys().collect::<Vec<_>>())
            .finish()
    }
}

impl Drop for McpServerSpec {
    fn drop(&mut self) {
        for v in self.env.values_mut() {
            v.zeroize();
        }
        for v in self.headers.values_mut() {
            v.zeroize();
        }
    }
}

#[derive(Debug, Deserialize)]
pub struct McpListToolsParams {
    pub server: McpServerSpec,
    #[serde(default)]
    pub force_refresh: bool,
    pub timeout_ms: Option<u64>,
}

#[derive(Debug, Serialize)]
pub struct McpToolDef {
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(rename = "inputSchema")]
    pub input_schema: serde_json::Value,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub annotations: Option<serde_json::Value>,
}

#[derive(Debug, Serialize)]
pub struct McpListToolsResult {
    pub tools: Vec<McpToolDef>,
}

#[derive(Debug, Deserialize)]
pub struct McpCallToolParams {
    pub server: McpServerSpec,
    pub tool_name: String,
    #[serde(default)]
    pub arguments: serde_json::Value,
    pub timeout_ms: Option<u64>,
    #[serde(default)]
    pub spill_uri: Option<String>,
    #[serde(default)]
    pub inline_max_bytes: Option<usize>,
}

#[derive(Debug, Serialize)]
pub struct McpCallToolResult {
    pub content: Vec<serde_json::Value>,
    pub is_error: bool,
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
pub struct McpDisconnectParams {
    #[serde(default)]
    pub server_id: String,
}

#[derive(Debug, Serialize)]
pub struct McpDisconnectResult {
    pub ok: bool,
}

struct PooledMcpClient {
    config_hash: String,
    client: Arc<RunningService<RoleClient, ()>>,
    last_used: Instant,
}

pub struct McpManager {
    rt: Runtime,
    pool: Arc<AsyncMutex<HashMap<String, PooledMcpClient>>>,
}

fn compute_config_hash(spec: &McpServerSpec) -> String {
    let mut hasher = Sha256::new();
    hasher.update(spec.transport.as_bytes());
    hasher.update(b"\0");
    hasher.update(spec.command.as_bytes());
    hasher.update(b"\0");
    for arg in &spec.args {
        hasher.update(arg.as_bytes());
        hasher.update(b"\x1f");
    }
    hasher.update(b"\0");
    if let Some(cwd) = &spec.cwd {
        hasher.update(cwd.as_bytes());
    }
    hasher.update(b"\0");
    hasher.update(spec.url.as_bytes());
    hasher.update(b"\0");

    let mut env_pairs: Vec<(&String, &String)> = spec.env.iter().collect();
    env_pairs.sort_by(|a, b| a.0.cmp(b.0));
    for (k, v) in env_pairs {
        hasher.update(k.as_bytes());
        hasher.update(b"=");
        hasher.update(v.as_bytes());
        hasher.update(b"\x1f");
    }
    hasher.update(b"\0");

    let mut hdr_pairs: Vec<(&String, &String)> = spec.headers.iter().collect();
    hdr_pairs.sort_by(|a, b| a.0.cmp(b.0));
    for (k, v) in hdr_pairs {
        hasher.update(k.as_bytes());
        hasher.update(b":");
        hasher.update(v.as_bytes());
        hasher.update(b"\x1f");
    }

    let digest = hasher.finalize();
    let mut hex = String::with_capacity(digest.len() * 2);
    for b in digest {
        use std::fmt::Write;
        let _ = write!(&mut hex, "{b:02x}");
    }
    hex
}

async fn connect_client(spec: &McpServerSpec) -> Result<RunningService<RoleClient, ()>, SepError> {
    match spec.transport.as_str() {
        "stdio" => {
            let cmd_name = spec.command.trim();
            if cmd_name.is_empty() {
                return Err(SepError::new(
                    "EINVAL",
                    format!("MCP server \"{}\" has empty stdio command", spec.name),
                ));
            }
            let args = spec.args.clone();
            let env = spec.env.clone();
            let cwd = spec.cwd.clone();
            let cmd = CommandWrap::with_new(cmd_name, move |c| {
                c.args(&args);
                for (k, v) in &env {
                    c.env(k, v);
                }
                if let Some(dir) = &cwd {
                    let trimmed = dir.trim();
                    if !trimmed.is_empty() {
                        c.current_dir(trimmed);
                    }
                }
            });
            let transport = TokioChildProcess::new(cmd).map_err(|e| {
                SepError::new(
                    "MCP_ERROR",
                    format!("failed to spawn stdio MCP server \"{}\": {e}", spec.name),
                )
            })?;
            ().serve(transport).await.map_err(|e| {
                SepError::new(
                    "MCP_ERROR",
                    format!("stdio MCP handshake failed for \"{}\": {e}", spec.name),
                )
            })
        }
        "http" => {
            ensure_rustls_provider();
            let url = spec.url.trim();
            if url.is_empty() {
                return Err(SepError::new(
                    "EINVAL",
                    format!("MCP server \"{}\" has empty HTTP url", spec.name),
                ));
            }
            let mut custom_headers: HashMap<HeaderName, HeaderValue> = HashMap::new();
            for (k, v) in &spec.headers {
                let name = HeaderName::from_str(k.trim()).map_err(|e| {
                    SepError::new("EINVAL", format!("invalid HTTP header name \"{k}\": {e}"))
                })?;
                let val = HeaderValue::from_str(v).map_err(|e| {
                    SepError::new("EINVAL", format!("invalid HTTP header value for \"{k}\": {e}"))
                })?;
                custom_headers.insert(name, val);
            }
            let http_client = reqwest::Client::builder()
                .build()
                .map_err(|e| SepError::new("MCP_ERROR", format!("failed to build HTTP client: {e}")))?;
            let config = StreamableHttpClientTransportConfig::with_uri(url.to_string())
                .custom_headers(custom_headers);
            let transport = StreamableHttpClientTransport::with_client(http_client, config);
            ().serve(transport).await.map_err(|e| {
                SepError::new(
                    "MCP_ERROR",
                    format!("HTTP MCP handshake failed for \"{}\": {e}", spec.name),
                )
            })
        }
        other => Err(SepError::new(
            "EINVAL",
            format!("unsupported MCP transport \"{other}\" (expected \"stdio\" or \"http\")"),
        )),
    }
}

async fn run_cancellable<T, F>(
    fut: F,
    timeout: Duration,
    cancel: &Arc<AtomicBool>,
) -> Result<T, SepError>
where
    F: std::future::Future<Output = Result<T, SepError>>,
{
    tokio::pin!(fut);
    let deadline = tokio::time::Instant::now() + timeout;
    loop {
        if cancel.load(Ordering::Relaxed) {
            return Err(SepError::new("CANCELLED", "MCP operation cancelled"));
        }
        let now = tokio::time::Instant::now();
        if now >= deadline {
            return Err(SepError::new("TIMEOUT", "MCP operation timed out"));
        }
        let step = (deadline - now).min(Duration::from_millis(150));
        tokio::select! {
            res = &mut fut => return res,
            _ = tokio::time::sleep(step) => {}
        }
    }
}

async fn sweep_idle(pool: &Arc<AsyncMutex<HashMap<String, PooledMcpClient>>>) {
    let stale: Vec<Arc<RunningService<RoleClient, ()>>> = {
        let mut guard = pool.lock().await;
        let now = Instant::now();
        let keys: Vec<String> = guard
            .iter()
            .filter(|(_, entry)| now.duration_since(entry.last_used) > IDLE_TTL || entry.client.is_closed())
            .map(|(k, _)| k.clone())
            .collect();
        keys.into_iter()
            .filter_map(|k| guard.remove(&k).map(|e| e.client))
            .collect()
    };
    for client in stale {
        client.cancellation_token().cancel();
    }
}

async fn get_or_connect(
    pool: &Arc<AsyncMutex<HashMap<String, PooledMcpClient>>>,
    spec: &McpServerSpec,
    force_refresh: bool,
) -> Result<Arc<RunningService<RoleClient, ()>>, SepError> {
    sweep_idle(pool).await;
    let hash = compute_config_hash(spec);

    let old_to_close: Option<Arc<RunningService<RoleClient, ()>>> = {
        let mut guard = pool.lock().await;
        if let Some(entry) = guard.get_mut(&spec.id) {
            if !force_refresh && entry.config_hash == hash && !entry.client.is_closed() {
                entry.last_used = Instant::now();
                return Ok(Arc::clone(&entry.client));
            }
            guard.remove(&spec.id).map(|e| e.client)
        } else {
            None
        }
    };
    if let Some(old) = old_to_close {
        old.cancellation_token().cancel();
    }

    let client = Arc::new(connect_client(spec).await?);
    let mut guard = pool.lock().await;
    if let Some(prev) = guard.insert(
        spec.id.clone(),
        PooledMcpClient {
            config_hash: hash,
            client: Arc::clone(&client),
            last_used: Instant::now(),
        },
    ) {
        prev.client.cancellation_token().cancel();
    }
    Ok(client)
}

async fn evict_server(pool: &Arc<AsyncMutex<HashMap<String, PooledMcpClient>>>, server_id: &str) {
    let removed = {
        let mut guard = pool.lock().await;
        guard.remove(server_id).map(|e| e.client)
    };
    if let Some(client) = removed {
        client.cancellation_token().cancel();
    }
}

impl McpManager {
    pub fn new() -> Arc<Self> {
        let rt = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .enable_all()
            .build()
            .expect("failed to build tokio runtime for mcp_ops");
        Arc::new(Self {
            rt,
            pool: Arc::new(AsyncMutex::new(HashMap::new())),
        })
    }

    pub fn list_tools(
        &self,
        params: McpListToolsParams,
        cancel: Arc<AtomicBool>,
    ) -> Result<McpListToolsResult, SepError> {
        if params.server.id.is_empty() || params.server.name.is_empty() {
            return Err(SepError::new("EINVAL", "server.id and server.name are required"));
        }
        let timeout = Duration::from_millis(params.timeout_ms.unwrap_or(DEFAULT_LIST_TIMEOUT_MS));
        let pool = Arc::clone(&self.pool);
        self.rt.block_on(async move {
            run_cancellable(
                async {
                    let client = get_or_connect(&pool, &params.server, params.force_refresh).await?;
                    let tools_res = match client.list_all_tools().await {
                        Ok(list) => list,
                        Err(first_err) if !params.force_refresh => {
                            // Connection may have gone stale; evict and retry once.
                            evict_server(&pool, &params.server.id).await;
                            let fresh = get_or_connect(&pool, &params.server, true).await?;
                            fresh.list_all_tools().await.map_err(|_| {
                                SepError::new("MCP_ERROR", format!("tools/list failed: {first_err}"))
                            })?
                        }
                        Err(e) => {
                            return Err(SepError::new("MCP_ERROR", format!("tools/list failed: {e}")));
                        }
                    };

                    let tools = tools_res
                        .into_iter()
                        .map(|t| {
                            let input_schema = serde_json::to_value(&*t.input_schema)
                                .unwrap_or_else(|_| serde_json::json!({ "type": "object", "properties": {} }));
                            let annotations = t
                                .annotations
                                .as_ref()
                                .and_then(|a| serde_json::to_value(a).ok());
                            McpToolDef {
                                name: t.name.into_owned(),
                                description: t.description.map(|d| d.into_owned()),
                                input_schema,
                                annotations,
                            }
                        })
                        .collect();

                    Ok(McpListToolsResult { tools })
                },
                timeout,
                &cancel,
            )
            .await
        })
    }

    pub fn call_tool(
        &self,
        params: McpCallToolParams,
        cancel: Arc<AtomicBool>,
    ) -> Result<McpCallToolResult, SepError> {
        if params.server.id.is_empty() || params.tool_name.is_empty() {
            return Err(SepError::new("EINVAL", "server.id and tool_name are required"));
        }
        let spill_path = match params.spill_uri.as_deref() {
            Some(uri) if !uri.is_empty() => Some(resolve_spill_uri(uri)?),
            _ => None,
        };
        let inline_max_bytes = params.inline_max_bytes;
        let timeout = Duration::from_millis(params.timeout_ms.unwrap_or(DEFAULT_CALL_TIMEOUT_MS));
        let pool = Arc::clone(&self.pool);
        self.rt.block_on(async move {
            run_cancellable(
                async {
                    let client = get_or_connect(&pool, &params.server, false).await?;
                    let arguments = params.arguments.as_object().cloned();
                    let mut req_params = CallToolRequestParams::new(params.tool_name.clone());
                    req_params.arguments = arguments.clone();
                    let result = match client.call_tool(req_params).await {
                        Ok(res) => res,
                        Err(first_err) if client.is_closed() => {
                            // Transport died before execution; reconnect once and retry.
                            evict_server(&pool, &params.server.id).await;
                            let fresh = get_or_connect(&pool, &params.server, true).await?;
                            let mut retry_params =
                                CallToolRequestParams::new(params.tool_name.clone());
                            retry_params.arguments = arguments;
                            fresh.call_tool(retry_params).await.map_err(|_| {
                                SepError::new("MCP_ERROR", format!("tools/call failed: {first_err}"))
                            })?
                        }
                        Err(e) => {
                            return Err(SepError::new("MCP_ERROR", format!("tools/call failed: {e}")));
                        }
                    };

                    let content: Vec<serde_json::Value> = result
                        .content
                        .into_iter()
                        .filter_map(|c| serde_json::to_value(&c).ok())
                        .collect();
                    let is_error = result.is_error.unwrap_or(false);
                    if let Some(ref path) = spill_path {
                        let out = maybe_spill_mcp_content(content, path, inline_max_bytes)?;
                        return Ok(McpCallToolResult {
                            content: out.content,
                            is_error,
                            spilled: if out.spilled { Some(true) } else { None },
                            total_bytes: out.total_bytes,
                            total_lines: out.total_lines,
                            disk_capped: if out.disk_capped { Some(true) } else { None },
                        });
                    }
                    Ok(McpCallToolResult {
                        content,
                        is_error,
                        spilled: None,
                        total_bytes: None,
                        total_lines: None,
                        disk_capped: None,
                    })
                },
                timeout,
                &cancel,
            )
            .await
        })
    }

    pub fn disconnect(&self, params: McpDisconnectParams) -> McpDisconnectResult {
        let pool = Arc::clone(&self.pool);
        self.rt.block_on(async move {
            if params.server_id.is_empty() {
                let all: Vec<Arc<RunningService<RoleClient, ()>>> = {
                    let mut guard = pool.lock().await;
                    guard.drain().map(|(_, e)| e.client).collect()
                };
                for client in all {
                    client.cancellation_token().cancel();
                }
            } else {
                evict_server(&pool, &params.server_id).await;
            }
            McpDisconnectResult { ok: true }
        })
    }

    pub fn close_all(&self) {
        let _ = self.disconnect(McpDisconnectParams {
            server_id: String::new(),
        });
    }
}
