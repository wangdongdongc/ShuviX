import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import type { SqliteDatabase, SqliteExecutor, SqliteValue } from '@earendil-works/chord/sqlite'
import {
  APP_SCHEMA_MIGRATIONS,
  type AppSchemaMigration,
  type SettingsDao as SharedSettingsDao
} from '@shuvix/app-storage'
import { BUILTIN_PROVIDERS } from '@shuvix/chat-protocol/providerCatalog'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { BetterSqliteExecutor } from '../sharedSqlite'
import type { HttpLog } from '../types'

const holder = vi.hoisted(() => ({ root: '' }))

vi.mock('../../utils/paths', () => ({ getDataDir: () => holder.root }))
vi.mock('../../perf', () => ({
  mark: () => {},
  measure: (_label: string, operation: () => unknown) => operation()
}))
vi.mock('../../logger', () => ({
  createLogger: () => ({ info: () => {}, warn: () => {}, error: () => {}, debug: () => {} })
}))

type DatabaseModule = typeof import('../database')
type DatabaseManager = DatabaseModule['databaseManager']
type SharedSqliteModule = typeof import('../sharedSqlite')
type MigrationsModule = typeof import('../migrations')
type AppStorageModule = typeof import('@shuvix/app-storage')

interface LoadedDatabase {
  database: DatabaseModule
  sqlite: SharedSqliteModule
}

interface Deferred<T> {
  promise: Promise<T>
  resolve(value: T): void
  reject(error: unknown): void
}

function deferred<T>(): Deferred<T> {
  let resolvePromise!: (value: T) => void
  let rejectPromise!: (error: unknown) => void
  const promise = new Promise<T>((resolve, reject) => {
    resolvePromise = resolve
    rejectPromise = reject
  })
  return { promise, resolve: resolvePromise, reject: rejectPromise }
}

const originalSharedMigrations = [...APP_SCHEMA_MIGRATIONS]
let sharedMigrations: AppSchemaMigration[] = []
let file: string
const managers: DatabaseManager[] = []
const observers: Database.Database[] = []

async function loadDatabase(
  beforeImport?: (modules: {
    sqlite: SharedSqliteModule
    migrations: MigrationsModule
    storage: AppStorageModule
  }) => void
): Promise<LoadedDatabase> {
  vi.resetModules()
  const storage = await import('@shuvix/app-storage')
  const mutableMigrations = storage.APP_SCHEMA_MIGRATIONS as AppSchemaMigration[]
  mutableMigrations.splice(
    0,
    mutableMigrations.length,
    ...originalSharedMigrations,
    ...sharedMigrations
  )
  const sqlite = await import('../sharedSqlite')
  const migrations = await import('../migrations')
  beforeImport?.({ sqlite, migrations, storage })
  const database = await import('../database')
  managers.push(database.databaseManager)
  return { database, sqlite }
}

function independentConnection(): Database.Database {
  const db = new Database(file)
  db.pragma('busy_timeout = 0')
  observers.push(db)
  return db
}

function captureThrow(operation: () => unknown): unknown {
  try {
    operation()
  } catch (error) {
    return error
  }
  return undefined
}

type WorkMethod = 'exec' | 'run' | 'runCounted' | 'get' | 'all' | 'transaction'
const workMethods: WorkMethod[] = ['exec', 'run', 'runCounted', 'get', 'all', 'transaction']

function invokeWork(
  executor: SqliteDatabase,
  method: WorkMethod,
  callback: (transaction: SqliteExecutor) => Promise<unknown> = async () => undefined
): Promise<unknown> {
  switch (method) {
    case 'exec':
      return executor.exec('CREATE TABLE gated_probe (value TEXT)')
    case 'run':
      return executor.run('INSERT INTO settings (key, value) VALUES (?, ?)', 'gated-run', 'value')
    case 'runCounted':
      return executor.runCounted(
        'INSERT INTO settings (key, value) VALUES (?, ?)',
        'gated-run-counted',
        'value'
      )
    case 'get':
      return executor.get('SELECT 1 AS value')
    case 'all':
      return executor.all('SELECT 1 AS value')
    case 'transaction':
      return executor.transaction(callback)
  }
}

