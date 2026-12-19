import { existsSync } from 'node:fs'
import { readFile, rm } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { BACKGROUND_CONTEXT as BG } from '@earendil-works/chord/context'
import { ROOT_CONVERSATION_ID, type EntryId, type Storage } from '@earendil-works/pi-durable'
import { commitWrites } from '@earendil-works/pi-durable/testing'
import { SqliteStorage } from '@earendil-works/pi-durable/storage/sqlite'
import { createSessionHost, type SessionHost } from '@shuvix/agent-runtime'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  defaultAgentConfig,
  fauxCatalog,
  fauxPort
} from '../../../../../packages/agent-runtime/src/durable/__tests__/support/agentConfig'
import { fauxKit } from '../../../../../packages/agent-runtime/src/durable/__tests__/support/faux'
import { makeTestToolHost } from '../../../../../packages/agent-runtime/src/durable/__tests__/support/toolHost'
import { allEntries } from '../../../../../packages/agent-runtime/src/durable/__tests__/support/transcript'
import { NodeSqliteRpcHarness } from './support/iosSqliteHarness'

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
  },
  indexedDb: {
    open: vi.fn(),
    delete: vi.fn()
  }
}))

vi.mock('@capacitor/core', () => ({
  Capacitor: { isNativePlatform: () => mocks.native },
  registerPlugin: () => mocks.rpc
}))

vi.mock('@earendil-works/pi-durable/storage/indexeddb', () => ({
  IndexedDbStorage: mocks.indexedDb
}))

import { IosSqliteDatabase } from '../iosSqlite'
import { createIosSessionStorage, iosSessionSqlitePath } from '../iosSessionStorage'

const SESSION_TABLES = [
  'durable_schema',
  'durable_metadata',
  'record_ids',
  'conversations',
  'entries',
  'tasks',
  'submissions',
  'documents',
  'document_revisions'
]

let harness: NodeSqliteRpcHarness
const storages: Storage[] = []
const hosts: SessionHost[] = []

function installNodeBackend(): void {
  mocks.rpc.open.mockImplementation((options) => harness.open(options))
  mocks.rpc.close.mockImplementation((options) => harness.close(options))
  mocks.rpc.exec.mockImplementation((options) => harness.exec(options))
  mocks.rpc.run.mockImplementation((options) => harness.run(options))
  mocks.rpc.query.mockImplementation((options) => harness.query(options))
  mocks.rpc.exists.mockImplementation((options) => harness.exists(options))
  mocks.rpc.delete.mockImplementation((options) => harness.delete(options))
}

function factory(
  knownPreviewStorages = new Set<string>()
): ReturnType<typeof createIosSessionStorage> {
  return createIosSessionStorage(knownPreviewStorages)
}

async function openStorage(sessionId: string, storageFactory = factory()): Promise<Storage> {
  const storage = await storageFactory.openStorage(sessionId)
  storages.push(storage)
  return storage
}

async function seedConversation(storage: Storage, text: string): Promise<EntryId> {
  const entryId = await storage.mintId<EntryId>()
  await commitWrites(
    storage,
    [
      { type: 'conversation', value: { id: ROOT_CONVERSATION_ID } },
      {
        type: 'entry',
        value: {
          id: entryId,
          conversationId: ROOT_CONVERSATION_ID,
          kind: 'ios.test',
          data: { text, embeddedNul: 'left\0right' }
        }
      }
    ],
    BG
  )
  return entryId
}

async function readEntryText(storage: Storage, entryId: EntryId): Promise<unknown> {
  const result = await storage.entry(entryId, BG)
  return result?.entry.data
}

function realSessionHost(storageFactory: ReturnType<typeof createIosSessionStorage>): SessionHost {
  const kit = fauxKit()
  const port = fauxPort()
  const host = createSessionHost({
    models: kit.models,
    toolHost: makeTestToolHost({ agentTools: [] }, () => undefined),
    resolveAgentConfig: () => defaultAgentConfig(),
    modelCatalog: fauxCatalog(kit, port),
    openStorage: storageFactory.openStorage,
    storageExists: storageFactory.storageExists,
    deleteStorage: storageFactory.deleteStorage,
    settingsOverrides: { retry: { enabled: false }, compaction: { enabled: false } },
    eventSink: { broadcast: () => undefined }
  })
  hosts.push(host)
  return host
}

