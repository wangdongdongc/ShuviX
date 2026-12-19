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

    func testReloadPreservesArchivedProjectAndNewHostReceivesProjectChanged() async throws {
        guard let controller = existingSceneController() else {
            throw ReloadFailure.missingSceneController
        }
        guard let webView = controller.webView else {
            throw ReloadFailure.missingWebView
        }

        try await waitForHostReady(webView)

        let unique = UUID().uuidString
        let path = "/tmp/shuvix-reload-\(unique)"
        let name = "Reload Project \(unique)"
        let systemPrompt = "reload prompt \(unique)"
        let restoredName = "Restored Project \(unique)"

        var createdProjectId: String?
        do {
            let created = try await createProject(
                path: path,
                name: name,
                systemPrompt: systemPrompt,
                webView: webView
            )
            let projectId = try requiredString(created, key: "id", context: "project.create")
            createdProjectId = projectId
            XCTAssertEqual(created["name"] as? String, name)
            XCTAssertEqual(created["path"] as? String, path)
            XCTAssertEqual(created["systemPrompt"] as? String, systemPrompt)
            XCTAssertEqual(numberValue(created["archivedAt"]), 0)

            try await updateProject(id: projectId, fields: ["archived": true], webView: webView)

            let activeBeforeReload = try await listProjects(archived: false, webView: webView)
            XCTAssertFalse(projectIDs(in: activeBeforeReload).contains(projectId))
            let archivedBeforeReload = try await listProjects(archived: true, webView: webView)
            XCTAssertTrue(projectIDs(in: archivedBeforeReload).contains(projectId))
            let archivedProjectValue = try await getProject(id: projectId, webView: webView)
            let archivedProject = try XCTUnwrap(archivedProjectValue)
            XCTAssertEqual(archivedProject["id"] as? String, projectId)
            XCTAssertEqual(archivedProject["name"] as? String, name)
            XCTAssertEqual(archivedProject["path"] as? String, path)
            XCTAssertEqual(archivedProject["systemPrompt"] as? String, systemPrompt)
            let archivedAtBeforeReload = numberValue(archivedProject["archivedAt"])
            XCTAssertGreaterThan(archivedAtBeforeReload, 0)

            guard let oldMarker = try await webView.evaluateJavaScript(
                "window.__reloadProbe = crypto.randomUUID(); window.__reloadProbe"
            ) as? String, !oldMarker.isEmpty else {
                throw ReloadFailure.unexpectedResponse(
                    "Could not install the old-document reload marker"
                )
            }

            controller.webView?.reload()
            try await waitForReloadedHost(webView, oldMarker: oldMarker)

            let activeAfterReload = try await listProjects(archived: false, webView: webView)
            XCTAssertFalse(projectIDs(in: activeAfterReload).contains(projectId))
            let archivedAfterReload = try await listProjects(archived: true, webView: webView)
            XCTAssertTrue(projectIDs(in: archivedAfterReload).contains(projectId))
            let projectAfterReloadValue = try await getProject(id: projectId, webView: webView)
            let projectAfterReload = try XCTUnwrap(projectAfterReloadValue)
            XCTAssertEqual(projectAfterReload["id"] as? String, projectId)
            XCTAssertEqual(projectAfterReload["name"] as? String, name)
            XCTAssertEqual(projectAfterReload["path"] as? String, path)
            XCTAssertEqual(projectAfterReload["systemPrompt"] as? String, systemPrompt)
            XCTAssertEqual(numberValue(projectAfterReload["archivedAt"]), archivedAtBeforeReload)

            try await subscribeProjectEvents(projectId: projectId, webView: webView)

            try await updateProject(
                id: projectId,
                fields: ["archived": false, "name": restoredName],
                webView: webView
            )

            let restoredActive = try await listProjects(archived: false, webView: webView)
            XCTAssertTrue(projectIDs(in: restoredActive).contains(projectId))
            let restoredArchived = try await listProjects(archived: true, webView: webView)
            XCTAssertFalse(projectIDs(in: restoredArchived).contains(projectId))
            let restoredProjectValue = try await getProject(id: projectId, webView: webView)
            let restoredProject = try XCTUnwrap(restoredProjectValue)
            XCTAssertEqual(restoredProject["name"] as? String, restoredName)
            XCTAssertEqual(restoredProject["path"] as? String, path)
            XCTAssertEqual(numberValue(restoredProject["archivedAt"]), 0)

            let eventState = try await poll(
                """
                ({
                    events: window.__shuvixProjectEvents || [],
                    snapshots: window.__shuvixProjectSnapshots || []
                })
                """,
                webView: webView,
                description: "project.changed event and callback snapshot after reload"
            ) { value in
                guard let state = value as? [String: Any],
                      let events = state["events"] as? [Any],
                      let snapshots = state["snapshots"] as? [Any] else {
                    return false
                }
                return events.count >= 1 && snapshots.count >= 1
            }
            let state = try XCTUnwrap(eventState as? [String: Any])
            let events = try XCTUnwrap(state["events"] as? [Any])
            let snapshots = try XCTUnwrap(state["snapshots"] as? [Any])
            XCTAssertEqual(events.count, 1)
            let event = try XCTUnwrap(events.first as? [String: Any])
            XCTAssertEqual(event["type"] as? String, "project.changed")
            XCTAssertEqual(snapshots.count, 1)
            let snapshot = try XCTUnwrap(snapshots.first as? [String: Any])
            XCTAssertEqual(snapshot["id"] as? String, projectId)
            XCTAssertEqual(snapshot["name"] as? String, restoredName)
            XCTAssertEqual(snapshot["path"] as? String, path)
            XCTAssertEqual(numberValue(snapshot["archivedAt"]), 0)

            await unsubscribeProjectEvents(webView: webView)
            try await deleteProject(id: projectId, webView: webView)
            createdProjectId = nil
            let deleted = try await getProject(id: projectId, webView: webView)
            XCTAssertNil(deleted)
        } catch {
            if let projectId = createdProjectId {
                await unsubscribeProjectEvents(webView: webView)
                _ = try? await deleteProject(id: projectId, webView: webView)
            }
            throw error
        }
    }

    func testTwoProcessPhase1CreateArchiveProject() async throws {
        guard let controller = existingSceneController() else {
            throw ReloadFailure.missingSceneController
        }
        guard let webView = controller.webView else {
            throw ReloadFailure.missingWebView
        }

        try await waitForHostReady(webView)

        let unique = UUID().uuidString
        let path = "/tmp/shuvix-twophase-\(unique)"
        let name = "TwoPhase Project \(unique)"
        let systemPrompt = "twophase prompt \(unique)"
        let markerURL = try twoPhaseMarkerURL()
        var createdProjectId: String?
        var markerWritten = false
        do {
            let created = try await createProject(
                path: path,
                name: name,
                systemPrompt: systemPrompt,
                webView: webView
            )
            let projectId = try requiredString(created, key: "id", context: "project.create")
            createdProjectId = projectId
            XCTAssertEqual(created["name"] as? String, name)
            XCTAssertEqual(created["path"] as? String, path)
            XCTAssertEqual(created["systemPrompt"] as? String, systemPrompt)
            XCTAssertEqual(numberValue(created["archivedAt"]), 0)

            try await updateProject(id: projectId, fields: ["archived": true], webView: webView)

            let active = try await listProjects(archived: false, webView: webView)
            XCTAssertFalse(projectIDs(in: active).contains(projectId))
            let archived = try await listProjects(archived: true, webView: webView)
            XCTAssertTrue(projectIDs(in: archived).contains(projectId))
            let archivedProjectValue = try await getProject(id: projectId, webView: webView)
            let archivedProject = try XCTUnwrap(archivedProjectValue)
            XCTAssertEqual(archivedProject["id"] as? String, projectId)
            XCTAssertEqual(archivedProject["name"] as? String, name)
            XCTAssertEqual(archivedProject["path"] as? String, path)
            XCTAssertEqual(archivedProject["systemPrompt"] as? String, systemPrompt)
            let archivedAt = numberValue(archivedProject["archivedAt"])
            XCTAssertGreaterThan(archivedAt, 0)

            let marker: [String: Any] = [
                "id": projectId,
                "name": name,
                "path": path,
                "systemPrompt": systemPrompt,
                "archivedAt": archivedAt
            ]
            let data = try JSONSerialization.data(
                withJSONObject: marker,
                options: [.prettyPrinted, .sortedKeys]
            )
            try FileManager.default.createDirectory(
                at: markerURL.deletingLastPathComponent(),
                withIntermediateDirectories: true
            )
            try data.write(to: markerURL, options: [.atomic])
            markerWritten = true
            // Deliberately keep the archived project for the second process; do not delete it here.
        } catch {
            if !markerWritten, let projectId = createdProjectId {
                _ = try? await deleteProject(id: projectId, webView: webView)
            }
            throw error
        }
    }

    func testTwoProcessPhase2ReadRestoreRenameWrite() async throws {
        guard let controller = existingSceneController() else {
            throw ReloadFailure.missingSceneController
        }
        guard let webView = controller.webView else {
            throw ReloadFailure.missingWebView
        }

        let markerURL = try twoPhaseMarkerURL()
        guard FileManager.default.fileExists(atPath: markerURL.path) else {
            throw ReloadFailure.unexpectedResponse(
                "Phase 1 marker missing at \(markerURL.path): run testTwoProcessPhase1CreateArchiveProject first"
            )
        }
        let data = try Data(contentsOf: markerURL)
        let parsed = try JSONSerialization.jsonObject(with: data)
        guard let marker = parsed as? [String: Any] else {
            throw ReloadFailure.unexpectedResponse(
                "Phase 1 marker is not a JSON object: \(String(describing: parsed))"
            )
        }
        let projectId = try requiredString(marker, key: "id", context: "phase1 marker")
        let name = try requiredString(marker, key: "name", context: "phase1 marker")
        let path = try requiredString(marker, key: "path", context: "phase1 marker")
        let systemPrompt = try requiredString(marker, key: "systemPrompt", context: "phase1 marker")
        let archivedAt = numberValue(marker["archivedAt"])
        XCTAssertGreaterThan(archivedAt, 0)

        try await waitForHostReady(webView)

        var deleted = false
        do {
            let archived = try await listProjects(archived: true, webView: webView)
            XCTAssertTrue(projectIDs(in: archived).contains(projectId))
            let active = try await listProjects(archived: false, webView: webView)
            XCTAssertFalse(projectIDs(in: active).contains(projectId))
            let projectValue = try await getProject(id: projectId, webView: webView)
            let project = try XCTUnwrap(projectValue)
            XCTAssertEqual(project["id"] as? String, projectId)
            XCTAssertEqual(project["name"] as? String, name)
            XCTAssertEqual(project["path"] as? String, path)
            XCTAssertEqual(project["systemPrompt"] as? String, systemPrompt)
            XCTAssertEqual(numberValue(project["archivedAt"]), archivedAt)

            let unique = UUID().uuidString
            let restoredName = "TwoPhase Restored \(unique)"
            let newPath = "/tmp/shuvix-twophase-restored-\(unique)"
            try await updateProject(
                id: projectId,
                fields: ["archived": false, "name": restoredName, "path": newPath],
                webView: webView
            )

            let restoredValue = try await getProject(id: projectId, webView: webView)
            let restored = try XCTUnwrap(restoredValue)
            XCTAssertEqual(restored["id"] as? String, projectId)
            XCTAssertEqual(restored["name"] as? String, restoredName)
            XCTAssertEqual(restored["path"] as? String, newPath)
            XCTAssertEqual(numberValue(restored["archivedAt"]), 0)
            let restoredActive = try await listProjects(archived: false, webView: webView)
            XCTAssertTrue(projectIDs(in: restoredActive).contains(projectId))
            let restoredArchived = try await listProjects(archived: true, webView: webView)
            XCTAssertFalse(projectIDs(in: restoredArchived).contains(projectId))

            try await deleteProject(id: projectId, webView: webView)
            deleted = true
            let afterDelete = try await getProject(id: projectId, webView: webView)
            XCTAssertNil(afterDelete)
            try? FileManager.default.removeItem(at: markerURL)
            try? FileManager.default.removeItem(atPath: newPath)
            try? FileManager.default.removeItem(atPath: path)
        } catch {
            if !deleted {
                _ = try? await deleteProject(id: projectId, webView: webView)
            }
            throw error
        }
    }

    private func twoPhaseMarkerURL() throws -> URL {
        let documents = try FileManager.default.url(
            for: .documentDirectory,
            in: .userDomainMask,
            appropriateFor: nil,
            create: true
        )
        return documents.appendingPathComponent("shuvix-test-two-phase-marker.json")
    }

    private func twoPhaseOldIdMarkerURL() throws -> URL {
        let documents = try FileManager.default.url(
            for: .documentDirectory,
            in: .userDomainMask,
            appropriateFor: nil,
            create: true
        )
        return documents.appendingPathComponent("shuvix-test-two-phase-oldid-marker.json")
    }

    func testTwoProcessOldIdPhase1CreateDeleteProject() async throws {
        guard let controller = existingSceneController() else {
            throw ReloadFailure.missingSceneController
        }
        guard let webView = controller.webView else {
            throw ReloadFailure.missingWebView
        }

        try await waitForHostReady(webView)

        let unique = UUID().uuidString
        let path = "/tmp/shuvix-oldid-\(unique)"
        let name = "OldId Project \(unique)"
        let markerURL = try twoPhaseOldIdMarkerURL()
        var projectId: String?
        var deleted = false
        do {
            let created = try await createProject(
                path: path,
                name: name,
                systemPrompt: "oldid prompt",
                webView: webView
            )
            let pid = try requiredString(created, key: "id", context: "project.create")
            projectId = pid
            let member = try await createSession(
                params: ["projectId": pid, "title": "OldId member \(unique)"],
                webView: webView
            )
            _ = try requiredString(member, key: "id", context: "session.create")
            XCTAssertEqual(member["projectId"] as? String, pid)

            try await deleteProject(id: pid, webView: webView)
            deleted = true
            let afterDelete = try await getProject(id: pid, webView: webView)
            XCTAssertNil(afterDelete)

            let data = try JSONSerialization.data(
                withJSONObject: ["oldId": pid],
                options: [.prettyPrinted, .sortedKeys]
            )
            try FileManager.default.createDirectory(
                at: markerURL.deletingLastPathComponent(),
                withIntermediateDirectories: true
            )
            try data.write(to: markerURL, options: [.atomic])
        } catch {
            if !deleted, let pid = projectId {
                _ = try? await deleteProject(id: pid, webView: webView)
            }
            throw error
        }
    }

    func testTwoProcessOldIdPhase2RejectStaleTargets() async throws {
        guard let controller = existingSceneController() else {
            throw ReloadFailure.missingSceneController
        }
        guard let webView = controller.webView else {
            throw ReloadFailure.missingWebView
        }

        let markerURL = try twoPhaseOldIdMarkerURL()
        guard FileManager.default.fileExists(atPath: markerURL.path) else {
            throw ReloadFailure.unexpectedResponse(
                "Old-id phase 1 marker missing at \(markerURL.path): run testTwoProcessOldIdPhase1CreateDeleteProject first"
            )
        }
        let data = try Data(contentsOf: markerURL)
        let parsed = try JSONSerialization.jsonObject(with: data)
        guard let marker = parsed as? [String: Any] else {
            throw ReloadFailure.unexpectedResponse(
                "Old-id phase 1 marker is not a JSON object: \(String(describing: parsed))"
            )
        }
        let oldId = try requiredString(marker, key: "oldId", context: "oldid phase1 marker")

        try await waitForHostReady(webView)

        let afterDelete = try await getProject(id: oldId, webView: webView)
        XCTAssertNil(afterDelete)

        let staleCreate = try await webView.callAsyncJavaScript(
            """
            try {
                const s = await window.api.session.create(params);
                return { ok: true, id: s.id };
            } catch (error) {
                return { ok: false, message: String(error && error.message ? error.message : error) };
            }
            """,
            arguments: ["params": ["projectId": oldId, "title": "OldId stale create"]],
            contentWorld: .page
        )
        guard let staleCreateResponse = staleCreate as? [String: Any],
              let staleCreateOk = staleCreateResponse["ok"] as? Bool else {
            throw ReloadFailure.unexpectedResponse(
                "session.create result was not an object: \(String(describing: staleCreate))"
            )
        }
        XCTAssertFalse(staleCreateOk)

        let normal = try await createSession(
            params: ["title": "OldId normal \(UUID().uuidString)"],
            webView: webView
        )
        let normalId = try requiredString(normal, key: "id", context: "session.create normal")
        let updateResult = try await webView.callAsyncJavaScript(
            "return await window.api.session.updateProject({ id: id, projectId: target });",
            arguments: ["id": normalId, "target": oldId],
            contentWorld: .page
        )
        guard let response = updateResult as? [String: Any],
              let success = response["success"] as? NSNumber else {
            throw ReloadFailure.unexpectedResponse(
                "session.updateProject did not return { success: bool }: \(String(describing: updateResult))"
            )
        }
        XCTAssertFalse(success.boolValue)

        let normalAfter = try await webView.callAsyncJavaScript(
            "return await window.api.session.getById(id);",
            arguments: ["id": normalId],
            contentWorld: .page
        )
        let normalShot = try XCTUnwrap(normalAfter as? [String: Any])
        XCTAssertNil(normalShot["projectId"] as? String)

        _ = try? await webView.callAsyncJavaScript(
            "return await window.api.session.delete(id);",
            arguments: ["id": normalId],
            contentWorld: .page
        )
        try? FileManager.default.removeItem(at: markerURL)
    }

    private func createSession(
        params: [String: Any],
        webView: WKWebView
    ) async throws -> [String: Any] {
        let result = try await webView.callAsyncJavaScript(
            "return await window.api.session.create(params);",
            arguments: ["params": params],
            contentWorld: .page
        )
        guard let session = result as? [String: Any] else {
            throw ReloadFailure.unexpectedResponse(
                "session.create did not return an object: \(String(describing: result))"
            )
        }
        return session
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
        "Boolean(window.api && window.api.settings && window.api.project && " +
            "typeof window.api.project.create === 'function' && " +
            "typeof window.api.project.update === 'function' && " +
            "window.Capacitor && " +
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

    private func createProject(
        path: String,
        name: String,
        systemPrompt: String,
        webView: WKWebView
    ) async throws -> [String: Any] {
        let result = try await webView.callAsyncJavaScript(
            "return await window.api.project.create({ path: path, name: name, systemPrompt: systemPrompt });",
            arguments: ["path": path, "name": name, "systemPrompt": systemPrompt],
            contentWorld: .page
        )
        guard let project = result as? [String: Any] else {
            throw ReloadFailure.unexpectedResponse(
                "project.create did not return an object: \(String(describing: result))"
            )
        }
        return project
    }

    private func updateProject(id: String, fields: [String: Any], webView: WKWebView) async throws {
        let result = try await webView.callAsyncJavaScript(
            "return await window.api.project.update(Object.assign({ id: id }, fields));",
            arguments: ["id": id, "fields": fields],
            contentWorld: .page
        )
        guard let response = result as? [String: Any],
              (response["success"] as? NSNumber)?.boolValue == true else {
            throw ReloadFailure.unexpectedResponse(
                "project.update did not return { success: true }: \(String(describing: result))"
            )
        }
    }

    private func listProjects(archived: Bool, webView: WKWebView) async throws -> [[String: Any]] {
        let expression = archived
            ? "return await window.api.project.listArchived();"
            : "return await window.api.project.list();"
        let result = try await webView.callAsyncJavaScript(
            expression,
            arguments: [:],
            contentWorld: .page
        )
        guard let rows = result as? [Any] else {
            throw ReloadFailure.unexpectedResponse(
                "project list did not return an array: \(String(describing: result))"
            )
        }
        let projects = rows.compactMap { $0 as? [String: Any] }
        guard projects.count == rows.count else {
            throw ReloadFailure.unexpectedResponse(
                "project list contained a non-object entry: \(String(describing: result))"
            )
        }
        return projects
    }

    private func getProject(id: String, webView: WKWebView) async throws -> [String: Any]? {
        let result = try await webView.callAsyncJavaScript(
            "return await window.api.project.getById(id);",
            arguments: ["id": id],
            contentWorld: .page
        )
        if result == nil || result is NSNull { return nil }
        guard let project = result as? [String: Any] else {
            throw ReloadFailure.unexpectedResponse(
                "project.getById returned an unexpected value: \(String(describing: result))"
            )
        }
        return project
    }

    private func deleteProject(id: String, webView: WKWebView) async throws {
        let result = try await webView.callAsyncJavaScript(
            "return await window.api.project.delete({ id: id });",
            arguments: ["id": id],
            contentWorld: .page
        )
        guard let response = result as? [String: Any],
              (response["success"] as? NSNumber)?.boolValue == true else {
            throw ReloadFailure.unexpectedResponse(
                "project.delete did not return { success: true }: \(String(describing: result))"
            )
        }
    }

    private func subscribeProjectEvents(projectId: String, webView: WKWebView) async throws {
        _ = try await webView.callAsyncJavaScript(
            """
            window.__shuvixProjectEvents = [];
            window.__shuvixProjectSnapshots = [];
            if (typeof window.__shuvixProjectUnsubscribe === 'function') {
                try { window.__shuvixProjectUnsubscribe(); } catch (_) {}
            }
            window.__shuvixProjectUnsubscribe = window.api.events.subscribe((event) => {
                if (!event || event.type !== 'project.changed') return;
                window.__shuvixProjectEvents.push({ type: event.type });
                window.api.project.getById(projectId).then((project) => {
                    window.__shuvixProjectSnapshots.push(project ? {
                        id: project.id,
                        name: project.name,
                        path: project.path,
                        systemPrompt: project.systemPrompt,
                        archivedAt: project.archivedAt
                    } : null);
                }).catch((error) => {
                    window.__shuvixProjectSnapshots.push({ error: String(error) });
                });
            });
            return true;
            """,
            arguments: ["projectId": projectId],
            contentWorld: .page
        )
    }

    private func unsubscribeProjectEvents(webView: WKWebView) async {
        _ = try? await webView.callAsyncJavaScript(
            """
            if (typeof window.__shuvixProjectUnsubscribe === 'function') {
                try { window.__shuvixProjectUnsubscribe(); } catch (_) {}
                window.__shuvixProjectUnsubscribe = null;
            }
            return true;
            """,
            arguments: [:],
            contentWorld: .page
        )
    }

    private func projectIDs(in projects: [[String: Any]]) -> [String] {
        projects.compactMap { $0["id"] as? String }
    }

    private func requiredString(
        _ object: [String: Any],
        key: String,
        context: String
    ) throws -> String {
        guard let value = object[key] as? String, !value.isEmpty else {
            throw ReloadFailure.unexpectedResponse(
                "\(context) did not return a non-empty \(key): \(String(describing: object))"
            )
        }
        return value
    }

    private func numberValue(_ value: Any?) -> Double {
        if let number = value as? NSNumber { return number.doubleValue }
        if let number = value as? Double { return number }
        if let number = value as? Int { return Double(number) }
        return .nan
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
