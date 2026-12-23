/**
 * iOS 会话目录回归（native SQLite 真源）：
 *
 *   - IOS-SRC-02/04：native 只读写 shuvix.db.sessions；ios-sessions.json 与 ios-state.sessions 都不读取/不迁移；
 *     关闭连接并整页 reload 后目录保留，不复活已删行。
 *   - IOS-API-01/02：session create/list/update/unread/ACL/delete 落 SQL 行（settings 文本、时间戳整数）。
 *   - IOS-TIME-01/02：lastActiveAt 只由消息受理/落下写一次；自动标题落 settings.titleOrigin，run_state 不写目录。
 *   - IOS-DEL-03/04：pending 恢复失败保持封存、随后重试成功；带项目 scope 的 pending 只清该项目成员。
 *   - IOS-WC-01/02：RAISE(IGNORE) 的更新返回失败不广播；删除 0 行报 SessionDeleteIncompleteError，
 *     pending 保留并可重试，最终清行与未读/ACL。
 *   - IOS-COMP-03：旧会话只有 settings 字符串时仍可读，运行配置回退默认模型并写回 settings。
 */
import { existsSync } from 'node:fs'
import type { AppEvent } from '@shuvix/chat-protocol/appEvents'
import type { DurableSession, SessionHost, SessionHostDeps } from '@shuvix/agent-runtime'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SandboxStatus } from '../../runtime/iosUnkernelExecDriver'
import type { IosSqliteDatabase } from '../iosSqlite'
import {
  SESSIONS_FILE,
  STATE_FILE,
  makeAclEntry,
  makeSession,
  makeState,
  parseStateText,
  writeProjectsFile
} from './support/iosProjectFixtures'
import { NodeSqliteRpcHarness } from './support/iosSqliteHarness'

const mocks = vi.hoisted(() => {
  const files = new Map<string, string>()
  const storageDeletes: string[] = []
  const sessionDeletes: string[] = []
  const hosts: SessionHost[] = []
  let status: SandboxStatus = { phase: 'idle' }
  let failDeleteId: string | undefined
  let failDeleteError: Error | undefined

  const driver = {
    getStatus: vi.fn<() => SandboxStatus>(() => ({ ...status })),
    ensureClient: vi.fn(async () => {
      status = { phase: 'running' }
      return {}
    }),
    stop: vi.fn(async () => {
      status = { phase: 'idle' }
    }),
    sync: vi.fn(async () => undefined),
    onStatusChange: vi.fn(() => () => undefined),
    onLog: vi.fn(() => () => undefined)
  }

  return {
    files,
    sessionDeletes,
    hosts,
    driver,
    sessionDeps: undefined as SessionHostDeps | undefined,
    read: vi.fn(),
    write: vi.fn(),
    idebOpen: vi.fn(),
    idebDelete: vi.fn(async (name: string) => {
      storageDeletes.push(name)
    }),
    storageDeletes,
    rpc: {
      open: vi.fn(),
      close: vi.fn(),
      exec: vi.fn(),
      run: vi.fn(),
      query: vi.fn(),
      exists: vi.fn(),
      delete: vi.fn(),
      reset: vi.fn(),
      getRedactionKey: vi.fn()
    },
    setDeleteFailure(sessionId: string, error: Error) {
      failDeleteId = sessionId
      failDeleteError = error
    },
    consumeDeleteFailure(sessionId: string): Error | undefined {
      if (failDeleteId !== sessionId) return undefined
      const error = failDeleteError ?? new Error('session delete failed')
      failDeleteId = undefined
      failDeleteError = undefined
      return error
    },
    reset() {
      files.clear()
      storageDeletes.length = 0
      sessionDeletes.length = 0
      hosts.length = 0
      this.sessionDeps = undefined
      status = { phase: 'idle' }
      failDeleteId = undefined
      failDeleteError = undefined
      this.read.mockReset()
      this.write.mockReset()
      this.idebOpen.mockReset()
      this.idebDelete.mockClear()
      this.read.mockImplementation(async (path: string) => files.get(path) ?? null)
      this.write.mockImplementation(async (path: string, text: string) => {
        files.set(path, text)
      })
      this.idebOpen.mockImplementation(async () => ({}))
      for (const fn of Object.values(driver)) fn.mockClear()
    }
  }
})

vi.mock('@capacitor/core', () => ({
  Capacitor: { isNativePlatform: () => true },
  registerPlugin: () => mocks.rpc
}))

