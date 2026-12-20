/**
 * iOS 会话目录回归（preview JSON 真源）：
 *
 *   - IOS-SRC-01/03/04：ios-sessions.json 是 preview 唯一会话真源；ios-state.json.sessions 忽略且不回写；
 *     损坏的预览会话存储 fail-closed；整页 reload 后目录不丢、不复活已删会话。
 *   - IOS-API-01..04：会话 create/list/get/update/unread/ACL/clear/agent.init/model/thinking 经共享目录服务；
 *     缺失或已封存（删除中）的会话不再假装成功。
 *   - IOS-TIME-01/02：lastActiveAt 只在消息受理/落下时写一次（run_state、打开、设置变更都不动它）；
 *     自动标题只在 admitted 后走 autoTitleIfDefault，用户标题不被覆盖。
 *   - IOS-DEL-01..04：树删除后序清理、最小 pending 记录、删除中封存门、失败重试与 reload 恢复、跨项目 scope。
 *   - IOS-WC-01/02：会话写未提交不改变快照/磁盘/事件；删除阶段落盘失败保留 pending，重试才完成。
 *   - IOS-COMP-03：旧会话顶层 provider/model/modelMetadata/systemPrompt 与字符串 settings 仍可读，
 *     运行配置统一落到 settings.model / settings.thinkingLevel。
 */
import type { AppEvent } from '@shuvix/chat-protocol/appEvents'
import type { DurableSession, SessionHost, SessionHostDeps } from '@shuvix/agent-runtime'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SandboxStatus } from '../../runtime/iosUnkernelExecDriver'
import {
  SESSIONS_FILE,
  STATE_FILE,
  makeAclEntry,
  makeProject,
  makeSession,
  makeState,
  parseStateText,
  readSessionsFile,
  writeProjectsFile,
  writeStateFile
} from './support/iosProjectFixtures'

const mocks = vi.hoisted(() => {
  const files = new Map<string, string>()
  const storageNames = new Set<string>()
  const storageDeletes: string[] = []
  const sessionDeletes: string[] = []
  const hosts: SessionHost[] = []
  let status: SandboxStatus = { phase: 'idle' }
  let failDeleteId: string | undefined
  let failDeleteError: Error | undefined

  const client = {
    realpath: vi.fn(async (path: string) => path)
  }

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
    files,
    storageNames,
    storageDeletes,
    sessionDeletes,
    hosts,
    driver,
    client,
    sessionDeps: undefined as SessionHostDeps | undefined,
    read: vi.fn(),
    write: vi.fn(),
    idebOpen: vi.fn(),
    idebDelete: vi.fn(),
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
      storageNames.clear()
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
        storageDeletes.push(name)
        storageNames.delete(name)
      })
      for (const values of [client, driver]) {
        for (const fn of Object.values(values)) fn.mockClear()
      }
    }
  }
})

vi.mock('@capacitor/core', () => ({
  Capacitor: { isNativePlatform: () => false },
  registerPlugin: () => ({ openExternal: vi.fn(async () => ({ success: true })) })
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

async function createApi(): Promise<ShuviXAPI> {
  const { createIosWindowApi } = await import('../iosApiBridge')
  return (await createIosWindowApi()) as unknown as ShuviXAPI
}

function subscribeAppEvents(api: ShuviXAPI): { events: AppEvent[]; off: () => void } {
  const events: AppEvent[] = []
  const off = api.events.subscribe((event) => events.push(event))
  return { events, off }
}

function configEvents(events: AppEvent[]): AppEvent[] {
  return events.filter((event) => event.type === 'session.configChanged')
}

function rawState(): Record<string, unknown> {
  const parsed = parseStateText(mocks.files.get(STATE_FILE))
  if (!parsed) throw new Error('missing state file')
  return parsed
}

function sessionWrites(): Array<[string, string]> {
  return mocks.write.mock.calls.filter(([path]) => path === SESSIONS_FILE) as Array<
    [string, string]
  >
}

function seedSettings(extra: Record<string, string> = {}): void {
  mocks.files.set(
    'ios-settings.json',
    JSON.stringify({
      'general.defaultProvider': 'faux',
      'general.defaultModel': 'faux-1',
      ...extra
    })
  )
  mocks.files.set(
    'ios-providers.json',
    JSON.stringify({
      providers: [
        {
          id: 'faux',
          name: 'faux',
          displayName: 'Faux',
          apiKey: '',
          baseUrl: '',
          apiProtocol: 'openai-completions',
          metadata: '{}',
          isBuiltin: 0,
          isEnabled: 1,
          sortOrder: 0,
          createdAt: 1,
          updatedAt: 1,
          oauth: ''
        }
      ],
      models: [
        {
          id: 'faux:faux-1',
          providerId: 'faux',
          modelId: 'faux-1',
          isEnabled: 1,
          sortOrder: 0,
          capabilities: '{}'
        },
        {
          id: 'faux:faux-2',
          providerId: 'faux',
          modelId: 'faux-2',
          isEnabled: 1,
          sortOrder: 1,
          capabilities: '{}'
        }
      ],
      settings: { 'provider.iosLegacyMigration.v1': 'done' }
    })
  )
}

function rewriteSessionsFile(rows: unknown): void {
  mocks.files.set(SESSIONS_FILE, JSON.stringify(rows, null, 2))
}

function seedProjectsFile(...projects: ReturnType<typeof makeProject>[]): void {
  writeProjectsFile(mocks.files, projects)
}

function fakeDurableSession(overrides: Record<string, unknown> = {}): DurableSession {
  return {
    submitUser: vi.fn(async () => ({})),
    steer: vi.fn(async () => ({})),
    followUp: vi.fn(async () => ({})),
    ...overrides
  } as unknown as DurableSession
}

/** Let fire-and-forget catalog writes (touchActive / title) finish without advancing the fake clock. */
async function settle(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0))
  await new Promise((resolve) => setTimeout(resolve, 0))
}

beforeEach(() => {
  vi.resetModules()
  mocks.reset()
})

afterEach(async () => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  for (const host of [...mocks.hosts]) {
    await host.closeAll().catch(() => undefined)
  }
})

