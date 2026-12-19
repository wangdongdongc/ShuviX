import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { SettingsDao as SharedSettingsDao, type SettingsValues } from '@shuvix/app-storage'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DesktopSettingsStore } from '../desktopSettingsStore'
import { BetterSqliteExecutor } from '../sharedSqlite'

type FindAllHook = (read: () => Promise<SettingsValues>) => Promise<SettingsValues>

const holder = vi.hoisted(() => ({
  db: null as unknown,
  settings: null as DesktopSettingsStore | null,
  sharedSchemaReady: vi.fn(),
  markBusinessReady: vi.fn(),
  markBusinessFailed: vi.fn(),
  findAllHook: undefined as FindAllHook | undefined
}))

vi.mock('../database', () => ({
  databaseManager: {
    get settings() {
      return holder.settings
    },
    sharedSchemaReady: () => holder.sharedSchemaReady(),
    markBusinessReady: () => holder.markBusinessReady(),
    markBusinessFailed: (error: unknown) => holder.markBusinessFailed(error)
  }
}))

// Keep the real repository/SQL implementation, with one test-only gate at its async findAll seam.
// The hook is installed before importing settingsDao so module-level desktopSettingsReady is observable.
vi.mock('@shuvix/app-storage', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@shuvix/app-storage')>()
  class HookedSettingsDao extends actual.SettingsDao {
    override findAll(): Promise<SettingsValues> {
      const read = (): Promise<SettingsValues> => super.findAll()
      return holder.findAllHook?.(read) ?? read()
    }
  }
  return { ...actual, SettingsDao: HookedSettingsDao }
})

type SettingsDaoModule = typeof import('../settingsDao')
type DesktopStore = SettingsDaoModule['desktopSettings']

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

let root: string
let file: string

const db = (): Database.Database => holder.db as Database.Database

async function load(): Promise<SettingsDaoModule> {
  holder.settings = new DesktopSettingsStore(
    new SharedSettingsDao(new BetterSqliteExecutor(db())),
    {},
    () => holder.sharedSchemaReady()
  )
  vi.resetModules()
  return await import('../settingsDao')
}

function rawRows(): Array<{ key: string; value: string }> {
  return db().prepare('SELECT key, value FROM settings ORDER BY key').all() as Array<{
    key: string
    value: string
  }>
}

function captureThrow(read: () => unknown): unknown {
  try {
    read()
  } catch (error) {
    return error
  }
  return undefined
}

function readsOf(store: DesktopStore): Array<() => unknown> {
  return [
    () => store.get('key'),
    () => store.getAll(),
    () => store.getOptimistic('key'),
    () => store.getAllOptimistic()
  ]
}

function expectReadsThrow(store: DesktopStore, error: unknown): void {
  for (const read of readsOf(store)) expect(captureThrow(read)).toBe(error)
}

async function expectWritesRejectedWithoutSql(
  store: DesktopStore,
  before: Array<{ key: string; value: string }>,
  failure?: unknown
): Promise<void> {
  const merge = vi.fn((current: string | undefined) => `${current}-merged`)
  const prepare = vi.spyOn(db(), 'prepare')
  const writes = [store.set('key', 'blocked'), store.remove('key'), store.update('key', merge)]
  const assertions = writes.map((write) =>
    failure === undefined
      ? expect(write).rejects.toThrow('Desktop settings are not ready')
      : expect(write).rejects.toBe(failure)
  )
  await Promise.all(assertions)

  expect(merge).not.toHaveBeenCalled()
  expect(prepare).not.toHaveBeenCalled()
  prepare.mockRestore()
  expect(rawRows()).toEqual(before)
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'shuvix-desktop-settings-dao-'))
  file = join(root, 'shuvix.db')
  holder.db = new Database(file)
  holder.sharedSchemaReady.mockReset()
  holder.sharedSchemaReady.mockResolvedValue(44)
  holder.markBusinessReady.mockReset()
  holder.markBusinessFailed.mockReset()
  holder.findAllHook = undefined
  db().exec('CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)')
})

afterEach(() => {
  holder.findAllHook = undefined
  vi.restoreAllMocks()
  if (db().open) db().close()
  holder.db = null
  rmSync(root, { recursive: true, force: true })
})

