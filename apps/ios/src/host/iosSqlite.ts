/**
 * Native iOS SQLite driver implementing chord's portable asynchronous SQLite contract.
 *
 * The Swift side owns actual SQLite connections and a native serial queue. This side adds the
 * per-connection ordering and transaction-handle lifetime rules required by `SqliteStorage`.
 * No Node.js API, SQLite WASM build, or whole-database snapshot is involved.
 */
import { Capacitor, registerPlugin } from '@capacitor/core'
import type { SqliteDatabase, SqliteExecutor, SqliteValue } from '@earendil-works/chord/sqlite'

type NativeValue =
  | null
  | number
  | string
  | { $shuvixInt: string }
  | { $shuvixBigInt: string }
  | { $shuvixBlob: string }

interface ShuviXSqlitePluginApi {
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
  reset(): Promise<void>
}

const ShuviXSqlite = registerPlugin<ShuviXSqlitePluginApi>('ShuviXSqlite')

function encodeBase64(bytes: Uint8Array): string {
  let binary = ''
  const chunkSize = 0x8000
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunkSize))
  }
  return btoa(binary)
}

function decodeBase64(text: string): Uint8Array {
  const binary = atob(text)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  return bytes
}

/** Preserve SQLite INTEGER / BLOB / bigint across the JSON-based Capacitor bridge. */
function toNativeValue(value: SqliteValue): NativeValue {
  if (value === null || typeof value === 'string') return value
  if (value instanceof Uint8Array) return { $shuvixBlob: encodeBase64(value) }
  if (typeof value === 'bigint') return { $shuvixBigInt: value.toString() }
  if (!Number.isFinite(value)) throw new RangeError(`Cannot bind non-finite SQLite number ${value}`)
  if (Number.isSafeInteger(value)) return { $shuvixInt: value.toString() }
  return value
}

function fromNativeValue(value: NativeValue): SqliteValue {
  if (value === null || typeof value === 'string' || typeof value === 'number') return value
  if ('$shuvixBlob' in value) return decodeBase64(value.$shuvixBlob)
  if ('$shuvixBigInt' in value) return BigInt(value.$shuvixBigInt)
  // Native uses the integer envelope only when a value needs exact transport. Values fitting a
  // JavaScript safe integer are returned as plain numbers instead.
  const integer = Number(value.$shuvixInt)
  if (!Number.isSafeInteger(integer))
    throw new RangeError(`SQLite integer ${value.$shuvixInt} is unsafe`)
  return integer
}

function fromNativeRow(row: Record<string, NativeValue>): Record<string, SqliteValue> {
  return Object.fromEntries(
    Object.entries(row).map(([key, value]) => [key, fromNativeValue(value)])
  )
}

/** FIFO queue that continues after a rejected operation and holds unrelated work behind transactions. */
class SerialOperationQueue {
  private tail: Promise<void> = Promise.resolve()

  run<T>(operation: () => T | Promise<T>): Promise<T> {
    const result = this.tail.then(operation)
    this.tail = result.then(
      () => undefined,
      () => undefined
    )
    return result
  }
}

abstract class IosSqliteExecutor implements SqliteExecutor {
  protected constructor(protected readonly connectionId: string) {}

  /** Database calls go through the connection queue; transaction calls execute in their already-held queue slot. */
  protected abstract dispatch<T>(operation: () => Promise<T>): Promise<T>

  exec(sql: string): Promise<void> {
    return this.dispatch(async () => {
      await ShuviXSqlite.exec({ connectionId: this.connectionId, sql })
    })
  }

  run(sql: string, ...params: SqliteValue[]): Promise<void> {
    return this.dispatch(async () => {
      await ShuviXSqlite.run({
        connectionId: this.connectionId,
        sql,
        values: params.map(toNativeValue)
      })
    })
  }

  runCounted(sql: string, ...params: SqliteValue[]): Promise<number> {
    return this.dispatch(async () => {
      const result = await ShuviXSqlite.run({
        connectionId: this.connectionId,
        sql,
        values: params.map(toNativeValue)
      })
      return Number(result.changes)
    })
  }

