import UIKit
import SwiftUI
import Foundation
import Network
import Security
import Capacitor

class SceneDelegate: UIResponder, UIWindowSceneDelegate {
    var window: UIWindow?
    private var bgTaskId: UIBackgroundTaskIdentifier = .invalid

    func scene(_ scene: UIScene, willConnectTo session: UISceneSession, options connectionOptions: UIScene.ConnectionOptions) {
        guard let windowScene = scene as? UIWindowScene else { return }

        let systemStyle = windowScene.traitCollection.userInterfaceStyle
        window = UIWindow(windowScene: windowScene)
        window?.overrideUserInterfaceStyle = ShuviXViewController.storedUserInterfaceStyle()
        window?.backgroundColor = ShuviXViewController.storedBackgroundColor()
        let vc = ShuviXViewController()
        vc.initialSystemUserInterfaceStyle = systemStyle
        window?.rootViewController = vc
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
    private static let appearanceModeKey = "shuvix.appearance.mode"
    private static let appearanceBgKey = "shuvix.appearance.bg"

    var initialSystemUserInterfaceStyle: UIUserInterfaceStyle = .unspecified

    private var edgeBackGesture: UIScreenEdgePanGestureRecognizer?
    private var lastLayoutMetricsJson: String?
    private var nativeRailView: NativeVerticalRailView?
    private var launchOverlayView: UIView?
    private var launchOverlayFallbackWorkItem: DispatchWorkItem?

    static func storedUserInterfaceStyle() -> UIUserInterfaceStyle {
        switch UserDefaults.standard.string(forKey: appearanceModeKey) {
        case "light":
            return .light
        case "dark":
            return .dark
        default:
            return .unspecified
        }
    }

    static func parseCssColor(_ raw: String?) -> UIColor? {
        guard let trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty else {
            return nil
        }
        if trimmed.hasPrefix("#") {
            let hex = String(trimmed.dropFirst())
            guard hex.count == 6, let val = UInt32(hex, radix: 16) else { return nil }
            let r = CGFloat((val >> 16) & 0xFF) / 255.0
            let g = CGFloat((val >> 8) & 0xFF) / 255.0
            let b = CGFloat(val & 0xFF) / 255.0
            return UIColor(red: r, green: g, blue: b, alpha: 1.0)
        }
        if trimmed.hasPrefix("rgb(") || trimmed.hasPrefix("rgba("),
           let open = trimmed.firstIndex(of: "("),
           let close = trimmed.lastIndex(of: ")"),
           open < close {
            let body = trimmed[trimmed.index(after: open)..<close]
            let parts = body.split(separator: ",").map { $0.trimmingCharacters(in: .whitespaces) }
            guard parts.count >= 3,
                  let r = Double(parts[0]),
                  let g = Double(parts[1]),
                  let b = Double(parts[2]) else {
                return nil
            }
            let a = parts.count >= 4 ? (Double(parts[3]) ?? 1.0) : 1.0
            if a <= 0.01 { return nil }
            return UIColor(
                red: CGFloat(max(0, min(255, r))) / 255.0,
                green: CGFloat(max(0, min(255, g))) / 255.0,
                blue: CGFloat(max(0, min(255, b))) / 255.0,
                alpha: CGFloat(max(0, min(1, a)))
            )
        }
        return nil
    }

    static func storedBackgroundColor() -> UIColor {
        if storedUserInterfaceStyle() != .unspecified,
           let saved = parseCssColor(UserDefaults.standard.string(forKey: appearanceBgKey)) {
            return saved
        }
        return .systemBackground
    }

    private func applyStoredAppearance() {
        let style = Self.storedUserInterfaceStyle()
        let bg = Self.storedBackgroundColor()
        overrideUserInterfaceStyle = style
        view.window?.overrideUserInterfaceStyle = style
        view.window?.backgroundColor = bg
        view.backgroundColor = bg
        webView?.backgroundColor = bg
        webView?.scrollView.backgroundColor = bg
    }

    func updateAppearance(mode: String, backgroundColor: String?) {
        let normalized: String
        switch mode {
        case "light", "dark":
            normalized = mode
        default:
            normalized = "system"
        }
        UserDefaults.standard.set(normalized, forKey: Self.appearanceModeKey)
        if let bg = backgroundColor, !bg.isEmpty {
            UserDefaults.standard.set(bg, forKey: Self.appearanceBgKey)
        }
        applyStoredAppearance()
    }

    override open func capacitorDidLoad() {
        // Sensitive bridge payloads (legacy state, Keychain/provider secrets) must never be logged.
        CAPLog.enableLogging = false
        bridge?.registerPluginInstance(ShuviXStreamHttpPlugin())
        bridge?.registerPluginInstance(ShuviXNetPlugin())
        bridge?.registerPluginInstance(ShuviXFsPlugin())
        bridge?.registerPluginInstance(ShuviXHostExecdPlugin())
        bridge?.registerPluginInstance(ShuviXSqlitePlugin())
        bridge?.registerPluginInstance(ShuviXSystemPlugin())
        bridge?.registerPluginInstance(ShuviXBackgroundPlugin())
        bridge?.registerPluginInstance(ShuviXBrowserPlugin())
    }

    override open func viewDidLoad() {
        super.viewDidLoad()
        NotificationCenter.default.addObserver(
            self,
            selector: #selector(handleMemoryWarning),
            name: UIApplication.didReceiveMemoryWarningNotification,
            object: nil
        )
        webView?.isOpaque = false
        applyStoredAppearance()
        webView?.scrollView.contentInsetAdjustmentBehavior = .never
        webView?.scrollView.bounces = false

        let pan = UIScreenEdgePanGestureRecognizer(target: self, action: #selector(handleEdgeBack(_:)))
        pan.edges = .left
        pan.delegate = self
        webView?.addGestureRecognizer(pan)
        edgeBackGesture = pan

        let rail = NativeVerticalRailView()
        rail.onAction = { [weak self] itemId, rectInSelf in
            guard let self = self else { return }
            let payload: [String: Any] = [
                "id": itemId,
                "rect": [
                    "left": Int(round(rectInSelf.minX)),
                    "top": Int(round(rectInSelf.minY)),
                    "right": Int(round(rectInSelf.maxX)),
                    "bottom": Int(round(rectInSelf.maxY))
                ]
            ]
            if let data = try? JSONSerialization.data(withJSONObject: payload),
               let json = String(data: data, encoding: .utf8) {
                self.bridge?.triggerWindowJSEvent(eventName: "shuvixNativeRailAction", data: json)
            }
        }
        view.addSubview(rail)
        nativeRailView = rail

        installLaunchOverlay()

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
        layoutNativeRail()
    }

    func updateNativeVerticalRail(visible: Bool, groups: [[String: Any]]) {
        nativeRailView?.update(visible: visible, groups: groups)
        layoutNativeRail()
    }

    private func installLaunchOverlay() {
        let overlay = UIView()
        overlay.translatesAutoresizingMaskIntoConstraints = false
        overlay.overrideUserInterfaceStyle = initialSystemUserInterfaceStyle
        overlay.backgroundColor = .systemBackground
        overlay.isUserInteractionEnabled = false

        let label = UILabel()
        label.translatesAutoresizingMaskIntoConstraints = false
        label.text = "ShuviX"
        label.font = .systemFont(ofSize: 28, weight: .semibold)
        label.textColor = .label
        label.textAlignment = .center

        overlay.addSubview(label)
        view.addSubview(overlay)
        NSLayoutConstraint.activate([
            overlay.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            overlay.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            overlay.topAnchor.constraint(equalTo: view.topAnchor),
            overlay.bottomAnchor.constraint(equalTo: view.bottomAnchor),
            label.centerXAnchor.constraint(equalTo: overlay.centerXAnchor),
            label.centerYAnchor.constraint(equalTo: overlay.centerYAnchor)
        ])
        launchOverlayView = overlay

        let fallback = DispatchWorkItem { [weak self] in
            self?.dismissLaunchOverlay()
        }
        launchOverlayFallbackWorkItem = fallback
        DispatchQueue.main.asyncAfter(deadline: .now() + 2.5, execute: fallback)
    }

    func dismissLaunchOverlay() {
        launchOverlayFallbackWorkItem?.cancel()
        launchOverlayFallbackWorkItem = nil
        guard let overlay = launchOverlayView else { return }
        launchOverlayView = nil
        UIView.animate(
            withDuration: 0.24,
            delay: 0,
            options: [.curveEaseOut, .beginFromCurrentState]
        ) {
            overlay.alpha = 0
        } completion: { _ in
            overlay.removeFromSuperview()
        }
    }

    private func layoutNativeRail() {
        guard let rail = nativeRailView else { return }
        view.bringSubviewToFront(rail)
        if let overlay = launchOverlayView {
            view.bringSubviewToFront(overlay)
        }
        let metrics = currentLayoutMetrics()
        let edge = (metrics["verticalBarEdge"] as? String) ?? "none"
        let safeLeft = CGFloat((metrics["safeLeft"] as? Int) ?? 0)
        let safeRight = CGFloat((metrics["safeRight"] as? Int) ?? 0)
        let safeTop = CGFloat((metrics["safeTop"] as? Int) ?? 0)
        let safeBottom = CGFloat((metrics["safeBottom"] as? Int) ?? 0)
        let rawTopOffset = CGFloat((metrics["verticalBarTopOffset"] as? Int) ?? 172)
        let bounds = view.bounds
        let topOffset: CGFloat
        if bounds.height > 0 && bounds.height <= 480 {
            topOffset = max(58, min(rawTopOffset, 96))
        } else {
            topOffset = max(safeTop + 12, rawTopOffset)
        }
        rail.applyLayout(
            in: bounds,
            edge: edge,
            safeLeft: safeLeft,
            safeRight: safeRight,
            topOffset: topOffset,
            bottomInset: max(32, safeBottom + 16)
        )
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
            "topTrailingStatusHeight": Int(topTrailingStatusHeight),
            "nativeVerticalRailSupported": true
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
        CAPPluginMethod(name: "openDocumentsFolder", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "openHostFolder", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "getLayoutMetrics", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setVerticalRail", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setAppearance", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "getRedactionKey", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "getProviderSecretsKey", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "appReady", returnType: CAPPluginReturnPromise)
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

    /// Open `Documents/shuvix/<relPath>` in the native iOS Files app via `shareddocuments://`.
    @objc func openDocumentsFolder(_ call: CAPPluginCall) {
        let relPath = (call.getString("relPath") ?? "").trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        do {
            let docs = try FileManager.default.url(
                for: .documentDirectory,
                in: .userDomainMask,
                appropriateFor: nil,
                create: true
            )
            let root = docs.appendingPathComponent("shuvix", isDirectory: true).standardizedFileURL
            let target = relPath.isEmpty
                ? root
                : root.appendingPathComponent(relPath, isDirectory: true).standardizedFileURL
            guard target.path == root.path || target.path.hasPrefix(root.path + "/") else {
                call.resolve(["success": false])
                return
            }
            try FileManager.default.createDirectory(at: target, withIntermediateDirectories: true)
            var components = URLComponents()
            components.scheme = "shareddocuments"
            components.path = target.path
            guard let filesUrl = components.url else {
                call.resolve(["success": false, "path": target.path])
                return
            }
            DispatchQueue.main.async {
                UIApplication.shared.open(filesUrl, options: [:]) { ok in
                    call.resolve(["success": ok, "path": target.path])
                }
            }
        } catch {
            call.resolve(["success": false])
        }
    }

    /// Open any host directory located inside `Documents/` in the native iOS Files app via `shareddocuments://`.
    @objc func openHostFolder(_ call: CAPPluginCall) {
        let rawPath = (call.getString("path") ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        guard !rawPath.isEmpty else {
            call.resolve(["success": false])
            return
        }
        do {
            let docs = try FileManager.default.url(
                for: .documentDirectory,
                in: .userDomainMask,
                appropriateFor: nil,
                create: true
            ).standardizedFileURL
            let target = URL(fileURLWithPath: rawPath, isDirectory: true).standardizedFileURL
            let resolvedDocs = docs.resolvingSymlinksInPath().standardizedFileURL
            let resolvedTarget = target.resolvingSymlinksInPath().standardizedFileURL
            let insideDocs =
                resolvedTarget.path == resolvedDocs.path ||
                resolvedTarget.path.hasPrefix(resolvedDocs.path + "/")
            guard insideDocs else {
                call.resolve(["success": false, "path": rawPath])
                return
            }
            if !FileManager.default.fileExists(atPath: resolvedTarget.path) {
                try FileManager.default.createDirectory(at: resolvedTarget, withIntermediateDirectories: true)
            }
            var components = URLComponents()
            components.scheme = "shareddocuments"
            components.path = resolvedTarget.path
            guard let filesUrl = components.url else {
                call.resolve(["success": false, "path": resolvedTarget.path])
                return
            }
            DispatchQueue.main.async {
                UIApplication.shared.open(filesUrl, options: [:]) { ok in
                    call.resolve(["success": ok, "path": resolvedTarget.path])
                }
            }
        } catch {
            call.resolve(["success": false, "path": rawPath])
        }
    }

    /// One device-only 32-byte key for ShuviX's shared Redaction HMAC / AES-GCM implementation.
    /// The key never leaves Keychain except into the live WKWebView host; ciphertext in IndexedDB
    /// cannot be restored after reinstalling the app, which is the intended fail-closed behavior.
    @objc func getRedactionKey(_ call: CAPPluginCall) {
        let service = "dev.shuvix.ios.redaction"
        let account = "master-key"
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
            kSecReturnData as String: true,
            kSecMatchLimit as String: kSecMatchLimitOne
        ]
        var item: CFTypeRef?
        let readStatus = SecItemCopyMatching(query as CFDictionary, &item)
        if readStatus == errSecSuccess {
            guard let data = item as? Data, data.count == 32 else {
                call.reject("The Keychain redaction key has an invalid format")
                return
            }
            call.resolve(["keyBase64": data.base64EncodedString()])
            return
        }
        if readStatus != errSecItemNotFound {
            call.reject("Cannot read the redaction key from Keychain: \(readStatus)")
            return
        }

        var bytes = [UInt8](repeating: 0, count: 32)
        let randomStatus = SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes)
        guard randomStatus == errSecSuccess else {
            call.reject("Cannot generate the redaction key: \(randomStatus)")
            return
        }
        let data = Data(bytes)
        let attributes: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
            kSecValueData as String: data,
            kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        ]
        let addStatus = SecItemAdd(attributes as CFDictionary, nil)
        guard addStatus == errSecSuccess || addStatus == errSecDuplicateItem else {
            call.reject("Cannot save the redaction key in Keychain: \(addStatus)")
            return
        }
        if addStatus == errSecDuplicateItem {
            // Another concurrent host call won the create race: return the persisted key, never overwrite it.
            getRedactionKey(call)
            return
        }
        call.resolve(["keyBase64": data.base64EncodedString()])
    }

    /// Separate device-only 32-byte key (Keychain, after first unlock) for provider API keys/OAuth
    /// ciphertext stored in the v44 provider tables. Never falls back to a plaintext key.
    @objc func getProviderSecretsKey(_ call: CAPPluginCall) {
        let service = "dev.shuvix.ios.provider-secrets"
        let account = "master-key"
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
            kSecReturnData as String: true,
            kSecMatchLimit as String: kSecMatchLimitOne
        ]
        var item: CFTypeRef?
        let readStatus = SecItemCopyMatching(query as CFDictionary, &item)
        if readStatus == errSecSuccess {
            guard let data = item as? Data, data.count == 32 else {
                call.reject("The Keychain provider secret key has an invalid format")
                return
            }
            call.resolve(["keyBase64": data.base64EncodedString()])
            return
        }
        if readStatus != errSecItemNotFound {
            call.reject("Cannot read the provider secret key from Keychain: \(readStatus)")
            return
        }

        var bytes = [UInt8](repeating: 0, count: 32)
        let randomStatus = SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes)
        guard randomStatus == errSecSuccess else {
            call.reject("Cannot generate the provider secret key: \(randomStatus)")
            return
        }
        let data = Data(bytes)
        let attributes: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
            kSecValueData as String: data,
            kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        ]
        let addStatus = SecItemAdd(attributes as CFDictionary, nil)
        guard addStatus == errSecSuccess || addStatus == errSecDuplicateItem else {
            call.reject("Cannot save the provider secret key in Keychain: \(addStatus)")
            return
        }
        if addStatus == errSecDuplicateItem {
            getProviderSecretsKey(call)
            return
        }
        call.resolve(["keyBase64": data.base64EncodedString()])
    }

    @objc func getLayoutMetrics(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            let metrics = (self.bridge?.viewController as? ShuviXViewController)?.currentLayoutMetrics() ?? [:]
            call.resolve(metrics)
        }
    }

    @objc func setVerticalRail(_ call: CAPPluginCall) {
        let visible = call.getBool("visible") ?? false
        let rawGroups = call.getArray("groups") as? [[String: Any]] ?? []
        DispatchQueue.main.async {
            (self.bridge?.viewController as? ShuviXViewController)?.updateNativeVerticalRail(
                visible: visible,
                groups: rawGroups
            )
            call.resolve(["ok": true])
        }
    }

    @objc func setAppearance(_ call: CAPPluginCall) {
        let mode = call.getString("mode") ?? "system"
        let backgroundColor = call.getString("backgroundColor")
        DispatchQueue.main.async {
            (self.bridge?.viewController as? ShuviXViewController)?.updateAppearance(
                mode: mode,
                backgroundColor: backgroundColor
            )
            call.resolve(["ok": true])
        }
    }

    @objc func appReady(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            (self.bridge?.viewController as? ShuviXViewController)?.dismissLaunchOverlay()
            call.resolve(["ok": true])
        }
    }
}

