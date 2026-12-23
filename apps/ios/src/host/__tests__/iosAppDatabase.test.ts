import { DatabaseSync } from 'node:sqlite'
import { APP_SCHEMA_BASELINE, APP_SCHEMA_MIGRATIONS, APP_SCHEMA_VERSION } from '@shuvix/app-storage'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { deferred, NodeSqliteRpcHarness } from './support/iosSqliteHarness'

const BASELINE_EXEC_SQL = [
  'BEGIN IMMEDIATE',
  ...APP_SCHEMA_BASELINE,
  `PRAGMA user_version = ${APP_SCHEMA_VERSION}`,
  'COMMIT'
]

const LATEST_SCHEMA_VERSION = APP_SCHEMA_MIGRATIONS.at(-1)?.version ?? APP_SCHEMA_VERSION

async function expectedFullExecSql(): Promise<string[]> {
  const out = [...BASELINE_EXEC_SQL]
  for (const m of APP_SCHEMA_MIGRATIONS) {
    const stmts: string[] = []
    await m.up({
      exec: async (sql: string) => {
        stmts.push(sql)
      }
    } as never)
    out.push('BEGIN IMMEDIATE', ...stmts, `PRAGMA user_version = ${m.version}`, 'COMMIT')
  }
  return out
}

const EXPECTED_TABLES = [
  'browser_history_urls',
  'browser_history_visits',
  'classifier_logs',
  'db_credentials',
  'http_logs',
  'library_categories',
  'library_fields',
  'library_item_categories',
  'library_item_fields',
  'library_item_tags',
  'library_items',
  'library_links',
  'library_tag_groups',
  'library_tags',
  'library_versions',
  'mcp_server_logs',
  'mcp_servers',
  'md_attrs',
  'projects',
  'provider_models',
  'providers',
  'session_acl',
  'session_day_prompts',
  'session_unread',
  'sessions',
  'settings',
  'ssh_credentials',
  'telegram_bots',
  'trigger_logs',
  'web_search_keys'
]

const mocks = vi.hoisted(() => ({
  native: true,
  rpc: {
    open: vi.fn(),
    close: vi.fn(),
    exec: vi.fn(),
    run: vi.fn(),
    query: vi.fn(),
    exists: vi.fn(),
    delete: vi.fn()
  }
}))

vi.mock('@capacitor/core', () => ({
  Capacitor: { isNativePlatform: () => mocks.native },
  registerPlugin: () => mocks.rpc
}))

let harness: NodeSqliteRpcHarness

function installNodeBackend(): void {
  mocks.rpc.open.mockImplementation((options) => harness.open(options))
  mocks.rpc.close.mockImplementation((options) => harness.close(options))
  mocks.rpc.exec.mockImplementation((options) => harness.exec(options))
  mocks.rpc.run.mockImplementation((options) => harness.run(options))
  mocks.rpc.query.mockImplementation((options) => harness.query(options))
  mocks.rpc.exists.mockImplementation((options) => harness.exists(options))
  mocks.rpc.delete.mockImplementation((options) => harness.delete(options))
}

async function loadOpen(): Promise<typeof import('../iosAppDatabase').openIosAppDatabase> {
  return (await import('../iosAppDatabase')).openIosAppDatabase
}

function execSql(): string[] {
  return mocks.rpc.exec.mock.calls.map(([options]) => options.sql)
}

beforeEach(async () => {
  vi.resetModules()
  mocks.native = true
  for (const method of Object.values(mocks.rpc)) method.mockReset()
  harness = await NodeSqliteRpcHarness.create()
  installNodeBackend()
})

afterEach(async () => {
  await harness.dispose()
})