beforeEach(async () => {
  mocks.native = true
  for (const method of [...Object.values(mocks.rpc), ...Object.values(mocks.indexedDb)]) {
    method.mockReset()
  }
  mocks.indexedDb.open.mockResolvedValue({ legacyIndexedDbData: 'do not read me' })
  mocks.indexedDb.delete.mockResolvedValue(undefined)
  harness = await NodeSqliteRpcHarness.create()
  installNodeBackend()
})

afterEach(async () => {
  for (const host of hosts.splice(0)) await host.closeAll()
  for (const storage of storages.splice(0)) {
    if (typeof storage.close === 'function') await storage.close(BG).catch(() => undefined)
  }
  await harness.dispose()
  vi.restoreAllMocks()
})

describe('createIosSessionStorage · 真实 SqliteStorage', () => {
  it('P0-01 原生打开 call-through 到真实 SqliteStorage.open，初始化 schema，禁止 IndexedDB', async () => {
    const openSpy = vi.spyOn(SqliteStorage, 'open')
    const storageFactory = factory()

    const storage = await openStorage('native/一', storageFactory)

    expect(openSpy).toHaveBeenCalledTimes(1)
    expect(openSpy.mock.calls[0][0]).toBeInstanceOf(IosSqliteDatabase)
    const openResult = openSpy.mock.results[0]
    expect(openResult?.type).toBe('return')
    await expect((openResult as { value: Promise<SqliteStorage> }).value).resolves.toBe(storage)
    expect(mocks.rpc.open).toHaveBeenCalledWith({
      path: 'sessions/native%2F%E4%B8%80.sqlite',
      foreignKeys: true
    })
    expect(mocks.indexedDb.open).not.toHaveBeenCalled()
    expect(mocks.indexedDb.delete).not.toHaveBeenCalled()
    expect(await storage.conversation(ROOT_CONVERSATION_ID, BG)).toBeUndefined()
    expect(await storage.mintId()).toBe(2)
    const nativeDatabase = openSpy.mock.calls[0][0] as IosSqliteDatabase
    await expect(
      nativeDatabase.get<{ foreign_keys: number }>('PRAGMA foreign_keys')
    ).resolves.toEqual({ foreign_keys: 1 })

    await storage.close(BG)
    const rows = harness.readRows(
      'sessions/native%2F%E4%B8%80.sqlite',
      "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name"
    )
    expect(rows.map((row) => row.name)).toEqual(expect.arrayContaining(SESSION_TABLES))
  })

  it('P0-02 真实 SqliteStorage 写入、关闭、重开后读回；独立 SQLite 检查器也可见', async () => {
    const storageFactory = factory()
    const first = await openStorage('persistent', storageFactory)
    const entryId = await seedConversation(first, 'persisted 文本')
    await first.close(BG)

    const persistedRows = harness.readRows(
      'sessions/persistent.sqlite',
      'SELECT record FROM entries'
    )
    expect(persistedRows).toHaveLength(1)
    expect(String(persistedRows[0].record)).toContain('persisted 文本')

    const reopened = await openStorage('persistent', storageFactory)
    expect(await readEntryText(reopened, entryId)).toEqual({
      text: 'persisted 文本',
      embeddedNul: 'left\0right'
    })
    expect(await reopened.conversation(ROOT_CONVERSATION_ID, BG)).toEqual({
      id: ROOT_CONVERSATION_ID
    })
    expect(mocks.indexedDb.open).not.toHaveBeenCalled()
  })

  it('P0-03 两个 session 的文件与数据隔离，删除 A 不影响 B', async () => {
    const storageFactory = factory()
    const a = await openStorage('session-a', storageFactory)
    const b = await openStorage('session-b', storageFactory)
    const aEntry = await seedConversation(a, 'belongs to A')
    const bEntry = await seedConversation(b, 'belongs to B')
    expect(await readEntryText(a, aEntry)).toMatchObject({ text: 'belongs to A' })
    expect(await readEntryText(b, bEntry)).toMatchObject({ text: 'belongs to B' })
    await a.close(BG)
    await b.close(BG)

    await storageFactory.deleteStorage('session-a')

    expect(existsSync(harness.file('sessions/session-a.sqlite'))).toBe(false)
    expect(existsSync(harness.file('sessions/session-b.sqlite'))).toBe(true)
    const reopenedB = await openStorage('session-b', storageFactory)
    expect(await readEntryText(reopenedB, bEntry)).toMatchObject({ text: 'belongs to B' })
    expect(mocks.rpc.open.mock.calls.map(([options]) => options.path)).toEqual([
      'sessions/session-a.sqlite',
      'sessions/session-b.sqlite',
      'sessions/session-b.sqlite'
    ])
  })

  it('P0-04 旧 IndexedDB 且无 SQLite 时真实 SessionHost.peek 不建库；显式 open 得新空库', async () => {
    const knownPreviewStorages = new Set(['legacy-session'])
    const storageFactory = factory(knownPreviewStorages)
    const host = realSessionHost(storageFactory)

    expect(await host.peek('legacy-session')).toBeUndefined()

    expect(mocks.rpc.open).not.toHaveBeenCalled()
    expect(existsSync(harness.file('sessions/legacy-session.sqlite'))).toBe(false)
    expect(mocks.indexedDb.open).not.toHaveBeenCalled()

    const opened = await host.open('legacy-session')
    const root = await opened.harness.conversation(ROOT_CONVERSATION_ID, BG)
    expect(root).toBeDefined()
    expect(await allEntries(root!)).toEqual([])
    expect(mocks.rpc.open).toHaveBeenCalledTimes(1)
    expect(mocks.rpc.open).toHaveBeenCalledWith({
      path: 'sessions/legacy-session.sqlite',
      foreignKeys: true
    })
    expect(mocks.indexedDb.open).not.toHaveBeenCalled()
    expect(mocks.indexedDb.delete).not.toHaveBeenCalled()
    expect(knownPreviewStorages).toEqual(new Set(['legacy-session']))
  })

  it('P0-05 原生 open 失败原样传播，不 fallback IndexedDB', async () => {
    const failure = new Error('native open failed')
    mocks.rpc.open.mockRejectedValueOnce(failure)

    await expect(openStorage('open-failure')).rejects.toBe(failure)

    expect(mocks.indexedDb.open).not.toHaveBeenCalled()
    expect(mocks.indexedDb.delete).not.toHaveBeenCalled()
  })

  it('P0-05 / P1 schema 迁移失败原样传播、关闭已开连接，不 fallback IndexedDB', async () => {
    const failure = new Error('migration failed')
    let injected = false
    mocks.rpc.exec.mockImplementation(async (options) => {
      if (!injected && options.sql.includes('CREATE TABLE')) {
        injected = true
        throw failure
      }
      await harness.exec(options)
    })

    await expect(openStorage('migration-failure')).rejects.toBe(failure)

    expect(injected).toBe(true)
    expect(mocks.rpc.close).toHaveBeenCalledTimes(1)
    expect(mocks.indexedDb.open).not.toHaveBeenCalled()
    expect(mocks.indexedDb.delete).not.toHaveBeenCalled()
  })

  it('P0-05 初始化后的原生 SQL 失败原样传播并回滚，不 fallback IndexedDB', async () => {
    const storageFactory = factory()
    const storage = await openStorage('sql-failure', storageFactory)
    const failure = new Error('native SQL failed')
    mocks.rpc.run.mockImplementationOnce(() => {
      throw failure
    })

    await expect(seedConversation(storage, 'not stored')).rejects.toBe(failure)

    expect(mocks.indexedDb.open).not.toHaveBeenCalled()
    expect(mocks.indexedDb.delete).not.toHaveBeenCalled()
    await storage.close(BG)
    expect(harness.readRows('sessions/sql-failure.sqlite', 'SELECT * FROM entries')).toEqual([])
  })

  it('P1 仅非原生预览走 IndexedDB，并维护 knownPreviewStorages', async () => {
    mocks.native = false
    const known = new Set<string>()
    const storageFactory = factory(known)

    await openStorage('preview / 一', storageFactory)
    expect(mocks.indexedDb.open).toHaveBeenCalledWith('shuvix-ios-session-preview / 一')
    expect(known.has('preview / 一')).toBe(true)
    await expect(storageFactory.storageExists('preview / 一')).resolves.toBe(true)
    await expect(storageFactory.storageExists('missing')).resolves.toBe(false)

    await storageFactory.deleteStorage('preview / 一')
    expect(mocks.indexedDb.delete).toHaveBeenCalledWith('shuvix-ios-session-preview / 一')
    expect(known.has('preview / 一')).toBe(false)
    for (const method of Object.values(mocks.rpc)) expect(method).not.toHaveBeenCalled()
  })

  it('P1 删除后显式重建是全新空库，不复活已删除记录', async () => {
    const storageFactory = factory()
    const first = await openStorage('recreate', storageFactory)
    const entryId = await seedConversation(first, 'old generation')
    await first.close(BG)
    await storageFactory.deleteStorage('recreate')

    const recreated = await openStorage('recreate', storageFactory)

    expect(await recreated.conversation(ROOT_CONVERSATION_ID, BG)).toBeUndefined()
    expect(await recreated.entry(entryId, BG)).toBeUndefined()
    expect(await recreated.mintId()).toBe(2)
  })

  it('P1 真实 SessionHost 使用三个工厂 seam，createAgent 后 closeAll/peek 能读回根会话', async () => {
    const storageFactory = factory()
    const firstHost = realSessionHost(storageFactory)
    const first = await firstHost.open('wired-host')
    await first.createAgent()
    expect(await first.harness.conversation(ROOT_CONVERSATION_ID, BG)).toBeDefined()
    await firstHost.closeAll()

    const secondHost = realSessionHost(storageFactory)
    const reopened = await secondHost.peek('wired-host')

    expect(reopened).toBeDefined()
    expect(await reopened!.harness.conversation(ROOT_CONVERSATION_ID, BG)).toBeDefined()
    expect(mocks.rpc.open.mock.calls.map(([options]) => options.path)).toEqual([
      'sessions/wired-host.sqlite',
      'sessions/wired-host.sqlite'
    ])
    expect(mocks.indexedDb.open).not.toHaveBeenCalled()
  })
})