/// Pass-through host view that renders genuine iOS 26/27 SwiftUI `GlassEffectContainer` +
/// interactive `.glassEffect()` with fluid liquid-glass morphing (`glassEffectID`),
/// SF Symbol `.replace` transitions, and spring-animated sliding active indicators.
private final class NativeVerticalRailView: UIView {
    var onAction: ((String, CGRect) -> Void)?

    private let model = NativeRailModel()
    private var hostingController: UIHostingController<AnyView>?
    private var specVisible = false
    private var currentEdge = "none"
    private var lastSignature: String = ""
    private var topContentHeight: CGFloat = 0
    private var bottomContentHeight: CGFloat = 0
    private var currentBottomInset: CGFloat = 16
    private var hideWorkItem: DispatchWorkItem?

    override init(frame: CGRect) {
        super.init(frame: frame)
        backgroundColor = .clear
        isHidden = true

        let rootView: AnyView
        if #available(iOS 26.0, *) {
            rootView = AnyView(
                LiquidGlassRailSwiftUIView(model: model) { [weak self] itemId, globalRect in
                    self?.dispatchAction(itemId: itemId, globalRect: globalRect)
                }
            )
        } else {
            rootView = AnyView(
                FallbackRailSwiftUIView(model: model) { [weak self] itemId, globalRect in
                    self?.dispatchAction(itemId: itemId, globalRect: globalRect)
                }
            )
        }