describe('iOS session catalog · preview 真源与恢复', () => {
  it('IOS-SRC-01 preview 只读写 ios-sessions.json；ios-state.sessions 忽略、不迁移、不回写', async () => {
    // 旧版 ios-state.json 内联 sessions：不得被读取或迁移
    mocks.files.set(
      STATE_FILE,
      JSON.stringify(
        makeState({
          sessions: [makeSession('legacy-state', { title: 'Legacy State' })]
        })
      )
    )
    rewriteSessionsFile([makeSession('json-row', { title: 'JSON Row' })])

    const api = await createApi()
    expect((await api.session.list()).map((session) => session.id)).toEqual(['json-row'])
    expect(await api.session.getById('legacy-state')).toBeNull()
    expect(mocks.read.mock.calls.map(([path]) => path)).toContain(SESSIONS_FILE)

    const created = await api.session.create({ title: '  Fresh  ' })
    expect(created.title).toBe('Fresh')
    expect(mocks.files.get(SESSIONS_FILE)).toContain(created.id)
    expect(rawState()).toHaveProperty('sessions')

    // 任一次状态元数据落盘都会把 legacy sessions 键彻底剥离，且不带走任何会话行
    const extra = await api.session.create({ title: 'Strip Legacy' })
    await api.session.delete(extra.id)
    const state = rawState()
    expect(state).not.toHaveProperty('sessions')
    expect(JSON.stringify(state)).not.toContain('legacy-state')
    expect(
      readSessionsFile(mocks.files)
        .map((row) => row.id)
        .sort()
    ).toEqual([created.id, 'json-row'].sort())
  })

  it('IOS-SRC-03 损坏的 ios-sessions.json 初始化 fail-closed，不覆盖也不假装空库', async () => {
    const broken = '[{"id":"s1","title":"broken"'
    mocks.files.set(SESSIONS_FILE, broken)
    const stateBefore = JSON.stringify(makeState({ unreadSessionIds: ['s1'] }))
    mocks.files.set(STATE_FILE, stateBefore)

    await expect(createApi()).rejects.toThrow(/Invalid preview session storage/)
    expect(mocks.files.get(SESSIONS_FILE)).toBe(broken)
    expect(mocks.files.get(STATE_FILE)).toBe(stateBefore)
    expect(sessionWrites()).toEqual([])
  })

  it('IOS-SRC-04 reload 后目录与顺序保留、已删不复活、旧 state sessions 不回流', async () => {
    writeStateFile(
      mocks.files,
      makeState({
        sessions: [
          makeSession('older', { title: 'Older', lastActiveAt: 1000, updatedAt: 9000 }),
          makeSession('newer', { title: 'Newer', lastActiveAt: 2000, updatedAt: 1000 }),
          makeSession('drop-me', { title: 'Drop', lastActiveAt: 1500 })
        ]
      })
    )
    const api = await createApi()
    await api.session.updateTitle({ id: 'older', title: 'Older renamed' })
    await api.session.delete('drop-me')
    const created = await api.session.create({ title: 'After delete' })

    vi.resetModules()
    const reloaded = await createApi()
    const list = await reloaded.session.list()
    expect(list.map((session) => session.id)).toEqual([created.id, 'newer', 'older'])
    expect(list.find((session) => session.id === 'older')?.title).toBe('Older renamed')
    expect(await reloaded.session.getById('drop-me')).toBeNull()
    expect(rawState()).not.toHaveProperty('sessions')
  })
})

