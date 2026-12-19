import Foundation
import Capacitor
// Pin SQLite instead of using the OS version: pi-durable requires STRICT tables (SQLite 3.37+),
// while early iOS 15 releases ship 3.36. The same build also keeps SQL behavior consistent later.
import SQLiteSwiftCSQLite

private let shuvixSqliteTransient = unsafeBitCast(-1, to: sqlite3_destructor_type.self)
private let shuvixMaxSafeInteger = Int64(9_007_199_254_740_991)

private enum ShuviXSqliteValue {
    case null
    case integer(Int64)
    case real(Double)
    case text(String)
    case blob(Data)
}

/// Native SQLite connections for the portable chord `SqliteDatabase` JavaScript adapter.
/// All calls share one native serial queue; the JS adapter additionally holds a per-connection
/// queue across a whole transaction so unrelated calls cannot interleave with it.
@objc(ShuviXSqlitePlugin)
public class ShuviXSqlitePlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "ShuviXSqlitePlugin"
    public let jsName = "ShuviXSqlite"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "open", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "close", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "exec", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "run", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "query", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "exists", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "delete", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "reset", returnType: CAPPluginReturnPromise)
    ]

    private let queue = DispatchQueue(label: "dev.shuvix.ios.sqlite", qos: .userInitiated)
    private var connections: [String: OpaquePointer] = [:]
    private var connectionPaths: [String: String] = [:]

    deinit {
        for connection in connections.values {
            sqlite3_close_v2(connection)
        }
    }

    private func failure(_ message: String, code: Int32 = 1) -> NSError {
        NSError(
            domain: "ShuviXSqlite",
            code: Int(code),
            userInfo: [NSLocalizedDescriptionKey: message]
        )
    }

    private func sqliteFailure(_ operation: String, _ db: OpaquePointer?, _ code: Int32) -> NSError {
        let detail: String
        if let db, let pointer = sqlite3_errmsg(db) {
            detail = String(cString: pointer)
        } else {
            detail = "SQLite error \(code)"
        }
        return failure("\(operation): \(detail)", code: code)
    }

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

    private func resolveSafe(_ relativePath: String) throws -> URL {
        guard !relativePath.utf8.contains(0) else {
            throw failure("Database path contains NUL")
        }
        let lexicalRoot = try baseDir()
        let root = lexicalRoot.resolvingSymlinksInPath().standardizedFileURL
        // A replaced root must never redirect database writes outside Documents/shuvix.
        guard root.path == lexicalRoot.path else {
            throw failure("Database root must not be a symbolic link")
        }
        func isInsideRoot(_ url: URL) -> Bool {
            // The nearest existing ancestor of a new root-level database is the root itself.
            url.path == root.path || url.path.hasPrefix(root.path + "/")
        }

        let cleaned = relativePath.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        guard !cleaned.isEmpty else {
            throw failure("Database path is empty")
        }
        let lexicalTarget = root.appendingPathComponent(cleaned).standardizedFileURL
        guard isInsideRoot(lexicalTarget) else {
            throw failure("Database path escapes shuvix root")
        }
        let target = lexicalTarget.resolvingSymlinksInPath().standardizedFileURL
        guard isInsideRoot(target), ["sqlite", "sqlite3", "db"].contains(target.pathExtension) else {
            throw failure("Database path escapes shuvix root or is not a SQLite database")
        }

        // `resolvingSymlinksInPath` alone is not sufficient for a file that does not exist yet:
        // verify the nearest existing ancestor as well, so a symlinked parent cannot escape.
        var ancestor = target
        while !FileManager.default.fileExists(atPath: ancestor.path), ancestor.path != root.path {
            ancestor = ancestor.deletingLastPathComponent()
        }
        guard isInsideRoot(ancestor.resolvingSymlinksInPath().standardizedFileURL) else {
            throw failure("Database parent escapes shuvix root through a symbolic link")
        }
        return target
    }

    private func connection(_ id: String) throws -> OpaquePointer {
        guard let db = connections[id] else {
            throw failure("SQLite connection is closed or unknown: \(id)")
        }
        return db
    }

    private func exec(_ db: OpaquePointer, _ sql: String) throws {
        var errorPointer: UnsafeMutablePointer<Int8>?
        let result = sqlite3_exec(db, sql, nil, nil, &errorPointer)
        guard result == SQLITE_OK else {
            let detail = errorPointer.map { String(cString: $0) }
            sqlite3_free(errorPointer)
            if let detail {
                throw failure("SQL exec failed: \(detail)", code: result)
            }
            throw sqliteFailure("SQL exec failed", db, result)
        }
    }

    private func decodeValue(_ raw: Any) throws -> ShuviXSqliteValue {
        if raw is NSNull { return .null }
        if let object = raw as? [String: Any] {
            if let text = object["$shuvixInt"] as? String {
                guard let value = Int64(text) else { throw failure("Invalid SQLite integer: \(text)") }
                return .integer(value)
            }
            if let text = object["$shuvixBigInt"] as? String {
                guard let value = Int64(text) else { throw failure("Invalid SQLite bigint: \(text)") }
                return .integer(value)
            }
            if let text = object["$shuvixBlob"] as? String {
                guard let value = Data(base64Encoded: text) else { throw failure("Invalid SQLite blob") }
                return .blob(value)
            }
        }
        if let value = raw as? String { return .text(value) }
        if let value = raw as? NSNumber { return .real(value.doubleValue) }
        throw failure("Unsupported SQLite bind value: \(type(of: raw))")
    }

    private func bind(_ raw: Any, at index: Int32, to statement: OpaquePointer, db: OpaquePointer) throws {
        let result: Int32
        switch try decodeValue(raw) {
        case .null:
            result = sqlite3_bind_null(statement, index)
        case .integer(let value):
            result = sqlite3_bind_int64(statement, index, value)
        case .real(let value):
            result = sqlite3_bind_double(statement, index, value)
        case .text(let value):
            result = sqlite3_bind_text(
                statement,
                index,
                (value as NSString).utf8String,
                Int32(value.lengthOfBytes(using: .utf8)),
                shuvixSqliteTransient
            )
        case .blob(let value):
            if value.isEmpty {
                result = sqlite3_bind_zeroblob(statement, index, 0)
            } else {
                let bytes = [UInt8](value)
                result = sqlite3_bind_blob(
                    statement,
                    index,
                    bytes,
                    Int32(bytes.count),
                    shuvixSqliteTransient
                )
            }
        }
        guard result == SQLITE_OK else {
            throw sqliteFailure("sqlite3_bind failed at parameter \(index)", db, result)
        }
    }

    private func prepare(_ db: OpaquePointer, _ sql: String, _ values: [Any]) throws -> OpaquePointer {
        var statement: OpaquePointer?
        let result = sqlite3_prepare_v2(db, sql, -1, &statement, nil)
        guard result == SQLITE_OK, let statement else {
            throw sqliteFailure("sqlite3_prepare_v2 failed", db, result)
        }
        do {
            for (offset, value) in values.enumerated() {
                try bind(value, at: Int32(offset + 1), to: statement, db: db)
            }
            return statement
        } catch {
            sqlite3_finalize(statement)
            throw error
        }
    }

    private func run(_ db: OpaquePointer, _ sql: String, _ values: [Any]) throws -> Int {
        let statement = try prepare(db, sql, values)
        defer { sqlite3_finalize(statement) }
        let result = sqlite3_step(statement)
        guard result == SQLITE_DONE else {
            throw sqliteFailure("sqlite3_step failed", db, result)
        }
        return Int(sqlite3_changes(db))
    }

    private func columnValue(_ statement: OpaquePointer, _ index: Int32) -> Any {
        switch sqlite3_column_type(statement, index) {
        case SQLITE_INTEGER:
            let value = sqlite3_column_int64(statement, index)
            if value >= -shuvixMaxSafeInteger && value <= shuvixMaxSafeInteger {
                return NSNumber(value: value)
            }
            return ["$shuvixBigInt": String(value)]
        case SQLITE_FLOAT:
            return NSNumber(value: sqlite3_column_double(statement, index))
        case SQLITE_TEXT:
            let count = Int(sqlite3_column_bytes(statement, index))
            guard count > 0, let pointer = sqlite3_column_text(statement, index) else { return "" }
            return String(decoding: UnsafeBufferPointer(start: pointer, count: count), as: UTF8.self)
        case SQLITE_BLOB:
            let count = Int(sqlite3_column_bytes(statement, index))
            let data: Data
            if count == 0 {
                data = Data()
            } else if let pointer = sqlite3_column_blob(statement, index) {
                data = Data(bytes: pointer, count: count)
            } else {
                data = Data()
            }
            return ["$shuvixBlob": data.base64EncodedString()]
        default:
            return NSNull()
        }
    }

    private func query(_ db: OpaquePointer, _ sql: String, _ values: [Any]) throws -> [[String: Any]] {
        let statement = try prepare(db, sql, values)
        defer { sqlite3_finalize(statement) }
        let columnCount = sqlite3_column_count(statement)
        var rows: [[String: Any]] = []
        while true {
            let result = sqlite3_step(statement)
            if result == SQLITE_DONE { break }
            guard result == SQLITE_ROW else {
                throw sqliteFailure("sqlite3_step failed", db, result)
            }
            var row: [String: Any] = [:]
            for index in 0..<columnCount {
                guard let namePointer = sqlite3_column_name(statement, index) else { continue }
                row[String(cString: namePointer)] = columnValue(statement, index)
            }
            rows.append(row)
        }
        return rows
    }

    @objc func open(_ call: CAPPluginCall) {
        guard let relativePath = call.getString("path") else {
            call.reject("Missing database path")
            return
        }
        queue.async {
            do {
                let url = try self.resolveSafe(relativePath)
                guard !self.connectionPaths.values.contains(url.path) else {
                    throw self.failure("Database is already open: \(relativePath)")
                }
                try FileManager.default.createDirectory(
                    at: url.deletingLastPathComponent(),
                    withIntermediateDirectories: true
                )
                var db: OpaquePointer?
                let flags = SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE | SQLITE_OPEN_FULLMUTEX
                let result = sqlite3_open_v2(url.path, &db, flags, nil)
                guard result == SQLITE_OK, let db else {
                    // Preserve the driver error before closing the handle it belongs to.
                    let openError = self.sqliteFailure("sqlite3_open_v2 failed", db, result)
                    if db != nil { sqlite3_close_v2(db) }
                    throw openError
                }
                do {
                    try self.exec(db, "PRAGMA journal_mode = WAL")
                    try self.exec(db, "PRAGMA synchronous = NORMAL")
                    try self.exec(db, "PRAGMA busy_timeout = 5000")
                    let foreignKeys = call.getBool("foreignKeys") ?? true
                    try self.exec(db, "PRAGMA foreign_keys = \(foreignKeys ? "ON" : "OFF")")
                } catch {
                    sqlite3_close_v2(db)
                    throw error
                }
                let id = UUID().uuidString
                self.connections[id] = db
                self.connectionPaths[id] = url.path
                call.resolve(["connectionId": id])
            } catch {
                call.reject(error.localizedDescription)
            }
        }
    }

    @objc func close(_ call: CAPPluginCall) {
        guard let id = call.getString("connectionId") else {
            call.reject("Missing connectionId")
            return
        }
        queue.async {
            guard let db = self.connections.removeValue(forKey: id) else {
                call.resolve()
                return
            }
            self.connectionPaths.removeValue(forKey: id)
            // Match the Node adapter: fold committed WAL content back before the last close.
            try? self.exec(db, "PRAGMA wal_checkpoint(TRUNCATE)")
            sqlite3_close_v2(db)
            call.resolve()
        }
    }

    /// Invalidate every previous JavaScript owner after a full WKWebView reload.
    /// Queued SQL already submitted finishes first; any transaction still open is rolled back.
    @objc func reset(_ call: CAPPluginCall) {
        queue.async {
            let staleConnections = self.connections
            self.connections.removeAll()
            self.connectionPaths.removeAll()
            for (_, db) in staleConnections {
                try? self.exec(db, "ROLLBACK")
                try? self.exec(db, "PRAGMA wal_checkpoint(TRUNCATE)")
                sqlite3_close_v2(db)
            }
            call.resolve()
        }
    }

    @objc func exec(_ call: CAPPluginCall) {
        guard let id = call.getString("connectionId"), let sql = call.getString("sql") else {
            call.reject("Missing connectionId or sql")
            return
        }
        queue.async {
            do {
                try self.exec(try self.connection(id), sql)
                call.resolve()
            } catch {
                call.reject(error.localizedDescription)
            }
        }
    }

    @objc func run(_ call: CAPPluginCall) {
        guard let id = call.getString("connectionId"), let sql = call.getString("sql") else {
            call.reject("Missing connectionId or sql")
            return
        }
        let values = call.getArray("values") ?? []
        queue.async {
            do {
                let changes = try self.run(try self.connection(id), sql, values)
                call.resolve(["changes": changes])
            } catch {
                call.reject(error.localizedDescription)
            }
        }
    }

    @objc func query(_ call: CAPPluginCall) {
        guard let id = call.getString("connectionId"), let sql = call.getString("sql") else {
            call.reject("Missing connectionId or sql")
            return
        }
        let values = call.getArray("values") ?? []
        queue.async {
            do {
                let rows = try self.query(try self.connection(id), sql, values)
                call.resolve(["rows": rows])
            } catch {
                call.reject(error.localizedDescription)
            }
        }
    }

    @objc func exists(_ call: CAPPluginCall) {
        guard let relativePath = call.getString("path") else {
            call.reject("Missing database path")
            return
        }
        queue.async {
            do {
                let url = try self.resolveSafe(relativePath)
                var isDirectory: ObjCBool = false
                let exists = FileManager.default.fileExists(atPath: url.path, isDirectory: &isDirectory)
                call.resolve(["exists": exists && !isDirectory.boolValue])
            } catch {
                call.reject(error.localizedDescription)
            }
        }
    }

    @objc func delete(_ call: CAPPluginCall) {
        guard let relativePath = call.getString("path") else {
            call.reject("Missing database path")
            return
        }
        queue.async {
            do {
                let url = try self.resolveSafe(relativePath)
                guard !self.connectionPaths.values.contains(url.path) else {
                    throw self.failure("Cannot delete an open database: \(relativePath)")
                }
                for path in [url.path, url.path + "-wal", url.path + "-shm"] {
                    if FileManager.default.fileExists(atPath: path) {
                        try FileManager.default.removeItem(atPath: path)
                    }
                }
                call.resolve()
            } catch {
                call.reject(error.localizedDescription)
            }
        }
    }
}
