import Capacitor
import WebKit
import XCTest
@testable import App

@MainActor
final class ShuviXReloadTests: XCTestCase {
    private enum ReloadFailure: Error, CustomStringConvertible {
        case missingSceneController
        case missingWebView
        case unexpectedResponse(String)
        case timeout(String)

        var description: String {
            switch self {
            case .missingSceneController:
                return "No existing ShuviXViewController found in UIApplication.connectedScenes"
            case .missingWebView:
                return "The existing ShuviXViewController has no webView"
            case .unexpectedResponse(let detail):
                return detail
            case .timeout(let detail):
                return detail
            }
        }
    }

    private let pollInterval: UInt64 = 75_000_000
    private let pollTimeout: TimeInterval = 25

    func testReloadPreservesDurableSettingsAndNewHostCanWrite() async throws {
        guard let controller = existingSceneController() else {
            throw ReloadFailure.missingSceneController
        }
        guard let webView = controller.webView else {
            throw ReloadFailure.missingWebView
        }

        try await waitForHostReady(webView)

        let id = UUID().uuidString
        let key = "test.wkwebview.reload.\(id)"
        let before = "before-\(id)"
        let after = "after-\(id)"
        try await setSetting(key: key, value: before, webView: webView)
        let initialValue = try await getSetting(key: key, webView: webView)
        XCTAssertEqual(initialValue, before)

        guard let oldMarker = try await webView.evaluateJavaScript(
            "window.__reloadProbe = crypto.randomUUID(); window.__reloadProbe"
        ) as? String, !oldMarker.isEmpty else {
            throw ReloadFailure.unexpectedResponse("Could not install the old-document reload marker")
        }

        controller.webView?.reload()
        try await waitForReloadedHost(webView, oldMarker: oldMarker)

        let valueAfterReload = try await getSetting(key: key, webView: webView)
        XCTAssertEqual(valueAfterReload, before)

        try await setSetting(key: key, value: after, webView: webView)
        let valueAfterSecondWrite = try await getSetting(key: key, webView: webView)
        XCTAssertEqual(valueAfterSecondWrite, after)
    }

    private func existingSceneController() -> ShuviXViewController? {
        for case let scene as UIWindowScene in UIApplication.shared.connectedScenes {
            for window in scene.windows {
                if let controller = window.rootViewController as? ShuviXViewController {
                    return controller
                }
            }
        }
        return nil
    }

    private var hostReadyExpression: String {
        "Boolean(window.api && window.api.settings && window.Capacitor && " +
            "typeof window.Capacitor.isNativePlatform === 'function' && " +
            "window.Capacitor.isNativePlatform())"
    }

    private func waitForHostReady(_ webView: WKWebView) async throws {
        _ = try await poll(
            hostReadyExpression,
            webView: webView,
            description: "initial window.api/settings/native host readiness"
        ) { value in
            (value as? NSNumber)?.boolValue == true
        }
    }

    private func waitForReloadedHost(_ webView: WKWebView, oldMarker: String) async throws {
        let probe = """
        ({
            marker: window.__reloadProbe ?? null,
            ready: \(hostReadyExpression)
        })
        """
        _ = try await poll(
            probe,
            webView: webView,
            description: "reload marker replacement and new window.api readiness"
        ) { value in
            guard let state = value as? [String: Any],
                  (state["ready"] as? NSNumber)?.boolValue == true else {
                return false
            }
            guard let marker = state["marker"] as? String else {
                // null/undefined means the old document is definitely gone.
                return true
            }
            return marker != oldMarker
        }
    }

    private func setSetting(key: String, value: String, webView: WKWebView) async throws {
        let result = try await webView.callAsyncJavaScript(
            "return await window.api.settings.set({ key: key, value: value });",
            arguments: ["key": key, "value": value],
            contentWorld: .page
        )
        guard let response = result as? [String: Any],
              (response["success"] as? NSNumber)?.boolValue == true else {
            throw ReloadFailure.unexpectedResponse(
                "settings.set did not return { success: true }: \(String(describing: result))"
            )
        }
    }

    private func getSetting(key: String, webView: WKWebView) async throws -> String? {
        let result = try await webView.callAsyncJavaScript(
            "return await window.api.settings.get(key);",
            arguments: ["key": key],
            contentWorld: .page
        )
        if result == nil || result is NSNull { return nil }
        guard let value = result as? String else {
            throw ReloadFailure.unexpectedResponse(
                "settings.get returned a non-string value: \(String(describing: result))"
            )
        }
        return value
    }

    private func poll(
        _ expression: String,
        webView: WKWebView,
        description: String,
        until predicate: (Any?) -> Bool
    ) async throws -> Any? {
        let deadline = Date().addingTimeInterval(pollTimeout)
        var lastValue: Any?
        var lastError: Error?

        while Date() < deadline {
            do {
                let value = try await webView.evaluateJavaScript(expression)
                lastValue = value
                lastError = nil
                if predicate(value) { return value }
            } catch {
                // WKWebView briefly rejects evaluation while its document is being replaced.
                lastError = error
            }
            try await Task.sleep(nanoseconds: pollInterval)
        }

        let diagnostics = await pageDiagnostics(webView)
        throw ReloadFailure.timeout(
            "Timed out after \(Int(pollTimeout))s waiting for \(description). " +
                "lastValue=\(String(describing: lastValue)); " +
                "lastError=\(lastError?.localizedDescription ?? "none"); \(diagnostics)"
        )
    }

    private func pageDiagnostics(_ webView: WKWebView) async -> String {
        let expression = """
        ({
            readyState: document.readyState,
            href: location.href,
            bodyText: document.body ? document.body.innerText : '',
            preText: Array.from(document.querySelectorAll('pre')).map((node) => node.textContent || '')
        })
        """
        do {
            let value = try await webView.evaluateJavaScript(expression)
            let text = String(describing: value)
            return "diagnostics=\(text.prefix(8_000))"
        } catch {
            return "diagnostics unavailable: \(error.localizedDescription)"
        }
    }
}
