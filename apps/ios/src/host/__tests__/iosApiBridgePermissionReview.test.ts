/**
 * IosApiBridge 私有 permissionReview() / securityFor() 的真实接线集成测试。
 * 真实 SessionHost、HookRunner、共享安全策略与 Exec 工具参与；模型、IndexedDB、ExecClient、
 * 原生 FS、SSH 传输使用宿主边界替身。hookRunner.decide 保留 call-through 包装以便观察与注入结论。
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi, type Mock } from 'vitest'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import type { FauxProviderHandle } from '@earendil-works/pi-ai'
import { fauxAssistantMessage, fauxText } from '@earendil-works/pi-ai'
import type { ToolExecutionResult, ToolRegistration } from '@earendil-works/pi-durable'
import type { ChatEvent } from '@shuvix/chat-protocol/events'
import type { InputRequest } from '@shuvix/chat-protocol/types/inputRequest'
import type { PermissionVerdict } from '@shuvix/chat-protocol/types/permissionReview'
import {
  BuiltinMcpRegistry,
  clearReviewState,
  clearSessionDecisions,
  initShellParser,
  readTranscriptDigest,
  type DurableSession,
  type ExecRuntimeClient,
  type HookRunner,
  type SessionHost,
  type SessionHostDeps
} from '@shuvix/agent-runtime'
import { loadShellParserWasmFromNodeModules } from '../../../../../packages/agent-runtime/src/security/shell/nodeWasm'
import type { SandboxStatus } from '../../runtime/iosUnkernelExecDriver'
import { IosUserRegistries } from '../iosUserRegistries'
import { iosShellParser } from '../iosShellParser'

const STATE_FILE = 'ios-state.json'
const ALLOW_VERDICT: PermissionVerdict = {
  decision: 'allow',
  risk: 'low',
  summary: 'ordinary work',
  reason: 'matches user intent'
}

type DecideImpl = (
  id: string,
  payload: unknown,
  opts?: { signal?: AbortSignal; ownerTaskId?: number }
) => Promise<unknown>

const mocks = vi.hoisted(() => {
  const ALLOW = { decision: 'allow', risk: 'low', summary: 'ordinary work', reason: 'ok' }
  const files = new Map<string, string>()
  const hosts: SessionHost[] = []
  const sessions = new Map<string, DurableSession>()
  const runTask = vi.fn(async () => ({ result: JSON.stringify(ALLOW), structured: ALLOW }))
  let status: SandboxStatus = { phase: 'idle' }

  const client: ExecRuntimeClient & {
    realpath(path: string, followSymlinks?: boolean): Promise<string>
  } = {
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
      hosts: [{ alias: 'dev', hostname: '10.0.0.5', user: 'dev' }],
      connectedAliases: []
    })),
    exec: vi.fn(async () => ({
      kind: 'result' as const,
      result: { stdout: 'ssh-ok', stderr: '', exitCode: 0, timedOut: false }
    })),
    upload: vi.fn(async () => ({ ok: false as const, error: 'not implemented' })),
    download: vi.fn(async () => ({ ok: false as const, error: 'not implemented' })),
    disconnect: vi.fn(async () => ({ wasConnected: false, closed: [] })),
    onClose: vi.fn(async () => undefined)
  }

  return {
    files,
    hosts,
    sessions,
    runTask,
    client,
    driver,
    sshBackend,
    faux: undefined as unknown as FauxProviderHandle,
    sessionDeps: undefined as unknown as SessionHostDeps,
    innerHookRunner: undefined as HookRunner | undefined,
    decideSpy: undefined as unknown as Mock,
    decideImpl: undefined as DecideImpl | undefined,
    reset() {
      files.clear()
      hosts.length = 0
      sessions.clear()
      status = { phase: 'idle' }
      this.faux = undefined as unknown as FauxProviderHandle
      this.sessionDeps = undefined as unknown as SessionHostDeps
      this.innerHookRunner = undefined
      this.decideSpy = undefined as unknown as Mock
      this.decideImpl = undefined
      runTask.mockClear()
      for (const fn of Object.values(client)) fn.mockClear()
      for (const fn of Object.values(driver)) fn.mockClear()
      for (const fn of Object.values(sshBackend)) fn.mockClear()
      sshBackend.listHosts.mockImplementation(async () => ({
        sourceLabel: 'test ssh hosts',
        hosts: [{ alias: 'dev', hostname: '10.0.0.5', user: 'dev' }],
        connectedAliases: []
      }))
      sshBackend.exec.mockImplementation(async () => ({
        kind: 'result' as const,
        result: { stdout: 'ssh-ok', stderr: '', exitCode: 0, timedOut: false }
      }))
    }
  }
})

vi.mock('@capacitor/core', () => ({
  Capacitor: { isNativePlatform: () => false },
  registerPlugin: () => ({ openExternal: vi.fn(async () => ({ success: true })) })
}))

vi.mock('@earendil-works/pi-durable/storage/indexeddb', async () => {
  const { MemoryStorage } = await import('@earendil-works/pi-durable')
  return {
    IndexedDbStorage: {
      open: vi.fn(async () => new MemoryStorage()),
      delete: vi.fn(async () => undefined)
    }
  }
})

vi.mock('@shuvix/agent-runtime', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@shuvix/agent-runtime')>()
  const { fauxProvider } = await import('@earendil-works/pi-ai')
  return {
    ...actual,
    createModelRegistry: vi.fn((options: Parameters<typeof actual.createModelRegistry>[0]) => {
      const registry = actual.createModelRegistry(options)
      const faux = fauxProvider({
        provider: 'faux',
        models: [{ id: 'faux-1', reasoning: true, contextWindow: 32_768 }]
      })
      registry.mutable.setProvider(faux.provider)
      mocks.faux = faux
      return registry
    }),
    createSubAgentManager: vi.fn((deps: Parameters<typeof actual.createSubAgentManager>[0]) => {
      const manager = actual.createSubAgentManager(deps)
      return { ...manager, runTask: mocks.runTask }
    }),
    createHookRunner: vi.fn((options: Parameters<typeof actual.createHookRunner>[0]) => {
      const runner = actual.createHookRunner({
        ...options,
        listHooks: () => options.listHooks().filter((entry) => entry.file.name !== 'auto-title')
      })
      mocks.innerHookRunner = runner
      const spy = vi.fn(
        async (
          id: Parameters<HookRunner['decide']>[0],
          payload: unknown,
          opts?: { signal?: AbortSignal; ownerTaskId?: number }
        ): Promise<unknown> => {
          if (mocks.decideImpl) return await mocks.decideImpl(String(id), payload, opts)
          return await (
            runner.decide as (
              trigger: string,
              p: unknown,
              o?: { signal?: AbortSignal; ownerTaskId?: number }
            ) => Promise<unknown>
          )(String(id), payload, opts)
        }
      )
      mocks.decideSpy = spy
      return { ...runner, decide: spy } as unknown as ReturnType<typeof actual.createHookRunner>
    }),
    createSessionHost: vi.fn((deps: SessionHostDeps) => {
      mocks.sessionDeps = deps
      const host = actual.createSessionHost(deps)
      mocks.hosts.push(host)
      const open = host.open.bind(host)
      host.open = async (sessionId: string) => {
        const session = await open(sessionId)
        mocks.sessions.set(sessionId, session)
        return session
      }
      return host
    })
  }
})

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

import { createIosWindowApi } from '../iosApiBridge'

interface ToolReviewEvent {
  sessionId: string
  toolCallId: string
  taskId?: number
  reviewing: boolean
}

const cleanups: Array<() => void | Promise<void>> = []
const mcpClients: Client[] = []

beforeAll(async () => {
  await initShellParser(loadShellParserWasmFromNodeModules())
})

beforeEach(() => {
  mocks.reset()
  vi.spyOn(iosShellParser, 'ensureReady').mockResolvedValue(undefined)
})

afterEach(async () => {
  for (const client of mcpClients.splice(0)) await client.close().catch(() => undefined)
  for (const off of cleanups.splice(0).reverse()) await off()
  for (const host of [...mocks.hosts]) await host.closeAll()
  for (const sid of [...mocks.sessions.keys()]) {
    clearSessionDecisions(sid)
    clearReviewState(sid)
  }
  vi.restoreAllMocks()
})

function seedFauxState(): void {
  const now = Date.now()
  mocks.files.set(
    'ios-settings.json',
    JSON.stringify({
      'general.defaultProvider': 'faux',
      'general.defaultModel': 'faux-1',
      'general.language': 'en'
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
          baseUrl: 'http://faux.invalid',
          apiProtocol: 'openai-completions',
          metadata: '{}',
          isBuiltin: 0,
          isEnabled: 1,
          sortOrder: 0,
          createdAt: now,
          updatedAt: now,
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
        }
      ],
      settings: {}
    })
  )
  mocks.files.set(STATE_FILE, JSON.stringify({ sessions: [], aclEntries: [] }))
}

async function createBridge(): Promise<{
  api: ShuviXAPI
  sessionId: string
  session: DurableSession
  host: SessionHost
}> {
  seedFauxState()
  const api = (await createIosWindowApi()) as unknown as ShuviXAPI
  const { id: sessionId } = await api.session.create({ title: 'New Chat' })
  const host = mocks.hosts.at(-1)!
  const session = await host.open(sessionId)
  mocks.sessions.set(sessionId, session)
  return { api, sessionId, session, host }
}

function observeInputs(session: DurableSession): InputRequest[] {
  const requests: InputRequest[] = []
  const off = session.subscribeInputs({ onRequest: (r) => requests.push(r) })
  cleanups.push(() => off())
  return requests
}

function observeReviews(api: ShuviXAPI): ToolReviewEvent[] {
  const reviews: ToolReviewEvent[] = []
  const off = api.agent.onEvent((event: ChatEvent) => {
    if ((event as { type?: string }).type === 'tool_review') {
      reviews.push(event as unknown as ToolReviewEvent)
    }
  })
  cleanups.push(() => off())
  return reviews
}

async function writeToolOf(sessionId: string): Promise<ToolRegistration> {
  const tools = await mocks.sessionDeps.toolHost.buildBuiltinTools({
    sessionId,
    sandboxed: true
  })
  return tools.find((t) => t.name === 'write')!
}

function execWrite(
  write: ToolRegistration,
  callId: string,
  path: string,
  extraApi: Record<string, unknown> = {}
): Promise<ToolExecutionResult> {
  return Promise.resolve(
    write.execute(
      { path, content: `content of ${callId}` },
      { callId, ...extraApi } as never,
      { abortSignal: new AbortController().signal } as never
    )
  ) as Promise<ToolExecutionResult>
}

function allowDecision(): Promise<{ result: PermissionVerdict; hook: string }> {
  return Promise.resolve({ result: ALLOW_VERDICT, hook: 'auto-review' })
}

function asAsk(request: InputRequest): Extract<InputRequest, { kind: 'ask' }> {
  if (request.kind !== 'ask') throw new Error(`expected ask card, got ${request.kind}`)
  return request
}

async function denyAllCards(
  api: ShuviXAPI,
  sessionId: string,
  requests: InputRequest[],
  fromIndex: number
): Promise<void> {
  for (let i = fromIndex; i < requests.length; i++) {
    const res = await api.agent.respondToInput({
      sessionId,
      requestId: requests[i].id,
      response: { kind: 'ask', allowed: false, reason: 'denied in test' }
    })
    expect(res).toEqual({ success: true })
  }
}

describe('iosApiBridge · permissionReview / securityFor 接线', () => {
  it('C-01 allow verdict 自动放行外部 write：decide 参数、ownerTaskId/signal 与 tool_review 配对', async () => {
    const { api, sessionId, session } = await createBridge()
    const requests = observeInputs(session)
    const reviews = observeReviews(api)
    const write = await writeToolOf(sessionId)
    mocks.decideImpl = async () => {
      await new Promise((r) => setTimeout(r, 5))
      return { result: ALLOW_VERDICT, hook: 'auto-review' }
    }

    const result = await execWrite(write, 'tc-c01', '/outside/c01.txt', { taskId: 61 })

    expect(result.isError).not.toBe(true)
    expect(mocks.client.writeBytes).toHaveBeenCalledTimes(1)
    expect(requests).toHaveLength(0)
    expect(mocks.decideSpy).toHaveBeenCalledTimes(1)
    const [id, payload, opts] = mocks.decideSpy.mock.calls[0]
    expect(id).toBe('permission.request')
    expect(payload.sessionId).toBe(sessionId)
    expect(payload.agent).toEqual({ profile: 'work', kind: 'root' })
    expect(payload.operation.objectType).toBe('path')
    expect(opts.ownerTaskId).toBe(61)
    expect(opts.signal).toBeInstanceOf(AbortSignal)

    const own = reviews.filter((r) => r.toolCallId === 'tc-c01')
    expect(own.map((r) => r.reviewing)).toEqual([true, false])
    expect(own.every((r) => r.taskId === 61)).toBe(true)
  })

  it('C-02 回 null / ask / 抛错都回退弹真实卡，review 字段正确，拒绝后工具 isError 且不写盘', async () => {
    const { api, sessionId, session } = await createBridge()
    const requests = observeInputs(session)
    const reviews = observeReviews(api)
    const write = await writeToolOf(sessionId)

    const cases: Array<{
      key: string
      decide: DecideImpl
      checkReview: (req: InputRequest) => void
    }> = [
      {
        key: 'c02-null',
        decide: async () => null,
        checkReview: (req) => expect(asAsk(req).review).toBeUndefined()
      },
      {
        key: 'c02-ask',
        decide: async () => ({
          result: { ...ALLOW_VERDICT, decision: 'ask', summary: 'check this' },
          hook: 'auto-review'
        }),
        checkReview: (req) => expect(asAsk(req).review).toMatchObject({ summary: 'check this' })
      },
      {
        key: 'c02-throw',
        decide: async () => {
          throw new Error('bridge reviewer boom')
        },
        checkReview: (req) => expect(asAsk(req).review).toBeUndefined()
      }
    ]

    for (let i = 0; i < cases.length; i++) {
      const c = cases[i]
      mocks.decideImpl = c.decide
      const beforeWrites = vi.mocked(mocks.client.writeBytes).mock.calls.length
      const beforeCards = requests.length
      const running = execWrite(write, c.key, `/outside/${c.key}.txt`)
      await vi.waitFor(() => expect(requests.length).toBe(beforeCards + 1))
      const card = requests[beforeCards]
      expect(card.kind).toBe('ask')
      c.checkReview(card)
      await denyAllCards(api, sessionId, requests, beforeCards)
      const result = await running
      expect(result.isError).toBe(true)
      expect(mocks.client.writeBytes).toHaveBeenCalledTimes(beforeWrites)
    }

    for (const c of cases) {
      const own = reviews.filter((r) => r.toolCallId === c.key)
      expect(own.map((r) => r.reviewing)).toEqual([true, false])
    }
  })

  it('C-03 auto-review 绑定禁用时不派发审查、无 tool_review、直接弹卡；重开恢复送审', async () => {
    const { api, sessionId, session } = await createBridge()
    const requests = observeInputs(session)
    const reviews = observeReviews(api)
    const write = await writeToolOf(sessionId)
    // 不设置 mocks.decideImpl：走真实 hookRunner.decide → listHooks 匹配 → 替身 runTask 交卷

    let hooksEnabled = true
    const originalList = IosUserRegistries.prototype.listHooksForEngine
    vi.spyOn(IosUserRegistries.prototype, 'listHooksForEngine').mockImplementation(function (
      this: IosUserRegistries,
      ...args: Parameters<IosUserRegistries['listHooksForEngine']>
    ) {
      const entries = originalList.apply(this, args)
      if (hooksEnabled) return entries
      return entries.filter(
        (entry) => !entry.file.bindings.some((b) => b.trigger === 'permission.request')
      )
    })

    // 先让 permissionReviewService 单例在启用态完成首次缓存
    expect((await execWrite(write, 'c03-on-1', '/outside/on1.txt')).isError).not.toBe(true)
    expect(mocks.runTask).toHaveBeenCalledTimes(1)
    expect(reviews.filter((r) => r.toolCallId === 'c03-on-1').map((r) => r.reviewing)).toEqual([
      true,
      false
    ])

    hooksEnabled = false
    const beforeCards = requests.length
    const beforeWrites = vi.mocked(mocks.client.writeBytes).mock.calls.length
    const disabledRun = execWrite(write, 'c03-off', '/outside/off.txt')
    await vi.waitFor(() => expect(requests.length).toBe(beforeCards + 1))
    // hookRunner.decide 入口仍会被 review 服务调用一次（reviewers 为空只抑制 tool_review 播报），
    // 但真实匹配不到任何 permission.request 绑定，因此不会派发审查 agent（runTask 计数不变）。
    expect(mocks.runTask).toHaveBeenCalledTimes(1)
    expect(reviews.filter((r) => r.toolCallId === 'c03-off')).toHaveLength(0)
    await denyAllCards(api, sessionId, requests, beforeCards)
    expect((await disabledRun).isError).toBe(true)
    expect(mocks.client.writeBytes).toHaveBeenCalledTimes(beforeWrites)

    hooksEnabled = true
    expect((await execWrite(write, 'c03-on-2', '/outside/on2.txt')).isError).not.toBe(true)
    expect(mocks.runTask).toHaveBeenCalledTimes(2)
    expect(reviews.filter((r) => r.toolCallId === 'c03-on-2').map((r) => r.reviewing)).toEqual([
      true,
      false
    ])
  })

  it('C-04 agentIdentity：审查员会话 fail-closed；coding/spawned 送审；无 conversationId 短路', async () => {
    const { sessionId, session } = await createBridge()
    const requests = observeInputs(session)
    const write = await writeToolOf(sessionId)
    const identitySpy = vi.spyOn(session, 'agentIdentity').mockImplementation((cid) => {
      if (cid === 777) {
        return {
          profileName: 'permission-reviewer',
          kind: 'spawned'
        } as unknown as ReturnType<DurableSession['agentIdentity']>
      }
      if (cid === 778) {
        return {
          profileName: 'coding',
          kind: 'spawned'
        } as unknown as ReturnType<DurableSession['agentIdentity']>
      }
      return undefined
    })
    mocks.decideImpl = allowDecision

    const revResult = await execWrite(write, 'c04-rev', '/outside/rev.txt', {
      conversationId: 777,
      taskId: 71
    })
    expect(revResult.isError).toBe(true)
    expect(mocks.decideSpy).not.toHaveBeenCalled()
    expect(requests).toHaveLength(0)
    expect(mocks.client.writeBytes).not.toHaveBeenCalled()

    const codingResult = await execWrite(write, 'c04-coding', '/outside/coding.txt', {
      conversationId: 778,
      taskId: 72
    })
    expect(codingResult.isError).not.toBe(true)
    expect(mocks.decideSpy).toHaveBeenCalledTimes(1)
    expect(mocks.decideSpy.mock.calls[0][1].agent).toEqual({
      profile: 'coding',
      kind: 'spawned'
    })
    expect(mocks.client.writeBytes).toHaveBeenCalledTimes(1)

    identitySpy.mockClear()
    mocks.decideSpy.mockClear()
    const rootResult = await execWrite(write, 'c04-root', '/outside/root.txt', { taskId: 73 })
    expect(rootResult.isError).not.toBe(true)
    expect(identitySpy.mock.calls.filter(([cid]) => cid === undefined)).toHaveLength(0)
    expect(mocks.decideSpy).toHaveBeenCalledTimes(1)
    expect(mocks.decideSpy.mock.calls[0][1].agent).toEqual({ profile: 'work', kind: 'root' })
  })

  it('C-05 审查读转写只 peek 不 open，userMessages 含持久化人话；peek 回 undefined 时降级空数组', async () => {
    seedFauxState()
    const api = (await createIosWindowApi()) as unknown as ShuviXAPI
    const { id: sessionId } = await api.session.create({ title: 'New Chat' })
    const host = mocks.hosts.at(-1)!
    mocks.faux.appendResponses([fauxAssistantMessage([fauxText('understood')])])
    expect(await api.agent.prompt({ sessionId, text: 'please clean the build artifacts' })).toEqual(
      {
        success: true
      }
    )
    const session = (await host.peek(sessionId))!
    mocks.sessions.set(sessionId, session)
    await vi.waitFor(async () => {
      const digest = await readTranscriptDigest(session)
      const texts = digest.items.map((i) =>
        i.kind === 'user' || i.kind === 'assistant' ? i.text : ''
      )
      expect(texts.some((t) => t.includes('please clean the build artifacts'))).toBe(true)
      expect(texts).toContain('understood')
    })

    const write = await writeToolOf(sessionId)
    const openSpy = vi.spyOn(host, 'open')
    const peekSpy = vi.spyOn(host, 'peek')
    mocks.decideImpl = allowDecision
    const openBefore = openSpy.mock.calls.length

    const r1 = await execWrite(write, 'c05-w1', '/outside/c05-1.txt')
    expect(r1.isError).not.toBe(true)
    expect(peekSpy).toHaveBeenCalledWith(sessionId)
    expect(openSpy.mock.calls.length).toBe(openBefore)
    const firstPayload = mocks.decideSpy.mock.calls.at(-1)![1]
    expect(firstPayload.userMessages).toContain('please clean the build artifacts')

    peekSpy.mockResolvedValueOnce(undefined)
    const r2 = await execWrite(write, 'c05-w2', '/outside/c05-2.txt')
    expect(r2.isError).not.toBe(true)
    expect(mocks.decideSpy.mock.calls.at(-1)![1].userMessages).toEqual([])
  })

  describe('C-07 ssh 内置 MCP server 的自动审查链路', () => {
    async function setupSsh(sessionOptions?: { onIdentity?: (cid: number) => unknown }): Promise<{
      api: ShuviXAPI
      sessionId: string
      session: DurableSession
      host: SessionHost
      client: Client
      requests: InputRequest[]
      reviews: ToolReviewEvent[]
    }> {
      let sshFactory: Parameters<BuiltinMcpRegistry['register']>[1] | undefined
      const originalRegister = BuiltinMcpRegistry.prototype.register
      vi.spyOn(BuiltinMcpRegistry.prototype, 'register').mockImplementation(function (
        this: BuiltinMcpRegistry,
        name: string,
        factory: Parameters<BuiltinMcpRegistry['register']>[1]
      ) {
        if (name === 'ssh') sshFactory = factory
        return originalRegister.call(this, name, factory)
      })

      const bridge = await createBridge()
      if (sessionOptions?.onIdentity) {
        vi.spyOn(bridge.session, 'agentIdentity').mockImplementation(
          (cid) => sessionOptions.onIdentity!(cid) as ReturnType<DurableSession['agentIdentity']>
        )
      }
      const factory = sshFactory as Parameters<BuiltinMcpRegistry['register']>[1] | undefined
      if (!factory) throw new Error('ssh builtin factory was not registered')

      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
      await factory({ sessionId: bridge.sessionId }, serverTransport)
      const client = new Client({ name: 'ssh-review-test', version: '1.0.0' })
      await client.connect(clientTransport)
      mcpClients.push(client)

      const requests = observeInputs(bridge.session)
      const reviews = observeReviews(bridge.api)
      return { ...bridge, client, requests, reviews }
    }

    it('子场景 1：审查 allow → ssh exec 执行一次、payload 归属与 _meta 透传正确', async () => {
      mocks.decideImpl = allowDecision
      const { client, requests, reviews } = await setupSsh()

      const res = await client.callTool({
        name: 'exec',
        arguments: { host: 'dev', command: 'ls -la', description: 'list' },
        _meta: {
          'shuvix.dev/toolCallId': 'ssh-tc-allow',
          'shuvix.dev/taskId': 61,
          'shuvix.dev/conversationId': 5
        }
      } as never)

      expect(res.isError).not.toBe(true)
      expect(JSON.stringify(res.content)).toContain('ssh-ok')
      expect(mocks.sshBackend.exec).toHaveBeenCalledTimes(1)
      expect(requests).toHaveLength(0)
      expect(mocks.decideSpy).toHaveBeenCalledTimes(1)
      const [id, payload, opts] = mocks.decideSpy.mock.calls[0]
      expect(id).toBe('permission.request')
      expect(payload.operation.objectType).toBe('command')
      expect(payload.operation.tool).toBe('mcp__ssh__exec')
      expect(payload.operation.facts.channel).toBe('ssh')
      expect(opts.ownerTaskId).toBe(61)
      expect(
        reviews.filter((r) => r.toolCallId === 'ssh-tc-allow').map((r) => r.reviewing)
      ).toEqual([true, false])
    })

    it('子场景 2：审查回 null → 弹 ssh 审批卡，拒绝后 isError=true 且 exec 0 次', async () => {
      mocks.decideImpl = async () => null
      const { api, sessionId, client, requests, reviews } = await setupSsh()

      const pending = client.callTool({
        name: 'exec',
        arguments: { host: 'dev', command: 'ls -la', description: 'list' },
        _meta: {
          'shuvix.dev/toolCallId': 'ssh-tc-null',
          'shuvix.dev/taskId': 62,
          'shuvix.dev/conversationId': 5
        }
      } as never)
      await vi.waitFor(() => expect(requests).toHaveLength(1))
      expect(requests[0].kind).toBe('ask')
      expect(asAsk(requests[0]).command).toContain('ls -la')
      await denyAllCards(api, sessionId, requests, 0)
      const res = await pending

      expect(res.isError).toBe(true)
      expect(mocks.sshBackend.exec).not.toHaveBeenCalled()
      expect(reviews.filter((r) => r.toolCallId === 'ssh-tc-null').map((r) => r.reviewing)).toEqual(
        [true, false]
      )
    })

    it('子场景 3：审查员身份调 ssh → fail-closed 立即返回 isError，不送审、不弹卡、不挂起', async () => {
      mocks.decideImpl = allowDecision
      const { client, requests } = await setupSsh({
        onIdentity: (cid) =>
          cid === 777 ? { profileName: 'permission-reviewer', kind: 'spawned' } : undefined
      })

      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        const res = await Promise.race([
          client.callTool({
            name: 'exec',
            arguments: { host: 'dev', command: 'ls -la', description: 'list' },
            _meta: {
              'shuvix.dev/toolCallId': 'ssh-tc-reviewer',
              'shuvix.dev/taskId': 63,
              'shuvix.dev/conversationId': 777
            }
          } as never),
          new Promise<never>((_r, reject) => {
            timer = setTimeout(() => reject(new Error('ssh reviewer call hung')), 3000)
          })
        ])

        expect(res.isError).toBe(true)
        expect(mocks.decideSpy).not.toHaveBeenCalled()
        expect(requests).toHaveLength(0)
        expect(mocks.sshBackend.exec).not.toHaveBeenCalled()
      } finally {
        if (timer) clearTimeout(timer)
      }
    })
  })
})
