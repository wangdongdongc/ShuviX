/**
 * iOS 宿主派生 agent 视图同步（`shuvix.agent-view`）的真实接线集成测试：
 *
 *   - 真实运行 `createIosWindowApi()`，不 mock `createViewServer` / `createSubAgentManager` /
 *     `createSyncChannel` / `FrameLink`；仅 call-through 收集实例以便观察与驱动。
 *   - 前端一律经 `api.sync`（`send` / `onFrame`）+ 真实 `createSyncClient`（chat-ui）端到端订阅。
 *   - 边界替身：Capacitor native 平台与同一个 mock rpc 插件（Node SQLite RPC 真库 + Keychain 密钥 +
 *     后台原生端口空实现）、Map 后备 `iosNativeFs`、Unkernel Exec 驱动、SSH 后端、原生 fetch 与布局指标。
 *   - 模型使用 faux provider（无网络），过滤 `auto-title` / `auto-review` 内置 hook，避免后台模型请求串线。
 *
 * 注意：iOS native 模式下 settings 与 providers 的真源是 `shuvix.db`（`settings` / `providers` /
 * `provider_models` 表），不是预览模式的 `ios-settings.json` / `ios-providers.json`。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { FauxProviderHandle, FauxResponseStep } from '@earendil-works/pi-ai'
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from '@earendil-works/pi-ai'
import type {
  RunTaskOutcome,
  SessionHost,
  SubAgentManager,
  TaskRegistry,
  ViewServer
} from '@shuvix/agent-runtime'
import { SYNC_NOT_FOUND } from '@shuvix/chat-protocol/sync'
import type { AssistantToolBlock } from '@shuvix/chat-protocol/types/chatMessage'
import type { AgentView } from '@shuvix/chat-protocol/types/sessionView'
import { loadShellParserWasmFromNodeModules } from '../../../../../packages/agent-runtime/src/security/shell/nodeWasm'
import type {
  SyncClient,
  ViewSubscription
} from '../../../../../packages/chat-ui/src/sync/syncClient'
import type { SandboxStatus } from '../../runtime/iosUnkernelExecDriver'
import type { IosSqliteDatabase } from '../iosSqlite'
import { NodeSqliteRpcHarness, deferred, type Deferred } from './support/iosSqliteHarness'

const STATE_FILE = 'ios-state.json'
const AGENT_ID_UNKNOWN = 'agent-never-seen-1'
const PROMPT_TEXT = 'look'
const FIRST_TEXT = '先查会话'
const SUMMARY = 'found-ok'
const RESULT_CONTRACT = {
  schema: {
    type: 'object',
    properties: { summary: { type: 'string' } },
    required: ['summary']
  },
  nudges: 0
} as const

const KEY_BASE64 = btoa('\0'.repeat(32))

const mocks = vi.hoisted(() => {
  const files = new Map<string, string>()
  const hosts: SessionHost[] = []
  const viewServers: ViewServer[] = []
  const subAgentManagers: SubAgentManager[] = []
  const taskRegistries: TaskRegistry[] = []

  const client = {
    realpath: vi.fn(async (path: string) => path),
    stat: vi.fn(async () => ({ exists: true, is_dir: false, size: 4 })),
    readdir: vi.fn(async () => []),
    readBytes: vi.fn(async () => ({ data: new TextEncoder().encode('text'), eof: true })),
    writeBytes: vi.fn(async () => undefined),
    rename: vi.fn(async () => undefined),
    remove: vi.fn(async () => undefined),
    listFiles: vi.fn(async () => ({ files: [] })),
    grep: vi.fn(async () => ({ matches: [] })),
    execSpawn: vi.fn(async () => ({
      output: (async function* () {
        yield* []
      })(),
      kill: vi.fn(async () => undefined),
      waitExit: vi.fn(async () => ({ exit_code: 0 }))
    }))
  }
  let status: SandboxStatus = { phase: 'idle' }
  const driver = {
    getStatus: vi.fn(() => ({ ...status })),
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

  const sshBackend = {
    listHosts: vi.fn(async () => ({
      sourceLabel: 'test ssh hosts',
      hosts: [],
      connectedAliases: []
    })),
    exec: vi.fn(async () => ({
      kind: 'result' as const,
      result: { stdout: '', stderr: '', exitCode: 0, timedOut: false }
    })),
    upload: vi.fn(async () => ({ ok: false as const, error: 'not implemented' })),
    download: vi.fn(async () => ({ ok: false as const, error: 'not implemented' })),
    disconnect: vi.fn(async () => ({ wasConnected: false, closed: [] })),
    onClose: vi.fn(async () => undefined)
  }

  const rpc = {
    open: vi.fn(),
    close: vi.fn(),
    exec: vi.fn(),
    run: vi.fn(),
    query: vi.fn(),
    exists: vi.fn(),
    delete: vi.fn(),
    reset: vi.fn(),
    getRedactionKey: vi.fn(async () => ({ keyBase64: KEY_BASE64 })),
    getProviderSecretsKey: vi.fn(async () => ({ keyBase64: KEY_BASE64 })),
    // ShuviXBackground 原生端口（native 模式下 registerPlugin 返回同一个 mock 插件对象）
    addListener: vi.fn(async () => ({ remove: vi.fn(async () => undefined) })),
    isAppActive: vi.fn(async () => ({ active: true })),
    requestNotificationPermission: vi.fn(async () => ({ granted: true })),
    dismissNotification: vi.fn(async () => ({})),
    dismissSessionNotifications: vi.fn(async () => ({})),
    setBusySessions: vi.fn(async () => ({})),
    setKeepAlive: vi.fn(async () => ({})),
    showNotification: vi.fn(async () => ({})),
    consumePendingOpenSession: vi.fn(async () => ({})),
    consumeRecoveryTargets: vi.fn(async () => ({ sessionIds: [] })),
    shouldAutoResume: vi.fn(async () => ({ allowed: false }))
  }

  return {
    files,
    hosts,
    viewServers,
    subAgentManagers,
    taskRegistries,
    client,
    driver,
    sshBackend,
    rpc,
    faux: undefined as unknown as FauxProviderHandle,
    reset() {
      files.clear()
      hosts.length = 0
      viewServers.length = 0
      subAgentManagers.length = 0
      taskRegistries.length = 0
      this.faux = fauxProvider({
        provider: 'faux',
        models: [{ id: 'faux-1', reasoning: true, contextWindow: 32_768 }]
      })
      for (const fn of Object.values(client)) fn.mockClear()
      for (const fn of Object.values(driver)) fn.mockClear()
      for (const fn of Object.values(sshBackend)) fn.mockClear()
      for (const fn of Object.values(rpc)) fn.mockClear()
      rpc.getRedactionKey.mockResolvedValue({ keyBase64: KEY_BASE64 })
      rpc.getProviderSecretsKey.mockResolvedValue({ keyBase64: KEY_BASE64 })
      rpc.addListener.mockImplementation(async () => ({ remove: vi.fn(async () => undefined) }))
      rpc.isAppActive.mockResolvedValue({ active: true })
      rpc.consumeRecoveryTargets.mockResolvedValue({ sessionIds: [] })
      rpc.shouldAutoResume.mockResolvedValue({ allowed: false })
    }
  }
})

vi.mock('@capacitor/core', () => ({
  Capacitor: { isNativePlatform: () => true },
  registerPlugin: () => mocks.rpc
}))

vi.mock('@earendil-works/pi-durable/storage/indexeddb', () => ({
  IndexedDbStorage: {
    open: vi.fn(async () => {
      throw new Error('native iOS tests must use SqliteStorage, not IndexedDbStorage')
    }),
    delete: vi.fn(async () => undefined)
  }
}))

vi.mock('../../runtime/iosUnkernelExecDriver', () => ({
  iosUnkernelExecDriver: mocks.driver
}))

vi.mock('../../runtime/iosSshBackend', () => ({
  createIosSshBackend: vi.fn(() => mocks.sshBackend),
  testIosSshCredentialConnection: vi.fn(async () => ({ success: false as const }))
}))

vi.mock('../iosNativeFs', () => ({
  readHostText: vi.fn(async (path: string) => mocks.files.get(path) ?? null),
  writeHostText: vi.fn(async (path: string, text: string) => {
    mocks.files.set(path, text)
  }),
  removeHostFile: vi.fn(async (path: string) => {
    mocks.files.delete(path)
  }),
  listHostDir: vi.fn(async (relPath = '') => {
    const normalized = relPath.replace(/^\/+|\/+$/g, '')
    const prefix = normalized ? `${normalized}/` : ''
    const seen = new Map<string, boolean>()
    for (const key of mocks.files.keys()) {
      if (!key.startsWith(prefix)) continue
      const rest = key.slice(prefix.length)
      if (!rest) continue
      const slash = rest.indexOf('/')
      if (slash < 0) {
        if (!seen.has(rest)) seen.set(rest, false)
      } else {
        seen.set(rest.slice(0, slash), true)
      }
    }
    return [...seen.entries()]
      .map(([name, isDirectory]) => ({ name, isDirectory }))
      .sort((a, b) => a.name.localeCompare(b.name))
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
      registry.mutable.setProvider(mocks.faux.provider)
      return registry
    }),
    createSessionHost: vi.fn((deps: Parameters<typeof actual.createSessionHost>[0]) => {
      const host = actual.createSessionHost(deps)
      mocks.hosts.push(host)
      return host
    }),
    createSubAgentManager: vi.fn((deps: Parameters<typeof actual.createSubAgentManager>[0]) => {
      const manager = actual.createSubAgentManager(deps)
      mocks.subAgentManagers.push(manager)
      return manager
    }),
    createTaskRegistry: vi.fn((options: Parameters<typeof actual.createTaskRegistry>[0]) => {
      const tasks = actual.createTaskRegistry(options)
      mocks.taskRegistries.push(tasks)
      return tasks
    }),
    createViewServer: vi.fn((deps: Parameters<typeof actual.createViewServer>[0]) => {
      const viewServer = actual.createViewServer(deps)
      mocks.viewServers.push(viewServer)
      return viewServer
    }),
    createHookRunner: vi.fn((options: Parameters<typeof actual.createHookRunner>[0]) =>
      actual.createHookRunner({
        ...options,
        listHooks: () =>
          options
            .listHooks()
            .filter(
              (entry) => entry.file.name !== 'auto-title' && entry.file.name !== 'auto-review'
            )
      })
    )
  }
})

interface Bridge {
  api: ShuviXAPI
  host: SessionHost
  manager: SubAgentManager
  viewServer: ViewServer
  tasks: TaskRegistry
}

interface TrackedSub {
  sub: ViewSubscription<AgentView>
  statuses: Array<{ status: string; code?: string }>
  deliveries: Array<'hydrate' | 'update'>
}

let harness: NodeSqliteRpcHarness
let appDb: IosSqliteDatabase
let currentFaux: FauxProviderHandle
const liveClients: SyncClient[] = []
const openGates: Deferred<void>[] = []
const cleanups: Array<() => void | Promise<void>> = []

async function newClient(api: ShuviXAPI, idPrefix?: string): Promise<SyncClient> {
  const { createSyncClient } = await import('../../../../../packages/chat-ui/src/sync/syncClient')
  const client = createSyncClient({
    channel: api.sync,
    ...(idPrefix ? { idPrefix } : {}),
    logger: { warn: () => undefined }
  })
  liveClients.push(client)
  return client
}

function trackSub(client: SyncClient, agentId: string): TrackedSub {
  const sub = client.acquire<AgentView>({ kind: 'agent', agentId })
  const statuses: Array<{ status: string; code?: string }> = [{ ...sub.state() }]
  const deliveries: Array<'hydrate' | 'update'> = []
  const off = sub.subscribe((event) => {
    if (event.kind === 'status') statuses.push({ ...event.state })
    else deliveries.push(event.delivery)
  })
  cleanups.push(() => {
    off()
    sub.release()
  })
  return { sub, statuses, deliveries }
}

async function until(check: () => boolean, message: string, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (check()) return
    if (Date.now() > deadline) throw new Error(`timeout: ${message}`)
    await new Promise((resolve) => setTimeout(resolve, 15))
  }
}

async function untilLiveStable(
  sub: ViewSubscription<AgentView>,
  message: string,
  timeoutMs = 5_000
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  let stable = 0
  for (;;) {
    if (sub.state().status === 'live' && sub.value() !== undefined) stable += 1
    else stable = 0
    if (stable >= 8) return
    if (Date.now() > deadline) {
      throw new Error(`${message}: timeout; last state=${JSON.stringify(sub.state())}`)
    }
    await new Promise((resolve) => setTimeout(resolve, 15))
  }
}

async function settle(): Promise<void> {
  for (let i = 0; i < 4; i++) {
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
}

function toolBlocks(view: AgentView | undefined, toolName: string): AssistantToolBlock[] {
  const out: AssistantToolBlock[] = []
  for (const message of view?.messages ?? []) {
    if (message.role !== 'assistant') continue
    for (const block of message.blocks) {
      if (block.type === 'tool' && block.toolName === toolName) out.push(block)
    }
  }
  return out
}

/** 视图同步本身的消息 / 工具块 / 运行态契约：工具结果已回填且非空（含 session 与结果契约 next）。 */
function expectSyncedTranscript(view: AgentView | undefined, rootSessionId: string): void {
  expect(view).toBeDefined()
  expect(view!.messages.some((m) => m.role === 'user' && m.content.includes(PROMPT_TEXT))).toBe(
    true
  )
  expect(view!.messages.some((m) => m.role === 'assistant' && m.content.includes(FIRST_TEXT))).toBe(
    true
  )
  const sessionBlocks = toolBlocks(view, 'session')
  expect(sessionBlocks.length).toBeGreaterThan(0)
  expect(
    sessionBlocks.some((b) => typeof b.result === 'string' && b.result.length > 0 && !b.isError)
  ).toBe(true)
  const nextBlocks = toolBlocks(view, 'next')
  expect(nextBlocks.length).toBeGreaterThan(0)
  expect(nextBlocks.some((b) => b.result !== undefined && !b.isError)).toBe(true)
  expect(view!.run.state).toBe('idle')
  expect(view!.live).toBeNull()
  expect(view!.sessionId).toBe(rootSessionId)
}

