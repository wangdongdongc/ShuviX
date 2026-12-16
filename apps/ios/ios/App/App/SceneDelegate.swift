import UIKit
import Foundation
import Network
import Capacitor

class SceneDelegate: UIResponder, UIWindowSceneDelegate {
    var window: UIWindow?

    func scene(_ scene: UIScene, willConnectTo session: UISceneSession, options connectionOptions: UIScene.ConnectionOptions) {
        guard let windowScene = scene as? UIWindowScene else { return }

        window = UIWindow(windowScene: windowScene)
        window?.rootViewController = ShuviXViewController()
        window?.makeKeyAndVisible()

        SceneDelegateProxy.shared.scene(scene, willConnectTo: session, options: connectionOptions)
    }

    func scene(_ scene: UIScene, openURLContexts URLContexts: Set<UIOpenURLContext>) {
        SceneDelegateProxy.shared.scene(scene, openURLContexts: URLContexts)
    }

    func scene(_ scene: UIScene, continue userActivity: NSUserActivity) {
        SceneDelegateProxy.shared.scene(scene, continue: userActivity)
    }
}

class ShuviXViewController: CAPBridgeViewController, UIGestureRecognizerDelegate {
    private var edgeBackGesture: UIScreenEdgePanGestureRecognizer?

    override open func capacitorDidLoad() {
        bridge?.registerPluginInstance(ShuviXStreamHttpPlugin())
        bridge?.registerPluginInstance(ShuviXNetPlugin())
        bridge?.registerPluginInstance(ShuviXLoopbackPlugin())
    }

    override open func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .systemBackground
        webView?.isOpaque = false
        webView?.backgroundColor = .systemBackground
        webView?.scrollView.backgroundColor = .systemBackground
        webView?.scrollView.contentInsetAdjustmentBehavior = .never
        webView?.scrollView.bounces = false

        let pan = UIScreenEdgePanGestureRecognizer(target: self, action: #selector(handleEdgeBack(_:)))
        pan.edges = .left
        pan.delegate = self
        webView?.addGestureRecognizer(pan)
        edgeBackGesture = pan
    }

    @objc private func handleEdgeBack(_ gesture: UIScreenEdgePanGestureRecognizer) {
        guard gesture.state == .ended else { return }
        let translation = gesture.translation(in: view)
        let velocity = gesture.velocity(in: view)
        if translation.x > 55 || velocity.x > 320 {
            let impact = UIImpactFeedbackGenerator(style: .light)
            impact.impactOccurred()
            bridge?.triggerWindowJSEvent(eventName: "shuvixEdgeBack")
        }
    }

    public func gestureRecognizer(
        _ gestureRecognizer: UIGestureRecognizer,
        shouldRecognizeSimultaneouslyWith otherGestureRecognizer: UIGestureRecognizer
    ) -> Bool {
        return true
    }
}

