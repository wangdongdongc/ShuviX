import Capacitor
import XCTest
@testable import App

final class ShuviXSqlitePluginTests: XCTestCase {
    private enum CallOutcome {
        case resolved([String: Any])
        case rejected(String)
    }

    private enum TestFailure: Error {
        case missingCallback
        case unexpectedCallback(String)
        case malformedResponse(String)
    }

    private final class CallRecorder {
        let expectation = XCTestExpectation(description: "ShuviXSqlite callback")
        private let lock = NSLock()
        private var storedOutcome: CallOutcome?
        private var completions = 0

        init() {
            expectation.assertForOverFulfill = true
        }

        func finish(_ outcome: CallOutcome) {
            lock.lock()
            completions += 1
            if storedOutcome == nil {
                storedOutcome = outcome
            }
            lock.unlock()
            // A second resolve/reject over-fulfills the expectation and fails the test.
            expectation.fulfill()
        }

        var outcome: CallOutcome? {
            lock.lock()
            defer { lock.unlock() }
            return storedOutcome
        }

        var callbackCount: Int {
            lock.lock()
            defer { lock.unlock() }
            return completions
        }
    }

    private var plugin: ShuviXSqlitePlugin!
    private var testID: String!
    private var documents: URL!
    private var root: URL!
    private var stateBackup: (url: URL, data: Data?)?

    override func setUpWithError() throws {
        try super.setUpWithError()
        plugin = ShuviXSqlitePlugin()
        testID = UUID().uuidString
        documents = try FileManager.default.url(
            for: .documentDirectory,
            in: .userDomainMask,
            appropriateFor: nil,
            create: true
        )
        root = documents.appendingPathComponent("shuvix", isDirectory: true).standardizedFileURL
        try FileManager.default.createDirectory(
            at: root.appendingPathComponent("sessions", isDirectory: true),
            withIntermediateDirectories: true
        )
    }

    override func tearDownWithError() throws {
        // Drop the plugin first so a failed test cannot leave an open handle blocking cleanup.
        plugin = nil
        let fileManager = FileManager.default
        let sessions = root.appendingPathComponent("sessions", isDirectory: true)
        for name in [testID!, "\(testID!)-other"] {
            let base = sessions.appendingPathComponent("\(name).sqlite").path
            for path in [base, base + "-wal", base + "-shm"] {
                try? fileManager.removeItem(atPath: path)
            }
        }
        try? fileManager.removeItem(at: sessions.appendingPathComponent("\(testID!).txt"))
        try? fileManager.removeItem(at: sessions.appendingPathComponent("link-\(testID!)"))
        let rootDatabase = root.appendingPathComponent("\(testID!).db").path
        for path in [rootDatabase, rootDatabase + "-wal", rootDatabase + "-shm"] {
            try? fileManager.removeItem(atPath: path)
        }
        try? fileManager.removeItem(at: documents.appendingPathComponent("\(testID!).sqlite"))
        try? fileManager.removeItem(at: documents.appendingPathComponent("\(testID!)-external.db"))
        try? fileManager.removeItem(at: documents.appendingPathComponent("outside-\(testID!)"))
        try? fileManager.removeItem(at: documents.appendingPathComponent("shuvix-evil-\(testID!)"))
        if let stateBackup {
            if let data = stateBackup.data {
                try? data.write(to: stateBackup.url, options: .atomic)
            } else {
                try? fileManager.removeItem(at: stateBackup.url)
            }
        }
        try super.tearDownWithError()
    }

    /// Every RPC goes through a real CAPPluginCall. Async fulfillment never blocks the main thread;
    /// the finite timeout and assertForOverFulfill reject hangs and double resolve/reject.
    private func perform(_ method: String, _ options: [String: Any]) async throws -> CallOutcome {
        let recorder = CallRecorder()
        let call = CAPPluginCall(
            callbackId: UUID().uuidString,
            methodName: method,
            options: options,
            success: { result, _ in
                recorder.finish(.resolved(result?.data ?? [:]))
            },
            error: { error in
                recorder.finish(.rejected(error?.message ?? "Unknown Capacitor error"))
            }
        )!

        switch method {
        case "open": plugin.open(call)
        case "close": plugin.close(call)
        case "exec": plugin.exec(call)
        case "run": plugin.run(call)
        case "query": plugin.query(call)
        case "exists": plugin.exists(call)
        case "delete": plugin.delete(call)
        case "reset": plugin.reset(call)
        default: throw TestFailure.unexpectedCallback("Unknown test method \(method)")
        }

        await fulfillment(of: [recorder.expectation], timeout: 5.0)
        guard recorder.callbackCount == 1, let outcome = recorder.outcome else {
            throw TestFailure.missingCallback
        }
        return outcome
    }

