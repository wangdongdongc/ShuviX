//! iOS（及 Unix 宿主测试）内嵌 `shuvix-execd` 的 C ABI：
//! 不 fork 子进程，只用两条 `libc::pipe` + 一条后台线程跑同一个加密 stdio server（`allow_process = false`）。

use std::ffi::{c_char, c_int, c_void, CStr};
use std::io::{self, Read, Write};
use std::os::unix::io::RawFd;
use std::thread::JoinHandle;

use crate::{crypto, serve_with_psk};

struct PipeReader {
    fd: RawFd,
}

impl Read for PipeReader {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        loop {
            let n = unsafe { libc::read(self.fd, buf.as_mut_ptr() as *mut c_void, buf.len()) };
            if n >= 0 {
                return Ok(n as usize);
            }
            let err = io::Error::last_os_error();
            if err.kind() == io::ErrorKind::Interrupted {
                continue;
            }
            return Err(err);
        }
    }
}

impl Drop for PipeReader {
    fn drop(&mut self) {
        if self.fd >= 0 {
            unsafe { libc::close(self.fd) };
            self.fd = -1;
        }
    }
}

struct PipeWriter {
    fd: RawFd,
}

impl Write for PipeWriter {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        loop {
            let n = unsafe { libc::write(self.fd, buf.as_ptr() as *const c_void, buf.len()) };
            if n >= 0 {
                return Ok(n as usize);
            }
            let err = io::Error::last_os_error();
            if err.kind() == io::ErrorKind::Interrupted {
                continue;
            }
            return Err(err);
        }
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

impl Drop for PipeWriter {
    fn drop(&mut self) {
        if self.fd >= 0 {
            unsafe { libc::close(self.fd) };
            self.fd = -1;
        }
    }
}

pub struct HostHandle {
    thread: Option<JoinHandle<()>>,
    host_write_fd: RawFd,
    host_read_fd: RawFd,
}

fn setup_fd(fd: RawFd) {
    unsafe {
        libc::fcntl(fd, libc::F_SETFD, libc::FD_CLOEXEC);
        #[cfg(any(target_os = "macos", target_os = "ios"))]
        libc::fcntl(fd, libc::F_SETNOSIGPIPE, 1);
    }
}

fn close_fd(fd: &mut RawFd) {
    if *fd >= 0 {
        unsafe { libc::close(*fd) };
        *fd = -1;
    }
}

fn make_pipe() -> io::Result<[RawFd; 2]> {
    let mut fds = [0; 2];
    if unsafe { libc::pipe(fds.as_mut_ptr()) } != 0 {
        return Err(io::Error::last_os_error());
    }
    for fd in fds {
        setup_fd(fd);
    }
    Ok(fds)
}

/// 启动内嵌 host execd。返回不透明句柄，并写出宿主侧要用的 `write_fd`（喂给 server）与 `read_fd`（读 server 输出）。
#[no_mangle]
pub unsafe extern "C" fn shuvix_execd_host_start(
    psk_hex: *const c_char,
    out_host_write_fd: *mut c_int,
    out_host_read_fd: *mut c_int,
) -> *mut c_void {
    if psk_hex.is_null() || out_host_write_fd.is_null() || out_host_read_fd.is_null() {
        return std::ptr::null_mut();
    }
    let Ok(hex) = CStr::from_ptr(psk_hex).to_str() else {
        return std::ptr::null_mut();
    };
    let Ok(key) = crypto::parse_psk_hex(hex) else {
        return std::ptr::null_mut();
    };
    let Ok(in_pipe) = make_pipe() else {
        return std::ptr::null_mut();
    };
    let Ok(out_pipe) = make_pipe() else {
        for fd in in_pipe {
            libc::close(fd);
        }
        return std::ptr::null_mut();
    };

    let thread = std::thread::spawn(move || {
        let reader = PipeReader { fd: in_pipe[0] };
        let writer = PipeWriter { fd: out_pipe[1] };
        let _ = serve_with_psk(reader, writer, key, false);
        // in_pipe[1] / out_pipe[0] 属宿主侧，在线程外的 HostHandle 里持有
    });

    *out_host_write_fd = in_pipe[1];
    *out_host_read_fd = out_pipe[0];
    let handle = Box::new(HostHandle {
        thread: Some(thread),
        host_write_fd: in_pipe[1],
        host_read_fd: out_pipe[0],
    });
    Box::into_raw(handle) as *mut c_void
}

#[no_mangle]
pub unsafe extern "C" fn shuvix_execd_host_stop(handle: *mut c_void) {
    if handle.is_null() {
        return;
    }
    let mut h = Box::from_raw(handle as *mut HostHandle);
    // 先关宿主写端让 server 读到 EOF 退出（server 线程结束会关它的 stdout 写端），再回收线程、最后关宿主读端
    close_fd(&mut h.host_write_fd);
    if let Some(t) = h.thread.take() {
        let _ = t.join();
    }
    close_fd(&mut h.host_read_fd);
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::{read_frame, write_frame, Frame, FrameKind, PROTOCOL_VERSION};
    use std::ffi::CString;
        use std::time::Duration;

    struct FdWriter(RawFd);
    impl Write for FdWriter {
        fn write(&mut self, b: &[u8]) -> io::Result<usize> {
            let n = unsafe { libc::write(self.0, b.as_ptr() as *const c_void, b.len()) };
            if n < 0 {
                return Err(io::Error::last_os_error());
            }
            Ok(n as usize)
        }
        fn flush(&mut self) -> io::Result<()> {
            Ok(())
        }
    }

    #[test]
    fn embedded_host_serves_fs_and_rejects_process_ops() {
        let base = std::env::temp_dir().join(format!("shuvix-execd-ffi-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(&base).unwrap();

        let key_hex = "00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff";
        let key = crypto::parse_psk_hex(key_hex).unwrap();
        let psk = CString::new(key_hex).unwrap();
        let mut host_write: c_int = -1;
        let mut host_read: c_int = -1;

        unsafe {
            let handle = shuvix_execd_host_start(
                psk.as_ptr(),
                &mut host_write as *mut c_int,
                &mut host_read as *mut c_int,
            );
            assert!(!handle.is_null());

            let reader = PipeReader { fd: host_read };
            let writer = FdWriter(host_write);
            let (mut enc_r, mut enc_w) =
                crypto::client_handshake(reader, writer, &key).unwrap();
            let mut r = enc_r;
            let w = &mut enc_w;

            let hello = serde_json::json!({ "method": "sys.hello", "params": serde_json::json!({
                    "protocol_min": PROTOCOL_VERSION,
                    "protocol_max": PROTOCOL_VERSION,
                    "max_frame_bytes": 16 * 1024 * 1024
                }) });
            write_frame(w, &Frame::with_json(FrameKind::Req, 1, &hello, Vec::new())).unwrap();
            w.flush().unwrap();
            let res1 = read_frame(&mut r, 16 * 1024 * 1024).unwrap().unwrap();
            assert!(matches!(res1.kind, FrameKind::ResOk), "hello failed: {:?}", res1.meta);

            // fs.write_bytes 写原生临时目录下的 md
            let file_path = base.join("note.md");
            let wp = file_path.to_string_lossy().to_string();
            let wreq = serde_json::json!({ "method": "fs.write_bytes", "params": serde_json::json!({ "path": wp, "create_dirs": true }) });
            write_frame(w, &Frame::with_json(FrameKind::Req, 2, &wreq, b"hello librarian".to_vec())).unwrap();
            w.flush().unwrap();
            let r2 = read_frame(&mut r, 16 * 1024 * 1024).unwrap().unwrap();
            assert!(matches!(r2.kind, FrameKind::ResOk), "write failed: {}", String::from_utf8_lossy(&r2.meta));

            // fs.grep 纯 Rust grep-searcher 在原生目录里搜到
            let greq = serde_json::json!({ "method": "fs.grep", "params": serde_json::json!({ "cwd": base.to_string_lossy(), "pattern": "librarian" }) });
            write_frame(w, &Frame::with_json(FrameKind::Req, 3, &greq, Vec::new())).unwrap();
            w.flush().unwrap();
            let r3 = read_frame(&mut r, 16 * 1024 * 1024).unwrap().unwrap();
            assert!(matches!(r3.kind, FrameKind::ResOk), "grep failed: {}", String::from_utf8_lossy(&r3.meta));
            assert!(String::from_utf8_lossy(&r3.meta).contains("note.md"), "grep meta: {}", String::from_utf8_lossy(&r3.meta));

            // exec.spawn 被 allow_process=false 硬拦
            let ereq = serde_json::json!({ "method": "exec.spawn", "params": serde_json::json!({ "argv": ["/bin/sh", "-c", "echo bad"] }) });
            write_frame(w, &Frame::with_json(FrameKind::Req, 4, &ereq, Vec::new())).unwrap();
            w.flush().unwrap();
            let r4 = read_frame(&mut r, 16 * 1024 * 1024).unwrap().unwrap();
            assert!(matches!(r4.kind, FrameKind::ResErr), "exec.spawn should be rejected, got {:?}", r4.meta);
            assert!(String::from_utf8_lossy(&r4.meta).contains("UNSUPPORTED"));

            drop(r);
            drop(enc_w);
            shuvix_execd_host_stop(handle);
        }

        // server 侧后台线程应已在 EOF 下正常退出并回收
        std::thread::sleep(Duration::from_millis(20));
        assert_eq!(std::fs::read_to_string(base.join("note.md")).unwrap(), "hello librarian");
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn allow_process_false_blocks_every_disabled_method_and_allows_fs() {
        use std::os::unix::net::UnixStream;

        let stamp = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let base = std::env::temp_dir().join(format!("shuvix-execd-gate-false-{}-{stamp}", std::process::id()));
        std::fs::create_dir_all(&base).unwrap();

        let key_hex = "00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff";
        let key = crypto::parse_psk_hex(key_hex).unwrap();
        let (c0, s0) = UnixStream::pair().unwrap();
        let c_read = c0.try_clone().unwrap();
        let s_read = s0.try_clone().unwrap();
        let server = std::thread::spawn(move || serve_with_psk(s_read, s0, key, false));

        let (mut r, mut w) = crypto::client_handshake(c_read, c0, &key).unwrap();
        let hello = serde_json::json!({ "method": "sys.hello", "params": {
            "protocol_min": PROTOCOL_VERSION,
            "protocol_max": PROTOCOL_VERSION,
            "max_frame_bytes": 16 * 1024 * 1024
        } });
        write_frame(&mut w, &Frame::with_json(FrameKind::Req, 1, &hello, Vec::new())).unwrap();
        w.flush().unwrap();
        let h_res = read_frame(&mut r, 16 * 1024 * 1024).unwrap().unwrap();
        assert!(matches!(h_res.kind, FrameKind::ResOk), "hello: {:?}", h_res.meta);

        let mut next_id = 10u32;
        let mut call = |method: &str, params: serde_json::Value, body: Vec<u8>| -> Frame {
            next_id += 1;
            let id = next_id;
            let req = serde_json::json!({ "method": method, "params": params });
            write_frame(&mut w, &Frame::with_json(FrameKind::Req, id, &req, body)).unwrap();
            w.flush().unwrap();
            loop {
                let f = read_frame(&mut r, 16 * 1024 * 1024).unwrap().unwrap();
                if f.stream_id == id && matches!(f.kind, FrameKind::ResOk | FrameKind::ResErr) {
                    break f;
                }
            }
        };

        // 精确来自 server.rs 分发分支的所有 exec.*/pty.*/ssh.*/mcp.* 方法
        let blocked = [
            "exec.spawn",
            "exec.kill",
            "exec.list",
            "pty.open",
            "pty.write",
            "pty.resize",
            "pty.kill",
            "ssh.test",
            "ssh.exec",
            "ssh.upload",
            "ssh.download",
            "ssh.disconnect",
            "mcp.list_tools",
            "mcp.call_tool",
            "mcp.disconnect",
        ];
        for method in blocked {
            let res = call(method, serde_json::json!({}), Vec::new());
            assert!(matches!(res.kind, FrameKind::ResErr), "{method} should be ResErr, meta={}", String::from_utf8_lossy(&res.meta));
            let meta: serde_json::Value = serde_json::from_slice(&res.meta).unwrap();
            assert_eq!(meta["error"]["code"], "UNSUPPORTED", "{method} meta: {meta}");
        }

        let file_path = base.join("sub/note.md");
        let wp = file_path.to_string_lossy().to_string();
        let wr = call("fs.write_bytes", serde_json::json!({ "path": wp, "create_dirs": true }), b"native fs body".to_vec());
        assert!(matches!(wr.kind, FrameKind::ResOk), "write: {}", String::from_utf8_lossy(&wr.meta));
        assert_eq!(std::fs::read_to_string(&file_path).unwrap(), "native fs body");

        let rd = call("fs.read_bytes", serde_json::json!({ "path": wp, "length": 4096 }), Vec::new());
        assert!(matches!(rd.kind, FrameKind::ResOk));
        assert_eq!(rd.body, b"native fs body".to_vec());

        let st = call("fs.stat", serde_json::json!({ "path": wp }), Vec::new());
        assert!(matches!(st.kind, FrameKind::ResOk), "stat: {}", String::from_utf8_lossy(&st.meta));

        let readdir = call("fs.readdir", serde_json::json!({ "path": base.join("sub").to_string_lossy() }), Vec::new());
        assert!(matches!(readdir.kind, FrameKind::ResOk), "readdir: {}", String::from_utf8_lossy(&readdir.meta));

        let list = call("fs.list_files", serde_json::json!({ "cwd": base.to_string_lossy(), "globs": ["*.md"] }), Vec::new());
        assert!(matches!(list.kind, FrameKind::ResOk), "list_files: {}", String::from_utf8_lossy(&list.meta));

        let grep = call("fs.grep", serde_json::json!({ "cwd": base.to_string_lossy(), "pattern": "native fs body" }), Vec::new());
        assert!(matches!(grep.kind, FrameKind::ResOk), "grep: {}", String::from_utf8_lossy(&grep.meta));

        let _ = call("sys.shutdown", serde_json::json!({ "kill_children": true }), Vec::new());
        drop(r);
        drop(w);
        server.join().unwrap().unwrap();
        let _ = std::fs::remove_dir_all(&base);
    }
    #[test]
    fn allow_process_true_method_gate_lets_process_prefixes_through() {
        use std::os::unix::net::UnixStream;

        let stamp = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let base = std::env::temp_dir().join(format!("shuvix-execd-gate-true-{}-{stamp}", std::process::id()));
        std::fs::create_dir_all(&base).unwrap();

        let key_hex = "ffeeddccbbaa99887766554433221100ffeeddccbbaa99887766554433221100";
        let key = crypto::parse_psk_hex(key_hex).unwrap();
        let (c0, s0) = UnixStream::pair().unwrap();
        let c_read = c0.try_clone().unwrap();
        let s_read = s0.try_clone().unwrap();
        let server = std::thread::spawn(move || serve_with_psk(s_read, s0, key, true));

        let (mut r, mut w) = crypto::client_handshake(c_read, c0, &key).unwrap();
        let hello = serde_json::json!({ "method": "sys.hello", "params": {
            "protocol_min": PROTOCOL_VERSION,
            "protocol_max": PROTOCOL_VERSION,
            "max_frame_bytes": 16 * 1024 * 1024
        } });
        write_frame(&mut w, &Frame::with_json(FrameKind::Req, 1, &hello, Vec::new())).unwrap();
        w.flush().unwrap();
        let h_res = read_frame(&mut r, 16 * 1024 * 1024).unwrap().unwrap();
        assert!(matches!(h_res.kind, FrameKind::ResOk));

        let mut next_id = 50u32;
        let mut call = |method: &str, params: serde_json::Value| -> Frame {
            next_id += 1;
            let id = next_id;
            let req = serde_json::json!({ "method": method, "params": params });
            write_frame(&mut w, &Frame::with_json(FrameKind::Req, id, &req, Vec::new())).unwrap();
            w.flush().unwrap();
            loop {
                let f = read_frame(&mut r, 16 * 1024 * 1024).unwrap().unwrap();
                if f.stream_id == id && matches!(f.kind, FrameKind::ResOk | FrameKind::ResErr) {
                    break f;
                }
            }
        };

        // 方法门不拦：exec.list 直接成功；参数非法的各前缀方法报业务/参数错（EINVAL 等），绝不是 UNSUPPORTED
        let exec_list = call("exec.list", serde_json::json!({}));
        assert!(matches!(exec_list.kind, FrameKind::ResOk), "exec.list: {}", String::from_utf8_lossy(&exec_list.meta));

        for (method, params) in [
            ("exec.spawn", serde_json::json!({})),
            ("pty.open", serde_json::json!({})),
            ("ssh.exec", serde_json::json!({})),
            ("mcp.list_tools", serde_json::json!({})),
        ] {
            let res = call(method, params);
            let meta: serde_json::Value = serde_json::from_slice(&res.meta).unwrap();
            if matches!(res.kind, FrameKind::ResErr) {
                assert_ne!(meta["error"]["code"], "UNSUPPORTED", "{method} gate should not block: {meta}");
            }
        }

        // 真实 echo 子进程跑通（杀子进程由 shutdown kill_children 与 drop 清理）
        let echo = call("exec.spawn", serde_json::json!({
            "argv": ["/bin/echo", "ok"],
            "cwd": base.to_string_lossy()
        }));
        assert!(!matches!(echo.kind, FrameKind::ResErr) || !String::from_utf8_lossy(&echo.meta).contains("UNSUPPORTED"), "echo gate blocked: {}", String::from_utf8_lossy(&echo.meta));
        let _ = call("sys.shutdown", serde_json::json!({ "kill_children": true }));
        drop(r);
        drop(w);
        server.join().unwrap().unwrap();
        let _ = std::fs::remove_dir_all(&base);
    }
}