/// Native URLSession streaming HTTP bridge that bypasses WKWebView CORS restrictions
/// while preserving real-time SSE chunk delivery for LLM APIs and HTTP MCP servers.
@objc(ShuviXStreamHttpPlugin)
public class ShuviXStreamHttpPlugin: CAPPlugin, CAPBridgedPlugin, URLSessionDataDelegate {
    public let identifier = "ShuviXStreamHttpPlugin"
    public let jsName = "ShuviXStreamHttp"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "start", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "abort", returnType: CAPPluginReturnPromise)
    ]

    private let lock = NSLock()
    private var tasks: [String: URLSessionDataTask] = [:]
    private var taskIds: [Int: String] = [:]
    private lazy var session: URLSession = {
        let config = URLSessionConfiguration.default
        config.timeoutIntervalForRequest = 120
        config.timeoutIntervalForResource = 600
        return URLSession(configuration: config, delegate: self, delegateQueue: nil)
    }()

    @objc func start(_ call: CAPPluginCall) {
        guard
            let requestId = call.getString("requestId"),
            let urlString = call.getString("url"),
            let url = URL(string: urlString)
        else {
            call.reject("Missing requestId or valid url")
            return
        }

        var request = URLRequest(url: url)
        request.httpMethod = call.getString("method") ?? "GET"

        if let headers = call.getObject("headers") {
            for (key, value) in headers {
                if let str = value as? String {
                    request.setValue(str, forHTTPHeaderField: key)
                }
            }
        }

        if let bodyBase64 = call.getString("bodyBase64"),
           let bodyData = Data(base64Encoded: bodyBase64) {
            request.httpBody = bodyData
        }

        let task = session.dataTask(with: request)
        lock.lock()
        tasks[requestId] = task
        taskIds[task.taskIdentifier] = requestId
        lock.unlock()

        task.resume()
        call.resolve(["started": true])
    }

    @objc func abort(_ call: CAPPluginCall) {
        guard let requestId = call.getString("requestId") else {
            call.resolve()
            return
        }
        lock.lock()
        let task = tasks.removeValue(forKey: requestId)
        if let t = task {
            taskIds.removeValue(forKey: t.taskIdentifier)
        }
        lock.unlock()
        task?.cancel()
        call.resolve()
    }

    private func requestIdFor(_ task: URLSessionTask) -> String? {
        lock.lock()
        defer { lock.unlock() }
        return taskIds[task.taskIdentifier]
    }

    private func cleanup(_ task: URLSessionTask) -> String? {
        lock.lock()
        defer { lock.unlock() }
        guard let id = taskIds.removeValue(forKey: task.taskIdentifier) else { return nil }
        tasks.removeValue(forKey: id)
        return id
    }

    public func urlSession(
        _ session: URLSession,
        dataTask: URLSessionDataTask,
        didReceive response: URLResponse,
        completionHandler: @escaping (URLSession.ResponseDisposition) -> Void
    ) {
        if let requestId = requestIdFor(dataTask),
           let http = response as? HTTPURLResponse {
            var headerMap: [String: String] = [:]
            for (k, v) in http.allHeaderFields {
                headerMap[String(describing: k)] = String(describing: v)
            }
            notifyListeners("streamEvent", data: [
                "requestId": requestId,
                "type": "headers",
                "status": http.statusCode,
                "headers": headerMap
            ])
        }
        completionHandler(.allow)
    }

    public func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
        guard let requestId = requestIdFor(dataTask), !data.isEmpty else { return }
        notifyListeners("streamEvent", data: [
            "requestId": requestId,
            "type": "chunk",
            "base64": data.base64EncodedString()
        ])
    }

    public func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        guard let requestId = cleanup(task) else { return }
        if let error = error {
            notifyListeners("streamEvent", data: [
                "requestId": requestId,
                "type": "error",
                "message": error.localizedDescription
            ])
        } else {
            notifyListeners("streamEvent", data: [
                "requestId": requestId,
                "type": "end"
            ])
        }
    }
}

