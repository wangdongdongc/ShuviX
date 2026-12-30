use crate::edit_ops::{self, EditTextParams};
use crate::exec_ops::{ExecKillParams, ExecManager, ExecSpawnParams};
use crate::fs_ops::{
    self, GrepParams, ListFilesParams, MkdirParams, ReadBytesParams, ReadLinkParams,
    ReadStreamParams, ReaddirParams, RealpathParams, RemoveParams, RenameParams, SetAttrParams,
    StatParams, SymlinkParams, WriteBytesParams,
};
use crate::http_ops::{self, HttpRequestParams};
use crate::mcp_ops::{
    McpCallToolParams, McpDisconnectParams, McpListToolsParams, McpManager,
};
use crate::protocol::{
    read_frame, write_frame, CreditMeta, Frame, FrameKind, PingMeta, ReqMeta, SepError,
    StreamRegistry, DEFAULT_MAX_FRAME_BYTES,
};
use crate::pty_ops::{PtyKillParams, PtyManager, PtyOpenParams, PtyResizeParams, PtyWriteParams};
use crate::read_ops::{self, ReadImageParams, ReadTextParams};
use crate::ssh_ops::{
    SshDisconnectParams, SshExecParams, SshManager, SshTestParams, SshTransferParams,
};
use crate::sys_ops::{handle_hello, HelloParams};
use serde::{Deserialize, Serialize};
use std::io::{self, Read, Write};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, SyncSender};
use std::sync::{Arc, Mutex};
use std::thread;

#[derive(Debug, Deserialize)]
struct ShutdownParams {
    #[serde(default = "default_true")]
    kill_children: bool,
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Serialize)]
struct OkResp {
    ok: bool,
}

/// Tiny fixed thread pool (4 workers) for blocking fs/grep operations without pulling tokio/rayon.
struct WorkerPool {
    tx: mpsc::Sender<Box<dyn FnOnce() + Send + 'static>>,
}

impl WorkerPool {
    fn new(size: usize) -> Self {
        let (tx, rx) = mpsc::channel::<Box<dyn FnOnce() + Send + 'static>>();
        let rx = Arc::new(Mutex::new(rx));
        for _ in 0..size {
            let rx = Arc::clone(&rx);
            thread::spawn(move || loop {
                let job = {
                    let guard = rx.lock().unwrap();
                    guard.recv()
                };
                match job {
                    Ok(f) => f(),
                    Err(_) => break,
                }
            });
        }
        Self { tx }
    }

    fn spawn(&self, job: impl FnOnce() + Send + 'static) {
        let _ = self.tx.send(Box::new(job));
    }
}

pub fn serve_connection<R, W>(
    reader: R,
    writer: W,
    expected_token: Option<String>,
) -> io::Result<()>
where
    R: Read + Send + 'static,
    W: Write + Send + 'static,
{
    serve_connection_with_hook(reader, writer, expected_token, || {})
}

pub fn serve_connection_with_hook<R, W, F>(
    reader: R,
    writer: W,
    expected_token: Option<String>,
    on_authed: F,
) -> io::Result<()>
where
    R: Read + Send + 'static,
    W: Write + Send + 'static,
    F: FnMut(),
{
    serve_connection_with_options(reader, writer, expected_token, on_authed, true)
}