vi.mock('@earendil-works/pi-durable/storage/indexeddb', () => ({
  IndexedDbStorage: {
    open: mocks.idebOpen,
    delete: mocks.idebDelete
  }
}))

vi.mock('../../runtime/iosUnkernelExecDriver', () => ({
  iosUnkernelExecDriver: mocks.driver
}))

vi.mock('../iosNativeFs', () => ({
  readHostText: mocks.read,
  writeHostText: mocks.write,
  removeHostFile: vi.fn(async (path: string) => {
    mocks.files.delete(path)
  })
}))

vi.mock('../iosStreamFetch', () => ({ installIosNativeFetch: vi.fn() }))
vi.mock('../iosLayoutMetrics', () => ({ notifyIosAppReady: vi.fn() }))

vi.mock('@shuvix/agent-runtime', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@shuvix/agent-runtime')>()
  return {
    ...actual,
    createModelRegistry: vi.fn((options: Parameters<typeof actual.createModelRegistry>[0]) => {
      const registry = actual.createModelRegistry(options)
      vi.spyOn(registry.models, 'getModels').mockReturnValue([])
      return registry
    }),
    createHookRunner: vi.fn((options: Parameters<typeof actual.createHookRunner>[0]) => {
      // 目录/事件单测不跑后台 titler 子代理（避免额外 LLM 请求与异步标题写入干扰时序断言）
      return actual.createHookRunner({
        ...options,
        listHooks: () => options.listHooks().filter((entry) => entry.file.name !== 'auto-title')
      })
    }),
    createSessionHost: vi.fn((deps: Parameters<typeof actual.createSessionHost>[0]) => {
      mocks.sessionDeps = deps
      const host = actual.createSessionHost(deps)
      mocks.hosts.push(host)
      const originalDelete = host.delete.bind(host)
      vi.spyOn(host, 'delete').mockImplementation(async (sessionId: string) => {
        mocks.sessionDeletes.push(sessionId)
        const failure = mocks.consumeDeleteFailure(sessionId)
        if (failure) throw failure
        await originalDelete(sessionId)
      })
      return host
    })
  }
})

let harness: NodeSqliteRpcHarness

function installNodeBackend(current: NodeSqliteRpcHarness): void {
  mocks.rpc.open.mockImplementation((options) => current.open(options))
  mocks.rpc.close.mockImplementation((options) => current.close(options))
  mocks.rpc.exec.mockImplementation((options) => current.exec(options))
  mocks.rpc.run.mockImplementation((options) => current.run(options))
  mocks.rpc.query.mockImplementation((options) => current.query(options))
  mocks.rpc.exists.mockImplementation((options) => current.exists(options))
  mocks.rpc.delete.mockImplementation((options) => current.delete(options))
  mocks.rpc.reset.mockImplementation(async () => undefined)
  mocks.rpc.getRedactionKey.mockResolvedValue({ keyBase64: btoa('\0'.repeat(32)) })
}

async function openAppDatabase(): Promise<IosSqliteDatabase> {
  const { openIosAppDatabase } = await import('../iosAppDatabase')
  return await openIosAppDatabase()
}

async function closeAppDatabase(): Promise<void> {
  await (await openAppDatabase()).close()
}

async function createApi(): Promise<ShuviXAPI> {
  const { createIosWindowApi } = await import('../iosApiBridge')
  return (await createIosWindowApi()) as unknown as ShuviXAPI
}

async function reloadApi(): Promise<ShuviXAPI> {
  await closeAppDatabase()
  const { resetIosSqliteConnections } = await import('../iosSqlite')
  await resetIosSqliteConnections()
  vi.resetModules()
  return await createApi()
}

function subscribeAppEvents(api: ShuviXAPI): { events: AppEvent[]; off: () => void } {
  const events: AppEvent[] = []
  const off = api.events.subscribe((event) => events.push(event))
  return { events, off }
}

function rawState(): Record<string, unknown> {
  const parsed = parseStateText(mocks.files.get(STATE_FILE))
  if (!parsed) throw new Error('missing state file')
  return parsed
}

function seedStateRaw(
  overrides: Record<string, unknown> = {},
  options: { keepSessions?: boolean } = {}
): void {
  const state = makeState(overrides)
  if (!options.keepSessions) delete (state as Record<string, unknown>).sessions
  mocks.files.set(STATE_FILE, JSON.stringify(state))
}

