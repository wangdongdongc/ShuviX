import Database from 'better-sqlite3'
import { join } from 'path'
import { mark, measure } from '../perf'
import { getDataDir } from '../utils/paths'
import { runMigrations } from './migrations'
import { BetterSqliteExecutor, GatedSqliteDatabase } from './sharedSqlite'
import { DesktopSettingsStore } from './desktopSettingsStore'
import { SettingsDao as SharedSettingsDao, migrateAppDatabase } from '@shuvix/app-storage'
import type { SqliteDatabase } from '@earendil-works/chord/sqlite'
import { BUILTIN_PROVIDERS } from '@shuvix/chat-protocol/providerCatalog'

/**
 * 数据库连接管理
 * 负责 SQLite 连接初始化和表结构创建
 */
class DatabaseManager {
  private db: Database.Database
  private readonly schemaDb: Database.Database
  private readonly businessSchemaExecutor: GatedSqliteDatabase
  private readonly sharedSchema: Promise<number>
  readonly settings: DesktopSettingsStore
  private businessReady = false
  private businessError: unknown

  constructor() {
    mark('database: constructor start')
    const dbPath = join(getDataDir(), 'shuvix.db')
    this.db = measure('database: open', () => new Database(dbPath))
    this.schemaDb = new Database(dbPath)

    // Shared async work uses its own connection. Legacy writes on the other connection fail
    // immediately on conflict instead of blocking the thread that must release the async lock.
    for (const db of [this.db, this.schemaDb]) db.pragma('journal_mode = WAL')
    this.db.pragma('busy_timeout = 0')
    this.schemaDb.pragma('busy_timeout = 5000')
    const schemaExecutor = new BetterSqliteExecutor(this.schemaDb)
    this.businessSchemaExecutor = new GatedSqliteDatabase(schemaExecutor, () =>
      this.assertBusinessReady()
    )
    this.settings = new DesktopSettingsStore(new SharedSettingsDao(schemaExecutor), {}, () =>
      this.sharedSchemaReady()
    )

    measure('database: migrations', () => runMigrations(this.db))
    // Legacy v1–v44 has completed synchronously. Shared v45+ migrations use the same async
    // contract as iOS; new shared consumers wait on desktopSchemaReady before writing.
    this.sharedSchema = (async () => {
      const version = await migrateAppDatabase(schemaExecutor)
      this.seedProviders()
      return version
    })()
    this.sharedSchema.catch((error) => {
      this.businessError = error
    })
    mark('database: ready')
  }

  /**
   * 种子数据：预置内置提供商
   * 模型列表由 providerService.syncAllBuiltinModels() 在启动时从 pi-ai 注册表同步
   */
  private seedProviders(): void {
    const now = Date.now()

    // 内置提供商目录来自 @shuvix/chat-protocol（与扩展共用单一来源）。
    // name 与 id 均为 pi-ai 的 provider slug；apiProtocol 对内置 provider 无实际作用（INSERT 用 DB 默认值）；
    // baseUrl 留空 '' 时模型解析不覆盖，pi-ai 使用其 canonical URL。
    const exists = this.db.prepare('SELECT 1 FROM providers WHERE name = ?')
    const insert = this.db.prepare(
      'INSERT INTO providers (id, name, displayName, baseUrl, isBuiltin, isEnabled, sortOrder, createdAt, updatedAt) VALUES (?, ?, ?, ?, 1, 0, ?, ?, ?)'
    )

    const seedAll = this.db.transaction(() => {
      BUILTIN_PROVIDERS.forEach(({ name, displayName, baseUrl }, i) => {
        if (!exists.get(name)) {
          insert.run(name, name, displayName, baseUrl, i, now, now)
        }
      })
    })
    seedAll()
  }

  private assertBusinessReady(): void {
    if (this.businessError !== undefined) throw this.businessError
    if (!this.businessReady) throw new Error('Central database is not ready for business access')
  }

  /** Business connection, admitted only after migration AND the initial shared-state reload. */
  getDb(): Database.Database {
    this.assertBusinessReady()
    return this.db
  }

  /** Business-facing shared executor with the same readiness gate; no raw schema handle escapes. */
  getSharedBusinessExecutor(): SqliteDatabase {
    return this.businessSchemaExecutor
  }

  markBusinessReady(): void {
    if (this.businessError !== undefined) return
    this.businessReady = true
  }

  markBusinessFailed(error: unknown): void {
    this.businessError = error
    this.businessReady = false
  }

  /** Shared v45+ schema is ready (legacy v1–v44 is already complete when this is called). */
  sharedSchemaReady(): Promise<number> {
    return this.sharedSchema
  }

  /** 关闭数据库连接 */
  close(): void {
    if (this.db.open) this.db.close()
    if (this.schemaDb.open) this.schemaDb.close()
  }
}

// 全局单例
export const databaseManager = new DatabaseManager()

/** DAO 基类 — 提供数据库连接访问与 prepared statement 缓存 */
export abstract class BaseDao {
  private static stmtCache = new Map<string, Database.Statement>()
  private static stmtCacheDb: Database.Database | null = null

  protected get db(): Database.Database {
    return databaseManager.getDb()
  }

  /** 获取或创建缓存的 prepared statement（DB 实例变更时自动清空缓存） */
  protected stmt(sql: string): Database.Statement {
    const currentDb = this.db
    if (BaseDao.stmtCacheDb !== currentDb) {
      BaseDao.stmtCache.clear()
      BaseDao.stmtCacheDb = currentDb
    }
    let s = BaseDao.stmtCache.get(sql)
    if (!s) {
      s = currentDb.prepare(sql)
      BaseDao.stmtCache.set(sql, s)
    }
    return s
  }
}