        let host = UIHostingController(rootView: rootView)
        if #available(iOS 16.4, *) {
            host.safeAreaRegions = []
        }
        host.view.backgroundColor = .clear
        host.view.isOpaque = false
        host.view.translatesAutoresizingMaskIntoConstraints = false
        addSubview(host.view)
        NSLayoutConstraint.activate([
            host.view.leadingAnchor.constraint(equalTo: leadingAnchor),
            host.view.trailingAnchor.constraint(equalTo: trailingAnchor),
            host.view.topAnchor.constraint(equalTo: topAnchor),
            host.view.bottomAnchor.constraint(equalTo: bottomAnchor)
        ])
        hostingController = host
    }

    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    override func hitTest(_ point: CGPoint, with event: UIEvent?) -> UIView? {
        guard !isHidden, specVisible, alpha > 0.01 else { return nil }
        let pillMinX = (bounds.width - 56) * 0.5
        var inZone = false
        if topContentHeight > 0 {
            let topRect = CGRect(x: pillMinX, y: -4, width: 56, height: topContentHeight + 12)
            if topRect.contains(point) { inZone = true }
        }
        if !inZone && bottomContentHeight > 0 {
            let bottomY = bounds.height - currentBottomInset - bottomContentHeight - 8
            let bottomRect = CGRect(x: pillMinX, y: bottomY, width: 56, height: bottomContentHeight + 12)
            if bottomRect.contains(point) { inZone = true }
        }
        guard inZone else { return nil }
        return super.hitTest(point, with: event)
    }

    func update(visible: Bool, groups: [[String: Any]]) {
        let parsedGroups = NativeRailGroupModel.parse(groups)
        specVisible = visible && !parsedGroups.isEmpty
        let sig = (try? JSONSerialization.data(withJSONObject: ["v": specVisible, "g": groups], options: [.sortedKeys]))
            .flatMap { String(data: $0, encoding: .utf8) } ?? ""
        if sig == lastSignature {
            syncHiddenState()
            return
        }
        lastSignature = sig

        let topGroups = parsedGroups.filter { $0.zone != "bottom" }
        let bottomGroups = parsedGroups.filter { $0.zone == "bottom" }
        topContentHeight = Self.estimateHeight(for: topGroups)
        bottomContentHeight = Self.estimateHeight(for: bottomGroups)

        let shouldShow = specVisible && (currentEdge == "leading" || currentEdge == "trailing")
        hideWorkItem?.cancel()
        hideWorkItem = nil
        if shouldShow {
            isHidden = false
        }
        withAnimation(.spring(response: 0.36, dampingFraction: 0.78)) {
            model.visible = shouldShow
            model.topGroups = topGroups
            model.bottomGroups = bottomGroups
        }
        if shouldShow {
            hostingController?.view.setNeedsLayout()
            hostingController?.view.layoutIfNeeded()
        } else {
            let work = DispatchWorkItem { [weak self] in
                guard let self = self, !self.model.visible else { return }
                self.isHidden = true
            }
            hideWorkItem = work
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.28, execute: work)
        }
    }

    private static func estimateHeight(for groups: [NativeRailGroupModel]) -> CGFloat {
        var totalH: CGFloat = 0
        for (idx, g) in groups.enumerated() {
            let count = g.items.count
            totalH += CGFloat(count) * 40 + CGFloat(max(0, count - 1)) * 4 + 8
            if idx > 0 { totalH += 12 }
        }
        return totalH
    }

    func applyLayout(
        in bounds: CGRect,
        edge: String,
        safeLeft: CGFloat,
        safeRight: CGFloat,
        topOffset: CGFloat,
        bottomInset: CGFloat
    ) {
        currentEdge = edge
        currentBottomInset = bottomInset
        if model.bottomInset != bottomInset {
            model.bottomInset = bottomInset
        }
        syncHiddenState()
        guard edge == "leading" || edge == "trailing", bounds.width > 0 else { return }
        let railWidth = max(72, edge == "trailing" ? safeRight : safeLeft)
        let x = edge == "trailing" ? bounds.width - railWidth : 0
        let height = max(0, bounds.height - topOffset)
        frame = CGRect(x: x, y: topOffset, width: railWidth, height: height)
    }

    private func syncHiddenState() {
        let shouldShow = specVisible && (currentEdge == "leading" || currentEdge == "trailing")
        if shouldShow {
            hideWorkItem?.cancel()
            hideWorkItem = nil
            isHidden = false
            if !model.visible {
                withAnimation(.spring(response: 0.36, dampingFraction: 0.78)) {
                    model.visible = true
                }
            }
            hostingController?.view.setNeedsLayout()
        } else {
            hideWorkItem?.cancel()
            hideWorkItem = nil
            if model.visible {
                withAnimation(.spring(response: 0.24, dampingFraction: 0.85)) {
                    model.visible = false
                }
            }
            isHidden = true
        }
    }

    private func dispatchAction(itemId: String, globalRect: CGRect) {
        guard let hostView = superview else { return }
        let rectInHost = hostView.convert(globalRect, from: nil)
        onAction?(itemId, rectInHost)
    }
}

