import Capacitor
import Network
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

    func testCapacitorNativeLoggingDisabled() {
        XCTAssertFalse(CAPLog.enableLogging)
    }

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

    func testReloadPreservesSessionCatalogAndNewHostCanWrite() async throws {
        guard let controller = existingSceneController() else {
            throw ReloadFailure.missingSceneController
        }
        guard let webView = controller.webView else {
            throw ReloadFailure.missingWebView
        }

        try await waitForHostReady(webView)

        let unique = UUID().uuidString
        let projectPath = "/tmp/shuvix-reload-session-\(unique)"
        let projectName = "Reload Session Project \(unique)"
        let sessionTitle = "Reload Session \(unique)"
        let renamedTitle = "Reload Session Renamed \(unique)"
        let modelProvider = "offline-reload-provider"
        let modelId = "offline-reload-model"
        let thinkingLevel = "high"

        var projectId: String?
        var sessionId: String?
        var oracleSessionId: String?
        do {
            let createdProject = try await createProject(
                path: projectPath,
                name: projectName,
                systemPrompt: "session reload prompt",
                webView: webView
            )
            let pid = try requiredString(createdProject, key: "id", context: "project.create")
            projectId = pid
            let createdSession = try await createSession(
                params: ["projectId": pid, "title": sessionTitle],
                webView: webView
            )
            let sid = try requiredString(createdSession, key: "id", context: "session.create")
            sessionId = sid
            XCTAssertEqual(createdSession["projectId"] as? String, pid)
            XCTAssertEqual(createdSession["title"] as? String, sessionTitle)
            XCTAssertEqual(createdSession["workingDirectory"] as? String, projectPath)
            let createdSettings = try XCTUnwrap(createdSession["settings"] as? [String: Any])
            XCTAssertNil(createdSettings["workingDirectory"])
            let initialAclTarget = try await sessionAclWorkdirTarget(
                id: sid,
                webView: webView
            )
            XCTAssertEqual(initialAclTarget, projectPath)
            let modelSet = try await setSessionModel(
                id: sid,
                provider: modelProvider,
                model: modelId,
                webView: webView
            )
            XCTAssertTrue(modelSet)
            let thinkingSet = try await setSessionThinkingLevel(
                id: sid,
                level: thinkingLevel,
                webView: webView
            )
            XCTAssertTrue(thinkingSet)
            let configuredValue = try await getSession(id: sid, webView: webView)
            let configured = try XCTUnwrap(configuredValue)
            try assertSessionModelConfiguration(
                configured,
                provider: modelProvider,
                modelId: modelId,
                thinkingLevel: thinkingLevel
            )
            let missingRename = try await updateSessionTitleResult(
                id: "missing-\(unique)",
                title: "Missing",
                webView: webView
            )
            XCTAssertFalse(missingRename)

            let transcript = try transcriptURL(for: sid)
            try FileManager.default.createDirectory(
                at: transcript.deletingLastPathComponent(),
                withIntermediateDirectories: true
            )
            try Data("reload-transcript-\(unique)".utf8).write(to: transcript, options: [.atomic])
            try assertNativeSessionStateBoundary()

            guard let oldMarker = try await webView.evaluateJavaScript(
                "window.__reloadProbe = crypto.randomUUID(); window.__reloadProbe"
            ) as? String, !oldMarker.isEmpty else {
                throw ReloadFailure.unexpectedResponse(
                    "Could not install the old-document reload marker"
                )
            }

            controller.webView?.reload()
            try await waitForReloadedHost(webView, oldMarker: oldMarker)

            try assertNativeSessionStateBoundary()
            let afterReloadValue = try await getSession(id: sid, webView: webView)
            let afterReload = try XCTUnwrap(afterReloadValue)
            XCTAssertEqual(afterReload["id"] as? String, sid)
            XCTAssertEqual(afterReload["projectId"] as? String, pid)
            XCTAssertEqual(afterReload["title"] as? String, sessionTitle)
            XCTAssertEqual(afterReload["workingDirectory"] as? String, projectPath)
            try assertSessionModelConfiguration(
                afterReload,
                provider: modelProvider,
                modelId: modelId,
                thinkingLevel: thinkingLevel
            )
            let reloadedAclTarget = try await sessionAclWorkdirTarget(
                id: sid,
                webView: webView
            )
            XCTAssertEqual(reloadedAclTarget, projectPath)
            XCTAssertTrue(FileManager.default.fileExists(atPath: transcript.path))

            try await updateSessionTitle(id: sid, title: renamedTitle, webView: webView)
            let renamed = try await getSession(id: sid, webView: webView)
            XCTAssertEqual(renamed?["title"] as? String, renamedTitle)

            let oracle = try await createSession(
                params: ["title": "Reload Oracle \(unique)"],
                webView: webView
            )
            let oracleId = try requiredString(oracle, key: "id", context: "oracle session.create")
            oracleSessionId = oracleId
            let hostWorkspace = try requiredString(
                oracle,
                key: "workingDirectory",
                context: "no-project oracle workingDirectory"
            )
            XCTAssertNotEqual(hostWorkspace, projectPath)

            try await updateSessionProject(id: sid, projectId: nil, webView: webView)
            let movedValue = try await getSession(id: sid, webView: webView)
            let moved = try XCTUnwrap(movedValue)
            XCTAssertNil(moved["projectId"] as? String)
            XCTAssertEqual(moved["workingDirectory"] as? String, hostWorkspace)
            XCTAssertNotEqual(moved["workingDirectory"] as? String, projectPath)
            let movedAclTarget = try await sessionAclWorkdirTarget(
                id: sid,
                webView: webView
            )
            XCTAssertEqual(movedAclTarget, hostWorkspace)
            try assertSessionModelConfiguration(
                moved,
                provider: modelProvider,
                modelId: modelId,
                thinkingLevel: thinkingLevel
            )

            guard let secondMarker = try await webView.evaluateJavaScript(
                "window.__reloadProbe = crypto.randomUUID(); window.__reloadProbe"
            ) as? String, !secondMarker.isEmpty else {
                throw ReloadFailure.unexpectedResponse(
                    "Could not install the second reload marker"
                )
            }
            controller.webView?.reload()
            try await waitForReloadedHost(webView, oldMarker: secondMarker)
            let afterSecondValue = try await getSession(id: sid, webView: webView)
            let afterSecondReload = try XCTUnwrap(afterSecondValue)
            XCTAssertNil(afterSecondReload["projectId"] as? String)
            XCTAssertEqual(afterSecondReload["workingDirectory"] as? String, hostWorkspace)
            let secondAclTarget = try await sessionAclWorkdirTarget(
                id: sid,
                webView: webView
            )
            XCTAssertEqual(secondAclTarget, hostWorkspace)
            try assertSessionModelConfiguration(
                afterSecondReload,
                provider: modelProvider,
                modelId: modelId,
                thinkingLevel: thinkingLevel
            )

            try await deleteSession(id: oracleId, webView: webView)
            oracleSessionId = nil
            try await deleteSession(id: sid, webView: webView)
            sessionId = nil
            let deleted = try await getSession(id: sid, webView: webView)
            XCTAssertNil(deleted)
            XCTAssertFalse(FileManager.default.fileExists(atPath: transcript.path))

            try await deleteProject(id: pid, webView: webView)
            projectId = nil
        } catch {
            if let sid = sessionId {
                _ = try? await deleteSession(id: sid, webView: webView)
            }
            if let oid = oracleSessionId {
                _ = try? await deleteSession(id: oid, webView: webView)
            }
            if let pid = projectId {
                _ = try? await deleteProject(id: pid, webView: webView)
            }
            try? FileManager.default.removeItem(atPath: projectPath)
            throw error
        }
    }

    func testReloadIgnoresLegacyStateSessions() async throws {
        guard let controller = existingSceneController() else {
            throw ReloadFailure.missingSceneController
        }
        guard let webView = controller.webView else {
            throw ReloadFailure.missingWebView
        }
        try await waitForHostReady(webView)

        let stateURL = try nativeStateFileURL()
        let originalState = FileManager.default.fileExists(atPath: stateURL.path)
            ? try Data(contentsOf: stateURL)
            : nil
        let unique = UUID().uuidString
        let legacyId = "legacy-session-\(unique)"
        do {
            _ = try injectLegacySessionIntoNativeState(
                id: legacyId,
                title: "Legacy Session \(unique)"
            )
            guard let oldMarker = try await webView.evaluateJavaScript(
                "window.__reloadProbe = crypto.randomUUID(); window.__reloadProbe"
            ) as? String, !oldMarker.isEmpty else {
                throw ReloadFailure.unexpectedResponse(
                    "Could not install the legacy reload marker"
                )
            }
            controller.webView?.reload()
            try await waitForReloadedHost(webView, oldMarker: oldMarker)

            let legacyAfterReload = try await getSession(id: legacyId, webView: webView)
            XCTAssertNil(legacyAfterReload)
            let listedIds = try await listSessionIds(webView: webView)
            XCTAssertFalse(listedIds.contains(legacyId))
            // Any state metadata write must strip legacy sessions rather than writing them back.
            let probe = try await createSession(
                params: ["title": "Legacy Probe \(unique)"],
                webView: webView
            )
            let probeId = try requiredString(probe, key: "id", context: "probe session.create")
            try await markSessionUnread(id: probeId, webView: webView)
            try assertNativeLegacySessionsStripped(legacySessionId: legacyId)
            try await deleteSession(id: probeId, webView: webView)
            try assertNativeLegacySessionsStripped(legacySessionId: legacyId)
            try restoreNativeState(originalState, at: stateURL)
        } catch {
            try? restoreNativeState(originalState, at: stateURL)
            throw error
        }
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

    private func twoPhaseSessionMarkerURL() throws -> URL {
        let documents = try FileManager.default.url(
            for: .documentDirectory,
            in: .userDomainMask,
            appropriateFor: nil,
            create: true
        )
        return documents.appendingPathComponent("shuvix-test-two-phase-session-marker.json")
    }

    func testTwoProcessSessionPhase1Create() async throws {
        guard let controller = existingSceneController() else {
            throw ReloadFailure.missingSceneController
        }
        guard let webView = controller.webView else {
            throw ReloadFailure.missingWebView
        }
        try await waitForHostReady(webView)

        let unique = UUID().uuidString
        let path = "/tmp/shuvix-twophase-session-\(unique)"
        let title = "TwoPhase Session \(unique)"
        let thinkingLevel = "high"
        let markerURL = try twoPhaseSessionMarkerURL()
        let stateURL = try nativeStateFileURL()
        let originalState = FileManager.default.fileExists(atPath: stateURL.path)
            ? try Data(contentsOf: stateURL)
            : nil
        var projectId: String?
        var sessionId: String?
        var injectedLegacy = false
        do {
            let project = try await createProject(
                path: path,
                name: "TwoPhase Session Project \(unique)",
                systemPrompt: "session two-phase prompt",
                webView: webView
            )
            let pid = try requiredString(project, key: "id", context: "project.create")
            projectId = pid
            let session = try await createSession(
                params: ["projectId": pid, "title": title],
                webView: webView
            )
            let sid = try requiredString(session, key: "id", context: "session.create")
            sessionId = sid
            XCTAssertEqual(session["workingDirectory"] as? String, path)
            let phase1AclTarget = try await sessionAclWorkdirTarget(
                id: sid,
                webView: webView
            )
            XCTAssertEqual(phase1AclTarget, path)

            let offline = try await createOfflineProviderModel(webView: webView)
            let phase1ModelSet = try await setSessionModel(
                id: sid,
                provider: offline.providerId,
                model: offline.modelId,
                webView: webView
            )
            XCTAssertTrue(phase1ModelSet)
            let ensuredInfo = try await getAgentInfo(id: sid, ensure: true, webView: webView)
            let info = try XCTUnwrap(ensuredInfo, "offline getInfo(ensure) did not create a lock")
            try assertAgentInfoModel(info, modelId: offline.modelId)
            let phase1ThinkingSet = try await setSessionThinkingLevel(
                id: sid,
                level: thinkingLevel,
                webView: webView
            )
            XCTAssertTrue(phase1ThinkingSet)
            let realTranscript = try transcriptURL(for: sid)
            try assertSQLiteDatabase(at: realTranscript)
            _ = try await listMessages(id: sid, webView: webView)
            let reopenedInfo = try await getAgentInfo(id: sid, ensure: true, webView: webView)
            let reopened = try XCTUnwrap(reopenedInfo)
            try assertAgentInfoModel(reopened, modelId: offline.modelId)

            let legacyId = "legacy-two-phase-\(unique)"
            _ = try injectLegacySessionIntoNativeState(
                id: legacyId,
                title: "Legacy TwoPhase \(unique)"
            )
            injectedLegacy = true
            let marker: [String: Any] = [
                "pid": Int(ProcessInfo.processInfo.processIdentifier),
                "projectId": pid,
                "sessionId": sid,
                "title": title,
                "path": path,
                "modelProvider": offline.providerId,
                "modelId": offline.modelId,
                "thinkingLevel": thinkingLevel,
                "legacySessionId": legacyId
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
            // Deliberately keep the session/project/transcript and legacy state for the second process.
        } catch {
            if let sid = sessionId {
                _ = try? await deleteSession(id: sid, webView: webView)
            }
            if let pid = projectId {
                _ = try? await deleteProject(id: pid, webView: webView)
            }
            if injectedLegacy {
                try? restoreNativeState(originalState, at: stateURL)
            }
            try? FileManager.default.removeItem(at: markerURL)
            try? FileManager.default.removeItem(atPath: path)
            throw error
        }
    }

    func testTwoProcessSessionPhase2VerifyMoveDelete() async throws {
        guard let controller = existingSceneController() else {
            throw ReloadFailure.missingSceneController
        }
        guard let webView = controller.webView else {
            throw ReloadFailure.missingWebView
        }
        let markerURL = try twoPhaseSessionMarkerURL()
        guard FileManager.default.fileExists(atPath: markerURL.path) else {
            throw ReloadFailure.unexpectedResponse(
                "Session phase 1 marker missing at \(markerURL.path): run testTwoProcessSessionPhase1Create first"
            )
        }
        let parsed = try JSONSerialization.jsonObject(with: Data(contentsOf: markerURL))
        guard let marker = parsed as? [String: Any] else {
            throw ReloadFailure.unexpectedResponse(
                "Session phase 1 marker is not a JSON object: \(String(describing: parsed))"
            )
        }
        let projectId = try requiredString(marker, key: "projectId", context: "session phase1 marker")
        let sessionId = try requiredString(marker, key: "sessionId", context: "session phase1 marker")
        let title = try requiredString(marker, key: "title", context: "session phase1 marker")
        let oldPath = try requiredString(marker, key: "path", context: "session phase1 marker")
        let markerPid = Int(numberValue(marker["pid"]))
        let modelProvider = try requiredString(
            marker,
            key: "modelProvider",
            context: "session phase1 marker"
        )
        let modelId = try requiredString(marker, key: "modelId", context: "session phase1 marker")
        let thinkingLevel = try requiredString(
            marker,
            key: "thinkingLevel",
            context: "session phase1 marker"
        )
        let legacySessionId = try requiredString(
            marker,
            key: "legacySessionId",
            context: "session phase1 marker"
        )
        try await waitForHostReady(webView)

        XCTAssertNotEqual(Int(ProcessInfo.processInfo.processIdentifier), markerPid)
        let legacyPhase2Value = try await getSession(id: legacySessionId, webView: webView)
        XCTAssertNil(legacyPhase2Value)
        let listedIds = try await listSessionIds(webView: webView)
        XCTAssertFalse(listedIds.contains(legacySessionId))
        XCTAssertTrue(listedIds.contains(sessionId))

        let transcript = try transcriptURL(for: sessionId)
        var cleanupSession = true
        var cleanupProject = true
        var cleanupNewProject: String?
        var oracleSessionId: String?
        var createdNewPath: String?
        do {
            let beforeValue = try await getSession(id: sessionId, webView: webView)
            let before = try XCTUnwrap(beforeValue)
            XCTAssertEqual(before["id"] as? String, sessionId)
            XCTAssertEqual(before["projectId"] as? String, projectId)
            XCTAssertEqual(before["title"] as? String, title)
            XCTAssertEqual(before["workingDirectory"] as? String, oldPath)
            try assertSessionModelConfiguration(
                before,
                provider: modelProvider,
                modelId: modelId,
                thinkingLevel: thinkingLevel
            )
            let initialAclTarget = try await sessionAclWorkdirTarget(
                id: sessionId,
                webView: webView
            )
            XCTAssertEqual(initialAclTarget, oldPath)
            try assertSQLiteDatabase(at: transcript)
            // A stored lock without resumable work is cleared when the restarted process opens
            // the real SQLite storage; message.list opens/reads it without touching the network.
            _ = try await listMessages(id: sessionId, webView: webView)
            let initAfterRestart = try await getAgentInit(id: sessionId, webView: webView)
            XCTAssertEqual(initAfterRestart["success"] as? NSNumber, NSNumber(value: true))
            XCTAssertEqual(initAfterRestart["provider"] as? String, modelProvider)
            XCTAssertEqual(initAfterRestart["model"] as? String, modelId)
            let metadataAfterRestart = try XCTUnwrap(
                initAfterRestart["modelMetadata"] as? [String: Any]
            )
            XCTAssertEqual(metadataAfterRestart["thinkingLevel"] as? String, thinkingLevel)

            // Rebuild the agent lock through the public API with the offline provider/model.
            let rebuiltInfoValue = try await getAgentInfo(
                id: sessionId,
                ensure: true,
                webView: webView
            )
            let rebuiltInfo = try XCTUnwrap(rebuiltInfoValue)
            try assertAgentInfoModel(rebuiltInfo, modelId: modelId)
            _ = try await listMessages(id: sessionId, webView: webView)

            let unique = UUID().uuidString
            let renamed = "TwoPhase Session Renamed \(unique)"
            try await updateSessionTitle(id: sessionId, title: renamed, webView: webView)
            let afterRenameValue = try await getSession(id: sessionId, webView: webView)
            let afterRename = try XCTUnwrap(afterRenameValue)
            XCTAssertEqual(afterRename["title"] as? String, renamed)
            try assertSessionModelConfiguration(
                afterRename,
                provider: modelProvider,
                modelId: modelId,
                thinkingLevel: thinkingLevel
            )

            let newPath = "/tmp/shuvix-twophase-session-moved-\(unique)"
            createdNewPath = newPath
            let newProject = try await createProject(
                path: newPath,
                name: "TwoPhase Session Target \(unique)",
                systemPrompt: "",
                webView: webView
            )
            let newProjectId = try requiredString(
                newProject,
                key: "id",
                context: "target project.create"
            )
            cleanupNewProject = newProjectId
            try await updateSessionProject(id: sessionId, projectId: newProjectId, webView: webView)
            let movedValue = try await getSession(id: sessionId, webView: webView)
            let moved = try XCTUnwrap(movedValue)
            XCTAssertEqual(moved["projectId"] as? String, newProjectId)
            XCTAssertEqual(moved["workingDirectory"] as? String, newPath)
            let movedAclTarget = try await sessionAclWorkdirTarget(
                id: sessionId,
                webView: webView
            )
            XCTAssertEqual(movedAclTarget, newPath)
            XCTAssertTrue(FileManager.default.fileExists(atPath: transcript.path))
            try assertSQLiteDatabase(at: transcript)
            try assertSessionModelConfiguration(
                moved,
                provider: modelProvider,
                modelId: modelId,
                thinkingLevel: thinkingLevel
            )

            let oracle = try await createSession(
                params: ["title": "TwoPhase Oracle \(unique)"],
                webView: webView
            )
            let oracleId = try requiredString(oracle, key: "id", context: "oracle session.create")
            oracleSessionId = oracleId
            let hostWorkspace = try requiredString(
                oracle,
                key: "workingDirectory",
                context: "no-project oracle workingDirectory"
            )
            XCTAssertNotEqual(hostWorkspace, newPath)
            XCTAssertNotEqual(hostWorkspace, oldPath)
            try await updateSessionProject(id: sessionId, projectId: nil, webView: webView)
            let detachedValue = try await getSession(id: sessionId, webView: webView)
            let detached = try XCTUnwrap(detachedValue)
            XCTAssertNil(detached["projectId"] as? String)
            XCTAssertEqual(detached["workingDirectory"] as? String, hostWorkspace)
            let detachedAclTarget = try await sessionAclWorkdirTarget(
                id: sessionId,
                webView: webView
            )
            XCTAssertEqual(detachedAclTarget, hostWorkspace)
            XCTAssertTrue(FileManager.default.fileExists(atPath: transcript.path))
            try assertSessionModelConfiguration(
                detached,
                provider: modelProvider,
                modelId: modelId,
                thinkingLevel: thinkingLevel
            )

            try await deleteSession(id: oracleId, webView: webView)
            oracleSessionId = nil
            try await deleteSession(id: sessionId, webView: webView)
            cleanupSession = false
            let deleted = try await getSession(id: sessionId, webView: webView)
            XCTAssertNil(deleted)
            XCTAssertFalse(FileManager.default.fileExists(atPath: transcript.path))

            try await deleteProject(id: newProjectId, webView: webView)
            cleanupNewProject = nil
            try await deleteProject(id: projectId, webView: webView)
            cleanupProject = false
            // Phase 2 performs state metadata writes (delete pending/finalize); legacy sessions
            // must never be written back or retained after any state write.
            try assertNativeLegacySessionsStripped(legacySessionId: legacySessionId)
            try? FileManager.default.removeItem(at: markerURL)
            try? FileManager.default.removeItem(atPath: oldPath)
            try? FileManager.default.removeItem(atPath: newPath)
        } catch {
            if let sid = oracleSessionId {
                _ = try? await deleteSession(id: sid, webView: webView)
            }
            if cleanupSession {
                _ = try? await deleteSession(id: sessionId, webView: webView)
            }
            if let newProjectId = cleanupNewProject {
                _ = try? await deleteProject(id: newProjectId, webView: webView)
            }
            if cleanupProject {
                _ = try? await deleteProject(id: projectId, webView: webView)
            }
            try? FileManager.default.removeItem(atPath: oldPath)
            if let createdNewPath {
                try? FileManager.default.removeItem(atPath: createdNewPath)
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

    private func twoPhaseProviderMarkerURL() throws -> URL {
        let documents = try FileManager.default.url(
            for: .documentDirectory,
            in: .userDomainMask,
            appropriateFor: nil,
            create: true
        )
        return documents.appendingPathComponent("shuvix-test-two-phase-provider-marker.json")
    }

    func testReloadPreservesProviderModelAndStripsLegacyProviderState() async throws {
        guard let controller = existingSceneController() else {
            throw ReloadFailure.missingSceneController
        }
        guard let webView = controller.webView else {
            throw ReloadFailure.missingWebView
        }
        try await waitForHostReady(webView)

        let unique = UUID().uuidString
        let providerName = "Reload Provider \(unique)"
        let editedName = "Reload Provider Edited \(unique)"
        let modelId = "reload-model-\(unique)"
        let oldKey = "fake-reload-provider-key-\(unique)"
        let newKey = "fake-reload-provider-key-new-\(unique)"
        let keepValue = "keep-state-\(unique)"
        var providerId: String?
        do {
            let created = try await createProviderWithModel(
                name: providerName,
                baseUrl: "http://127.0.0.1:9/v1",
                apiKey: oldKey,
                modelId: modelId,
                webView: webView
            )
            providerId = created.providerId
            try await setSetting(key: "general.defaultProvider", value: created.providerId, webView: webView)
            try await setSetting(key: "general.defaultModel", value: modelId, webView: webView)
            try injectLegacyProviderState(
                apiKey: oldKey,
                modelId: modelId,
                keepValue: keepValue
            )

            guard let oldMarker = try await webView.evaluateJavaScript(
                "window.__reloadProbe = crypto.randomUUID(); window.__reloadProbe"
            ) as? String, !oldMarker.isEmpty else {
                throw ReloadFailure.unexpectedResponse(
                    "Could not install the old-document reload marker"
                )
            }
            controller.webView?.reload()
            try await waitForReloadedHost(webView, oldMarker: oldMarker)

            let loadedValue = try await getProvider(id: created.providerId, webView: webView)
            let loaded = try XCTUnwrap(loadedValue)
            XCTAssertEqual(loaded["apiKey"] as? String, oldKey)
            XCTAssertEqual(loaded["name"] as? String, providerName)
            let models = try await listProviderModels(providerId: created.providerId, webView: webView)
            XCTAssertTrue(models.contains { ($0["modelId"] as? String) == modelId })
            let defaults = try await newSessionDefaults(webView: webView)
            XCTAssertEqual(defaults["provider"] as? String, created.providerId)
            XCTAssertEqual(defaults["model"] as? String, modelId)
            try assertNativeLegacyProviderStateStripped(
                keepValue: keepValue,
                secretSentinels: [oldKey]
            )
            try assertAppDatabaseContains(created.providerId)
            try assertPlaintextAbsentInAppData(oldKey)

            try await updateProviderConfig(
                id: created.providerId,
                fields: ["apiKey": newKey, "name": editedName],
                webView: webView
            )
            let updatedValue = try await getProvider(id: created.providerId, webView: webView)
            let updated = try XCTUnwrap(updatedValue)
            XCTAssertEqual(updated["apiKey"] as? String, newKey)
            XCTAssertEqual(updated["name"] as? String, editedName)
            try assertPlaintextAbsentInAppData(newKey)
            let updatedModels = try await listProviderModels(
                providerId: created.providerId,
                webView: webView
            )
            XCTAssertTrue(updatedModels.contains { ($0["modelId"] as? String) == modelId })

            try await deleteProvider(id: created.providerId, webView: webView)
            providerId = nil
        } catch {
            if let id = providerId {
                _ = try? await deleteProvider(id: id, webView: webView)
            }
            throw error
        }
    }

    func testTwoProcessProviderPhase1Seed() async throws {
        guard let controller = existingSceneController() else {
            throw ReloadFailure.missingSceneController
        }
        guard let webView = controller.webView else {
            throw ReloadFailure.missingWebView
        }
        try await waitForHostReady(webView)

        let unique = UUID().uuidString
        let port = try reserveLocalPort()
        let providerName = "TwoPhase Provider \(unique)"
        let modelId = "two-phase-model-\(unique)"
        let apiKey = "fake-two-phase-provider-key-\(unique)"
        let keepValue = "two-phase-keep-\(unique)"
        let markerURL = try twoPhaseProviderMarkerURL()
        var providerId: String?
        var sessionId: String?
        var markerWritten = false
        do {
            let created = try await createProviderWithModel(
                name: providerName,
                baseUrl: "http://127.0.0.1:\(port)/v1",
                apiKey: apiKey,
                modelId: modelId,
                webView: webView
            )
            providerId = created.providerId
            try await setSetting(key: "general.defaultProvider", value: created.providerId, webView: webView)
            try await setSetting(key: "general.defaultModel", value: modelId, webView: webView)
            let session = try await createSession(
                params: ["title": "TwoPhase Provider Session \(unique)"],
                webView: webView
            )
            let sid = try requiredString(session, key: "id", context: "session.create provider")
            sessionId = sid
            let modelSet = try await setSessionModel(
                id: sid,
                provider: created.providerId,
                model: modelId,
                webView: webView
            )
            XCTAssertTrue(modelSet)
            let thinkingSet = try await setSessionThinkingLevel(
                id: sid,
                level: "high",
                webView: webView
            )
            XCTAssertTrue(thinkingSet)
            let models = try await listProviderModels(
                providerId: created.providerId,
                webView: webView
            )
            let modelRow = try XCTUnwrap(
                models.first { ($0["modelId"] as? String) == modelId },
                "provider.listModels did not include \(modelId)"
            )
            let modelRowId = try requiredString(modelRow, key: "id", context: "provider listModels")
            try injectLegacyProviderState(
                apiKey: apiKey,
                modelId: modelId,
                keepValue: keepValue
            )
            let marker: [String: Any] = [
                "pid": Int(ProcessInfo.processInfo.processIdentifier),
                "providerId": created.providerId,
                "providerName": providerName,
                "sessionId": sid,
                "modelId": modelId,
                "modelRowId": modelRowId,
                "apiKey": apiKey,
                "port": Int(port),
                "keepValue": keepValue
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
            // Deliberately keep the provider/model/session and legacy provider state for phase 2.
        } catch {
            if let sid = sessionId {
                _ = try? await deleteSession(id: sid, webView: webView)
            }
            if let id = providerId {
                _ = try? await deleteProvider(id: id, webView: webView)
            }
            if !markerWritten {
                try? FileManager.default.removeItem(at: markerURL)
            }
            throw error
        }
    }

    func testTwoProcessProviderPhase2ReadUpdateAndAuth() async throws {
        guard let controller = existingSceneController() else {
            throw ReloadFailure.missingSceneController
        }
        guard let webView = controller.webView else {
            throw ReloadFailure.missingWebView
        }
        let markerURL = try twoPhaseProviderMarkerURL()
        guard FileManager.default.fileExists(atPath: markerURL.path) else {
            throw ReloadFailure.unexpectedResponse(
                "Provider phase 1 marker missing at \(markerURL.path): run testTwoProcessProviderPhase1Seed first"
            )
        }
        let parsed = try JSONSerialization.jsonObject(with: Data(contentsOf: markerURL))
        guard let marker = parsed as? [String: Any] else {
            throw ReloadFailure.unexpectedResponse(
                "Provider phase 1 marker is not a JSON object: \(String(describing: parsed))"
            )
        }
        let providerId = try requiredString(marker, key: "providerId", context: "provider phase1 marker")
        let providerName = try requiredString(marker, key: "providerName", context: "provider phase1 marker")
        let sessionId = try requiredString(marker, key: "sessionId", context: "provider phase1 marker")
        let modelId = try requiredString(marker, key: "modelId", context: "provider phase1 marker")
        let modelRowId = try requiredString(marker, key: "modelRowId", context: "provider phase1 marker")
        let oldKey = try requiredString(marker, key: "apiKey", context: "provider phase1 marker")
        let keepValue = try requiredString(marker, key: "keepValue", context: "provider phase1 marker")
        let markerPid = Int(numberValue(marker["pid"]))
        let portValue = Int(numberValue(marker["port"]))
        guard let port = UInt16(exactly: portValue) else {
            throw ReloadFailure.unexpectedResponse("Provider phase 1 marker has invalid port: \(portValue)")
        }

        try await waitForHostReady(webView)
        XCTAssertNotEqual(Int(ProcessInfo.processInfo.processIdentifier), markerPid)
        try assertNativeLegacyProviderStateStripped(
            keepValue: keepValue,
            secretSentinels: [oldKey]
        )
        let loadedValue = try await getProvider(id: providerId, webView: webView)
        let loaded = try XCTUnwrap(loadedValue)
        XCTAssertEqual(loaded["apiKey"] as? String, oldKey)
        XCTAssertEqual(loaded["name"] as? String, providerName)
        XCTAssertEqual(numberValue(loaded["isEnabled"]), 1)
        let models = try await listProviderModels(providerId: providerId, webView: webView)
        let modelRow = try XCTUnwrap(models.first { ($0["modelId"] as? String) == modelId })
        XCTAssertEqual(modelRow["id"] as? String, modelRowId)
        XCTAssertEqual(numberValue(modelRow["isEnabled"]), 1)
        let defaultsBeforeDisable = try await newSessionDefaults(webView: webView)
        XCTAssertEqual(defaultsBeforeDisable["provider"] as? String, providerId)
        XCTAssertEqual(defaultsBeforeDisable["model"] as? String, modelId)
        let sessionValue = try await getSession(id: sessionId, webView: webView)
        let session = try XCTUnwrap(sessionValue)
        try assertSessionModelConfiguration(
            session,
            provider: providerId,
            modelId: modelId,
            thinkingLevel: "high"
        )
        try assertAppDatabaseContains(providerId)
        try assertPlaintextAbsentInAppData(oldKey)

        // Lock the session while enabled, then disable both provider and model. Existing lock stays usable.
        let lockedInfoValue = try await getAgentInfo(id: sessionId, ensure: true, webView: webView)
        let lockedInfo = try XCTUnwrap(lockedInfoValue)
        try assertAgentInfoModel(lockedInfo, modelId: modelId)
        let modelDisabled = try await toggleProviderModelEnabled(
            id: modelRowId,
            isEnabled: false,
            webView: webView
        )
        XCTAssertTrue(modelDisabled)
        let providerDisabled = try await toggleProviderEnabled(
            id: providerId,
            isEnabled: false,
            webView: webView
        )
        XCTAssertTrue(providerDisabled)
        let defaults = try await newSessionDefaults(webView: webView)
        XCTAssertEqual(defaults["provider"] as? String, "")
        XCTAssertEqual(defaults["model"] as? String, "")

        let server = LocalAuthCaptureServer(port: port)
        try server.start()
        defer { server.stop() }
        var cleaned = false
        do {
            // Preserve the /models old→new key assertions.
            _ = try await syncProviderModels(providerId: providerId, webView: webView)
            let firstModelsRequest = try await server.waitForNextRequest()
            XCTAssertEqual(firstModelsRequest.path, "/v1/models")
            XCTAssertEqual(firstModelsRequest.authorization, "Bearer \(oldKey)")

            // The session's locked model stayed usable though provider/model are disabled.
            let firstPrompt = try await promptSession(
                id: sessionId,
                text: "first offline prompt \(UUID().uuidString)",
                webView: webView
            )
            XCTAssertEqual((firstPrompt["success"] as? NSNumber)?.boolValue, true, "\(firstPrompt)")
            let firstChatRequest = try await server.waitForNextRequest()
            XCTAssertEqual(firstChatRequest.path, "/v1/chat/completions")
            XCTAssertEqual(firstChatRequest.authorization, "Bearer \(oldKey)")

            let newKey = "fake-two-phase-provider-key-new-\(UUID().uuidString)"
            try await updateProviderConfig(
                id: providerId,
                fields: ["apiKey": newKey],
                webView: webView
            )
            let updatedValue = try await getProvider(id: providerId, webView: webView)
            XCTAssertEqual(updatedValue?["apiKey"] as? String, newKey)

            let secondPrompt = try await promptSession(
                id: sessionId,
                text: "second offline prompt \(UUID().uuidString)",
                webView: webView
            )
            XCTAssertEqual((secondPrompt["success"] as? NSNumber)?.boolValue, true, "\(secondPrompt)")
            let secondChatRequest = try await server.waitForNextRequest()
            XCTAssertEqual(secondChatRequest.path, "/v1/chat/completions")
            XCTAssertEqual(secondChatRequest.authorization, "Bearer \(newKey)")

            _ = try await syncProviderModels(providerId: providerId, webView: webView)
            let secondModelsRequest = try await server.waitForNextRequest()
            XCTAssertEqual(secondModelsRequest.path, "/v1/models")
            XCTAssertEqual(secondModelsRequest.authorization, "Bearer \(newKey)")
            try assertPlaintextAbsentInAppData(newKey)

            try await deleteSession(id: sessionId, webView: webView)
            try await deleteProvider(id: providerId, webView: webView)
            cleaned = true
            try? FileManager.default.removeItem(at: markerURL)
        } catch {
            if !cleaned {
                _ = try? await deleteSession(id: sessionId, webView: webView)
                _ = try? await deleteProvider(id: providerId, webView: webView)
            }
            throw error
        }
    }

    private func getProvider(id: String, webView: WKWebView) async throws -> [String: Any]? {
        let result = try await webView.callAsyncJavaScript(
            "return await window.api.provider.getById(id);",
            arguments: ["id": id],
            contentWorld: .page
        )
        if result == nil || result is NSNull { return nil }
        guard let provider = result as? [String: Any] else {
            throw ReloadFailure.unexpectedResponse(
                "provider.getById returned unexpected value: \(String(describing: result))"
            )
        }
        return provider
    }

    private func listProviderModels(
        providerId: String,
        webView: WKWebView
    ) async throws -> [[String: Any]] {
        let result = try await webView.callAsyncJavaScript(
            "return await window.api.provider.listModels(providerId);",
            arguments: ["providerId": providerId],
            contentWorld: .page
        )
        guard let rows = result as? [Any] else {
            throw ReloadFailure.unexpectedResponse(
                "provider.listModels did not return an array: \(String(describing: result))"
            )
        }
        let models = rows.compactMap { $0 as? [String: Any] }
        guard models.count == rows.count else {
            throw ReloadFailure.unexpectedResponse(
                "provider.listModels contained a non-object entry: \(String(describing: result))"
            )
        }
        return models
    }

    private func createProviderWithModel(
        name: String,
        baseUrl: String,
        apiKey: String,
        modelId: String,
        webView: WKWebView
    ) async throws -> (providerId: String, modelId: String) {
        let result = try await webView.callAsyncJavaScript(
            """
            const provider = await window.api.provider.add({
                name: name,
                baseUrl: baseUrl,
                apiKey: apiKey,
                apiProtocol: 'openai-completions'
            });
            const added = await window.api.provider.addModel({
                providerId: provider.id,
                modelId: modelId
            });
            if (!added || added.success !== true) {
                throw new Error('provider.addModel failed: ' + JSON.stringify(added));
            }
            return { providerId: provider.id, modelId: modelId };
            """,
            arguments: [
                "name": name,
                "baseUrl": baseUrl,
                "apiKey": apiKey,
                "modelId": modelId
            ],
            contentWorld: .page
        )
        guard let response = result as? [String: Any] else {
            throw ReloadFailure.unexpectedResponse(
                "provider setup did not return an object: \(String(describing: result))"
            )
        }
        return (
            providerId: try requiredString(response, key: "providerId", context: "provider.add"),
            modelId: try requiredString(response, key: "modelId", context: "provider.addModel")
        )
    }

    private func updateProviderConfig(
        id: String,
        fields: [String: Any],
        webView: WKWebView
    ) async throws {
        let result = try await webView.callAsyncJavaScript(
            "return await window.api.provider.updateConfig(Object.assign({ id: id }, fields));",
            arguments: ["id": id, "fields": fields],
            contentWorld: .page
        )
        guard let response = result as? [String: Any],
              (response["success"] as? NSNumber)?.boolValue == true else {
            throw ReloadFailure.unexpectedResponse(
                "provider.updateConfig did not return { success: true }: \(String(describing: result))"
            )
        }
    }

    private func deleteProvider(id: String, webView: WKWebView) async throws {
        let result = try await webView.callAsyncJavaScript(
            "return await window.api.provider.delete({ id: id });",
            arguments: ["id": id],
            contentWorld: .page
        )
        guard let response = result as? [String: Any],
              (response["success"] as? NSNumber)?.boolValue == true else {
            throw ReloadFailure.unexpectedResponse(
                "provider.delete did not return { success: true }: \(String(describing: result))"
            )
        }
    }

    private func toggleProviderEnabled(
        id: String,
        isEnabled: Bool,
        webView: WKWebView
    ) async throws -> Bool {
        let result = try await webView.callAsyncJavaScript(
            "return await window.api.provider.toggleEnabled({ id: id, isEnabled: isEnabled });",
            arguments: ["id": id, "isEnabled": isEnabled],
            contentWorld: .page
        )
        guard let response = result as? [String: Any],
              let success = response["success"] as? NSNumber else {
            throw ReloadFailure.unexpectedResponse(
                "provider.toggleEnabled did not return { success: bool }: \(String(describing: result))"
            )
        }
        return success.boolValue
    }

    private func toggleProviderModelEnabled(
        id: String,
        isEnabled: Bool,
        webView: WKWebView
    ) async throws -> Bool {
        let result = try await webView.callAsyncJavaScript(
            "return await window.api.provider.toggleModelEnabled({ id: id, isEnabled: isEnabled });",
            arguments: ["id": id, "isEnabled": isEnabled],
            contentWorld: .page
        )
        guard let response = result as? [String: Any],
              let success = response["success"] as? NSNumber else {
            throw ReloadFailure.unexpectedResponse(
                "provider.toggleModelEnabled did not return { success: bool }: \(String(describing: result))"
            )
        }
        return success.boolValue
    }

    private func promptSession(
        id: String,
        text: String,
        webView: WKWebView
    ) async throws -> [String: Any] {
        let result = try await webView.callAsyncJavaScript(
            "return await window.api.agent.prompt({ sessionId: id, text: text });",
            arguments: ["id": id, "text": text],
            contentWorld: .page
        )
        guard let response = result as? [String: Any] else {
            throw ReloadFailure.unexpectedResponse(
                "agent.prompt did not return an object: \(String(describing: result))"
            )
        }
        return response
    }

    private func newSessionDefaults(webView: WKWebView) async throws -> [String: Any] {
        let result = try await webView.callAsyncJavaScript(
            "return await window.api.agent.newSessionDefaults({});",
            arguments: [:],
            contentWorld: .page
        )
        guard let defaults = result as? [String: Any] else {
            throw ReloadFailure.unexpectedResponse(
                "agent.newSessionDefaults did not return an object: \(String(describing: result))"
            )
        }
        return defaults
    }

    private func syncProviderModels(
        providerId: String,
        webView: WKWebView
    ) async throws -> [String: Any] {
        let result = try await webView.callAsyncJavaScript(
            "return await window.api.provider.syncModels({ providerId: providerId });",
            arguments: ["providerId": providerId],
            contentWorld: .page
        )
        guard let response = result as? [String: Any] else {
            throw ReloadFailure.unexpectedResponse(
                "provider.syncModels did not return an object: \(String(describing: result))"
            )
        }
        return response
    }

    private func injectLegacyProviderState(
        apiKey: String,
        modelId: String,
        keepValue: String
    ) throws {
        var object = try readNativeStateObject() ?? [:]
        let legacyProviderId = "legacy-provider-\(UUID().uuidString)"
        object["providers"] = [[
            "id": legacyProviderId,
            "name": "Legacy Provider \(UUID().uuidString)",
            "displayName": "Legacy Provider",
            "apiKey": apiKey,
            "baseUrl": "http://127.0.0.1:9",
            "apiProtocol": "openai-completions",
            "metadata": "{}",
            "isBuiltin": 0,
            "isEnabled": 1,
            "sortOrder": 999,
            "createdAt": 1000,
            "updatedAt": 1000
        ]]
        object["models"] = [[
            "id": "legacy-model-\(UUID().uuidString)",
            "providerId": legacyProviderId,
            "modelId": modelId,
            "isEnabled": 1,
            "sortOrder": 0,
            "capabilities": "{}"
        ]]
        object["oauthRecords"] = [
            legacyProviderId: "{\"access\":\"legacy-oauth-access-\(UUID().uuidString)\",\"refresh\":\"legacy-oauth-refresh\",\"expires\":1234}"
        ]
        object["providerLegacyKeep"] = keepValue
        try writeNativeStateObject(object)
    }

    private func assertNativeLegacyProviderStateStripped(
        keepValue: String,
        secretSentinels: [String],
        file: StaticString = #filePath,
        line: UInt = #line
    ) throws {
        let state = try readNativeStateObject()
        XCTAssertNil(state?["providers"], "legacy providers key must be stripped", file: file, line: line)
        XCTAssertNil(state?["models"], "legacy models key must be stripped", file: file, line: line)
        XCTAssertNil(state?["oauthRecords"], "legacy oauthRecords key must be stripped", file: file, line: line)
        XCTAssertEqual(state?["providerLegacyKeep"] as? String, keepValue, file: file, line: line)
        let stateURL = try nativeStateFileURL()
        let raw = try String(contentsOf: stateURL, encoding: .utf8)
        for sentinel in secretSentinels {
            XCTAssertFalse(raw.contains(sentinel), "ios-state.json must not persist provider secrets", file: file, line: line)
        }
        let documents = try FileManager.default.url(
            for: .documentDirectory,
            in: .userDomainMask,
            appropriateFor: nil,
            create: true
        )
        let previewURL = documents
            .appendingPathComponent("shuvix", isDirectory: true)
            .appendingPathComponent("ios-providers.json")
        XCTAssertFalse(
            FileManager.default.fileExists(atPath: previewURL.path),
            "native app must not use preview ios-providers.json",
            file: file,
            line: line
        )
    }

    private func appDatabaseURL() throws -> URL {
        let documents = try FileManager.default.url(
            for: .documentDirectory,
            in: .userDomainMask,
            appropriateFor: nil,
            create: true
        )
        return documents
            .appendingPathComponent("shuvix", isDirectory: true)
            .appendingPathComponent("shuvix.db")
    }

    private func assertAppDatabaseContains(
        _ value: String,
        file: StaticString = #filePath,
        line: UInt = #line
    ) throws {
        let dbURL = try appDatabaseURL()
        try assertSQLiteDatabase(at: dbURL, file: file, line: line)
        let needle = Data(value.utf8)
        var found = false
        let candidates = [dbURL, URL(fileURLWithPath: dbURL.path + "-wal")]
        for url in candidates where FileManager.default.fileExists(atPath: url.path) {
            let data = try Data(contentsOf: url)
            if data.range(of: needle) != nil {
                found = true
                break
            }
        }
        XCTAssertTrue(found, "shuvix.db SQLite files must contain \(value)", file: file, line: line)
    }

    private func assertPlaintextAbsentInAppData(
        _ sentinel: String,
        file: StaticString = #filePath,
        line: UInt = #line
    ) throws {
        let documents = try FileManager.default.url(
            for: .documentDirectory,
            in: .userDomainMask,
            appropriateFor: nil,
            create: true
        )
        let root = documents.appendingPathComponent("shuvix", isDirectory: true)
        guard let enumerator = FileManager.default.enumerator(
            at: root,
            includingPropertiesForKeys: [.isRegularFileKey]
        ) else { return }
        let needle = Data(sentinel.utf8)
        for case let url as URL in enumerator {
            let values = try url.resourceValues(forKeys: [.isRegularFileKey])
            guard values.isRegularFile == true else { continue }
            let data = try Data(contentsOf: url)
            XCTAssertNil(
                data.range(of: needle),
                "provider credential plaintext leaked into app data file \(url.lastPathComponent)",
                file: file,
                line: line
            )
        }
    }

    private func reserveLocalPort() throws -> UInt16 {
        let fd = Darwin.socket(AF_INET, SOCK_STREAM, 0)
        guard fd >= 0 else {
            throw POSIXError(POSIXErrorCode(rawValue: errno) ?? .EIO)
        }
        defer { Darwin.close(fd) }
        var address = sockaddr_in()
        address.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
        address.sin_family = sa_family_t(AF_INET)
        address.sin_port = 0
        address.sin_addr = in_addr(s_addr: 0)
        let bindResult = withUnsafePointer(to: &address) { pointer in
            pointer.withMemoryRebound(to: sockaddr.self, capacity: 1) { sockaddrPointer in
                Darwin.bind(fd, sockaddrPointer, socklen_t(MemoryLayout<sockaddr_in>.size))
            }
        }
        guard bindResult == 0 else {
            throw POSIXError(POSIXErrorCode(rawValue: errno) ?? .EIO)
        }
        var bound = sockaddr_in()
        var length = socklen_t(MemoryLayout<sockaddr_in>.size)
        let nameResult = withUnsafeMutablePointer(to: &bound) { pointer in
            pointer.withMemoryRebound(to: sockaddr.self, capacity: 1) { sockaddrPointer in
                Darwin.getsockname(fd, sockaddrPointer, &length)
            }
        }
        guard nameResult == 0 else {
            throw POSIXError(POSIXErrorCode(rawValue: errno) ?? .EIO)
        }
        return UInt16(bigEndian: bound.sin_port)
    }

    private func assertNativeSessionStateBoundary() throws {
        let documents = try FileManager.default.url(
            for: .documentDirectory,
            in: .userDomainMask,
            appropriateFor: nil,
            create: true
        )
        let stateURL = documents
            .appendingPathComponent("shuvix", isDirectory: true)
            .appendingPathComponent("ios-state.json")
        if FileManager.default.fileExists(atPath: stateURL.path) {
            let parsed = try JSONSerialization.jsonObject(with: Data(contentsOf: stateURL))
            if let object = parsed as? [String: Any] {
                XCTAssertNil(object["sessions"], "native ios-state.json must not persist sessions")
            }
        }
        let previewURL = documents
            .appendingPathComponent("shuvix", isDirectory: true)
            .appendingPathComponent("ios-sessions.json")
        XCTAssertFalse(
            FileManager.default.fileExists(atPath: previewURL.path),
            "native app must not use preview ios-sessions.json"
        )
    }

    private func nativeStateFileURL() throws -> URL {
        let documents = try FileManager.default.url(
            for: .documentDirectory,
            in: .userDomainMask,
            appropriateFor: nil,
            create: true
        )
        return documents
            .appendingPathComponent("shuvix", isDirectory: true)
            .appendingPathComponent("ios-state.json")
    }

    private func readNativeStateObject() throws -> [String: Any]? {
        let stateURL = try nativeStateFileURL()
        guard FileManager.default.fileExists(atPath: stateURL.path) else { return nil }
        let parsed = try JSONSerialization.jsonObject(with: Data(contentsOf: stateURL))
        guard let object = parsed as? [String: Any] else {
            throw ReloadFailure.unexpectedResponse(
                "ios-state.json is not an object: \(String(describing: parsed))"
            )
        }
        return object
    }

    private func writeNativeStateObject(_ object: [String: Any]) throws {
        let stateURL = try nativeStateFileURL()
        try FileManager.default.createDirectory(
            at: stateURL.deletingLastPathComponent(),
            withIntermediateDirectories: true
        )
        let data = try JSONSerialization.data(
            withJSONObject: object,
            options: [.prettyPrinted, .sortedKeys]
        )
        try data.write(to: stateURL, options: [.atomic])
    }

    private func legacySessionsCanonicalData(from object: [String: Any]?) throws -> Data? {
        guard let object, let sessions = object["sessions"] else { return nil }
        return try JSONSerialization.data(withJSONObject: sessions, options: [.sortedKeys])
    }

    private func injectLegacySessionIntoNativeState(id: String, title: String) throws -> Data {
        var object = try readNativeStateObject() ?? [:]
        var sessions = object["sessions"] as? [[String: Any]] ?? []
        sessions.append([
            "id": id,
            "title": title,
            "projectId": NSNull(),
            "parentId": NSNull(),
            "storageKind": "durable-sqlite-1",
            "settings": ["enabledTools": [], "runtimeEnvId": "ios-alpine"],
            "createdAt": 1000,
            "updatedAt": 1000,
            "lastActiveAt": 1000
        ])
        object["sessions"] = sessions
        try writeNativeStateObject(object)
        return try legacySessionsCanonicalData(from: object)!
    }

    private func restoreNativeState(_ original: Data?, at stateURL: URL) throws {
        if let original {
            try FileManager.default.createDirectory(
                at: stateURL.deletingLastPathComponent(),
                withIntermediateDirectories: true
            )
            try original.write(to: stateURL, options: [.atomic])
        } else if FileManager.default.fileExists(atPath: stateURL.path) {
            try FileManager.default.removeItem(at: stateURL)
        }
    }

    private func assertNativeLegacySessionsStripped(legacySessionId: String) throws {
        let stateURL = try nativeStateFileURL()
        let object = try readNativeStateObject()
        XCTAssertNil(
            object?["sessions"],
            "state metadata writes must not persist legacy ios-state.json.sessions"
        )
        let raw = try String(contentsOf: stateURL, encoding: .utf8)
        XCTAssertFalse(
            raw.contains(legacySessionId),
            "legacy session id must not be written back into ios-state.json"
        )
        let previewURL = try FileManager.default.url(
            for: .documentDirectory,
            in: .userDomainMask,
            appropriateFor: nil,
            create: true
        )
        .appendingPathComponent("shuvix", isDirectory: true)
        .appendingPathComponent("ios-sessions.json")
        XCTAssertFalse(
            FileManager.default.fileExists(atPath: previewURL.path),
            "native app must not use preview ios-sessions.json"
        )
    }

    private func sessionAclWorkdirTarget(id: String, webView: WKWebView) async throws -> String? {
        let result = try await webView.callAsyncJavaScript(
            """
            const rows = await window.api.session.listAcl(id);
            const entry = (rows || []).find((row) => row && row.source === 'workdir');
            return entry ? entry.target : null;
            """,
            arguments: ["id": id],
            contentWorld: .page
        )
        if result == nil || result is NSNull { return nil }
        guard let target = result as? String else {
            throw ReloadFailure.unexpectedResponse(
                "session.listAcl workdir target was not a string: \(String(describing: result))"
            )
        }
        return target
    }

    private func setSessionModel(
        id: String,
        provider: String,
        model: String,
        webView: WKWebView
    ) async throws -> Bool {
        let result = try await webView.callAsyncJavaScript(
            "return await window.api.agent.setModel({ sessionId: id, provider: provider, model: model });",
            arguments: ["id": id, "provider": provider, "model": model],
            contentWorld: .page
        )
        guard let response = result as? [String: Any],
              let success = response["success"] as? NSNumber else {
            throw ReloadFailure.unexpectedResponse(
                "agent.setModel did not return { success: bool }: \(String(describing: result))"
            )
        }
        return success.boolValue
    }

    private func setSessionThinkingLevel(
        id: String,
        level: String,
        webView: WKWebView
    ) async throws -> Bool {
        let result = try await webView.callAsyncJavaScript(
            "return await window.api.agent.setThinkingLevel({ sessionId: id, level: level });",
            arguments: ["id": id, "level": level],
            contentWorld: .page
        )
        guard let response = result as? [String: Any],
              let success = response["success"] as? NSNumber else {
            throw ReloadFailure.unexpectedResponse(
                "agent.setThinkingLevel did not return { success: bool }: \(String(describing: result))"
            )
        }
        return success.boolValue
    }

    private func markSessionUnread(id: String, webView: WKWebView) async throws {
        let result = try await webView.callAsyncJavaScript(
            "return await window.api.session.markUnread(id);",
            arguments: ["id": id],
            contentWorld: .page
        )
        guard let response = result as? [String: Any],
              (response["success"] as? NSNumber)?.boolValue == true else {
            throw ReloadFailure.unexpectedResponse(
                "session.markUnread did not return { success: true }: \(String(describing: result))"
            )
        }
    }

    private func createOfflineProviderModel(
        webView: WKWebView
    ) async throws -> (providerId: String, modelId: String) {
        let result = try await webView.callAsyncJavaScript(
            """
            const provider = await window.api.provider.add({
                name: 'Offline Test ' + crypto.randomUUID(),
                baseUrl: 'http://127.0.0.1:9',
                apiKey: 'offline-test-key'
            });
            const added = await window.api.provider.addModel({
                providerId: provider.id,
                modelId: 'offline-model'
            });
            if (!added || added.success !== true) {
                throw new Error('provider.addModel failed: ' + JSON.stringify(added));
            }
            return {
                providerId: provider.id,
                modelId: added.model && added.model.modelId ? added.model.modelId : 'offline-model'
            };
            """,
            arguments: [:],
            contentWorld: .page
        )
        guard let response = result as? [String: Any] else {
            throw ReloadFailure.unexpectedResponse(
                "offline provider setup did not return an object: \(String(describing: result))"
            )
        }
        return (
            providerId: try requiredString(response, key: "providerId", context: "provider.add"),
            modelId: try requiredString(response, key: "modelId", context: "provider.addModel")
        )
    }

    private func getAgentInit(
        id: String,
        webView: WKWebView
    ) async throws -> [String: Any] {
        let result = try await webView.callAsyncJavaScript(
            "return await window.api.agent.init({ sessionId: id });",
            arguments: ["id": id],
            contentWorld: .page
        )
        guard let response = result as? [String: Any] else {
            throw ReloadFailure.unexpectedResponse(
                "agent.init did not return an object: \(String(describing: result))"
            )
        }
        return response
    }

    private func getAgentInfo(
        id: String,
        ensure: Bool,
        webView: WKWebView
    ) async throws -> [String: Any]? {
        let result = try await webView.callAsyncJavaScript(
            "return await window.api.agent.getInfo(id, { ensure: ensure });",
            arguments: ["id": id, "ensure": ensure],
            contentWorld: .page
        )
        if result == nil || result is NSNull { return nil }
        guard let info = result as? [String: Any] else {
            throw ReloadFailure.unexpectedResponse(
                "agent.getInfo did not return an object or null: \(String(describing: result))"
            )
        }
        return info
    }

    private func assertAgentInfoModel(
        _ info: [String: Any],
        modelId: String,
        file: StaticString = #filePath,
        line: UInt = #line
    ) throws {
        let model = try XCTUnwrap(info["model"] as? [String: Any], file: file, line: line)
        XCTAssertEqual(model["id"] as? String, modelId, file: file, line: line)
    }

    private func assertSessionModelConfiguration(
        _ session: [String: Any],
        provider: String,
        modelId: String,
        thinkingLevel: String,
        file: StaticString = #filePath,
        line: UInt = #line
    ) throws {
        let settings = try XCTUnwrap(
            session["settings"] as? [String: Any],
            file: file,
            line: line
        )
        let model = try XCTUnwrap(settings["model"] as? [String: Any], file: file, line: line)
        XCTAssertEqual(model["provider"] as? String, provider, file: file, line: line)
        XCTAssertEqual(model["modelId"] as? String, modelId, file: file, line: line)
        XCTAssertEqual(
            settings["thinkingLevel"] as? String,
            thinkingLevel,
            file: file,
            line: line
        )
    }

    private func listMessages(id: String, webView: WKWebView) async throws -> [Any] {
        let result = try await webView.callAsyncJavaScript(
            "return await window.api.message.list(id);",
            arguments: ["id": id],
            contentWorld: .page
        )
        guard let rows = result as? [Any] else {
            throw ReloadFailure.unexpectedResponse(
                "message.list did not return an array: \(String(describing: result))"
            )
        }
        return rows
    }

    private func listSessionIds(webView: WKWebView) async throws -> [String] {
        let result = try await webView.callAsyncJavaScript(
            "return (await window.api.session.list()).map((session) => session.id);",
            arguments: [:],
            contentWorld: .page
        )
        guard let rows = result as? [Any] else {
            throw ReloadFailure.unexpectedResponse(
                "session.list did not return an array: \(String(describing: result))"
            )
        }
        return rows.compactMap { $0 as? String }
    }

    private func assertSQLiteDatabase(
        at url: URL,
        file: StaticString = #filePath,
        line: UInt = #line
    ) throws {
        XCTAssertTrue(FileManager.default.fileExists(atPath: url.path), file: file, line: line)
        let data = try Data(contentsOf: url)
        let header = Data("SQLite format 3\0".utf8)
        XCTAssertGreaterThanOrEqual(data.count, header.count, file: file, line: line)
        XCTAssertEqual(data.prefix(header.count), header, file: file, line: line)
    }

    private func transcriptURL(for sessionId: String) throws -> URL {
        let documents = try FileManager.default.url(
            for: .documentDirectory,
            in: .userDomainMask,
            appropriateFor: nil,
            create: true
        )
        let encoded = sessionId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? sessionId
        return documents
            .appendingPathComponent("shuvix", isDirectory: true)
            .appendingPathComponent("sessions", isDirectory: true)
            .appendingPathComponent("\(encoded).sqlite")
    }

    private func getSession(id: String, webView: WKWebView) async throws -> [String: Any]? {
        let result = try await webView.callAsyncJavaScript(
            "return await window.api.session.getById(id);",
            arguments: ["id": id],
            contentWorld: .page
        )
        if result == nil || result is NSNull { return nil }
        guard let session = result as? [String: Any] else {
            throw ReloadFailure.unexpectedResponse(
                "session.getById did not return an object or null: \(String(describing: result))"
            )
        }
        return session
    }

    private func updateSessionTitleResult(
        id: String,
        title: String,
        webView: WKWebView
    ) async throws -> Bool {
        let result = try await webView.callAsyncJavaScript(
            "return await window.api.session.updateTitle({ id: id, title: title });",
            arguments: ["id": id, "title": title],
            contentWorld: .page
        )
        guard let response = result as? [String: Any],
              let success = response["success"] as? NSNumber else {
            throw ReloadFailure.unexpectedResponse(
                "session.updateTitle did not return { success: bool }: \(String(describing: result))"
            )
        }
        return success.boolValue
    }

    private func updateSessionTitle(id: String, title: String, webView: WKWebView) async throws {
        let success = try await updateSessionTitleResult(id: id, title: title, webView: webView)
        guard success else {
            throw ReloadFailure.unexpectedResponse(
                "session.updateTitle did not return { success: true } for \(id)"
            )
        }
    }

    private func updateSessionProject(
        id: String,
        projectId: String?,
        webView: WKWebView
    ) async throws {
        let result = try await webView.callAsyncJavaScript(
            "return await window.api.session.updateProject({ id: id, projectId: projectId });",
            arguments: ["id": id, "projectId": projectId as Any],
            contentWorld: .page
        )
        guard let response = result as? [String: Any],
              (response["success"] as? NSNumber)?.boolValue == true else {
            throw ReloadFailure.unexpectedResponse(
                "session.updateProject did not return { success: true }: \(String(describing: result))"
            )
        }
    }

    private func deleteSession(id: String, webView: WKWebView) async throws {
        let result = try await webView.callAsyncJavaScript(
            "return await window.api.session.delete(id);",
            arguments: ["id": id],
            contentWorld: .page
        )
        guard let response = result as? [String: Any],
              (response["success"] as? NSNumber)?.boolValue == true else {
            throw ReloadFailure.unexpectedResponse(
                "session.delete did not return { success: true }: \(String(describing: result))"
            )
        }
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

private enum LocalAuthServerError: Error, CustomStringConvertible {
    case invalidPort(UInt16)
    case startTimeout
    case nextRequestTimeout

    var description: String {
        switch self {
        case .invalidPort(let port):
            return "Invalid local test HTTP port: \(port)"
        case .startTimeout:
            return "Timed out starting local test HTTP server"
        case .nextRequestTimeout:
            return "Timed out waiting for local provider HTTP request"
        }
    }
}

private struct LocalAuthCapturedRequest {
    let path: String
    let authorization: String
}

private final class LocalAuthCaptureServer {
    private let port: UInt16
    private let queue = DispatchQueue(label: "shuvix-test-local-auth-server")
    private let lock = NSLock()
    private var listener: NWListener?
    private var requests: [LocalAuthCapturedRequest] = []

    init(port: UInt16) {
        self.port = port
    }

    func start() throws {
        guard let nwPort = NWEndpoint.Port(rawValue: port) else {
            throw LocalAuthServerError.invalidPort(port)
        }
        let parameters = NWParameters.tcp
        parameters.allowLocalEndpointReuse = true
        let listener = try NWListener(using: parameters, on: nwPort)
        let ready = DispatchSemaphore(value: 0)
        var startError: Error?
        listener.stateUpdateHandler = { state in
            switch state {
            case .ready:
                ready.signal()
            case .failed(let error):
                startError = error
                ready.signal()
            default:
                break
            }
        }
        listener.newConnectionHandler = { [weak self] connection in
            self?.handle(connection)
        }
        listener.start(queue: queue)
        if ready.wait(timeout: .now() + 5) == .timedOut {
            listener.cancel()
            throw LocalAuthServerError.startTimeout
        }
        if let startError {
            listener.cancel()
            throw startError
        }
        self.listener = listener
    }

    func stop() {
        listener?.cancel()
        listener = nil
    }

    private func handle(_ connection: NWConnection) {
        connection.start(queue: queue)
        receiveRequest(connection: connection, buffer: Data())
    }

    private func receiveRequest(connection: NWConnection, buffer: Data) {
        connection.receive(minimumIncompleteLength: 1, maximumLength: 65_536) { [weak self] data, _, isComplete, error in
            guard let self else {
                connection.cancel()
                return
            }
            var next = buffer
            if let data {
                next.append(data)
            }
            let delimiter = Data("\r\n\r\n".utf8)
            guard let headerRange = next.range(of: delimiter) else {
                if isComplete || error != nil {
                    connection.cancel()
                    return
                }
                self.receiveRequest(connection: connection, buffer: next)
                return
            }
            let headerData = next.subdata(in: 0..<headerRange.lowerBound)
            let headersText = String(data: headerData, encoding: .utf8) ?? ""
            let lines = headersText.components(separatedBy: "\r\n")
            var contentLength = 0
            for line in lines where line.lowercased().hasPrefix("content-length:") {
                let value = line
                    .components(separatedBy: ":")
                    .dropFirst()
                    .joined(separator: ":")
                    .trimmingCharacters(in: .whitespaces)
                contentLength = Int(value) ?? 0
            }
            let bodyBytes = next.count - headerRange.upperBound
            if bodyBytes < contentLength && !isComplete && error == nil {
                self.receiveRequest(connection: connection, buffer: next)
                return
            }
            let requestLine = lines.first ?? ""
            let parts = requestLine.components(separatedBy: " ")
            let path = parts.count >= 2 ? parts[1] : "/"
            let authorization = lines.first { $0.lowercased().hasPrefix("authorization:") }?
                .components(separatedBy: ":")
                .dropFirst()
                .joined(separator: ":")
                .trimmingCharacters(in: .whitespaces) ?? ""
            self.record(path: path, authorization: authorization)
            self.respond(connection: connection, path: path)
        }
    }

    private func respond(connection: NWConnection, path: String) {
        let response: String
        if path.contains("/chat/completions") {
            let chunks = [
                #"data: {"id":"chatcmpl-local","object":"chat.completion.chunk","created":1,"model":"local-test","choices":[{"index":0,"delta":{"role":"assistant","content":"offline-ok"},"finish_reason":null}]}"#,
                #"data: {"id":"chatcmpl-local","object":"chat.completion.chunk","created":1,"model":"local-test","choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":1,"completion_tokens":1,"total_tokens":2}}"#,
                "data: [DONE]"
            ]
            let body = chunks.joined(separator: "\n\n") + "\n\n"
            response = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\n" +
                "Cache-Control: no-cache\r\nConnection: close\r\n\r\n\(body)"
        } else {
            let body = "{\"data\":[{\"id\":\"server-model\"}]}"
            response = "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n" +
                "Content-Length: \(body.utf8.count)\r\nConnection: close\r\n\r\n\(body)"
        }
        connection.send(content: Data(response.utf8), completion: .contentProcessed { _ in
            connection.cancel()
        })
    }

    private func record(path: String, authorization: String) {
        lock.lock()
        requests.append(LocalAuthCapturedRequest(path: path, authorization: authorization))
        lock.unlock()
    }

    func waitForNextRequest(timeout: TimeInterval = 15) async throws -> LocalAuthCapturedRequest {
        let deadline = Date().addingTimeInterval(timeout)
        while Date() < deadline {
            lock.lock()
            if !requests.isEmpty {
                let value = requests.removeFirst()
                lock.unlock()
                return value
            }
            lock.unlock()
            try await Task.sleep(nanoseconds: 50_000_000)
        }
        throw LocalAuthServerError.nextRequestTimeout
    }
}