function twoStepResponses(): FauxResponseStep[] {
  return [
    fauxAssistantMessage(
      [
        fauxText(FIRST_TEXT),
        fauxToolCall('session', { action: 'list-sessions' }, { id: 'call-sess-1' })
      ],
      { stopReason: 'toolUse' }
    ),
    fauxAssistantMessage([fauxToolCall('next', { summary: SUMMARY }, { id: 'call-next-1' })], {
      stopReason: 'toolUse'
    })
  ]
}

function queueAgentScript(): void {
  currentFaux.appendResponses(twoStepResponses())
}

function agentIdOf(outcome: { agentId?: string }): string {
  if (!outcome.agentId) throw new Error('expected outcome.agentId')
  return outcome.agentId
}

function runAgent(bridge: Bridge, rootSessionId: string): Promise<RunTaskOutcome> {
  return bridge.manager.runTask({
    sessionId: rootSessionId,
    owner: { anchor: true },
    agentType: {
      name: 'coding',
      displayName: 'Coding',
      description: 'coding',
      tools: ['session'],
      systemPrompt: 'test'
    },
    prompt: PROMPT_TEXT,
    description: 'find X',
    resultContract: RESULT_CONTRACT
  })
}

function queuePlainAnswer(text: string): void {
  currentFaux.appendResponses([fauxAssistantMessage(text, { stopReason: 'stop' })])
}