    private func resolved(_ method: String, _ options: [String: Any]) async throws -> [String: Any] {
        switch try await perform(method, options) {
        case .resolved(let data): return data
        case .rejected(let message):
            throw TestFailure.unexpectedCallback("\(method) rejected: \(message)")
        }
    }

    @discardableResult
    private func rejected(
        _ method: String,
        _ options: [String: Any]
    ) async throws -> String {
        switch try await perform(method, options) {
        case .resolved:
            throw TestFailure.unexpectedCallback("\(method) unexpectedly resolved")
        case .rejected(let message):
            XCTAssertFalse(message.isEmpty)
            return message
        }
    }

    private func envelope(_ key: String, _ value: String) -> JSObject {
        [key: value]
    }

    private func openDatabase(_ path: String, foreignKeys: Bool? = nil) async throws -> String {
        var options: [String: Any] = ["path": path]
        if let foreignKeys {
            options["foreignKeys"] = foreignKeys
        }
        let result = try await resolved("open", options)
        guard let id = result["connectionId"] as? String, !id.isEmpty else {
            throw TestFailure.malformedResponse("open returned no connectionId")
        }
        return id
    }

    private func resetConnections() async throws {
        _ = try await resolved("reset", [:])
    }

    private func closeDatabase(_ id: String) async throws {
        _ = try await resolved("close", ["connectionId": id])
    }

    private func exec(_ id: String, _ sql: String) async throws {
        _ = try await resolved("exec", ["connectionId": id, "sql": sql])
    }

    @discardableResult
    private func run(_ id: String, _ sql: String, _ values: JSArray = []) async throws -> Int {
        let result = try await resolved(
            "run",
            ["connectionId": id, "sql": sql, "values": values]
        )
        guard let changes = result["changes"] as? NSNumber else {
            throw TestFailure.malformedResponse("run returned no numeric changes")
        }
        return changes.intValue
    }

    private func rows(
        _ id: String,
        _ sql: String,
        _ values: JSArray = []
    ) async throws -> [[String: Any]] {
        let result = try await resolved(
            "query",
            ["connectionId": id, "sql": sql, "values": values]
        )
        guard let rows = result["rows"] as? [[String: Any]] else {
            throw TestFailure.malformedResponse("query returned no rows array")
        }
        return rows
    }

    private func exists(_ path: String) async throws -> Bool {
        let result = try await resolved("exists", ["path": path])
        guard let exists = result["exists"] as? NSNumber else {
            throw TestFailure.malformedResponse("exists returned no Boolean")
        }
        return exists.boolValue
    }

    func testOpenUsesBundledSQLite3534AndCreatesStrictTable() async throws {
        let path = "sessions/\(testID!).sqlite"
        let id = try await openDatabase(path)
        XCTAssertFalse(id.isEmpty)

        let versionRows = try await rows(id, "SELECT sqlite_version() AS version")
        XCTAssertEqual(versionRows.count, 1)
        XCTAssertEqual(versionRows[0]["version"] as? String, "3.53.4")

        try await exec(
            id,
            "CREATE TABLE strict_items (id INTEGER PRIMARY KEY, value TEXT NOT NULL) STRICT"
        )
        let schema = try await rows(
            id,
            "SELECT sql FROM sqlite_master WHERE name = 'strict_items'"
        )
        XCTAssertTrue((schema[0]["sql"] as? String)?.contains("STRICT") == true)
        try await closeDatabase(id)
    }

