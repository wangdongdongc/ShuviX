import AVFoundation
import Capacitor
import Foundation
import UIKit
import UserNotifications
import WebKit

/// 自用本地后台保活 + 本地通知 + WebContent 崩溃重载的宿主核心。
/// 所有可变状态在主线程访问（锁与队列调度统一收口到 `onMain`）。
final class ShuviXBackgroundCore: NSObject, UNUserNotificationCenterDelegate {
    static let shared = ShuviXBackgroundCore()

    private static let busySessionsKey = "shuvix.bg.busySessions"
    private static let recoveryTargetsKey = "shuvix.bg.recoveryTargets"
    private static let autoResumeAttemptsKey = "shuvix.bg.autoResumeAttempts"
    private static let reloadAttemptsKey = "shuvix.bg.webContentReloadAttempts"
    private static let pendingOpenSessionKey = "shuvix.bg.pendingOpenSession"

    private weak var plugin: ShuviXBackgroundPlugin?
    private weak var attachedWebView: WKWebView?
    private var wantedKeepAlive = false
    private let audioQueue = DispatchQueue(label: "shuvix.background.audio", qos: .userInitiated)
    private let audioStateLock = NSLock()
    private var audioWanted = false
    private var audioPlayer: AVAudioPlayer?
    private var audioSessionActiveByUs = false
    private var audioPlayingCached = false
    private var rollingTimer: DispatchSourceTimer?
    private var rollingInFlight = 0
    private var installedDelegateClasses = Set<ObjectIdentifier>()
    private var observersInstalled = false

    override private init() {
        super.init()
    }

    private func onMain(_ block: @escaping () -> Void) {
        if Thread.isMainThread {
            block()
        } else {
            DispatchQueue.main.async(execute: block)
        }
    }

    func attach(plugin: ShuviXBackgroundPlugin, webView: WKWebView?) {
        onMain {
            self.plugin = plugin
            if let webView {
                self.attachedWebView = webView
            }
            UNUserNotificationCenter.current().delegate = self
            self.installObserversIfNeeded()
            self.installWebContentTerminationHookIfNeeded()
            if self.wantedKeepAlive {
                self.applyAntiThrottlingPreferences()
                self.startAudioLoopIfNeeded()
                self.startRollingBridgeIfNeeded()
            }
        }
    }

    private func currentWebView() -> WKWebView? {
        if let attached = attachedWebView { return attached }
        for scene in UIApplication.shared.connectedScenes.compactMap({ $0 as? UIWindowScene }) {
            for window in scene.windows {
                if let vc = window.rootViewController as? ShuviXViewController, let wv = vc.webView {
                    self.attachedWebView = wv
                    return wv
                }
            }
        }
        return nil
    }

    private func installObserversIfNeeded() {
        guard !observersInstalled else { return }
        observersInstalled = true
        let nc = NotificationCenter.default
        let lifecycleNames: [NSNotification.Name] = [
            UIApplication.willEnterForegroundNotification,
            UIApplication.didBecomeActiveNotification,
            UIApplication.willResignActiveNotification,
            UIApplication.didEnterBackgroundNotification
        ]
        for name in lifecycleNames {
            nc.addObserver(forName: name, object: nil, queue: .main) { [weak self] note in
                guard let self else { return }
                if note.name == UIApplication.didBecomeActiveNotification {
                    self.notifyAppActive(true)
                    self.resumeAudioIfNeeded()
                    self.applyAntiThrottlingPreferences()
                } else if note.name == UIApplication.willResignActiveNotification {
                    self.notifyAppActive(false)
                } else if self.wantedKeepAlive {
                    self.resumeAudioIfNeeded()
                    self.applyAntiThrottlingPreferences()
                }
            }
        }
        nc.addObserver(
            forName: AVAudioSession.interruptionNotification,
            object: AVAudioSession.sharedInstance(),
            queue: .main
        ) { [weak self] note in
            guard let self, self.wantedKeepAlive else { return }
            let typeRaw = (note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt) ?? 0
            if typeRaw == AVAudioSession.InterruptionType.ended.rawValue {
                self.resumeAudioIfNeeded()
            }
        }
        nc.addObserver(
            forName: AVAudioSession.mediaServicesWereResetNotification,
            object: AVAudioSession.sharedInstance(),
            queue: .main
        ) { [weak self] _ in
            guard let self else { return }
            self.audioQueue.async {
                self.audioPlayer = nil
                self.audioSessionActiveByUs = false
                self.syncAudioSessionOnQueue()
            }
        }
    }

