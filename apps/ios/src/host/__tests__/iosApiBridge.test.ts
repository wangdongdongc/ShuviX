/**
 * iOS 宿主运行环境契约单测（IOS-01..08）：
 *
 *   - IOS-01：初始空状态下 runtimeEnv.list() 仅返回内置 ios-alpine（不含 host），不暴露 create/update/delete/importImage
 *   - IOS-02：持久化 ios-settings.json 残留 host/未知 ID/空串（含 runtime.defaultEnvironmentId 与旧键 general.defaultRuntimeEnv）均归一化为 ios-alpine
 *   - IOS-03：runtimeEnv.setDefault() 对任意输入均归一化为 ios-alpine，更新持久化并触发 runtimeEnv.onChanged
 *   - IOS-04：session.create() 传入任意/空/host/未知 runtimeEnvId 时，返回与持久化均归一化为 ios-alpine
 *   - IOS-05：session.updateRuntimeEnv() 传入 host/未知 ID/ios-alpine 均归一化写回 ios-alpine，触发 session.configChanged
 *   - IOS-06：预置持久化旧会话（runtimeEnvId 为 host/unknown-env/undefined/''）经 session.list() 与 session.getById() 读出均归一化为 ios-alpine
 *   - IOS-07：沙盒生命周期状态 idle/booting/running/error 正确映射 phase 与 readiness，并经 runtimeEnv.onStatus 推送
 *   - IOS-08：runtimeEnv.start()/prepare() 调用 ensureClient()，stop() 调用 stop()，均返回最新状态
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_RUNTIME_ENV_SETTING_KEY,
  HOST_ENVIRONMENT_ID,
  type RuntimeEnvironmentStatus
} from '@shuvix/chat-protocol/runtimeEnvironment'
import type { AppEvent } from '@shuvix/chat-protocol/appEvents'
import type { SandboxStatus } from '../../runtime/iosUnkernelExecDriver'

const IOS_SANDBOX_ENV_ID = 'ios-alpine'
const STATE_FILE = 'ios-state.json'
const SETTINGS_FILE = 'ios-settings.json'
const SESSIONS_FILE = 'ios-sessions.json'

const mocks = vi.hoisted(() => {
  const files = new Map<string, string>()
  let status: SandboxStatus = { phase: 'idle' }
  const statusListeners = new Set<(st: SandboxStatus) => void>()
  const logListeners = new Set<(line: string) => void>()

  const driver = {
    getStatus: vi.fn<() => SandboxStatus>(() => ({ ...status })),
    ensureClient: vi.fn<() => Promise<unknown>>(async () => {
      status = { phase: 'running' }
      return {}
    }),
    stop: vi.fn<() => Promise<void>>(async () => {
      status = { phase: 'idle' }
    }),
    sync: vi.fn<() => Promise<void>>(async () => undefined),
    onStatusChange: vi.fn((listener: (st: SandboxStatus) => void) => {
      statusListeners.add(listener)
      return () => {
        statusListeners.delete(listener)
      }
    }),
    onLog: vi.fn((listener: (line: string) => void) => {
      logListeners.add(listener)
      return () => {
        logListeners.delete(listener)
      }
    })
  }

  return {
    files,
    driver,
    resetSqlite: vi.fn(),
    setStatus(next: SandboxStatus) {
      status = { ...next }
    },
    emitStatus(next: SandboxStatus) {
      status = { ...next }
      for (const fn of [...statusListeners]) {
        fn({ ...next })
      }
    },
    reset() {
      files.clear()
      this.resetSqlite.mockReset()
      status = { phase: 'idle' }
      statusListeners.clear()
      logListeners.clear()
      driver.getStatus.mockClear()
      driver.ensureClient.mockClear()
      driver.stop.mockClear()
      driver.sync.mockClear()
      driver.onStatusChange.mockClear()
      driver.onLog.mockClear()
    }
  }
})

vi.mock('@capacitor/core', () => ({
  Capacitor: { isNativePlatform: () => false },
  registerPlugin: () => ({ openExternal: vi.fn(async () => ({ success: true })) })
}))

vi.mock('@earendil-works/pi-durable/storage/indexeddb', () => ({
  IndexedDbStorage: {
    open: vi.fn(async () => ({})),
    delete: vi.fn(async () => undefined)
  }
}))

vi.mock('../../runtime/iosUnkernelExecDriver', () => ({
  iosUnkernelExecDriver: mocks.driver
}))

vi.mock('../iosNativeFs', () => ({
  readHostText: vi.fn(async (relPath: string) => mocks.files.get(relPath) ?? null),
  writeHostText: vi.fn(async (relPath: string, text: string) => {
    mocks.files.set(relPath, text)
  }),
  removeHostFile: vi.fn(async (relPath: string) => {
    mocks.files.delete(relPath)
  })
}))

vi.mock('../iosStreamFetch', () => ({
  installIosNativeFetch: vi.fn()
}))

vi.mock('../iosLayoutMetrics', () => ({
  notifyIosAppReady: vi.fn()
}))
vi.mock('../iosSqlite', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../iosSqlite')>()),
  resetIosSqliteConnections: mocks.resetSqlite
}))

import { createIosWindowApi } from '../iosApiBridge'
import { readHostText, writeHostText } from '../iosNativeFs'

interface PersistedSnapshot {
  sessions: Array<{ id: string; settings?: { runtimeEnvId?: string } }>
}

async function createApi(): Promise<ShuviXAPI> {
  return (await createIosWindowApi()) as unknown as ShuviXAPI
}

function readPersistedState(): PersistedSnapshot {
  const raw = mocks.files.get(SESSIONS_FILE)
  expect(raw).toBeTruthy()
  return { sessions: JSON.parse(raw!) as PersistedSnapshot['sessions'] }
}

function seedState(partial: Record<string, unknown>): void {
  mocks.files.set(STATE_FILE, JSON.stringify(partial))
}

function seedSettings(settings: Record<string, string>): void {
  mocks.files.set(SETTINGS_FILE, JSON.stringify(settings))
}

function readPersistedSettings(): Record<string, string> {
  const raw = mocks.files.get(SETTINGS_FILE)
  expect(raw).toBeTruthy()
  return JSON.parse(raw!) as Record<string, string>
}

beforeEach(() => {
  mocks.reset()
})

describe('createIosWindowApi · runtimeEnv contract', () => {
  it('IOS-01 初始空状态仅返回内置 ios-alpine，不含 host，且不暴露 create/update/delete/importImage', async () => {
    mocks.setStatus({ phase: 'idle' })
    const api = await createApi()

    const list = await api.runtimeEnv.list()
    expect(list.environments).toHaveLength(1)
    expect(list.environments[0]).toMatchObject({
      id: IOS_SANDBOX_ENV_ID,
      name: 'Alpine Linux (shuvix-execd)',
      kind: 'unikernel',
      builtin: true
    })
    expect(list.environments.some((env) => env.id === HOST_ENVIRONMENT_ID)).toBe(false)
    expect(list.defaultEnvironmentId).toBe(IOS_SANDBOX_ENV_ID)
    expect(list.statuses[IOS_SANDBOX_ENV_ID]).toEqual({
      envId: IOS_SANDBOX_ENV_ID,
      phase: 'stopped',
      readiness: 'ready',
      mountedProjects: []
    })

    const rt = api.runtimeEnv as Record<string, unknown>
    expect(rt.create).toBeUndefined()
    expect(rt.update).toBeUndefined()
    expect(rt.delete).toBeUndefined()
    expect(rt.importImage).toBeUndefined()
    expect('create' in rt).toBe(false)
    expect('update' in rt).toBe(false)
    expect('delete' in rt).toBe(false)
    expect('importImage' in rt).toBe(false)
  })

  it.each([
    [
      'runtime.defaultEnvironmentId = host',
      { [DEFAULT_RUNTIME_ENV_SETTING_KEY]: HOST_ENVIRONMENT_ID }
    ],
    [
      'runtime.defaultEnvironmentId = unknown',
      { [DEFAULT_RUNTIME_ENV_SETTING_KEY]: 'deleted-env' }
    ],
    ['runtime.defaultEnvironmentId = empty', { [DEFAULT_RUNTIME_ENV_SETTING_KEY]: '' }],
    [
      'legacy general.defaultRuntimeEnv = host',
      { 'general.defaultRuntimeEnv': HOST_ENVIRONMENT_ID }
    ],
    ['legacy general.defaultRuntimeEnv = unknown', { 'general.defaultRuntimeEnv': 'old-vm' }],
    ['legacy general.defaultRuntimeEnv = empty', { 'general.defaultRuntimeEnv': '' }],
    [
      'both keys invalid',
      {
        [DEFAULT_RUNTIME_ENV_SETTING_KEY]: HOST_ENVIRONMENT_ID,
        'general.defaultRuntimeEnv': 'old-vm'
      }
    ]
  ])('IOS-02 持久化默认环境残留无效值（%s）时归一化为 ios-alpine', async (_label, settings) => {
    seedSettings(settings)
    const api = await createApi()

    const list = await api.runtimeEnv.list()
    expect(list.defaultEnvironmentId).toBe(IOS_SANDBOX_ENV_ID)
  })

  it.each([IOS_SANDBOX_ENV_ID, HOST_ENVIRONMENT_ID, 'unknown-env', ''])(
    'IOS-03 runtimeEnv.setDefault(%j) 归一化为 ios-alpine、更新持久化并触发 onChanged',
    async (inputId) => {
      const api = await createApi()
      const onChanged = vi.fn()
      const off = api.runtimeEnv.onChanged(onChanged)

      const res = await api.runtimeEnv.setDefault(inputId)

      expect(res).toEqual({ defaultEnvironmentId: IOS_SANDBOX_ENV_ID })
      expect(onChanged).toHaveBeenCalledTimes(1)

      const persisted = readPersistedSettings()
      expect(persisted[DEFAULT_RUNTIME_ENV_SETTING_KEY]).toBe(IOS_SANDBOX_ENV_ID)
      expect(persisted['general.defaultRuntimeEnv']).toBeUndefined()
      expect((await api.runtimeEnv.list()).defaultEnvironmentId).toBe(IOS_SANDBOX_ENV_ID)

      off()
    }
  )

  it.each([
    ['omitted', undefined],
    ['ios-alpine', IOS_SANDBOX_ENV_ID],
    ['host', HOST_ENVIRONMENT_ID],
    ['deleted-env', 'deleted-env'],
    ['empty string', '']
  ])(
    'IOS-04 session.create() 传入 %s 时返回与持久化均归一化为 ios-alpine',
    async (_label, runtimeEnvId) => {
      const api = await createApi()

      const created = await api.session.create(
        runtimeEnvId === undefined ? { title: 'Test' } : { title: 'Test', runtimeEnvId }
      )

      expect(created.settings?.runtimeEnvId).toBe(IOS_SANDBOX_ENV_ID)

      const persisted = readPersistedState()
      const row = persisted.sessions.find((s) => s.id === created.id)
      expect(row?.settings?.runtimeEnvId).toBe(IOS_SANDBOX_ENV_ID)
    }
  )

  it.each([HOST_ENVIRONMENT_ID, 'unknown-env', IOS_SANDBOX_ENV_ID])(
    'IOS-05 session.updateRuntimeEnv({ runtimeEnvId: %j }) 归一化写回 ios-alpine 并触发 session.configChanged',
    async (nextEnvId) => {
      const api = await createApi()
      const created = await api.session.create({ title: 'Switch target' })

      const events: AppEvent[] = []
      const off = api.events.subscribe((ev) => events.push(ev))

      const res = await api.session.updateRuntimeEnv({ id: created.id, runtimeEnvId: nextEnvId })
      expect(res).toEqual({ success: true })

      expect(events).toContainEqual({ type: 'session.configChanged', sessionId: created.id })

      const fetched = await api.session.getById(created.id)
      expect(fetched?.settings?.runtimeEnvId).toBe(IOS_SANDBOX_ENV_ID)

      const persisted = readPersistedState()
      const row = persisted.sessions.find((s) => s.id === created.id)
      expect(row?.settings?.runtimeEnvId).toBe(IOS_SANDBOX_ENV_ID)

      off()
    }
  )

  it('IOS-06 预置持久化旧会话的无效 runtimeEnvId 经 session.list() 与 session.getById() 读出均归一化为 ios-alpine', async () => {
    const now = Date.now()
    const mkLegacySession = (
      id: string,
      runtimeEnvId: string | undefined
    ): Record<string, unknown> => ({
      id,
      title: id,
      projectId: null,
      parentId: null,
      storageKind: 'durable-sqlite-1',
      settings:
        runtimeEnvId === undefined ? { enabledTools: [] } : { enabledTools: [], runtimeEnvId },
      createdAt: now,
      updatedAt: now,
      lastActiveAt: now
    })

    mocks.files.set(
      SESSIONS_FILE,
      JSON.stringify([
        mkLegacySession('s-host', HOST_ENVIRONMENT_ID),
        mkLegacySession('s-unknown', 'unknown-env'),
        mkLegacySession('s-undef', undefined),
        mkLegacySession('s-empty', '')
      ])
    )

    const api = await createApi()

    const list = await api.session.list()
    expect(list).toHaveLength(4)
    for (const s of list) {
      expect(s.settings?.runtimeEnvId).toBe(IOS_SANDBOX_ENV_ID)
    }

    for (const id of ['s-host', 's-unknown', 's-undef', 's-empty']) {
      const item = await api.session.getById(id)
      expect(item?.settings?.runtimeEnvId).toBe(IOS_SANDBOX_ENV_ID)
    }
  })

  it('IOS-07 沙盒生命周期状态 idle/booting/running/error 正确映射 phase 与 readiness，并通过 runtimeEnv.onStatus 推送', async () => {
    const api = await createApi()
    const received: RuntimeEnvironmentStatus[] = []
    const off = api.runtimeEnv.onStatus((st) => received.push(st))

    const cases: Array<{ input: SandboxStatus; expected: RuntimeEnvironmentStatus }> = [
      {
        input: { phase: 'idle' },
        expected: {
          envId: IOS_SANDBOX_ENV_ID,
          phase: 'stopped',
          readiness: 'ready',
          mountedProjects: []
        }
      },
      {
        input: { phase: 'booting', detail: 'loading wasm' },
        expected: {
          envId: IOS_SANDBOX_ENV_ID,
          phase: 'booting',
          readiness: 'ready',
          mountedProjects: []
        }
      },
      {
        input: { phase: 'running' },
        expected: {
          envId: IOS_SANDBOX_ENV_ID,
          phase: 'running',
          readiness: 'ready',
          mountedProjects: []
        }
      },
      {
        input: { phase: 'error', error: 'Wasm OOM' },
        expected: {
          envId: IOS_SANDBOX_ENV_ID,
          phase: 'error',
          readiness: 'error',
          error: 'Wasm OOM',
          mountedProjects: []
        }
      }
    ]

    for (const { input, expected } of cases) {
      mocks.emitStatus(input)
      expect((await api.runtimeEnv.list()).statuses[IOS_SANDBOX_ENV_ID]).toEqual(expected)
    }

    expect(received).toEqual(cases.map((c) => c.expected))
    off()
  })

  it('IOS-08 runtimeEnv.start() / prepare() 调用 ensureClient()，stop() 调用 stop()，均返回最新状态', async () => {
    const api = await createApi()

    const started = await api.runtimeEnv.start(IOS_SANDBOX_ENV_ID)
    expect(mocks.driver.ensureClient).toHaveBeenCalledTimes(1)
    expect(started).toEqual({
      envId: IOS_SANDBOX_ENV_ID,
      phase: 'running',
      readiness: 'ready',
      mountedProjects: []
    })

    const prepared = await api.runtimeEnv.prepare(IOS_SANDBOX_ENV_ID)
    expect(mocks.driver.ensureClient).toHaveBeenCalledTimes(2)
    expect(prepared).toEqual({
      envId: IOS_SANDBOX_ENV_ID,
      phase: 'running',
      readiness: 'ready',
      mountedProjects: []
    })

    const stopped = await api.runtimeEnv.stop(IOS_SANDBOX_ENV_ID)
    expect(mocks.driver.stop).toHaveBeenCalledTimes(1)
    expect(stopped).toEqual({
      envId: IOS_SANDBOX_ENV_ID,
      phase: 'stopped',
      readiness: 'ready',
      mountedProjects: []
    })
  })

  it('IOS-09 / P0-17 preview 会话进入独立仓库，不写入 ios-state.json', async () => {
    const read = vi.mocked(readHostText)
    const write = vi.mocked(writeHostText)
    read.mockClear()
    write.mockClear()
    const api = await createApi()

    expect(read).toHaveBeenCalledWith(STATE_FILE)
    write.mockClear()
    await api.session.create({ title: 'fs-channel' })

    expect(write.mock.calls.map(([path]) => path)).toEqual([SESSIONS_FILE, 'ios-acl.json'])
    expect(write).toHaveBeenCalledWith(SESSIONS_FILE, expect.stringContaining('fs-channel'))
    expect(mocks.files.get(SESSIONS_FILE)).toContain('fs-channel')
    expect(mocks.files.get(STATE_FILE) ?? '').not.toContain('fs-channel')
  })

  it('IOS-10 普通 createIosWindowApi 不重置全页 SQLite 连接（reset 只属于 main 启动闸门）', async () => {
    await createApi()
    expect(mocks.resetSqlite).not.toHaveBeenCalled()
  })

  it('IOS-11 会话建/删/移动项目广播 session.listChanged、改名广播 session.titleChanged，事件回调内同步读列表已是新快照', async () => {
    const api = await createApi()
    // 事件回调到达的同步瞬间立刻发起 session.list()（handleInvoke 内同步执行 handler 再包成 Promise），
    // 之后统一 await 这些快照即可验证：广播发出时底层已提交的新列表已经能被读到。
    const listSnapshots: Array<Promise<string[]>> = []
    const titleEvents: Array<{ sessionId: string; title: string }> = []
    const off = api.events.subscribe((ev) => {
      if (ev.type === 'session.listChanged') {
        listSnapshots.push(
          Promise.resolve(api.session.list()).then((list) =>
            (list as Array<{ id: string }>).map((s) => s.id)
          )
        )
      } else if (ev.type === 'session.titleChanged') {
        titleEvents.push({ sessionId: ev.sessionId, title: ev.title })
      }
    })

    try {
      const created = await api.session.create({ title: 'New Chat' })
      expect(listSnapshots).toHaveLength(1)
      expect(await listSnapshots[0]).toContain(created.id)

      await api.session.updateTitle({ id: created.id, title: 'Renamed' })
      expect(titleEvents).toEqual([{ sessionId: created.id, title: 'Renamed' }])
      expect(listSnapshots).toHaveLength(1)

      // 纯配置变更只发 configChanged，不额外触发 listChanged 全量重拉
      listSnapshots.length = 0
      await api.session.updateRuntimeEnv({ id: created.id, runtimeEnvId: 'host' })
      expect(listSnapshots).toEqual([])

      // 移动项目 → listChanged
      const project = await api.project.create({ path: '/work/list-changed-proj' })
      listSnapshots.length = 0
      await expect(
        api.session.updateProject({ id: created.id, projectId: project.id })
      ).resolves.toEqual({ success: true })
      expect(listSnapshots).toHaveLength(1)
      expect(await listSnapshots[0]).toContain(created.id)

      // 删除会话 → listChanged，且事件到达时列表里已经没有这条会话
      listSnapshots.length = 0
      await expect(api.session.delete(created.id)).resolves.toEqual({ success: true })
      expect(listSnapshots).toHaveLength(1)
      expect(await listSnapshots[0]).not.toContain(created.id)
    } finally {
      off()
    }
  })
})