function httpLog(id: string): HttpLog {
  return {
    id,
    sessionId: `session-${id}`,
    provider: 'provider-fixture',
    model: 'model-fixture',
    payload: '{}',
    response: '{}',
    inputTokens: 1,
    outputTokens: 2,
    totalTokens: 3,
    createdAt: 1
  }
}

beforeEach(() => {
  holder.root = mkdtempSync(join(tmpdir(), 'shuvix-shared-business-executor-'))
  file = join(holder.root, 'shuvix.db')
  sharedMigrations = []
})

afterEach(() => {
  for (const manager of managers.splice(0).reverse()) manager.close()
  for (const observer of observers.splice(0)) {
    if (observer.open) observer.close()
  }
  vi.restoreAllMocks()
  rmSync(holder.root, { recursive: true, force: true })
})

describe('databaseManager · shared business executor 门禁', () => {
  it('SBE-1 v45 pending 时六类工作全 reject，零 SQL、零 transaction callback；schema 完成本身不放行业务', async () => {
    const entered = deferred<void>()
    const release = deferred<void>()
    sharedMigrations = [
      {
        version: 45,
        description: 'hold the real shared transaction open',
        up: async (transaction) => {
          await transaction.exec('CREATE TABLE shared_v45_pending (value TEXT)')
          entered.resolve()
          await release.promise
        }
      }
    ]
    const { database, sqlite } = await loadDatabase()
    const manager = database.databaseManager
    await entered.promise
    const executor = manager.getSharedBusinessExecutor()
    const exec = vi.spyOn(Database.prototype, 'exec')
    const prepare = vi.spyOn(Database.prototype, 'prepare')
    exec.mockClear()
    prepare.mockClear()
    const callback = vi.fn(async () => undefined)

    expect(executor).toBeInstanceOf(sqlite.GatedSqliteDatabase)
    for (const method of workMethods) {
      await expect(invokeWork(executor, method, callback)).rejects.toThrow(
        'Central database is not ready for business access'
      )
    }
    expect(callback).not.toHaveBeenCalled()
    expect(exec).not.toHaveBeenCalled()
    expect(prepare).not.toHaveBeenCalled()
    expect(captureThrow(() => manager.getDb())).toMatchObject({
      message: 'Central database is not ready for business access'
    })

    release.resolve()
    await expect(manager.sharedSchemaReady()).resolves.toBe(45)
    await expect(executor.get('SELECT 1 AS value')).rejects.toThrow(
      'Central database is not ready for business access'
    )
  })

  it('SBE-2 ready 后同一 executor 的 exec/run/runCounted/get/all/transaction 全部真实落库；连接 busy_timeout 分离', async () => {
    const pragma = vi.spyOn(Database.prototype, 'pragma')
    const { database, sqlite } = await loadDatabase()
    const manager = database.databaseManager
    await manager.sharedSchemaReady()
    const executor = manager.getSharedBusinessExecutor()

    manager.markBusinessReady()

    expect(manager.getSharedBusinessExecutor()).toBe(executor)
    expect(executor).toBeInstanceOf(sqlite.GatedSqliteDatabase)
    expect(pragma.mock.calls.map(([sql]) => sql)).toEqual(
      expect.arrayContaining(['busy_timeout = 0', 'busy_timeout = 5000'])
    )
    expect(manager.getDb().pragma('busy_timeout', { simple: true })).toBe(0)

    await executor.exec('CREATE TABLE gated_business_rows (value TEXT)')
    await executor.run('INSERT INTO gated_business_rows VALUES (?)', 'run')
    await expect(
      executor.runCounted('INSERT INTO gated_business_rows VALUES (?)', 'runCounted')
    ).resolves.toBe(1)
    await expect(
      executor.get<{ value: string }>(
        'SELECT value FROM gated_business_rows WHERE value = ?',
        'run'
      )
    ).resolves.toEqual({ value: 'run' })
    await expect(
      executor.all<{ value: string }>('SELECT value FROM gated_business_rows ORDER BY rowid')
    ).resolves.toEqual([{ value: 'run' }, { value: 'runCounted' }])
    const callback = vi.fn(async (transaction: SqliteExecutor) => {
      await transaction.run('INSERT INTO gated_business_rows VALUES (?)', 'transaction')
      return await transaction.get<{ value: string }>(
        'SELECT value FROM gated_business_rows WHERE value = ?',
        'transaction'
      )
    })
    await expect(executor.transaction(callback)).resolves.toEqual({ value: 'transaction' })
    expect(callback).toHaveBeenCalledTimes(1)

    const observer = independentConnection()
    expect(observer.prepare('SELECT value FROM gated_business_rows ORDER BY rowid').all()).toEqual([
      { value: 'run' },
      { value: 'runCounted' },
      { value: 'transaction' }
    ])
  })

  it('SBE-3 legacy→真实 v45→内部 seed→Settings init→ready 严格有序，且迁移/Settings 共用未暴露的原始 executor', async () => {
    const events: string[] = []
    const migrationExecutors = new Set<unknown>()
    const settingsExecutors = new Set<unknown>()
    sharedMigrations = [
      {
        version: 45,
        description: 'successful startup probe',
        up: async (transaction) => {
          events.push('shared:start')
          await transaction.exec('CREATE TABLE shared_v45_success (value TEXT)')
          await transaction.run('INSERT INTO shared_v45_success VALUES (?)', 'migrated')
          await transaction.run(
            'INSERT INTO settings (key, value) VALUES (?, ?)',
            'key',
            'from-v45'
          )
          events.push('shared:end')
        }
      }
    ]
    const { database, sqlite } = await loadDatabase(({ sqlite, migrations, storage }) => {
      const originalRunMigrations = migrations.runMigrations
      vi.spyOn(migrations, 'runMigrations').mockImplementation((db) => {
        events.push('legacy:start')
        try {
          return originalRunMigrations(db)
        } finally {
          events.push('legacy:end')
        }
      })

      const originalGet = sqlite.BetterSqliteExecutor.prototype.get
      vi.spyOn(sqlite.BetterSqliteExecutor.prototype, 'get').mockImplementation(function <
        T extends object
      >(this: BetterSqliteExecutor, sql: string, ...params: SqliteValue[]): Promise<T | undefined> {
        if (sql === 'PRAGMA user_version') migrationExecutors.add(this)
        return originalGet.call(this, sql, ...params) as Promise<T | undefined>
      })
      const originalAll = sqlite.BetterSqliteExecutor.prototype.all
      vi.spyOn(sqlite.BetterSqliteExecutor.prototype, 'all').mockImplementation(function <
        T extends object
      >(this: BetterSqliteExecutor, sql: string, ...params: SqliteValue[]): Promise<T[]> {
        if (sql === 'SELECT key, value FROM settings') settingsExecutors.add(this)
        return originalAll.call(this, sql, ...params) as Promise<T[]>
      })

      const originalFindAll = storage.SettingsDao.prototype.findAll
      vi.spyOn(storage.SettingsDao.prototype, 'findAll').mockImplementation(async function (
        this: SharedSettingsDao
      ) {
        events.push('settings:start')
        try {
          return await originalFindAll.call(this)
        } finally {
          events.push('settings:end')
        }
      })

      const originalPrepare = Database.prototype.prepare
      let seedObserved = false
      vi.spyOn(Database.prototype, 'prepare').mockImplementation(function (
        this: Database.Database,
        sql: string
      ) {
        if (
          !seedObserved &&
          sql.startsWith('SELECT id, name, displayName') &&
          sql.includes('FROM providers')
        ) {
          seedObserved = true
          events.push('seed')
        }
        return originalPrepare.call(this, sql)
      })
    })
    const manager = database.databaseManager
    const originalMarkReady = manager.markBusinessReady.bind(manager)
    vi.spyOn(manager, 'markBusinessReady').mockImplementation(() => {
      events.push('business:ready')
      originalMarkReady()
    })

    await expect(manager.sharedSchemaReady()).resolves.toBe(45)
    const observer = independentConnection()
    expect(observer.prepare('SELECT COUNT(*) AS count FROM providers').get()).toEqual({
      count: BUILTIN_PROVIDERS.length
    })
    expect(observer.prepare('SELECT value FROM shared_v45_success').all()).toEqual([
      { value: 'migrated' }
    ])

    const settings = await import('../settingsDao')
    await expect(settings.desktopSettingsReady).resolves.toBe(45)

    expect(events).toEqual([
      'legacy:start',
      'legacy:end',
      'shared:start',
      'shared:end',
      'seed',
      'settings:start',
      'settings:end',
      'business:ready'
    ])
    expect(settings.desktopSettings).toBe(manager.settings)
    expect(settings.desktopSettings.get('key')).toBe('from-v45')
    expect(migrationExecutors.size).toBe(1)
    expect(settingsExecutors).toEqual(migrationExecutors)
    const rawSchemaExecutor = [...migrationExecutors][0]
    const businessExecutor = manager.getSharedBusinessExecutor()
    expect(businessExecutor).toBeInstanceOf(sqlite.GatedSqliteDatabase)
    expect(businessExecutor).not.toBe(rawSchemaExecutor)
    expect(manager).not.toHaveProperty('getSchemaExecutor')
    expect(manager).not.toHaveProperty('getDbForSchema')
    expect(manager).not.toHaveProperty('seedBusinessData')
    expect(manager.getDb().prepare('SELECT COUNT(*) AS count FROM providers').get()).toEqual({
      count: BUILTIN_PROVIDERS.length
    })
  })

  it('SBE-4 真实 v45 失败回滚 DDL 且不 seed；六类工作永久原错拒绝，markBusinessReady 不复活', async () => {
    const failure = new Error('injected real v45 failure')
    const prepare = vi.spyOn(Database.prototype, 'prepare')
    sharedMigrations = [
      {
        version: 45,
        description: 'failing startup probe',
        up: async (transaction) => {
          await transaction.exec('CREATE TABLE shared_v45_rolled_back (value TEXT)')
          await transaction.run('INSERT INTO shared_v45_rolled_back VALUES (?)', 'not durable')
          throw failure
        }
      }
    ]
    const { database } = await loadDatabase()
    const manager = database.databaseManager
    const executor = manager.getSharedBusinessExecutor()
    const callback = vi.fn(async () => undefined)

    await expect(manager.sharedSchemaReady()).rejects.toBe(failure)
    for (const method of workMethods) {
      await expect(invokeWork(executor, method, callback)).rejects.toBe(failure)
    }
    expect(callback).not.toHaveBeenCalled()
    expect(captureThrow(() => manager.getDb())).toBe(failure)
    expect(
      prepare.mock.calls.some(
        ([sql]) => sql.startsWith('SELECT id, name, displayName') && sql.includes('FROM providers')
      )
    ).toBe(false)

    const observer = independentConnection()
    expect(observer.pragma('user_version', { simple: true })).toBe(44)
    expect(
      observer.prepare("SELECT name FROM sqlite_master WHERE name = 'shared_v45_rolled_back'").all()
    ).toEqual([])
    expect(observer.prepare('SELECT COUNT(*) AS count FROM providers').get()).toEqual({ count: 0 })

    manager.markBusinessReady()
    for (const method of workMethods) {
      await expect(invokeWork(executor, method, callback)).rejects.toBe(failure)
    }
    expect(captureThrow(() => manager.getDb())).toBe(failure)
    expect(callback).not.toHaveBeenCalled()
    expect(observer.prepare('SELECT COUNT(*) AS count FROM providers').get()).toEqual({ count: 0 })
    await expect(executor.close()).resolves.toBeUndefined()
  })
})