/// Native TCP + DNS bridge for unkernel's NetBackend so the guest Linux sandbox
/// can access the internet directly through the iPhone's network stack without an external Wisp proxy.
@objc(ShuviXNetPlugin)
public class ShuviXNetPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "ShuviXNetPlugin"
    public let jsName = "ShuviXNet"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "connect", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "write", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "end", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "destroy", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "lookup", returnType: CAPPluginReturnPromise)
    ]

    private let queue = DispatchQueue(label: "dev.shuvix.ios.net", qos: .userInitiated)
    private let lock = NSLock()
    private var connections: [String: NWConnection] = [:]
    private var closedIds: Set<String> = []

    @objc func connect(_ call: CAPPluginCall) {
        guard
            let connId = call.getString("connId"),
            let host = call.getString("host"),
            let portNum = call.getInt("port"),
            portNum > 0, portNum <= 65535,
            let port = NWEndpoint.Port(rawValue: UInt16(portNum))
        else {
            call.reject("Invalid connect arguments")
            return
        }

        let conn = NWConnection(host: NWEndpoint.Host(host), port: port, using: .tcp)
        lock.lock()
        connections[connId] = conn
        closedIds.remove(connId)
        lock.unlock()

        conn.stateUpdateHandler = { [weak self] state in
            guard let self = self else { return }
            switch state {
            case .ready:
                self.notifyListeners("netEvent", data: [
                    "connId": connId,
                    "type": "connect"
                ])
                self.startReceive(connId: connId, conn: conn)
            case .failed(let error):
                self.emitClose(connId: connId, error: error.localizedDescription)
            case .cancelled:
                self.emitClose(connId: connId, error: nil)
            default:
                break
            }
        }

        conn.start(queue: queue)
        call.resolve(["ok": true])
    }

    private func startReceive(connId: String, conn: NWConnection) {
        conn.receive(minimumIncompleteLength: 1, maximumLength: 65536) { [weak self] data, _, isComplete, error in
            guard let self = self else { return }
            if let data = data, !data.isEmpty {
                self.notifyListeners("netEvent", data: [
                    "connId": connId,
                    "type": "data",
                    "base64": data.base64EncodedString()
                ])
            }
            if isComplete {
                self.notifyListeners("netEvent", data: [
                    "connId": connId,
                    "type": "end"
                ])
                self.emitClose(connId: connId, error: nil)
                return
            }
            if let error = error {
                self.emitClose(connId: connId, error: error.localizedDescription)
                return
            }
            if self.hasConnection(connId) {
                self.startReceive(connId: connId, conn: conn)
            }
        }
    }

    @objc func write(_ call: CAPPluginCall) {
        guard
            let connId = call.getString("connId"),
            let base64 = call.getString("base64"),
            let data = Data(base64Encoded: base64)
        else {
            call.reject("Invalid write arguments")
            return
        }
        guard let conn = getConnection(connId) else {
            call.resolve(["ok": false])
            return
        }
        let byteCount = data.count
        conn.send(content: data, completion: .contentProcessed { [weak self] error in
            guard let self = self else { return }
            if let error = error {
                self.emitClose(connId: connId, error: error.localizedDescription)
            } else {
                self.notifyListeners("netEvent", data: [
                    "connId": connId,
                    "type": "drain",
                    "bytes": byteCount
                ])
            }
        })
        call.resolve(["ok": true])
    }

    @objc func end(_ call: CAPPluginCall) {
        guard let connId = call.getString("connId"), let conn = getConnection(connId) else {
            call.resolve()
            return
        }
        conn.send(content: nil, contentContext: .finalMessage, isComplete: true, completion: .contentProcessed { _ in })
        call.resolve()
    }

    @objc func destroy(_ call: CAPPluginCall) {
        guard let connId = call.getString("connId") else {
            call.resolve()
            return
        }
        lock.lock()
        let conn = connections.removeValue(forKey: connId)
        closedIds.insert(connId)
        lock.unlock()
        conn?.cancel()
        call.resolve()
    }

    @objc func lookup(_ call: CAPPluginCall) {
        guard let name = call.getString("name"), !name.isEmpty else {
            call.resolve(["addresses": []])
            return
        }
        DispatchQueue.global(qos: .userInitiated).async {
            var hints = addrinfo(
                ai_flags: 0,
                ai_family: AF_INET,
                ai_socktype: SOCK_STREAM,
                ai_protocol: IPPROTO_TCP,
                ai_addrlen: 0,
                ai_canonname: nil,
                ai_addr: nil,
                ai_next: nil
            )
            var res: UnsafeMutablePointer<addrinfo>?
            let status = getaddrinfo(name, nil, &hints, &res)
            var ips: [String] = []
            if status == 0, let first = res {
                defer { freeaddrinfo(first) }
                var ptr: UnsafeMutablePointer<addrinfo>? = first
                while let cur = ptr {
                    if cur.pointee.ai_family == AF_INET, let sa = cur.pointee.ai_addr {
                        var addr = sa.withMemoryRebound(to: sockaddr_in.self, capacity: 1) { $0.pointee.sin_addr }
                        var buf = [CChar](repeating: 0, count: Int(INET_ADDRSTRLEN))
                        if inet_ntop(AF_INET, &addr, &buf, socklen_t(INET_ADDRSTRLEN)) != nil {
                            let ip = String(cString: buf)
                            if !ips.contains(ip) {
                                ips.append(ip)
                            }
                        }
                    }
                    ptr = cur.pointee.ai_next
                }
            }
            call.resolve(["addresses": ips])
        }
    }

    private func getConnection(_ connId: String) -> NWConnection? {
        lock.lock()
        defer { lock.unlock() }
        return connections[connId]
    }

    private func hasConnection(_ connId: String) -> Bool {
        lock.lock()
        defer { lock.unlock() }
        return connections[connId] != nil
    }

    private func emitClose(connId: String, error: String?) {
        lock.lock()
        let alreadyClosed = closedIds.contains(connId)
        closedIds.insert(connId)
        let conn = connections.removeValue(forKey: connId)
        lock.unlock()
        if alreadyClosed { return }
        conn?.cancel()
        var payload: [String: Any] = [
            "connId": connId,
            "type": "close"
        ]
        if let error = error {
            payload["error"] = error
        }
        notifyListeners("netEvent", data: payload)
    }
}

