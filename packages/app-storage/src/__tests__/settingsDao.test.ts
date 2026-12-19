import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import type { SqliteExecutor, SqliteValue } from '@earendil-works/chord/sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { SettingsDao, type SettingsRow } from '../settings'

/** 测试专用的最小 better-sqlite3 适配器；不 import 桌面宿主代码。 */
class TestSqliteExecutor implements SqliteExecutor {
  constructor(private readonly db: Database.Database) {}

  async exec(sql: string): Promise<void> {
    this.db.exec(sql)
  }

  async run(sql: string, ...params: SqliteValue[]): Promise<void> {
    this.db.prepare(sql).run(...params)
  }

  async runCounted(sql: string, ...params: SqliteValue[]): Promise<number> {
    return Number(this.db.prepare(sql).run(...params).changes)
  }

  async get<T extends object>(sql: string, ...params: SqliteValue[]): Promise<T | undefined> {
    return this.db.prepare(sql).get(...params) as T | undefined
  }

  async all<T extends object>(sql: string, ...params: SqliteValue[]): Promise<T[]> {
    return this.db.prepare(sql).all(...params) as T[]
  }
}

let root: string
let database: Database.Database | undefined
let file: string

async function openDatabase(createTable = true): Promise<SettingsDao> {
  database?.close()
  database = new Database(file)
  if (createTable) {
    await database.exec(
      'CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)'
    )
  }
  return new SettingsDao(new TestSqliteExecutor(database))
}

async function rows(): Promise<SettingsRow[]> {
  return database!.prepare('SELECT key, value FROM settings ORDER BY key').all() as SettingsRow[]
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'shuvix-shared-settings-dao-'))
  file = join(root, 'settings.sqlite')
})

afterEach(async () => {
  if (database) await database.close()
  database = undefined
  await rm(root, { recursive: true, force: true })
})

describe('SettingsDao · 真实 SQLite', () => {
  it('SD-1 空表读成空对象，多行完整映射为 key/value 快照', async () => {
    const dao = await openDatabase()
    await expect(dao.findAll()).resolves.toEqual({})

    await dao.upsert('general.language', 'zh')
    await dao.upsert('general.theme', 'dark')
    await dao.upsert('empty', '')

    await expect(dao.findAll()).resolves.toEqual({
      'general.language': 'zh',
      'general.theme': 'dark',
      empty: ''
    })
  })

  it('SD-2 upsert 同键只更新原行，remove 只删除目标行', async () => {
    const dao = await openDatabase()
    await dao.upsert('target', 'old')
    await dao.upsert('keep', 'untouched')

    await dao.upsert('target', 'new')
    expect(await rows()).toEqual([
      { key: 'keep', value: 'untouched' },
      { key: 'target', value: 'new' }
    ])

    await dao.remove('target')
    await dao.remove('missing')
    expect(await rows()).toEqual([{ key: 'keep', value: 'untouched' }])
    await expect(dao.findAll()).resolves.toEqual({ keep: 'untouched' })
  })

  it('SD-3 关闭并重开同一 SQLite 文件后仍能读回写入与删除结果', async () => {
    const first = await openDatabase()
    await first.upsert('persisted', '值 🔐')
    await first.upsert('deleted', 'remove me')
    await first.remove('deleted')

    const reopened = await openDatabase()

    await expect(reopened.findAll()).resolves.toEqual({ persisted: '值 🔐' })
    expect(await rows()).toEqual([{ key: 'persisted', value: '值 🔐' }])
  })

  it.each([
    ['空串', ''],
    ['Unicode', '中文 / 日本語 / 한국어 / 😀 / é'],
    ['引号', `'single' "double" \`backtick\``],
    ['反斜杠', String.raw`C:\workspace\new\folder\\`],
    ['换行与制表符', 'first\nsecond\r\nthird\tend'],
    ['NUL', 'before\0after'],
    ['长文本', `prefix-${'长text'.repeat(16_384)}-suffix`]
  ])('SD-4 %s 值逐字符往返', async (_label, value) => {
    const dao = await openDatabase()

    await dao.upsert('special', value)

    await expect(dao.findAll()).resolves.toEqual({ special: value })
    expect(await rows()).toEqual([{ key: 'special', value }])
  })

  it('SD-5 SQL 注入形 key/value 只作为绑定参数，不破坏表或其他行', async () => {
    const dao = await openDatabase()
    const key = `setting'; DELETE FROM settings; --`
    const value = `"; DROP TABLE settings; --\0' OR '1'='1`
    await dao.upsert('sentinel', 'keep')

    await dao.upsert(key, value)

    await expect(dao.findAll()).resolves.toEqual({ sentinel: 'keep', [key]: value })
    await dao.remove(key)
    await expect(dao.findAll()).resolves.toEqual({ sentinel: 'keep' })
  })

  it('SD-6 缺表读取与写入都传播 SQLite 错误，不伪装为空结果', async () => {
    const dao = await openDatabase(false)

    await expect(dao.findAll()).rejects.toThrow(/no such table: settings/i)
    await expect(dao.upsert('key', 'value')).rejects.toThrow(/no such table: settings/i)
    await expect(dao.remove('key')).rejects.toThrow(/no such table: settings/i)
  })
})