describe('真实 legacy HttpLogDao · ready 与 SQLite 写锁', () => {
  it('SBE-5 ready 前拒绝；ready 后共享事务悬挂时 legacy 读只见已提交，insert 立即 SQLITE_BUSY，回滚后恢复', async () => {
    const migrationEntered = deferred<void>()
    const releaseMigration = deferred<void>()
    sharedMigrations = [
      {
        version: 45,
        description: 'hold startup before legacy DAO readiness',
        up: async () => {
          migrationEntered.resolve()
          await releaseMigration.promise
        }
      }
    ]
    const { database } = await loadDatabase()
    const manager = database.databaseManager
    const { HttpLogDao } = await import('../httpLogDao')
    const settings = await import('../settingsDao')
    const dao = new HttpLogDao()
    await migrationEntered.promise

    expect(captureThrow(() => dao.getById('before-ready'))).toMatchObject({
      message: 'Central database is not ready for business access'
    })
    expect(captureThrow(() => dao.insert(httpLog('before-ready')))).toMatchObject({
      message: 'Central database is not ready for business access'
    })

    releaseMigration.resolve()
    await expect(settings.desktopSettingsReady).resolves.toBe(45)
    dao.insert(httpLog('committed'))

    const transactionEntered = deferred<void>()
    const releaseTransaction = deferred<void>()
    const rollbackFailure = new Error('rollback shared transaction')
    const transaction = manager.getSharedBusinessExecutor().transaction(async (tx) => {
      const row = httpLog('uncommitted')
      await tx.run(
        `INSERT INTO http_logs
          (id, sessionId, provider, model, payload, response, inputTokens, outputTokens, totalTokens, createdAt)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        row.id,
        row.sessionId,
        row.provider,
        row.model,
        row.payload,
        row.response,
        row.inputTokens,
        row.outputTokens,
        row.totalTokens,
        row.createdAt
      )
      transactionEntered.resolve()
      await releaseTransaction.promise
      throw rollbackFailure
    })
    const transactionAssertion = expect(transaction).rejects.toBe(rollbackFailure)
    await transactionEntered.promise

    expect(manager.getDb().pragma('busy_timeout', { simple: true })).toBe(0)
    expect(dao.list().map(({ id }) => id)).toEqual(['committed'])
    expect(dao.getById('uncommitted')).toBeUndefined()
    const observer = independentConnection()
    expect(observer.prepare('SELECT id FROM http_logs ORDER BY id').all()).toEqual([
      { id: 'committed' }
    ])

    const started = performance.now()
    const busyError = captureThrow(() => dao.insert(httpLog('blocked')))
    const elapsed = performance.now() - started
    expect(busyError).toMatchObject({ code: 'SQLITE_BUSY' })
    expect(elapsed).toBeLessThan(1000)
    expect(dao.getById('blocked')).toBeUndefined()
    expect(dao.getById('uncommitted')).toBeUndefined()

    releaseTransaction.resolve()
    await transactionAssertion
    expect(dao.getById('uncommitted')).toBeUndefined()
    expect(() => dao.insert(httpLog('blocked'))).not.toThrow()
    expect(dao.getById('blocked')).toMatchObject({ id: 'blocked', model: 'model-fixture' })
    expect(observer.prepare('SELECT id FROM http_logs ORDER BY id').all()).toEqual([
      { id: 'blocked' },
      { id: 'committed' }
    ])
  })
})