    private func notifyAppActive(_ active: Bool) {
        plugin?.notifyListeners("appActiveChanged", data: ["active": active])
    }

    // MARK: - Background keepalive

    func setKeepAlive(enabled: Bool) {
        onMain {
            self.wantedKeepAlive = enabled
            if enabled {
                self.applyAntiThrottlingPreferences()
                self.requestAudioWanted(true)
                self.startRollingBridgeIfNeeded()
            } else {
                self.stopRollingBridge()
                self.requestAudioWanted(false)
            }
        }
    }

    func isKeepAliveActive() -> Bool {
        audioStateLock.lock()
        let playing = audioPlayingCached
        audioStateLock.unlock()
        return wantedKeepAlive && playing
    }

    var isAudioPlayingForDiagnostics: Bool {
        audioStateLock.lock()
        let playing = audioPlayingCached
        audioStateLock.unlock()
        return playing
    }

    private func onMainSync<T>(_ block: () -> T) -> T {
        if Thread.isMainThread {
            return block()
        }
        return DispatchQueue.main.sync(execute: block)
    }

    private func requestAudioWanted(_ wanted: Bool) {
        audioStateLock.lock()
        audioWanted = wanted
        audioStateLock.unlock()
        audioQueue.async { [weak self] in
            self?.syncAudioSessionOnQueue()
        }
    }

    private func resumeAudioIfNeeded() {
        guard wantedKeepAlive else { return }
        audioQueue.async { [weak self] in
            self?.syncAudioSessionOnQueue()
        }
    }

    private func startAudioLoopIfNeeded() {
        requestAudioWanted(wantedKeepAlive)
    }

    /// Runs exclusively on `audioQueue`; performs potentially blocking AVAudioSession calls off main thread.
    private func syncAudioSessionOnQueue() {
        dispatchPrecondition(condition: .onQueue(audioQueue))
        audioStateLock.lock()
        let wanted = audioWanted
        audioStateLock.unlock()

        if !wanted {
            audioPlayer?.stop()
            audioPlayer = nil
            if audioSessionActiveByUs {
                try? AVAudioSession.sharedInstance().setActive(false, options: [.notifyOthersOnDeactivation])
                audioSessionActiveByUs = false
            }
            audioStateLock.lock()
            audioPlayingCached = false
            audioStateLock.unlock()
            return
        }

        let wavURL = FileManager.default.temporaryDirectory.appendingPathComponent("shuvix-bg-silence.wav")
        if !FileManager.default.fileExists(atPath: wavURL.path) {
            try? makeSilentWavData().write(to: wavURL)
        }
        do {
            let session = AVAudioSession.sharedInstance()
            if session.category != .playback {
                try session.setCategory(.playback, mode: .default, options: [.mixWithOthers])
            }
            if !audioSessionActiveByUs {
                try session.setActive(true)
                audioSessionActiveByUs = true
            }
            if audioPlayer == nil {
                let player = try AVAudioPlayer(contentsOf: wavURL)
                player.numberOfLoops = -1
                player.volume = 1.0
                player.prepareToPlay()
                audioPlayer = player
            }
            let wasPlaying = audioPlayer?.isPlaying ?? false
            let ok = wasPlaying || (audioPlayer?.play() ?? false)
            if !ok {
                NSLog("[ShuviXBackground] AVAudioPlayer.play returned false")
            }
            audioStateLock.lock()
            audioPlayingCached = ok
            audioStateLock.unlock()
        } catch {
            audioSessionActiveByUs = false
            audioStateLock.lock()
            audioPlayingCached = false
            audioStateLock.unlock()
            NSLog("[ShuviXBackground] start audio loop failed: \(error.localizedDescription)")
        }
    }

    private func makeSilentWavData(seconds: Int = 2, sampleRate: Int32 = 16000) -> Data {
        let sampleCount = Int(sampleRate) * seconds
        let dataBytes = sampleCount * 2
        var data = Data(capacity: 44 + dataBytes)
        func appendAscii(_ s: String) { data.append(contentsOf: Array(s.utf8)) }
        func appendU32(_ v: UInt32) { var le = v.littleEndian; data.append(Data(bytes: &le, count: 4)) }
        func appendU16(_ v: UInt16) { var le = v.littleEndian; data.append(Data(bytes: &le, count: 2)) }
        appendAscii("RIFF")
        appendU32(UInt32(36 + dataBytes))
        appendAscii("WAVE")
        appendAscii("fmt ")
        appendU32(16)
        appendU16(1)
        appendU16(1)
        appendU32(UInt32(sampleRate))
        appendU32(UInt32(sampleRate * 2))
        appendU16(2)
        appendU16(16)
        appendAscii("data")
        appendU32(UInt32(dataBytes))
        data.append(Data(count: dataBytes))
        return data
    }