describe('iOS session API · catalog parity（preview）', () => {
  it('IOS-API-01 create/list/get 排序与默认值、项目继承、显式拒绝不落盘', async () => {
    seedProjectsFile(makeProject({ id: 'p1', name: 'P1', path: '/work/p1' }))
    writeStateFile(
      mocks.files,
      makeState({
        sessions: [
          makeSession('s-by-last-active', { lastActiveAt: 9000, updatedAt: 1000 }),
          makeSession('s-by-updated', { lastActiveAt: 1000, updatedAt: 9000 })
        ]
      })
    )
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(5000)
    const api = await createApi()

    expect((await api.session.list()).map((session) => session.id)).toEqual([
      's-by-last-active',
      's-by-updated'
    ])
    expect(await api.session.getById('missing')).toBeNull()

    const created = await api.session.create({
      title: '  Hello  ',
      projectId: 'p1',
      runtimeEnvId: 'host'
    })
    expect(created).toMatchObject({
      title: 'Hello',
      projectId: 'p1',
      parentId: null,
      storageKind: 'durable-sqlite-1',
      createdAt: 5000,
      updatedAt: 5000,
      lastActiveAt: 5000,
      workingDirectory: '/work/p1'
    })
    expect(created.settings).toMatchObject({
      enabledTools: [],
      runtimeEnvId: 'ios-alpine'
    })
    expect(created.settings).not.toHaveProperty('workingDirectory')
    const defaultTitle = await api.session.create({ title: '   ' })
    expect(defaultTitle.title).toBe('New Chat')

    const beforeRejected = mocks.files.get(SESSIONS_FILE)
    const writesBefore = sessionWrites().length
    await expect(api.session.create({ parentId: 'p1' })).rejects.toThrow(
      /Sub-sessions are not supported/
    )
    await expect(api.session.create({ bot: 'helper' })).rejects.toThrow(
      /Bot sessions are not supported/
    )
    await expect(api.session.create({ workProject: 'p1' })).rejects.toThrow(
      /Bot work projects are not supported/
    )
    await expect(api.session.create({ notebookPath: '/n.md' })).rejects.toThrow(
      /Notebook sessions are only opened/
    )
    const { ProjectMembershipBlockedError } = await import('@shuvix/app-storage')
    await expect(api.session.create({ projectId: 'missing-project' })).rejects.toBeInstanceOf(
      ProjectMembershipBlockedError
    )
    expect(sessionWrites().length).toBe(writesBefore)
    expect(mocks.files.get(SESSIONS_FILE)).toBe(beforeRejected)
  })

  it('IOS-API-02 更新接口按已提交目录生效：缺失/非法/非成员返回失败且零写零事件', async () => {
    seedProjectsFile(
      makeProject({ id: 'p1', name: 'P1', path: '/work/p1' }),
      makeProject({ id: 'p2', name: 'P2', path: '/work/p2' })
    )
    writeStateFile(
      mocks.files,
      makeState({
        sessions: [
          makeSession('s1', { title: 'Old', lastActiveAt: 1000, updatedAt: 1000 }),
          makeSession('s2', {
            settings: { enabledTools: ['mcp:x'], runtimeEnvId: 'ios-alpine' },
            lastActiveAt: 1000,
            updatedAt: 1000
          }),
          makeSession('bot', {
            settings: { bot: 'helper', workProject: 'p1', enabledTools: [] }
          })
        ]
      })
    )
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(4000)
    const api = await createApi()
    const { events, off } = subscribeAppEvents(api)

    await expect(api.session.updateTitle({ id: 's1', title: 'Renamed' })).resolves.toEqual({
      success: true
    })
    let s1 = await api.session.getById('s1')
    expect(s1).toMatchObject({
      title: 'Renamed',
      updatedAt: 4000,
      lastActiveAt: 1000,
      settings: { titleOrigin: 'user' }
    })
    expect(configEvents(events)).toEqual([])

    const beforeMissing = mocks.files.get(SESSIONS_FILE)
    const writesBefore = sessionWrites().length
    await expect(api.session.updateTitle({ id: 'missing', title: 'X' })).resolves.toEqual({
      success: false
    })
    await expect(api.session.updateProject({ id: 'missing', projectId: 'p1' })).resolves.toEqual({
      success: false
    })
    await expect(
      api.session.updateEnabledTools({ id: 'missing', enabledTools: [] })
    ).resolves.toEqual({ success: false })
    await expect(
      api.session.updateRuntimeEnv({ id: 'missing', runtimeEnvId: 'host' })
    ).resolves.toEqual({ success: false })
    expect(sessionWrites().length).toBe(writesBefore)
    expect(mocks.files.get(SESSIONS_FILE)).toBe(beforeMissing)

    vi.setSystemTime(5000)
    await expect(api.session.updateProject({ id: 's1', projectId: 'p1' })).resolves.toEqual({
      success: true
    })
    s1 = await api.session.getById('s1')
    expect(s1).toMatchObject({ projectId: 'p1', updatedAt: 5000, lastActiveAt: 1000 })
    expect(configEvents(events)).toEqual([{ type: 'session.configChanged', sessionId: 's1' }])

    // 目标项目不存在 / bot 会话不可成为项目成员
    await expect(api.session.updateProject({ id: 's1', projectId: 'nope' })).resolves.toEqual({
      success: false
    })
    await expect(api.session.updateProject({ id: 'bot', projectId: 'p1' })).resolves.toEqual({
      success: false
    })
    expect((await api.session.getById('s1'))?.projectId).toBe('p1')
    expect((await api.session.getById('bot'))?.projectId).toBeNull()
    expect(configEvents(events)).toHaveLength(1)

    // enabledTools：只接受空数组
    const beforeTools = mocks.files.get(SESSIONS_FILE)
    const writesBeforeTools = sessionWrites().length
    await expect(
      api.session.updateEnabledTools({ id: 's2', enabledTools: ['mcp:y'] })
    ).resolves.toEqual({ success: false })
    expect(sessionWrites().length).toBe(writesBeforeTools)
    expect(mocks.files.get(SESSIONS_FILE)).toBe(beforeTools)
    expect(configEvents(events)).toHaveLength(1)

    vi.setSystemTime(6000)
    await expect(api.session.updateEnabledTools({ id: 's2', enabledTools: [] })).resolves.toEqual({
      success: true
    })
    expect((await api.session.getById('s2'))?.settings.enabledTools).toEqual([])
    expect((await api.session.getById('s2'))?.updatedAt).toBe(6000)
    expect(configEvents(events).at(-1)).toEqual({
      type: 'session.configChanged',
      sessionId: 's2'
    })

    vi.setSystemTime(7000)
    await expect(api.session.updateRuntimeEnv({ id: 's2', runtimeEnvId: 'host' })).resolves.toEqual(
      { success: true }
    )
    const s2 = await api.session.getById('s2')
    expect(s2?.settings.runtimeEnvId).toBe('ios-alpine')
    expect(s2?.settings.enabledTools).toEqual([])
    expect(s2?.updatedAt).toBe(7000)
    expect(configEvents(events).filter((event) => event.type === 'session.configChanged')).toEqual([
      { type: 'session.configChanged', sessionId: 's1' },
      { type: 'session.configChanged', sessionId: 's2' },
      { type: 'session.configChanged', sessionId: 's2' }
    ])
    off()
  })

  it('IOS-API-03 缺失/删除中会话不暴露给 unread/ACL/clear/init/getInfo，未读与 ACL 只随成功删除清理', async () => {
    writeStateFile(
      mocks.files,
      makeState({
        sessions: [
          makeSession('s1', { title: 'S1' }),
          makeSession('sealed', { title: 'Sealed' }),
          makeSession('clearable', { title: 'Clearable' })
        ],
        unreadSessionIds: ['s1', 'sealed', 'missing', 'clearable'],
        aclEntries: [
          makeAclEntry('s1', 1),
          makeAclEntry('sealed', 2),
          makeAclEntry('clearable', 3)
        ],
        pendingSessionDeletions: [{ sessionIds: ['sealed'], scopeProjectId: null, createdAt: 1000 }]
      })
    )
    // 启动恢复时让 sealed 的宿主清理失败：保留 pending 与封存状态
    mocks.setDeleteFailure('sealed', new Error('recovery blocked'))
    const api = await createApi()
    expect(mocks.sessionDeletes).toEqual(['sealed'])
    expect(rawState().pendingSessionDeletions).toEqual([
      { sessionIds: ['sealed'], scopeProjectId: null, createdAt: 1000 }
    ])

    await expect(api.session.markUnread('s1')).resolves.toEqual({ success: true })
    await expect(api.session.markUnread('clearable')).resolves.toEqual({ success: true })
    expect(Object.keys(await api.session.unread()).sort()).toEqual(['clearable', 's1'])

    const stateBefore = mocks.files.get(STATE_FILE)
    const writesBefore = mocks.write.mock.calls.length
    for (const id of ['sealed', 'missing']) {
      await expect(api.session.updateTitle({ id, title: 'X' })).resolves.toEqual({
        success: false
      })
      await expect(api.session.updateProject({ id, projectId: null })).resolves.toEqual({
        success: false
      })
      await expect(api.session.updateEnabledTools({ id, enabledTools: [] })).resolves.toEqual({
        success: false
      })
      await expect(api.session.updateRuntimeEnv({ id, runtimeEnvId: 'host' })).resolves.toEqual({
        success: false
      })
      await expect(api.session.markRead(id)).resolves.toEqual({ success: false })
      await expect(api.session.markUnread(id)).resolves.toEqual({ success: false })
      await expect(
        api.session.setAclAccess({ id, entryId: 'acl-1', access: 'write' })
      ).resolves.toEqual({ success: false })
      await expect(api.session.removeAclEntry({ id, entryId: 'acl-1' })).resolves.toEqual({
        success: false
      })
      await expect(
        api.session.grantAcl({ id, target: '/granted', access: 'read' })
      ).resolves.toEqual({ success: false, entry: null })
      await expect(api.session.listAcl(id)).resolves.toEqual([])
      await expect(api.message.clear(id)).resolves.toEqual({ success: false })
      expect(await api.agent.getInfo(id)).toBeNull()
      expect(await api.agent.init({ sessionId: id })).toMatchObject({
        success: false,
        created: false
      })
    }
    expect(mocks.write.mock.calls.length).toBe(writesBefore)
    expect(mocks.files.get(STATE_FILE)).toBe(stateBefore)

    // 存在且未封存的会话照常可读、可标记未读、可清空对话存储
    await expect(api.session.markRead('s1')).resolves.toEqual({ success: true })
    await expect(api.session.markUnread('s1')).resolves.toEqual({ success: true })
    await expect(api.session.markUnread('s1')).resolves.toEqual({ success: true })
    await expect(api.session.markUnread('clearable')).resolves.toEqual({ success: true })
    expect(Object.keys(await api.session.unread()).sort()).toEqual(['clearable', 's1'])
    await api.session.grantAcl({ id: 's1', target: '/granted/s1', access: 'read' })
    expect(await api.session.listAcl('s1')).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ sessionId: 's1', target: '/granted/s1', source: 'user' })
      ])
    )
    expect(await api.agent.init({ sessionId: 's1' })).toMatchObject({ success: true })

    await expect(api.message.clear('clearable')).resolves.toEqual({ success: true })
    expect(mocks.sessionDeletes).toContain('clearable')
    expect(mocks.storageDeletes).toContain('shuvix-ios-session-clearable')
    expect(await api.session.getById('clearable')).not.toBeNull()
  })

  it('IOS-API-04 setModel/setThinkingLevel 落 settings；缺失失败；已打开重配失败回滚模型且不发事件', async () => {
    seedSettings()
    writeStateFile(
      mocks.files,
      makeState({ sessions: [makeSession('s1', { title: 'S1', settings: {} })] })
    )
    const api = await createApi()
    const { events, off } = subscribeAppEvents(api)

    expect(await api.agent.init({ sessionId: 'missing' })).toMatchObject({
      success: false,
      created: false
    })
    expect(await api.agent.init({ sessionId: 's1' })).toMatchObject({
      success: true,
      provider: 'faux',
      model: 'faux-1',
      modelMetadata: { thinkingLevel: 'off' }
    })
    await expect(
      api.agent.setModel({ sessionId: 'missing', provider: 'faux', model: 'faux-2' })
    ).resolves.toEqual({ success: false })
    await expect(
      api.agent.setThinkingLevel({ sessionId: 'missing', level: 'high' })
    ).resolves.toEqual({ success: false })

    await expect(
      api.agent.setModel({ sessionId: 's1', provider: 'faux', model: 'faux-2' })
    ).resolves.toMatchObject({ success: true })
    expect((await api.session.getById('s1'))?.settings.model).toEqual({
      provider: 'faux',
      modelId: 'faux-2'
    })
    expect(configEvents(events)).toEqual([{ type: 'session.configChanged', sessionId: 's1' }])

    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(8000)
    await expect(api.agent.setThinkingLevel({ sessionId: 's1', level: 'high' })).resolves.toEqual({
      success: true
    })
    expect(await api.agent.init({ sessionId: 's1' })).toMatchObject({
      provider: 'faux',
      model: 'faux-2',
      modelMetadata: { thinkingLevel: 'high' }
    })
    // 设置思考档位不发 configChanged；updatedAt 记录账本时间
    expect(configEvents(events)).toHaveLength(1)

    const host = mocks.hosts.at(-1)!
    const reconfigureAgent = vi.fn(async () => ({ applied: false }))
    vi.spyOn(host, 'get').mockReturnValue({
      lock: { conversationId: 'c1' },
      reconfigureAgent
    } as unknown as DurableSession)
    await expect(
      api.agent.setModel({ sessionId: 's1', provider: 'faux', model: 'faux-3' })
    ).resolves.toEqual({ success: false })
    expect(reconfigureAgent).toHaveBeenCalledTimes(1)
    expect((await api.session.getById('s1'))?.settings.model).toEqual({
      provider: 'faux',
      modelId: 'faux-2'
    })
    expect(configEvents(events)).toHaveLength(1)
    off()
  })
})