async function seedNativeDefaults(db: IosSqliteDatabase): Promise<void> {
  for (const [key, value] of [
    ['general.defaultProvider', 'faux'],
    ['general.defaultModel', 'faux-1'],
    ['general.language', 'en'],
    ['provider.iosLegacyMigration.v1', 'done']
  ]) {
    await db.run('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)', key, value)
  }
  await db.run(
    `INSERT INTO providers (id, name, displayName, apiKey, baseUrl, apiProtocol, metadata, isBuiltin, isEnabled, sortOrder, createdAt, updatedAt, oauth)
     VALUES (?, ?, ?, '', '', 'openai-completions', '{}', 0, 1, 0, 1, 1, '')`,
    'faux',
    'faux',
    'Faux'
  )
  await db.run(
    `INSERT INTO provider_models (id, providerId, modelId, isEnabled, sortOrder, capabilities)
     VALUES (?, ?, ?, 1, 0, '{}')`,
    'faux:faux-1',
    'faux',
    'faux-1'
  )
}

async function createBridge(): Promise<Bridge> {
  const { createIosWindowApi } = await import('../iosApiBridge')
  const api = (await createIosWindowApi()) as unknown as ShuviXAPI
  return {
    api,
    host: mocks.hosts.at(-1)!,
    manager: mocks.subAgentManagers.at(-1)!,
    viewServer: mocks.viewServers.at(-1)!,
    tasks: mocks.taskRegistries.at(-1)!
  }
}