private struct NativeRailItemModel: Identifiable, Equatable {
    let id: String
    let symbol: String
    let active: Bool
    let disabled: Bool
    let tint: String
    let badge: Int
    let dot: String?
    let accessibilityLabel: String?
}

private struct NativeRailGroupModel: Identifiable, Equatable {
    let id: String
    let zone: String
    let items: [NativeRailItemModel]

    static func parse(_ rawGroups: [[String: Any]]) -> [NativeRailGroupModel] {
        var result: [NativeRailGroupModel] = []
        for (idx, g) in rawGroups.enumerated() {
            guard let rawItems = g["items"] as? [[String: Any]], !rawItems.isEmpty else { continue }
            let gid = (g["id"] as? String) ?? "group-\(idx)"
            let zone = (g["zone"] as? String) ?? "top"
            let items: [NativeRailItemModel] = rawItems.map { item in
                NativeRailItemModel(
                    id: (item["id"] as? String) ?? "",
                    symbol: (item["symbol"] as? String) ?? "circle",
                    active: (item["active"] as? Bool) ?? false,
                    disabled: (item["disabled"] as? Bool) ?? false,
                    tint: (item["tint"] as? String) ?? "default",
                    badge: (item["badge"] as? Int) ?? 0,
                    dot: item["dot"] as? String,
                    accessibilityLabel: item["accessibilityLabel"] as? String
                )
            }
            result.append(NativeRailGroupModel(id: gid, zone: zone, items: items))
        }
        return result
    }
}

