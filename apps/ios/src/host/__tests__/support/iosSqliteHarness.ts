import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, resolve, sep } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { openNodeSqliteDatabase } from '@earendil-works/chord/sqlite/node'
import type { SqliteDatabase, SqliteValue } from '@earendil-works/chord/sqlite'

/** JS 生产实现私有的桥接类型，在 fake RPC 边界独立声明一份。 */
export type NativeValue =
  | null
  | number
  | string
  | { $shuvixInt: string }
  | { $shuvixBigInt: string }
  | { $shuvixBlob: string }

export interface NativeSqliteRpc {
  open(options: { path: string; foreignKeys?: boolean }): Promise<{ connectionId: string }>
  close(options: { connectionId: string }): Promise<void>
  exec(options: { connectionId: string; sql: string }): Promise<void>
  run(options: {
    connectionId: string
    sql: string
    values: NativeValue[]
  }): Promise<{ changes: number }>
  query(options: {
    connectionId: string
    sql: string
    values: NativeValue[]
  }): Promise<{ rows: Array<Record<string, NativeValue>> }>
  exists(options: { path: string }): Promise<{ exists: boolean }>
  delete(options: { path: string }): Promise<void>
}

export interface Deferred<T> {
  promise: Promise<T>
  resolve(value: T): void
  reject(error: unknown): void
}

export function deferred<T>(): Deferred<T> {
  let resolvePromise!: (value: T) => void
  let rejectPromise!: (error: unknown) => void
  const promise = new Promise<T>((resolve, reject) => {
    resolvePromise = resolve
    rejectPromise = reject
  })
  return { promise, resolve: resolvePromise, reject: rejectPromise }
}

function fromNativeValue(value: NativeValue): SqliteValue {
  if (value === null || typeof value === 'string' || typeof value === 'number') return value
  if ('$shuvixInt' in value) return Number(value.$shuvixInt)
  if ('$shuvixBigInt' in value) return BigInt(value.$shuvixBigInt)
  return Uint8Array.from(Buffer.from(value.$shuvixBlob, 'base64'))
}

function toNativeValue(value: SqliteValue): NativeValue {
  if (value === null || typeof value === 'string' || typeof value === 'number') return value
  if (value instanceof Uint8Array) {
    return { $shuvixBlob: Buffer.from(value).toString('base64') }
  }
  return Number.isSafeInteger(Number(value)) && BigInt(value) === BigInt(Number(value))
    ? Number(value)
    : { $shuvixBigInt: value.toString() }
}

/**
 * 临时目录里的 Capacitor RPC 假后端。真实 SqliteStorage 与 IosSqliteDatabase 都照常运行；
 * 只有 Swift/RPC 的进程边界由 Node SQLite 替代。绝不供生产源码导入。
 */
export class NodeSqliteRpcHarness implements NativeSqliteRpc {
  private readonly connections = new Map<string, { db: SqliteDatabase; file: string }>()
  private nextConnectionId = 0

  private constructor(readonly root: string) {}

  static async create(): Promise<NodeSqliteRpcHarness> {
    return new NodeSqliteRpcHarness(await mkdtemp(resolve(tmpdir(), 'shuvix-ios-sqlite-')))
  }

  file(nativePath: string): string {
    const file = resolve(this.root, nativePath)
    if (file !== this.root && !file.startsWith(`${this.root}${sep}`)) {
      throw new Error(`Native path escaped the test sandbox: ${nativePath}`)
    }
    return file
  }

  private connection(connectionId: string): SqliteDatabase {
    const connection = this.connections.get(connectionId)
    if (!connection) throw new Error(`Unknown SQLite connection ${connectionId}`)
    return connection.db
  }

  async open({
    path,
    foreignKeys = true
  }: {
    path: string
    foreignKeys?: boolean
  }): Promise<{ connectionId: string }> {
    const file = this.file(path)
    const db = await openNodeSqliteDatabase(file)
    await db.exec(`PRAGMA foreign_keys = ${foreignKeys ? 'ON' : 'OFF'}`)
    const connectionId = `node-native-${++this.nextConnectionId}`
    this.connections.set(connectionId, { db, file })
    return { connectionId }
  }