describe('iOS session activity · lastActiveAt 与自动标题（preview）', () => {
  it('IOS-TIME-01 prompt/steer/followUp 在受理或落下时更新 lastActiveAt 一次，不改 updatedAt；run_state 不写', async () => {
    writeStateFile(
      mocks.files,
      makeState({
        sessions: [makeSession('s1', { title: 'Named', lastActiveAt: 1000, updatedAt: 1000 })]
      })
    )
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(4000)
    const api = await createApi()
    const host = mocks.hosts.at(-1)!
    const submitUser = vi.fn(async (_input: unknown, options: any) => {
      options.onAdmitted?.({ entryId: 1 })
      options.onPlaced?.({ entryId: 1 })
      return {}
    })
    vi.spyOn(host, 'open').mockResolvedValue(fakeDurableSession({ submitUser }))

    mocks.write.mockClear()
    await expect(api.agent.prompt({ sessionId: 's1', text: 'first' })).resolves.toEqual({
      success: true
    })
    expect((await api.session.getById('s1'))?.lastActiveAt).toBe(4000)
    expect((await api.session.getById('s1'))?.updatedAt).toBe(1000)
    expect(sessionWrites()).toHaveLength(1)

    vi.setSystemTime(5000)
    const steer = vi.fn(async (_input: unknown, options: any) => {
      options.onAdmitted?.({ entryId: 2 })
      return {}
    })
    const followUp = vi.fn(async (_input: unknown, options: any) => {
      options.onAdmitted?.({})
      options.onPlaced?.({ entryId: 3 })
      return {}
    })
    vi.spyOn(host, 'open').mockResolvedValue(fakeDurableSession({ steer, followUp }))
    mocks.write.mockClear()
    await expect(api.agent.steer({ sessionId: 's1', text: 'steer' })).resolves.toEqual({
      success: true
    })
    await settle()
    expect((await api.session.getById('s1'))?.lastActiveAt).toBe(5000)
    await expect(api.agent.followUp({ sessionId: 's1', text: 'follow' })).resolves.toEqual({
      success: true
    })
    await settle()
    expect((await api.session.getById('s1'))?.lastActiveAt).toBe(5000)
    expect((await api.session.getById('s1'))?.updatedAt).toBe(1000)
    expect(sessionWrites()).toHaveLength(2)

    // 只排队被受理（无 entryId）时不写；之后真正落下才更新
    vi.setSystemTime(6000)
    let placed: (() => void) | undefined
    const queued = vi.fn(async (_input: unknown, options: any) => {
      options.onAdmitted?.({})
      placed = () => options.onPlaced?.({ entryId: 4 })
      return {}
    })
    vi.spyOn(host, 'open').mockResolvedValue(fakeDurableSession({ submitUser: queued }))
    mocks.write.mockClear()
    await expect(api.agent.prompt({ sessionId: 's1', text: 'queued' })).resolves.toEqual({
      success: true
    })
    expect(sessionWrites()).toEqual([])
    expect((await api.session.getById('s1'))?.lastActiveAt).toBe(5000)
    vi.setSystemTime(7000)
    placed!()
    await settle()
    expect((await api.session.getById('s1'))?.lastActiveAt).toBe(7000)
    expect((await api.session.getById('s1'))?.updatedAt).toBe(1000)

    // run_state 改变（旧实现会写 lastActiveAt/updatedAt）不再触碰目录
    mocks.write.mockClear()
    mocks.sessionDeps!.onRunStateChange?.('s1', 'busy')
    mocks.sessionDeps!.onRunStateChange?.('s1', 'idle')
    await Promise.resolve()
    expect(sessionWrites()).toEqual([])
    expect((await api.session.getById('s1'))?.lastActiveAt).toBe(7000)
    expect((await api.session.getById('s1'))?.updatedAt).toBe(1000)
  })

  it('IOS-TIME-02 自动标题只在 admitted 后写一次且不覆盖用户标题；排队期间标题先更新、落下不重复写', async () => {
    writeStateFile(
      mocks.files,
      makeState({
        sessions: [
          makeSession('auto', {
            title: 'New Chat',
            lastActiveAt: 1000,
            updatedAt: 1000
          }),
          makeSession('user', {
            title: 'My Title',
            lastActiveAt: 1000,
            updatedAt: 1000,
            settings: { titleOrigin: 'user' }
          })
        ]
      })
    )
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(4000)
    const api = await createApi()
    const host = mocks.hosts.at(-1)!
    const titleEvents: unknown[] = []
    const off = api.agent.onEvent((event) => {
      if ((event.type as string) === 'session_title_updated') titleEvents.push(event)
    })

    let queuedOptions: any
    vi.spyOn(host, 'open').mockResolvedValue(
      fakeDurableSession({
        submitUser: vi.fn(async (_input: unknown, options: any) => {
          queuedOptions = options
          options.onAdmitted?.({})
          return {}
        })
      })
    )

    mocks.write.mockClear()
    await expect(api.agent.prompt({ sessionId: 'auto', text: '  fix bug  ' })).resolves.toEqual({
      success: true
    })
    let auto = await api.session.getById('auto')
    expect(auto).toMatchObject({
      title: 'fix bug',
      lastActiveAt: 1000,
      updatedAt: 4000,
      settings: { titleOrigin: 'auto' }
    })
    expect(sessionWrites()).toHaveLength(1)
    expect(titleEvents).toEqual([
      { type: 'session_title_updated', sessionId: 'auto', title: 'fix bug' }
    ])

    // 排队条目落下：只更新活跃时间，不重复写自动标题
    vi.setSystemTime(5000)
    mocks.write.mockClear()
    queuedOptions.onPlaced({ entryId: 9 })
    await settle()
    expect((await api.session.getById('auto'))?.lastActiveAt).toBe(5000)
    queuedOptions.onPlaced({ entryId: 10 })
    await settle()
    expect((await api.session.getById('auto'))?.lastActiveAt).toBe(5000)
    expect((await api.session.getById('auto'))?.updatedAt).toBe(4000)
    expect(titleEvents).toHaveLength(1)
    expect(sessionWrites()).toHaveLength(1)

    // 用户手动改名后，后续自动标题不得覆盖
    vi.setSystemTime(6000)
    await expect(api.session.updateTitle({ id: 'user', title: 'Mine' })).resolves.toEqual({
      success: true
    })
    vi.setSystemTime(7000)
    vi.spyOn(host, 'open').mockResolvedValue(
      fakeDurableSession({
        submitUser: vi.fn(async (_input: unknown, options: any) => {
          options.onAdmitted?.({ entryId: 11 })
          options.onPlaced?.({ entryId: 11 })
          return {}
        })
      })
    )
    await expect(
      api.agent.prompt({ sessionId: 'user', text: 'should not title' })
    ).resolves.toEqual({ success: true })
    const user = await api.session.getById('user')
    expect(user).toMatchObject({
      title: 'Mine',
      lastActiveAt: 7000,
      updatedAt: 6000,
      settings: { titleOrigin: 'user' }
    })
    expect(titleEvents).toHaveLength(1)
    off()
  })
})