private final class NativeRailModel: ObservableObject {
    @Published var visible: Bool = false
    @Published var topGroups: [NativeRailGroupModel] = []
    @Published var bottomGroups: [NativeRailGroupModel] = []
    @Published var bottomInset: CGFloat = 16
}

@available(iOS 26.0, *)
private struct LiquidGlassRailSwiftUIView: View {
    @ObservedObject var model: NativeRailModel
    let onTap: (String, CGRect) -> Void

    @Namespace private var glassNS
    @Namespace private var selectionNS

    var body: some View {
        VStack(spacing: 0) {
            GlassEffectContainer(spacing: 14) {
                VStack(spacing: 0) {
                    // Top zone: Navigation anchor (tabs / back / panel toggles) — fixed Y position
                    if !model.topGroups.isEmpty {
                        VStack(spacing: 12) {
                            ForEach(Array(model.topGroups.enumerated()), id: \.offset) { index, group in
                                VStack(spacing: 4) {
                                    ForEach(group.items) { item in
                                        RailItemButtonView(
                                            item: item,
                                            groupKey: "top-\(index)",
                                            selectionNS: selectionNS,
                                            onTap: onTap
                                        )
                                    }
                                }
                                .padding(4)
                                .frame(width: 48)
                                .glassEffect(.regular.interactive(), in: .capsule)
                                .glassEffectID("rail-top-\(index)", in: glassNS)
                            }
                        }
                    }

                    Spacer(minLength: 12)

                    // Bottom zone: Contextual page actions — anchored to bottom thumb zone
                    if !model.bottomGroups.isEmpty {
                        VStack(spacing: 12) {
                            ForEach(Array(model.bottomGroups.enumerated()), id: \.offset) { index, group in
                                VStack(spacing: 4) {
                                    ForEach(group.items) { item in
                                        RailItemButtonView(
                                            item: item,
                                            groupKey: "bottom-\(index)",
                                            selectionNS: selectionNS,
                                            onTap: onTap
                                        )
                                    }
                                }
                                .padding(4)
                                .frame(width: 48)
                                .glassEffect(.regular.interactive(), in: .capsule)
                                .glassEffectID("rail-bottom-\(index)", in: glassNS)
                            }
                        }
                        .transition(.scale(scale: 0.85).combined(with: .opacity))
                    }
                }
                .padding(.bottom, model.bottomInset)
            }
            .opacity(model.visible ? 1 : 0)
            .scaleEffect(model.visible ? 1 : 0.92)
            .allowsHitTesting(model.visible)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
        .ignoresSafeArea()
    }
}

private struct FallbackRailSwiftUIView: View {
    @ObservedObject var model: NativeRailModel
    let onTap: (String, CGRect) -> Void