  get<T extends object>(sql: string, ...params: SqliteValue[]): Promise<T | undefined> {
    return this.dispatch(async () => {
      const result = await ShuviXSqlite.query({
        connectionId: this.connectionId,
        sql,
        values: params.map(toNativeValue)
      })
      const row = result.rows[0]
      return row ? (fromNativeRow(row) as T) : undefined
    })
  }

  all<T extends object>(sql: string, ...params: SqliteValue[]): Promise<T[]> {
    return this.dispatch(async () => {
      const result = await ShuviXSqlite.query({
        connectionId: this.connectionId,
        sql,
        values: params.map(toNativeValue)
      })
      return result.rows.map((row) => fromNativeRow(row) as T)
    })
  }
}

class IosSqliteTransaction extends IosSqliteExecutor {
  active = true

  protected dispatch<T>(operation: () => Promise<T>): Promise<T> {
    if (!this.active)
      return Promise.reject(new Error('SQLite transaction handle is no longer active'))
    return operation()
  }
}

export class IosSqliteDatabase extends IosSqliteExecutor implements SqliteDatabase {
  private readonly queue = new SerialOperationQueue()
  private closed = false

  constructor(connectionId: string) {
    super(connectionId)
  }

  protected dispatch<T>(operation: () => Promise<T>): Promise<T> {
    return this.queue.run(() => {
      if (this.closed) throw new Error('SQLite database is closed')
      return operation()
    })
  }

  transaction<T>(callback: (transaction: SqliteExecutor) => Promise<T>): Promise<T> {
    return this.queue.run(async () => {
      if (this.closed) throw new Error('SQLite database is closed')
      // Use direct native calls here: calling this.exec() from inside a transaction would enqueue
      // behind the transaction itself and deadlock, which is intentionally reserved for callers
      // that incorrectly use the database handle inside the callback.
      await ShuviXSqlite.exec({ connectionId: this.connectionId, sql: 'BEGIN IMMEDIATE' })
      const transaction = new IosSqliteTransaction(this.connectionId)
      try {
        const result = await callback(transaction)
        transaction.active = false
        await ShuviXSqlite.exec({ connectionId: this.connectionId, sql: 'COMMIT' })
        return result
      } catch (error) {
        transaction.active = false
        try {
          await ShuviXSqlite.exec({ connectionId: this.connectionId, sql: 'ROLLBACK' })
        } catch (rollbackError) {
          throw new AggregateError(
            [error, rollbackError],
            'SQLite transaction failed and rollback failed'
          )
        }
        throw error
      }
    })
  }

  close(): Promise<void> {
    return this.queue.run(async () => {
      if (this.closed) return
      this.closed = true
      await ShuviXSqlite.close({ connectionId: this.connectionId })
    })
  }
}

function requireNativePlatform(): void {
  if (!Capacitor.isNativePlatform()) {
    throw new Error('ShuviXSqlite is available only in the native iOS host')
  }
}

export async function openIosSqliteDatabase(
  path: string,
  options: { foreignKeys?: boolean } = {}
): Promise<IosSqliteDatabase> {
  requireNativePlatform()
  const { connectionId } = await ShuviXSqlite.open({
    path,
    foreignKeys: options.foreignKeys ?? true
  })
  return new IosSqliteDatabase(connectionId)
}

export async function iosSqliteDatabaseExists(path: string): Promise<boolean> {
  requireNativePlatform()
  return (await ShuviXSqlite.exists({ path })).exists
}

export async function deleteIosSqliteDatabase(path: string): Promise<void> {
  requireNativePlatform()
  await ShuviXSqlite.delete({ path })
}

/** Called only by the full-page entry: a WebView reload invalidates every previous JS owner. */
export async function resetIosSqliteConnections(): Promise<void> {
  if (!Capacitor.isNativePlatform()) return
  await ShuviXSqlite.reset()
}