describe('iOS session deletion · pending 与 scope（preview）', () => {
  it('IOS-DEL-01 树删除后序清理会话行/运行时/存储/未读/ACL，pending 清空；缺失会话删除幂等', async () => {
    writeStateFile(
      mocks.files,
      makeState({
        sessions: [
          makeSession('root', { title: 'Root' }),
          makeSession('child', { parentId: 'root', title: 'Child' }),
          makeSession('grand', { parentId: 'child', title: 'Grand' }),
          makeSession('other', { title: 'Other' })
        ],
        unreadSessionIds: ['root', 'child', 'grand', 'other'],
        aclEntries: [
          makeAclEntry('root', 1),
          makeAclEntry('child', 2),
          makeAclEntry('grand', 3),
          makeAclEntry('other', 4)
        ]
      })
    )
    for (const id of ['root', 'child', 'grand', 'other']) {
      mocks.storageNames.add(`shuvix-ios-session-${id}`)
    }
    const api = await createApi()

    await expect(api.session.delete('root')).resolves.toEqual({ success: true })
    expect(mocks.sessionDeletes).toEqual(['grand', 'child', 'root'])
    expect(mocks.storageDeletes).toEqual([
      'shuvix-ios-session-grand',
      'shuvix-ios-session-child',
      'shuvix-ios-session-root'
    ])
    expect(readSessionsFile(mocks.files).map((row) => row.id)).toEqual(['other'])
    const state = rawState()
    expect(state.unreadSessionIds).toEqual(['other'])
    expect((state.aclEntries as Array<{ sessionId: string }>).map((row) => row.sessionId)).toEqual([
      'other'
    ])
    expect(state.pendingSessionDeletions).toBeUndefined()
    expect(await api.session.getById('root')).toBeNull()
    expect(await api.session.getById('child')).toBeNull()
    expect(await api.session.getById('grand')).toBeNull()
    expect(await api.session.getById('other')).not.toBeNull()

    const deletesBefore = mocks.sessionDeletes.length
    const writesBefore = mocks.write.mock.calls.length
    await expect(api.session.delete('root')).resolves.toEqual({ success: true })
    expect(mocks.sessionDeletes).toHaveLength(deletesBefore)
    expect(mocks.write.mock.calls.length).toBe(writesBefore)
  })

  it('IOS-DEL-02 清理前先落最小 pending；运行失败保持封存且阻止打开/修改/未读/ACL，重试完成清理', async () => {
    writeStateFile(
      mocks.files,
      makeState({
        sessions: [
          makeSession('root', { title: 'Root' }),
          makeSession('child', { parentId: 'root', title: 'Child' })
        ],
        unreadSessionIds: ['root', 'child'],
        aclEntries: [makeAclEntry('root', 1), makeAclEntry('child', 2)]
      })
    )
    for (const id of ['root', 'child']) {
      mocks.storageNames.add(`shuvix-ios-session-${id}`)
    }
    const api = await createApi()
    mocks.setDeleteFailure('root', new Error('runtime busy'))

    await expect(api.session.delete('root')).rejects.toThrow('runtime busy')
    expect(mocks.sessionDeletes).toEqual(['child', 'root'])

    const state = rawState()
    const pending = state.pendingSessionDeletions as Array<Record<string, unknown>>
    expect(pending).toEqual([
      { sessionIds: ['child', 'root'], scopeProjectId: null, createdAt: expect.any(Number) }
    ])
    expect(Object.keys(pending[0]!).sort()).toEqual(['createdAt', 'scopeProjectId', 'sessionIds'])

    // 树行在被删前仍留在快照中，但全部封存
    expect((await api.session.getById('root'))?.title).toBe('Root')
    expect((await api.session.getById('child'))?.title).toBe('Child')
    for (const id of ['root', 'child']) {
      await expect(api.session.updateTitle({ id, title: 'X' })).resolves.toEqual({
        success: false
      })
      await expect(api.session.updateProject({ id, projectId: null })).resolves.toEqual({
        success: false
      })
      await expect(api.session.updateEnabledTools({ id, enabledTools: [] })).resolves.toEqual({
        success: false
      })
      await expect(api.session.updateRuntimeEnv({ id, runtimeEnvId: 'host' })).resolves.toEqual({
        success: false
      })
      await expect(api.session.markRead(id)).resolves.toEqual({ success: false })
      await expect(api.session.markUnread(id)).resolves.toEqual({ success: false })
      await expect(
        api.session.setAclAccess({ id, entryId: 'acl-1', access: 'write' })
      ).resolves.toEqual({ success: false })
      await expect(api.session.removeAclEntry({ id, entryId: 'acl-1' })).resolves.toEqual({
        success: false
      })
      await expect(
        api.session.grantAcl({ id, target: '/granted', access: 'read' })
      ).resolves.toEqual({ success: false, entry: null })
      await expect(api.message.clear(id)).resolves.toEqual({ success: false })
      expect(await api.agent.getInfo(id)).toBeNull()
      expect(await api.agent.init({ sessionId: id })).toMatchObject({
        success: false,
        created: false
      })
      await expect(api.agent.prompt({ sessionId: id, text: 'hi' })).rejects.toThrow(/being deleted/)
    }
    expect(Object.keys(await api.session.unread())).toEqual([])
    expect(await api.session.listAcl('root')).toEqual([])
    expect((await api.session.getById('root'))?.title).toBe('Root')

    // 重试走已有 pending：失败记录解除后完整清理并解封
    await expect(api.session.delete('root')).resolves.toEqual({ success: true })
    expect(mocks.sessionDeletes).toEqual(['child', 'root', 'child', 'root'])
    expect(readSessionsFile(mocks.files)).toEqual([])
    const after = rawState()
    expect(after.pendingSessionDeletions).toBeUndefined()
    expect(after.unreadSessionIds).toEqual([])
    expect(after.aclEntries).toEqual([])
    expect(await api.session.getById('root')).toBeNull()
  })

  it('IOS-DEL-03 reload 自动恢复 pending；恢复清理失败保持封存，之后显式重试成功', async () => {
    writeStateFile(
      mocks.files,
      makeState({
        sessions: [
          makeSession('root', { title: 'Root' }),
          makeSession('child', { parentId: 'root', title: 'Child' }),
          makeSession('keep', { title: 'Keep' })
        ],
        unreadSessionIds: ['root', 'child', 'keep'],
        aclEntries: [makeAclEntry('root', 1), makeAclEntry('child', 2), makeAclEntry('keep', 3)],
        pendingSessionDeletions: [
          { sessionIds: ['child', 'root'], scopeProjectId: null, createdAt: 1000 }
        ]
      })
    )

    // 首次 reload 的恢复清理失败：宿主仍可用，但树保持封存
    mocks.setDeleteFailure('root', new Error('still busy'))
    const first = await createApi()
    expect(mocks.sessionDeletes).toEqual(['child', 'root'])
    expect(rawState().pendingSessionDeletions).toEqual([
      { sessionIds: ['child', 'root'], scopeProjectId: null, createdAt: 1000 }
    ])
    expect(await first.agent.init({ sessionId: 'root' })).toMatchObject({ success: false })
    expect((await first.session.getById('keep'))?.title).toBe('Keep')
    await expect(first.session.updateTitle({ id: 'keep', title: 'Kept' })).resolves.toEqual({
      success: true
    })

    // 再 reload 一次，失败不再出现：启动恢复完整清理并解封
    vi.resetModules()
    mocks.sessionDeletes.length = 0
    const second = await createApi()
    expect(mocks.sessionDeletes).toEqual(['child', 'root'])
    expect(readSessionsFile(mocks.files).map((row) => row.id)).toEqual(['keep'])
    const state = rawState()
    expect(state.pendingSessionDeletions).toBeUndefined()
    expect(state.unreadSessionIds).toEqual(['keep'])
    expect((state.aclEntries as Array<{ sessionId: string }>).map((row) => row.sessionId)).toEqual([
      'keep'
    ])
    expect(await second.session.getById('root')).toBeNull()
    expect((await second.session.getById('keep'))?.title).toBe('Kept')
  })

  it('IOS-DEL-04 带 scope 的 pending 只清理该项目的成员，跨项目子节点及其 unread/ACL 保留并解封', async () => {
    seedProjectsFile(
      makeProject({ id: 'p1', name: 'P1', path: '/work/p1' }),
      makeProject({ id: 'p2', name: 'P2', path: '/work/p2' })
    )
    writeStateFile(
      mocks.files,
      makeState({
        sessions: [
          makeSession('root', { projectId: 'p1', title: 'Root' }),
          makeSession('child', { projectId: 'p1', parentId: 'root', title: 'Child' }),
          makeSession('cross', { projectId: 'p2', parentId: 'root', title: 'Cross' })
        ],
        unreadSessionIds: ['root', 'child', 'cross'],
        aclEntries: [makeAclEntry('root', 1), makeAclEntry('child', 2), makeAclEntry('cross', 3)],
        pendingSessionDeletions: [
          {
            sessionIds: ['child', 'root', 'cross'],
            scopeProjectId: 'p1',
            createdAt: 1000
          }
        ]
      })
    )
    const api = await createApi()

    expect(mocks.sessionDeletes).toEqual(['child', 'root'])
    expect(readSessionsFile(mocks.files).map((row) => row.id)).toEqual(['cross'])
    const state = rawState()
    expect(state.pendingSessionDeletions).toBeUndefined()
    expect(state.unreadSessionIds).toEqual(['cross'])
    expect((state.aclEntries as Array<{ sessionId: string }>).map((row) => row.sessionId)).toEqual([
      'cross'
    ])
    expect((await api.session.getById('cross'))?.title).toBe('Cross')
    await expect(api.session.updateTitle({ id: 'cross', title: 'Cross kept' })).resolves.toEqual({
      success: true
    })
  })
})