describe('createIosSessionStorage · exists/delete/path', () => {
  it('P0-12 storageExists 不创建文件，只认主文件，不读 knownPreviewStorages', async () => {
    const known = new Set(['probe'])
    const storageFactory = factory(known)

    await expect(storageFactory.storageExists('probe')).resolves.toBe(false)
    expect(existsSync(harness.file('sessions/probe.sqlite'))).toBe(false)
    expect(mocks.rpc.open).not.toHaveBeenCalled()
    expect(mocks.indexedDb.open).not.toHaveBeenCalled()

    const storage = await openStorage('probe', storageFactory)
    await storage.close(BG)
    await expect(storageFactory.storageExists('probe')).resolves.toBe(true)

    await harness.writeNativeFile('sessions/probe.sqlite-wal')
    await harness.writeNativeFile('sessions/probe.sqlite-shm')
    await rm(harness.file('sessions/probe.sqlite'))
    await expect(storageFactory.storageExists('probe')).resolves.toBe(false)
    expect(known).toEqual(new Set(['probe']))
    expect(mocks.rpc.exists.mock.calls.map(([options]) => options.path)).toEqual([
      'sessions/probe.sqlite',
      'sessions/probe.sqlite',
      'sessions/probe.sqlite'
    ])
  })

  it('P0-13 close 后删除恰好处理 sqlite/-wal/-shm；其他会话和 ios-state.json 不动，重复删除幂等', async () => {
    const storageFactory = factory()
    const a = await openStorage('delete-a', storageFactory)
    const b = await openStorage('delete-b', storageFactory)
    await a.close(BG)
    await b.close(BG)
    for (const path of [
      'sessions/delete-a.sqlite-wal',
      'sessions/delete-a.sqlite-shm',
      'sessions/delete-b.sqlite-wal',
      'sessions/delete-b.sqlite-shm'
    ]) {
      await harness.writeNativeFile(path)
    }
    await harness.writeNativeFile('ios-state.json', '{"settings":{}}')
    await harness.writeNativeFile('sessions/other.sqlite')

    await storageFactory.deleteStorage('delete-a')
    await storageFactory.deleteStorage('delete-a')

    for (const suffix of ['', '-wal', '-shm']) {
      expect(existsSync(harness.file(`sessions/delete-a.sqlite${suffix}`))).toBe(false)
      expect(existsSync(harness.file(`sessions/delete-b.sqlite${suffix}`))).toBe(true)
    }
    expect(existsSync(harness.file('sessions/other.sqlite'))).toBe(true)
    expect(existsSync(harness.file('ios-state.json'))).toBe(true)
    expect(mocks.rpc.delete).toHaveBeenCalledTimes(2)
    expect(mocks.rpc.delete).toHaveBeenNthCalledWith(1, { path: 'sessions/delete-a.sqlite' })
    expect(mocks.rpc.delete).toHaveBeenNthCalledWith(2, { path: 'sessions/delete-a.sqlite' })
    await expect(storageFactory.deleteStorage('never-existed')).resolves.toBeUndefined()
  })

  it.each([
    ['普通 id', 'session-123', 'sessions/session-123.sqlite'],
    ['Unicode 与空格', '会话 A', 'sessions/%E4%BC%9A%E8%AF%9D%20A.sqlite']
  ])('P0-14 合法 id 生成预期原生路径：%s', async (_label, sessionId, expected) => {
    const storageFactory = factory()
    await storageFactory.storageExists(sessionId)
    expect(iosSessionSqlitePath(sessionId)).toBe(expected)
    expect(mocks.rpc.exists).toHaveBeenCalledWith({ path: expected })
  })

  it.each([
    ['空串', ''],
    ['dot', '.'],
    ['dotdot', '..'],
    ['父目录与斜杠', '../outside/absolute'],
    ['反斜杠', '..\\outside\\file'],
    ['POSIX 绝对路径', '/etc/passwd'],
    ['Windows 绝对路径', 'C:\\Windows\\system32'],
    ['NUL', 'prefix\0suffix'],
    ['超长组件', 'x'.repeat(4096)]
  ])('P0-14 敌对 id 不越出 sessions 沙箱：%s', async (_label, sessionId) => {
    const storageFactory = factory()

    await expect(storageFactory.storageExists(sessionId)).resolves.toBe(false)

    const nativePath = iosSessionSqlitePath(sessionId)
    expect(nativePath).toBe(`sessions/${encodeURIComponent(sessionId)}.sqlite`)
    expect(nativePath.startsWith('sessions/')).toBe(true)
    expect(nativePath.slice('sessions/'.length)).not.toContain('/')
    expect(nativePath.slice('sessions/'.length)).not.toContain('\\')
    expect(nativePath.slice('sessions/'.length)).not.toContain('\0')
    expect(mocks.rpc.exists).toHaveBeenCalledWith({ path: nativePath })
    expect(harness.file(nativePath).startsWith(`${harness.root}/`)).toBe(true)
  })
})

