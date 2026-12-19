import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import Database from 'better-sqlite3'
import type { SqliteDatabase, SqliteExecutor, SqliteValue } from '@earendil-works/chord/sqlite'
import {
  APP_SCHEMA_BASELINE,
  APP_SCHEMA_MIGRATIONS,
  APP_SCHEMA_VERSION,
  migrateAppDatabase,
  type AppSchemaMigration
} from '@shuvix/app-storage'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('../../logger', () => ({
  createLogger: () => ({ info: () => {}, warn: () => {}, error: () => {} })
}))

import { migrations, runMigrations } from '../migrations'
import { BetterSqliteExecutor } from '../sharedSqlite'

interface MasterRow {
  type: string
  name: string
  tableName: string
  sql: string | null
}

const golden = JSON.parse(
  readFileSync(
    resolve(dirname(fileURLToPath(import.meta.url)), 'fixtures/desktop-v44-sqlite-master.json'),
    'utf8'
  )
) as MasterRow[]

const databases: Database.Database[] = []
const originalSharedMigrations = [...APP_SCHEMA_MIGRATIONS]
const mutableSharedMigrations = APP_SCHEMA_MIGRATIONS as AppSchemaMigration[]

function makeDatabase(): Database.Database {
  const db = new Database(':memory:')
  databases.push(db)
  return db
}

function desktopV44(): Database.Database {
  const db = makeDatabase()
  runMigrations(db)
  expect(db.pragma('user_version', { simple: true })).toBe(44)
  return db
}

function userVersion(db: Database.Database): number {
  return Number(db.pragma('user_version', { simple: true }))
}

function master(db: Database.Database): MasterRow[] {
  return (
    db
      .prepare(
        `SELECT type, name, tbl_name AS tableName, sql
         FROM sqlite_master
         WHERE name != 'sqlite_sequence'
           AND (sql IS NOT NULL OR name LIKE 'sqlite_autoindex_%')`
      )
      .all() as MasterRow[]
  )
    .map((row) => ({
      ...row,
      sql: row.sql?.replace(/\s+/g, ' ').trim() ?? null
    }))
    .sort(
      (a, b) =>
        a.type.localeCompare(b.type) ||
        a.name.localeCompare(b.name) ||
        a.tableName.localeCompare(b.tableName)
    )
}

function names(db: Database.Database, type: 'table' | 'index' | 'view'): string[] {
  return (
    db.prepare('SELECT name FROM sqlite_master WHERE type = ? ORDER BY name').all(type) as Array<{
      name: string
    }>
  ).map((row) => row.name)
}

function countingDatabase(db: Database.Database): {
  database: SqliteDatabase
  transactions: () => number
} {
  const executor = new BetterSqliteExecutor(db)
  let transactions = 0
  const database: SqliteDatabase = {
    exec: (sql) => executor.exec(sql),
    run: (sql, ...params) => executor.run(sql, ...params),
    runCounted: (sql, ...params) => executor.runCounted(sql, ...params),
    get: <T extends object>(sql: string, ...params: SqliteValue[]) =>
      executor.get<T>(sql, ...params),
    all: <T extends object>(sql: string, ...params: SqliteValue[]) =>
      executor.all<T>(sql, ...params),
    transaction: <T>(callback: (transaction: SqliteExecutor) => Promise<T>): Promise<T> => {
      transactions += 1
      return executor.transaction(callback)
    },
    close: () => executor.close()
  }
  return { database, transactions: () => transactions }
}

function installV45(
  up: (db: SqliteExecutor) => Promise<void>,
  description = 'test shared v45'
): AppSchemaMigration {
  const migration = { version: 45, description, up }
  mutableSharedMigrations.push(migration)
  return migration
}

afterEach(() => {
  mutableSharedMigrations.splice(0, mutableSharedMigrations.length, ...originalSharedMigrations)
  for (const db of databases.splice(0)) {
    if (db.open) db.close()
  }
  vi.restoreAllMocks()
})