describe('iOS session writes · 落盘确认（preview）', () => {
  it('IOS-WC-01 会话文件写失败时更新拒绝/明确失败：快照、磁盘、事件均不变；恢复后重试成功', async () => {
    seedProjectsFile(makeProject({ id: 'p1', name: 'P1', path: '/work/p1' }))
    writeStateFile(
      mocks.files,
      makeState({
        sessions: [
          makeSession('s1', {
            title: 'Old',
            lastActiveAt: 1000,
            updatedAt: 1000,
            settings: { enabledTools: ['mcp:x'], runtimeEnvId: 'ios-alpine' }
          })
        ]
      })
    )
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(4000)
    const api = await createApi()
    const { events, off } = subscribeAppEvents(api)
    const originalWrite = mocks.write.getMockImplementation()!
    let failSessions = true
    mocks.write.mockImplementation(async (path: string, text: string) => {
      if (path === SESSIONS_FILE && failSessions) throw new Error('sessions disk full')
      await originalWrite(path, text)
    })
    const diskBefore = mocks.files.get(SESSIONS_FILE)
    const snapshotBefore = await api.session.getById('s1')

    await expect(api.session.updateTitle({ id: 's1', title: 'New' })).rejects.toThrow(
      'sessions disk full'
    )
    await expect(api.session.updateEnabledTools({ id: 's1', enabledTools: [] })).rejects.toThrow(
      'sessions disk full'
    )
    await expect(api.session.updateRuntimeEnv({ id: 's1', runtimeEnvId: 'host' })).rejects.toThrow(
      'sessions disk full'
    )
    await expect(api.session.updateProject({ id: 's1', projectId: 'p1' })).resolves.toEqual({
      success: false
    })
    await expect(api.session.create({ title: 'Orphan' })).rejects.toThrow('sessions disk full')

    expect(mocks.files.get(SESSIONS_FILE)).toBe(diskBefore)
    expect(await api.session.getById('s1')).toEqual(snapshotBefore)
    expect(await api.session.getById('s1')).toMatchObject({
      title: 'Old',
      projectId: null,
      settings: { enabledTools: ['mcp:x'], runtimeEnvId: 'ios-alpine' }
    })
    expect(configEvents(events)).toEqual([])

    failSessions = false
    await expect(api.session.updateTitle({ id: 's1', title: 'New' })).resolves.toEqual({
      success: true
    })
    await expect(api.session.updateProject({ id: 's1', projectId: 'p1' })).resolves.toEqual({
      success: true
    })
    await expect(api.session.updateEnabledTools({ id: 's1', enabledTools: [] })).resolves.toEqual({
      success: true
    })
    await expect(api.session.updateRuntimeEnv({ id: 's1', runtimeEnvId: 'host' })).resolves.toEqual(
      { success: true }
    )
    expect(await api.session.getById('s1')).toMatchObject({
      title: 'New',
      projectId: 'p1',
      settings: { enabledTools: [], runtimeEnvId: 'ios-alpine' }
    })
    expect(configEvents(events)).toHaveLength(3)
    off()
  })

  it('IOS-WC-02 删除清理阶段写失败保留 pending 与封存，重试才提交；pending 本身写失败则解除封存不清理运行时', async () => {
    writeStateFile(
      mocks.files,
      makeState({
        sessions: [makeSession('s1', { title: 'S1' }), makeSession('s2', { title: 'S2' })],
        unreadSessionIds: ['s1', 's2'],
        aclEntries: [makeAclEntry('s1', 1), makeAclEntry('s2', 2)]
      })
    )
    const api = await createApi()
    const originalWrite = mocks.write.getMockImplementation()!

    // (1) pending 记录写失败：不清理运行时、不封存、磁盘不变
    const diskBefore = mocks.files.get(SESSIONS_FILE)
    const stateBefore = mocks.files.get(STATE_FILE)
    mocks.write.mockImplementation(async (path: string, text: string) => {
      if (path === STATE_FILE) throw new Error('state disk full')
      await originalWrite(path, text)
    })
    await expect(api.session.delete('s2')).rejects.toThrow('state disk full')
    expect(mocks.sessionDeletes).toEqual([])
    expect(mocks.files.get(SESSIONS_FILE)).toBe(diskBefore)
    expect(mocks.files.get(STATE_FILE)).toBe(stateBefore)
    expect(rawState().pendingSessionDeletions).toBeUndefined()
    mocks.write.mockImplementation(originalWrite)
    await expect(api.session.updateTitle({ id: 's2', title: 'Still editable' })).resolves.toEqual({
      success: true
    })

    // (2) 运行时清理后会话行写失败：pending 保留、保持封存、不可改标题
    mocks.sessionDeletes.length = 0
    let failSessions = true
    mocks.write.mockImplementation(async (path: string, text: string) => {
      if (path === SESSIONS_FILE && failSessions) throw new Error('sessions disk full')
      await originalWrite(path, text)
    })
    await expect(api.session.delete('s1')).rejects.toThrow('sessions disk full')
    expect(mocks.sessionDeletes).toEqual(['s1'])
    expect(rawState().pendingSessionDeletions).toEqual([
      { sessionIds: ['s1'], scopeProjectId: null, createdAt: expect.any(Number) }
    ])
    expect(readSessionsFile(mocks.files).map((row) => row.id)).toContain('s1')
    await expect(api.session.updateTitle({ id: 's1', title: 'Blocked' })).resolves.toEqual({
      success: false
    })
    expect((await api.session.getById('s1'))?.title).toBe('S1')
    expect(rawState().unreadSessionIds).toContain('s1')
    expect(
      (rawState().aclEntries as Array<{ sessionId: string }>).some((row) => row.sessionId === 's1')
    ).toBe(true)

    failSessions = false
    mocks.sessionDeletes.length = 0
    await expect(api.session.delete('s1')).resolves.toEqual({ success: true })
    expect(mocks.sessionDeletes).toEqual(['s1'])
    expect(readSessionsFile(mocks.files).map((row) => row.id)).toEqual(['s2'])
    const after = rawState()
    expect(after.pendingSessionDeletions).toBeUndefined()
    expect(after.unreadSessionIds).toEqual(['s2'])
    expect((after.aclEntries as Array<{ sessionId: string }>).map((row) => row.sessionId)).toEqual([
      's2'
    ])
    expect(await api.session.getById('s1')).toBeNull()
  })
})

