/**
 * iOS 会话目录写确认收口：
 *
 *   - WRITE-CONFIRM-01 native 已开 host：写提交后即使 sessions 全量读（SELECT ... ORDER BY lastActiveAt DESC）
 *     注入失败，updateProject/create/updateTitle/updateSettings/delete 仍成功，镜像立即反映已提交值且不靠回读；
 *     0 行写/失败写不改镜像与事件；后续写/读/reload 无延迟旧值/漏行。
 *   - WRITE-CONFIRM-02 native 项目路径：批量更新两条 workProject 行（含原缺 workingDirectory、bot-child）、
 *     成员、临时会话；提交后注入 sessions 全量读失败仍成功、无补偿回写、公开值与 reload 一致；
 *     批量中一行 RAISE(IGNORE) 时整批回滚、无公开变化/事件，修复后可重试。
 *   - WRITE-CONFIRM-03 提交/镜像同边界 fail-closed：写失败/0 行不动镜像/事件；preview 损坏会话文件与
 *     初始化读失败 fail-closed；native 初始化/重载读失败拒绝且不重置数据。
 */
import type { AppEvent } from '@shuvix/chat-protocol/appEvents'
import type { SessionHost, SessionHostDeps } from '@shuvix/agent-runtime'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SandboxStatus } from '../../runtime/iosUnkernelExecDriver'
import type { IosSqliteDatabase } from '../iosSqlite'
import {
  SESSIONS_FILE,
  STATE_FILE,
  makeAclEntry,
  makeState,
  parseStateText,
  readSessionsFile,
  writeStateFile
} from './support/iosProjectFixtures'
import { NodeSqliteRpcHarness } from './support/iosSqliteHarness'

const mocks = vi.hoisted(() => {
  const files = new Map<string, string>()
  const hosts: SessionHost[] = []
  const storageNames = new Set<string>()
  const sessionDeletes: string[] = []
  let status: SandboxStatus = { phase: 'idle' }
  const client = { realpath: vi.fn(async (path: string) => path) }
  const driver = {
    getStatus: vi.fn<() => SandboxStatus>(() => ({ ...status })),
    ensureClient: vi.fn(async () => {
      status = { phase: 'running' }
      return client
    }),
    stop: vi.fn(async () => {
      status = { phase: 'idle' }
    }),
    sync: vi.fn(async () => undefined),
    onStatusChange: vi.fn(() => () => undefined),
    onLog: vi.fn(() => () => undefined)
  }
  return {
    native: true,
    files,
    hosts,
    storageNames,
    sessionDeletes,
    driver,
    client,
    sessionDeps: undefined as SessionHostDeps | undefined,
    read: vi.fn(),
    write: vi.fn(),
    idebOpen: vi.fn(),
    idebDelete: vi.fn(),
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
    reset() {
      files.clear()
      storageNames.clear()
      sessionDeletes.length = 0
      hosts.length = 0
      this.native = true
      this.sessionDeps = undefined
      status = { phase: 'idle' }
      this.read.mockReset()
      this.write.mockReset()
      this.idebOpen.mockReset()
      this.idebDelete.mockReset()
      this.read.mockImplementation(async (path: string) => files.get(path) ?? null)
      this.write.mockImplementation(async (path: string, text: string) => {
        files.set(path, text)
      })
      this.idebOpen.mockImplementation(async (name: string) => {
        storageNames.add(name)
        return {}
      })
      this.idebDelete.mockImplementation(async (name: string) => {
        storageNames.delete(name)
      })
      for (const values of [client, driver]) {
        for (const fn of Object.values(values)) fn.mockClear()
      }
    }
  }
})

vi.mock('@capacitor/core', () => ({
  Capacitor: { isNativePlatform: () => mocks.native },
  registerPlugin: () => mocks.rpc
}))