    private func applyAntiThrottlingPreferences() {
        guard let prefs = currentWebView()?.configuration.preferences else { return }
        _ = invokeBoolPref(prefs, selectorName: "_setHiddenPageDOMTimerThrottlingEnabled:", value: false)
        _ = invokeBoolPref(prefs, selectorName: "_setHiddenPageDOMTimerThrottlingAutoIncreases:", value: false)
        _ = invokeBoolPref(prefs, selectorName: "_setPageVisibilityBasedProcessSuppressionEnabled:", value: false)
    }

    private func invokeBoolPref(_ prefs: WKPreferences, selectorName: String, value: Bool) -> Bool {
        let sel = NSSelectorFromString(selectorName)
        guard let method = class_getInstanceMethod(type(of: prefs), sel) else { return false }
        typealias Setter = @convention(c) (AnyObject, Selector, Bool) -> Void
        unsafeBitCast(method_getImplementation(method), to: Setter.self)(prefs, sel, value)
        return true
    }

    private func startRollingBridgeIfNeeded() {
        if rollingTimer != nil { return }
        let timer = DispatchSource.makeTimerSource(queue: .main)
        timer.schedule(deadline: .now() + 0.3, repeating: 4.0, leeway: .milliseconds(100))
        timer.setEventHandler { [weak self] in
            self?.issueRollingBridgePromise()
        }
        rollingTimer = timer
        timer.resume()
    }

    private func issueRollingBridgePromise() {
        guard wantedKeepAlive, rollingInFlight < 8, let wv = currentWebView() else { return }
        rollingInFlight += 1
        Task { @MainActor [weak self, weak wv] in
            _ = wv
            if let strongWv = wv {
                _ = try? await strongWv.callAsyncJavaScript(
                    "return await new Promise(r => setTimeout(() => r('done'), 8000));",
                    arguments: [:],
                    in: nil,
                    contentWorld: .page
                )
            }
            guard let self else { return }
            self.rollingInFlight = max(0, self.rollingInFlight - 1)
        }
    }

    private func stopRollingBridge() {
        rollingTimer?.cancel()
        rollingTimer = nil
    }

    // MARK: - WebContent crash recovery

    private func installWebContentTerminationHookIfNeeded() {
        guard let delegate = currentWebView()?.navigationDelegate else { return }
        let cls: AnyClass = type(of: delegate)
        let key = ObjectIdentifier(cls)
        guard !installedDelegateClasses.contains(key) else { return }
        installedDelegateClasses.insert(key)

        let sel = NSSelectorFromString("webViewWebContentProcessDidTerminate:")
        let existingMethod = class_getInstanceMethod(cls, sel)
        let origImp = existingMethod.map { method_getImplementation($0) }
        let origTypes = existingMethod.map { method_getTypeEncoding($0) }

        let block: @convention(block) (AnyObject, WKWebView) -> Void = { [weak self] target, wv in
            if let origImp {
                typealias OrigFn = @convention(c) (AnyObject, Selector, WKWebView) -> Void
                unsafeBitCast(origImp, to: OrigFn.self)(target, sel, wv)
            }
            self?.onMain { self?.handleWebContentTerminated(wv) }
        }
        let imp = imp_implementationWithBlock(block)
        let added: Bool
        if let origTypes {
            added = class_addMethod(cls, sel, imp, origTypes)
        } else {
            added = class_addMethod(cls, sel, imp, "v@:@")
        }
        if !added, let m = class_getInstanceMethod(cls, sel) {
            method_setImplementation(m, imp)
        }
        NSLog("[ShuviXBackground] installed WebContent termination hook on \(NSStringFromClass(cls))")
    }

    private func handleWebContentTerminated(_ webView: WKWebView) {
        NSLog("[ShuviXBackground] WebContent process terminated")
        let defaults = UserDefaults.standard
        let targets = defaults.stringArray(forKey: Self.busySessionsKey) ?? []
        if !targets.isEmpty {
            defaults.set(targets, forKey: Self.recoveryTargetsKey)
        }
        guard shouldAllowCircuitAttempt(key: Self.reloadAttemptsKey, maxAttempts: 4, windowSec: 300) else {
            NSLog("[ShuviXBackground] WebContent auto-reload circuit breaker tripped; skip reload")
            return
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.4) {
            NSLog("[ShuviXBackground] reloading WebView to recover host")
            webView.reload()
        }
    }