  async close({ connectionId }: { connectionId: string }): Promise<void> {
    const connection = this.connections.get(connectionId)
    if (!connection) return
    this.connections.delete(connectionId)
    await connection.db.close()
  }

  async exec({ connectionId, sql }: { connectionId: string; sql: string }): Promise<void> {
    await this.connection(connectionId).exec(sql)
  }

  async run({
    connectionId,
    sql,
    values
  }: {
    connectionId: string
    sql: string
    values: NativeValue[]
  }): Promise<{ changes: number }> {
    const changes = await this.connection(connectionId).runCounted(
      sql,
      ...values.map(fromNativeValue)
    )
    return { changes }
  }

  async query({
    connectionId,
    sql,
    values
  }: {
    connectionId: string
    sql: string
    values: NativeValue[]
  }): Promise<{ rows: Array<Record<string, NativeValue>> }> {
    const rows = await this.connection(connectionId).all<Record<string, SqliteValue>>(
      sql,
      ...values.map(fromNativeValue)
    )
    return {
      rows: rows.map((row) =>
        Object.fromEntries(Object.entries(row).map(([key, value]) => [key, toNativeValue(value)]))
      )
    }
  }

  async exists({ path }: { path: string }): Promise<{ exists: boolean }> {
    return { exists: existsSync(this.file(path)) }
  }

  async delete({ path }: { path: string }): Promise<void> {
    const file = this.file(path)
    for (const suffix of ['', '-wal', '-shm']) {
      await rm(`${file}${suffix}`, { force: true })
    }
  }

  async writeNativeFile(nativePath: string, contents = 'test'): Promise<void> {
    const file = this.file(nativePath)
    await mkdir(dirname(file), { recursive: true })
    await writeFile(file, contents)
  }

  /** 独立 Node SQLite 连接，不经 fake RPC 或被测 driver。调用前关闭被测连接。 */
  readRows(nativePath: string, sql: string): Array<Record<string, unknown>> {
    const inspector = new DatabaseSync(this.file(nativePath), { readOnly: true })
    try {
      const statement = inspector.prepare(sql)
      statement.setReadBigInts(true)
      return statement.all().map((row) => ({ ...(row as Record<string, unknown>) }))
    } finally {
      inspector.close()
    }
  }

  async dispose(): Promise<void> {
    for (const [connectionId, connection] of this.connections) {
      this.connections.delete(connectionId)
      await connection.db.close()
    }
    await rm(this.root, { recursive: true, force: true })
  }
}

/** Test-only bridge: move legacy state-file session fixtures into the native SQLite catalog. */
export async function migratePreviewFixtureSessions(
  files: Map<string, string>,
  db: { run: (sql: string, ...params: Array<string | number | null>) => Promise<void> }
): Promise<void> {
  const raw = files.get('ios-sessions.json')
  if (!raw) return
  let rows: unknown
  try {
    rows = JSON.parse(raw)
  } catch {
    files.delete('ios-sessions.json')
    return
  }
  if (!Array.isArray(rows)) {
    files.delete('ios-sessions.json')
    return
  }
  for (const candidate of rows) {
    const row = candidate as Record<string, unknown>
    if (!row || typeof row.id !== 'string') continue
    const settings =
      typeof row.settings === 'string' ? row.settings : JSON.stringify(row.settings ?? {})
    const now = Date.now()
    await db.run(
      'INSERT OR IGNORE INTO sessions (id, title, projectId, parentId, storageKind, settings, createdAt, updatedAt, lastActiveAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      row.id,
      typeof row.title === 'string' ? row.title : row.id,
      typeof row.projectId === 'string' ? row.projectId : null,
      typeof row.parentId === 'string' ? row.parentId : null,
      typeof row.storageKind === 'string' ? row.storageKind : 'durable-sqlite-1',
      settings,
      Number.isFinite(Number(row.createdAt)) ? Number(row.createdAt) : now,
      Number.isFinite(Number(row.updatedAt)) ? Number(row.updatedAt) : now,
      Number.isFinite(Number(row.lastActiveAt)) ? Number(row.lastActiveAt) : now
    )
  }
  files.delete('ios-sessions.json')
}
