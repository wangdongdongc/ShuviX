import Capacitor
import Foundation
import UIKit
import WebKit

/// 单个内嵌浏览器标签页条目（全部在主线程访问）
private final class BrowserTabEntry: NSObject {
    let id: String
    let webView: WKWebView
    let openerSessionId: String?
    var title: String = ""
    var url: String = ""
    var loading: Bool = false
    var crashed: Bool = false
    var canGoBack: Bool = false
    var canGoForward: Bool = false
    var lastRecoveryAt: Date?
    var lastCommittedUrl: String?
    var kvoObservations: [NSKeyValueObservation] = []

    init(id: String, webView: WKWebView, openerSessionId: String?) {
        self.id = id
        self.webView = webView
        self.openerSessionId = openerSessionId
        super.init()
    }

    func toDict(activeId: String?) -> [String: Any] {
        var dict: [String: Any] = [
            "id": id,
            "url": url,
            "title": title,
            "active": id == activeId,
            "loading": loading,
            "crashed": crashed,
            "canGoBack": canGoBack,
            "canGoForward": canGoForward
        ]
        if let opener = openerSessionId {
            dict["openerSessionId"] = opener
        }
        return dict
    }
}

/// 1-hop 3xx 跳转探测代理（用于还原 Google `/goto` 不透明链接，绝不跟随加载目标页）
private final class SingleHopRedirectDelegate: NSObject, URLSessionTaskDelegate {
    var redirectUrl: String?

    func urlSession(
        _ session: URLSession,
        task: URLSessionTask,
        willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest,
        completionHandler: @escaping (URLRequest?) -> Void
    ) {
        self.redirectUrl = request.url?.absoluteString
        completionHandler(nil)
    }
}

/// 前台可交互原生浏览器视图控制器（用户手动浏览、登录、完成人机验证时弹出）
private final class ShuviXBrowserSheetViewController: UIViewController, UITextFieldDelegate {
    private let webContainer = UIView()
    private let urlField = UITextField()
    private let backBtn = UIButton(type: .system)
    private let forwardBtn = UIButton(type: .system)
    private let reloadBtn = UIButton(type: .system)
    private let doneBtn = UIButton(type: .system)

    private var currentTabId: String
    private weak var mountedWebView: WKWebView?
    private let onNavigate: (String, String) -> Void
    private let onBack: (String) -> Void
    private let onForward: (String) -> Void
    private let onReloadOrStop: (String) -> Void
    private let onDismiss: (String) -> Void

