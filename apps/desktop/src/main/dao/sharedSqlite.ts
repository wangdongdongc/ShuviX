import type Database from 'better-sqlite3'
import type { SqliteDatabase, SqliteExecutor, SqliteValue } from '@earendil-works/chord/sqlite'

function bindValue(value: SqliteValue): unknown {
  return value instanceof Uint8Array ? Buffer.from(value) : value
}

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

interface ConnectionState {
  readonly queue: SerialOperationQueue
  closed: boolean
}

/** All adapters over one physical connection share ordering and close state. */
const connectionStates = new WeakMap<Database.Database, ConnectionState>()

function connectionStateOf(db: Database.Database): ConnectionState {
  let state = connectionStates.get(db)
  if (!state) {
    state = { queue: new SerialOperationQueue(), closed: false }
    connectionStates.set(db, state)
  }
  return state
}

abstract class BetterSqliteExecutorBase implements SqliteExecutor {
  protected constructor(protected readonly db: Database.Database) {}

  protected abstract dispatch<T>(operation: () => T): Promise<T>

  exec(sql: string): Promise<void> {
    return this.dispatch(() => {
      this.db.exec(sql)
    })
  }

  run(sql: string, ...params: SqliteValue[]): Promise<void> {
    return this.dispatch(() => {
      this.db.prepare(sql).run(...params.map(bindValue))
    })
  }

  runCounted(sql: string, ...params: SqliteValue[]): Promise<number> {
    return this.dispatch(() => Number(this.db.prepare(sql).run(...params.map(bindValue)).changes))
  }

  get<T extends object>(sql: string, ...params: SqliteValue[]): Promise<T | undefined> {
    return this.dispatch(() => this.db.prepare(sql).get(...params.map(bindValue)) as T | undefined)
  }

  all<T extends object>(sql: string, ...params: SqliteValue[]): Promise<T[]> {
    return this.dispatch(() => this.db.prepare(sql).all(...params.map(bindValue)) as T[])
  }
}

class BetterSqliteTransaction extends BetterSqliteExecutorBase {
  active = true

  protected dispatch<T>(operation: () => T): Promise<T> {
    if (!this.active)
      return Promise.reject(new Error('SQLite transaction handle is no longer active'))
    try {
      return Promise.resolve(operation())
    } catch (error) {
      return Promise.reject(error)
    }
  }
}

/**
 * better-sqlite3 → chord database adapter. Calls are synchronous inside Electron but expose the
 * same asynchronous contract as native iOS. A queue holds the write lock across async callbacks;
 * better-sqlite3's own synchronous transaction() helper is deliberately not used here.
 */
export class BetterSqliteExecutor extends BetterSqliteExecutorBase implements SqliteDatabase {
  private readonly state: ConnectionState

  constructor(db: Database.Database) {
    super(db)
    this.state = connectionStateOf(db)
  }

  protected dispatch<T>(operation: () => T): Promise<T> {
    return this.state.queue.run(() => {
      if (this.state.closed) throw new Error('SQLite database is closed')
      return operation()
    })
  }

  transaction<T>(callback: (transaction: SqliteExecutor) => Promise<T>): Promise<T> {
    return this.state.queue.run(async () => {
      if (this.state.closed) throw new Error('SQLite database is closed')
      this.db.exec('BEGIN IMMEDIATE')
      const transaction = new BetterSqliteTransaction(this.db)
      try {
        const result = await callback(transaction)
        transaction.active = false
        this.db.exec('COMMIT')
        return result
      } catch (error) {
        transaction.active = false
        try {
          this.db.exec('ROLLBACK')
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
    return this.state.queue.run(() => {
      if (this.state.closed) return
      this.state.closed = true
      if (this.db.open) this.db.close()
    })
  }
}

/** A business-facing database that never exposes an ungated schema/migration connection. */
export class GatedSqliteDatabase implements SqliteDatabase {
  constructor(
    private readonly inner: SqliteDatabase,
    private readonly assertReady: () => void
  ) {}

  private admit<T>(operation: () => Promise<T>): Promise<T> {
    try {
      this.assertReady()
      return operation()
    } catch (error) {
      return Promise.reject(error)
    }
  }

  exec(sql: string): Promise<void> {
    return this.admit(() => this.inner.exec(sql))
  }

  run(sql: string, ...params: SqliteValue[]): Promise<void> {
    return this.admit(() => this.inner.run(sql, ...params))
  }

  runCounted(sql: string, ...params: SqliteValue[]): Promise<number> {
    return this.admit(() => this.inner.runCounted(sql, ...params))
  }

  get<T extends object>(sql: string, ...params: SqliteValue[]): Promise<T | undefined> {
    return this.admit(() => this.inner.get<T>(sql, ...params))
  }

  all<T extends object>(sql: string, ...params: SqliteValue[]): Promise<T[]> {
    return this.admit(() => this.inner.all<T>(sql, ...params))
  }

  transaction<T>(callback: (transaction: SqliteExecutor) => Promise<T>): Promise<T> {
    return this.admit(() => this.inner.transaction(callback))
  }

  /** Cleanup is always allowed, including after a failed bootstrap. */
  close(): Promise<void> {
    return this.inner.close()
  }
}