    func setBusySessions(_ sessionIds: [String]) {
        onMain {
            let clean = sessionIds.filter { !$0.isEmpty }
            UserDefaults.standard.set(clean, forKey: Self.busySessionsKey)
        }
    }

    func consumeRecoveryTargets() -> [String] {
        onMainSync {
            let defaults = UserDefaults.standard
            let list = defaults.stringArray(forKey: Self.recoveryTargetsKey) ?? []
            defaults.removeObject(forKey: Self.recoveryTargetsKey)
            return list
        }
    }

    func shouldAutoResume(sessionId: String, maxAttempts: Int, windowSec: Double) -> Bool {
        onMainSync {
            let defaults = UserDefaults.standard
            var all = (defaults.dictionary(forKey: Self.autoResumeAttemptsKey) as? [String: [Double]]) ?? [:]
            let now = Date().timeIntervalSince1970
            let recent = (all[sessionId] ?? []).filter { now - $0 < windowSec }
            if recent.count >= maxAttempts {
                all[sessionId] = recent
                defaults.set(all, forKey: Self.autoResumeAttemptsKey)
                return false
            }
            all[sessionId] = recent + [now]
            defaults.set(all, forKey: Self.autoResumeAttemptsKey)
            return true
        }
    }

    private func shouldAllowCircuitAttempt(key: String, maxAttempts: Int, windowSec: Double) -> Bool {
        let defaults = UserDefaults.standard
        let now = Date().timeIntervalSince1970
        let recent = (defaults.array(forKey: key) as? [Double] ?? []).filter { now - $0 < windowSec }
        if recent.count >= maxAttempts {
            defaults.set(recent, forKey: key)
            return false
        }
        defaults.set(recent + [now], forKey: key)
        return true
    }

    // MARK: - Local notifications

    func requestNotificationPermission(completion: @escaping (Bool) -> Void) {
        UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound]) { granted, _ in
            completion(granted)
        }
    }

    func showNotification(id: String, title: String, body: String, sessionId: String, kind: String) {
        let center = UNUserNotificationCenter.current()
        center.removePendingNotificationRequests(withIdentifiers: [id])
        center.removeDeliveredNotifications(withIdentifiers: [id])
        let content = UNMutableNotificationContent()
        content.title = title
        content.body = body
        content.sound = .default
        content.threadIdentifier = sessionId
        content.userInfo = ["key": id, "sessionId": sessionId, "kind": kind]
        NSLog("[ShuviXBackground] showNotification request id=\(id) session=\(sessionId)")
        let request = UNNotificationRequest(identifier: id, content: content, trigger: nil)
        center.add(request) { error in
            if let error {
                NSLog("[ShuviXBackground] showNotification add ERROR id=\(id): \(error.localizedDescription)")
            } else {
                NSLog("[ShuviXBackground] showNotification add OK id=\(id)")
            }
        }
    }

    func dismissNotification(id: String) {
        let center = UNUserNotificationCenter.current()
        center.removePendingNotificationRequests(withIdentifiers: [id])
        center.removeDeliveredNotifications(withIdentifiers: [id])
    }

    func dismissSessionNotifications(sessionId: String) {
        let center = UNUserNotificationCenter.current()
        center.getPendingNotificationRequests { requests in
            let ids = requests.compactMap { req -> String? in
                let matches = (req.content.userInfo["sessionId"] as? String) == sessionId
                    || (req.content.threadIdentifier == sessionId && req.content.userInfo["key"] != nil)
                return matches ? req.identifier : nil
            }
            if !ids.isEmpty {
                center.removePendingNotificationRequests(withIdentifiers: ids)
            }
        }
        center.getDeliveredNotifications { notifications in
            let ids = notifications.compactMap { item -> String? in
                (item.request.content.userInfo["sessionId"] as? String) == sessionId ? item.request.identifier : nil
            }
            if !ids.isEmpty {
                center.removeDeliveredNotifications(withIdentifiers: ids)
            }
        }
    }

    func consumePendingOpenSession() -> String? {
        onMainSync {
            let defaults = UserDefaults.standard
            let value = defaults.string(forKey: Self.pendingOpenSessionKey)
            defaults.removeObject(forKey: Self.pendingOpenSessionKey)
            return value
        }
    }

    // MARK: - UNUserNotificationCenterDelegate

    func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        willPresent notification: UNNotification,
        withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void
    ) {
        completionHandler([.banner, .sound])
    }

    func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        didReceive response: UNNotificationResponse,
        withCompletionHandler completionHandler: @escaping () -> Void
    ) {
        let req = response.notification.request
        let content = req.content
        UNUserNotificationCenter.current().removeDeliveredNotifications(withIdentifiers: [req.identifier])
        if let sessionId = content.userInfo["sessionId"] as? String, !sessionId.isEmpty {
            let key = (content.userInfo["key"] as? String) ?? req.identifier
            UserDefaults.standard.set(sessionId, forKey: Self.pendingOpenSessionKey)
            onMain {
                self.plugin?.notifyListeners("notificationTapped", data: ["sessionId": sessionId, "key": key])
            }
        }
        completionHandler()
    }
}