    init(
        tabId: String,
        onNavigate: @escaping (String, String) -> Void,
        onBack: @escaping (String) -> Void,
        onForward: @escaping (String) -> Void,
        onReloadOrStop: @escaping (String) -> Void,
        onDismiss: @escaping (String) -> Void
    ) {
        self.currentTabId = tabId
        self.onNavigate = onNavigate
        self.onBack = onBack
        self.onForward = onForward
        self.onReloadOrStop = onReloadOrStop
        self.onDismiss = onDismiss
        super.init(nibName: nil, bundle: nil)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .systemBackground

        let toolbar = UIView()
        toolbar.translatesAutoresizingMaskIntoConstraints = false
        toolbar.backgroundColor = .secondarySystemBackground
        view.addSubview(toolbar)

        let sep = UIView()
        sep.translatesAutoresizingMaskIntoConstraints = false
        sep.backgroundColor = .separator
        toolbar.addSubview(sep)

        backBtn.setImage(UIImage(systemName: "chevron.backward"), for: .normal)
        backBtn.addTarget(self, action: #selector(handleBack), for: .touchUpInside)
        backBtn.translatesAutoresizingMaskIntoConstraints = false

        forwardBtn.setImage(UIImage(systemName: "chevron.forward"), for: .normal)
        forwardBtn.addTarget(self, action: #selector(handleForward), for: .touchUpInside)
        forwardBtn.translatesAutoresizingMaskIntoConstraints = false

        reloadBtn.setImage(UIImage(systemName: "arrow.clockwise"), for: .normal)
        reloadBtn.addTarget(self, action: #selector(handleReloadOrStop), for: .touchUpInside)
        reloadBtn.translatesAutoresizingMaskIntoConstraints = false

        doneBtn.setTitle("完成", for: .normal)
        doneBtn.titleLabel?.font = .systemFont(ofSize: 15, weight: .semibold)
        doneBtn.addTarget(self, action: #selector(handleDone), for: .touchUpInside)
        doneBtn.translatesAutoresizingMaskIntoConstraints = false

        urlField.translatesAutoresizingMaskIntoConstraints = false
        urlField.borderStyle = .roundedRect
        urlField.font = .monospacedSystemFont(ofSize: 13, weight: .regular)
        urlField.autocapitalizationType = .none
        urlField.autocorrectionType = .no
        urlField.keyboardType = .URL
        urlField.returnKeyType = .go
        urlField.clearButtonMode = .whileEditing
        urlField.delegate = self

        let stack = UIStackView(arrangedSubviews: [backBtn, forwardBtn, urlField, reloadBtn, doneBtn])
        stack.axis = .horizontal
        stack.alignment = .center
        stack.spacing = 8
        stack.translatesAutoresizingMaskIntoConstraints = false
        toolbar.addSubview(stack)

        webContainer.translatesAutoresizingMaskIntoConstraints = false
        webContainer.backgroundColor = .systemBackground
        view.addSubview(webContainer)

        NSLayoutConstraint.activate([
            toolbar.topAnchor.constraint(equalTo: view.safeAreaLayoutGuide.topAnchor),
            toolbar.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            toolbar.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            toolbar.heightAnchor.constraint(equalToConstant: 48),

            stack.leadingAnchor.constraint(equalTo: toolbar.leadingAnchor, constant: 10),
            stack.trailingAnchor.constraint(equalTo: toolbar.trailingAnchor, constant: -12),
            stack.centerYAnchor.constraint(equalTo: toolbar.centerYAnchor),

            backBtn.widthAnchor.constraint(equalToConstant: 28),
            forwardBtn.widthAnchor.constraint(equalToConstant: 28),
            reloadBtn.widthAnchor.constraint(equalToConstant: 28),
            urlField.heightAnchor.constraint(equalToConstant: 34),

            sep.leadingAnchor.constraint(equalTo: toolbar.leadingAnchor),
            sep.trailingAnchor.constraint(equalTo: toolbar.trailingAnchor),
            sep.bottomAnchor.constraint(equalTo: toolbar.bottomAnchor),
            sep.heightAnchor.constraint(equalToConstant: 0.5),

            webContainer.topAnchor.constraint(equalTo: toolbar.bottomAnchor),
            webContainer.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            webContainer.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            webContainer.bottomAnchor.constraint(equalTo: view.bottomAnchor)
        ])
    }

    func mount(tab: BrowserTabEntry) {
        loadViewIfNeeded()
        currentTabId = tab.id
        if mountedWebView !== tab.webView {
            mountedWebView?.removeFromSuperview()
            let wv = tab.webView
            wv.removeFromSuperview()
            wv.isUserInteractionEnabled = true
            wv.translatesAutoresizingMaskIntoConstraints = false
            webContainer.addSubview(wv)
            NSLayoutConstraint.activate([
                wv.topAnchor.constraint(equalTo: webContainer.topAnchor),
                wv.leadingAnchor.constraint(equalTo: webContainer.leadingAnchor),
                wv.trailingAnchor.constraint(equalTo: webContainer.trailingAnchor),
                wv.bottomAnchor.constraint(equalTo: webContainer.bottomAnchor)
            ])
            mountedWebView = wv
        }
        syncChrome(tab: tab)
    }

    func syncChrome(tab: BrowserTabEntry) {
        guard tab.id == currentTabId else { return }
        if !urlField.isFirstResponder {
            urlField.text = tab.url
        }
        backBtn.isEnabled = tab.canGoBack
        forwardBtn.isEnabled = tab.canGoForward
        reloadBtn.setImage(
            UIImage(systemName: tab.loading ? "xmark" : "arrow.clockwise"),
            for: .normal
        )
    }

    override func viewDidDisappear(_ animated: Bool) {
        super.viewDidDisappear(animated)
        if isBeingDismissed {
            onDismiss(currentTabId)
        }
    }

    @objc private func handleBack() {
        onBack(currentTabId)
    }

    @objc private func handleForward() {
        onForward(currentTabId)
    }

    @objc private func handleReloadOrStop() {
        onReloadOrStop(currentTabId)
    }

    @objc private func handleDone() {
        dismiss(animated: true)
    }

    func textFieldShouldReturn(_ textField: UITextField) -> Bool {
        textField.resignFirstResponder()
        let raw = (textField.text ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        if !raw.isEmpty {
            let target: String
            if raw.contains("://") {
                target = raw
            } else if raw.contains(".") && !raw.contains(" ") {
                target = "https://\(raw)"
            } else {
                let encoded = raw.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? raw
                target = "https://www.google.com/search?q=\(encoded)"
            }
            onNavigate(currentTabId, target)
        }
        return true
    }
}

/// iOS 内置多标签 WKWebView 核心（全部可变状态收口到主线程）
final class ShuviXBrowserCore: NSObject, WKNavigationDelegate, WKUIDelegate {
    static let shared = ShuviXBrowserCore()

    private weak var plugin: ShuviXBrowserPlugin?
    private weak var hostViewController: UIViewController?
    private var stagingContainer: UIView?
    private weak var presentedSheet: ShuviXBrowserSheetViewController?
    private var presentedTabId: String?

    private var tabs: [String: BrowserTabEntry] = [:]
    private var tabOrder: [String] = []
    private var activeTabId: String?
    private var telemetryScriptSource: String?
    private var desktopUserAgent: String =
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15"
    private let recoveryCooldown: TimeInterval = 10.0
    private var notifyWorkItem: DispatchWorkItem?
    private let processPool = WKProcessPool()

    override private init() {
        super.init()
    }

    func attach(plugin: ShuviXBrowserPlugin, viewController: UIViewController?) {
        onMain {
            self.plugin = plugin
            if let vc = viewController {
                self.hostViewController = vc
                self.ensureStagingContainer(in: vc)
            }
        }
    }

    private func onMain(_ block: @escaping () -> Void) {
        if Thread.isMainThread {
            block()
        } else {
            DispatchQueue.main.async(execute: block)
        }
    }

    private func currentHostVC() -> UIViewController? {
        if let vc = hostViewController { return vc }
        for scene in UIApplication.shared.connectedScenes.compactMap({ $0 as? UIWindowScene }) {
            if let vc = scene.windows.first(where: { $0.isKeyWindow })?.rootViewController
                ?? scene.windows.first?.rootViewController {
                hostViewController = vc
                return vc
            }
        }
        return nil
    }

    /// 隐藏停放容器：挂在根视图最底层、保持真实屏幕尺寸与极低透明度，确保后台 WKWebView 正常渲染与执行 JS
    @discardableResult
    private func ensureStagingContainer(in vc: UIViewController) -> UIView {
        if let existing = stagingContainer, existing.superview === vc.view {
            return existing
        }
        let container = UIView(frame: vc.view.bounds)
        container.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        container.alpha = 0.01
        container.isUserInteractionEnabled = false
        container.accessibilityElementsHidden = true
        vc.view.insertSubview(container, at: 0)
        stagingContainer = container
        return container
    }

    private func parkInStaging(_ entry: BrowserTabEntry) {
        guard let vc = currentHostVC() else { return }
        let container = ensureStagingContainer(in: vc)
        let wv = entry.webView
        if wv.superview !== container {
            wv.removeFromSuperview()
            wv.translatesAutoresizingMaskIntoConstraints = true
            wv.frame = container.bounds.isEmpty ? UIScreen.main.bounds : container.bounds
            wv.autoresizingMask = [.flexibleWidth, .flexibleHeight]
            wv.isUserInteractionEnabled = false
            container.addSubview(wv)
        }
    }

    private func scheduleTabsChanged() {
        notifyWorkItem?.cancel()
        let item = DispatchWorkItem { [weak self] in
            guard let self else { return }
            self.plugin?.notifyListeners("browserTabsChanged", data: ["count": self.tabOrder.count])
        }
        notifyWorkItem = item
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.08, execute: item)
    }

    private func syncSheetIfPresented(for entry: BrowserTabEntry) {
        if presentedTabId == entry.id {
            presentedSheet?.syncChrome(tab: entry)
        }
    }

    func configure(telemetryScript: String?, desktopUserAgent: String?) {
        onMain {
            if let telemetryScript {
                self.telemetryScriptSource = telemetryScript
            }
            if let desktopUserAgent, !desktopUserAgent.isEmpty {
                self.desktopUserAgent = desktopUserAgent
            }
        }
    }

    private func emitNavigationCommitted(entry: BrowserTabEntry, url: String, sameDocument: Bool) {
        guard !url.isEmpty, url != "about:blank" else { return }
        entry.lastCommittedUrl = url
        var payload: [String: Any] = [
            "tabId": entry.id,
            "url": url,
            "sameDocument": sameDocument
        ]
        if !entry.title.isEmpty {
            payload["title"] = entry.title
        }
        self.plugin?.notifyListeners("browserNavigationCommitted", data: payload)
    }

    private func emitTitleChanged(entry: BrowserTabEntry, title: String) {
        let trimmed = title.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        self.plugin?.notifyListeners("browserTitleChanged", data: [
            "tabId": entry.id,
            "title": trimmed
        ])
    }

    @discardableResult
    private func attemptRecovery(for entry: BrowserTabEntry) -> Bool {
        let now = Date()
        if let last = entry.lastRecoveryAt, now.timeIntervalSince(last) < recoveryCooldown {
            return false
        }
        entry.lastRecoveryAt = now
        entry.crashed = false
        if entry.webView.url != nil {
            entry.webView.reload()
        } else if let parsed = URL(string: entry.url), !entry.url.isEmpty, entry.url != "about:blank" {
            entry.webView.load(URLRequest(url: parsed))
        } else {
            return false
        }
        self.syncSheetIfPresented(for: entry)
        self.scheduleTabsChanged()
        return true
    }

    func recoverTab(tabId: String, completion: @escaping (Bool) -> Void) {
        onMain {
            guard let entry = self.tabs[tabId] else {
                completion(false)
                return
            }
            if !entry.crashed {
                completion(true)
                return
            }
            completion(self.attemptRecovery(for: entry))
        }
    }

    func listTabs(completion: @escaping ([[String: Any]]) -> Void) {
        onMain {
            let result = self.tabOrder.compactMap { self.tabs[$0]?.toDict(activeId: self.activeTabId) }
            completion(result)
        }
    }

    func createTab(
        url: String?,
        openerSessionId: String?,
        foreground: Bool,
        userAgentMode: String?,
        completion: @escaping ([String: Any]) -> Void
    ) {
        onMain {
            let config = WKWebViewConfiguration()
            config.websiteDataStore = WKWebsiteDataStore.default()
            config.processPool = self.processPool
            config.allowsInlineMediaPlayback = true
            let useDesktopUA = (userAgentMode == "desktop")
            if useDesktopUA {
                let prefs = WKWebpagePreferences()
                prefs.preferredContentMode = .desktop
                config.defaultWebpagePreferences = prefs
            }
            if let source = self.telemetryScriptSource, !source.isEmpty {
                let script = WKUserScript(
                    source: source,
                    injectionTime: .atDocumentStart,
                    forMainFrameOnly: true,
                    in: .page
                )
                config.userContentController.addUserScript(script)
            }

            let frame = self.stagingContainer?.bounds ?? UIScreen.main.bounds
            let webView = WKWebView(frame: frame.isEmpty ? UIScreen.main.bounds : frame, configuration: config)
            if useDesktopUA {
                webView.customUserAgent = self.desktopUserAgent
            }
            webView.navigationDelegate = self
            webView.uiDelegate = self
            webView.allowsBackForwardNavigationGestures = true

            let id = UUID().uuidString.lowercased()
            let entry = BrowserTabEntry(id: id, webView: webView, openerSessionId: openerSessionId)
            entry.url = url ?? "about:blank"

            entry.kvoObservations = [
                webView.observe(\.title, options: [.new]) { [weak self, weak entry] wv, _ in
                    guard let self, let entry else { return }
                    let nextTitle = wv.title ?? ""
                    entry.title = nextTitle
                    self.emitTitleChanged(entry: entry, title: nextTitle)
                    self.syncSheetIfPresented(for: entry)
                    self.scheduleTabsChanged()
                },
                webView.observe(\.url, options: [.new]) { [weak self, weak entry] wv, _ in
                    guard let self, let entry else { return }
                    let nextUrl = wv.url?.absoluteString ?? entry.url
                    entry.url = nextUrl
                    if !wv.isLoading, entry.lastCommittedUrl != nextUrl {
                        self.emitNavigationCommitted(entry: entry, url: nextUrl, sameDocument: true)
                    }
                    self.syncSheetIfPresented(for: entry)
                    self.scheduleTabsChanged()
                },
                webView.observe(\.isLoading, options: [.new]) { [weak self, weak entry] wv, _ in
                    guard let self, let entry else { return }
                    entry.loading = wv.isLoading
                    self.syncSheetIfPresented(for: entry)
                    self.scheduleTabsChanged()
                },
                webView.observe(\.canGoBack, options: [.new]) { [weak self, weak entry] wv, _ in
                    guard let self, let entry else { return }
                    entry.canGoBack = wv.canGoBack
                    self.syncSheetIfPresented(for: entry)
                },
                webView.observe(\.canGoForward, options: [.new]) { [weak self, weak entry] wv, _ in
                    guard let self, let entry else { return }
                    entry.canGoForward = wv.canGoForward
                    self.syncSheetIfPresented(for: entry)
                }
            ]

            self.tabs[id] = entry
            self.tabOrder.append(id)
            if foreground || self.activeTabId == nil {
                self.activeTabId = id
            }
            self.parkInStaging(entry)

            if let raw = url, !raw.isEmpty, let parsed = URL(string: raw) {
                webView.load(URLRequest(url: parsed))
            }
            self.scheduleTabsChanged()
            completion(entry.toDict(activeId: self.activeTabId))
        }
    }

    func closeTab(tabId: String, completion: @escaping () -> Void) {
        onMain {
            if let entry = self.tabs.removeValue(forKey: tabId) {
                entry.kvoObservations.removeAll()
                entry.webView.stopLoading()
                entry.webView.navigationDelegate = nil
                entry.webView.uiDelegate = nil
                entry.webView.removeFromSuperview()
                if self.presentedTabId == tabId {
                    self.presentedTabId = nil
                    self.presentedSheet?.dismiss(animated: true)
                    self.presentedSheet = nil
                }
            }
            self.tabOrder.removeAll { $0 == tabId }
            if self.activeTabId == tabId {
                self.activeTabId = self.tabOrder.last
            }
            self.scheduleTabsChanged()
            completion()
        }
    }

    func navigate(
        tabId: String,
        nav: String,
        url: String?,
        completion: @escaping (Result<Void, Error>) -> Void
    ) {
        onMain {
            guard let entry = self.tabs[tabId] else {
                completion(.failure(NSError(domain: "ShuviXBrowser", code: 404, userInfo: [NSLocalizedDescriptionKey: "No browser tab \"\(tabId)\""])))
                return
            }
            entry.crashed = false
            switch nav {
            case "goto":
                guard let raw = url, let parsed = URL(string: raw) else {
                    completion(.failure(NSError(domain: "ShuviXBrowser", code: 400, userInfo: [NSLocalizedDescriptionKey: "Invalid URL"])))
                    return
                }
                entry.url = raw
                entry.webView.load(URLRequest(url: parsed))
            case "back":
                if entry.webView.canGoBack { entry.webView.goBack() }
            case "forward":
                if entry.webView.canGoForward { entry.webView.goForward() }
            case "reload":
                if entry.webView.url != nil {
                    entry.webView.reload()
                } else if let parsed = URL(string: entry.url), !entry.url.isEmpty {
                    entry.webView.load(URLRequest(url: parsed))
                }
            case "stop":
                entry.webView.stopLoading()
            default:
                completion(.failure(NSError(domain: "ShuviXBrowser", code: 400, userInfo: [NSLocalizedDescriptionKey: "Unknown nav action: \(nav)"])))
                return
            }
            self.scheduleTabsChanged()
            completion(.success(()))
        }
    }

    func evaluate(
        tabId: String,
        expression: String,
        world: String,
        completion: @escaping (Result<String, Error>) -> Void
    ) {
        onMain {
            guard let entry = self.tabs[tabId] else {
                completion(.failure(NSError(domain: "ShuviXBrowser", code: 404, userInfo: [NSLocalizedDescriptionKey: "No browser tab \"\(tabId)\""])))
                return
            }
            if entry.crashed {
                completion(.failure(NSError(domain: "ShuviXBrowser", code: 500, userInfo: [NSLocalizedDescriptionKey: "Browser tab crashed"])))
                return
            }
            let contentWorld: WKContentWorld = (world == "page") ? .page : .defaultClient
            let body = "const __shuvixVal = await (async () => (\n\(expression)\n))();\nreturn JSON.stringify(__shuvixVal === undefined ? null : __shuvixVal);"
            entry.webView.callAsyncJavaScript(body, arguments: [:], in: nil, in: contentWorld) { result in
                switch result {
                case .success(let value):
                    if let str = value as? String {
                        completion(.success(str))
                    } else if value == nil {
                        completion(.success("null"))
                    } else if JSONSerialization.isValidJSONObject(value as Any),
                              let data = try? JSONSerialization.data(withJSONObject: value as Any),
                              let json = String(data: data, encoding: .utf8) {
                        completion(.success(json))
                    } else {
                        completion(.success("null"))
                    }
                case .failure(let error):
                    completion(.failure(error))
                }
            }
        }
    }

    func screenshot(
        tabId: String,
        width: Double?,
        clip: CGRect?,
        completion: @escaping (Result<String, Error>) -> Void
    ) {
        onMain {
            guard let entry = self.tabs[tabId] else {
                completion(.failure(NSError(domain: "ShuviXBrowser", code: 404, userInfo: [NSLocalizedDescriptionKey: "No browser tab \"\(tabId)\""])))
                return
            }
            let config = WKSnapshotConfiguration()
            config.afterScreenUpdates = (self.presentedTabId == tabId)
            if let clip, !clip.isEmpty {
                config.rect = clip
            }
            if let width, width > 0 {
                config.snapshotWidth = NSNumber(value: width)
            }
            entry.webView.takeSnapshot(with: config) { image, error in
                if let error {
                    completion(.failure(error))
                    return
                }
                guard let image, let png = image.pngData() else {
                    completion(.failure(NSError(domain: "ShuviXBrowser", code: 500, userInfo: [NSLocalizedDescriptionKey: "Failed to encode screenshot"])))
                    return
                }
                completion(.success(png.base64EncodedString()))
            }
        }
    }

    func printToPdf(
        tabId: String,
        completion: @escaping (Result<String, Error>) -> Void
    ) {
        onMain {
            guard let entry = self.tabs[tabId] else {
                completion(.failure(NSError(domain: "ShuviXBrowser", code: 404, userInfo: [NSLocalizedDescriptionKey: "No browser tab \"\(tabId)\""])))
                return
            }
            let config = WKPDFConfiguration()
            entry.webView.createPDF(configuration: config) { result in
                switch result {
                case .success(let data):
                    completion(.success(data.base64EncodedString()))
                case .failure(let error):
                    completion(.failure(error))
                }
            }
        }
    }

    func presentTab(tabId: String, completion: @escaping (Result<Void, Error>) -> Void) {
        onMain {
            guard let entry = self.tabs[tabId] else {
                completion(.failure(NSError(domain: "ShuviXBrowser", code: 404, userInfo: [NSLocalizedDescriptionKey: "No browser tab \"\(tabId)\""])))
                return
            }
            self.activeTabId = tabId
            if entry.crashed {
                self.attemptRecovery(for: entry)
            }
            if let sheet = self.presentedSheet, sheet.presentingViewController != nil {
                if let oldId = self.presentedTabId, oldId != tabId, let old = self.tabs[oldId] {
                    self.parkInStaging(old)
                }
                self.presentedTabId = tabId
                sheet.mount(tab: entry)
                self.scheduleTabsChanged()
                completion(.success(()))
                return
            }
            guard let hostVC = self.currentHostVC() else {
                completion(.failure(NSError(domain: "ShuviXBrowser", code: 500, userInfo: [NSLocalizedDescriptionKey: "No active view controller"])))
                return
            }
            let sheet = ShuviXBrowserSheetViewController(
                tabId: tabId,
                onNavigate: { [weak self] tid, target in
                    self?.navigate(tabId: tid, nav: "goto", url: target) { _ in }
                },
                onBack: { [weak self] tid in
                    self?.navigate(tabId: tid, nav: "back", url: nil) { _ in }
                },
                onForward: { [weak self] tid in
                    self?.navigate(tabId: tid, nav: "forward", url: nil) { _ in }
                },
                onReloadOrStop: { [weak self] tid in
                    guard let self, let e = self.tabs[tid] else { return }
                    self.navigate(tabId: tid, nav: e.loading ? "stop" : "reload", url: nil) { _ in }
                },
                onDismiss: { [weak self] tid in
                    guard let self else { return }
                    if let e = self.tabs[tid] {
                        self.parkInStaging(e)
                    }
                    self.presentedTabId = nil
                    self.presentedSheet = nil
                    self.scheduleTabsChanged()
                }
            )
            sheet.modalPresentationStyle = .fullScreen
            sheet.mount(tab: entry)
            self.presentedSheet = sheet
            self.presentedTabId = tabId
            hostVC.present(sheet, animated: true) {
                self.scheduleTabsChanged()
                completion(.success(()))
            }
        }
    }

    func dismissBrowser(completion: @escaping () -> Void) {
        onMain {
            guard let sheet = self.presentedSheet else {
                completion()
                return
            }
            sheet.dismiss(animated: true) {
                completion()
            }
        }
    }

    func followRedirect(url: String, completion: @escaping (String?) -> Void) {
        guard let targetUrl = URL(string: url) else {
            completion(nil)
            return
        }
        onMain {
            WKWebsiteDataStore.default().httpCookieStore.getAllCookies { cookies in
                let matching = cookies.filter { cookie in
                    guard let host = targetUrl.host?.lowercased() else { return false }
                    let domain = cookie.domain.lowercased()
                    if domain.hasPrefix(".") {
                        return host == String(domain.dropFirst()) || host.hasSuffix(domain)
                    }
                    return host == domain
                }
                var req = URLRequest(url: targetUrl, timeoutInterval: 3.0)
                req.httpMethod = "GET"
                let headers = HTTPCookie.requestHeaderFields(with: matching)
                for (k, v) in headers {
                    req.setValue(v, forHTTPHeaderField: k)
                }
                let delegate = SingleHopRedirectDelegate()
                let config = URLSessionConfiguration.ephemeral
                config.timeoutIntervalForRequest = 3.0
                config.timeoutIntervalForResource = 3.0
                let session = URLSession(configuration: config, delegate: delegate, delegateQueue: nil)
                let task = session.dataTask(with: req) { _, _, _ in
                    let resolved = delegate.redirectUrl
                    session.invalidateAndCancel()
                    completion(resolved)
                }
                task.resume()
            }
        }
    }

    func listSiteData(completion: @escaping ([[String: Any]]) -> Void) {
        onMain {
            let types = WKWebsiteDataStore.allWebsiteDataTypes()
            WKWebsiteDataStore.default().fetchDataRecords(ofTypes: types) { records in
                let items: [[String: Any]] = records.map { rec in
                    [
                        "site": rec.displayName,
                        "origins": [rec.displayName],
                        "cookieCount": rec.dataTypes.contains(WKWebsiteDataTypeCookies) ? 1 : 0,
                        "storageBytes": 0
                    ]
                }
                completion(items)
            }
        }
    }

    func clearAllData(completion: @escaping () -> Void) {
        onMain {
            let types = WKWebsiteDataStore.allWebsiteDataTypes()
            WKWebsiteDataStore.default().removeData(ofTypes: types, modifiedSince: .distantPast) {
                completion()
            }
        }
    }

    // MARK: - WKNavigationDelegate

    func webView(_ webView: WKWebView, didCommit navigation: WKNavigation!) {
        for entry in tabs.values where entry.webView === webView {
            entry.crashed = false
            if let currentUrl = webView.url?.absoluteString {
                entry.url = currentUrl
                emitNavigationCommitted(entry: entry, url: currentUrl, sameDocument: false)
            }
            syncSheetIfPresented(for: entry)
            scheduleTabsChanged()
            break
        }
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        for entry in tabs.values where entry.webView === webView {
            if let title = webView.title, !title.isEmpty {
                entry.title = title
                emitTitleChanged(entry: entry, title: title)
            }
            syncSheetIfPresented(for: entry)
            scheduleTabsChanged()
            break
        }
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        for entry in tabs.values where entry.webView === webView {
            entry.crashed = true
            entry.loading = false
            // 前台可见页立即尝试自动重载（受冷却期保护），避免白屏；后台页留待下次访问时按需恢复
            if presentedTabId == entry.id {
                attemptRecovery(for: entry)
            } else {
                syncSheetIfPresented(for: entry)
                scheduleTabsChanged()
            }
            break
        }
    }

    // MARK: - WKUIDelegate

    func webView(
        _ webView: WKWebView,
        createWebViewWith configuration: WKWebViewConfiguration,
        for navigationAction: WKNavigationAction,
        windowFeatures: WKWindowFeatures
    ) -> WKWebView? {
        if navigationAction.targetFrame == nil, let url = navigationAction.request.url {
            webView.load(URLRequest(url: url))
        }
        return nil
    }

    func webView(
        _ webView: WKWebView,
        runJavaScriptAlertPanelWithMessage message: String,
        initiatedByFrame frame: WKFrameInfo,
        completionHandler: @escaping () -> Void
    ) {
        // 后台 Agent 标签页自动放行，防止阻塞自动化流程；前台可见页才弹窗
        guard let sheet = presentedSheet, let tid = presentedTabId, tabs[tid]?.webView === webView else {
            completionHandler()
            return
        }
        let alert = UIAlertController(title: nil, message: message, preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: "好", style: .default) { _ in completionHandler() })
        sheet.present(alert, animated: true)
    }

    func webView(
        _ webView: WKWebView,
        runJavaScriptConfirmPanelWithMessage message: String,
        initiatedByFrame frame: WKFrameInfo,
        completionHandler: @escaping (Bool) -> Void
    ) {
        guard let sheet = presentedSheet, let tid = presentedTabId, tabs[tid]?.webView === webView else {
            completionHandler(true)
            return
        }
        let alert = UIAlertController(title: nil, message: message, preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: "取消", style: .cancel) { _ in completionHandler(false) })
        alert.addAction(UIAlertAction(title: "确定", style: .default) { _ in completionHandler(true) })
        sheet.present(alert, animated: true)
    }
}

@objc(ShuviXBrowserPlugin)
public class ShuviXBrowserPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "ShuviXBrowserPlugin"
    public let jsName = "ShuviXBrowser"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "configure", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "listTabs", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "createTab", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "closeTab", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "navigate", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "recoverTab", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "evaluate", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "screenshot", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "printToPdf", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "presentTab", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "dismissBrowser", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "followRedirect", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "listSiteData", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "clearAllData", returnType: CAPPluginReturnPromise)
    ]

    override public func load() {
        ShuviXBrowserCore.shared.attach(plugin: self, viewController: bridge?.viewController)
    }

    @objc func configure(_ call: CAPPluginCall) {
        ShuviXBrowserCore.shared.configure(
            telemetryScript: call.getString("telemetryScript"),
            desktopUserAgent: call.getString("desktopUserAgent")
        )
        call.resolve(["ok": true])
    }

    @objc func listTabs(_ call: CAPPluginCall) {
        ShuviXBrowserCore.shared.listTabs { tabs in
            call.resolve(["tabs": tabs])
        }
    }

    @objc func createTab(_ call: CAPPluginCall) {
        let url = call.getString("url")
        let opener = call.getString("openerSessionId")
        let foreground = call.getBool("foreground") ?? false
        let userAgent = call.getString("userAgent")
        ShuviXBrowserCore.shared.createTab(
            url: url,
            openerSessionId: opener,
            foreground: foreground,
            userAgentMode: userAgent
        ) { tab in
            call.resolve(["tab": tab])
        }
    }

    @objc func recoverTab(_ call: CAPPluginCall) {
        guard let tabId = call.getString("tabId"), !tabId.isEmpty else {
            call.reject("tabId is required")
            return
        }
        ShuviXBrowserCore.shared.recoverTab(tabId: tabId) { recovered in
            call.resolve(["recovered": recovered])
        }
    }

    @objc func closeTab(_ call: CAPPluginCall) {
        guard let tabId = call.getString("tabId"), !tabId.isEmpty else {
            call.reject("tabId is required")
            return
        }
        ShuviXBrowserCore.shared.closeTab(tabId: tabId) {
            call.resolve(["ok": true])
        }
    }

    @objc func navigate(_ call: CAPPluginCall) {
        guard let tabId = call.getString("tabId"), !tabId.isEmpty else {
            call.reject("tabId is required")
            return
        }
        let nav = call.getString("nav") ?? "goto"
        let url = call.getString("url")
        ShuviXBrowserCore.shared.navigate(tabId: tabId, nav: nav, url: url) { result in
            switch result {
            case .success:
                call.resolve(["ok": true])
            case .failure(let err):
                call.reject(err.localizedDescription)
            }
        }
    }

    @objc func evaluate(_ call: CAPPluginCall) {
        guard let tabId = call.getString("tabId"), !tabId.isEmpty else {
            call.reject("tabId is required")
            return
        }
        guard let expression = call.getString("expression") else {
            call.reject("expression is required")
            return
        }
        let world = call.getString("world") ?? "isolated"
        ShuviXBrowserCore.shared.evaluate(tabId: tabId, expression: expression, world: world) { result in
            switch result {
            case .success(let json):
                call.resolve(["json": json])
            case .failure(let err):
                call.reject(err.localizedDescription)
            }
        }
    }

    @objc func screenshot(_ call: CAPPluginCall) {
        guard let tabId = call.getString("tabId"), !tabId.isEmpty else {
            call.reject("tabId is required")
            return
        }
        let width = call.getDouble("width")
        var clip: CGRect?
        if let rectObj = call.getObject("clip"),
           let x = rectObj["x"] as? Double,
           let y = rectObj["y"] as? Double,
           let w = rectObj["width"] as? Double,
           let h = rectObj["height"] as? Double {
            clip = CGRect(x: x, y: y, width: w, height: h)
        }
        ShuviXBrowserCore.shared.screenshot(tabId: tabId, width: width, clip: clip) { result in
            switch result {
            case .success(let data):
                call.resolve(["data": data, "mimeType": "image/png"])
            case .failure(let err):
                call.reject(err.localizedDescription)
            }
        }
    }

    @objc func printToPdf(_ call: CAPPluginCall) {
        guard let tabId = call.getString("tabId"), !tabId.isEmpty else {
            call.reject("tabId is required")
            return
        }
        ShuviXBrowserCore.shared.printToPdf(tabId: tabId) { result in
            switch result {
            case .success(let data):
                call.resolve(["data": data])
            case .failure(let err):
                call.reject(err.localizedDescription)
            }
        }
    }

    @objc func presentTab(_ call: CAPPluginCall) {
        guard let tabId = call.getString("tabId"), !tabId.isEmpty else {
            call.reject("tabId is required")
            return
        }
        ShuviXBrowserCore.shared.presentTab(tabId: tabId) { result in
            switch result {
            case .success:
                call.resolve(["ok": true])
            case .failure(let err):
                call.reject(err.localizedDescription)
            }
        }
    }

    @objc func dismissBrowser(_ call: CAPPluginCall) {
        ShuviXBrowserCore.shared.dismissBrowser {
            call.resolve(["ok": true])
        }
    }

    @objc func followRedirect(_ call: CAPPluginCall) {
        guard let url = call.getString("url"), !url.isEmpty else {
            call.resolve([:])
            return
        }
        ShuviXBrowserCore.shared.followRedirect(url: url) { target in
            if let target {
                call.resolve(["url": target])
            } else {
                call.resolve([:])
            }
        }
    }

    @objc func listSiteData(_ call: CAPPluginCall) {
        ShuviXBrowserCore.shared.listSiteData { sites in
            call.resolve(["sites": sites])
        }
    }

    @objc func clearAllData(_ call: CAPPluginCall) {
        ShuviXBrowserCore.shared.clearAllData {
            call.resolve(["ok": true])
        }
    }
}