describe('共享 schema baseline · 冻结桌面历史与 golden', () => {
  it('SB-1 桌面历史严格为 1…44；共享基线为 v44 的 45 条先表后索引 DDL', () => {
    expect(migrations.map((migration) => migration.version)).toEqual(
      Array.from({ length: 44 }, (_, index) => index + 1)
    )
    expect(APP_SCHEMA_VERSION).toBe(44)
    expect(APP_SCHEMA_BASELINE).toHaveLength(45)
    expect(APP_SCHEMA_BASELINE.slice(0, 29).every((sql) => sql.startsWith('CREATE TABLE'))).toBe(
      true
    )
    expect(APP_SCHEMA_BASELINE.slice(29).every((sql) => sql.startsWith('CREATE'))).toBe(true)
    expect(APP_SCHEMA_BASELINE.slice(29).every((sql) => /^CREATE (UNIQUE )?INDEX/.test(sql))).toBe(
      true
    )
  })

  it('SB-2 桌面 v44 与共享 fresh baseline 分别等于独立 golden（含 32 个 autoindex）', async () => {
    const desktop = desktopV44()
    expect(master(desktop)).toEqual(golden)
    expect(golden.filter((row) => row.name.includes('autoindex'))).toHaveLength(32)

    const fresh = makeDatabase()
    await expect(migrateAppDatabase(new BetterSqliteExecutor(fresh))).resolves.toBe(44)

    expect(master(fresh)).toEqual(golden)
    expect(master(fresh)).toEqual(master(desktop))
    expect(userVersion(fresh)).toBe(44)
  })

  it('SB-3 v44 重复迁移不开 baseline transaction，数据与 sqlite_master 完全不变', async () => {
    const db = desktopV44()
    db.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run('sentinel', 'keep')
    const beforeMaster = master(db)
    const beforeRows = db.prepare('SELECT * FROM settings').all()
    const { database, transactions } = countingDatabase(db)

    await expect(migrateAppDatabase(database)).resolves.toBe(44)
    await expect(migrateAppDatabase(database)).resolves.toBe(44)

    expect(transactions()).toBe(0)
    expect(master(db)).toEqual(beforeMaster)
    expect(db.prepare('SELECT * FROM settings').all()).toEqual(beforeRows)
    expect(userVersion(db)).toBe(44)
  })

  it('SB-4 v0 已有 settings 行时补齐完整基线并保留原行与其他表', async () => {
    const db = makeDatabase()
    db.exec(`
      CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE other_table (id TEXT PRIMARY KEY, value TEXT NOT NULL);
      INSERT INTO settings VALUES ('historical', 'old');
      INSERT INTO settings VALUES ('keep', 'same');
      INSERT INTO other_table VALUES ('row', 'untouched');
    `)

    await expect(migrateAppDatabase(new BetterSqliteExecutor(db))).resolves.toBe(44)

    expect(db.prepare('SELECT key, value FROM settings ORDER BY key').all()).toEqual([
      { key: 'historical', value: 'old' },
      { key: 'keep', value: 'same' }
    ])
    expect(db.prepare('SELECT * FROM other_table').all()).toEqual([
      { id: 'row', value: 'untouched' }
    ])
    expect(names(db, 'table')).toContain('web_search_keys')
    expect(db.prepare('PRAGMA table_info(session_unread)').all()).toEqual(
      expect.arrayContaining([expect.objectContaining({ name: 'readAt' })])
    )
    expect(userVersion(db)).toBe(44)
  })

  it('SB-5 1…43 要求先跑桌面旧迁移；高于 latest 拒绝且均零写入', async () => {
    const old = makeDatabase()
    old.exec('CREATE TABLE sentinel (value TEXT); PRAGMA user_version = 43')
    const oldMaster = master(old)
    await expect(migrateAppDatabase(new BetterSqliteExecutor(old))).rejects.toThrow(
      'run the desktop legacy migrations first'
    )
    expect(userVersion(old)).toBe(43)
    expect(master(old)).toEqual(oldMaster)

    const newer = makeDatabase()
    newer.exec('CREATE TABLE sentinel (value TEXT); PRAGMA user_version = 45')
    const newerMaster = master(newer)
    await expect(migrateAppDatabase(new BetterSqliteExecutor(newer))).rejects.toThrow(
      'newer than supported version 44'
    )
    expect(userVersion(newer)).toBe(45)
    expect(master(newer)).toEqual(newerMaster)
  })
})