/// Local 127.0.0.1 TCP listener that forwards WKWebView HTTP/WebSocket traffic
/// into unkernel's AF_VSOCK GuestSocket (127.0.0.1:7766 inside Alpine Linux).
@objc(ShuviXLoopbackPlugin)
public class ShuviXLoopbackPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "ShuviXLoopbackPlugin"
    public let jsName = "ShuviXLoopback"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "start", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "ensureListening", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "stop", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "write", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "close", returnType: CAPPluginReturnPromise)
    ]

    private let queue = DispatchQueue(label: "dev.shuvix.ios.loopback", qos: .userInitiated)
    private let lock = NSLock()
    private var listener: NWListener?
    private var listenerReady = false
    private var targetPort: Int = 7766
    private var activeDesired = false
    private var connections: [String: NWConnection] = [:]
    private var connSeq: Int = 0
    private var fgObserver: NSObjectProtocol?

    public override func load() {
        super.load()
        fgObserver = NotificationCenter.default.addObserver(
            forName: UIApplication.willEnterForegroundNotification,
            object: nil,
            queue: nil
        ) { [weak self] _ in
            self?.handleForegroundResume()
        }
    }

    deinit {
        if let obs = fgObserver {
            NotificationCenter.default.removeObserver(obs)
        }
    }

    private func handleForegroundResume() {
        lock.lock()
        let shouldRun = activeDesired
        let port = targetPort
        lock.unlock()
        guard shouldRun else { return }
        // iOS may silently invalidate listening sockets while suspended even if NWListener still reports .ready;
        // unconditionally rebinding with allowLocalEndpointReuse guarantees a live socket on resume.
        restartListener(port: port, completion: nil)
    }

    @objc func start(_ call: CAPPluginCall) {
        let requestedPort = call.getInt("port") ?? 7766
        lock.lock()
        targetPort = requestedPort
        activeDesired = true
        lock.unlock()
        restartListener(port: requestedPort) { result in
            switch result {
            case .success(let actualPort):
                call.resolve(["port": actualPort])
            case .failure(let error):
                call.reject(error.localizedDescription)
            }
        }
    }

    @objc func ensureListening(_ call: CAPPluginCall) {
        lock.lock()
        let shouldRun = activeDesired
        let isReady = listenerReady && listener != nil
        let port = targetPort
        let currentPort = listener?.port?.rawValue
        lock.unlock()

        if !shouldRun {
            call.resolve(["port": 0, "restarted": false])
            return
        }
        if isReady, let actual = currentPort {
            call.resolve(["port": Int(actual), "restarted": false])
            return
        }
        restartListener(port: port) { result in
            switch result {
            case .success(let actualPort):
                call.resolve(["port": actualPort, "restarted": true])
            case .failure(let error):
                call.reject(error.localizedDescription)
            }
        }
    }

    private func restartListener(port requestedPort: Int, completion: ((Result<Int, Error>) -> Void)?) {
        stopInternal(keepDesired: true)
        do {
            let params = NWParameters.tcp
            params.requiredInterfaceType = .loopback
            params.allowLocalEndpointReuse = true
            let nwPort: NWEndpoint.Port = (requestedPort > 0 && requestedPort <= 65535)
                ? (NWEndpoint.Port(rawValue: UInt16(requestedPort)) ?? .any)
                : .any
            let l = try NWListener(using: params, on: nwPort)
            var resolved = false
            l.stateUpdateHandler = { [weak self] state in
                guard let self = self else { return }
                switch state {
                case .ready:
                    self.lock.lock()
                    self.listenerReady = true
                    self.lock.unlock()
                    if !resolved, let port = l.port?.rawValue {
                        resolved = true
                        completion?(.success(Int(port)))
                    }
                case .failed(let error):
                    self.lock.lock()
                    self.listenerReady = false
                    self.lock.unlock()
                    if !resolved {
                        resolved = true
                        completion?(.failure(error))
                    }
                    self.stopInternal(keepDesired: true)
                case .cancelled:
                    self.lock.lock()
                    self.listenerReady = false
                    self.lock.unlock()
                default:
                    break
                }
            }
            l.newConnectionHandler = { [weak self] conn in
                self?.acceptConnection(conn)
            }
            lock.lock()
            listener = l
            listenerReady = false
            lock.unlock()
            l.start(queue: queue)
        } catch {
            completion?(.failure(error))
        }
    }

    @objc func stop(_ call: CAPPluginCall) {
        stopInternal(keepDesired: false)
        call.resolve()
    }

    private func stopInternal(keepDesired: Bool) {
        lock.lock()
        if !keepDesired {
            activeDesired = false
        }
        let l = listener
        listener = nil
        listenerReady = false
        let conns = connections
        connections.removeAll()
        lock.unlock()
        l?.cancel()
        for (connId, c) in conns {
            c.cancel()
            notifyListeners("loopbackEvent", data: [
                "connId": connId,
                "type": "close"
            ])
        }
    }

    private func acceptConnection(_ conn: NWConnection) {
        lock.lock()
        connSeq += 1
        let connId = "lb-\(connSeq)"
        connections[connId] = conn
        lock.unlock()

        conn.stateUpdateHandler = { [weak self] state in
            guard let self = self else { return }
            switch state {
            case .ready:
                self.notifyListeners("loopbackEvent", data: [
                    "connId": connId,
                    "type": "open"
                ])
                self.receiveLoop(connId: connId, conn: conn)
            case .failed, .cancelled:
                self.removeAndNotifyClose(connId: connId)
            default:
                break
            }
        }
        conn.start(queue: queue)
    }

    private func receiveLoop(connId: String, conn: NWConnection) {
        conn.receive(minimumIncompleteLength: 1, maximumLength: 65536) { [weak self] data, _, isComplete, error in
            guard let self = self else { return }
            if let data = data, !data.isEmpty {
                self.notifyListeners("loopbackEvent", data: [
                    "connId": connId,
                    "type": "data",
                    "base64": data.base64EncodedString()
                ])
            }
            if isComplete || error != nil {
                self.removeAndNotifyClose(connId: connId)
                return
            }
            if self.getConnection(connId) != nil {
                self.receiveLoop(connId: connId, conn: conn)
            }
        }
    }

    @objc func write(_ call: CAPPluginCall) {
        guard
            let connId = call.getString("connId"),
            let base64 = call.getString("base64"),
            let data = Data(base64Encoded: base64),
            let conn = getConnection(connId)
        else {
            call.resolve()
            return
        }
        conn.send(content: data, completion: .contentProcessed { _ in })
        call.resolve()
    }

    @objc func close(_ call: CAPPluginCall) {
        guard let connId = call.getString("connId") else {
            call.resolve()
            return
        }
        lock.lock()
        let conn = connections.removeValue(forKey: connId)
        lock.unlock()
        conn?.cancel()
        call.resolve()
    }

    private func getConnection(_ connId: String) -> NWConnection? {
        lock.lock()
        defer { lock.unlock() }
        return connections[connId]
    }

    private func removeAndNotifyClose(connId: String) {
        lock.lock()
        let existed = connections.removeValue(forKey: connId)
        lock.unlock()
        guard let conn = existed else { return }
        conn.cancel()
        notifyListeners("loopbackEvent", data: [
            "connId": connId,
            "type": "close"
        ])
    }
}
