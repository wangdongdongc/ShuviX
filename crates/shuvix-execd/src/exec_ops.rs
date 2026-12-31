use crate::fs_ops::resolve_execd_path;
use crate::protocol::{CreditGate, Frame, SepError, StreamRegistry};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs::{self, OpenOptions};
use std::io::Read;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::mpsc::SyncSender;
use std::sync::{Arc, Mutex};
use std::thread;

#[derive(Debug, Deserialize)]
pub struct ExecSpawnParams {
    pub argv: Vec<String>,
    pub cwd: String,
    #[serde(default)]
    pub env: HashMap<String, String>,
    #[serde(default)]
    pub clear_env: bool,
    #[serde(default = "default_true")]
    pub merge_stderr: bool,
    #[serde(default)]
    pub log_path: Option<String>,
    #[serde(default)]
    pub stream_output: bool,
    #[serde(default)]
    pub max_output_bytes: Option<u64>,
    #[serde(default = "default_true")]
    pub kill_on_disconnect: bool,
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Serialize)]
pub struct ExecSpawnResult {
    pub proc_id: u32,
    pub pid: u32,
}

#[derive(Debug, Deserialize)]
pub struct ExecKillParams {
    pub proc_id: u32,
    #[serde(default = "default_sigterm")]
    pub signal: String,
    #[serde(default = "default_true")]
    pub tree: bool,
}

fn default_sigterm() -> String {
    "SIGTERM".to_string()
}

#[derive(Debug, Serialize)]
pub struct ExecKillResult {
    pub ok: bool,
}

#[derive(Debug, Serialize)]
pub struct ExecListEntry {
    pub proc_id: u32,
    pub pid: u32,
}

#[derive(Debug, Serialize)]
pub struct ExecListResult {
    pub procs: Vec<ExecListEntry>,
}

#[derive(Debug, Serialize)]
pub struct ExecExitEvent {
    pub proc_id: u32,
    pub exit_code: Option<i32>,
    pub signal: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub log_bytes: Option<u64>,
}

struct ManagedProc {
    pid: u32,
    kill_on_disconnect: bool,
    #[cfg(windows)]
    job_handle: isize,
}

pub struct ExecManager {
    next_id: AtomicU32,
    procs: Arc<Mutex<HashMap<u32, ManagedProc>>>,
}

impl ExecManager {
    pub fn new() -> Arc<Self> {
        Arc::new(Self {
            next_id: AtomicU32::new(1),
            procs: Arc::new(Mutex::new(HashMap::new())),
        })
    }

    pub fn spawn(
        self: &Arc<Self>,
        stream_id: u32,
        mut params: ExecSpawnParams,
        tx: SyncSender<Frame>,
        streams: Arc<StreamRegistry>,
    ) -> Result<ExecSpawnResult, SepError> {
        if params.argv.is_empty() {
            return Err(SepError::new("EINVAL", "argv must not be empty"));
        }

        let mut cmd = Command::new(&params.argv[0]);
        if params.argv.len() > 1 {
            cmd.args(&params.argv[1..]);
        }
        cmd.current_dir(&params.cwd);
        if params.clear_env {
            cmd.env_clear();
        }
        crate::rg_path::add_fallback(&mut params.env, params.clear_env);
        for (k, v) in &params.env {
            cmd.env(k, v);
        }
        cmd.stdin(Stdio::null());

        #[cfg(unix)]
        {
            use std::os::unix::process::CommandExt;
            unsafe {
                cmd.pre_exec(|| {
                    // Own process group so killpg terminates the entire tree
                    libc::setpgid(0, 0);
                    Ok(())
                });
            }
        }

        // Configure stdout/stderr:
        // Mode A: log_path provided -> OS writes directly to file (zero-copy, matching bgTaskService)
        // Mode B: stream_output -> single OS pipe (stdout+stderr merged) streamed over SEP STREAM_DATA
        let mut pipe_reader: Option<Box<dyn Read + Send>> = None;
        let resolved_log_path = match params.log_path.as_deref() {
            Some(raw) => Some(resolve_execd_path(raw)?),
            None => None,
        };

        if let Some(ref log_path) = resolved_log_path {
            if let Some(parent) = log_path.parent() {
                if !parent.as_os_str().is_empty() {
                    fs::create_dir_all(parent).map_err(SepError::from_io)?;
                }
            }
            let file = OpenOptions::new()
                .create(true)
                .write(true)
                .truncate(true)
                .open(log_path)
                .map_err(SepError::from_io)?;
            let file_err = file.try_clone().map_err(SepError::from_io)?;
            cmd.stdout(Stdio::from(file));
            if params.merge_stderr {
                cmd.stderr(Stdio::from(file_err));
            } else {
                cmd.stderr(Stdio::null());
            }
        } else if params.stream_output {
            let (reader, writer_out, writer_err) = create_merged_pipe(params.merge_stderr)?;
            cmd.stdout(writer_out);
            cmd.stderr(writer_err);
            pipe_reader = Some(reader);
        } else {
            cmd.stdout(Stdio::null());
            cmd.stderr(Stdio::null());
        }

        let child: Child = cmd.spawn().map_err(SepError::from_io)?;
        let pid = child.id();
        let proc_id = self.next_id.fetch_add(1, Ordering::Relaxed);

        #[cfg(windows)]
        let job_handle = attach_windows_job(&child);

        self.procs.lock().unwrap().insert(
            proc_id,
            ManagedProc {
                pid,
                kill_on_disconnect: params.kill_on_disconnect,
                #[cfg(windows)]
                job_handle,
            },
        );

        let manager = Arc::clone(self);
        let log_path_for_wait = resolved_log_path;
        let max_output = params.max_output_bytes;

        if let Some(mut reader) = pipe_reader {
            let (cancel, credit_opt) = streams.register(stream_id, true);
            let credit = credit_opt.expect("credit gate registered");
            let tx_stream = tx.clone();
            let manager_stream = Arc::clone(self);
            let streams_for_thread = Arc::clone(&streams);

            thread::spawn(move || {
                stream_child_output(
                    proc_id,
                    stream_id,
                    &mut *reader,
                    max_output,
                    &tx_stream,
                    &credit,
                    &cancel,
                    &manager_stream,
                );
                streams_for_thread.remove(stream_id);
                wait_and_notify(child, proc_id, log_path_for_wait, manager, tx);
            });
        } else {
            thread::spawn(move || {
                wait_and_notify(child, proc_id, log_path_for_wait, manager, tx);
            });
        }

        Ok(ExecSpawnResult { proc_id, pid })
    }