describe('iOS 生产存储依赖图', () => {
  it('P0-16 从 iosSqlite/iosSessionStorage 可达的本地生产源码不 import Node SQLite 或 FS 适配器', async () => {
    const sourceRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
    const entries = [
      resolve(sourceRoot, 'host/iosSqlite.ts'),
      resolve(sourceRoot, 'host/iosSessionStorage.ts')
    ]
    const visited = new Set<string>()
    const pending = [...entries]
    const bannedImport =
      /node:(?:sqlite|fs)(?:\/|\b)|@earendil-works\/(?:chord\/sqlite\/node|pi-durable\/storage\/sqlite\/node)/

    while (pending.length > 0) {
      const file = pending.pop()!
      if (visited.has(file)) continue
      visited.add(file)
      const source = await readFile(file, 'utf8')
      const specifiers = [...source.matchAll(/(?:\bfrom\s*|\bimport\s*)['"]([^'"]+)['"]/g)].map(
        (match) => match[1]
      )
      for (const specifier of specifiers) {
        expect(specifier, `${file} must not import ${specifier}`).not.toMatch(bannedImport)
        if (!specifier.startsWith('.')) continue
        const base = resolve(dirname(file), specifier)
        for (const candidate of [`${base}.ts`, resolve(base, 'index.ts')]) {
          if (existsSync(candidate)) {
            pending.push(candidate)
            break
          }
        }
      }
    }

    expect(visited).toEqual(new Set(entries))
  })
})
