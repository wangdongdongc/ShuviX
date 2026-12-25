import Capacitor
import Darwin
import Foundation

/**
 * Host (non-sandbox) embedded shuvix-execd byte bridge —— 纯字节转发，不含任何业务规则。
 *
 * Rust staticlib 在后台线程跑加密 stdio server（allow_process=false）。这里用两条宿主侧 fd
 * （写 server stdin、读 server stdout）与 JS `ByteDuplex` 对接；不 fork 任何子进程。
 */
@objc(ShuviXHostExecdPlugin)
public class ShuviXHostExecdPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "ShuviXHostExecdPlugin"
    public let jsName = "ShuviXHostExecd"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "start", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "write", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "close", returnType: CAPPluginReturnPromise)
    ]

    private final class Entry {
        let handle: UnsafeMutableRawPointer
        let writeFd: Int32
        let readFd: Int32
        var closed = false
        init(handle: UnsafeMutableRawPointer, writeFd: Int32, readFd: Int32) {
            self.handle = handle
            self.writeFd = writeFd
            self.readFd = readFd
        }
    }

    private let lock = NSLock()
    private var entries: [String: Entry] = [:]

    deinit {
        for id in Array(entries.keys) {
            _ = teardown(id: id)
        }
    }

    @objc func start(_ call: CAPPluginCall) {
        guard let pskHex = call.getString("pskHex"), !pskHex.isEmpty else {
            call.reject("pskHex is required")
            return
        }
        lock.lock()
        lock.unlock()
        var writeFd: Int32 = -1
        var readFd: Int32 = -1
        guard let ptr = shuvix_execd_host_start(pskHex, &writeFd, &readFd) else {
            call.reject("failed to start embedded host shuvix-execd")
            return
        }
        let id = call.getString("handleId") ?? UUID().uuidString
        let entry = Entry(handle: ptr, writeFd: writeFd, readFd: readFd)
        lock.lock()
        entries[id] = entry
        lock.unlock()

        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            guard let self = self else { return }
            var buf = [UInt8](repeating: 0, count: 65536)
            while true {
                let n = buf.withUnsafeMutableBytes { raw -> Int in
                    guard let base = raw.baseAddress else { return 0 }
                    return Darwin.read(readFd, base, raw.count)
                }
                if n > 0 {
                    let b64 = Data(buf[0..<n]).base64EncodedString()
                    DispatchQueue.main.async {
                        self.notifyListeners("hostExecdEvent", data: ["handleId": id, "data": b64])
                    }
                } else if n == 0 || errno != EINTR {
                    break
                }
            }
            DispatchQueue.main.async {
                self.notifyListeners("hostExecdEvent", data: ["handleId": id, "closed": true])
            }
        }

        NSLog("[ShuviXHostExecd] started handleId=\(id) writeFd=\(writeFd) readFd=\(readFd)")
        call.resolve(["handleId": id])
    }

    @objc func write(_ call: CAPPluginCall) {
        guard let id = call.getString("handleId"), let b64 = call.getString("data"),
              let bytes = Data(base64Encoded: b64) else {
            call.reject("handleId and base64 data are required")
            return
        }
        lock.lock()
        let entry = entries[id]
        lock.unlock()
        guard let entry = entry, !entry.closed else {
            call.reject("host execd handle is closed")
            return
        }
        let fd = entry.writeFd
        DispatchQueue.global(qos: .userInitiated).async {
            bytes.withUnsafeBytes { raw in
                guard var ptr = raw.baseAddress else { return }
                var remaining = raw.count
                while remaining > 0 {
                    let n = Darwin.write(fd, ptr, remaining)
                    if n < 0 {
                        if errno == EINTR { continue }
                        break
                    }
                    remaining -= n
                    ptr = ptr.advanced(by: n)
                }
            }
            call.resolve(["ok": true])
        }
    }

    @objc func close(_ call: CAPPluginCall) {
        guard let id = call.getString("handleId") else {
            call.reject("handleId is required")
            return
        }
        DispatchQueue.global(qos: .userInitiated).async {
            _ = self.teardown(id: id)
            call.resolve(["ok": true])
        }
    }

    private func teardown(id: String) -> Bool {
        lock.lock()
        guard let entry = entries.removeValue(forKey: id) else {
            lock.unlock()
            return false
        }
        entry.closed = true
        lock.unlock()
        NSLog("[ShuviXHostExecd] stop handleId=\(id)")
        shuvix_execd_host_stop(entry.handle)
        return true
    }
}