async function openRoot(bridge: Bridge): Promise<string> {
  const { id } = await bridge.api.session.create({ title: 'New Chat' })
  const session = await bridge.host.open(id)
  if (session.lock === undefined) await session.createAgent()
  return id
}

function installNodeBackend(current: NodeSqliteRpcHarness): void {
  mocks.rpc.open.mockImplementation((options) => current.open(options))
  mocks.rpc.close.mockImplementation((options) => current.close(options))
  mocks.rpc.exec.mockImplementation((options) => current.exec(options))
  mocks.rpc.run.mockImplementation((options) => current.run(options))
  mocks.rpc.query.mockImplementation((options) => current.query(options))
  mocks.rpc.exists.mockImplementation((options) => current.exists(options))
  mocks.rpc.delete.mockImplementation((options) => current.delete(options))
  mocks.rpc.reset.mockImplementation(async () => undefined)
}

beforeEach(async () => {
  vi.resetModules()
  mocks.reset()
  currentFaux = mocks.faux
  harness = await NodeSqliteRpcHarness.create()
  installNodeBackend(harness)
  const { openIosAppDatabase } = await import('../iosAppDatabase')
  appDb = await openIosAppDatabase()
  await seedNativeDefaults(appDb)
  mocks.files.set(STATE_FILE, JSON.stringify({ sessions: [], aclEntries: [] }))

  const { iosShellParser } = await import('../iosShellParser')
  vi.spyOn(iosShellParser, 'ensureReady').mockResolvedValue(undefined)

  const { initShellParser } = await import('@shuvix/agent-runtime')
  await initShellParser(loadShellParserWasmFromNodeModules())
})