pub fn serve_connection_with_options<R, W, F>(
    mut reader: R,
    mut writer: W,
    expected_token: Option<String>,
    mut on_authed: F,
    allow_process: bool,
) -> io::Result<()>
where
    R: Read + Send + 'static,
    W: Write + Send + 'static,
    F: FnMut(),
{
    let (tx, rx) = mpsc::sync_channel::<Frame>(256);

    let writer_handle = thread::spawn(move || {
        while let Ok(frame) = rx.recv() {
            if write_frame(&mut writer, &frame).is_err() {
                break;
            }
        }
    });

    let streams = Arc::new(StreamRegistry::default());
    let exec_mgr = ExecManager::new();
    let pty_mgr = PtyManager::new();
    let ssh_mgr = SshManager::new();
    let mcp_mgr = McpManager::new();
    let pool = WorkerPool::new(4);
    let shutdown_flag = Arc::new(AtomicBool::new(false));

    let mut authed = false;
    let mut max_frame_bytes = DEFAULT_MAX_FRAME_BYTES;

    loop {
        if shutdown_flag.load(Ordering::Relaxed) {
            break;
        }
        let frame = match read_frame(&mut reader, max_frame_bytes) {
            Ok(Some(f)) => f,
            Ok(None) => break, // clean EOF
            Err(e) => {
                eprintln!("[shuvix-execd] framing error: {e}");
                break;
            }
        };

        match frame.kind {
            FrameKind::Ping => {
                let ts = serde_json::from_slice::<PingMeta>(&frame.meta)
                    .map(|p| p.ts)
                    .unwrap_or(0);
                let _ = tx.send(Frame::pong(ts));
            }
            FrameKind::Pong => {}
            FrameKind::Cancel => {
                streams.cancel(frame.stream_id);
            }
            FrameKind::Credit => {
                if let Ok(meta) = serde_json::from_slice::<CreditMeta>(&frame.meta) {
                    streams.add_credit(frame.stream_id, meta.bytes as usize);
                }
            }
            FrameKind::Req => {
                let req: ReqMeta = match serde_json::from_slice(&frame.meta) {
                    Ok(r) => r,
                    Err(e) => {
                        let _ = tx.send(Frame::res_err(
                            frame.stream_id,
                            &SepError::new("EINVAL", format!("invalid request JSON: {e}")),
                        ));
                        continue;
                    }
                };

                if req.method == "sys.hello" {
                    let params: HelloParams = match serde_json::from_value(req.params) {
                        Ok(p) => p,
                        Err(e) => {
                            let _ = tx.send(Frame::res_err(
                                frame.stream_id,
                                &SepError::new("EINVAL", format!("invalid sys.hello params: {e}")),
                            ));
                            continue;
                        }
                    };
                    match handle_hello(params, expected_token.as_deref()) {
                        Ok((res, negotiated_max)) => {
                            authed = true;
                            max_frame_bytes = negotiated_max;
                            on_authed();
                            let _ = tx.send(Frame::res_ok(frame.stream_id, &res, Vec::new()));
                        }
                        Err(err) => {
                            let is_auth = err.code == "AUTH_FAILED";
                            let _ = tx.send(Frame::res_err(frame.stream_id, &err));
                            if is_auth {
                                break;
                            }
                        }
                    }
                    continue;
                }

                if !authed {
                    let _ = tx.send(Frame::res_err(
                        frame.stream_id,
                        &SepError::new("AUTH_FAILED", "must complete sys.hello handshake first"),
                    ));
                    break;
                }

                if req.method == "sys.shutdown" {
                    let params = serde_json::from_value::<ShutdownParams>(req.params)
                        .unwrap_or(ShutdownParams { kill_children: true });
                    if params.kill_children {
                        exec_mgr.kill_disconnect_children(true);
                        pty_mgr.kill_all();
                        ssh_mgr.close_all();
                        mcp_mgr.close_all();
                    }
                    let _ = tx.send(Frame::res_ok(
                        frame.stream_id,
                        &OkResp { ok: true },
                        Vec::new(),
                    ));
                    shutdown_flag.store(true, Ordering::Relaxed);
                    break;
                }

                dispatch_request(
                    frame.stream_id,
                    req,
                    frame.body,
                    max_frame_bytes,
                    tx.clone(),
                    Arc::clone(&streams),
                    Arc::clone(&exec_mgr),
                    Arc::clone(&pty_mgr),
                    Arc::clone(&ssh_mgr),
                    Arc::clone(&mcp_mgr),
                    &pool,
                    allow_process,
                );
            }
            _ => {}
        }
    }

    // Connection closed or shutdown requested: clean up managed children & streams
    streams.cancel_all();
    exec_mgr.kill_disconnect_children(false);
    pty_mgr.kill_all();
    ssh_mgr.close_all();
    mcp_mgr.close_all();

    drop(tx);
    let _ = writer_handle.join();
    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn dispatch_request(
    stream_id: u32,
    req: ReqMeta,
    body: Vec<u8>,
    max_frame_bytes: usize,
    tx: SyncSender<Frame>,
    streams: Arc<StreamRegistry>,
    exec_mgr: Arc<ExecManager>,
    pty_mgr: Arc<PtyManager>,
    ssh_mgr: Arc<SshManager>,
    mcp_mgr: Arc<McpManager>,
    pool: &WorkerPool,
    allow_process: bool,
) {
    let method = req.method.as_str();

    if !allow_process
        && (method.starts_with("exec.")
            || method.starts_with("pty.")
            || method.starts_with("ssh.")
            || method.starts_with("mcp."))
    {
        let _ = tx.send(Frame::res_err(
            stream_id,
            &SepError::new(
                "UNSUPPORTED",
                "process, pty, ssh and mcp operations are disabled on this host",
            ),
        ));
        return;
    }

    // Internal network HTTP transport (host tools only, e.g. isomorphic-git HttpClient); never spawns processes.
    if method.starts_with("net.http") {
        if method != "net.http" {
            let _ = tx.send(Frame::res_err(
                stream_id,
                &SepError::new("UNSUPPORTED", format!("unknown method: {method}")),
            ));
            return;
        }
        let streams_clone = Arc::clone(&streams);
        thread::spawn(move || {
            let response = parse_and_run::<HttpRequestParams, _>(req.params, |p| {
                http_ops::handle_http_request(p, &body, max_frame_bytes)
            })
            .map(|(r, bytes)| Frame::res_ok(stream_id, &r, bytes));
            let frame = match response {
                Ok(f) => f,
                Err(e) => Frame::res_err(stream_id, &e),
            };
            let _ = tx.send(frame);
            streams_clone.remove(stream_id);
        });
        return;
    }

    // MCP operations run on dedicated threads so slow server startups/tool calls never starve fs/grep pool.
    if method.starts_with("mcp.") {
        let streams_clone = Arc::clone(&streams);
        let (cancel, _credit) = streams.register(stream_id, false);
        thread::spawn(move || {
            let response = match req.method.as_str() {
                "mcp.list_tools" => parse_and_run::<McpListToolsParams, _>(req.params, |p| {
                    mcp_mgr.list_tools(p, Arc::clone(&cancel))
                })
                .map(|r| Frame::res_ok(stream_id, &r, Vec::new())),
                "mcp.call_tool" => parse_and_run::<McpCallToolParams, _>(req.params, |p| {
                    mcp_mgr.call_tool(p, Arc::clone(&cancel))
                })
                .map(|r| Frame::res_ok(stream_id, &r, Vec::new())),
                "mcp.disconnect" => {
                    parse_and_run::<McpDisconnectParams, _>(req.params, |p| {
                        Ok(mcp_mgr.disconnect(p))
                    })
                    .map(|r| Frame::res_ok(stream_id, &r, Vec::new()))
                }
                other => Err(SepError::new("UNSUPPORTED", format!("unknown method: {other}"))),
            };
            let frame = match response {
                Ok(f) => f,
                Err(e) => Frame::res_err(stream_id, &e),
            };
            let _ = tx.send(frame);
            streams_clone.remove(stream_id);
        });
        return;
    }

    // SSH operations run on dedicated threads so long-running remote commands/transfers never starve fs/grep pool.
    if method.starts_with("ssh.") {
        let streams_clone = Arc::clone(&streams);
        let (cancel, _credit) = streams.register(stream_id, false);
        thread::spawn(move || {
            let response = match req.method.as_str() {
                "ssh.test" => parse_and_run::<SshTestParams, _>(req.params, |p| Ok(ssh_mgr.test(p)))
                    .map(|r| Frame::res_ok(stream_id, &r, Vec::new())),
                "ssh.exec" => parse_and_run::<SshExecParams, _>(req.params, |p| {
                    ssh_mgr.exec(p, Arc::clone(&cancel))
                })
                .map(|r| Frame::res_ok(stream_id, &r, Vec::new())),
                "ssh.upload" => {
                    parse_and_run::<SshTransferParams, _>(req.params, |p| Ok(ssh_mgr.upload(p)))
                        .map(|r| Frame::res_ok(stream_id, &r, Vec::new()))
                }
                "ssh.download" => {
                    parse_and_run::<SshTransferParams, _>(req.params, |p| Ok(ssh_mgr.download(p)))
                        .map(|r| Frame::res_ok(stream_id, &r, Vec::new()))
                }
                "ssh.disconnect" => {
                    parse_and_run::<SshDisconnectParams, _>(req.params, |p| {
                        Ok(ssh_mgr.disconnect(p))
                    })
                    .map(|r| Frame::res_ok(stream_id, &r, Vec::new()))
                }
                other => Err(SepError::new("UNSUPPORTED", format!("unknown method: {other}"))),
            };
            let frame = match response {
                Ok(f) => f,
                Err(e) => Frame::res_err(stream_id, &e),
            };
            let _ = tx.send(frame);
            streams_clone.remove(stream_id);
        });
        return;
    }

    // Fast control-plane ops run inline (never blocked by busy fs/grep pool!)
    match method {
        "exec.spawn" => {
            match serde_json::from_value::<ExecSpawnParams>(req.params) {
                Ok(params) => match exec_mgr.spawn(stream_id, params, tx.clone(), streams) {
                    Ok(res) => {
                        let _ = tx.send(Frame::res_ok(stream_id, &res, Vec::new()));
                    }
                    Err(e) => {
                        let _ = tx.send(Frame::res_err(stream_id, &e));
                    }
                },
                Err(e) => {
                    let _ = tx.send(Frame::res_err(
                        stream_id,
                        &SepError::new("EINVAL", format!("invalid exec.spawn params: {e}")),
                    ));
                }
            }
            return;
        }
        "exec.kill" => {
            match serde_json::from_value::<ExecKillParams>(req.params) {
                Ok(params) => {
                    let res = exec_mgr.kill(params);
                    let _ = tx.send(Frame::res_ok(stream_id, &res, Vec::new()));
                }
                Err(e) => {
                    let _ = tx.send(Frame::res_err(
                        stream_id,
                        &SepError::new("EINVAL", format!("invalid exec.kill params: {e}")),
                    ));
                }
            }
            return;
        }
        "exec.list" => {
            let res = exec_mgr.list();
            let _ = tx.send(Frame::res_ok(stream_id, &res, Vec::new()));
            return;
        }
        "pty.open" => {
            match serde_json::from_value::<PtyOpenParams>(req.params) {
                Ok(params) => match pty_mgr.open(stream_id, params, tx.clone(), streams) {
                    Ok(res) => {
                        let _ = tx.send(Frame::res_ok(stream_id, &res, Vec::new()));
                    }
                    Err(e) => {
                        let _ = tx.send(Frame::res_err(stream_id, &e));
                    }
                },
                Err(e) => {
                    let _ = tx.send(Frame::res_err(
                        stream_id,
                        &SepError::new("EINVAL", format!("invalid pty.open params: {e}")),
                    ));
                }
            }
            return;
        }
        "pty.write" => {
            match serde_json::from_value::<PtyWriteParams>(req.params) {
                Ok(params) => match pty_mgr.write(params, &body) {
                    Ok(res) => {
                        let _ = tx.send(Frame::res_ok(stream_id, &res, Vec::new()));
                    }
                    Err(e) => {
                        let _ = tx.send(Frame::res_err(stream_id, &e));
                    }
                },
                Err(e) => {
                    let _ = tx.send(Frame::res_err(
                        stream_id,
                        &SepError::new("EINVAL", format!("invalid pty.write params: {e}")),
                    ));
                }
            }
            return;
        }
        "pty.resize" => {
            match serde_json::from_value::<PtyResizeParams>(req.params) {
                Ok(params) => match pty_mgr.resize(params) {
                    Ok(res) => {
                        let _ = tx.send(Frame::res_ok(stream_id, &res, Vec::new()));
                    }
                    Err(e) => {
                        let _ = tx.send(Frame::res_err(stream_id, &e));
                    }
                },
                Err(e) => {
                    let _ = tx.send(Frame::res_err(
                        stream_id,
                        &SepError::new("EINVAL", format!("invalid pty.resize params: {e}")),
                    ));
                }
            }
            return;
        }
        "pty.kill" => {
            match serde_json::from_value::<PtyKillParams>(req.params) {
                Ok(params) => {
                    let res = pty_mgr.kill(params);
                    let _ = tx.send(Frame::res_ok(stream_id, &res, Vec::new()));
                }
                Err(e) => {
                    let _ = tx.send(Frame::res_err(
                        stream_id,
                        &SepError::new("EINVAL", format!("invalid pty.kill params: {e}")),
                    ));
                }
            }
            return;
        }
        "fs.read_stream" => {
            let (cancel, credit_opt) = streams.register(stream_id, true);
            let credit = credit_opt.expect("credit registered");
            let streams_clone = Arc::clone(&streams);
            let params_val = req.params;
            thread::spawn(move || {
                match serde_json::from_value::<ReadStreamParams>(params_val) {
                    Ok(params) => {
                        fs_ops::handle_read_stream(stream_id, params, &tx, &credit, &cancel);
                    }
                    Err(e) => {
                        let _ = tx.send(Frame::stream_end_err(
                            stream_id,
                            &SepError::new("EINVAL", format!("invalid fs.read_stream params: {e}")),
                        ));
                    }
                }
                streams_clone.remove(stream_id);
            });
            return;
        }
        _ => {}
    }

    // Blocking filesystem / search ops run on the worker pool with cooperative CANCEL support
    let (cancel, _) = streams.register(stream_id, false);
    let streams_clone = Arc::clone(&streams);
    pool.spawn(move || {
        let response = match req.method.as_str() {
            "fs.stat" => parse_and_run::<StatParams, _>(req.params, fs_ops::handle_stat)
                .map(|r| Frame::res_ok(stream_id, &r, Vec::new())),
            "fs.read_link" => parse_and_run::<ReadLinkParams, _>(req.params, fs_ops::handle_read_link)
                .map(|r| Frame::res_ok(stream_id, &r, Vec::new())),
            "fs.realpath" => parse_and_run::<RealpathParams, _>(req.params, fs_ops::handle_realpath)
                .map(|r| Frame::res_ok(stream_id, &r, Vec::new())),
            "fs.read_bytes" => parse_and_run::<ReadBytesParams, _>(req.params, |p| {
                fs_ops::handle_read_bytes(p, max_frame_bytes)
            })
            .map(|(r, bytes)| Frame::res_ok(stream_id, &r, bytes)),
            "fs.read_text" => parse_and_run::<ReadTextParams, _>(req.params, |p| {
                read_ops::handle_read_text(p, &cancel)
            })
            .map(|r| Frame::res_ok(stream_id, &r, Vec::new())),
            "fs.read_image" => parse_and_run::<ReadImageParams, _>(req.params, |p| {
                read_ops::handle_read_image(p, max_frame_bytes, &cancel)
            })
            .map(|(r, bytes)| Frame::res_ok(stream_id, &r, bytes)),
            "fs.edit_text" => parse_and_run::<EditTextParams, _>(req.params, |p| {
                edit_ops::handle_edit_text(p, &cancel)
            })
            .map(|r| Frame::res_ok(stream_id, &r, Vec::new())),
            "fs.write_bytes" => parse_and_run::<WriteBytesParams, _>(req.params, |p| {
                fs_ops::handle_write_bytes(p, &body)
            })
            .map(|r| Frame::res_ok(stream_id, &r, Vec::new())),
            "fs.readdir" => parse_and_run::<ReaddirParams, _>(req.params, fs_ops::handle_readdir)
                .map(|r| Frame::res_ok(stream_id, &r, Vec::new())),
            "fs.rename" => parse_and_run::<RenameParams, _>(req.params, fs_ops::handle_rename)
                .map(|r| Frame::res_ok(stream_id, &r, Vec::new())),
            "fs.remove" => parse_and_run::<RemoveParams, _>(req.params, fs_ops::handle_remove)
                .map(|r| Frame::res_ok(stream_id, &r, Vec::new())),
            "fs.mkdir" => parse_and_run::<MkdirParams, _>(req.params, fs_ops::handle_mkdir)
                .map(|r| Frame::res_ok(stream_id, &r, Vec::new())),
            "fs.setattr" => parse_and_run::<SetAttrParams, _>(req.params, fs_ops::handle_setattr)
                .map(|r| Frame::res_ok(stream_id, &r, Vec::new())),
            "fs.symlink" => parse_and_run::<SymlinkParams, _>(req.params, fs_ops::handle_symlink)
                .map(|r| Frame::res_ok(stream_id, &r, Vec::new())),
            "fs.list_files" => parse_and_run::<ListFilesParams, _>(req.params, |p| {
                fs_ops::handle_list_files(p, &cancel)
            })
            .map(|r| Frame::res_ok(stream_id, &r, Vec::new())),
            "fs.grep" => parse_and_run::<GrepParams, _>(req.params, |p| {
                fs_ops::handle_grep(p, &cancel)
            })
            .map(|r| Frame::res_ok(stream_id, &r, Vec::new())),
            other => Err(SepError::new("UNSUPPORTED", format!("unknown method: {other}"))),
        };

        let frame = match response {
            Ok(f) => f,
            Err(e) => Frame::res_err(stream_id, &e),
        };
        let _ = tx.send(frame);
        streams_clone.remove(stream_id);
    });
}

fn parse_and_run<P, T>(
    val: serde_json::Value,
    f: impl FnOnce(P) -> Result<T, SepError>,
) -> Result<T, SepError>
where
    P: serde::de::DeserializeOwned,
{
    let params: P = serde_json::from_value(val)
        .map_err(|e| SepError::new("EINVAL", format!("invalid params: {e}")))?;
    f(params)
}