    func testRunQueryValuesAndChangesRoundTripThroughCapacitor() async throws {
        let id = try await openDatabase("sessions/\(testID!).sqlite")
        try await exec(
            id,
            """
            CREATE TABLE values_test (
                null_value, int_value INTEGER, real_value REAL, text_value TEXT,
                empty_blob BLOB, nonempty_blob BLOB, big_value INTEGER
            )
            """
        )
        let text = "零\0一 😀 e\u{301}"
        let bytes = Data([0, 1, 2, 127, 128, 255])
        let big = "9223372036854775807"

        let changes = try await run(
            id,
            "INSERT INTO values_test VALUES (?, ?, ?, ?, ?, ?, ?)",
            [
                NSNull(),
                envelope("$shuvixInt", "42"),
                NSNumber(value: 1.25),
                text,
                envelope("$shuvixBlob", ""),
                envelope("$shuvixBlob", bytes.base64EncodedString()),
                envelope("$shuvixBigInt", big)
            ]
        )
        XCTAssertEqual(changes, 1, "runCounted's native run result must expose SQLite changes")

        let result = try await rows(id, "SELECT * FROM values_test")
        XCTAssertEqual(result.count, 1)
        let row = result[0]
        XCTAssertTrue(row["null_value"] is NSNull)
        XCTAssertEqual((row["int_value"] as? NSNumber)?.int64Value, 42)
        XCTAssertEqual((row["real_value"] as? NSNumber)?.doubleValue, 1.25)
        XCTAssertEqual(row["text_value"] as? String, text)
        XCTAssertEqual((row["empty_blob"] as? [String: String])?["$shuvixBlob"], "")
        XCTAssertEqual(
            (row["nonempty_blob"] as? [String: String])?["$shuvixBlob"],
            bytes.base64EncodedString()
        )
        XCTAssertEqual((row["big_value"] as? [String: String])?["$shuvixBigInt"], big)
        try await closeDatabase(id)
    }

    func testTransactionsRollbackCommitAndCloseContract() async throws {
        let id = try await openDatabase("sessions/\(testID!).sqlite")
        try await exec(id, "CREATE TABLE events (value TEXT)")

        try await exec(id, "BEGIN IMMEDIATE")
        let rolledBackChanges = try await run(id, "INSERT INTO events VALUES (?)", ["rolled back"])
        XCTAssertEqual(rolledBackChanges, 1)
        try await exec(id, "ROLLBACK")
        var count = try await rows(id, "SELECT COUNT(*) AS count FROM events")
        XCTAssertEqual((count[0]["count"] as? NSNumber)?.intValue, 0)

        try await exec(id, "BEGIN IMMEDIATE")
        let committedChanges = try await run(id, "INSERT INTO events VALUES (?)", ["committed"])
        XCTAssertEqual(committedChanges, 1)
        try await exec(id, "COMMIT")
        count = try await rows(id, "SELECT COUNT(*) AS count FROM events")
        XCTAssertEqual((count[0]["count"] as? NSNumber)?.intValue, 1)

        try await closeDatabase(id)
        try await closeDatabase(id) // Unknown/already-closed ids are idempotent in the plugin.
        let message = try await rejected(
            "query",
            ["connectionId": id, "sql": "SELECT 1", "values": JSArray()]
        )
        XCTAssertTrue(message.contains("closed or unknown"))
    }

    func testExistsMainFileAndDeleteSidecarsWithoutTouchingNeighbors() async throws {
        let path = "sessions/\(testID!).sqlite"
        let otherPath = "sessions/\(testID!)-other.sqlite"
        let existsBeforeOpen = try await exists(path)
        XCTAssertFalse(existsBeforeOpen)
        let id = try await openDatabase(path)
        let otherID = try await openDatabase(otherPath)
        try await closeDatabase(id)
        try await closeDatabase(otherID)

        let database = root.appendingPathComponent(path)
        let actualWal = URL(fileURLWithPath: database.path + "-wal")
        let actualSHM = URL(fileURLWithPath: database.path + "-shm")
        try Data("wal".utf8).write(to: actualWal)
        try Data("shm".utf8).write(to: actualSHM)
        let existsWithMainFile = try await exists(path)
        XCTAssertTrue(existsWithMainFile)

        try fileManager.removeItem(at: database)
        let existsWithOnlySidecars = try await exists(path)
        XCTAssertFalse(existsWithOnlySidecars, "WAL/SHM without the main file must not count")
        try Data("main".utf8).write(to: database)
        let existsAfterRestoringMainFile = try await exists(path)
        XCTAssertTrue(existsAfterRestoringMainFile)

        let stateURL = root.appendingPathComponent("ios-state.json")
        stateBackup = (stateURL, try? Data(contentsOf: stateURL))
        let state = Data("state-\(testID!)".utf8)
        try state.write(to: stateURL, options: .atomic)
        let otherData = try Data(contentsOf: root.appendingPathComponent(otherPath))

        _ = try await resolved("delete", ["path": path])

        for suffix in ["", "-wal", "-shm"] {
            XCTAssertFalse(fileManager.fileExists(atPath: database.path + suffix))
        }
        XCTAssertTrue(fileManager.fileExists(atPath: root.appendingPathComponent(otherPath).path))
        XCTAssertEqual(try Data(contentsOf: root.appendingPathComponent(otherPath)), otherData)
        XCTAssertEqual(try Data(contentsOf: stateURL), state)
    }

