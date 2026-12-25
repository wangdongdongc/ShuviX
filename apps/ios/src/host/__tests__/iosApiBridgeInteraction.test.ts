/**
 * iOS 共享 ask / update_plan 集成契约。
 * 真实 SessionHost、共享交互工具、安全 wrapper、redaction 与 SQLite 重开均参与；只替换模型、
 * IndexedDB、ExecClient、原生 FS/WASM 等宿主边界。共享工厂和读者均为 importOriginal call-through。
 */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { getCurrentTools } from '@earendil-works/pi-ai'
import type { FauxResponseStep, Message, Tool } from '@earendil-works/pi-ai'
import type { ToolExecutionResult, ToolRegistration } from '@earendil-works/pi-durable'
import type { InputRequest } from '@shuvix/chat-protocol/types/inputRequest'
import { BUILTIN_TOOL_PRESENTATIONS } from '@shuvix/chat-protocol/builtinToolPresentations'
import zhLocale from '@shuvix/chat-protocol/i18n/locales/zh.json'
import {
  taskListDisplay,
  taskListOfMessages,
  TASK_LIST_TOOL_NAME,
  type TaskListItem
} from '@shuvix/chat-protocol/taskList'
import type {
  DurableSession,
  EnforceOpts,
  SessionHost,
  SessionHostDeps
} from '@shuvix/agent-runtime'
import {
  createAskTool,
  createTaskListTool,
  initShellParser,
  readTaskList
} from '@shuvix/agent-runtime'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SandboxStatus } from '../../runtime/iosUnkernelExecDriver'
import { iosShellParser } from '../iosShellParser'
import {
  answer,
  callTool,
  stalled
} from '../../../../../packages/agent-runtime/src/durable/__tests__/support/faux'
import {
  allEntries,
  messageText
} from '../../../../../packages/agent-runtime/src/durable/__tests__/support/transcript'
import { withTimeout } from '../../../../../packages/agent-runtime/src/durable/__tests__/support/wait'
import { loadShellParserWasmFromNodeModules } from '../../../../../packages/agent-runtime/src/security/shell/nodeWasm'

const STATE_FILE = 'ios-state.json'
const SECRET = 'ios-interaction-secret-🔐'
const CHOICE_ARGS = {
  question: 'Which direction?',
  options: [
    { label: 'A', description: 'first' },
    { label: 'B', description: 'second' }
  ]
}
const FORM_ARGS = {
  question: 'Credentials',
  fields: [
    { key: 'username', label: 'Username', type: 'text' },
    { key: 'password', label: 'Password', type: 'secret' }
  ]
}
const PLAN_ITEMS = [
  { content: 'Inspect', status: 'in_progress' },
  { content: 'Implement', status: 'pending' },
  { content: 'Verify', status: 'pending' }
] as const

interface RecordedRequest {
  messages: Message[]
  tools: Tool[]
  modelId: string
}