@objc(ShuviXBackgroundPlugin)
public class ShuviXBackgroundPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "ShuviXBackgroundPlugin"
    public let jsName = "ShuviXBackground"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "setKeepAlive", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setBusySessions", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "requestNotificationPermission", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "showNotification", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "dismissNotification", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "dismissSessionNotifications", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "consumePendingOpenSession", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "isAppActive", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "consumeRecoveryTargets", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "shouldAutoResume", returnType: CAPPluginReturnPromise)
    ]

    public override func load() {
        super.load()
        ShuviXBackgroundCore.shared.attach(plugin: self, webView: bridge?.webView)
    }

    private func ensureAttached() {
        ShuviXBackgroundCore.shared.attach(plugin: self, webView: bridge?.webView)
    }

    @objc func setKeepAlive(_ call: CAPPluginCall) {
        ensureAttached()
        let enabled = call.getBool("enabled") ?? false
        ShuviXBackgroundCore.shared.setKeepAlive(enabled: enabled)
        call.resolve(["enabled": enabled, "active": ShuviXBackgroundCore.shared.isKeepAliveActive()])
    }

    @objc func setBusySessions(_ call: CAPPluginCall) {
        ensureAttached()
        let ids = (call.getArray("sessionIds", String.self) ?? []).compactMap { $0 }
        ShuviXBackgroundCore.shared.setBusySessions(ids)
        call.resolve(["ok": true])
    }

    @objc func requestNotificationPermission(_ call: CAPPluginCall) {
        ensureAttached()
        ShuviXBackgroundCore.shared.requestNotificationPermission { granted in
            call.resolve(["granted": granted])
        }
    }

    @objc func showNotification(_ call: CAPPluginCall) {
        ensureAttached()
        let id = call.getString("id") ?? UUID().uuidString
        let title = call.getString("title") ?? "ShuviX"
        let body = call.getString("body") ?? ""
        let sessionId = call.getString("sessionId") ?? ""
        let kind = call.getString("kind") ?? "done"
        ShuviXBackgroundCore.shared.showNotification(id: id, title: title, body: body, sessionId: sessionId, kind: kind)
        call.resolve(["id": id])
    }

    @objc func dismissNotification(_ call: CAPPluginCall) {
        ensureAttached()
        let id = call.getString("id") ?? ""
        ShuviXBackgroundCore.shared.dismissNotification(id: id)
        call.resolve(["ok": true])
    }

    @objc func dismissSessionNotifications(_ call: CAPPluginCall) {
        ensureAttached()
        let sessionId = call.getString("sessionId") ?? ""
        ShuviXBackgroundCore.shared.dismissSessionNotifications(sessionId: sessionId)
        call.resolve(["ok": true])
    }

    @objc func consumePendingOpenSession(_ call: CAPPluginCall) {
        ensureAttached()
        var out: [String: Any] = [:]
        if let sid = ShuviXBackgroundCore.shared.consumePendingOpenSession() {
            out["sessionId"] = sid
        }
        call.resolve(out)
    }

    @objc func isAppActive(_ call: CAPPluginCall) {
        ensureAttached()
        DispatchQueue.main.async {
            let active = UIApplication.shared.applicationState == .active
            call.resolve(["active": active])
        }
    }

    @objc func consumeRecoveryTargets(_ call: CAPPluginCall) {
        ensureAttached()
        call.resolve(["sessionIds": ShuviXBackgroundCore.shared.consumeRecoveryTargets()])
    }

    @objc func shouldAutoResume(_ call: CAPPluginCall) {
        ensureAttached()
        let sid = call.getString("sessionId") ?? ""
        let maxAttempts = call.getInt("maxAttempts") ?? 3
        let windowSec = call.getDouble("windowSec") ?? 300
        let allowed = sid.isEmpty ? false : ShuviXBackgroundCore.shared.shouldAutoResume(
            sessionId: sid,
            maxAttempts: maxAttempts,
            windowSec: windowSec
        )
        call.resolve(["allowed": allowed])
    }
}