    func testRootLevelNewDatabaseLifecycleAndRootBoundaries() async throws {
        let path = "\(testID!).db"
        let database = root.appendingPathComponent(path)
        XCTAssertEqual(database.deletingLastPathComponent().standardizedFileURL.path, root.path)
        XCTAssertFalse(fileManager.fileExists(atPath: database.path))

        let id = try await openDatabase(path)
        try await exec(
            id,
            "CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)"
        )
        let schema = try await rows(
            id,
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'settings'"
        )
        XCTAssertEqual(schema.count, 1)
        try await closeDatabase(id)
        let existsAfterClose = try await exists(path)
        XCTAssertTrue(existsAfterClose)

        _ = try await resolved("delete", ["path": path])
        let existsAfterDelete = try await exists(path)
        XCTAssertFalse(existsAfterDelete)
        XCTAssertFalse(fileManager.fileExists(atPath: database.path))

        let externalPath = "../\(testID!)-external.db"
        for method in ["open", "exists", "delete"] {
            try await rejected(method, ["path": "."])
            try await rejected(method, ["path": externalPath])
        }
        XCTAssertTrue(fileManager.fileExists(atPath: root.path))
        XCTAssertFalse(
            fileManager.fileExists(
                atPath: documents.appendingPathComponent("\(testID!)-external.db").path
            )
        )
    }

    func testUnsafePathsAndExternalSymlinkRejectWithoutChangingSentinels() async throws {
        let sentinel = Data("do-not-modify-\(testID!)".utf8)
        let parentEscape = documents.appendingPathComponent("\(testID!).sqlite")
        try sentinel.write(to: parentEscape)
        try await rejected("open", ["path": "../\(testID!).sqlite"])
        XCTAssertEqual(try Data(contentsOf: parentEscape), sentinel)

        let sibling = documents.appendingPathComponent("shuvix-evil-\(testID!)", isDirectory: true)
        try fileManager.createDirectory(at: sibling, withIntermediateDirectories: true)
        let siblingSentinel = sibling.appendingPathComponent("sentinel.sqlite")
        try sentinel.write(to: siblingSentinel)
        try await rejected(
            "open",
            ["path": "../shuvix-evil-\(testID!)/sentinel.sqlite"]
        )
        XCTAssertEqual(try Data(contentsOf: siblingSentinel), sentinel)

        let nonDatabase = root.appendingPathComponent("sessions/\(testID!).txt")
        try await rejected("open", ["path": "sessions/\(testID!).txt"])
        XCTAssertFalse(fileManager.fileExists(atPath: nonDatabase.path))

        let outside = documents.appendingPathComponent("outside-\(testID!)", isDirectory: true)
        try fileManager.createDirectory(at: outside, withIntermediateDirectories: true)
        let outsideSentinel = outside.appendingPathComponent("sentinel.sqlite")
        try sentinel.write(to: outsideSentinel)
        let link = root.appendingPathComponent("sessions/link-\(testID!)", isDirectory: true)
        try fileManager.createSymbolicLink(at: link, withDestinationURL: outside)

        try await rejected("open", ["path": "sessions/link-\(testID!)/escaped.sqlite"])

        XCTAssertEqual(try Data(contentsOf: outsideSentinel), sentinel)
        XCTAssertFalse(fileManager.fileExists(atPath: outside.appendingPathComponent("escaped.sqlite").path))
    }

