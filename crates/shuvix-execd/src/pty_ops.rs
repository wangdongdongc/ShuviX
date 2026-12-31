use crate::protocol::{CreditGate, Frame, SepError, StreamRegistry};
use crate::sys_ops::{default_shell, home_directory};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::io::{Read, Write};
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::mpsc::SyncSender;
use std::sync::{Arc, Mutex};
use std::thread;

#[derive(Debug, Deserialize)]
pub struct PtyOpenParams {
    #[serde(default)]
    pub argv: Vec<String>,
    #[serde(default)]
    pub cwd: Option<String>,
    #[serde(default)]
    pub env: HashMap<String, String>,
    #[serde(default = "default_cols")]
    pub cols: u16,
    #[serde(default = "default_rows")]
    pub rows: u16,
}

fn default_cols() -> u16 {
    80
}
fn default_rows() -> u16 {
    24
}

#[derive(Debug, Serialize)]
pub struct PtyOpenResult {
    pub pty_id: u32,
    pub pid: u32,
}

#[derive(Debug, Deserialize)]
pub struct PtyWriteParams {
    pub pty_id: u32,
}

#[derive(Debug, Deserialize)]
pub struct PtyResizeParams {
    pub pty_id: u32,
    pub cols: u16,
    pub rows: u16,
}

#[derive(Debug, Deserialize)]
pub struct PtyKillParams {
    pub pty_id: u32,
}

#[derive(Debug, Serialize)]
pub struct PtyOkResult {
    pub ok: bool,
}

#[derive(Debug, Serialize)]
pub struct PtyExitEvent {
    pub pty_id: u32,
    pub exit_code: Option<i32>,
    pub signal: Option<String>,
}

struct ManagedPty {
    writer: Mutex<Box<dyn Write + Send>>,
    ctrl: PtyControl,
}

pub struct PtyManager {
    next_id: AtomicU32,
    ptys: Arc<Mutex<HashMap<u32, Arc<ManagedPty>>>>,
}

impl PtyManager {
    pub fn new() -> Arc<Self> {
        Arc::new(Self {
            next_id: AtomicU32::new(1),
            ptys: Arc::new(Mutex::new(HashMap::new())),
        })
    }

    pub fn open(
        self: &Arc<Self>,
        stream_id: u32,
        mut params: PtyOpenParams,
        tx: SyncSender<Frame>,
        streams: Arc<StreamRegistry>,
    ) -> Result<PtyOpenResult, SepError> {
        let argv = if params.argv.is_empty() {
            vec![default_shell()]
        } else {
            params.argv
        };
        let cwd = params.cwd.unwrap_or_else(home_directory);
        let cols = params.cols.max(1);
        let rows = params.rows.max(1);

        crate::rg_path::add_fallback(&mut params.env, false);
        let spawned = spawn_native_pty(&argv, &cwd, &params.env, cols, rows)?;
        let pid = spawned.pid;
        let pty_id = self.next_id.fetch_add(1, Ordering::Relaxed);

        let managed = Arc::new(ManagedPty {
            writer: Mutex::new(spawned.writer),
            ctrl: spawned.ctrl,
        });
        self.ptys.lock().unwrap().insert(pty_id, managed);

        let (cancel, credit_opt) = streams.register(stream_id, true);
        let credit = credit_opt.expect("credit gate registered");
        let manager = Arc::clone(self);
        let streams_for_thread = Arc::clone(&streams);
        let mut reader = spawned.reader;
        let waiter = spawned.waiter;

        thread::spawn(move || {
            stream_pty_output(stream_id, &mut *reader, &tx, &credit, &cancel);
            streams_for_thread.remove(stream_id);
            let (exit_code, signal) = waiter();
            manager.ptys.lock().unwrap().remove(&pty_id);
            let _ = tx.send(Frame::notify(
                "pty.exit",
                &PtyExitEvent {
                    pty_id,
                    exit_code,
                    signal,
                },
            ));
        });

        Ok(PtyOpenResult { pty_id, pid })
    }

