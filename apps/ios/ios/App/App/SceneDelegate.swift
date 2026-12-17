import UIKit
import Foundation
import Network
import Capacitor

class SceneDelegate: UIResponder, UIWindowSceneDelegate {
    var window: UIWindow?
    private var bgTaskId: UIBackgroundTaskIdentifier = .invalid

    func scene(_ scene: UIScene, willConnectTo session: UISceneSession, options connectionOptions: UIScene.ConnectionOptions) {
        guard let windowScene = scene as? UIWindowScene else { return }

        window = UIWindow(windowScene: windowScene)
        window?.rootViewController = ShuviXViewController()
        window?.makeKeyAndVisible()

        SceneDelegateProxy.shared.scene(scene, willConnectTo: session, options: connectionOptions)
    }

    func sceneDidEnterBackground(_ scene: UIScene) {
        guard let vc = window?.rootViewController as? ShuviXViewController else { return }
        if bgTaskId != .invalid {
            UIApplication.shared.endBackgroundTask(bgTaskId)
            bgTaskId = .invalid
        }
        bgTaskId = UIApplication.shared.beginBackgroundTask(withName: "ShuviXBackgroundFlush") { [weak self] in
            if let id = self?.bgTaskId, id != .invalid {
                UIApplication.shared.endBackgroundTask(id)
                self?.bgTaskId = .invalid
            }
        }
        vc.bridge?.triggerWindowJSEvent(eventName: "shuvixBackground")
        DispatchQueue.main.asyncAfter(deadline: .now() + 2.5) { [weak self] in
            if let id = self?.bgTaskId, id != .invalid {
                UIApplication.shared.endBackgroundTask(id)
                self?.bgTaskId = .invalid
            }
        }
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
    private var lastLayoutMetricsJson: String?

    override open func capacitorDidLoad() {
        bridge?.registerPluginInstance(ShuviXStreamHttpPlugin())
        bridge?.registerPluginInstance(ShuviXNetPlugin())
        bridge?.registerPluginInstance(ShuviXFsPlugin())
        bridge?.registerPluginInstance(ShuviXSystemPlugin())
    }

    override open func viewDidLoad() {
        super.viewDidLoad()
        NotificationCenter.default.addObserver(
            self,
            selector: #selector(handleMemoryWarning),
            name: UIApplication.didReceiveMemoryWarningNotification,
            object: nil
        )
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

        if #available(iOS 27.1, *) {
            registerForTraitChanges(UITraitCollection.systemTraitsAffectingVerticalBarEdge) { (self: ShuviXViewController, _) in
                self.pushLayoutMetricsToWeb()
            }
        }
        if #available(iOS 17.0, *) {
            registerForTraitChanges([UITraitHorizontalSizeClass.self, UITraitVerticalSizeClass.self]) { (self: ShuviXViewController, _) in
                self.pushLayoutMetricsToWeb()
            }
        }
    }

    override open func viewSafeAreaInsetsDidChange() {
        super.viewSafeAreaInsetsDidChange()
        pushLayoutMetricsToWeb()
    }

    override open func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        pushLayoutMetricsToWeb()
    }

    func currentLayoutMetrics() -> [String: Any] {
        let insets = view.safeAreaInsets
        let bounds = view.bounds
        let safeTop = max(0, ceil(insets.top))
        let safeRight = max(0, ceil(insets.right))
        let safeBottom = max(0, ceil(insets.bottom))
        let safeLeft = max(0, ceil(insets.left))

        var verticalBarEdge = "none"
        if #available(iOS 27.1, *) {
            switch traitCollection.verticalBarEdge {
            case .leading:
                verticalBarEdge = "leading"
            case .trailing:
                verticalBarEdge = "trailing"
            case .unspecified:
                verticalBarEdge = "none"
            @unknown default:
                verticalBarEdge = "none"
            }
        }

        let horizontalSizeClass = traitCollection.horizontalSizeClass == .regular ? "regular" : "compact"

        var occlusionRects: [CGRect] = []
        if #available(iOS 27.1, *) {
            for region in view.reservedRegions(kind: .occlusion) where region.isActive {
                occlusionRects.append(region.frame)
            }
        }
        var candidateRects = occlusionRects
        if let sb = view.window?.windowScene?.statusBarManager,
           !sb.isStatusBarHidden,
           !sb.statusBarFrame.isEmpty {
            let converted = view.convert(sb.statusBarFrame, from: nil)
            candidateRects.append(converted)
        }

        var topTrailingWidth: CGFloat = 0
        var topTrailingCornerWidth: CGFloat = 0
        var topTrailingHeight: CGFloat = 0
        var topLeadingWidth: CGFloat = 0
        var topLeadingHeight: CGFloat = 0

        if bounds.width > 0 {
            let topBandLimit = max(safeTop + 180, bounds.height * 0.4)
            for rect in candidateRects {
                guard !rect.isEmpty, rect.width < bounds.width * 0.65, rect.minY < topBandLimit else {
                    continue
                }
                // 仅当遮挡区在纵向上真正侵入 safeTop 下方的顶栏区域（44pt 高）时，才需要给顶栏加水平避让；
                // 若 safeTop 已经把顶栏整体推到状态栏下方（如展开态内屏），按钮直接贴右边缘对齐即可。
                let overlapsHeaderBand = rect.maxY > safeTop + 8 && rect.minY < safeTop + 48
                if rect.maxX >= bounds.width - 24 {
                    if overlapsHeaderBand {
                        topTrailingWidth = max(topTrailingWidth, bounds.width - rect.minX)
                    }
                    topTrailingCornerWidth = max(topTrailingCornerWidth, bounds.width - rect.minX)
                    topTrailingHeight = max(topTrailingHeight, rect.maxY)
                } else if rect.minX <= 24 {
                    if overlapsHeaderBand {
                        topLeadingWidth = max(topLeadingWidth, rect.maxX)
                    }
                    topLeadingHeight = max(topLeadingHeight, rect.maxY)
                }
            }
        }

        // iOS 27.1+ 可直接用 `reservedRegions(kind: .occlusion)` 判断左上角是否真有系统遮挡：
        // iPhone Duo 展开态下，legacy `statusBarFrame` 仍报全宽，但实际视觉遮挡仅在右上角，
        // 左侧抽屉（左上角）没有任何遮挡，只需极小的圆角留白（12pt）即可。
        let topLeftOccluded: Bool
        if !occlusionRects.isEmpty && bounds.width > 0 {
            let topBandLimit = max(safeTop + 60, 100)
            topLeftOccluded = occlusionRects.contains { rect in
                !rect.isEmpty && rect.minY < topBandLimit && rect.minX < bounds.width * 0.5
            }
        } else {
            // 非 iOS 27.1 或无 occlusion 信息：按常规全宽顶栏保守处理，或 Regular 宽度下无左侧遮挡时收缩
            topLeftOccluded = !(horizontalSizeClass == "regular" && safeTop > 44)
        }
        let leadingSafeTop: CGFloat = topLeftOccluded ? safeTop : min(safeTop, 12)
        let topTrailingOnlyStatusBar = !topLeftOccluded && verticalBarEdge == "none" && safeTop > 44
        let topTrailingStatusWidth: CGFloat = topTrailingOnlyStatusBar
            ? max(ceil(topTrailingCornerWidth) + 12, 136)
            : 0
        let topTrailingStatusHeight: CGFloat = topTrailingOnlyStatusBar
            ? max(ceil(topTrailingHeight) + 6, safeTop)
            : 0

        let topTrailingInset = topTrailingWidth > 0 ? max(0, ceil(topTrailingWidth - safeRight)) : 0
        let topLeadingInset = topLeadingWidth > 0 ? max(0, ceil(topLeadingWidth - safeLeft)) : 0
        let verticalBarTopOffset: CGFloat
        if verticalBarEdge == "trailing" {
            let measured = topTrailingHeight > 0 ? max(0, ceil(topTrailingHeight - safeTop) + 16) : 0
            verticalBarTopOffset = max(measured, 172)
        } else if verticalBarEdge == "leading" {
            let measured = topLeadingHeight > 0 ? max(0, ceil(topLeadingHeight - safeTop) + 16) : 0
            verticalBarTopOffset = max(measured, 172)
        } else {
            verticalBarTopOffset = 0
        }

        return [
            "safeTop": Int(safeTop),
            "leadingSafeTop": Int(leadingSafeTop),
            "safeRight": Int(safeRight),
            "safeBottom": Int(safeBottom),
            "safeLeft": Int(safeLeft),
            "verticalBarEdge": verticalBarEdge,
            "horizontalSizeClass": horizontalSizeClass,
            "topTrailingInset": Int(topTrailingInset),
            "topLeadingInset": Int(topLeadingInset),
            "verticalBarTopOffset": Int(verticalBarTopOffset),
            "topTrailingOnlyStatusBar": topTrailingOnlyStatusBar,
            "topTrailingStatusWidth": Int(topTrailingStatusWidth),
            "topTrailingStatusHeight": Int(topTrailingStatusHeight)
        ]
    }

    func pushLayoutMetricsToWeb() {
        let metrics = currentLayoutMetrics()
        guard let data = try? JSONSerialization.data(withJSONObject: metrics, options: [.sortedKeys]),
              let json = String(data: data, encoding: .utf8),
              json != lastLayoutMetricsJson else {
            return
        }
        lastLayoutMetricsJson = json
        bridge?.triggerWindowJSEvent(eventName: "shuvixLayoutMetrics", data: json)
    }

    @objc private func handleMemoryWarning() {
        bridge?.triggerWindowJSEvent(eventName: "shuvixMemoryWarning")
    }

    deinit {
        NotificationCenter.default.removeObserver(self)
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
        config.waitsForConnectivity = true
        return URLSession(configuration: config, delegate: self, delegateQueue: nil)
    }()

    deinit {
        session.invalidateAndCancel()
    }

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
        if let requestId = requestIdFor(dataTask) {
            if let http = response as? HTTPURLResponse {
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
            } else {
                _ = cleanup(dataTask)
                notifyListeners("streamEvent", data: [
                    "requestId": requestId,
                    "type": "error",
                    "message": "Non-HTTP response received"
                ])
                completionHandler(.cancel)
                return
            }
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
        let conn = connections.removeValue(forKey: connId)
        lock.unlock()
        guard let conn = conn else { return }
        conn.cancel()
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

/// Native iOS system helpers (e.g. reliable external URL opening via UIApplication.shared.open).
@objc(ShuviXSystemPlugin)
public class ShuviXSystemPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "ShuviXSystemPlugin"
    public let jsName = "ShuviXSystem"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "openExternal", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "getLayoutMetrics", returnType: CAPPluginReturnPromise)
    ]

    @objc func openExternal(_ call: CAPPluginCall) {
        guard let urlStr = call.getString("url"), let url = URL(string: urlStr) else {
            call.resolve(["success": false])
            return
        }
        DispatchQueue.main.async {
            UIApplication.shared.open(url, options: [:]) { ok in
                call.resolve(["success": ok])
            }
        }
    }

    @objc func getLayoutMetrics(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            let metrics = (self.bridge?.viewController as? ShuviXViewController)?.currentLayoutMetrics() ?? [:]
            call.resolve(metrics)
        }
    }
}