    @Namespace private var selectionNS

    var body: some View {
        VStack(spacing: 0) {
            if model.visible {
                VStack(spacing: 0) {
                    VStack(spacing: 12) {
                        ForEach(Array(model.topGroups.enumerated()), id: \.offset) { index, group in
                            VStack(spacing: 4) {
                                ForEach(group.items) { item in
                                    RailItemButtonView(
                                        item: item,
                                        groupKey: "top-\(index)",
                                        selectionNS: selectionNS,
                                        onTap: onTap
                                    )
                                }
                            }
                            .padding(4)
                            .frame(width: 48)
                            .background(.ultraThinMaterial, in: Capsule())
                        }
                    }
                    Spacer(minLength: 12)
                    if !model.bottomGroups.isEmpty {
                        VStack(spacing: 12) {
                            ForEach(Array(model.bottomGroups.enumerated()), id: \.offset) { index, group in
                                VStack(spacing: 4) {
                                    ForEach(group.items) { item in
                                        RailItemButtonView(
                                            item: item,
                                            groupKey: "bottom-\(index)",
                                            selectionNS: selectionNS,
                                            onTap: onTap
                                        )
                                    }
                                }
                                .padding(4)
                                .frame(width: 48)
                                .background(.ultraThinMaterial, in: Capsule())
                            }
                        }
                        .transition(.scale(scale: 0.88).combined(with: .opacity))
                    }
                }
                .padding(.bottom, model.bottomInset)
                .transition(.scale(scale: 0.92).combined(with: .opacity))
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
        .ignoresSafeArea()
    }
}

private struct RailItemButtonView: View {
    @Environment(\.colorScheme) private var colorScheme
    let item: NativeRailItemModel
    let groupKey: String
    let selectionNS: Namespace.ID
    let onTap: (String, CGRect) -> Void

    var body: some View {
        GeometryReader { proxy in
            Button {
                onTap(item.id, proxy.frame(in: .global))
            } label: {
                ZStack {
                    if item.active {
                        Circle()
                            .fill(
                                Color.primary.opacity(colorScheme == .dark ? 0.18 : 0.09)
                            )
                            .matchedGeometryEffect(id: "active-\(groupKey)", in: selectionNS)
                    }
                    railSymbolImage(symbol: item.symbol, active: item.active)
                        .foregroundStyle(
                            item.active
                                ? Color.accentColor
                                : Color.primary
                        )
                }
                .frame(width: 40, height: 40)
                .contentShape(Circle())
            }
            .buttonStyle(.plain)
            .disabled(item.disabled)
            .opacity(item.disabled ? 0.32 : 1.0)
            .accessibilityLabel(item.accessibilityLabel ?? "")
            .overlay(alignment: .topTrailing) {
                if item.badge > 0 {
                    Text(item.badge > 99 ? "99+" : "\(item.badge)")
                        .font(.system(size: 10, weight: .semibold).monospacedDigit())
                        .foregroundStyle(.white)
                        .padding(.horizontal, 4)
                        .frame(minWidth: 18, minHeight: 18)
                        .background(Color.accentColor, in: Capsule())
                        .offset(x: 2, y: -2)
                        .allowsHitTesting(false)
                } else if let dot = item.dot, !dot.isEmpty {
                    Circle()
                        .fill(dot == "warning" ? Color.orange : Color.accentColor)
                        .frame(width: 7, height: 7)
                        .offset(x: -5, y: 5)
                        .allowsHitTesting(false)
                }
            }
        }
        .frame(width: 40, height: 40)
    }

    @ViewBuilder
    private func railSymbolImage(symbol: String, active: Bool) -> some View {
        let weight: Font.Weight = active ? .semibold : .medium
        if #available(iOS 17.0, *) {
            Image(systemName: symbol)
                .font(.system(size: 17, weight: weight))
                .contentTransition(.symbolEffect(.replace))
        } else {
            Image(systemName: symbol)
                .font(.system(size: 17, weight: weight))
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
        CAPPluginMethod(name: "stat", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "basePath", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "workspacePaths", returnType: CAPPluginReturnPromise)
    ]

    private let queue = DispatchQueue(label: "dev.shuvix.ios.fs", qos: .userInitiated)

    func baseDir() throws -> URL {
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


extension ShuviXFsPlugin {
    private func documentsDir() throws -> URL {
        let docs = try FileManager.default.url(
            for: .documentDirectory,
            in: .userDomainMask,
            appropriateFor: nil,
            create: true
        )
        return docs.standardizedFileURL
    }

    private func projectsDir() throws -> URL {
        let root = try documentsDir().appendingPathComponent("Projects", isDirectory: true)
        if !FileManager.default.fileExists(atPath: root.path) {
            try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        }
        return root.standardizedFileURL
    }

    private func tempWorkspacesDir() throws -> URL {
        let appSupport = try FileManager.default.url(
            for: .applicationSupportDirectory,
            in: .userDomainMask,
            appropriateFor: nil,
            create: true
        )
        let root = appSupport
            .appendingPathComponent("shuvix", isDirectory: true)
            .appendingPathComponent("temp_workspace", isDirectory: true)
        if !FileManager.default.fileExists(atPath: root.path) {
            try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        }
        return root.standardizedFileURL
    }

    @objc func basePath(_ call: CAPPluginCall) {
        do {
            call.resolve(["path": try baseDir().path])
        } catch {
            call.reject(error.localizedDescription)
        }
    }

    /// Return the native iOS host workspace roots:
    /// - `documentsPath`: `<Documents>` (exposed in iOS Files app)
    /// - `shuvixPath`: `<Documents>/shuvix` (config, knowledge, db, library, artifacts)
    /// - `projectsPath`: `<Documents>/Projects` (user-managed native project workspace area)
    /// - `tempWorkspacesPath`: `<Library>/Application Support/shuvix/temp_workspace` (per-session temp workspaces, matching Desktop)
    @objc func workspacePaths(_ call: CAPPluginCall) {
        do {
            let docs = try documentsDir()
            let shuvix = try baseDir()
            let projects = try projectsDir()
            let tempWorkspaces = try tempWorkspacesDir()
            call.resolve([
                "documentsPath": docs.path,
                "shuvixPath": shuvix.path,
                "projectsPath": projects.path,
                "tempWorkspacesPath": tempWorkspaces.path
            ])
        } catch {
            call.reject(error.localizedDescription)
        }
    }
}