    pub fn write(&self, params: PtyWriteParams, body: &[u8]) -> Result<PtyOkResult, SepError> {
        let handle = self
            .ptys
            .lock()
            .unwrap()
            .get(&params.pty_id)
            .cloned()
            .ok_or_else(|| SepError::new("ENOENT", format!("pty {} not found", params.pty_id)))?;
        let mut w = handle.writer.lock().unwrap();
        w.write_all(body).map_err(SepError::from_io)?;
        let _ = w.flush();
        Ok(PtyOkResult { ok: true })
    }

    pub fn resize(&self, params: PtyResizeParams) -> Result<PtyOkResult, SepError> {
        let handle = self
            .ptys
            .lock()
            .unwrap()
            .get(&params.pty_id)
            .cloned()
            .ok_or_else(|| SepError::new("ENOENT", format!("pty {} not found", params.pty_id)))?;
        handle.ctrl.resize(params.cols.max(1), params.rows.max(1))?;
        Ok(PtyOkResult { ok: true })
    }

    pub fn kill(&self, params: PtyKillParams) -> PtyOkResult {
        let handle = self.ptys.lock().unwrap().remove(&params.pty_id);
        match handle {
            Some(h) => {
                h.ctrl.kill();
                PtyOkResult { ok: true }
            }
            None => PtyOkResult { ok: false },
        }
    }

    pub fn kill_all(&self) {
        let all: Vec<Arc<ManagedPty>> = self.ptys.lock().unwrap().drain().map(|(_, v)| v).collect();
        for h in all {
            h.ctrl.kill();
        }
    }
}

fn stream_pty_output(
    stream_id: u32,
    reader: &mut dyn Read,
    tx: &SyncSender<Frame>,
    credit: &CreditGate,
    cancel: &AtomicBool,
) {
    let mut seq = 0u64;
    let mut buf = vec![0u8; 16 * 1024];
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
                if tx
                    .send(Frame::stream_data(stream_id, seq, buf[..n].to_vec()))
                    .is_err()
                {
                    break;
                }
                seq += 1;
            }
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(_) => break,
        }
    }
    let _ = tx.send(Frame::stream_end_ok::<serde_json::Value>(stream_id, None));
}

struct SpawnedPty {
    pid: u32,
    reader: Box<dyn Read + Send>,
    writer: Box<dyn Write + Send>,
    ctrl: PtyControl,
    waiter: Box<dyn FnOnce() -> (Option<i32>, Option<String>) + Send>,
}

// ─── Unix PTY (POSIX openpty + fork/exec + TIOCSWINSZ) ────────────────

#[cfg(unix)]
struct PtyControl {
    master_fd: i32,
    child_pid: i32,
}

#[cfg(unix)]
impl PtyControl {
    fn resize(&self, cols: u16, rows: u16) -> Result<(), SepError> {
        let ws = libc::winsize {
            ws_row: rows,
            ws_col: cols,
            ws_xpixel: 0,
            ws_ypixel: 0,
        };
        let rc = unsafe { libc::ioctl(self.master_fd, libc::TIOCSWINSZ, &ws) };
        if rc != 0 {
            return Err(SepError::from_io(std::io::Error::last_os_error()));
        }
        Ok(())
    }

    fn kill(&self) {
        unsafe {
            libc::kill(-self.child_pid, libc::SIGHUP);
            libc::kill(-self.child_pid, libc::SIGKILL);
        }
    }
}