interface Deferred<T> {
  promise: Promise<T>
  resolve(value: T): void
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

const mocks = vi.hoisted(() => {
  const files = new Map<string, string>()
  const hosts = [] as SessionHost[]
  const generations = new Map<string, DurableSession[]>()
  const requests: RecordedRequest[] = []
  const submitResults: Array<Awaited<ReturnType<DurableSession['submitUser']>>> = []
  const planReads: Array<{ session: DurableSession; callId: string | undefined }> = []
  const securityEvents: string[] = []
  const invocationOpts: EnforceOpts[] = []
  const securityEnvs: Array<{ host?: string; platform?: string; workspaceDir?: string }> = []
  const enforcedPaths: Array<{ mode: string; path: string; opts: EnforceOpts }> = []
  const enforcedCommands: Array<{
    command: string
    cwd?: string
    sandboxed?: boolean
  }> = []
  const originalArgs: Array<{ tool: string; args: unknown }> = []
  const openedStorageNames: string[] = []
  let status: SandboxStatus = { phase: 'idle' }

  const client = {
    realpath: vi.fn(async (path: string) => path),
    stat: vi.fn(async (_path: string) => ({ exists: true, is_dir: false, size: 4 })),
    readdir: vi.fn(async (_path: string) => [] as Array<{ name: string; is_dir: boolean }>),
    readBytes: vi.fn(async (_path: string, _offset: number, _length: number) => ({
      data: new TextEncoder().encode('text'),
      eof: true
    })),
    writeBytes: vi.fn(
      async (
        _path: string,
        _data: Uint8Array,
        _opts?: { createDirs?: boolean; atomic?: boolean }
      ) => undefined
    ),
    rename: vi.fn(async (_from: string, _to: string) => undefined),
    remove: vi.fn(async (_path: string) => undefined),
    listFiles: vi.fn(
      async (_opts: {
        cwd: string
        globs?: string[]
        sort_by_mtime?: boolean
        limit?: number
      }) => ({
        files: [] as Array<{ path: string }>
      })
    ),
    grep: vi.fn(
      async (_opts: {
        cwd: string
        pattern: string
        include?: string
        ignore_case?: boolean
        max_matches?: number
      }) => ({ matches: [] as Array<{ file: string; line: number; text: string }> })
    ),
    execSpawn: vi.fn(
      async (_opts: {
        argv: string[]
        cwd: string
        merge_stderr?: boolean
        stream_output?: boolean
        max_output_bytes?: number
        kill_on_disconnect?: boolean
      }) => ({
        output: (async function* () {})(),
        kill: vi.fn(async () => undefined),
        waitExit: vi.fn(async () => ({ exit_code: 0 }))
      })
    )
  }
  const driver = {
    getStatus: vi.fn(() => ({ ...status })),
    ensureClient: vi.fn(async () => {
      status = { phase: 'running' }
      return client
    }),
    mountWorkspace: vi.fn(async (key: string) => `/workspace/${key}`),
    unmountWorkspace: vi.fn(async () => undefined),
    stop: vi.fn(async () => {
      status = { phase: 'idle' }
    }),
    sync: vi.fn(async () => undefined),
    onStatusChange: vi.fn(() => () => undefined),
    onLog: vi.fn(() => () => undefined)
  }

  return {
    files,
    hosts,
    generations,
    requests,
    submitResults,
    planReads,
    securityEvents,
    invocationOpts,
    securityEnvs,
    enforcedPaths,
    enforcedCommands,
    originalArgs,
    openedStorageNames,
    client,
    driver,
    faux: undefined as unknown as import('@earendil-works/pi-ai').FauxProviderHandle,
    sessionDeps: undefined as unknown as SessionHostDeps,
    currentHost: undefined as unknown as SessionHost,
    storageRoot: '',
    failSeal: false,
    failCommit: false,
    recordSecurity: false,
    recordOriginal: false,
    currentSession(sessionId: string): DurableSession {
      const list = generations.get(sessionId)
      if (!list?.length) throw new Error(`Session ${sessionId} has not been opened`)
      return list.at(-1)!
    },
    reset() {
      files.clear()
      hosts.length = 0
      generations.clear()
      requests.length = 0
      submitResults.length = 0
      planReads.length = 0
      securityEvents.length = 0
      invocationOpts.length = 0
      securityEnvs.length = 0
      enforcedPaths.length = 0
      enforcedCommands.length = 0
      originalArgs.length = 0
      openedStorageNames.length = 0
      status = { phase: 'idle' }
      this.failSeal = false
      this.failCommit = false
      this.recordSecurity = false
      this.recordOriginal = false
      this.faux = undefined as unknown as import('@earendil-works/pi-ai').FauxProviderHandle
      this.sessionDeps = undefined as unknown as SessionHostDeps
      this.currentHost = undefined as unknown as SessionHost
      this.storageRoot = ''
      for (const fn of Object.values(client)) fn.mockClear()
      for (const fn of Object.values(driver)) fn.mockClear()
    }
  }
})

vi.mock('@capacitor/core', () => ({
  Capacitor: { isNativePlatform: () => false },
  registerPlugin: () => ({ openExternal: vi.fn(async () => ({ success: true })) })
}))

vi.mock('@earendil-works/pi-durable/storage/indexeddb', async () => {
  const { openNodeSqliteStorage } = await import('@earendil-works/pi-durable/storage/sqlite/node')
  return {
    IndexedDbStorage: {
      open: vi.fn(async (name: string) => {
        mocks.openedStorageNames.push(name)
        return await openNodeSqliteStorage(join(mocks.storageRoot, `${name}.sqlite`))
      }),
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
      mocks.requests.length = 0
      return registry
    }),
    createRedactionCrypto: vi.fn((options: Parameters<typeof actual.createRedactionCrypto>[0]) => {
      const host = actual.createRedactionCrypto(options)
      const seal = host.vault.seal.bind(host.vault)
      host.vault.seal = (value) => {
        if (mocks.failSeal) throw new Error('injected seal failure')
        return seal(value)
      }
      return host
    }),
    createAskTool: vi.fn((options: Parameters<typeof actual.createAskTool>[0]) => {
      const tool = actual.createAskTool(options)
      const execute = tool.execute.bind(tool)
      vi.spyOn(tool, 'execute').mockImplementation(async (args, api, context) => {
        if (mocks.recordOriginal) {
          mocks.securityEvents.push('original:ask')
          mocks.originalArgs.push({ tool: 'ask', args })
        }
        return await execute(args, api, context)
      })
      return tool
    }),
    createTaskListTool: vi.fn((options: Parameters<typeof actual.createTaskListTool>[0] = {}) => {
      const tool = actual.createTaskListTool(options)
      const execute = tool.execute.bind(tool)
      vi.spyOn(tool, 'execute').mockImplementation(async (args, api, context) => {
        if (mocks.recordOriginal) {
          mocks.securityEvents.push('original:update_plan')
          mocks.originalArgs.push({ tool: TASK_LIST_TOOL_NAME, args })
        }
        return await execute(args, api, context)
      })
      return tool
    }),
    readTaskList: vi.fn(async (session: DurableSession, beforeToolCallId?: string) => {
      mocks.planReads.push({ session, callId: beforeToolCallId })
      return await actual.readTaskList(session, beforeToolCallId)
    }),
    createSecurityContext: vi.fn((...args: Parameters<typeof actual.createSecurityContext>) => {
      mocks.securityEnvs.push({
        ...(args[1] as { host?: string; platform?: string; workspaceDir?: string })
      })
      const context = actual.createSecurityContext(...args)
      const invocation = context.enforceInvocation.bind(context)
      vi.spyOn(context, 'enforceInvocation').mockImplementation(async (opts) => {
        if (mocks.recordSecurity) {
          mocks.securityEvents.push('invocation')
          mocks.invocationOpts.push(opts)
        }
        return await invocation(opts)
      })
      const path = context.enforcePath.bind(context)
      vi.spyOn(context, 'enforcePath').mockImplementation(async (...pathArgs) => {
        mocks.enforcedPaths.push({ mode: pathArgs[0], path: pathArgs[1], opts: pathArgs[2] })
        if (mocks.recordSecurity) mocks.securityEvents.push('path')
        return await path(...pathArgs)
      })
      const command = context.enforceCommand.bind(context)
      vi.spyOn(context, 'enforceCommand').mockImplementation(async (...commandArgs) => {
        mocks.enforcedCommands.push({
          command: commandArgs[0].command,
          ...(commandArgs[0].cwd === undefined ? {} : { cwd: commandArgs[0].cwd }),
          ...(commandArgs[0].sandboxed === undefined ? {} : { sandboxed: commandArgs[0].sandboxed })
        })
        if (mocks.recordSecurity) mocks.securityEvents.push('command')
        return await command(...commandArgs)
      })
      return context
    }),
    createSessionHost: vi.fn((deps: SessionHostDeps) => {
      mocks.sessionDeps = deps
      const host = actual.createSessionHost(deps)
      mocks.hosts.push(host)
      mocks.currentHost = host
      const instrument = (session: DurableSession): DurableSession => {
        const list = mocks.generations.get(session.sessionId) ?? []
        if (list.includes(session)) return session
        list.push(session)
        mocks.generations.set(session.sessionId, list)
        const submitUser = session.submitUser.bind(session)
        vi.spyOn(session, 'submitUser').mockImplementation(async (...submitArgs) => {
          const result = await submitUser(...submitArgs)
          mocks.submitResults.push(result)
          return result
        })
        const commit = session.harness.commit.bind(session.harness)
        vi.spyOn(session.harness, 'commit').mockImplementation(async (...commitArgs) => {
          if (mocks.failCommit) throw new Error('injected commit failure')
          return await commit(...commitArgs)
        })
        return session
      }
      const open = host.open.bind(host)
      vi.spyOn(host, 'open').mockImplementation(async (sessionId) =>
        instrument(await open(sessionId))
      )
      const peek = host.peek.bind(host)
      vi.spyOn(host, 'peek').mockImplementation(async (sessionId) => {
        const session = await peek(sessionId)
        return session ? instrument(session) : undefined
      })
      return host
    })
  }
})

vi.mock('../../runtime/iosUnkernelExecDriver', () => ({
  iosUnkernelExecDriver: mocks.driver
}))
vi.mock('../iosNativeFs', () => ({
  readHostText: vi.fn(async (path: string) => mocks.files.get(path) ?? null),
  writeHostText: vi.fn(async (path: string, text: string) => {
    mocks.files.set(path, text)
  })
}))
vi.mock('../iosStreamFetch', () => ({ installIosNativeFetch: vi.fn() }))
vi.mock('../iosLayoutMetrics', () => ({ notifyIosAppReady: vi.fn() }))

import { createIosWindowApi } from '../iosApiBridge'