    func testOpenForeignKeysDefaultsOnAndCanBeDisabled() async throws {
        let defaultID = try await openDatabase("sessions/\(testID!).sqlite")
        var result = try await rows(defaultID, "PRAGMA foreign_keys")
        XCTAssertEqual((result[0]["foreign_keys"] as? NSNumber)?.intValue, 1)
        try await closeDatabase(defaultID)

        let disabledID = try await openDatabase(
            "sessions/\(testID!)-other.sqlite",
            foreignKeys: false
        )
        result = try await rows(disabledID, "PRAGMA foreign_keys")
        XCTAssertEqual((result[0]["foreign_keys"] as? NSNumber)?.intValue, 0)
        try await closeDatabase(disabledID)
    }

    func testOpenFailurePreservesDriverDetailAndSamePathCanReopen() async throws {
        let path = "\(testID!).db"
        let database = root.appendingPathComponent(path, isDirectory: true)
        try fileManager.createDirectory(at: database, withIntermediateDirectories: false)

        let message = try await rejected("open", ["path": path])

        XCTAssertTrue(message.contains("sqlite3_open_v2 failed"), message)
        XCTAssertTrue(
            message.contains("unable to open database file"),
            "Expected the actual SQLite driver detail, got: \(message)"
        )

        try fileManager.removeItem(at: database)
        let id = try await openDatabase(path)
        XCTAssertFalse(id.isEmpty)
        try await closeDatabase(id)
    }

    func testResetRollsBackInvalidatesOldIDsAndReopensBothPaths() async throws {
        let paths = [
            "sessions/\(testID!).sqlite",
            "sessions/\(testID!)-other.sqlite"
        ]
        let firstID = try await openDatabase(paths[0])
        let secondID = try await openDatabase(paths[1])

        for id in [firstID, secondID] {
            try await exec(id, "CREATE TABLE items (value TEXT NOT NULL)")
            try await run(id, "INSERT INTO items VALUES (?)", ["committed"])
            try await exec(id, "BEGIN IMMEDIATE")
            try await run(id, "INSERT INTO items VALUES (?)", ["uncommitted"])
        }

        try await resetConnections()

        for id in [firstID, secondID] {
            let execMessage = try await rejected(
                "exec",
                ["connectionId": id, "sql": "SELECT 1"]
            )
            let runMessage = try await rejected(
                "run",
                ["connectionId": id, "sql": "INSERT INTO items VALUES ('late')", "values": JSArray()]
            )
            let queryMessage = try await rejected(
                "query",
                ["connectionId": id, "sql": "SELECT * FROM items", "values": JSArray()]
            )
            for message in [execMessage, runMessage, queryMessage] {
                XCTAssertTrue(message.contains("closed or unknown"))
            }
        }

        let reopenedFirst = try await openDatabase(paths[0])
        let reopenedSecond = try await openDatabase(paths[1])
        XCTAssertNotEqual(reopenedFirst, firstID)
        XCTAssertNotEqual(reopenedSecond, secondID)
        for id in [reopenedFirst, reopenedSecond] {
            let persisted = try await rows(id, "SELECT value FROM items ORDER BY rowid")
            XCTAssertEqual(persisted.count, 1)
            XCTAssertEqual(persisted[0]["value"] as? String, "committed")
            try await closeDatabase(id)
        }
    }

    func testEmptyAndConsecutiveResetAreIdempotent() async throws {
        try await resetConnections()
        try await resetConnections()

        let id = try await openDatabase("sessions/\(testID!).sqlite")
        try await exec(id, "CREATE TABLE items (value TEXT)")
        try await resetConnections()
        try await resetConnections()
        let message = try await rejected(
            "query",
            ["connectionId": id, "sql": "SELECT 1", "values": JSArray()]
        )
        XCTAssertTrue(message.contains("closed or unknown"))

        let reopened = try await openDatabase("sessions/\(testID!).sqlite")
        let tables = try await rows(reopened, "SELECT name FROM sqlite_master WHERE name = 'items'")
        XCTAssertEqual(tables.count, 1)
        try await closeDatabase(reopened)
    }

    private var fileManager: FileManager { FileManager.default }
}