#[cfg(unix)]
fn spawn_native_pty(
    argv: &[String],
    cwd: &str,
    extra_env: &HashMap<String, String>,
    cols: u16,
    rows: u16,
) -> Result<SpawnedPty, SepError> {
    use std::ffi::CString;
    use std::os::unix::io::FromRawFd;

    let mut master_fd: libc::c_int = -1;
    let mut slave_fd: libc::c_int = -1;
    let mut ws = libc::winsize {
        ws_row: rows,
        ws_col: cols,
        ws_xpixel: 0,
        ws_ypixel: 0,
    };

    let rc = unsafe {
        libc::openpty(
            &mut master_fd,
            &mut slave_fd,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            &mut ws,
        )
    };
    if rc != 0 {
        return Err(SepError::from_io(std::io::Error::last_os_error()));
    }

    // Prepare C strings BEFORE fork (async-signal-safety!)
    let c_prog = CString::new(argv[0].as_str())
        .map_err(|_| SepError::new("EINVAL", "invalid NUL in pty argv[0]"))?;
    let mut c_args: Vec<CString> = Vec::with_capacity(argv.len());
    for a in argv {
        c_args.push(
            CString::new(a.as_str())
                .map_err(|_| SepError::new("EINVAL", "invalid NUL in pty argv"))?,
        );
    }
    let mut arg_ptrs: Vec<*const libc::c_char> = c_args.iter().map(|s| s.as_ptr()).collect();
    arg_ptrs.push(std::ptr::null());

    let c_cwd = CString::new(cwd).map_err(|_| SepError::new("EINVAL", "invalid NUL in pty cwd"))?;

    let mut env_map: HashMap<String, String> = std::env::vars().collect();
    env_map
        .entry("TERM".to_string())
        .or_insert_with(|| "xterm-256color".to_string());
    env_map
        .entry("COLORTERM".to_string())
        .or_insert_with(|| "truecolor".to_string());
    for (k, v) in extra_env {
        env_map.insert(k.clone(), v.clone());
    }
    let mut c_envs: Vec<CString> = Vec::with_capacity(env_map.len());
    for (k, v) in env_map {
        if let Ok(cs) = CString::new(format!("{k}={v}")) {
            c_envs.push(cs);
        }
    }
    let mut env_ptrs: Vec<*const libc::c_char> = c_envs.iter().map(|s| s.as_ptr()).collect();
    env_ptrs.push(std::ptr::null());

    let pid = unsafe { libc::fork() };
    if pid < 0 {
        let err = std::io::Error::last_os_error();
        unsafe {
            libc::close(master_fd);
            libc::close(slave_fd);
        }
        return Err(SepError::from_io(err));
    }

    if pid == 0 {
        // Child process: set session, controlling TTY, dup2 stdio, chdir, execve/execvp
        unsafe {
            libc::close(master_fd);
            libc::setsid();
            #[allow(clippy::useless_conversion)]
            libc::ioctl(slave_fd, libc::TIOCSCTTY.into(), 0);
            libc::dup2(slave_fd, 0);
            libc::dup2(slave_fd, 1);
            libc::dup2(slave_fd, 2);
            if slave_fd > 2 {
                libc::close(slave_fd);
            }
            let _ = libc::chdir(c_cwd.as_ptr());
            if argv[0].contains('/') {
                libc::execve(c_prog.as_ptr(), arg_ptrs.as_ptr(), env_ptrs.as_ptr());
            } else {
                // Set env for execvp fallback
                for cs in &c_envs {
                    if let Ok(s) = cs.to_str() {
                        if let Some((k, v)) = s.split_once('=') {
                            if let (Ok(ck), Ok(cv)) = (CString::new(k), CString::new(v)) {
                                libc::setenv(ck.as_ptr(), cv.as_ptr(), 1);
                            }
                        }
                    }
                }
                libc::execvp(c_prog.as_ptr(), arg_ptrs.as_ptr());
            }
            libc::_exit(127);
        }
    }

    // Parent process
    unsafe {
        libc::close(slave_fd);
    }
    let write_fd = unsafe { libc::dup(master_fd) };
    if write_fd < 0 {
        let err = std::io::Error::last_os_error();
        unsafe {
            libc::close(master_fd);
            libc::kill(-pid, libc::SIGKILL);
        }
        return Err(SepError::from_io(err));
    }

    let reader = unsafe { std::fs::File::from_raw_fd(master_fd) };
    let writer = unsafe { std::fs::File::from_raw_fd(write_fd) };

    let waiter = Box::new(move || -> (Option<i32>, Option<String>) {
        let mut status: libc::c_int = 0;
        loop {
            let r = unsafe { libc::waitpid(pid, &mut status, 0) };
            if r < 0 {
                let err = std::io::Error::last_os_error();
                if err.kind() == std::io::ErrorKind::Interrupted {
                    continue;
                }
                return (None, None);
            }
            break;
        }
        if libc::WIFEXITED(status) {
            (Some(libc::WEXITSTATUS(status)), None)
        } else if libc::WIFSIGNALED(status) {
            let sig = libc::WTERMSIG(status);
            (None, Some(format!("SIG{sig}")))
        } else {
            (None, None)
        }
    });

    Ok(SpawnedPty {
        pid: pid as u32,
        reader: Box::new(reader),
        writer: Box::new(writer),
        ctrl: PtyControl {
            master_fd: write_fd, // valid fd referring to same master pty
            child_pid: pid,
        },
        waiter,
    })
}