describe('desktop settingsDao · 真实 better-sqlite3', () => {
  it('DD-1 ready 后同步暴露历史行，不改 user_version、其他表或其他键', async () => {
    db().exec(`
      CREATE TABLE other_table (id TEXT PRIMARY KEY, value TEXT NOT NULL);
      INSERT INTO other_table VALUES ('row', 'untouched');
      PRAGMA user_version = 37;
    `)
    db().prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run('historical', 'old')
    db().prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run('keep', 'same')

    const loaded = await load()
    await loaded.desktopSettingsReady
    const { settingsDao, desktopSettings } = loaded
    const { databaseManager } = await import('../database')

    expect(desktopSettings).toBe(databaseManager.settings)
    expect(holder.markBusinessReady).toHaveBeenCalledTimes(1)
    expect(settingsDao.findByKey('historical')).toBe('old')
    expect(settingsDao.findAll()).toEqual({ historical: 'old', keep: 'same' })
    expect(desktopSettings.get('historical')).toBe('old')

    await settingsDao.upsert('historical', 'updated')
    expect(db().pragma('user_version', { simple: true })).toBe(37)
    expect(db().prepare('SELECT * FROM other_table').all()).toEqual([
      { id: 'row', value: 'untouched' }
    ])
    expect(settingsDao.findByKey('keep')).toBe('same')
  })

  it('DD-2 ready 后 upsert 乐观立即可读，await 后真实 SQL 一致；同键始终单行', async () => {
    db().prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run('key', 'old')
    const loaded = await load()
    await loaded.desktopSettingsReady
    const { settingsDao, desktopSettings } = loaded

    const pending = settingsDao.upsert('key', 'new')

    expect(settingsDao.findByKey('key')).toBe('old')
    expect(settingsDao.findOptimistic('key')).toBe('new')
    expect(desktopSettings.get('key')).toBe('old')
    expect(desktopSettings.getOptimistic('key')).toBe('new')
    expect(rawRows()).toEqual([{ key: 'key', value: 'old' }])
    await pending
    expect(rawRows()).toEqual([{ key: 'key', value: 'new' }])
    expect(settingsDao.findByKey('key')).toBe('new')
    expect(settingsDao.findOptimistic('key')).toBe('new')

    await settingsDao.upsert('key', 'latest')
    expect(rawRows()).toEqual([{ key: 'key', value: 'latest' }])
    expect(settingsDao.findAll()).toEqual({ key: 'latest' })
  })

  it('DD-3 ready 后 remove 乐观立即缺席、committed 等待落库，await 后精准删除真实 SQL 行', async () => {
    db().prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run('target', 'delete')
    db().prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run('keep', 'same')
    const loaded = await load()
    await loaded.desktopSettingsReady
    const { settingsDao, desktopSettings } = loaded

    const pending = settingsDao.remove('target')

    expect(settingsDao.findByKey('target')).toBe('delete')
    expect(settingsDao.findOptimistic('target')).toBeUndefined()
    expect(desktopSettings.get('target')).toBe('delete')
    expect(desktopSettings.getOptimistic('target')).toBeUndefined()
    expect(rawRows()).toEqual([
      { key: 'keep', value: 'same' },
      { key: 'target', value: 'delete' }
    ])
    await pending
    expect(rawRows()).toEqual([{ key: 'keep', value: 'same' }])
    expect(settingsDao.findAll()).toEqual({ keep: 'same' })
  })

  it('DD-4 ready 后关闭并用新 better-sqlite3 连接重载单例，持久值仍在', async () => {
    const first = await load()
    await first.desktopSettingsReady
    await first.settingsDao.upsert('persisted', '重启后可见')
    await first.settingsDao.upsert('deleted', 'remove')
    await first.settingsDao.remove('deleted')
    db().close()

    holder.db = new Database(file)
    const reopened = await load()
    await reopened.desktopSettingsReady

    expect(reopened.settingsDao.findAll()).toEqual({ persisted: '重启后可见' })
    expect(reopened.desktopSettings).not.toBe(first.desktopSettings)
    expect(rawRows()).toEqual([{ key: 'persisted', value: '重启后可见' }])
  })

  it('DD-5 初始 sharedSchemaReady pending：四种读取同步抛错，set/remove/update reject 且零 SQL/merge', async () => {
    db().prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run('key', 'old')
    const schemaReady = deferred<number>()
    holder.sharedSchemaReady.mockReturnValue(schemaReady.promise)

    const { desktopSettings, desktopSettingsReady } = await load()
    const before = rawRows()
    for (const read of readsOf(desktopSettings)) {
      expect(read).toThrow('Desktop settings are not ready')
    }
    await expectWritesRejectedWithoutSql(desktopSettings, before)
    expect(holder.sharedSchemaReady).toHaveBeenCalledTimes(1)

    schemaReady.resolve(44)
    await expect(desktopSettingsReady).resolves.toBe(44)
    expect(desktopSettings.get('key')).toBe('old')
    expect(desktopSettings.getOptimistic('key')).toBe('old')
  })

  it('DD-6 schemaReady 成功但 init/findAll 挂起仍全拒；释放后重读最新行并清掉 prime 的 stale 键', async () => {
    db().prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run('key', 'before')
    const schemaReady = deferred<number>()
    const findAllStarted = deferred<void>()
    const releaseFindAll = deferred<void>()
    holder.sharedSchemaReady.mockReturnValue(schemaReady.promise)
    holder.findAllHook = async (read) => {
      findAllStarted.resolve()
      await releaseFindAll.promise
      return await read()
    }

    const { desktopSettings, desktopSettingsReady } = await load()
    schemaReady.resolve(44)
    await findAllStarted.promise
    desktopSettings.prime({ stale: 'prime', key: 'stale prime' })
    const before = rawRows()
    for (const read of readsOf(desktopSettings)) {
      expect(read).toThrow('Desktop settings are not ready')
    }
    await expectWritesRejectedWithoutSql(desktopSettings, before)

    db().prepare('UPDATE settings SET value = ? WHERE key = ?').run('latest', 'key')
    db().prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run('fresh', 'new row')
    releaseFindAll.resolve()
    await expect(desktopSettingsReady).resolves.toBe(44)

    const latest = { fresh: 'new row', key: 'latest' }
    expect(desktopSettings.getAll()).toEqual(latest)
    expect(desktopSettings.getAllOptimistic()).toEqual(latest)
    expect(desktopSettings.get('key')).toBe('latest')
    expect(desktopSettings.get('stale')).toBeUndefined()
    expect(desktopSettings.getOptimistic('stale')).toBeUndefined()
  })

  it('DD-7 sharedSchemaReady 原样 reject：prime 的旧快照仍不可读，所有写拒绝且不触库', async () => {
    db().prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run('key', 'old')
    const schemaReady = deferred<number>()
    const failure = new Error('shared schema failed')
    holder.sharedSchemaReady.mockReturnValue(schemaReady.promise)

    const { desktopSettings, desktopSettingsReady } = await load()
    desktopSettings.prime({ key: 'stale snapshot', stale: 'prime' })
    const readyRejection = expect(desktopSettingsReady).rejects.toBe(failure)
    schemaReady.reject(failure)
    await readyRejection

    expectReadsThrow(desktopSettings, failure)
    await expectWritesRejectedWithoutSql(desktopSettings, rawRows(), failure)
  })

  it('DD-8 schemaReady 成功但 init/findAll 原样 reject：旧快照不可读，写不触库', async () => {
    db().prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run('key', 'old')
    const findAllStarted = deferred<void>()
    const findAllResult = deferred<SettingsValues>()
    const failure = new Error('settings findAll failed')
    holder.findAllHook = () => {
      findAllStarted.resolve()
      return findAllResult.promise
    }

    const { desktopSettings, desktopSettingsReady } = await load()
    await findAllStarted.promise
    desktopSettings.prime({ key: 'stale snapshot', stale: 'prime' })
    const readyRejection = expect(desktopSettingsReady).rejects.toBe(failure)
    findAllResult.reject(failure)
    await readyRejection

    expectReadsThrow(desktopSettings, failure)
    await expectWritesRejectedWithoutSql(desktopSettings, rawRows(), failure)
  })
})