vi.mock('@earendil-works/pi-durable/storage/indexeddb', () => ({
  IndexedDbStorage: { open: mocks.idebOpen, delete: mocks.idebDelete }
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
    createSessionHost: vi.fn((deps: Parameters<typeof actual.createSessionHost>[0]) => {
      mocks.sessionDeps = deps
      const host = actual.createSessionHost(deps)
      mocks.hosts.push(host)
      const originalDelete = host.delete.bind(host)
      vi.spyOn(host, 'delete').mockImplementation(async (sessionId: string) => {
        mocks.sessionDeletes.push(sessionId)
        await originalDelete(sessionId)
      })
      return host
    })
  }
})

let harness: NodeSqliteRpcHarness
let failSelectAll = false
let selectAllReads = 0
const observedSql: Array<{ kind: 'exec' | 'run' | 'query'; sql: string }> = []

function isSessionSelectAll(sql: string): boolean {
  return /\bFROM\s+sessions\s+ORDER\s+BY\s+lastActiveAt\s+DESC\b/i.test(sql)
}

function installNodeBackend(current: NodeSqliteRpcHarness): void {
  mocks.rpc.open.mockImplementation((options) => current.open(options))
  mocks.rpc.close.mockImplementation((options) => current.close(options))
  mocks.rpc.exec.mockImplementation(async (options) => {
    observedSql.push({ kind: 'exec', sql: String(options.sql) })
    return await current.exec(options)
  })
  mocks.rpc.run.mockImplementation(async (options) => {
    observedSql.push({ kind: 'run', sql: String(options.sql) })
    return await current.run(options)
  })
  mocks.rpc.query.mockImplementation(async (options) => {
    const sql = String(options.sql)
    observedSql.push({ kind: 'query', sql })
    if (isSessionSelectAll(sql)) {
      selectAllReads++
      if (failSelectAll) {
        failSelectAll = false
        throw new Error('injected sessions select-all read failure')
      }
    }
    return await current.query(options)
  })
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

function seedStateRaw(overrides: Record<string, unknown> = {}): void {
  const state = makeState(overrides)
  delete (state as Record<string, unknown>).sessions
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

function projectRows(): Array<Record<string, unknown>> {
  return harness.readRows('shuvix.db', 'SELECT id, path FROM projects ORDER BY id')
}

async function withSelectAllFailure<T>(operation: () => Promise<T>): Promise<T> {
  failSelectAll = true
  selectAllReads = 0
  try {
    return await operation()
  } finally {
    failSelectAll = false
  }
}

function expectNoSelectAllRefresh(label?: string): void {
  expect(selectAllReads, label).toBe(0)
}

beforeEach(async () => {
  vi.resetModules()
  mocks.reset()
  for (const method of Object.values(mocks.rpc)) method.mockReset()
  failSelectAll = false
  selectAllReads = 0
  observedSql.length = 0
  harness = await NodeSqliteRpcHarness.create()
  installNodeBackend(harness)
})

afterEach(async () => {
  vi.restoreAllMocks()
  for (const host of [...mocks.hosts]) {
    await host.closeAll().catch(() => undefined)
  }
  await harness.dispose()
})

describe('iOS session write confirmation · native mirror', () => {
  it('WRITE-CONFIRM-01 写入提交后 sessions 全量读失败仍成功；镜像立即反映、事件不重复、后续/reload 一致', async () => {
    const db = await openAppDatabase()
    await seedProjectRow(db, 'p1', '/data/project')
    await seedSessionRow(db, 's1', {
      title: 'Old',
      settings: { enabledTools: ['mcp:x'], runtimeEnvId: 'ios-alpine' }
    })
    await seedSessionRow(db, 's2', { title: 'Other' })
    seedStateRaw({ unreadSessionIds: ['s1'], aclEntries: [makeAclEntry('s1', 1)] })
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(5000)
    const api = await createApi()
    const { events, off } = subscribeAppEvents(api)

    // updateProject
    const moved = await withSelectAllFailure(() =>
      api.session.updateProject({ id: 's1', projectId: 'p1' })
    )
    expect(moved).toEqual({ success: true })
    expectNoSelectAllRefresh('updateProject')
    expect(await api.session.getById('s1')).toMatchObject({
      projectId: 'p1',
      updatedAt: 5000
    })
    expect((await api.session.list()).find((row) => row.id === 's1')?.projectId).toBe('p1')
    expect(sqlSession('s1')?.projectId).toBe('p1')
    expect(events.filter((event) => event.type === 'session.configChanged')).toEqual([
      { type: 'session.configChanged', sessionId: 's1' }
    ])

    // create（有 project / 无 project）
    const withProject = await withSelectAllFailure(() =>
      api.session.create({ title: '  With Project  ', projectId: 'p1' })
    )
    expectNoSelectAllRefresh('create project')
    expect(withProject.projectId).toBe('p1')
    expect(withProject.title).toBe('With Project')
    expect(await api.session.getById(withProject.id)).toMatchObject({
      id: withProject.id,
      projectId: 'p1',
      settings: { enabledTools: [], runtimeEnvId: 'ios-alpine' }
    })
    expect((await api.session.list()).some((row) => row.id === withProject.id)).toBe(true)
    expect(sqlSession(withProject.id)?.title).toBe('With Project')

    const noProject = await withSelectAllFailure(() => api.session.create({ title: 'No Project' }))
    expectNoSelectAllRefresh('create no project')
    expect(noProject.projectId).toBeNull()
    expect(await api.session.getById(noProject.id)).toMatchObject({
      id: noProject.id,
      title: 'No Project'
    })
    expect((await api.session.list()).some((row) => row.id === noProject.id)).toBe(true)

    // updateTitle
    vi.setSystemTime(6000)
    expect(
      await withSelectAllFailure(() => api.session.updateTitle({ id: 's1', title: 'Renamed' }))
    ).toEqual({ success: true })
    expectNoSelectAllRefresh('updateTitle')
    expect(await api.session.getById('s1')).toMatchObject({
      title: 'Renamed',
      updatedAt: 6000,
      settings: { titleOrigin: 'user' }
    })
    expect((await api.session.list()).find((row) => row.id === 's1')?.title).toBe('Renamed')

    // updateSettings（updateEnabledTools / updateRuntimeEnv）
    expect(
      await withSelectAllFailure(() =>
        api.session.updateEnabledTools({ id: 's1', enabledTools: [] })
      )
    ).toEqual({ success: true })
    expectNoSelectAllRefresh('updateEnabledTools')
    expect((await api.session.getById('s1'))?.settings.enabledTools).toEqual([])
    expect(
      await withSelectAllFailure(() =>
        api.session.updateRuntimeEnv({ id: 's1', runtimeEnvId: 'host' })
      )
    ).toEqual({ success: true })
    expectNoSelectAllRefresh('updateRuntimeEnv')
    expect((await api.session.getById('s1'))?.settings.runtimeEnvId).toBe('ios-alpine')
    expect(events.filter((event) => event.type === 'session.configChanged')).toEqual([
      { type: 'session.configChanged', sessionId: 's1' },
      { type: 'session.configChanged', sessionId: 's1' },
      { type: 'session.configChanged', sessionId: 's1' }
    ])

    // delete
    expect(await withSelectAllFailure(() => api.session.delete('s1'))).toEqual({ success: true })
    expectNoSelectAllRefresh('delete')
    expect(await api.session.getById('s1')).toBeNull()
    expect((await api.session.list()).some((row) => row.id === 's1')).toBe(false)
    expect(sqlSession('s1')).toBeUndefined()
    expect(rawState().unreadSessionIds).toEqual([])
    expect(rawState().aclEntries).toEqual([])
    expect(rawState().pendingSessionDeletions).toBeUndefined()

    // 后续无关写/读取/reload 不出现延迟旧值/漏行
    const later = await api.session.create({ title: 'Later' })
    await api.session.updateTitle({ id: 's2', title: 'Other Renamed' })
    expect((await api.session.getById('s2'))?.title).toBe('Other Renamed')
    const reloaded = await reloadApi()
    const ids = (await reloaded.session.list()).map((row) => row.id).sort()
    expect(ids).toEqual([later.id, 's2', withProject.id, noProject.id].sort())
    expect(await reloaded.session.getById('s1')).toBeNull()
    expect((await reloaded.session.getById('s2'))?.title).toBe('Other Renamed')
    expect((await reloaded.session.getById(withProject.id))?.projectId).toBe('p1')
    off()
  })

  it('WRITE-CONFIRM-01b 0 行/失败写不改镜像与事件；删除 0 行保留镜像可重试', async () => {
    const db = await openAppDatabase()
    await seedProjectRow(db, 'p1')
    await seedSessionRow(db, 's1', {
      title: 'Old',
      lastActiveAt: 1000,
      updatedAt: 1000,
      settings: { enabledTools: ['mcp:x'], runtimeEnvId: 'ios-alpine' }
    })
    seedStateRaw({ unreadSessionIds: ['s1'], aclEntries: [makeAclEntry('s1', 1)] })
    const api = await createApi()
    const { events, off } = subscribeAppEvents(api)
    const before = await api.session.getById('s1')

    await db.exec(
      "CREATE TRIGGER ignore_s1_update BEFORE UPDATE ON sessions WHEN OLD.id = 's1' BEGIN SELECT RAISE(IGNORE); END"
    )
    expect(await api.session.updateTitle({ id: 's1', title: 'Ignored' })).toEqual({
      success: false
    })
    expect(await api.session.updateEnabledTools({ id: 's1', enabledTools: [] })).toEqual({
      success: false
    })
    expect(await api.session.updateRuntimeEnv({ id: 's1', runtimeEnvId: 'host' })).toEqual({
      success: false
    })
    expect(await api.session.updateProject({ id: 's1', projectId: 'p1' })).toEqual({
      success: false
    })
    expect(await api.session.getById('s1')).toEqual(before)
    expect((await api.session.list()).find((row) => row.id === 's1')).toEqual(before)
    expect(events.filter((event) => event.type === 'session.configChanged')).toEqual([])
    await db.exec('DROP TRIGGER ignore_s1_update')

    await db.exec(
      'CREATE TRIGGER ignore_insert BEFORE INSERT ON sessions BEGIN SELECT RAISE(IGNORE); END'
    )
    await expect(api.session.create({ title: 'Never inserted' })).rejects.toThrow(
      /was not inserted/
    )
    expect((await api.session.list()).map((row) => row.id)).toEqual(['s1'])
    await db.exec('DROP TRIGGER ignore_insert')

    await db.exec(
      "CREATE TRIGGER ignore_s1_delete BEFORE DELETE ON sessions WHEN OLD.id = 's1' BEGIN SELECT RAISE(IGNORE); END"
    )
    await expect(api.session.delete('s1')).rejects.toThrow(
      'Session delete was not applied for every target: s1'
    )
    expect(await api.session.getById('s1')).toEqual(before)
    expect((await api.session.list()).some((row) => row.id === 's1')).toBe(true)
    expect(rawState().pendingSessionDeletions).toEqual([
      { sessionIds: ['s1'], scopeProjectId: null, createdAt: expect.any(Number) }
    ])
    await db.exec('DROP TRIGGER ignore_s1_delete')
    expect(await api.session.delete('s1')).toEqual({ success: true })
    expect(await api.session.getById('s1')).toBeNull()
    expect(rawState().pendingSessionDeletions).toBeUndefined()
    off()
  })
})

describe('iOS project path write confirmation · native batch', () => {
  async function seedPathFixture(): Promise<void> {
    const db = await openAppDatabase()
    await seedProjectRow(db, 'p1', '/old/root')
    await seedSessionRow(db, 'bot1', {
      title: 'Bot 1',
      lastActiveAt: 900,
      settings: {
        bot: 'helper',
        workProject: 'p1',
        workingDirectory: '/old/root'
      }
    })
    // 第二条 workProject 引用行原本没有 settings.workingDirectory
    await seedSessionRow(db, 'bot2', {
      title: 'Bot 2',
      lastActiveAt: 800,
      settings: { bot: 'helper', workProject: 'p1' }
    })
    await seedSessionRow(db, 'bot-child', {
      title: 'Bot Child',
      parentId: 'bot1',
      lastActiveAt: 700,
      settings: {
        bot: 'helper',
        workProject: 'p1',
        workingDirectory: '/old/root'
      }
    })
    await seedSessionRow(db, 'member', {
      title: 'Member',
      projectId: 'p1',
      lastActiveAt: 600,
      settings: { enabledTools: [], runtimeEnvId: 'ios-alpine' }
    })
    await seedSessionRow(db, 'temp', {
      title: 'Temp',
      lastActiveAt: 500,
      settings: { enabledTokens: [], workingDirectory: '/tmp/own' }
    })
  }

  it('WRITE-CONFIRM-02 路径批量提交后全量读失败仍成功且无补偿；公开值/new 路径/reload 一致', async () => {
    await seedPathFixture()
    const api = await createApi()
    const { events, off } = subscribeAppEvents(api)
    observedSql.length = 0

    const result = await withSelectAllFailure(() =>
      api.project.update({ id: 'p1', path: '/new/root' })
    )
    expect(result).toEqual({ success: true })
    expectNoSelectAllRefresh('project.update path')

    expect((await api.project.getById('p1'))?.path).toBe('/new/root')
    for (const id of ['bot1', 'bot2', 'bot-child']) {
      const session = await api.session.getById(id)
      expect(session?.workingDirectory, id).toBe('/new/root')
      expect(session?.settings.workingDirectory, id).toBe('/new/root')
    }
    expect((await api.session.getById('member'))?.workingDirectory).toBe('/new/root')
    expect((await api.session.getById('member'))?.settings).not.toHaveProperty('workingDirectory')
    expect((await api.session.getById('temp'))?.workingDirectory).toBe('/tmp/own')
    expect((await api.session.getById('temp'))?.settings.workingDirectory).toBe('/tmp/own')
    expect(events.filter((event) => event.type === 'project.changed')).toEqual([
      { type: 'project.changed' }
    ])

    // 注入失败没有触发项目补偿写（projects UPDATE 只有一次）或重放会话批量写
    const projectUpdates = observedSql.filter(
      (entry) => entry.kind === 'run' && /^\s*UPDATE\s+projects\b/i.test(entry.sql)
    )
    expect(projectUpdates).toHaveLength(1)
    expect(projectRows()).toEqual([{ id: 'p1', path: '/new/root' }])

    const reloaded = await reloadApi()
    expect((await reloaded.project.getById('p1'))?.path).toBe('/new/root')
    for (const id of ['bot1', 'bot2', 'bot-child']) {
      const session = await reloaded.session.getById(id)
      expect(session?.workingDirectory, id).toBe('/new/root')
      expect(session?.settings.workingDirectory, id).toBe('/new/root')
    }
    expect((await reloaded.session.getById('member'))?.workingDirectory).toBe('/new/root')
    expect((await reloaded.session.getById('temp'))?.workingDirectory).toBe('/tmp/own')
    off()
  })

  it('WRITE-CONFIRM-02b 批量中一行 RAISE(IGNORE) 整批回滚、无公开变化/事件；补偿后可重试且不夹带第二笔写', async () => {
    await seedPathFixture()
    const db = await openAppDatabase()
    const api = await createApi()
    const { events, off } = subscribeAppEvents(api)
    await db.exec(
      "CREATE TRIGGER ignore_bot_child_path BEFORE UPDATE ON sessions WHEN OLD.id = 'bot-child' AND NEW.settings <> OLD.settings BEGIN SELECT RAISE(IGNORE); END"
    )
    const beforeIds = ['bot1', 'bot2', 'bot-child', 'member', 'temp']
    const beforeSessions = new Map(
      await Promise.all(beforeIds.map(async (id) => [id, await api.session.getById(id)] as const))
    )
    observedSql.length = 0

    await expect(
      withSelectAllFailure(() => api.project.update({ id: 'p1', path: '/new/root' }))
    ).rejects.toThrow(/was not applied/)
    expectNoSelectAllRefresh('failed project.update path')

    expect((await api.project.getById('p1'))?.path).toBe('/old/root')
    expect(projectRows()).toEqual([{ id: 'p1', path: '/old/root' }])
    expect(events.filter((event) => event.type === 'project.changed')).toEqual([])
    for (const id of beforeIds) {
      expect(await api.session.getById(id), id).toEqual(beforeSessions.get(id))
    }
    expect((await api.session.getById('bot1'))?.settings.workingDirectory).toBe('/old/root')
    expect((await api.session.getById('bot2'))?.settings).not.toHaveProperty('workingDirectory')
    expect((await api.session.getById('bot-child'))?.settings.workingDirectory).toBe('/old/root')
    expect((await api.session.getById('member'))?.workingDirectory).toBe('/old/root')
    expect((await api.session.getById('temp'))?.workingDirectory).toBe('/tmp/own')

    // 回滚后 SQL 行仍是旧值；没有补偿性的第二笔 sessions 批量写
    expect(sqlSession('bot1')?.settings).toMatchObject({ workingDirectory: '/old/root' })
    expect(sqlSession('bot2')?.settings).not.toHaveProperty('workingDirectory')
    expect(sqlSession('bot-child')?.settings).toMatchObject({ workingDirectory: '/old/root' })
    const projectUpdates = observedSql.filter(
      (entry) => entry.kind === 'run' && /^\s*UPDATE\s+projects\b/i.test(entry.sql)
    )
    // 一次提交 + 一次补偿回滚旧路径；没有更多重放
    expect(projectUpdates).toHaveLength(2)
    const sessionUpdates = observedSql.filter(
      (entry) => entry.kind === 'run' && /^\s*UPDATE\s+sessions\b/i.test(entry.sql)
    )
    expect(sessionUpdates.length).toBeLessThanOrEqual(3)

    await db.exec('DROP TRIGGER ignore_bot_child_path')
    expect(await api.project.update({ id: 'p1', path: '/new/root' })).toEqual({ success: true })
    expect((await api.project.getById('p1'))?.path).toBe('/new/root')
    for (const id of ['bot1', 'bot2', 'bot-child']) {
      const session = await api.session.getById(id)
      expect(session?.workingDirectory, id).toBe('/new/root')
      expect(session?.settings.workingDirectory, id).toBe('/new/root')
    }
    expect(events.filter((event) => event.type === 'project.changed')).toEqual([
      { type: 'project.changed' }
    ])
    off()
  })
})

describe('iOS session write confirmation · fail-closed', () => {
  it('WRITE-CONFIRM-03 preview 会话文件损坏或初始化读失败均拒绝且不覆盖', async () => {
    mocks.native = false
    // 1) 损坏 JSON
    mocks.files.set(SESSIONS_FILE, '[{"id":"broken"')
    await expect(createApi()).rejects.toThrow(/Invalid preview session storage/)
    expect(mocks.files.get(SESSIONS_FILE)).toBe('[{"id":"broken"')
    expect(mocks.write.mock.calls.map(([path]) => path)).not.toContain(SESSIONS_FILE)

    // 2) 初始化读失败（读通道 throw）
    vi.resetModules()
    mocks.reset()
    mocks.native = false
    const originalRead = mocks.read.getMockImplementation()!
    let failRead = true
    mocks.read.mockImplementation(async (path: string) => {
      if (path === SESSIONS_FILE && failRead) throw new Error('preview sessions read failed')
      return await originalRead(path)
    })
    await expect(createApi()).rejects.toThrow('preview sessions read failed')
    expect(mocks.write.mock.calls.map(([path]) => path)).not.toContain(SESSIONS_FILE)
    failRead = false
    const api = await createApi()
    expect(await api.session.list()).toEqual([])
  })

  it('WRITE-CONFIRM-03 preview 写失败不动镜像/事件；恢复后提交进入镜像', async () => {
    mocks.native = false
    writeStateFile(
      mocks.files,
      makeState({
        sessions: [
          {
            id: 's1',
            title: 'Old',
            projectId: null,
            parentId: null,
            storageKind: 'durable-sqlite-1',
            settings: { enabledTools: ['mcp:x'], runtimeEnvId: 'ios-alpine' },
            createdAt: 1000,
            updatedAt: 1000,
            lastActiveAt: 1000
          }
        ]
      })
    )
    mocks.files.set('ios-projects.json', JSON.stringify([]))
    const api = await createApi()
    const { events, off } = subscribeAppEvents(api)
    const before = await api.session.getById('s1')
    const diskBefore = mocks.files.get(SESSIONS_FILE)
    const originalWrite = mocks.write.getMockImplementation()!
    let fail = true
    mocks.write.mockImplementation(async (path: string, text: string) => {
      if (path === SESSIONS_FILE && fail) throw new Error('preview sessions write failed')
      await originalWrite(path, text)
    })

    await expect(api.session.updateTitle({ id: 's1', title: 'New' })).rejects.toThrow(
      'preview sessions write failed'
    )
    await expect(api.session.updateEnabledTools({ id: 's1', enabledTools: [] })).rejects.toThrow(
      'preview sessions write failed'
    )
    await expect(api.session.create({ title: 'Orphan' })).rejects.toThrow(
      'preview sessions write failed'
    )
    expect(await api.session.getById('s1')).toEqual(before)
    expect(await api.session.list()).toEqual([before])
    expect(readSessionsFile(mocks.files)).toHaveLength(1)
    expect(mocks.files.get(SESSIONS_FILE)).toBe(diskBefore)
    expect(events.filter((event) => event.type === 'session.configChanged')).toEqual([])

    fail = false
    await expect(api.session.updateTitle({ id: 's1', title: 'New' })).resolves.toEqual({
      success: true
    })
    await expect(api.session.updateEnabledTools({ id: 's1', enabledTools: [] })).resolves.toEqual({
      success: true
    })
    expect(await api.session.getById('s1')).toMatchObject({
      title: 'New',
      settings: { enabledTools: [], runtimeEnvId: 'ios-alpine' }
    })
    expect(events.filter((event) => event.type === 'session.configChanged')).toEqual([
      { type: 'session.configChanged', sessionId: 's1' }
    ])
    off()
  })

  it('WRITE-CONFIRM-03 native 初始化/重载全量读失败：拒绝且不重置数据库与状态文件', async () => {
    const db = await openAppDatabase()
    await seedSessionRow(db, 'keep-me', { title: 'Keep', lastActiveAt: 1234 })
    seedStateRaw({ unreadSessionIds: ['keep-me'] })
    await closeAppDatabase()
    const { resetIosSqliteConnections } = await import('../iosSqlite')
    await resetIosSqliteConnections()
    vi.resetModules()
    const stateBefore = mocks.files.get(STATE_FILE)

    failSelectAll = true
    selectAllReads = 0
    await expect(createApi()).rejects.toThrow('injected sessions select-all read failure')
    expect(selectAllReads).toBe(1)
    failSelectAll = false
    expect(mocks.files.get(STATE_FILE)).toBe(stateBefore)

    // 数据未被重置：再次正常打开仍能读到原来那一行
    const api = await createApi()
    expect((await api.session.list()).map((row) => row.id)).toEqual(['keep-me'])
    expect((await api.session.getById('keep-me'))?.title).toBe('Keep')
    expect(sqlSession('keep-me')).toMatchObject({ title: 'Keep' })
    expect(rawState().unreadSessionIds).toEqual(['keep-me'])
  })
})