describe('iOS session compatibility · 旧会话字段（preview）', () => {
  it('IOS-COMP-03 旧顶层 provider/model/modelMetadata/systemPrompt 与字符串 settings 仍可读；运行配置写回 settings', async () => {
    seedSettings({ 'general.defaultThinkingLevel': 'low' })
    rewriteSessionsFile([
      {
        id: 'legacy',
        title: 'Legacy',
        projectId: null,
        parentId: null,
        provider: 'old-provider',
        model: 'old-model',
        systemPrompt: 'old prompt',
        modelMetadata: { thinkingLevel: 'high' },
        storageKind: 'durable-sqlite-1',
        settings: JSON.stringify({
          enabledTools: ['mcp:x'],
          runtimeEnvId: 'ios-alpine'
        }),
        createdAt: 1000,
        updatedAt: 1000,
        lastActiveAt: 1000
      }
    ])
    const api = await createApi()

    const before = await api.session.getById('legacy')
    expect(before).toMatchObject({
      id: 'legacy',
      title: 'Legacy',
      storageKind: 'durable-sqlite-1',
      settings: { enabledTools: ['mcp:x'], runtimeEnvId: 'ios-alpine' },
      createdAt: 1000,
      updatedAt: 1000,
      lastActiveAt: 1000
    })
    expect(before).not.toHaveProperty('provider')
    expect(before).not.toHaveProperty('model')
    expect(before).not.toHaveProperty('modelMetadata')
    expect(before).not.toHaveProperty('systemPrompt')

    // 没有 settings.model：运行配置回退默认模型；旧顶层 modelMetadata 不生效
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

    const persisted = readSessionsFile(mocks.files).find((row) => row.id === 'legacy')!
    expect(persisted).not.toHaveProperty('provider')
    expect(persisted).not.toHaveProperty('model')
    expect(persisted).not.toHaveProperty('modelMetadata')
    expect(persisted).not.toHaveProperty('systemPrompt')
    expect(persisted.settings).toMatchObject({
      enabledTools: ['mcp:x'],
      model: { provider: 'faux', modelId: 'faux-2' },
      thinkingLevel: 'high'
    })

    // reload 后仍按 settings 读回
    vi.resetModules()
    const reloaded = await createApi()
    expect(await reloaded.agent.init({ sessionId: 'legacy' })).toMatchObject({
      provider: 'faux',
      model: 'faux-2',
      modelMetadata: { thinkingLevel: 'high' }
    })
  })
})