// ─── Windows ConPTY (CreatePseudoConsole) ─────────────────────────────

#[cfg(windows)]
struct PtyControl {
    hpc: isize,
    proc_handle: isize,
}

#[cfg(windows)]
impl PtyControl {
    fn resize(&self, cols: u16, rows: u16) -> Result<(), SepError> {
        use windows_sys::Win32::System::Console::{ResizePseudoConsole, COORD};
        let size = COORD {
            X: cols as i16,
            Y: rows as i16,
        };
        let hr = unsafe { ResizePseudoConsole(self.hpc, size) };
        if hr != 0 {
            return Err(SepError::new(
                "INTERNAL",
                format!("ResizePseudoConsole failed: 0x{hr:08x}"),
            ));
        }
        Ok(())
    }

    fn kill(&self) {
        use windows_sys::Win32::System::Console::ClosePseudoConsole;
        use windows_sys::Win32::System::Threading::TerminateProcess;
        unsafe {
            TerminateProcess(self.proc_handle as *mut _, 1);
            ClosePseudoConsole(self.hpc);
        }
    }
}

#[cfg(windows)]
fn to_wide_null(s: &str) -> Vec<u16> {
    use std::os::windows::ffi::OsStrExt;
    std::ffi::OsStr::new(s).encode_wide().chain(Some(0)).collect()
}

#[cfg(windows)]
fn quote_windows_cmdline(argv: &[String]) -> String {
    argv.iter()
        .map(|arg| {
            if arg.is_empty() || arg.contains([' ', '\t', '"']) {
                let escaped = arg.replace('"', "\\\"");
                format!("\"{escaped}\"")
            } else {
                arg.clone()
            }
        })
        .collect::<Vec<_>>()
        .join(" ")
}