describe('openIosAppDatabase · 中央库（v44 基线 + 增量迁移）与外键契约', () => {
  it('IA-1 fresh 只开 shuvix.db/foreignKeys=true，建 v44 基线并迁移到最新版，外键级联且退役表不复活', async () => {
    const open = await loadOpen()

    const database = await open()

    expect(mocks.rpc.open).toHaveBeenCalledTimes(1)
    expect(mocks.rpc.open).toHaveBeenCalledWith({ path: 'shuvix.db', foreignKeys: true })
    expect(execSql()).toEqual(await expectedFullExecSql())
    await expect(database.get<{ foreign_keys: number }>('PRAGMA foreign_keys')).resolves.toEqual({
      foreign_keys: 1
    })
    const tables = await database.all<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name"
    )
    expect(tables.map((row) => row.name)).toEqual(EXPECTED_TABLES)
    const unreadColumns = await database.all<{ name: string }>('PRAGMA table_info(session_unread)')
    expect(unreadColumns.map((row) => row.name)).toContain('readAt')
    for (const retired of [
      'custom_sub_agents',
      'widgets',
      'messages',
      'message_steps',
      'chat_messages'
    ]) {
      expect(tables.map((row) => row.name)).not.toContain(retired)
    }

    await database.run(
      'INSERT INTO providers (id, name, createdAt, updatedAt) VALUES (?, ?, ?, ?)',
      'delete-provider',
      'delete-provider',
      0,
      0
    )
    await database.run(
      'INSERT INTO providers (id, name, createdAt, updatedAt) VALUES (?, ?, ?, ?)',
      'keep-provider',
      'keep-provider',
      0,
      0
    )
    await database.run(
      'INSERT INTO provider_models (id, providerId, modelId) VALUES (?, ?, ?)',
      'delete-model',
      'delete-provider',
      'model'
    )
    await database.run(
      'INSERT INTO provider_models (id, providerId, modelId) VALUES (?, ?, ?)',
      'keep-model',
      'keep-provider',
      'model'
    )
    await database.run('DELETE FROM providers WHERE id = ?', 'delete-provider')
    await expect(database.all('SELECT id FROM providers ORDER BY id')).resolves.toEqual([
      { id: 'keep-provider' }
    ])
    await expect(
      database.all('SELECT id, providerId FROM provider_models ORDER BY id')
    ).resolves.toEqual([{ id: 'keep-model', providerId: 'keep-provider' }])
    await database.close()

    expect(harness.readRows('shuvix.db', 'SELECT key, value FROM settings')).toEqual([])
    expect(harness.readRows('shuvix.db', 'PRAGMA user_version')).toEqual([
      { user_version: BigInt(LATEST_SCHEMA_VERSION) }
    ])
  })

  it('IA-2 v0 已有 settings 行与其他表原样保留，同时补齐基线与增量迁移', async () => {
    const seed = new DatabaseSync(harness.file('shuvix.db'))
    seed.exec(`
      CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE other_table (id TEXT PRIMARY KEY, value TEXT NOT NULL);
      INSERT INTO settings VALUES ('historical', 'old');
      INSERT INTO settings VALUES ('keep', 'same');
      INSERT INTO other_table VALUES ('row', 'untouched');
    `)
    seed.close()
    const open = await loadOpen()

    const database = await open()
    expect(await database.all('SELECT key, value FROM settings ORDER BY key')).toEqual([
      { key: 'historical', value: 'old' },
      { key: 'keep', value: 'same' }
    ])
    expect(await database.all('SELECT * FROM other_table')).toEqual([
      { id: 'row', value: 'untouched' }
    ])
    expect(execSql()).toEqual(await expectedFullExecSql())
    await database.close()

    expect(harness.readRows('shuvix.db', 'PRAGMA user_version')).toEqual([
      { user_version: BigInt(LATEST_SCHEMA_VERSION) }
    ])
  })

  it('IA-3 并发 open 共享同一 Promise/连接，原生 open 与完整基线都只执行一次', async () => {
    const releaseOpen = deferred<void>()
    mocks.rpc.open.mockImplementation(async (options: { path: string; foreignKeys?: boolean }) => {
      await releaseOpen.promise
      return await harness.open(options)
    })
    const open = await loadOpen()

    const first = open()
    const second = open()
    const third = open()

    expect(second).toBe(first)
    expect(third).toBe(first)
    expect(mocks.rpc.open).toHaveBeenCalledTimes(1)
    expect(mocks.rpc.exec).not.toHaveBeenCalled()

    releaseOpen.resolve()
    const [a, b, c] = await Promise.all([first, second, third])
    expect(b).toBe(a)
    expect(c).toBe(a)
    expect(mocks.rpc.open).toHaveBeenCalledTimes(1)
    expect(execSql()).toEqual(await expectedFullExecSql())
    await a.close()
  })

  it('IA-4 原生 open 失败原样传播，不执行 DDL/close；下次 open 可重试成功', async () => {
    const failure = new Error('native open failed')
    mocks.rpc.open.mockRejectedValueOnce(failure)
    const open = await loadOpen()

    await expect(open()).rejects.toBe(failure)
    expect(mocks.rpc.exec).not.toHaveBeenCalled()
    expect(mocks.rpc.close).not.toHaveBeenCalled()

    const database = await open()
    expect(mocks.rpc.open).toHaveBeenCalledTimes(2)
    expect(execSql()).toEqual(await expectedFullExecSql())
    await database.close()
  })

  it('IA-5 baseline DDL 失败回滚并 close；下次 open 用新连接重试完整基线', async () => {
    const failure = new Error('baseline DDL failed')
    let injected = false
    mocks.rpc.exec.mockImplementation(async (options: { connectionId: string; sql: string }) => {
      if (!injected && options.sql === APP_SCHEMA_BASELINE[0]) {
        injected = true
        throw failure
      }
      return await harness.exec(options)
    })
    const open = await loadOpen()

    await expect(open()).rejects.toBe(failure)
    expect(mocks.rpc.close).toHaveBeenCalledTimes(1)
    expect(mocks.rpc.close).toHaveBeenCalledWith({ connectionId: 'node-native-1' })
    expect(execSql()).toEqual(['BEGIN IMMEDIATE', APP_SCHEMA_BASELINE[0], 'ROLLBACK'])
    expect(harness.readRows('shuvix.db', 'PRAGMA user_version')).toEqual([{ user_version: 0n }])

    const database = await open()
    expect(mocks.rpc.open).toHaveBeenCalledTimes(2)
    expect(execSql().slice(3)).toEqual(await expectedFullExecSql())
    await expect(database.all('SELECT key, value FROM settings')).resolves.toEqual([])
    await expect(database.get<{ foreign_keys: number }>('PRAGMA foreign_keys')).resolves.toEqual({
      foreign_keys: 1
    })
    await database.close()
  })

  it('IA-6 设置写后关闭并以新模块/连接重开仍保留，重复 open 不重跑基线', async () => {
    const firstOpen = await loadOpen()
    const first = await firstOpen()
    await first.run('INSERT INTO settings (key, value) VALUES (?, ?)', 'persisted', '重启后可见')
    await first.close()

    vi.resetModules()
    const reopened = await (await loadOpen())()
    await expect(reopened.all('SELECT key, value FROM settings')).resolves.toEqual([
      { key: 'persisted', value: '重启后可见' }
    ])
    expect(mocks.rpc.open).toHaveBeenCalledTimes(2)
    expect(execSql()).toEqual(await expectedFullExecSql())
    await reopened.close()
  })
})