describe('共享 schema · v45 顺序、幂等与事务回滚', () => {
  it('SB-6 v44 → v45 只执行一次；重复调用不改变数据或 sqlite_master', async () => {
    const db = desktopV44()
    let calls = 0
    const versionsSeen: number[] = []
    installV45(async (tx) => {
      calls += 1
      const row = await tx.get<{ user_version: number }>('PRAGMA user_version')
      versionsSeen.push(Number(row?.user_version))
      await tx.exec('CREATE TABLE shared_v45 (value TEXT NOT NULL)')
      await tx.run('INSERT INTO shared_v45 VALUES (?)', 'once')
    })
    const { database, transactions } = countingDatabase(db)

    await expect(migrateAppDatabase(database)).resolves.toBe(45)
    const afterMaster = master(db)
    const afterRows = db.prepare('SELECT * FROM shared_v45').all()
    await expect(migrateAppDatabase(database)).resolves.toBe(45)

    expect(calls).toBe(1)
    expect(versionsSeen).toEqual([44])
    expect(transactions()).toBe(1)
    expect(afterRows).toEqual([{ value: 'once' }])
    expect(master(db)).toEqual(afterMaster)
    expect(db.prepare('SELECT * FROM shared_v45').all()).toEqual(afterRows)
    expect(userVersion(db)).toBe(45)
  })

  it('SB-7 fresh 先完成 v44 再执行 v45；重复调用零副作用', async () => {
    const db = makeDatabase()
    let calls = 0
    const versionsSeen: number[] = []
    installV45(async (tx) => {
      calls += 1
      const row = await tx.get<{ user_version: number }>('PRAGMA user_version')
      versionsSeen.push(Number(row?.user_version))
      await tx.exec('CREATE TABLE shared_v45 (value TEXT NOT NULL)')
    })
    const { database, transactions } = countingDatabase(db)

    await expect(migrateAppDatabase(database)).resolves.toBe(45)
    const afterMaster = master(db)
    await expect(migrateAppDatabase(database)).resolves.toBe(45)

    expect(calls).toBe(1)
    expect(versionsSeen).toEqual([44])
    expect(transactions()).toBe(2)
    expect(master(db)).toEqual(afterMaster)
    expect(names(db, 'table')).toContain('shared_v45')
    expect(userVersion(db)).toBe(45)
  })

  it('SB-8 baseline 中途 DDL 失败会回滚已建表与 version；排除冲突后可重试', async () => {
    const db = makeDatabase()
    // IF NOT EXISTS 会保留这张不兼容旧表；建首个索引时因缺 urlId 真实失败。
    db.exec('CREATE TABLE browser_history_visits (wrong TEXT)')

    await expect(migrateAppDatabase(new BetterSqliteExecutor(db))).rejects.toThrow(/urlId/)

    expect(userVersion(db)).toBe(0)
    expect(names(db, 'table')).toEqual(['browser_history_visits'])

    db.exec('DROP TABLE browser_history_visits')
    await expect(migrateAppDatabase(new BetterSqliteExecutor(db))).resolves.toBe(44)
    expect(master(db)).toEqual(golden)
    expect(userVersion(db)).toBe(44)
  })

  it('SB-9 v45 中途失败回滚 DDL 与 version，重试成功且重复调用不再执行', async () => {
    const db = desktopV44()
    const failure = new Error('injected v45 failure')
    let calls = 0
    installV45(async (tx) => {
      calls += 1
      await tx.exec('CREATE TABLE shared_v45 (value TEXT NOT NULL)')
      await tx.run('INSERT INTO shared_v45 VALUES (?)', 'committed on retry')
      if (calls === 1) throw failure
    })

    await expect(migrateAppDatabase(new BetterSqliteExecutor(db))).rejects.toBe(failure)
    expect(userVersion(db)).toBe(44)
    expect(names(db, 'table')).not.toContain('shared_v45')

    const adapter = new BetterSqliteExecutor(db)
    await expect(migrateAppDatabase(adapter)).resolves.toBe(45)
    await expect(migrateAppDatabase(adapter)).resolves.toBe(45)
    expect(calls).toBe(2)
    expect(db.prepare('SELECT * FROM shared_v45').all()).toEqual([{ value: 'committed on retry' }])
    expect(userVersion(db)).toBe(45)
  })

  it('SB-10 桌面 v44 不显式开外键，直接 DELETE providers 也级联模型且保留无关行', () => {
    const db = desktopV44()
    // better-sqlite3 13 的新连接默认 foreign_keys=ON；这里绝不补 PRAGMA，也不走 ProviderDao.delete。
    expect(db.pragma('foreign_keys', { simple: true })).toBe(1)
    const insertProvider = db.prepare(
      'INSERT INTO providers (id, name, createdAt, updatedAt) VALUES (?, ?, 0, 0)'
    )
    insertProvider.run('delete-provider', 'delete-provider')
    insertProvider.run('keep-provider', 'keep-provider')
    const insertModel = db.prepare(
      'INSERT INTO provider_models (id, providerId, modelId) VALUES (?, ?, ?)'
    )
    insertModel.run('delete-model', 'delete-provider', 'model')
    insertModel.run('keep-model', 'keep-provider', 'model')

    expect(db.prepare('DELETE FROM providers WHERE id = ?').run('delete-provider').changes).toBe(1)

    expect(db.prepare('SELECT id FROM providers ORDER BY id').all()).toEqual([
      { id: 'keep-provider' }
    ])
    expect(db.prepare('SELECT id, providerId FROM provider_models ORDER BY id').all()).toEqual([
      { id: 'keep-model', providerId: 'keep-provider' }
    ])
  })
})