    pub fn kill(&self, params: ExecKillParams) -> ExecKillResult {
        let entry = {
            let guard = self.procs.lock().unwrap();
            guard.get(&params.proc_id).map(|p| {
                #[cfg(windows)]
                {
                    (p.pid, p.job_handle)
                }
                #[cfg(not(windows))]
                {
                    p.pid
                }
            })
        };

        let Some(info) = entry else {
            return ExecKillResult { ok: false };
        };

        #[cfg(unix)]
        {
            let pid = info as i32;
            let sig = match params.signal.to_uppercase().as_str() {
                "SIGINT" | "INT" => libc::SIGINT,
                "SIGKILL" | "KILL" => libc::SIGKILL,
                _ => libc::SIGTERM,
            };
            let target = if params.tree { -pid } else { pid };
            let rc = unsafe { libc::kill(target, sig) };
            ExecKillResult { ok: rc == 0 }
        }

        #[cfg(windows)]
        {
            let (pid, job_handle) = info;
            let ok = kill_windows_proc(pid, job_handle, params.tree);
            ExecKillResult { ok }
        }
    }

    pub fn list(&self) -> ExecListResult {
        let guard = self.procs.lock().unwrap();
        let procs = guard
            .iter()
            .map(|(&proc_id, p)| ExecListEntry {
                proc_id,
                pid: p.pid,
            })
            .collect();
        ExecListResult { procs }
    }

    pub fn kill_disconnect_children(&self, kill_all: bool) {
        let targets: Vec<u32> = {
            let guard = self.procs.lock().unwrap();
            guard
                .iter()
                .filter(|(_, p)| kill_all || p.kill_on_disconnect)
                .map(|(&id, _)| id)
                .collect()
        };
        for proc_id in targets {
            let _ = self.kill(ExecKillParams {
                proc_id,
                signal: "SIGKILL".to_string(),
                tree: true,
            });
        }
    }
}

fn stream_child_output(
    proc_id: u32,
    stream_id: u32,
    reader: &mut dyn Read,
    max_output: Option<u64>,
    tx: &SyncSender<Frame>,
    credit: &CreditGate,
    cancel: &AtomicBool,
    manager: &Arc<ExecManager>,
) {
    let mut seq = 0u64;
    let mut total = 0u64;
    let mut buf = vec![0u8; 32 * 1024];
    loop {
        let allowed = credit.acquire(buf.len(), cancel);
        if allowed == 0 {
            break;
        }
        match reader.read(&mut buf[..allowed]) {
            Ok(0) => {
                credit.add_credit(allowed);
                break;
            }
            Ok(n) => {
                if n < allowed {
                    credit.add_credit(allowed - n);
                }
                total += n as u64;
                if let Some(cap) = max_output {
                    if total > cap {
                        let _ = manager.kill(ExecKillParams {
                            proc_id,
                            signal: "SIGKILL".to_string(),
                            tree: true,
                        });
                        break;
                    }
                }
                if tx
                    .send(Frame::stream_data(stream_id, seq, buf[..n].to_vec()))
                    .is_err()
                {
                    break;
                }
                seq += 1;
            }
            Err(_) => break,
        }
    }
    let _ = tx.send(Frame::stream_end_ok::<serde_json::Value>(stream_id, None));
}

