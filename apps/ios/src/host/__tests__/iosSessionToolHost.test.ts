/**
 * iOS `session` 工具真实接线测试：共享 `SessionTool` + `createIosSessionToolHost` 端口装配在真实
 * `createIosWindowApi()` 上（native 模式、Node SQLite RPC 真库、faux 模型、过滤内置 auto-title/auto-review）。
 *
 * 驱动接缝：
 *   - A（主）：`sessionDeps.toolHost.buildBuiltinTools({ sessionId, sandboxed: true })` 取出经
 *     `wrapIosTool` 包装的 `session` 工具，用 `invokeTool` 调用（`result.content` 为 durable `output` 文本）。
 *   - B（至少一条真实回合）：`DurableSession.submitUser` 走完整 durable 结算管线后读转写与目录标题。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ToolRegistration } from '@earendil-works/pi-durable'
import type { FauxProviderHandle } from '@earendil-works/pi-ai'
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai'
import type {
  SecurityContext,
  SessionHost,
  SessionHostDeps,
  ViewServer
} from '@shuvix/agent-runtime'
import { invokeTool, resultText } from '@shuvix/agent-runtime/tools/testing/invokeTool'
import type { SandboxStatus } from '../../runtime/iosUnkernelExecDriver'
import type { IosSqliteDatabase } from '../iosSqlite'
import type { IosSessionToolHostDeps } from '../iosSessionToolHost'
import { NodeSqliteRpcHarness, deferred, type Deferred } from './support/iosSqliteHarness'

const STATE_FILE = 'ios-state.json'
const KEY_BASE64 = btoa('\0'.repeat(32))
const ALL_12_ACTIONS = [
  'set-title',
  'create-sub-session',
  'prompt-session',
  'wait-for-sessions',
  'wait-for-next-turn',
  'list-sessions',
  'read-session',
  'stop-session',
  'answer-session',
  'steer-session',
  'inspect-session',
  'move-session'
]

const mocks = vi.hoisted(() => {
  const files = new Map<string, string>()
  const hosts: SessionHost[] = []
  const viewServers: ViewServer[] = []
  const sessionDeps: SessionHostDeps[] = []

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
    sessionDeps,
    client,
    driver,
    sshBackend,
    rpc,
    faux: undefined as unknown as FauxProviderHandle,
    reset() {
      files.clear()
      hosts.length = 0
      viewServers.length = 0
      sessionDeps.length = 0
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
      mocks.sessionDeps.push(deps)
      const host = actual.createSessionHost(deps)
      mocks.hosts.push(host)
      return host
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
  viewServer: ViewServer
  sessionDeps: SessionHostDeps
}

let harness: NodeSqliteRpcHarness
let appDb: IosSqliteDatabase
let currentFaux: FauxProviderHandle
const openGates: Deferred<void>[] = []
const cleanups: Array<() => void | Promise<void>> = []

function localToday(): string {
  const d = new Date()
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

async function until(
  check: () => boolean | Promise<boolean>,
  message: string,
  timeoutMs = 5_000
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (await check()) return
    if (Date.now() > deadline) throw new Error(`timeout: ${message}`)
    await new Promise((resolve) => setTimeout(resolve, 15))
  }
}

async function settle(): Promise<void> {
  for (let i = 0; i < 3; i++) await new Promise((resolve) => setTimeout(resolve, 0))
}

async function invokeSession(
  tool: ToolRegistration,
  args: Record<string, unknown>,
  options: { taskId?: number; callId?: string } = {}
): Promise<{ result: Awaited<ReturnType<typeof invokeTool>>['result']; text: string }> {
  const out = await invokeTool(tool, args as never, options)
  return { result: out.result, text: resultText(out.result) }
}

async function getSessionTool(bridge: Bridge, sessionId: string): Promise<ToolRegistration> {
  const tools = await bridge.sessionDeps.toolHost.buildBuiltinTools({
    sessionId,
    sandboxed: true
  })
  const tool = tools.find((t) => t.name === 'session')
  if (!tool) throw new Error('session tool missing from buildBuiltinTools')
  return tool
}

async function createBridge(): Promise<Bridge> {
  const { createIosWindowApi } = await import('../iosApiBridge')
  const api = (await createIosWindowApi()) as unknown as ShuviXAPI
  return {
    api,
    host: mocks.hosts.at(-1)!,
    viewServer: mocks.viewServers.at(-1)!,
    sessionDeps: mocks.sessionDeps.at(-1)!
  }
}

async function openRoot(
  bridge: Bridge,
  opts: { title?: string; projectId?: string } = {}
): Promise<string> {
  const row = await bridge.api.session.create({
    title: opts.title ?? 'New Chat',
    ...(opts.projectId ? { projectId: opts.projectId } : {})
  })
  const ds = await bridge.host.open(row.id)
  if (ds.lock === undefined) await ds.createAgent()
  return row.id
}

async function createSubViaTool(
  bridge: Bridge,
  rootId: string,
  args: Record<string, unknown>
): Promise<{ childId: string; text: string; details: unknown; isError?: boolean }> {
  const tool = await getSessionTool(bridge, rootId)
  const { result, text } = await invokeSession(tool, { action: 'create-sub-session', ...args })
  const match = /<session id="([^"]+)"/.exec(text)
  const childId = match?.[1] ?? ''
  return { childId, text, details: result.details, isError: result.isError }
}

function userMessageCount(view: { messages: Array<{ role: string }> }): number {
  return view.messages.filter((m) => m.role === 'user').length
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

function seedUserPolicy(fileName: string, content: string): void {
  mocks.files.set(`policies/${fileName}`, content)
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
  await initShellParser(await loadWasm())
})

async function loadWasm(): Promise<
  Parameters<(typeof import('@shuvix/agent-runtime'))['initShellParser']>[0]
> {
  const { loadShellParserWasmFromNodeModules } =
    await import('../../../../../packages/agent-runtime/src/security/shell/nodeWasm')
  return loadShellParserWasmFromNodeModules()
}

afterEach(async () => {
  // 先放 gate、清理挂起输入与计时器，再 dispose viewServer、closeAll host、关库与 harness
  for (const gate of openGates.splice(0)) gate.resolve()
  for (const fn of cleanups.splice(0).reverse()) {
    await fn()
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

describe('iOS session 工具（共享 SessionTool + createIosSessionToolHost）', () => {
  it('IOS-ST-01：接缝 A 实例契约与 12 action schema；接缝 B 真实根回合 set-title 结果非空且标题更新', async () => {
    const { SessionTool, SESSION_DESCRIPTION, SessionParamsSchema } =
      await import('@shuvix/agent-runtime')
    const bridge = await createBridge()
    const rootId = await openRoot(bridge)

    const tool = await getSessionTool(bridge, rootId)
    expect(tool).toBeInstanceOf(SessionTool)
    expect(tool.replay).toBe('safe')
    expect(tool.description).toBe(SESSION_DESCRIPTION)
    expect(tool.parameters).toBe(SessionParamsSchema)
    const schema = tool.parameters as unknown as {
      properties: { action: { enum: string[] } }
    }
    expect(schema.properties.action.enum).toHaveLength(12)
    for (const action of ALL_12_ACTIONS) expect(schema.properties.action.enum).toContain(action)

    // 接缝 B：真实根回合（faux 调 session set-title → 普通文本收尾）
    currentFaux.appendResponses([
      fauxAssistantMessage(
        [
          fauxToolCall(
            'session',
            { action: 'set-title', title: '真实管线标题' },
            { id: 'call-title-1' }
          )
        ],
        { stopReason: 'toolUse' }
      ),
      fauxAssistantMessage('标题已改好', { stopReason: 'stop' })
    ])
    const rootDs = bridge.host.get(rootId)!
    const outcome = await rootDs.submitUser('帮我把会话标题改掉')
    expect(outcome.error).toBeUndefined()

    const view = await rootDs.viewSnapshot()
    const toolBlock = view.messages
      .filter((m) => m.role === 'assistant')
      .flatMap((m) => (m.role === 'assistant' ? m.blocks : []))
      .find((b) => b.type === 'tool' && b.toolCallId === 'call-title-1')
    expect(toolBlock).toBeDefined()
    expect(toolBlock!.type).toBe('tool')
    if (toolBlock!.type === 'tool') {
      expect(typeof toolBlock!.result).toBe('string')
      expect(toolBlock!.result).toContain('Session title set to "真实管线标题".')
      expect(toolBlock!.isError).not.toBe(true)
    }
    expect((await bridge.api.session.getById(rootId))?.title).toBe('真实管线标题')
  }, 20_000)

  it('IOS-ST-02：set-title 只改调用方与共享校验文案（忽略 session_id、空标题、61 字拒绝）', async () => {
    const bridge = await createBridge()
    const rootId = await openRoot(bridge, { title: 'RootTitle' })
    const otherRow = await bridge.api.session.create({ title: 'OtherTitle' })
    const otherId = otherRow.id
    const tool = await getSessionTool(bridge, rootId)

    const ok = await invokeSession(
      tool,
      { action: 'set-title', title: '  新标题  ', session_id: otherId },
      { taskId: 101 }
    )
    expect(ok.result.isError).not.toBe(true)
    expect(ok.text).toContain('Session title set to "新标题".')
    expect((await bridge.api.session.getById(rootId))?.title).toBe('新标题')
    expect((await bridge.api.session.getById(otherId))?.title).toBe('OtherTitle')

    const empty = await invokeSession(tool, { action: 'set-title', title: '   ' }, { taskId: 102 })
    expect(empty.result.isError).toBe(true)
    expect(empty.text).toBe('Pass the new title in `title` (a non-empty string).')

    const longTitle = 'x'.repeat(61)
    const tooLong = await invokeSession(
      tool,
      { action: 'set-title', title: longTitle },
      { taskId: 103 }
    )
    expect(tooLong.result.isError).toBe(true)
    expect(tooLong.text).toBe(
      'Title is 61 characters — keep it at most 60. Shorten it and call again.'
    )
    expect((await bridge.api.session.getById(rootId))?.title).toBe('新标题')
  }, 20_000)

  it('IOS-ST-03：create-sub-session 只建不发；prompt-session 后台回执不阻塞挂 gate 的轮次', async () => {
    const bridge = await createBridge()
    const rootId = await openRoot(bridge)

    const created = await createSubViaTool(bridge, rootId, {
      title: '子A',
      message: '别发我',
      agent_profile: 'coding'
    })
    expect(created.isError).not.toBe(true)
    expect(created.childId).toBeTruthy()
    expect(created.text).toContain('status="created"')
    expect(created.text).toContain(
      'Nothing was sent to it: "create-sub-session" does not take `message`.'
    )
    expect((created.details as { background?: boolean } | undefined)?.background).toBeUndefined()

    const childRow = await bridge.api.session.getById(created.childId)
    expect(childRow?.parentId).toBe(rootId)
    const childDs = await bridge.host.open(created.childId)
    expect(userMessageCount(await childDs.viewSnapshot())).toBe(0)

    const gate = deferred<void>()
    openGates.push(gate)
    let gateEntered = false
    currentFaux.appendResponses([
      async (_ctx, options) => {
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
        return fauxAssistantMessage('child done text', { stopReason: 'stop' })
      }
    ])

    const requestId = `subsession:${rootId}:9001`
    const tool = await getSessionTool(bridge, rootId)
    const { result, text } = await invokeSession(
      tool,
      { action: 'prompt-session', session_id: created.childId, message: '开始干活' },
      { taskId: 9001 }
    )

    // 确认窗（50ms）后 gate 未放行即返回回执
    expect(gateEntered).toBe(true)
    expect(result.isError).not.toBe(true)
    expect(result.details).toEqual({ type: 'session', background: true })
    expect(text).toContain('status="running"')
    expect(text).toContain('Started in the background.')
    expect(await childDs.requestState(requestId)).toBe('pending')
    expect(userMessageCount(await childDs.viewSnapshot())).toBe(1)

    gate.resolve()
    await until(async () => {
      return (
        (await childDs.requestState(requestId)) === 'settled' &&
        ((await childDs.lastAnswer())?.text.includes('child done text') ?? false)
      )
    }, 'child turn settled with answer')
    expect((await childDs.lastAnswer())?.text).toContain('child done text')
  }, 20_000)

  it('IOS-ST-04：prompt-session 相同 taskId 幂等：轮次落定后重发走 finished 且不再写消息', async () => {
    const bridge = await createBridge()
    const rootId = await openRoot(bridge)
    const { childId } = await createSubViaTool(bridge, rootId, { title: '幂等子会话' })
    const childDs = await bridge.host.open(childId)

    currentFaux.appendResponses([fauxAssistantMessage('第一轮幂等答复', { stopReason: 'stop' })])
    const requestId = `subsession:${rootId}:9001`
    const tool = await getSessionTool(bridge, rootId)
    const first = await invokeSession(
      tool,
      { action: 'prompt-session', session_id: childId, message: '第一次发送' },
      { taskId: 9001 }
    )
    expect(first.result.isError).not.toBe(true)
    expect(first.text).toContain('Started in the background.')

    await until(
      async () => (await childDs.requestState(requestId)) === 'settled',
      'first request settled'
    )
    expect((await childDs.lastAnswer())?.text).toContain('第一轮幂等答复')
    const countBefore = userMessageCount(await childDs.viewSnapshot())

    const second = await invokeSession(
      tool,
      { action: 'prompt-session', session_id: childId, message: '重复发送不应再进会话' },
      { taskId: 9001 }
    )
    expect(second.result.isError).not.toBe(true)
    expect(second.text).toContain('nothing was sent again')
    expect(
      (second.result.details as { background?: boolean } | undefined)?.background
    ).toBeUndefined()
    expect(userMessageCount(await childDs.viewSnapshot())).toBe(countBefore)
  }, 20_000)

  it('IOS-ST-05：busy 时新 taskId prompt-session 被拒；空闲时 steer-session 被拒', async () => {
    const bridge = await createBridge()
    const rootId = await openRoot(bridge)
    const { childId } = await createSubViaTool(bridge, rootId, { title: '忙碌子会话' })
    const childDs = await bridge.host.open(childId)
    const tool = await getSessionTool(bridge, rootId)

    const gate = deferred<void>()
    openGates.push(gate)
    currentFaux.appendResponses([
      async (_ctx, options) => {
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
        return fauxAssistantMessage('busy turn finished', { stopReason: 'stop' })
      }
    ])
    const first = await invokeSession(
      tool,
      { action: 'prompt-session', session_id: childId, message: '第一条任务' },
      { taskId: 9101 }
    )
    expect(first.text).toContain('status="running"')
    await until(() => childDs.isBusy(), 'child busy before second prompt')
    const countWhileBusy = userMessageCount(await childDs.viewSnapshot())

    const busyRejected = await invokeSession(
      tool,
      { action: 'prompt-session', session_id: childId, message: '忙时第二条' },
      { taskId: 9102 }
    )
    expect(busyRejected.result.isError).toBe(true)
    expect(busyRejected.text).toContain('is running. Send again when it is idle.')
    expect(userMessageCount(await childDs.viewSnapshot())).toBe(countWhileBusy)

    gate.resolve()
    await until(
      async () => (await childDs.requestState(`subsession:${rootId}:9101`)) === 'settled',
      'first turn settled so child idle'
    )

    const steerIdle = await invokeSession(
      tool,
      { action: 'steer-session', session_id: childId, message: '空闲插话' },
      { taskId: 9103 }
    )
    expect(steerIdle.result.isError).toBe(true)
    expect(steerIdle.text).toContain('is not running a turn you can steer.')
  }, 20_000)

  it('IOS-ST-06：answer-session 共享挑选/应答校验与正向 choice 应答、清空后不再等待', async () => {
    const bridge = await createBridge()
    const rootId = await openRoot(bridge)
    const { childId } = await createSubViaTool(bridge, rootId, { title: '提问子会话' })
    const childDs = await bridge.host.open(childId)
    const tool = await getSessionTool(bridge, rootId)

    childDs.attend()
    const inputPromise = childDs.requestUserInput({
      id: 'ask-color-1',
      kind: 'choice',
      toolName: 'ask',
      question: '选 Blue 还是 Red？',
      options: [
        { label: 'Blue', description: '蓝色' },
        { label: 'Red', description: '红色' }
      ],
      createdAt: Date.now()
    })
    cleanups.push(async () => {
      await inputPromise.catch(() => undefined)
    })
    await until(() => childDs.pendingInputCount === 1, 'choice question pending')

    const both = await invokeSession(
      tool,
      { action: 'answer-session', session_id: childId, selections: ['Blue'], message: 'blue' },
      { taskId: 9201 }
    )
    expect(both.result.isError).toBe(true)
    expect(both.text).toBe('Pass either `selections` or `message`, not both. Nothing was sent.')

    const badOption = await invokeSession(
      tool,
      { action: 'answer-session', session_id: childId, selections: ['Purple'] },
      { taskId: 9202 }
    )
    expect(badOption.result.isError).toBe(true)
    expect(badOption.text).toContain('Not an option: "Purple".')
    expect(childDs.pendingInputCount).toBe(1)

    const good = await invokeSession(
      tool,
      { action: 'answer-session', session_id: childId, selections: ['Blue'] },
      { taskId: 9203 }
    )
    expect(good.result.isError).not.toBe(true)
    expect(good.text).toContain('Answered; it carries on in the background.')
    await expect(inputPromise).resolves.toMatchObject({ kind: 'choice', selections: ['Blue'] })
    expect(childDs.pendingInputCount).toBe(0)

    const emptyAfter = await invokeSession(
      tool,
      { action: 'answer-session', session_id: childId, selections: ['Red'] },
      { taskId: 9204 }
    )
    expect(emptyAfter.result.isError).toBe(true)
    expect(emptyAfter.text).toContain('is not waiting for an answer')
  }, 20_000)

  it('IOS-ST-07(a)：createIosSessionToolHost 的 authorizeAccess / canReadSession 纯端口映射', async () => {
    const { createIosSessionToolHost } = await import('../iosSessionToolHost')
    const ts = 1_700_000_000_000
    const fakeRows = new Map<string, Record<string, unknown>>([
      [
        'target-1',
        {
          id: 'target-1',
          title: 'Target One',
          lastActiveAt: ts,
          createdAt: ts,
          settings: { bot: 'bot-helper' }
        }
      ]
    ])
    const enforceSession = vi.fn<SecurityContext['enforceSession']>(async () => undefined)
    const evaluate = vi.fn(() => ({ effect: 'allow' }))
    const fakeSecurity = { enforceSession, evaluate } as unknown as SecurityContext
    const securityCalls: string[] = []

    const deps: IosSessionToolHostDeps = {
      sessionId: 'caller-root',
      label: 'session',
      sessionCatalog: {
        getById: (id) =>
          fakeRows.get(id) as unknown as ReturnType<
            IosSessionToolHostDeps['sessionCatalog']['getById']
          >,
        list: () => []
      },
      openSession: vi.fn(),
      getSession: vi.fn(),
      entryCallbacks: () => ({ onAdmitted: () => undefined, onPlaced: () => undefined }),
      security: (sid) => {
        securityCalls.push(sid)
        return fakeSecurity
      },
      projectFacts: (projectId) => ({ id: projectId ?? '', name: '', path: '' }),
      createSubSessionRow: vi.fn(),
      renameSessionRow: vi.fn(),
      moveSessionProject: vi.fn()
    }

    const host = createIosSessionToolHost(deps)
    await host.authorizeAccess({
      access: 'write',
      object: { sessionId: 'target-1', title: 'Target One', ownTurn: false },
      toolCallId: 'tc-port-1',
      operation: 'prompt-session',
      message: 'hello there'
    })

    expect(securityCalls).toEqual(['caller-root'])
    expect(enforceSession).toHaveBeenCalledTimes(1)
    const [mode, object, opts] = enforceSession.mock.calls[0]!
    expect(mode).toBe('write')
    expect(object).toEqual({
      sessionId: 'target-1',
      title: 'Target One',
      ownTurn: false,
      lastActiveAt: new Date(ts).toISOString(),
      bot: 'bot-helper'
    })
    expect(opts).toMatchObject({
      toolCallId: 'tc-port-1',
      toolName: 'session',
      operation: 'prompt-session',
      preview: { kind: 'message', text: 'hello there' }
    })

    await host.authorizeAccess({
      access: 'read',
      object: { sessionId: 'target-1', title: 'Target One', ownTurn: true },
      toolCallId: 'tc-port-2',
      operation: 'read-session',
      message: '   '
    })
    const secondOpts = enforceSession.mock.calls[1]![2]
    expect('preview' in secondOpts).toBe(false)

    evaluate.mockReturnValueOnce({ effect: 'allow' })
    expect(host.canReadSession({ id: 'target-1', title: 'Target One' })).toBe(true)
    expect(evaluate).toHaveBeenLastCalledWith(
      'read',
      expect.objectContaining({ type: 'session', sessionId: 'target-1', ownTurn: false })
    )
    evaluate.mockReturnValueOnce({ effect: 'ask' })
    expect(host.canReadSession({ id: 'target-1', title: 'Target One' })).toBe(false)
  }, 20_000)

  it('IOS-ST-07(b)：播种用户 deny 策略后跨会话 read/prompt 被拦截，自己子会话 read 不受影响', async () => {
    seedUserPolicy(
      'zz-deny-cross-session.md',
      [
        '---',
        'shuvix: policy v1',
        'name: zz-deny-cross-session',
        'description: Deny session read and write for test',
        'shuvix-policy-scope:',
        '  subject.kind: [agent]',
        '  object.type: [session]',
        'shuvix-policy-rules:',
        '  - effect: deny',
        '    action: [read, write]',
        '---',
        '',
        'Deny cross-session access in this test.',
        ''
      ].join('\n')
    )
    const bridge = await createBridge()
    const rootId = await openRoot(bridge)
    const otherId = await openRoot(bridge, { title: 'OtherPrivate' })
    const otherDs = bridge.host.get(otherId)!

    currentFaux.appendResponses([
      fauxAssistantMessage('PRIVATE-SECRET-ANSWER-7788', { stopReason: 'stop' })
    ])
    await otherDs.submitUser('私密问题')

    const ownChild = await createSubViaTool(bridge, rootId, { title: 'OwnSub' })
    const tool = await getSessionTool(bridge, rootId)

    const ownRead = await invokeSession(
      tool,
      { action: 'read-session', session_id: ownChild.childId },
      { taskId: 9301 }
    )
    expect(ownRead.result.isError).not.toBe(true)

    const otherCountBefore = userMessageCount(await otherDs.viewSnapshot())
    const deniedRead = await invokeSession(
      tool,
      { action: 'read-session', session_id: otherId },
      { taskId: 9302 }
    )
    expect(deniedRead.result.isError).toBe(true)
    expect(deniedRead.text).not.toContain('PRIVATE-SECRET-ANSWER-7788')

    const deniedPrompt = await invokeSession(
      tool,
      { action: 'prompt-session', session_id: otherId, message: '这条不该写入对方会话' },
      { taskId: 9303 }
    )
    expect(deniedPrompt.result.isError).toBe(true)
    expect(userMessageCount(await otherDs.viewSnapshot())).toBe(otherCountBefore)
    expect((await otherDs.lastAnswer())?.text).toBe('PRIVATE-SECRET-ANSWER-7788')
  }, 20_000)

  it('IOS-ST-07(c)：默认内置 ask-on-session-access 在 iOS 生效：跨会话 ask 卡批准后可读，remember 写 session ACL', async () => {
    const bridge = await createBridge()
    const rootId = await openRoot(bridge)
    const rootDs = bridge.host.get(rootId)!
    rootDs.attend()

    const other1 = await openRoot(bridge, { title: 'CrossTarget1' })
    const other1Ds = bridge.host.get(other1)!
    currentFaux.appendResponses([fauxAssistantMessage('cross-answer-one', { stopReason: 'stop' })])
    await other1Ds.submitUser('第一题')

    const other2 = await openRoot(bridge, { title: 'CrossTarget2' })
    const other2Ds = bridge.host.get(other2)!
    currentFaux.appendResponses([fauxAssistantMessage('cross-answer-two', { stopReason: 'stop' })])
    await other2Ds.submitUser('第二题')

    const tool = await getSessionTool(bridge, rootId)

    const read1Promise = invokeSession(
      tool,
      { action: 'read-session', session_id: other1 },
      { taskId: 9401 }
    )
    await until(() => rootDs.pendingInputCount === 1, 'ask-on-session-access card for other1')
    const card1 = rootDs.pendingInputs()[0]!
    expect(card1.kind).toBe('ask')
    expect(rootDs.respondToInput(card1.id, { kind: 'ask', allowed: true })).toBe(true)
    const read1 = await read1Promise
    expect(read1.result.isError).not.toBe(true)
    expect(read1.text).toContain('cross-answer-one')

    const read2Promise = invokeSession(
      tool,
      { action: 'read-session', session_id: other2 },
      { taskId: 9402 }
    )
    await until(() => rootDs.pendingInputCount === 1, 'ask-on-session-access card for other2')
    const card2 = rootDs.pendingInputs()[0]!
    expect(card2.kind).toBe('ask')
    expect(
      rootDs.respondToInput(card2.id, { kind: 'ask', allowed: true, extra: { remember: true } })
    ).toBe(true)
    const read2 = await read2Promise
    expect(read2.result.isError).not.toBe(true)
    expect(read2.text).toContain('cross-answer-two')

    await until(async () => {
      const acl = await bridge.api.session.listAcl(rootId)
      return acl.some((e) => e.kind === 'session' && e.target === other2 && e.access === 'read')
    }, 'session ACL row persisted after remember approval')
  }, 20_000)

  it('IOS-ST-08：inspect-session 默认/match/item 与 list-sessions 子会话、日期区间校验', async () => {
    const bridge = await createBridge()
    const rootId = await openRoot(bridge)
    const { childId } = await createSubViaTool(bridge, rootId, { title: '转写子会话' })
    const childDs = await bridge.host.open(childId)

    currentFaux.appendResponses([
      fauxAssistantMessage('猕猴桃星球独特答案-abc', { stopReason: 'stop' })
    ])
    await childDs.submitUser('聊聊猕猴桃星球')

    const tool = await getSessionTool(bridge, rootId)

    const outline = await invokeSession(tool, { action: 'inspect-session', session_id: childId })
    expect(outline.result.isError).not.toBe(true)
    expect(outline.text).toContain('<transcript turns=')
    const refLine = outline.text.split('\n').find((line) => line.startsWith('#'))
    expect(refLine).toBeTruthy()
    const ref = refLine!.split(/\s+/)[0]!

    const match = await invokeSession(tool, {
      action: 'inspect-session',
      session_id: childId,
      match: '猕猴桃星球'
    })
    expect(match.result.isError).not.toBe(true)
    expect(match.text).toContain('<transcript match=')
    expect(match.text).toContain('猕猴桃星球')

    const item = await invokeSession(tool, {
      action: 'inspect-session',
      session_id: childId,
      item: ref
    })
    expect(item.result.isError).not.toBe(true)
    expect(item.text).toContain('<transcript item=')

    const list = await invokeSession(tool, { action: 'list-sessions' })
    expect(list.result.isError).not.toBe(true)
    expect(list.text).toContain('relation="sub-session"')
    expect(list.text).toContain(childId)

    const badRange = await invokeSession(tool, {
      action: 'list-sessions',
      active_since: 'not-a-day'
    })
    expect(badRange.result.isError).toBe(true)
    expect(badRange.text).toContain(
      '"active_since" / "active_until" must be local dates like 2026-10-24'
    )

    const today = localToday()
    const goodRange = await invokeSession(tool, { action: 'list-sessions', active_since: today })
    expect(goodRange.result.isError).not.toBe(true)
    expect(goodRange.text).toContain(`<sessions active_since="${today}"`)
    await settle()
  }, 20_000)

  it('IOS-ST-09：move-session 无项目报错；有项目级联搬动子会话并识别已在目标项目的会话', async () => {
    const bridge = await createBridge()
    const noProjRoot = await openRoot(bridge, { title: 'NoProjectOwner' })
    const noProjTool = await getSessionTool(bridge, noProjRoot)
    const noProjMove = await invokeSession(noProjTool, {
      action: 'move-session',
      session_ids: ['whatever']
    })
    expect(noProjMove.result.isError).toBe(true)
    expect(noProjMove.text).toContain('no project to move sessions into')

    const p1 = await bridge.api.project.create({ name: 'Proj-P1', path: '/work/proj-p1-st09' })
    const p2 = await bridge.api.project.create({ name: 'Proj-P2', path: '/work/proj-p2-st09' })
    const ownerId = await openRoot(bridge, { title: 'P1Owner', projectId: p1.id })
    const c1Row = await bridge.api.session.create({ title: 'c1', projectId: p2.id })
    const childCRow = await bridge.api.session.create({
      title: 'childC',
      parentId: c1Row.id,
      projectId: p2.id
    })
    const c2Row = await bridge.api.session.create({ title: 'c2', projectId: p1.id })

    // 默认 ask-on-session-access 对 move 也会出审批卡：测试驱动侧自动批准卡（走真实 respondToInput 与 ACL）
    const ownerDs = bridge.host.get(ownerId)!
    ownerDs.attend()
    const timer = setInterval(() => {
      for (const req of ownerDs.pendingInputs()) {
        if (req.kind === 'ask') ownerDs.respondToInput(req.id, { kind: 'ask', allowed: true })
      }
    }, 20)
    cleanups.push(() => clearInterval(timer))

    const tool = await getSessionTool(bridge, ownerId)
    try {
      const moved = await invokeSession(tool, {
        action: 'move-session',
        session_ids: [c1Row.id, c2Row.id]
      })
      expect(moved.result.isError, moved.text).not.toBe(true)
      expect(moved.text).toContain('sub-sessions="1"')
      expect(moved.text).toContain('Already in this project')
    } finally {
      clearInterval(timer)
    }

    expect((await bridge.api.session.getById(c1Row.id))?.projectId).toBe(p1.id)
    expect((await bridge.api.session.getById(childCRow.id))?.projectId).toBe(p1.id)
    expect((await bridge.api.session.getById(c2Row.id))?.projectId).toBe(p1.id)
  }, 20_000)

  it('IOS-ST-09（move 权限 deny）：播种 action:[move] 的 deny 策略后搬动被拦截且 projectId 不变', async () => {
    seedUserPolicy(
      'zz-deny-session-move.md',
      [
        '---',
        'shuvix: policy v1',
        'name: zz-deny-session-move',
        'description: Deny session move for test',
        'shuvix-policy-scope:',
        '  subject.kind: [agent]',
        '  object.type: [session]',
        'shuvix-policy-rules:',
        '  - effect: deny',
        '    action: [move]',
        '---',
        '',
        'Deny move-session in this test.',
        ''
      ].join('\n')
    )
    const bridge = await createBridge()
    const p1 = await bridge.api.project.create({ name: 'Deny-P1', path: '/work/deny-p1-st09' })
    const p2 = await bridge.api.project.create({ name: 'Deny-P2', path: '/work/deny-p2-st09' })
    const ownerId = await openRoot(bridge, { title: 'DenyOwner', projectId: p1.id })
    const c1Row = await bridge.api.session.create({ title: 'c1-deny', projectId: p2.id })
    const childCRow = await bridge.api.session.create({
      title: 'childC-deny',
      parentId: c1Row.id,
      projectId: p2.id
    })

    const tool = await getSessionTool(bridge, ownerId)
    const res = await invokeSession(tool, { action: 'move-session', session_ids: [c1Row.id] })
    expect(res.result.isError).toBe(true)
    expect((await bridge.api.session.getById(c1Row.id))?.projectId).toBe(p2.id)
    expect((await bridge.api.session.getById(childCRow.id))?.projectId).toBe(p2.id)
  }, 20_000)
})