function seedFauxState(): void {
  const now = Date.now()
  mocks.files.set(
    'ios-settings.json',
    JSON.stringify({
      'general.defaultProvider': 'faux',
      'general.defaultModel': 'faux-1'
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
  mocks.files.set(STATE_FILE, '{}')
}

async function createApi(): Promise<ShuviXAPI> {
  return (await createIosWindowApi()) as unknown as ShuviXAPI
}

async function setupSession(): Promise<{
  api: ShuviXAPI
  sessionId: string
  session: DurableSession
}> {
  const api = await createApi()
  const { id } = await api.session.create({ title: 'Interaction' })
  const info = await api.agent.getInfo(id, { ensure: true })
  expect(info).not.toBeNull()
  return { api, sessionId: id, session: mocks.currentSession(id) }
}

function queue(...steps: FauxResponseStep[]): void {
  const recorded = steps.map(
    (step): FauxResponseStep =>
      async (context, options, state, model) => {
        mocks.requests.push({
          messages: [...context.messages],
          // faux 收到的是 TranscriptContext：Context.tools 已规范化进 system messages。
          tools: getCurrentTools(context.messages),
          modelId: model.id
        })
        return typeof step === 'function' ? await step(context, options, state, model) : step
      }
  )
  mocks.faux.appendResponses(recorded)
}

function inputWaiter(session: DurableSession): {
  requested: Promise<InputRequest>
  off(): void
} {
  const next = deferred<InputRequest>()
  const off = session.subscribeInputs({ onRequest: (request) => next.resolve(request) })
  return { requested: next.promise, off }
}

async function execute(
  tool: ToolRegistration,
  args: unknown,
  callId: string
): Promise<ToolExecutionResult> {
  return (await tool.execute(args, { callId } as never, {} as never)) as ToolExecutionResult
}

function outputText(result: ToolExecutionResult): string {
  return (result.output ?? [])
    .flatMap((block) => (block.type === 'text' ? [block.text] : []))
    .join('\n')
}

async function transcriptJson(session: DurableSession): Promise<string> {
  return JSON.stringify(await allEntries(await session.currentConversation()))
}

async function toolResults(
  session: DurableSession
): Promise<Array<{ id: string; text: string; isError: boolean }>> {
  return (await allEntries(await session.currentConversation()))
    .filter((entry) => entry.kind === 'pi.tool-result')
    .map((entry) => {
      const message = entry.model?.[0] as import('@earendil-works/pi-ai').ToolResultMessage
      return {
        id: message.toolCallId,
        text: messageText(message),
        isError: message.isError === true
      }
    })
}

async function restartApi(): Promise<ShuviXAPI> {
  await mocks.currentHost.closeAll()
  return await createApi()
}

beforeAll(async () => {
  await initShellParser(loadShellParserWasmFromNodeModules())
})

beforeEach(async () => {
  mocks.reset()
  mocks.storageRoot = await mkdtemp(join(tmpdir(), 'shuvix-ios-interaction-'))
  vi.spyOn(iosShellParser, 'ensureReady').mockResolvedValue(undefined)
  seedFauxState()
})

afterEach(async () => {
  for (const host of [...mocks.hosts]) await host.closeAll()
  await rm(mocks.storageRoot, { recursive: true, force: true })
  vi.restoreAllMocks()
})

describe('iosApiBridge · 共享交互工具目录与 lock', () => {
  it('目录、实际装配与真实 lock 各含且仅含一次 ask/update_plan，元数据对齐共享基线', async () => {
    const { api, sessionId, session } = await setupSession()
    const listed = await api.tools.list()
    const definitions = await api.tools.definitions()
    const info = await api.agent.getInfo(sessionId)
    const built = await mocks.sessionDeps.toolHost.buildBuiltinTools({
      sessionId,
      sandboxed: true
    })
    const askBaseline = createAskTool({ requestUserInput: vi.fn() })
    const planBaseline = createTaskListTool()

    for (const [name, baseline] of [
      ['ask', askBaseline],
      [TASK_LIST_TOOL_NAME, planBaseline]
    ] as const) {
      expect(listed.filter((tool) => tool.name === name)).toHaveLength(1)
      expect(definitions.filter((tool) => tool.name === name)).toHaveLength(1)
      expect(built.filter((tool) => tool.name === name)).toHaveLength(1)
      expect(info?.tools.filter((tool) => tool.name === name)).toHaveLength(1)
      const actual = built.find((tool) => tool.name === name)!
      const lockTool = info!.tools.find((tool) => tool.name === name)!
      const definition = definitions.find((tool) => tool.name === name)!
      const listRow = listed.find((tool) => tool.name === name)!
      expect(actual.parameters).toBe(baseline.parameters)
      expect(actual.description).toBe(baseline.description)
      expect(actual.replay).toBe('safe')
      expect(actual.callers).toEqual(baseline.callers)
      expect(definition.parameters).toEqual(baseline.parameters)
      expect(lockTool.description).toBe(baseline.description)
      expect(lockTool.parameters).toEqual(
        Object.keys((baseline.parameters as { properties: Record<string, unknown> }).properties)
      )
      expect(lockTool.label).toBe(listRow.label)
      expect(definition.label).toBe(listRow.label)
      const presentation = BUILTIN_TOOL_PRESENTATIONS[name].presentation
      expect(definition.icon).toBe(presentation?.icon)
      expect(definition.iconColor).toBe(presentation?.iconColor)
    }
    expect(listed.find((tool) => tool.name === 'ask')?.hint).toBe(zhLocale.tool.askHint)
    expect(listed.find((tool) => tool.name === TASK_LIST_TOOL_NAME)?.hint).toBe(
      zhLocale.tool.taskListHint
    )
    const presentations = await api.tools.presentations()
    expect(presentations.ask?.icon).toBe(BUILTIN_TOOL_PRESENTATIONS.ask.presentation?.icon)
    expect(presentations[TASK_LIST_TOOL_NAME]?.iconColor).toBe(
      BUILTIN_TOOL_PRESENTATIONS[TASK_LIST_TOOL_NAME].presentation?.iconColor
    )
    expect(session.lock?.toolNames.filter((name) => name === 'ask')).toHaveLength(1)
    expect(session.lock?.toolNames.filter((name) => name === TASK_LIST_TOOL_NAME)).toHaveLength(1)
  })

  it('getInfo ensure 只创建真实 agent/工具表，不请求 LLM；context fallback 工具数等于目录', async () => {
    const api = await createApi()
    const definitions = await api.tools.definitions()
    const fallback = await api.agent.contextStatus('not-persisted')
    // definitions 额外含 codemode 只读展示项；contextStatus fallback 传的是 catalogTools（不含 codemode）的数量
    expect(definitions.map((d) => d.name)).toContain('codemode')
    expect(fallback.toolCount).toBe(definitions.filter((d) => d.name !== 'codemode').length)
    expect(fallback.toolCount).toBe(14)

    const { id } = await api.session.create({ title: 'Ensure only' })
    expect(mocks.requests).toHaveLength(0)
    const info = await api.agent.getInfo(id, { ensure: true })
    expect(info?.tools.map((tool) => tool.name).sort()).toEqual(
      definitions
        .map((tool) => tool.name)
        .filter((name) => name !== 'delete' && name !== 'move')
        .sort()
    )
    expect(mocks.requests).toHaveLength(0)
    // 运行中的 contextStatus.toolCount 是运行时 lock 的实际工具数（含内置 SSH MCP 工具），与 agentInfo.tools 列表口径不同
    expect((await api.agent.contextStatus(id)).toolCount).toBe(
      mocks.currentSession(id).lock!.toolNames.length
    )
  })

  it('真实 SessionHost 模型请求里的 ask fields schema 保留 key/label/type 及三者 required', async () => {
    const { api, sessionId } = await setupSession()
    queue(answer('schema inspected'))

    expect(await api.agent.prompt({ sessionId, text: 'inspect the tool schema' })).toEqual({
      success: true
    })
    expect(mocks.requests).toHaveLength(1)
    const ask = mocks.requests[0].tools.find((tool) => tool.name === 'ask')
    expect(ask).toBeDefined()
    type Schema = {
      properties?: Record<string, Schema>
      items?: Schema
      required?: string[]
    }
    const parameters = ask!.parameters as Schema
    const fieldItems = parameters.properties?.fields?.items
    expect(fieldItems?.properties).toBeDefined()
    expect(Object.keys(fieldItems?.properties ?? {})).toEqual(
      expect.arrayContaining(['key', 'label', 'type'])
    )
    expect(fieldItems?.required).toEqual(expect.arrayContaining(['key', 'label', 'type']))
  })
})

describe('iosApiBridge · ask choice/other', () => {
  it('pending choice 与 callId 一致且经 API 可见；应答前不落定，selections 后继续且只请求两次', async () => {
    const { api, sessionId, session } = await setupSession()
    const waiter = inputWaiter(session)
    queue(callTool('ask', CHOICE_ARGS, 'choice-call'), answer('after choice'))
    let settled = false
    const running = api.agent.prompt({ sessionId, text: 'choose' }).then((result) => {
      settled = true
      return result
    })
    const request = await withTimeout(waiter.requested, 5000, 'choice request')

    expect(request).toMatchObject({ id: 'choice-call', kind: 'choice', toolName: 'ask' })
    expect((await api.agent.pendingInputs!())[sessionId]).toEqual([request])
    expect(await api.agent.askCounts()).toEqual({ [sessionId]: 1 })
    await Promise.resolve()
    expect(settled).toBe(false)
    expect(mocks.requests).toHaveLength(1)

    expect(
      await api.agent.respondToInput({
        sessionId,
        requestId: 'choice-call',
        response: { kind: 'choice', selections: ['A'] }
      })
    ).toEqual({ success: true })
    expect(await withTimeout(running, 5000, 'choice round')).toEqual({ success: true })
    expect(mocks.requests).toHaveLength(2)
    expect(JSON.stringify(mocks.requests[1].messages)).toContain('User selected: A')
    expect(await api.agent.askCounts()).toEqual({})
    expect(
      await api.agent.respondToInput({
        sessionId,
        requestId: 'choice-call',
        response: { kind: 'choice', selections: ['B'] }
      })
    ).toEqual({ success: false })
    waiter.off()
  })

  it('other 文本反馈使用共享文案进入下一次真实 faux 请求', async () => {
    const { api, sessionId, session } = await setupSession()
    const waiter = inputWaiter(session)
    queue(callTool('ask', CHOICE_ARGS, 'other-call'), answer('after feedback'))
    const running = api.agent.prompt({ sessionId, text: 'choose' })
    await withTimeout(waiter.requested, 5000, 'other request')

    expect(
      await api.agent.respondToInput({
        sessionId,
        requestId: 'other-call',
        response: { kind: 'other', text: 'neither, explain the tradeoff' }
      })
    ).toEqual({ success: true })
    expect(await running).toEqual({ success: true })
    expect(JSON.stringify(mocks.requests[1].messages)).toContain(
      'User did not select any option and responded with feedback instead:\\nneither, explain the tradeoff'
    )
    expect(mocks.requests).toHaveLength(2)
    waiter.off()
  })
})

describe('iosApiBridge · ask fields 与 redaction', () => {
  it('text 原样、secret 仅占位符入 durable/后续请求；write/bash 本地还原且 resolve 可取回', async () => {
    const { api, sessionId, session } = await setupSession()
    const waiter = inputWaiter(session)
    let placeholder = ''
    queue(
      callTool('ask', FORM_ARGS, 'form-call'),
      async (context) => {
        const seen = JSON.stringify(context.messages)
        placeholder = seen.match(/\{\{REDACTED_SECRET_[a-z2-7]{8}\}\}/)?.[0] ?? ''
        expect(placeholder).not.toBe('')
        expect(seen).toContain('username: alice')
        expect(seen).not.toContain(SECRET)
        return callTool(
          'write',
          { path: 'secret.txt', content: `username=alice; password=${placeholder}` },
          'write-secret'
        )
      },
      async () =>
        callTool(
          'bash',
          { command: `printf '%s' '${placeholder}'`, description: 'use restored secret' },
          'bash-secret'
        ),
      answer('done')
    )
    const running = api.agent.prompt({ sessionId, text: 'ask credentials' })
    const request = await withTimeout(waiter.requested, 5000, 'form request')
    expect(request).toMatchObject({ id: 'form-call', kind: 'form' })

    expect(
      await api.agent.respondToInput({
        sessionId,
        requestId: 'form-call',
        response: { kind: 'form', values: { username: 'alice', password: SECRET } }
      })
    ).toEqual({ success: true })
    expect(await withTimeout(running, 8000, 'form/write/bash round')).toEqual({ success: true })

    expect(mocks.requests).toHaveLength(4)
    for (const request of mocks.requests)
      expect(JSON.stringify(request.messages)).not.toContain(SECRET)
    expect(await transcriptJson(session)).not.toContain(SECRET)
    expect(await transcriptJson(session)).toContain(placeholder)
    expect(mocks.files.get(STATE_FILE)).not.toContain(SECRET)
    expect(await api.redaction.resolve({ sessionId, placeholders: [placeholder] })).toEqual({
      [placeholder]: { category: 'SECRET', value: SECRET }
    })
    const write = vi
      .mocked(mocks.client.writeBytes)
      .mock.calls.find(([path]) => path === `/workspace/session-${sessionId}/secret.txt`)
    expect(new TextDecoder().decode(write?.[1])).toBe(`username=alice; password=${SECRET}`)
    const bash = vi
      .mocked(mocks.client.execSpawn)
      .mock.calls.find(
        ([options]) => options.argv.includes('bash-secret') || options.argv[2]?.includes(SECRET)
      )
    expect(bash?.[0].argv[2]).toContain(SECRET)
    expect(bash?.[0].argv[2]).not.toContain(placeholder)
    waiter.off()
  })

  it.each(['seal', 'commit'] as const)(
    '%s 失败：API 失败、pending 保留、无第二次请求/泄漏；清故障后同 requestId 重试成功',
    async (failure) => {
      const { api, sessionId, session } = await setupSession()
      const waiter = inputWaiter(session)
      queue(callTool('ask', FORM_ARGS, `form-${failure}`), answer('recovered'))
      const running = api.agent.prompt({ sessionId, text: 'ask credentials' })
      await withTimeout(waiter.requested, 5000, `${failure} request`)
      if (failure === 'seal') mocks.failSeal = true
      else mocks.failCommit = true

      expect(
        await api.agent.respondToInput({
          sessionId,
          requestId: `form-${failure}`,
          response: { kind: 'form', values: { username: 'alice', password: SECRET } }
        })
      ).toEqual({ success: false })
      expect(session.pendingInputs().map((request) => request.id)).toEqual([`form-${failure}`])
      expect(mocks.requests).toHaveLength(1)
      expect(await transcriptJson(session)).not.toContain(SECRET)
      expect(mocks.files.get(STATE_FILE)).not.toContain(SECRET)

      mocks.failSeal = false
      mocks.failCommit = false
      expect(
        await api.agent.respondToInput({
          sessionId,
          requestId: `form-${failure}`,
          response: { kind: 'form', values: { username: 'alice', password: SECRET } }
        })
      ).toEqual({ success: true })
      expect(await withTimeout(running, 5000, `${failure} retry`)).toEqual({ success: true })
      expect(mocks.requests).toHaveLength(2)
      expect(await transcriptJson(session)).not.toContain(SECRET)
      expect(
        await api.agent.respondToInput({
          sessionId,
          requestId: `form-${failure}`,
          response: { kind: 'form', values: { username: 'alice', password: SECRET } }
        })
      ).toEqual({ success: false })
      expect(
        await api.agent.respondToInput({
          sessionId,
          requestId: 'expired-request',
          response: { kind: 'choice', selections: [] }
        })
      ).toEqual({ success: false })
      waiter.off()
    }
  )

  it('abort 撤销 pending、prompt 按 aborted 落定且无第二次请求，事后应答 false', async () => {
    const { api, sessionId, session } = await setupSession()
    const waiter = inputWaiter(session)
    queue(callTool('ask', CHOICE_ARGS, 'abort-ask'), answer('must not run'))
    const running = api.agent.prompt({ sessionId, text: 'choose' })
    await withTimeout(waiter.requested, 5000, 'abort request')

    expect(await api.agent.abort(sessionId)).toEqual({ success: true })
    expect(await withTimeout(running, 5000, 'abort round')).toEqual({ success: true })
    expect(mocks.submitResults.at(-1)).toEqual({ cutShort: 'aborted' })
    expect(session.pendingInputs()).toEqual([])
    expect(await api.agent.askCounts()).toEqual({})
    expect(mocks.requests).toHaveLength(1)
    expect(
      await api.agent.respondToInput({
        sessionId,
        requestId: 'abort-ask',
        response: { kind: 'choice', selections: ['A'] }
      })
    ).toEqual({ success: false })
    waiter.off()
  })
})

describe('iosApiBridge · update_plan 真实会话', () => {
  it('items→非法推进→advance→done/start：reader 拿当前 DS/callId，非法不改旧状态，投影与 reader 一致且正常收尾 done', async () => {
    const { api, sessionId, session } = await setupSession()
    queue(
      callTool(
        TASK_LIST_TOOL_NAME,
        { items: PLAN_ITEMS.map((item) => ({ ...item })) },
        'plan-items'
      ),
      callTool(TASK_LIST_TOOL_NAME, { done: [99] }, 'plan-invalid'),
      callTool(TASK_LIST_TOOL_NAME, { advance: true }, 'plan-advance'),
      callTool(TASK_LIST_TOOL_NAME, { done: [2], start: 3 }, 'plan-done-start'),
      answer('finished')
    )

    expect(await api.agent.prompt({ sessionId, text: 'plan the work' })).toEqual({ success: true })
    const results = await toolResults(session)
    expect(results.map((result) => result.id)).toEqual([
      'plan-items',
      'plan-invalid',
      'plan-advance',
      'plan-done-start'
    ])
    expect(results[1]).toMatchObject({ isError: true })
    expect(
      mocks.planReads.map(({ session: readSession, callId }) => [readSession, callId])
    ).toEqual([
      [session, 'plan-invalid'],
      [session, 'plan-advance'],
      [session, 'plan-done-start']
    ])
    const current = await readTaskList(session)
    expect(current).toEqual([
      { content: 'Inspect', status: 'completed' },
      { content: 'Implement', status: 'completed' },
      { content: 'Verify', status: 'in_progress' }
    ])
    const snapshot = taskListOfMessages((await session.viewSnapshot()).messages)
    expect(snapshot?.items).toEqual(current)
    expect(snapshot?.endedWithAnswer).toBe(true)
    expect(taskListDisplay(snapshot!, false)).toEqual({
      phase: 'done',
      items: current!.map((item) => ({ ...item, status: 'completed' }))
    })
    // 没有由测试或宿主伪造额外的收尾 update_plan 调用。
    expect(results).toHaveLength(4)
  })

  it('abort 收尾 stopped：投影与 readTaskList 一致，不补额外 update_plan', async () => {
    const { api, sessionId, session } = await setupSession()
    const stall = stalled()
    queue(
      callTool(
        TASK_LIST_TOOL_NAME,
        { items: PLAN_ITEMS.map((item) => ({ ...item })) },
        'plan-stop'
      ),
      stall.step
    )
    const running = api.agent.prompt({ sessionId, text: 'plan then stop' })
    await withTimeout(stall.reached, 5000, 'stalled request after plan')

    await api.agent.abort(sessionId)
    expect(await running).toEqual({ success: true })
    expect(mocks.submitResults.at(-1)).toEqual({ cutShort: 'aborted' })
    const current = await readTaskList(session)
    expect(current).toEqual(PLAN_ITEMS.map((item) => ({ ...item })))
    const snapshot = taskListOfMessages((await session.viewSnapshot()).messages)
    expect(snapshot?.items).toEqual(current)
    expect(snapshot?.endedWithAnswer).toBe(false)
    expect(taskListDisplay(snapshot!, false)).toEqual({ phase: 'stopped', items: current })
    expect((await toolResults(session)).map((result) => result.id)).toEqual(['plan-stop'])
    expect(mocks.requests).toHaveLength(2)
  })
})

describe('iosApiBridge · 晚绑定与 wrapper 顺序', () => {
  it('无当前会话：ask isError 且不建 pending/存储；update_plan items 成功、advance 无列表失败', async () => {
    await createApi()
    const tools = await mocks.sessionDeps.toolHost.buildBuiltinTools({
      sessionId: 'late-session',
      sandboxed: true
    })
    const ask = tools.find((tool) => tool.name === 'ask')!
    const plan = tools.find((tool) => tool.name === TASK_LIST_TOOL_NAME)!
    const openedBefore = mocks.openedStorageNames.length

    const asked = await execute(ask, CHOICE_ARGS, 'late-ask')
    expect(asked.isError).toBe(true)
    expect(outputText(asked)).toContain('Session late-session is not active')
    expect(mocks.currentHost.openSessionIds()).not.toContain('late-session')
    expect(mocks.openedStorageNames).toHaveLength(openedBefore)
    const items = await execute(
      plan,
      { items: [{ content: 'Standalone', status: 'in_progress' }] },
      'late-items'
    )
    expect(items.isError).not.toBe(true)
    expect(outputText(items)).toBe('Plan shown (1 step).')
    const advanced = await execute(plan, { advance: true }, 'late-advance')
    expect(advanced.isError).toBe(true)
    expect(outputText(advanced)).toContain('No task list in this request yet')
    expect(mocks.openedStorageNames).toHaveLength(openedBefore)
  })

  it.each(['ask', TASK_LIST_TOOL_NAME])(
    '%s wrapper：restore→invocation→原工具，不进 path/command，restored 元数据保留',
    async (name) => {
      const { sessionId, session } = await setupSession()
      const [masked] = await session.redaction!.maskComposerTexts(
        [SECRET],
        [{ value: SECRET, category: 'SECRET' }]
      )
      const placeholder = masked.match(/\{\{REDACTED_SECRET_[a-z2-7]{8}\}\}/)![0]
      const tools = await mocks.sessionDeps.toolHost.buildBuiltinTools({
        sessionId,
        sandboxed: true
      })
      const tool = tools.find((candidate) => candidate.name === name)!
      const originalRestore = session.redaction!.restoreJson.bind(session.redaction)
      vi.spyOn(session.redaction!, 'restoreJson').mockImplementation(async (...restoreArgs) => {
        if (mocks.recordSecurity) mocks.securityEvents.push('restore')
        return await originalRestore(...restoreArgs)
      })
      mocks.securityEvents.length = 0
      mocks.invocationOpts.length = 0
      mocks.originalArgs.length = 0
      mocks.recordSecurity = true
      mocks.recordOriginal = true
      const waiter = name === 'ask' ? inputWaiter(session) : undefined
      const args =
        name === 'ask'
          ? { ...CHOICE_ARGS, question: `Use ${placeholder}?` }
          : { items: [{ content: `Protect ${placeholder}`, status: 'in_progress' }] }
      const running = execute(tool, args, `wrap-${name}`)
      if (waiter) {
        const request = await withTimeout(waiter.requested, 5000, 'wrapped ask')
        expect(request).toMatchObject({ id: 'wrap-ask', question: `Use ${SECRET}?` })
        expect(session.respondToInput(request.id, { kind: 'choice', selections: ['A'] })).toBe(true)
      }
      const result = await running
      expect(result.isError).not.toBe(true)
      expect(mocks.securityEvents).toEqual(['restore', 'invocation', `original:${name}`])
      expect(mocks.invocationOpts.at(-1)?.restored).toEqual(['SECRET'])
      expect(JSON.stringify(mocks.originalArgs.at(-1)?.args)).toContain(SECRET)
      expect(mocks.securityEvents).not.toContain('path')
      expect(mocks.securityEvents).not.toContain('command')
      mocks.recordSecurity = false
      mocks.recordOriginal = false
      waiter?.off()
    }
  )
})

describe('iosApiBridge · SQLite 真重开', () => {
  it('lock 重建同工具，旧请求里的计划可由新 DS advance', async () => {
    const { api, sessionId, session: first } = await setupSession()
    const stall = stalled()
    queue(
      callTool(
        TASK_LIST_TOOL_NAME,
        { items: PLAN_ITEMS.map((item) => ({ ...item })) },
        'reopen-plan'
      ),
      stall.step
    )
    const running = api.agent.prompt({ sessionId, text: 'persist a plan' })
    await withTimeout(stall.reached, 5000, 'first process plan')
    expect(await readTaskList(first)).toEqual(PLAN_ITEMS.map((item) => ({ ...item })))

    const reopenedApi = await restartApi()
    expect(await running).toEqual({
      success: false,
      code: 'closed',
      error: `Session ${sessionId} is closed`
    })
    const info = await reopenedApi.agent.getInfo(sessionId, { ensure: true })
    const second = mocks.currentSession(sessionId)
    expect(second).not.toBe(first)
    expect(info?.tools.filter((tool) => tool.name === 'ask')).toHaveLength(1)
    expect(info?.tools.filter((tool) => tool.name === TASK_LIST_TOOL_NAME)).toHaveLength(1)
    expect(mocks.requests).toHaveLength(0)
    queue(
      callTool(TASK_LIST_TOOL_NAME, { advance: true }, 'reopen-advance'),
      answer('reopened and advanced')
    )
    expect(await reopenedApi.agent.continue(sessionId)).toEqual({})
    expect(mocks.planReads.at(-1)).toEqual({ session: second, callId: 'reopen-advance' })
    expect(await readTaskList(second)).toEqual([
      { content: 'Inspect', status: 'completed' },
      { content: 'Implement', status: 'in_progress' },
      { content: 'Verify', status: 'pending' }
    ] as TaskListItem[])
  })

  it('崩溃时 pending ask 由新 DS 以同一 callId 接管，旧 DS 不再持有卡片', async () => {
    const { api, sessionId, session: first } = await setupSession()
    const waiter = inputWaiter(first)
    queue(callTool('ask', CHOICE_ARGS, 'reopen-ask'))
    const running = api.agent.prompt({ sessionId, text: 'ask then crash' })
    await withTimeout(waiter.requested, 5000, 'first process ask')
    expect(first.pendingInputCount).toBe(1)

    const reopenedApi = await restartApi()
    expect(await running).toEqual({
      success: false,
      code: 'closed',
      error: `Session ${sessionId} is closed`
    })
    expect(first.pendingInputCount).toBe(0)
    await reopenedApi.agent.getInfo(sessionId, { ensure: true })
    const second = mocks.currentSession(sessionId)
    expect(second).not.toBe(first)
    expect(second.pendingInputCount).toBe(0)
    expect(mocks.requests).toHaveLength(0)
    const reopenedWaiter = inputWaiter(second)
    queue(answer('ask recovered'))
    const continuing = reopenedApi.agent.continue(sessionId)
    const reasked = await withTimeout(reopenedWaiter.requested, 5000, 'reopened ask')
    expect(reasked).toMatchObject({
      id: 'reopen-ask',
      kind: 'choice',
      question: CHOICE_ARGS.question
    })
    expect(second.pendingInputs().map((request) => request.id)).toEqual(['reopen-ask'])
    expect(first.pendingInputCount).toBe(0)
    expect(mocks.requests).toHaveLength(0)

    expect(
      await reopenedApi.agent.respondToInput({
        sessionId,
        requestId: 'reopen-ask',
        response: { kind: 'choice', selections: ['B'] }
      })
    ).toEqual({ success: true })
    expect(await withTimeout(continuing, 5000, 'reopened ask round')).toEqual({})
    expect(mocks.requests).toHaveLength(1)
    expect(JSON.stringify(mocks.requests[0].messages)).toContain('User selected: B')
    waiter.off()
    reopenedWaiter.off()
  })
})

describe('iosApiBridge · 项目路径真实执行一致性（PATH-01）', () => {
  function seedPathFixture(): void {
    const now = 1000
    const project = {
      id: 'p1',
      name: 'P1',
      path: '/work/proj',
      systemPrompt: 'PROJ PROMPT',
      settings: {},
      archivedAt: 0,
      createdAt: now,
      updatedAt: now
    }
    mocks.files.set('ios-projects.json', JSON.stringify([project]))
    const state = JSON.parse(mocks.files.get(STATE_FILE)!) as Record<string, unknown>
    const session = (
      id: string,
      extra: Record<string, unknown>,
      settings: Record<string, unknown>
    ) => ({
      id,
      title: id,
      projectId: null,
      parentId: null,
      storageKind: 'durable-sqlite-1',
      settings: {
        enabledTools: [],
        runtimeEnvId: 'ios-alpine',
        ...settings
      },
      createdAt: now,
      updatedAt: now,
      lastActiveAt: now,
      ...extra
    })
    delete state.sessions
    state.aclEntries = []
    mocks.files.set(STATE_FILE, JSON.stringify(state))
    mocks.files.set(
      'ios-sessions.json',
      JSON.stringify(
        [
          session('member', { projectId: 'p1' }, { workingDirectory: '/work/proj' }),
          session('temp', {}, { workingDirectory: '/tmp/own' }),
          session(
            'bot',
            {},
            { bot: 'helper', workProject: 'p1', workingDirectory: '/old/snapshot' }
          ),
          session('snap', {}, { workingDirectory: '/old/snapshot' })
        ],
        null,
        2
      )
    )
  }

  async function toolFor(sessionId: string, name: string): Promise<ToolRegistration> {
    const tools = await mocks.sessionDeps.toolHost.buildBuiltinTools({
      sessionId,
      sandboxed: true
    })
    const tool = tools.find((candidate) => candidate.name === name)
    if (!tool) throw new Error(`missing tool ${name}`)
    return tool
  }

  it('ROOT-01 iOS 根会话构造忽略 legacy 项目/会话 enabledTools 内置名：不扩张工具表、不崩溃', async () => {
    seedPathFixture()
    const projects = JSON.parse(mocks.files.get('ios-projects.json')!) as Array<
      Record<string, unknown>
    >
    projects[0].settings = { enabledTools: ['bash'], knowledgeBases: ['kb'] }
    mocks.files.set('ios-projects.json', JSON.stringify(projects))
    const sessions = JSON.parse(mocks.files.get('ios-sessions.json')!) as Array<{
      id: string
      settings: Record<string, unknown>
    }>
    const member = sessions.find((session) => session.id === 'member')!
    member.settings = { ...member.settings, enabledTools: ['bash'] }
    mocks.files.set('ios-sessions.json', JSON.stringify(sessions))

    const api = await createApi()
    const info = await api.agent.getInfo('member', { ensure: true })
    expect(info).not.toBeNull()
    const lock = mocks.currentSession('member').lock!
    const definitions = await api.tools.definitions()
    expect(lock.toolNames.filter((name) => name === 'bash')).toHaveLength(1)
    // lock 里另有默认启用的内置 SSH MCP 工具；内置静态工具集合本身不因 legacy enabledTools 扩张
    const lockBuiltinTools = [...lock.toolNames].filter((name) => !name.startsWith('mcp__')).sort()
    expect(lockBuiltinTools).toEqual(
      definitions
        .map((tool) => tool.name)
        .filter((name) => name !== 'delete' && name !== 'move')
        .sort()
    )
    expect(lock.toolNames).toContain('mcp__ssh__exec')
    expect((await api.agent.init({ sessionId: 'member' }))?.success).toBe(true)
  })

  it('成员会话在 agent.init / resolveAgentConfig / prompt / ACL / 工具 cwd / 安全上下文使用项目路径；路径更新后同一会话立即生效；临时与快照会话保持自身路径', async () => {
    seedPathFixture()
    const api = await createApi()
    for (const id of ['member', 'temp', 'snap']) {
      await api.agent.getInfo(id, { ensure: true })
    }
    await api.project.getById('p1')

    // 初始：成员实时解析项目路径
    expect((await api.session.getById('member'))?.workingDirectory).toBe('/work/proj')
    expect((await api.agent.init({ sessionId: 'member' }))?.workingDirectory).toBe('/work/proj')
    expect(
      (await api.session.listAcl('member')).some(
        (entry) => entry.source === 'workdir' && entry.target === '/work/proj'
      )
    ).toBe(true)
    const initialConfig = await mocks.sessionDeps.resolveAgentConfig('member')
    expect(initialConfig.cwd).toBe('/work/proj')
    const initialPrompt = await mocks.sessionDeps.promptBlocks!({
      sessionId: 'member',
      kind: 'root',
      cwd: initialConfig.cwd ?? '',
      toolNames: []
    })
    expect(await mocks.sessionDeps.promptHost!.resolveProjectPrompt!('member')).toContain(
      'PROJ PROMPT'
    )
    expect(initialPrompt.environment).toContain('/workspace/p1')

    // 工具在 Unkernel 内执行于强制挂载点 /workspace/p1，而安全上下文与 ACL 按宿主原生路径 /work/proj 判定
    mocks.recordSecurity = true
    const readTool = await toolFor('member', 'read')
    const writeTool = await toolFor('member', 'write')
    const lsTool = await toolFor('member', 'ls')
    const grepTool = await toolFor('member', 'grep')
    const globTool = await toolFor('member', 'glob')
    const bashTool = await toolFor('member', 'bash')
    mocks.client.stat.mockClear()
    mocks.client.readBytes.mockClear()
    mocks.client.writeBytes.mockClear()
    mocks.client.listFiles.mockClear()
    mocks.client.grep.mockClear()
    mocks.client.execSpawn.mockClear()

    await execute(readTool, { path: 'notes.md' }, 'path-read')
    expect(mocks.driver.mountWorkspace).toHaveBeenCalledWith('p1', '/work/proj', expect.any(Object))
    expect(mocks.client.stat.mock.calls.at(-1)?.[0]).toBe('/workspace/p1/notes.md')
    await execute(writeTool, { path: 'out.txt', content: 'x' }, 'path-write')
    expect(mocks.client.writeBytes.mock.calls.at(-1)?.[0]).toBe('/workspace/p1/out.txt')
    await execute(lsTool, {}, 'path-ls')
    expect(mocks.client.listFiles.mock.calls.at(-1)?.[0].cwd).toBe('/workspace/p1')
    await execute(lsTool, { path: 'sub' }, 'path-ls-rel')
    expect(mocks.client.listFiles.mock.calls.at(-1)?.[0].cwd).toBe('/workspace/p1/sub')
    await execute(grepTool, { pattern: 'x' }, 'path-grep')
    expect(mocks.client.grep.mock.calls.at(-1)?.[0].cwd).toBe('/workspace/p1')
    await execute(globTool, { pattern: '*.ts' }, 'path-glob')
    expect(mocks.client.listFiles.mock.calls.at(-1)?.[0].cwd).toBe('/workspace/p1')
    const bashDefault = await execute(bashTool, { command: 'pwd', description: 'pwd' }, 'path-bash')
    expect(mocks.client.execSpawn.mock.calls.at(-1)?.[0].cwd).toBe('/workspace/p1')
    expect((bashDefault.details as { cwd?: string } | undefined)?.cwd).toBe('/workspace/p1')
    const bashRelative = await execute(
      bashTool,
      { command: 'pwd', description: 'pwd rel', cwd: 'sub' },
      'path-bash-rel'
    )
    expect(mocks.client.execSpawn.mock.calls.at(-1)?.[0].cwd).toBe('/workspace/p1/sub')
    expect((bashRelative.details as { cwd?: string } | undefined)?.cwd).toBe('/workspace/p1/sub')
    expect(mocks.enforcedPaths.some((entry) => entry.path === '/work/proj/notes.md')).toBe(true)
    expect(mocks.enforcedPaths.some((entry) => entry.path === '/work/proj/out.txt')).toBe(true)
    expect(mocks.enforcedCommands.some((entry) => entry.cwd === '/work/proj')).toBe(true)
    expect(mocks.enforcedCommands.some((entry) => entry.cwd === '/work/proj/sub')).toBe(true)
    expect(mocks.securityEnvs.at(-1)?.workspaceDir).toBe('/work/proj')

    // 临时会话 / 仅有旧快照的会话使用自身宿主路径并挂载到 /workspace/session-<id>
    expect((await api.session.getById('temp'))?.workingDirectory).toBe('/tmp/own')
    expect((await mocks.sessionDeps.resolveAgentConfig('temp')).cwd).toBe('/tmp/own')
    expect((await api.session.getById('snap'))?.workingDirectory).toBe('/old/snapshot')
    expect((await mocks.sessionDeps.resolveAgentConfig('snap')).cwd).toBe('/old/snapshot')
    const tempTools = await mocks.sessionDeps.toolHost.buildBuiltinTools({
      sessionId: 'temp',
      sandboxed: true
    })
    const tempRead = tempTools.find((candidate) => candidate.name === 'read')!
    const tempBash = tempTools.find((candidate) => candidate.name === 'bash')!
    mocks.client.stat.mockClear()
    mocks.client.execSpawn.mockClear()
    await execute(tempRead, { path: 'temp.txt' }, 'temp-read')
    expect(mocks.driver.mountWorkspace).toHaveBeenCalledWith(
      'session-temp',
      '/tmp/own',
      expect.any(Object)
    )
    expect(mocks.client.stat.mock.calls.at(-1)?.[0]).toBe('/workspace/session-temp/temp.txt')
    await execute(tempBash, { command: 'pwd', description: 'temp' }, 'temp-bash')
    expect(mocks.client.execSpawn.mock.calls.at(-1)?.[0].cwd).toBe('/workspace/session-temp')

    const beforeState = JSON.parse(mocks.files.get('ios-sessions.json')!) as Array<{
      id: string
      settings: Record<string, unknown>
    }>
    const memberBefore = JSON.stringify(
      beforeState.find((session) => session.id === 'member')?.settings
    )

    // 路径更新：同一会话立即生效（含已构建工具对象与安全上下文）
    await api.project.update({ id: 'p1', path: '/work/proj2' })
    expect((await api.session.getById('member'))?.workingDirectory).toBe('/work/proj2')
    expect((await api.agent.init({ sessionId: 'member' }))?.workingDirectory).toBe('/work/proj2')
    expect(
      (await api.session.listAcl('member')).some(
        (entry) => entry.source === 'workdir' && entry.target === '/work/proj2'
      )
    ).toBe(true)
    const afterConfig = await mocks.sessionDeps.resolveAgentConfig('member')
    expect(afterConfig.cwd).toBe('/work/proj2')
    const afterPrompt = await mocks.sessionDeps.promptBlocks!({
      sessionId: 'member',
      kind: 'root',
      cwd: afterConfig.cwd ?? '',
      toolNames: []
    })
    expect(afterPrompt.environment).toContain('/workspace/p1')

    mocks.client.stat.mockClear()
    mocks.client.writeBytes.mockClear()
    mocks.client.listFiles.mockClear()
    mocks.client.grep.mockClear()
    mocks.client.execSpawn.mockClear()
    mocks.enforcedPaths.length = 0
    mocks.enforcedCommands.length = 0
    mocks.securityEnvs.length = 0
    await execute(readTool, { path: 'after.md' }, 'after-read')
    expect(mocks.driver.mountWorkspace).toHaveBeenCalledWith(
      'p1',
      '/work/proj2',
      expect.any(Object)
    )
    expect(mocks.client.stat.mock.calls.at(-1)?.[0]).toBe('/workspace/p1/after.md')
    await execute(writeTool, { path: 'after.txt', content: 'x' }, 'after-write')
    expect(mocks.client.writeBytes.mock.calls.at(-1)?.[0]).toBe('/workspace/p1/after.txt')
    await execute(lsTool, {}, 'after-ls')
    expect(mocks.client.listFiles.mock.calls.at(-1)?.[0].cwd).toBe('/workspace/p1')
    await execute(grepTool, { pattern: 'x' }, 'after-grep')
    expect(mocks.client.grep.mock.calls.at(-1)?.[0].cwd).toBe('/workspace/p1')
    await execute(globTool, { pattern: '*.md' }, 'after-glob')
    expect(mocks.client.listFiles.mock.calls.at(-1)?.[0].cwd).toBe('/workspace/p1')
    await execute(bashTool, { command: 'pwd', description: 'after' }, 'after-bash')
    expect(mocks.client.execSpawn.mock.calls.at(-1)?.[0].cwd).toBe('/workspace/p1')
    expect(mocks.enforcedPaths.some((entry) => entry.path === '/work/proj2/after.md')).toBe(true)
    expect(mocks.enforcedCommands.some((entry) => entry.cwd === '/work/proj2')).toBe(true)
    expect(mocks.securityEnvs.at(-1)?.workspaceDir).toBe('/work/proj2')

    // 临时 / 快照会话不被项目路径影响
    expect((await api.session.getById('temp'))?.workingDirectory).toBe('/tmp/own')
    expect((await api.session.getById('snap'))?.workingDirectory).toBe('/old/snapshot')
    mocks.client.stat.mockClear()
    await execute(tempRead, { path: 'still-temp.txt' }, 'temp-read-2')
    expect(mocks.client.stat.mock.calls.at(-1)?.[0]).toBe('/workspace/session-temp/still-temp.txt')
    const snapTools = await mocks.sessionDeps.toolHost.buildBuiltinTools({
      sessionId: 'snap',
      sandboxed: true
    })
    mocks.client.stat.mockClear()
    await execute(
      snapTools.find((candidate) => candidate.name === 'read')!,
      { path: 'snap.md' },
      'snap-read'
    )
    expect(mocks.driver.mountWorkspace).toHaveBeenCalledWith(
      'session-snap',
      '/old/snapshot',
      expect.any(Object)
    )
    expect(mocks.client.stat.mock.calls.at(-1)?.[0]).toBe('/workspace/session-snap/snap.md')

    // 成员会话 storage / 元数据行不被路径更新重写
    const afterState = JSON.parse(mocks.files.get('ios-sessions.json')!) as Array<{
      id: string
      settings: Record<string, unknown>
    }>
    expect(JSON.stringify(afterState.find((session) => session.id === 'member')?.settings)).toBe(
      memberBefore
    )
  })
})