fn wait_and_notify(
    mut child: Child,
    proc_id: u32,
    log_path: Option<std::path::PathBuf>,
    manager: Arc<ExecManager>,
    tx: SyncSender<Frame>,
) {
    let status = child.wait().ok();

    let removed = manager.procs.lock().unwrap().remove(&proc_id);
    #[cfg(windows)]
    if let Some(p) = removed {
        close_windows_job(p.job_handle);
    }
    #[cfg(not(windows))]
    let _ = removed;

    let exit_code = status.and_then(|s| s.code());
    #[cfg(unix)]
    let signal = status.and_then(|s| {
        use std::os::unix::process::ExitStatusExt;
        s.signal().map(signal_name)
    });
    #[cfg(not(unix))]
    let signal: Option<String> = None;

    let log_bytes = log_path
        .as_deref()
        .and_then(|p| fs::metadata(p).ok())
        .map(|m| m.len());

    let _ = tx.send(Frame::notify(
        "exec.exit",
        &ExecExitEvent {
            proc_id,
            exit_code,
            signal,
            log_bytes,
        },
    ));
}

#[cfg(unix)]
fn signal_name(sig: i32) -> String {
    match sig {
        libc::SIGINT => "SIGINT".to_string(),
        libc::SIGTERM => "SIGTERM".to_string(),
        libc::SIGKILL => "SIGKILL".to_string(),
        libc::SIGHUP => "SIGHUP".to_string(),
        libc::SIGPIPE => "SIGPIPE".to_string(),
        other => format!("SIG{other}"),
    }
}

#[cfg(unix)]
fn create_merged_pipe(
    merge_stderr: bool,
) -> Result<(Box<dyn Read + Send>, Stdio, Stdio), SepError> {
    use std::os::unix::io::FromRawFd;
    let mut fds = [0i32; 2];
    if unsafe { libc::pipe(fds.as_mut_ptr()) } != 0 {
        return Err(SepError::from_io(std::io::Error::last_os_error()));
    }
    let reader = unsafe { fs::File::from_raw_fd(fds[0]) };
    let writer_out = unsafe { fs::File::from_raw_fd(fds[1]) };
    let writer_err = if merge_stderr {
        let cloned = writer_out.try_clone().map_err(SepError::from_io)?;
        Stdio::from(cloned)
    } else {
        Stdio::null()
    };
    Ok((Box::new(reader), Stdio::from(writer_out), writer_err))
}

#[cfg(windows)]
fn create_merged_pipe(
    merge_stderr: bool,
) -> Result<(Box<dyn Read + Send>, Stdio, Stdio), SepError> {
    use std::os::windows::io::FromRawHandle;
    use windows_sys::Win32::Security::SECURITY_ATTRIBUTES;
    use windows_sys::Win32::System::Pipes::CreatePipe;

    let mut read_h = std::ptr::null_mut();
    let mut write_h = std::ptr::null_mut();
    let sa = SECURITY_ATTRIBUTES {
        nLength: std::mem::size_of::<SECURITY_ATTRIBUTES>() as u32,
        lpSecurityDescriptor: std::ptr::null_mut(),
        bInheritHandle: 1,
    };
    let ok = unsafe { CreatePipe(&mut read_h, &mut write_h, &sa, 0) };
    if ok == 0 {
        return Err(SepError::from_io(std::io::Error::last_os_error()));
    }
    let reader = unsafe { fs::File::from_raw_handle(read_h) };
    let writer_out = unsafe { fs::File::from_raw_handle(write_h) };
    let writer_err = if merge_stderr {
        let cloned = writer_out.try_clone().map_err(SepError::from_io)?;
        Stdio::from(cloned)
    } else {
        Stdio::null()
    };
    Ok((Box::new(reader), Stdio::from(writer_out), writer_err))
}

#[cfg(windows)]
fn attach_windows_job(child: &Child) -> isize {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
        SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
        JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    };
    unsafe {
        let job = CreateJobObjectW(std::ptr::null(), std::ptr::null());
        if job.is_null() {
            return 0;
        }
        let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
        info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        SetInformationJobObject(
            job,
            JobObjectExtendedLimitInformation,
            &info as *const _ as *const _,
            std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
        );
        AssignProcessToJobObject(job, child.as_raw_handle());
        job as isize
    }
}

#[cfg(windows)]
fn kill_windows_proc(pid: u32, job_handle: isize, tree: bool) -> bool {
    use windows_sys::Win32::Foundation::CloseHandle;
    use windows_sys::Win32::System::JobObjects::TerminateJobObject;
    use windows_sys::Win32::System::Threading::{OpenProcess, TerminateProcess, PROCESS_TERMINATE};
    unsafe {
        if tree && job_handle != 0 {
            if TerminateJobObject(job_handle as *mut _, 1) != 0 {
                return true;
            }
        }
        let h = OpenProcess(PROCESS_TERMINATE, 0, pid);
        if h.is_null() {
            return false;
        }
        let ok = TerminateProcess(h, 1) != 0;
        CloseHandle(h);
        ok
    }
}

#[cfg(windows)]
fn close_windows_job(job_handle: isize) {
    if job_handle != 0 {
        unsafe {
            windows_sys::Win32::Foundation::CloseHandle(job_handle as *mut _);
        }
    }
}