/// Native App-Sandbox file storage under Documents/shuvix/ for iOS orchestrator state
/// (agents, settings, skills, knowledge, exports) — completely outside Unkernel.
@objc(ShuviXFsPlugin)
public class ShuviXFsPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "ShuviXFsPlugin"
    public let jsName = "ShuviXFs"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "readText", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "writeText", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "listDir", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "remove", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "stat", returnType: CAPPluginReturnPromise)
    ]

    private let queue = DispatchQueue(label: "dev.shuvix.ios.fs", qos: .userInitiated)

    private func baseDir() throws -> URL {
        let docs = try FileManager.default.url(
            for: .documentDirectory,
            in: .userDomainMask,
            appropriateFor: nil,
            create: true
        )
        let root = docs.appendingPathComponent("shuvix", isDirectory: true)
        if !FileManager.default.fileExists(atPath: root.path) {
            try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        }
        return root.standardizedFileURL
    }

    private func resolveSafe(_ relPath: String) throws -> URL {
        let root = try baseDir()
        let cleaned = relPath.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        let target = cleaned.isEmpty ? root : root.appendingPathComponent(cleaned).standardizedFileURL
        guard target.path == root.path || target.path.hasPrefix(root.path + "/") else {
            throw NSError(domain: "ShuviXFs", code: 1, userInfo: [NSLocalizedDescriptionKey: "Path escapes shuvix root"])
        }
        return target
    }

    @objc func readText(_ call: CAPPluginCall) {
        guard let rel = call.getString("path") else {
            call.reject("Missing path")
            return
        }
        queue.async {
            do {
                let url = try self.resolveSafe(rel)
                if !FileManager.default.fileExists(atPath: url.path) {
                    call.resolve(["exists": false])
                    return
                }
                let text = try String(contentsOf: url, encoding: .utf8)
                call.resolve(["exists": true, "text": text])
            } catch {
                call.reject(error.localizedDescription)
            }
        }
    }

    @objc func writeText(_ call: CAPPluginCall) {
        guard let rel = call.getString("path"), let text = call.getString("text") else {
            call.reject("Missing path or text")
            return
        }
        queue.async {
            do {
                let url = try self.resolveSafe(rel)
                let parent = url.deletingLastPathComponent()
                try FileManager.default.createDirectory(at: parent, withIntermediateDirectories: true)
                try text.write(to: url, atomically: true, encoding: .utf8)
                call.resolve(["ok": true])
            } catch {
                call.reject(error.localizedDescription)
            }
        }
    }

    @objc func listDir(_ call: CAPPluginCall) {
        let rel = call.getString("path") ?? ""
        queue.async {
            do {
                let url = try self.resolveSafe(rel)
                if !FileManager.default.fileExists(atPath: url.path) {
                    call.resolve(["entries": []])
                    return
                }
                let items = try FileManager.default.contentsOfDirectory(
                    at: url,
                    includingPropertiesForKeys: [.isDirectoryKey],
                    options: []
                )
                let entries: [[String: Any]] = items.map { item in
                    let isDir = (try? item.resourceValues(forKeys: [.isDirectoryKey]).isDirectory) ?? false
                    return ["name": item.lastPathComponent, "isDirectory": isDir]
                }
                call.resolve(["entries": entries])
            } catch {
                call.reject(error.localizedDescription)
            }
        }
    }

    @objc func remove(_ call: CAPPluginCall) {
        guard let rel = call.getString("path") else {
            call.reject("Missing path")
            return
        }
        queue.async {
            do {
                let url = try self.resolveSafe(rel)
                if FileManager.default.fileExists(atPath: url.path) {
                    try FileManager.default.removeItem(at: url)
                }
                call.resolve(["ok": true])
            } catch {
                call.reject(error.localizedDescription)
            }
        }
    }

    @objc func stat(_ call: CAPPluginCall) {
        guard let rel = call.getString("path") else {
            call.reject("Missing path")
            return
        }
        queue.async {
            do {
                let url = try self.resolveSafe(rel)
                var isDir: ObjCBool = false
                let exists = FileManager.default.fileExists(atPath: url.path, isDirectory: &isDir)
                if !exists {
                    call.resolve(["exists": false])
                    return
                }
                let attrs = try FileManager.default.attributesOfItem(atPath: url.path)
                let size = (attrs[.size] as? NSNumber)?.int64Value ?? 0
                let mtime = ((attrs[.modificationDate] as? Date)?.timeIntervalSince1970 ?? 0) * 1000
                call.resolve([
                    "exists": true,
                    "isDirectory": isDir.boolValue,
                    "size": size,
                    "mtimeMs": mtime
                ])
            } catch {
                call.reject(error.localizedDescription)
            }
        }
    }
}