async function seedProjectRow(
  db: IosSqliteDatabase,
  id: string,
  path = `/work/${id}`
): Promise<void> {
  await db.run(
    'INSERT INTO projects (id, name, path, systemPrompt, settings, archivedAt, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    id,
    id,
    path,
    '',
    '{}',
    0,
    1000,
    1000
  )
}

async function seedSessionRow(
  db: IosSqliteDatabase,
  id: string,
  over: {
    title?: string
    projectId?: string | null
    parentId?: string | null
    settings?: Record<string, unknown> | string
    storageKind?: string
    createdAt?: number
    updatedAt?: number
    lastActiveAt?: number
  } = {}
): Promise<void> {
  await db.run(
    `INSERT INTO sessions (id, title, projectId, parentId, storageKind, settings, createdAt, updatedAt, lastActiveAt)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    id,
    over.title ?? id,
    over.projectId ?? null,
    over.parentId ?? null,
    over.storageKind ?? 'durable-sqlite-1',
    typeof over.settings === 'string'
      ? over.settings
      : JSON.stringify(over.settings ?? { enabledTools: [], runtimeEnvId: 'ios-alpine' }),
    over.createdAt ?? 1000,
    over.updatedAt ?? 1000,
    over.lastActiveAt ?? 1000
  )
}

async function seedSetting(db: IosSqliteDatabase, key: string, value: string): Promise<void> {
  await db.run('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)', key, value)
}

async function seedDefaultModel(db: IosSqliteDatabase): Promise<void> {
  await seedSetting(db, 'general.defaultProvider', 'faux')
  await seedSetting(db, 'general.defaultModel', 'faux-1')
  await seedSetting(db, 'provider.iosLegacyMigration.v1', 'done')
  await db.run(
    `INSERT INTO providers (id, name, displayName, apiKey, baseUrl, apiProtocol, metadata, isBuiltin, isEnabled, sortOrder, createdAt, updatedAt, oauth)
     VALUES (?, ?, ?, '', '', 'openai-completions', '{}', 0, 1, 0, 1, 1, '')`,
    'faux',
    'faux',
    'Faux'
  )
  for (const [index, modelId] of ['faux-1', 'faux-2'].entries()) {
    await db.run(
      `INSERT INTO provider_models (id, providerId, modelId, isEnabled, sortOrder, capabilities)
       VALUES (?, ?, ?, 1, ?, '{}')`,
      `faux:${modelId}`,
      'faux',
      modelId,
      index
    )
  }
}

function sqlSessions(): Array<Record<string, any>> {
  return harness
    .readRows(
      'shuvix.db',
      'SELECT id, title, projectId, parentId, storageKind, settings, createdAt, updatedAt, lastActiveAt FROM sessions ORDER BY id'
    )
    .map((row) => ({
      ...row,
      createdAt: Number(row.createdAt),
      updatedAt: Number(row.updatedAt),
      lastActiveAt: Number(row.lastActiveAt),
      settings: (() => {
        try {
          return JSON.parse(String(row.settings ?? '{}'))
        } catch {
          return {}
        }
      })()
    }))
}

function sqlSession(id: string): Record<string, any> | undefined {
  return sqlSessions().find((row) => row.id === id)
}

function fakeDurableSession(overrides: Record<string, unknown> = {}): DurableSession {
  return {
    submitUser: vi.fn(async () => ({})),
    steer: vi.fn(async () => ({})),
    followUp: vi.fn(async () => ({})),
    ...overrides
  } as unknown as DurableSession
}

async function settle(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0))
  await new Promise((resolve) => setTimeout(resolve, 0))
}

beforeEach(async () => {
  vi.resetModules()
  mocks.reset()
  for (const method of Object.values(mocks.rpc)) method.mockReset()
  harness = await NodeSqliteRpcHarness.create()
  installNodeBackend(harness)
})

afterEach(async () => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  for (const host of [...mocks.hosts]) {
    await host.closeAll().catch(() => undefined)
  }
  await harness.dispose()
})

describe('iOS session catalog · native 真源与恢复', () => {
  it('IOS-SRC-02 native 只读写 shuvix.db.sessions；ios-sessions.json 与 ios-state.sessions 忽略且回写剥离', async () => {
    const db = await openAppDatabase()
    await seedSessionRow(db, 'sql-row', { title: 'SQL Row', lastActiveAt: 2000 })
    // 旧预览文件（甚至损坏）与 state 内联 sessions 都不应影响 native
    mocks.files.set(SESSIONS_FILE, '{broken json')
    const state = makeState({
      sessions: [makeSession('legacy-state', { title: 'Legacy State' })]
    })
    mocks.files.set(STATE_FILE, JSON.stringify(state))

    const api = await createApi()
    expect((await api.session.list()).map((session) => session.id)).toEqual(['sql-row'])
    expect(await api.session.getById('legacy-state')).toBeNull()
    expect(await api.session.getById('json-only')).toBeNull()

    const created = await api.session.create({ title: '  Native Fresh  ' })
    expect(created.title).toBe('Native Fresh')
    expect(created.storageKind).toBe('durable-sqlite-1')
    expect(sqlSession(created.id)).toMatchObject({
      title: 'Native Fresh',
      projectId: null,
      settings: { enabledTools: [], runtimeEnvId: 'ios-alpine' }
    })
    expect(mocks.files.get(SESSIONS_FILE)).toBe('{broken json')

    await api.session.delete(created.id)
    expect(rawState()).not.toHaveProperty('sessions')
    expect(JSON.stringify(rawState())).not.toContain('legacy-state')
    expect(mocks.read.mock.calls.map(([path]) => path)).not.toContain(SESSIONS_FILE)
    expect(mocks.write.mock.calls.map(([path]) => path)).not.toContain(SESSIONS_FILE)
    expect(mocks.rpc.exists.mock.calls.map(([options]) => options.path)).not.toContain(
      SESSIONS_FILE
    )
  })

  it('IOS-SRC-04 native 关闭连接并 reload 后保留 SQL 会话与删除结果', async () => {
    const db = await openAppDatabase()
    await seedSessionRow(db, 'older', { title: 'Older', lastActiveAt: 1000, updatedAt: 9000 })
    await seedSessionRow(db, 'newer', { title: 'Newer', lastActiveAt: 2000, updatedAt: 1000 })
    await seedSessionRow(db, 'drop-me', { title: 'Drop', lastActiveAt: 1500 })
    const api = await createApi()
    await api.session.updateTitle({ id: 'older', title: 'Older renamed' })
    await api.session.delete('drop-me')
    const created = await api.session.create({ title: 'After delete' })

    const reloaded = await reloadApi()
    const list = await reloaded.session.list()
    expect(list.map((session) => session.id)).toEqual([created.id, 'newer', 'older'])
    expect(list.find((session) => session.id === 'older')?.title).toBe('Older renamed')
    expect(await reloaded.session.getById('drop-me')).toBeNull()
    expect(
      harness.readRows('shuvix.db', 'SELECT id FROM sessions ORDER BY id').map((row) => row.id)
    ).toEqual([created.id, 'newer', 'older'].sort())
  })
})

describe('iOS session API · native parity', () => {
  it('IOS-API-01/02 会话 CRUD/排序/成员/未读/删除落 SQL 行并保持事件与封存语义', async () => {
    const db = await openAppDatabase()
    await seedProjectRow(db, 'p1')
    await seedProjectRow(db, 'p2')
    await seedSessionRow(db, 's1', {
      title: 'Old',
      lastActiveAt: 1000,
      updatedAt: 1000,
      settings: { enabledTools: ['mcp:x'], runtimeEnvId: 'ios-alpine' }
    })
    await seedSessionRow(db, 's2', {
      title: 'Second',
      lastActiveAt: 2000,
      updatedAt: 5000
    })
    await seedSessionRow(db, 'bot', {
      settings: { bot: 'helper', workProject: 'p1', enabledTools: [] }
    })
    seedStateRaw({
      unreadSessionIds: ['s1'],
      aclEntries: [makeAclEntry('s1', 1)]
    })
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(4000)
    const api = await createApi()
    const { events, off } = subscribeAppEvents(api)

    expect((await api.session.list()).map((session) => session.id)).toEqual(['s2', 's1', 'bot'])
    expect(await api.session.getById('missing')).toBeNull()
    const created = await api.session.create({ title: '  New  ', projectId: 'p1' })
    expect(created).toMatchObject({
      title: 'New',
      projectId: 'p1',
      createdAt: 4000,
      updatedAt: 4000,
      lastActiveAt: 4000,
      workingDirectory: '/work/p1'
    })
    const createdRow = sqlSession(created.id)
    expect(createdRow).toMatchObject({
      projectId: 'p1',
      storageKind: 'durable-sqlite-1',
      settings: {
        enabledTools: [],
        runtimeEnvId: 'ios-alpine'
      }
    })
    expect(createdRow?.settings).not.toHaveProperty('workingDirectory')
    const { ProjectMembershipBlockedError } = await import('@shuvix/app-storage')
    await expect(api.session.create({ projectId: 'missing-project' })).rejects.toBeInstanceOf(
      ProjectMembershipBlockedError
    )

    await expect(api.session.updateTitle({ id: 's1', title: 'Renamed' })).resolves.toEqual({
      success: true
    })
    expect(sqlSession('s1')).toMatchObject({
      title: 'Renamed',
      updatedAt: 4000,
      lastActiveAt: 1000,
      settings: { titleOrigin: 'user' }
    })
    await expect(api.session.updateTitle({ id: 'missing', title: 'X' })).resolves.toEqual({
      success: false
    })

    vi.setSystemTime(5000)
    await expect(api.session.updateProject({ id: 's1', projectId: 'p1' })).resolves.toEqual({
      success: true
    })
    expect(sqlSession('s1')).toMatchObject({ projectId: 'p1', updatedAt: 5000, lastActiveAt: 1000 })
    expect(events.filter((event) => event.type === 'session.configChanged')).toEqual([
      { type: 'session.configChanged', sessionId: 's1' }
    ])
    await expect(api.session.updateProject({ id: 's1', projectId: 'nope' })).resolves.toEqual({
      success: false
    })
    await expect(api.session.updateProject({ id: 'bot', projectId: 'p1' })).resolves.toEqual({
      success: false
    })
    expect(sqlSession('s1')?.projectId).toBe('p1')
    expect(sqlSession('bot')?.projectId).toBeNull()

    await expect(
      api.session.updateEnabledTools({ id: 's1', enabledTools: ['mcp:y'] })
    ).resolves.toEqual({ success: true })
    expect(sqlSession('s1')?.settings.enabledTools).toEqual(['mcp:y'])
    await expect(api.session.updateEnabledTools({ id: 's1', enabledTools: [] })).resolves.toEqual({
      success: true
    })
    expect(sqlSession('s1')?.settings.enabledTools).toEqual([])

    await expect(api.session.updateRuntimeEnv({ id: 's1', runtimeEnvId: 'host' })).resolves.toEqual(
      { success: true }
    )
    expect(sqlSession('s1')?.settings.runtimeEnvId).toBe('ios-alpine')

    // unread 只认目录里存在且未封存的会话（落入共享 shuvix.db.session_unread，不再读 ios-state.json）
    await expect(api.session.markUnread('s1')).resolves.toEqual({ success: true })
    expect(Object.keys(await api.session.unread())).toEqual(['s1'])
    await expect(api.session.markRead('missing')).resolves.toEqual({ success: false })
    await expect(api.session.markUnread('missing')).resolves.toEqual({ success: false })
    await expect(api.session.markRead('s1')).resolves.toEqual({ success: true })
    expect((await api.session.unread())['s1']?.readAt).toBeTypeOf('number')

    // 删除清理 SQL 行、未读与 ACL
    mocks.sessionDeletes.length = 0
    await expect(api.session.delete('s1')).resolves.toEqual({ success: true })
    expect(mocks.sessionDeletes).toEqual(['s1'])
    expect(sqlSession('s1')).toBeUndefined()
    expect(await api.session.unread()).toEqual({})
    expect(rawState().aclEntries).toEqual([])
    expect(rawState().pendingSessionDeletions).toBeUndefined()
    await expect(api.message.clear('missing')).resolves.toEqual({ success: false })
    off()
  })
})

describe('iOS session activity · native 时间戳与自动标题', () => {
  it('IOS-TIME-01/02 受理/落下更新 lastActiveAt 一次且不动 updatedAt（标题由 auto-title hook 异步生成），run_state 不写目录', async () => {
    const db = await openAppDatabase()
    await seedSessionRow(db, 's1', {
      title: 'New Chat',
      lastActiveAt: 1000,
      updatedAt: 1000
    })
    await seedSessionRow(db, 'named', {
      title: 'Named',
      lastActiveAt: 1000,
      updatedAt: 1000
    })
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(4000)
    const api = await createApi()
    const host = mocks.hosts.at(-1)!
    const titleEvents: unknown[] = []
    const off = api.agent.onEvent((event) => {
      if ((event.type as string) === 'session_title_updated') titleEvents.push(event)
    })
    const submitUser = vi.fn(async (_input: unknown, options: any) => {
      options.onAdmitted?.({ entryId: 1 })
      options.onPlaced?.({ entryId: 1 })
      return {}
    })
    vi.spyOn(host, 'open').mockResolvedValue(fakeDurableSession({ submitUser }))

    await expect(
      api.agent.prompt({ sessionId: 's1', text: '  first question  ' })
    ).resolves.toEqual({ success: true })
    expect(sqlSession('s1')).toMatchObject({
      title: 'New Chat',
      lastActiveAt: 4000,
      updatedAt: 1000
    })
    expect(titleEvents).toEqual([])

    vi.setSystemTime(5000)
    const steer = vi.fn(async (_input: unknown, options: any) => {
      options.onAdmitted?.({ entryId: 2 })
      return {}
    })
    vi.spyOn(host, 'open').mockResolvedValue(fakeDurableSession({ steer }))
    await expect(api.agent.steer({ sessionId: 'named', text: 'steer' })).resolves.toEqual({
      success: true
    })
    await settle()
    expect(sqlSession('named')).toMatchObject({ lastActiveAt: 5000, updatedAt: 1000 })

    // 排队受理后落下只写一次；run_state 变化不写会话目录
    const runsBefore = mocks.rpc.run.mock.calls.length
    mocks.sessionDeps!.onRunStateChange?.('named', 'busy')
    mocks.sessionDeps!.onRunStateChange?.('named', 'idle')
    await settle()
    expect(mocks.rpc.run.mock.calls.length).toBe(runsBefore)
    expect(sqlSession('named')).toMatchObject({ lastActiveAt: 5000, updatedAt: 1000 })
    expect(titleEvents).toHaveLength(0)
    off()
  })
})

async function seedSqlUnreadAndAcl(ids: string[]): Promise<void> {
  const db = await openAppDatabase()
  for (const id of ids) {
    await db.run(
      'INSERT OR REPLACE INTO session_unread (sessionId, since, anchorAt, failed, manual, readAt) VALUES (?, ?, NULL, 0, 1, NULL)',
      id,
      1000
    )
    await db.run(
      "INSERT OR REPLACE INTO session_acl (id, sessionId, kind, target, access, source, sourceKey, attrs, createdAt, updatedAt) VALUES (?, ?, 'path', ?, 'read', 'user', '', '{}', 1000, 1000)",
      `seed-acl-${id}`,
      id,
      `/granted/${id}`
    )
  }
}

async function sqlUnreadIds(): Promise<string[]> {
  const db = await openAppDatabase()
  const rows = await db.all<{ sessionId: string }>(
    'SELECT sessionId FROM session_unread WHERE readAt IS NULL ORDER BY sessionId'
  )
  return rows.map((r) => r.sessionId)
}

async function sqlUserAclIds(): Promise<string[]> {
  const db = await openAppDatabase()
  const rows = await db.all<{ sessionId: string }>(
    "SELECT sessionId FROM session_acl WHERE source = 'user' AND target LIKE '/granted/%' ORDER BY sessionId"
  )
  return rows.map((r) => r.sessionId)
}

describe('iOS session deletion · pending 与 scope（native）', () => {
  it('IOS-DEL-03 pending 恢复失败保留封存与 pending，随后显式重试成功', async () => {
    const db = await openAppDatabase()
    await seedSessionRow(db, 's1', { title: 'S1' })
    seedStateRaw({
      unreadSessionIds: ['s1'],
      aclEntries: [makeAclEntry('s1', 1)],
      pendingSessionDeletions: [{ sessionIds: ['s1'], scopeProjectId: null, createdAt: 1000 }]
    })
    mocks.setDeleteFailure('s1', new Error('recover failed'))

    const api = await createApi()
    expect(mocks.sessionDeletes).toEqual(['s1'])
    expect(rawState().pendingSessionDeletions).toEqual([
      { sessionIds: ['s1'], scopeProjectId: null, createdAt: 1000 }
    ])
    expect(sqlSession('s1')).toBeDefined()
    expect(await api.agent.init({ sessionId: 's1' })).toMatchObject({ success: false })
    await expect(api.session.updateTitle({ id: 's1', title: 'Blocked' })).resolves.toEqual({
      success: false
    })

    mocks.sessionDeletes.length = 0
    await expect(api.session.delete('s1')).resolves.toEqual({ success: true })
    expect(mocks.sessionDeletes).toEqual(['s1'])
    expect(sqlSession('s1')).toBeUndefined()
    expect(rawState().pendingSessionDeletions).toBeUndefined()
    expect(rawState().unreadSessionIds).toEqual([])
    expect(rawState().aclEntries).toEqual([])
  })

  it('IOS-DEL-04 native scope 只清理该项目成员，跨项目行与未读/ACL 保留并解封', async () => {
    const db = await openAppDatabase()
    await seedProjectRow(db, 'p1')
    await seedProjectRow(db, 'p2')
    await seedSessionRow(db, 'root', { projectId: 'p1', title: 'Root' })
    await seedSessionRow(db, 'child', { projectId: 'p1', parentId: 'root', title: 'Child' })
    await seedSessionRow(db, 'cross', { projectId: 'p2', parentId: 'root', title: 'Cross' })
    seedStateRaw({
      pendingSessionDeletions: [
        { sessionIds: ['child', 'root', 'cross'], scopeProjectId: 'p1', createdAt: 1000 }
      ]
    })
    await seedSqlUnreadAndAcl(['root', 'child', 'cross'])
    const api = await createApi()

    expect(mocks.sessionDeletes).toEqual(['child', 'root'])
    expect(sqlSessions().map((row) => row.id)).toEqual(['cross'])
    const state = rawState()
    expect(state.pendingSessionDeletions).toBeUndefined()
    expect(await sqlUnreadIds()).toEqual(['cross'])
    expect(await sqlUserAclIds()).toEqual(['cross'])
    expect(sqlSession('cross')).toMatchObject({ title: 'Cross' })
    await expect(api.session.updateTitle({ id: 'cross', title: 'Cross kept' })).resolves.toEqual({
      success: true
    })
    expect(sqlSession('cross')).toMatchObject({ title: 'Cross kept' })
  })
})

describe('iOS session writes · 落盘确认（native）', () => {
  it('IOS-WC-01 RAISE(IGNORE) 下更新一律失败且零事件、行不变', async () => {
    const db = await openAppDatabase()
    await seedProjectRow(db, 'p1')
    await seedProjectRow(db, 'p2')
    await seedSessionRow(db, 's1', {
      title: 'Old',
      lastActiveAt: 1000,
      updatedAt: 1000,
      settings: { enabledTools: ['mcp:x'], runtimeEnvId: 'ios-alpine' }
    })
    seedStateRaw({ unreadSessionIds: ['s1'] })
    const api = await createApi()
    const { events, off } = subscribeAppEvents(api)
    const before = JSON.stringify(sqlSession('s1'))
    await db.exec(
      "CREATE TRIGGER ignore_s1_update BEFORE UPDATE ON sessions WHEN OLD.id = 's1' BEGIN SELECT RAISE(IGNORE); END"
    )

    const queryRunsBefore = mocks.rpc.run.mock.calls.length
    await expect(api.session.updateTitle({ id: 's1', title: 'New' })).resolves.toEqual({
      success: false
    })
    await expect(api.session.updateEnabledTools({ id: 's1', enabledTools: [] })).resolves.toEqual({
      success: false
    })
    await expect(api.session.updateRuntimeEnv({ id: 's1', runtimeEnvId: 'host' })).resolves.toEqual(
      { success: false }
    )
    await expect(api.session.updateProject({ id: 's1', projectId: 'p1' })).resolves.toEqual({
      success: false
    })
    expect(JSON.stringify(sqlSession('s1'))).toBe(before)
    expect(events.filter((event) => event.type === 'session.configChanged')).toEqual([])
    expect(mocks.rpc.run.mock.calls.length).toBeGreaterThan(queryRunsBefore)
    await db.exec('DROP TRIGGER ignore_s1_update')

    await expect(api.session.updateTitle({ id: 's1', title: 'New' })).resolves.toEqual({
      success: true
    })
    expect(sqlSession('s1')).toMatchObject({ title: 'New', updatedAt: expect.any(Number) })
    off()
  })

  it('IOS-WC-02 删除 0 行报 SessionDeleteIncompleteError：pending 保留封存，移除触发器后重试清行与元数据', async () => {
    const db = await openAppDatabase()
    await seedSessionRow(db, 's1', { title: 'S1' })
    seedStateRaw({
      unreadSessionIds: ['s1'],
      aclEntries: [makeAclEntry('s1', 1)]
    })
    await harness.writeNativeFile('sessions/s1.sqlite')
    await seedSqlUnreadAndAcl(['s1'])
    const api = await createApi()
    await db.exec(
      "CREATE TRIGGER ignore_s1_delete BEFORE DELETE ON sessions WHEN OLD.id = 's1' BEGIN SELECT RAISE(IGNORE); END"
    )

    await expect(api.session.delete('s1')).rejects.toThrow(
      'Session delete was not applied for every target: s1'
    )
    expect(mocks.sessionDeletes).toEqual(['s1'])
    expect(existsSync(harness.file('sessions/s1.sqlite'))).toBe(false)
    expect(sqlSession('s1')).toMatchObject({ title: 'S1' })
    const state = rawState()
    const pending = state.pendingSessionDeletions as Array<Record<string, unknown>>
    expect(pending).toEqual([
      { sessionIds: ['s1'], scopeProjectId: null, createdAt: expect.any(Number) }
    ])
    expect(Object.keys(pending[0]!).sort()).toEqual(['createdAt', 'scopeProjectId', 'sessionIds'])
    // 清理阶段已先行移除 s1 的未读与 ACL，行删除被 RAISE(IGNORE) 拦下后仅保留目录行与 pending 日志
    expect(await sqlUnreadIds()).toEqual([])
    expect(await sqlUserAclIds()).toEqual([])
    await expect(api.session.updateTitle({ id: 's1', title: 'Blocked' })).resolves.toEqual({
      success: false
    })
    expect(await api.agent.init({ sessionId: 's1' })).toMatchObject({ success: false })

    await db.exec('DROP TRIGGER ignore_s1_delete')
    mocks.sessionDeletes.length = 0
    await expect(api.session.delete('s1')).resolves.toEqual({ success: true })
    expect(mocks.sessionDeletes).toEqual(['s1'])
    expect(sqlSession('s1')).toBeUndefined()
    const after = rawState()
    expect(after.pendingSessionDeletions).toBeUndefined()
    expect(await sqlUnreadIds()).toEqual([])
    expect(await sqlUserAclIds()).toEqual([])
  })
})

describe('iOS session compatibility · native（COMP-03）', () => {
  it('IOS-COMP-03 旧会话 settings 字符串可读，运行配置回退默认模型并写回 settings.model/thinkingLevel', async () => {
    const db = await openAppDatabase()
    await seedDefaultModel(db)
    await seedSetting(db, 'general.defaultThinkingLevel', 'low')
    await seedSessionRow(db, 'legacy', {
      title: 'Legacy',
      settings: JSON.stringify({ enabledTools: ['mcp:x'] })
    })
    const api = await createApi()

    const before = await api.session.getById('legacy')
    expect(before).toMatchObject({
      id: 'legacy',
      title: 'Legacy',
      storageKind: 'durable-sqlite-1',
      settings: { enabledTools: ['mcp:x'] }
    })
    expect(before).not.toHaveProperty('provider')
    expect(before).not.toHaveProperty('model')
    expect(before).not.toHaveProperty('systemPrompt')

    expect(await api.agent.init({ sessionId: 'legacy' })).toMatchObject({
      success: true,
      provider: 'faux',
      model: 'faux-1',
      modelMetadata: { thinkingLevel: 'low' },
      enabledTools: ['mcp:x']
    })
    await expect(
      api.agent.setModel({ sessionId: 'legacy', provider: 'faux', model: 'faux-2' })
    ).resolves.toMatchObject({ success: true })
    await expect(
      api.agent.setThinkingLevel({ sessionId: 'legacy', level: 'high' })
    ).resolves.toEqual({ success: true })
    expect(await api.agent.init({ sessionId: 'legacy' })).toMatchObject({
      provider: 'faux',
      model: 'faux-2',
      modelMetadata: { thinkingLevel: 'high' }
    })
    expect(sqlSession('legacy')?.settings).toMatchObject({
      enabledTools: ['mcp:x'],
      model: { provider: 'faux', modelId: 'faux-2' },
      thinkingLevel: 'high'
    })

    const reloaded = await reloadApi()
    expect(await reloaded.agent.init({ sessionId: 'legacy' })).toMatchObject({
      success: true,
      provider: 'faux',
      model: 'faux-2',
      modelMetadata: { thinkingLevel: 'high' }
    })
  })
})