#[cfg(windows)]
fn spawn_native_pty(
    argv: &[String],
    cwd: &str,
    extra_env: &HashMap<String, String>,
    cols: u16,
    rows: u16,
) -> Result<SpawnedPty, SepError> {
    use std::os::windows::io::FromRawHandle;
    use windows_sys::Win32::Foundation::{CloseHandle, HANDLE};
    use windows_sys::Win32::System::Console::{
        ClosePseudoConsole, CreatePseudoConsole, COORD,
    };
    use windows_sys::Win32::System::Pipes::CreatePipe;
    use windows_sys::Win32::System::Threading::{
        CreateProcessW, DeleteProcThreadAttributeList, GetExitCodeProcess,
        InitializeProcThreadAttributeList, UpdateProcThreadAttribute, WaitForSingleObject,
        EXTENDED_STARTUPINFO_PRESENT, INFINITE, PROCESS_INFORMATION,
        PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE, STARTUPINFOEXW,
    };

    unsafe {
        let mut pty_in_r: HANDLE = std::ptr::null_mut();
        let mut pty_in_w: HANDLE = std::ptr::null_mut();
        let mut pty_out_r: HANDLE = std::ptr::null_mut();
        let mut pty_out_w: HANDLE = std::ptr::null_mut();

        if CreatePipe(&mut pty_in_r, &mut pty_in_w, std::ptr::null(), 0) == 0 {
            return Err(SepError::from_io(std::io::Error::last_os_error()));
        }
        if CreatePipe(&mut pty_out_r, &mut pty_out_w, std::ptr::null(), 0) == 0 {
            CloseHandle(pty_in_r);
            CloseHandle(pty_in_w);
            return Err(SepError::from_io(std::io::Error::last_os_error()));
        }

        let size = COORD {
            X: cols as i16,
            Y: rows as i16,
        };
        let mut hpc: isize = 0;
        let hr = CreatePseudoConsole(size, pty_in_r, pty_out_w, 0, &mut hpc);
        CloseHandle(pty_in_r);
        CloseHandle(pty_out_w);
        if hr != 0 {
            CloseHandle(pty_in_w);
            CloseHandle(pty_out_r);
            return Err(SepError::new(
                "INTERNAL",
                format!("CreatePseudoConsole failed: 0x{hr:08x}"),
            ));
        }

        let mut attr_size: usize = 0;
        InitializeProcThreadAttributeList(std::ptr::null_mut(), 1, 0, &mut attr_size);
        let mut attr_buf = vec![0u8; attr_size];
        let attr_list = attr_buf.as_mut_ptr() as *mut _;
        if InitializeProcThreadAttributeList(attr_list, 1, 0, &mut attr_size) == 0 {
            ClosePseudoConsole(hpc);
            CloseHandle(pty_in_w);
            CloseHandle(pty_out_r);
            return Err(SepError::from_io(std::io::Error::last_os_error()));
        }

        if UpdateProcThreadAttribute(
            attr_list,
            0,
            PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE as usize,
            hpc as *const _,
            std::mem::size_of::<isize>(),
            std::ptr::null_mut(),
            std::ptr::null(),
        ) == 0
        {
            DeleteProcThreadAttributeList(attr_list);
            ClosePseudoConsole(hpc);
            CloseHandle(pty_in_w);
            CloseHandle(pty_out_r);
            return Err(SepError::from_io(std::io::Error::last_os_error()));
        }

        let mut si: STARTUPINFOEXW = std::mem::zeroed();
        si.StartupInfo.cb = std::mem::size_of::<STARTUPINFOEXW>() as u32;
        si.lpAttributeList = attr_list;

        let mut pi: PROCESS_INFORMATION = std::mem::zeroed();
        let mut cmdline = to_wide_null(&quote_windows_cmdline(argv));
        let cwd_w = to_wide_null(cwd);

        // Apply extra_env temporarily or build Unicode env block
        let mut env_block: Option<Vec<u16>> = None;
        let mut creation_flags = EXTENDED_STARTUPINFO_PRESENT;
        if !extra_env.is_empty() {
            let mut merged: HashMap<String, String> = std::env::vars().collect();
            for (k, v) in extra_env {
                merged.insert(k.clone(), v.clone());
            }
            let mut block: Vec<u16> = Vec::new();
            for (k, v) in merged {
                block.extend(to_wide_null(&format!("{k}={v}")));
            }
            block.push(0);
            env_block = Some(block);
            creation_flags |= windows_sys::Win32::System::Threading::CREATE_UNICODE_ENVIRONMENT;
        }

        let ok = CreateProcessW(
            std::ptr::null(),
            cmdline.as_mut_ptr(),
            std::ptr::null(),
            std::ptr::null(),
            0,
            creation_flags,
            env_block
                .as_ref()
                .map(|b| b.as_ptr() as *const _)
                .unwrap_or(std::ptr::null()),
            cwd_w.as_ptr(),
            &si.StartupInfo,
            &mut pi,
        );
        DeleteProcThreadAttributeList(attr_list);
        if ok == 0 {
            let err = std::io::Error::last_os_error();
            ClosePseudoConsole(hpc);
            CloseHandle(pty_in_w);
            CloseHandle(pty_out_r);
            return Err(SepError::from_io(err));
        }

        CloseHandle(pi.hThread);
        let reader = std::fs::File::from_raw_handle(pty_out_r);
        let writer = std::fs::File::from_raw_handle(pty_in_w);
        let proc_h = pi.hProcess as isize;

        let waiter = Box::new(move || -> (Option<i32>, Option<String>) {
            WaitForSingleObject(proc_h as *mut _, INFINITE);
            let mut code: u32 = 0;
            let got = GetExitCodeProcess(proc_h as *mut _, &mut code);
            CloseHandle(proc_h as *mut _);
            ClosePseudoConsole(hpc);
            if got != 0 {
                (Some(code as i32), None)
            } else {
                (None, None)
            }
        });

        Ok(SpawnedPty {
            pid: pi.dwProcessId,
            reader: Box::new(reader),
            writer: Box::new(writer),
            ctrl: PtyControl {
                hpc,
                proc_handle: proc_h,
            },
            waiter,
        })
    }
}