afterEach(async () => {
  // 严格按序清理：释放 gate → 退订 / dispose client → viewServers.dispose → hosts.closeAll → 关库 → harness
  for (const gate of openGates.splice(0)) gate.resolve()
  for (const fn of cleanups.splice(0).reverse()) await fn()
  for (const client of liveClients.splice(0)) {
    try {
      client.dispose()
    } catch {
      // ignore cleanup error
    }
  }
  for (const viewServer of mocks.viewServers.splice(0)) {
    await viewServer.dispose().catch(() => undefined)
  }
  for (const host of mocks.hosts.splice(0)) {
    await host.closeAll().catch(() => undefined)
  }
  await appDb?.close().catch(() => undefined)
  await harness?.dispose()
  vi.restoreAllMocks()
})

describe('iOS agent-view 同步（createIosWindowApi + api.sync 真实接线）', () => {
  it('IOS-AVS-01：runTask 完成后按 taskId 订阅 shuvix.agent-view 得到落盘消息、已回填工具块与 idle 运行态', async () => {
    const bridge = await createBridge()
    const rootSessionId = await openRoot(bridge)
    queueAgentScript()
    const outcome = await runAgent(bridge, rootSessionId)
    const agentId = outcome.agentId!
    expect(agentId, JSON.stringify(outcome)).toBeTruthy()
    const task = bridge.tasks.get(agentId)
    expect(task).toMatchObject({ taskId: agentId, kind: 'agent' })

    const client = await newClient(bridge.api)
    const { sub, statuses } = trackSub(client, agentId)
    await until(() => sub.state().status === 'live', 'agent view live')
    expect(sub.state()).toEqual({ status: 'live' })
    expect(statuses.some((s) => s.status === 'error')).toBe(false)
    const v = sub.value()!
    expect(v.agentId).toBe(agentId)
    expect(v.sessionId).toBe(rootSessionId)
    expect(v.conversationId).toBe(bridge.manager.locate(agentId)!.conversationId)
    expectSyncedTranscript(v, rootSessionId)
  }, 20_000)

  it('IOS-AVS-02：跨宿主重建前未索引得 not_found，open 根会话触发 indexSession 后可重新订阅', async () => {
    const bridgeA = await createBridge()
    const rootSessionId = await openRoot(bridgeA)
    queueAgentScript()
    const outcome = await runAgent(bridgeA, rootSessionId)
    const agentId = outcome.agentId!
    const locatedA = bridgeA.manager.locate(agentId)
    expect(locatedA).toBeDefined()
    await bridgeA.host.closeAll()

    const bridgeB = await createBridge()
    expect(bridgeB.manager.locate(agentId)).toBeUndefined()

    const clientB = await newClient(bridgeB.api)
    const failed = trackSub(clientB, agentId)
    await until(() => failed.sub.state().status === 'error', 'unindexed agent error')
    expect(failed.sub.state()).toEqual({ status: 'error', code: SYNC_NOT_FOUND })
    failed.sub.release()

    await bridgeB.host.open(rootSessionId)
    expect(bridgeB.manager.locate(agentId)).toEqual(locatedA)

    const freshClientB = await newClient(bridgeB.api)
    const live = trackSub(freshClientB, agentId)
    await until(() => live.sub.state().status === 'live', 'reindexed agent live')
    expectSyncedTranscript(live.sub.value(), rootSessionId)
  }, 20_000)

  it('IOS-AVS-03：运行中 busy 即 live 推流，gate 放行后 session/next 结果回填并转 idle', async () => {
    const bridge = await createBridge()
    const rootSessionId = await openRoot(bridge)

    const gate = deferred<void>()
    openGates.push(gate)
    let gateEntered = false
    const firstStep: FauxResponseStep = async (_ctx, options) => {
      gateEntered = true
      if (options?.signal) {
        await Promise.race([
          gate.promise,
          new Promise<void>((resolve) =>
            options.signal!.addEventListener('abort', () => resolve(), { once: true })
          )
        ])
      } else {
        await gate.promise
      }
      return fauxAssistantMessage(
        [
          fauxText(FIRST_TEXT),
          fauxToolCall('session', { action: 'list-sessions' }, { id: 'call-sess-1' })
        ],
        { stopReason: 'toolUse' }
      )
    }
    currentFaux.appendResponses([
      firstStep,
      fauxAssistantMessage([fauxToolCall('next', { summary: SUMMARY }, { id: 'call-next-1' })], {
        stopReason: 'toolUse'
      })
    ])

    let registeredAgentId: string | undefined
    const offEvent = bridge.api.agent.onEvent((event) => {
      const e = event as { type?: string; sessionId?: string; parentSessionId?: string }
      if (e.type === 'sub_session_register' && e.parentSessionId === rootSessionId && e.sessionId) {
        registeredAgentId = e.sessionId
      }
    })
    cleanups.push(() => offEvent())

    const taskPromise = runAgent(bridge, rootSessionId)
    await until(() => registeredAgentId !== undefined, 'sub_session_register broadcast')
    await until(() => gateEntered, 'first faux request entered gate')
    const agentId = registeredAgentId!

    const client = await newClient(bridge.api)
    const tracked = trackSub(client, agentId)
    await until(() => tracked.sub.state().status === 'live', 'live while agent busy')
    expect(tracked.sub.value()?.run.state).toBe('busy')

    const firstLiveIndex = tracked.statuses.findIndex((s) => s.status === 'live')
    expect(firstLiveIndex).toBeGreaterThanOrEqual(0)

    gate.resolve()
    await taskPromise

    await until(() => {
      const v = tracked.sub.value()
      return (
        v?.run.state === 'idle' &&
        toolBlocks(v, 'session').some((b) => b.result !== undefined) &&
        toolBlocks(v, 'next').some((b) => b.result !== undefined)
      )
    }, 'session and next results backfilled after gate release')
    expect(tracked.statuses.slice(firstLiveIndex).every((s) => s.status === 'live')).toBe(true)
    expect(tracked.deliveries).toContain('update')
  }, 20_000)

  it('IOS-AVS-04：已知 agent 在时订阅未知 agentId 得 SYNC_NOT_FOUND 且不重试、不残留根会话钉住', async () => {
    const bridge = await createBridge()
    const rootSessionId = await openRoot(bridge)
    queueAgentScript()
    const outcome = await runAgent(bridge, rootSessionId)
    const knownAgentId = outcome.agentId!

    const sendSpy = vi.spyOn(bridge.api.sync, 'send')
    const countHellos = (): number =>
      sendSpy.mock.calls.filter(([, frame]) => {
        const t = (frame as { t?: unknown } | null)?.t
        return t === 'hello'
      }).length

    const client = await newClient(bridge.api)
    const known = trackSub(client, knownAgentId)
    await until(() => known.sub.state().status === 'live', 'known agent live')
    expect(bridge.viewServer.hasSubscribers(rootSessionId)).toBe(true)
    const hellosBeforeUnknown = countHellos()

    const unknown = trackSub(client, AGENT_ID_UNKNOWN)
    await until(() => unknown.sub.state().status === 'error', 'unknown agent error')
    expect(unknown.sub.state()).toEqual({ status: 'error', code: SYNC_NOT_FOUND })
    expect(unknown.sub.value()).toBeUndefined()

    await settle()
    await new Promise((resolve) => setTimeout(resolve, 80))
    expect(unknown.sub.state()).toEqual({ status: 'error', code: SYNC_NOT_FOUND })
    expect(unknown.sub.value()).toBeUndefined()
    // 未知 agent 的失败不会新建链路重试：hello 帧数与订阅前一致
    expect(countHellos()).toBe(hellosBeforeUnknown)
    unknown.sub.release()

    known.sub.release()
    await until(
      () => !bridge.viewServer.hasSubscribers(rootSessionId),
      'no residual pin after releasing subscriptions'
    )
  }, 20_000)

  it('IOS-AVS-05：索引在但根会话 close(remove) 后，订阅经 peek 重开根会话并 live，释放后松钉', async () => {
    const bridge = await createBridge()
    const rootSessionId = await openRoot(bridge)
    queueAgentScript()
    const outcome = await runAgent(bridge, rootSessionId)
    const agentId = outcome.agentId!

    await bridge.host.close(rootSessionId)
    expect(bridge.host.get(rootSessionId)).toBeUndefined()
    expect(bridge.manager.locate(agentId)).toBeDefined()
    expect(bridge.viewServer.hasSubscribers(rootSessionId)).toBe(false)

    const client = await newClient(bridge.api)
    const { sub } = trackSub(client, agentId)
    await until(() => sub.state().status === 'live', 'live after peek reopens root session')
    expect(sub.state()).toEqual({ status: 'live' })
    expectSyncedTranscript(sub.value(), rootSessionId)
    expect(bridge.host.get(rootSessionId)).toBeDefined()
    expect(bridge.viewServer.hasSubscribers(rootSessionId)).toBe(true)

    sub.release()
    await until(
      () => !bridge.viewServer.hasSubscribers(rootSessionId),
      'unpin root session after sub release'
    )
  }, 20_000)

  it('IOS-AVS-06：live 后 close 根会话保留最后值且不 error/unavailable；重开并 continueTask 收到新消息', async () => {
    const bridge = await createBridge()
    const rootSessionId = await openRoot(bridge)
    queueAgentScript()
    const outcome = await runAgent(bridge, rootSessionId)
    const agentId = outcome.agentId!

    const client = await newClient(bridge.api)
    const { sub } = trackSub(client, agentId)
    await until(() => sub.state().status === 'live', 'initial live')
    const baselineCount = sub.value()!.messages.length
    expectSyncedTranscript(sub.value(), rootSessionId)

    await bridge.host.close(rootSessionId)
    await settle()
    expect(sub.state().status).not.toBe('error')
    expect(sub.state().status).not.toBe('unavailable')
    expect(sub.value()?.messages.length).toBeGreaterThanOrEqual(baselineCount)

    await bridge.host.open(rootSessionId)
    await until(() => sub.state().status === 'live' && sub.value() !== undefined, 'reopened live')

    const followUpUser = '继续追问标记-avs06'
    const followUpAnswer = '继续完成-avs06'
    queuePlainAnswer(followUpAnswer)
    await bridge.manager.continueTask({ subSessionId: agentId, text: followUpUser })
    await until(() => {
      const messages = sub.value()?.messages ?? []
      return (
        messages.some((m) => m.role === 'user' && m.content.includes(followUpUser)) &&
        messages.some((m) => m.role === 'assistant' && m.content.includes(followUpAnswer))
      )
    }, 'follow-up user and assistant texts appear on reopened subscription')
  }, 20_000)

  it('IOS-AVS-07：live 后 api.session.delete 使视图 unavailable 且 value 清空、索引清除；重订得 SYNC_NOT_FOUND', async () => {
    const bridge = await createBridge()
    const rootSessionId = await openRoot(bridge)
    queueAgentScript()
    const outcome = await runAgent(bridge, rootSessionId)
    const agentId = outcome.agentId!

    const client = await newClient(bridge.api)
    const { sub } = trackSub(client, agentId)
    await until(() => sub.state().status === 'live', 'initial live')

    await bridge.api.session.delete(rootSessionId)
    await until(() => sub.state().status === 'unavailable', 'agent view unavailable after delete')
    expect(sub.value()).toBeUndefined()
    expect(bridge.manager.locate(agentId)).toBeUndefined()

    sub.release()
    await settle()

    const reacquired = trackSub(client, agentId)
    await until(
      () => reacquired.sub.state().status === 'error',
      'reacquire after delete errors with not_found'
    )
    expect(reacquired.sub.state()).toEqual({ status: 'error', code: SYNC_NOT_FOUND })
    expect(reacquired.sub.value()).toBeUndefined()
  }, 20_000)

  it('IOS-AVS-08：peek 暂回 undefined 注入故障 → 订阅 not_found 且不残留钉住；恢复后新 acquire 能 live', async () => {
    const bridge = await createBridge()
    const rootSessionId = await openRoot(bridge)
    queueAgentScript()
    const outcome = await runAgent(bridge, rootSessionId)
    const agentId = outcome.agentId!
    expect(bridge.manager.locate(agentId)).toBeDefined()

    const peekSpy = vi.spyOn(bridge.host, 'peek').mockResolvedValueOnce(undefined)
    const client = await newClient(bridge.api)
    const failed = trackSub(client, agentId)
    await until(() => failed.sub.state().status === 'error', 'fault-injected peek not_found')
    expect(failed.sub.state()).toEqual({ status: 'error', code: SYNC_NOT_FOUND })
    expect(peekSpy).toHaveBeenCalledWith(rootSessionId)

    failed.sub.release()
    await settle()
    await until(
      () => !bridge.viewServer.hasSubscribers(rootSessionId),
      'no residual pin after failed activation'
    )
    expect(!failed.statuses.some((s) => s.status === 'live')).toBe(true)

    const recoveredClient = await newClient(bridge.api)
    const live = trackSub(recoveredClient, agentId)
    await until(() => live.sub.state().status === 'live', 'live after peek recovers')
    expectSyncedTranscript(live.sub.value(), rootSessionId)
  }, 20_000)

  it('IOS-AVS-09：两个独立 syncClient 共享同一 api.sync 订阅同一 agent：值一致、都收增量、独立释放', async () => {
    const bridge = await createBridge()
    const rootSessionId = await openRoot(bridge)
    queueAgentScript()
    const outcome = await runAgent(bridge, rootSessionId)
    const agentId = outcome.agentId!

    const clientA = await newClient(bridge.api, 'avs09-a')
    const clientB = await newClient(bridge.api, 'avs09-b')
    const subA = trackSub(clientA, agentId).sub
    const subB = trackSub(clientB, agentId).sub

    await until(() => subA.state().status === 'live' && subB.state().status === 'live', 'both live')
    expect(subA.value()).toEqual(subB.value())
    expect(bridge.viewServer.hasSubscribers(rootSessionId)).toBe(true)

    const userText = '两个客户端同时追问-avs09'
    const answerText = '两个客户端都收到了-avs09'
    queuePlainAnswer(answerText)
    await bridge.manager.continueTask({ subSessionId: agentId, text: userText })
    await until(() => {
      const aHas = subA
        .value()
        ?.messages.some((m) => m.role === 'assistant' && m.content.includes(answerText))
      const bHas = subB
        .value()
        ?.messages.some((m) => m.role === 'assistant' && m.content.includes(answerText))
      return aHas === true && bHas === true
    }, 'both clients receive continued messages')
    expect(subA.value()).toEqual(subB.value())

    subA.release()
    await settle()
    expect(subB.state().status).toBe('live')
    expect(bridge.viewServer.hasSubscribers(rootSessionId)).toBe(true)

    subB.release()
    await until(
      () => !bridge.viewServer.hasSubscribers(rootSessionId),
      'pin released after both clients release'
    )
  }, 20_000)

  it('IOS-AVS-10：client.resetAll() 换链路后原 sub 重新 live 且历史完整，后续增量可达、释放只松一份钉住', async () => {
    const bridge = await createBridge()
    const rootSessionId = await openRoot(bridge)
    queueAgentScript()
    const outcome = await runAgent(bridge, rootSessionId)
    const agentId = outcome.agentId!

    const client = await newClient(bridge.api, 'avs10')
    const { sub } = trackSub(client, agentId)
    await until(() => sub.state().status === 'live', 'initial live before resetAll')
    const baseline = sub.value()!
    expectSyncedTranscript(baseline, rootSessionId)

    client.resetAll()
    await untilLiveStable(sub, 'live again after resetAll')
    expect(sub.value()!.messages.length).toBeGreaterThanOrEqual(baseline.messages.length)
    expectSyncedTranscript(sub.value(), rootSessionId)
    expect(bridge.viewServer.hasSubscribers(rootSessionId)).toBe(true)

    const userText = '换链路后追问-avs10'
    const answerText = '换链路后回复-avs10'
    queuePlainAnswer(answerText)
    await bridge.manager.continueTask({ subSessionId: agentId, text: userText })
    await until(
      () =>
        sub
          .value()
          ?.messages.some((m) => m.role === 'assistant' && m.content.includes(answerText)) === true,
      'continued update after resetAll'
    )

    sub.release()
    await until(
      () => !bridge.viewServer.hasSubscribers(rootSessionId),
      'only one shared pin; released with last sub'
    )
  }, 20_000)

  /** 回归：iOS 使用共享 SessionTool（BaseTool），`session` 工具结果经 durable output 回填且非空。 */
  it('IOS-AVS-11（session 工具结果）：共享 SessionTool 经 output 回填，AgentView 中 session 块 result 非空', async () => {
    const bridge = await createBridge()
    const rootSessionId = await openRoot(bridge)
    queueAgentScript()
    const outcome = await runAgent(bridge, rootSessionId)
    const agentId = outcome.agentId!

    const client = await newClient(bridge.api)
    const { sub } = trackSub(client, agentId)
    await untilLiveStable(sub, 'agent live for session result repro')
    const blocks = toolBlocks(sub.value(), 'session')
    expect(blocks.length).toBeGreaterThan(0)
    expect(
      blocks.some((b) => typeof b.result === 'string' && b.result.length > 0),
      `expected non-empty session tool result, got ${JSON.stringify(blocks)}`
    ).toBe(true)
  }, 20_000)

  /** 回归：iOS toolHost 必须把 `extraTools` 装进 `AgentToolSet.extraTools`，让结果契约 `next` 正常收尾。 */
  it('IOS-AVS-12（resultContract extraTools）：resolveAgentTools 透传 extraTools，next 工具收尾并产出 structured', async () => {
    const bridge = await createBridge()
    const rootSessionId = await openRoot(bridge)
    queueAgentScript()
    const outcome = await runAgent(bridge, rootSessionId)
    expect(outcome.error, JSON.stringify(outcome)).toBeUndefined()
    expect(outcome.structured).toEqual({ summary: SUMMARY })
    expect(currentFaux.state.callCount).toBe(2)
    expect(currentFaux.getPendingResponseCount()).toBe(0)

    const client = await newClient(bridge.api)
    const { sub } = trackSub(client, agentIdOf(outcome))
    await untilLiveStable(sub, 'agent live for next tool repro')
    const nextBlocks = toolBlocks(sub.value(), 'next')
    expect(nextBlocks.length).toBeGreaterThan(0)
    expect(nextBlocks.some((b) => b.result !== undefined && !b.isError)).toBe(true)
  }, 20_000)
})
