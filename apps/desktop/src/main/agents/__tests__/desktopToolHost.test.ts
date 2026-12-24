/**
 * P1-11 —— 桌面 ToolHost（`createDesktopToolHost`）：内置工具、按 agent 解析（派发 / 技能 / MCP 惰性连接）、
 * 按锁重建、包装的选项、调用方身份（agentOf），以及档案模型解析（resolveProfileModelSpec）。编号同设计稿
 * （docs/pi-durable/p1-11-test-design.md，H11-xx）。
 *
 * P2-06（docs/pi-durable/p2-06-test-design.md，P2-06-xx）：调用方身份按对话认人 —— ToolHost 经注入的
 * `sessionOf` 拿打开着的会话、问它的 `agentIdentity(对话)`（Fx-SH：FakeSessionHost 上可设的 `identities`）。
 * 由此喂 MCP 的 callerIdOf、知识库的章与门的主体。P2-06-12 用真 McpManager + SDK 的 InMemoryTransport
 * 与一台最小的 Server 看 `_meta` 的组成（PIN-07）。
 *
 * P2-04（docs/pi-durable/p2-04-test-design.md，P2-04-xx）：派生 agent 的解析与重建（SR_D / SP_D）——
 * 资源一律按根会话、技能工具看派生名单里有没有 `skill`、canSpawn 门、附加工具（next）包装与 L1 门；
 * H11-20 / 39 / 67 改写为 P2-04-01 / 14 / 38。
 *
 * 技能（2026-10-28 起按 Claude Code / Codex 的用法）：名单里有技能工具 `skill` 就构造一次
 * `SkillTool('enabled', 项目路径)`，货架是启用着、模型可调用的全部技能（`findModelInvocable`）；档案不点名，
 * 会话勾选里的 `skill:` 条目不进名单。按锁重建是 `SkillTool({ known: 锁里的技能 }, 项目路径)`。
 *
 * 本文件是「替身模式」：包装器换成记账的恒等桩（Fx-WRAP spy），SkillTool 换成照真货架取池的桩（'enabled' →
 * findModelInvocable，{ known } → findAll ∩ 锁；构造实参可查），派发工具换成桩，mcpService 是 Fx-MCP 的 spy；
 * 注册表是**真的**（Fx-REG：与真注册项同名、同平台的桩工厂）。真包装器 / 真 SkillTool / 真派发工具那几条在
 * desktopToolHost.real.test.ts，沙箱钉子在 desktopToolHost.sandbox.test.ts。
 *
 * 重配（2026-10-26，HR-xx）：`reconfigureAgentTools` 只解析变了的那几样 —— 新勾的 MCP（真重配与创建同一条
 * 惰性连接的路，预判不连、只交回已连着的）；从不造内置 / 派发工具，2026-10-28 起也不造技能工具（货架在创建时
 * 定下，重配不动它）。
 *
 * ⚠️ SkillTool 桩自带货架（`hasSkills` / `skillNames` 都由桩取到的池决定）：一个空 `class {}` 会让
 * hasSkills 恒为 undefined、工具永不注入，用例全绿却什么都没测（见 skillToolInjection 的 mock 陷阱）。
 */
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type Mock
} from 'vitest'
import type { ToolExecutionApi, ToolRegistration } from '@earendil-works/pi-durable'
import type { Context } from '@earendil-works/chord/context'

interface SkillToolCall {
  args: unknown[]
}

const mocks = vi.hoisted(() => ({
  broadcast: vi.fn(),
  requestUserInputFor: vi.fn(),
  statusByName: vi.fn(),
  ensureServerByName: vi.fn(),
  declarationsOf: vi.fn(),
  registrationsFromDeclarations: vi.fn(),
  getRegistrationsByServerName: vi.fn(),
  findEnabled: vi.fn(),
  findModelInvocable: vi.fn(),
  findAll: vi.fn(),
  skillToolCalls: [] as SkillToolCall[],
  createAgentTool: vi.fn(),
  wrapCalls: [] as Array<{ tool: object; opts: Record<string, unknown>; wrapped: object }>,
  sandboxGloballyActive: vi.fn(),
  pick: vi.fn(),
  pickSettings: vi.fn(),
  projectPick: vi.fn(),
  getDesktopSecurityContext: vi.fn(),
  resolveProjectConfig: vi.fn(),
  findAllEnabledModels: vi.fn(),
  forSession: vi.fn(),
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
  // 产物的执行钩子（services/artifacts/pins、history）：记次序的桩
  pinCallingReply: vi.fn(),
  prepareArtifactHistory: vi.fn(),
  recordArtifactChange: vi.fn(),
  hookOrder: [] as string[]
}))

vi.mock('electron', () => ({ app: { getVersion: () => '9.9.9', getPath: () => '/tmp/x' } }))
vi.mock('../../logger', () => ({ createLogger: () => mocks.log }))
vi.mock('../../services/sessionRecords', () => ({
  sessionRecords: { pick: mocks.pick, pickSettings: mocks.pickSettings }
}))
vi.mock('../../dao/projectDao', () => ({ projectDao: { pick: mocks.projectPick } }))
vi.mock('../../dao/providerDao', () => ({
  providerDao: { findAllEnabledModels: mocks.findAllEnabledModels }
}))
vi.mock('../../services/instruction', () => ({ resolveInstructionContent: vi.fn() }))
vi.mock('../../services/knowledge', () => ({ enabledBaseChoices: () => [] }))
vi.mock('../../frontend/core', () => ({ chatFrontendRegistry: { broadcast: mocks.broadcast } }))
vi.mock('../../services/agentRuntimeAdapters', () => ({
  electronEventSink: { broadcast: vi.fn() }
}))
vi.mock('../../services/toolContext', () => ({
  getDesktopSecurityContext: mocks.getDesktopSecurityContext,
  resolveProjectConfig: mocks.resolveProjectConfig,
  // P2-04-23 拿真包装器（vi.importActual）包一次：它从这里读取消文案
  TOOL_ABORTED: 'Aborted'
}))
vi.mock('../../services/userInputBroker', () => ({
  requestUserInputFor: mocks.requestUserInputFor
}))
vi.mock('../../services/sandbox', () => ({
  sandboxGloballyActive: mocks.sandboxGloballyActive
}))
vi.mock('../../services/botService', () => ({ botService: { forSession: mocks.forSession } }))
vi.mock('../../utils/toolUtils/fileTime', () => ({ recordRead: vi.fn() }))
vi.mock('../../services/mcpService', () => ({
  mcpService: {
    statusByName: mocks.statusByName,
    ensureServerByName: mocks.ensureServerByName,
    declarationsOf: mocks.declarationsOf,
    registrationsFromDeclarations: mocks.registrationsFromDeclarations,
    getRegistrationsByServerName: mocks.getRegistrationsByServerName
  }
}))
vi.mock('../../services/skillService', () => ({
  skillService: {
    findEnabled: mocks.findEnabled,
    findModelInvocable: mocks.findModelInvocable,
    findAll: mocks.findAll
  }
}))
/**
 * SkillTool 桩：照真 SkillTool 的货架 —— `'enabled'` = findModelInvocable 的全部，`{ known }` = findAll ∩
 * 锁里的名字（池序）
 */
vi.mock('../../services/skillTool', () => ({
  SkillTool: class {
    readonly name = 'skill'
    readonly label = 'skill'
    readonly description: string
    readonly replay = 'unsafe'
    private readonly offered: string[]
    constructor(...args: unknown[]) {
      mocks.skillToolCalls.push({ args })
      const shelf = args[0] as 'enabled' | { known: readonly string[] }
      const projectPath = args[1] as string | undefined
      this.offered =
        shelf === 'enabled'
          ? (mocks.findModelInvocable(projectPath) as { name: string }[]).map((s) => s.name)
          : (mocks.findAll(projectPath) as { name: string }[])
              .map((s) => s.name)
              .filter((n) => shelf.known.includes(n))
      this.description = `skill: ${this.offered.join(', ')}`
    }
    get hasSkills(): boolean {
      return this.offered.length > 0
    }
    get skillNames(): string[] {
      return [...this.offered]
    }
  }
}))
vi.mock('../AgentTool', () => ({ createAgentTool: mocks.createAgentTool }))
/** 执行钩子背后的两件（真实现要碰产物目录与会话转写）：换成记次序的桩，其余导出照旧 */
vi.mock('../../services/artifacts/pins', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/artifacts/pins')>()),
  pinCallingReply: mocks.pinCallingReply
}))
vi.mock('../../services/artifacts/history', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/artifacts/history')>()),
  prepareArtifactHistory: mocks.prepareArtifactHistory,
  recordArtifactChange: mocks.recordArtifactChange
}))
/** Fx-WRAP spy：记下每一次包装（原工具、选项），交回一个叠在原工具上的新对象 */
vi.mock('../../services/wrapToolOutput', () => ({
  wrapDurableTool: (tool: object, opts: Record<string, unknown>) => {
    const wrapped = Object.create(tool) as object
    mocks.wrapCalls.push({ tool, opts, wrapped })
    return wrapped
  }
}))

import i18next from 'i18next'
import { invokeTool } from '@shuvix/agent-runtime/tools/testing/invokeTool'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import type { McpServer } from '@shuvix/chat-protocol/types/mcp'
import {
  KNOWLEDGE_LIBRARIAN_CONTRACT,
  composeAgentTools,
  LAZY_CONNECT_TIMEOUT_MS,
  McpManager,
  normalizeToolNames,
  type AgentIdentity,
  type AgentToolSet,
  type LockRecord,
  type McpRegistrationOptions,
  type McpToolDeclaration,
  type ResolvedAgentTools,
  type SubAgentModelConfig,
  type ToolHost
} from '@shuvix/agent-runtime'
import type { ToolContext } from '../../services/toolContext'
import {
  FakeSessionHost,
  type FakeDurableSession
} from '../../services/__tests__/support/fakeSessionHost'
import { agentActorOf, withCallAgent } from '../../services/toolAgent'
import {
  getPlatformBuiltinToolEntries,
  registerBuiltinTool,
  unregisterBuiltinTool
} from '../../services/toolRegistry'
import { createDesktopToolHost, resolveProfileModelSpec } from '../agentHost'
import {
  D_C7,
  D_SSH,
  MCP_DECLS,
  decl,
  deferred,
  factoryCalls,
  flush,
  inProcess,
  lockD,
  mcpRegistration,
  N_W,
  profileOf,
  registerStubBuiltins,
  requestD,
  restorePlatform,
  rctx,
  setPlatform,
  SP_D,
  SR_D,
  stubTool,
  NX
} from './support/toolHostFixtures'

const DARWIN_BUILTINS = [
  'bash',
  'read',
  'write',
  'edit',
  'ask',
  'suggest',
  'update_plan',
  'tool_search',
  'show_image',
  'web_search',
  'git',
  'artifact',
  'session',
  'knowledge',
  'widget',
  'doc_read',
  'doc_edit',
  'doc_insert',
  'ls',
  'grep',
  'glob'
]

const skill = (name: string): { name: string } => ({ name })

/**
 * Fx-SH（身份来源，P2-06）：假的会话宿主；ToolHost 经 `sessionOf`（spy）同步拿打开着的会话，按对话问它的
 * `agentIdentity`（没设的对话 = 锁的根身份，没锁 = undefined）。
 */
let fake: FakeSessionHost
let sessionOf: Mock<(sessionId: string) => FakeDurableSession | undefined>

/** 打开着的会话（没开就放一个进去） */
function sessionFor(sessionId = 's1'): FakeDurableSession {
  return fake.get(sessionId) ?? fake.put(sessionId)
}

/** 设 / 清这条会话的锁（会话没开就先打开） */
function setLock(sessionId: string, lock: LockRecord | undefined): FakeDurableSession {
  const session = sessionFor(sessionId)
  session.lock = lock
  return session
}

/** 一条 MCP 配置行（P2-06-12 的真 McpManager 用） */
function mcpRow(patch: Partial<McpServer> & { id: string; name: string }): McpServer {
  return {
    type: 'http',
    command: '',
    args: '[]',
    env: '{}',
    url: 'http://127.0.0.1/mcp',
    headers: '{}',
    metadata: '{}',
    isEnabled: 1,
    isBuiltin: 0,
    cachedTools: '[]',
    createdAt: 0,
    updatedAt: 0,
    ...patch
  }
}

/** 一份惰性模型配置（haiku） */
const haiku = (): SubAgentModelConfig => ({
  provider: 'anthropic',
  model: 'claude-haiku-4-5',
  capabilities: {}
})

/** s1 里各对话上的身份（每个用例新建，spy 不串） */
let SPAWN_E: AgentIdentity
let HOOK_R: AgentIdentity
let BARE: AgentIdentity

let host: ToolHost
let unregister: () => void

const names = (tools: readonly { name: string }[]): string[] => tools.map((t) => t.name)
const signal = (): AbortSignal => new AbortController().signal
/**
 * 迁移期「这条路径还没实现」的拒绝文案（`… is not available yet (pi-durable migration, phase N)`）。
 * 派生路径早已实现：解析 / 重建要是失败，只能是真故障，绝不是这句
 */
const NOT_IMPLEMENTED = /not available yet|pi-durable migration/

/** 一次 registrationsFromDeclarations 调用的 callerIdOf */
function callerIdOfCall(i: number): (conversationId: number) => string | undefined {
  const opts = mocks.registrationsFromDeclarations.mock.calls[i][3] as McpRegistrationOptions
  return opts.callerIdOf as (conversationId: number) => string | undefined
}

/** 某个工具（包装后的对象）的包装选项 */
function wrapOf(tool: object): Record<string, unknown> {
  const call = mocks.wrapCalls.find((c) => c.wrapped === tool)
  expect(call, 'tool should be a wrapper return value').toBeDefined()
  return call!.opts
}

/** 包装选项里的 security 解析器，以一次假调用（对话 conversationId）求值；交回交给门面的 ctx */
function securityCtxOf(tool: object, conversationId = 1): ToolContext {
  const security = wrapOf(tool).security as (api: ToolExecutionApi, context: Context) => unknown
  mocks.getDesktopSecurityContext.mockClear()
  security(
    { conversationId, callId: 'c1', taskId: 1 } as unknown as ToolExecutionApi,
    {} as Context
  )
  expect(mocks.getDesktopSecurityContext).toHaveBeenCalledTimes(1)
  return mocks.getDesktopSecurityContext.mock.calls[0][0] as ToolContext
}

beforeAll(async () => {
  unregister = registerStubBuiltins()
  if (!i18next.isInitialized) {
    await i18next.init({
      lng: 'en',
      resources: {
        en: { translation: { chat: { mcpConnectFailed: 'MCP {{name}} failed: {{error}}' } } }
      },
      showSupportNotice: false
    })
  }
})

afterAll(() => {
  unregister()
})

beforeEach(() => {
  setPlatform('darwin')
  fake = new FakeSessionHost()
  sessionOf = vi.fn((sessionId: string) => fake.get(sessionId))
  SPAWN_E = { profileName: 'explore', kind: 'spawned', callerId: 'sub-a1', getModelConfig: haiku }
  HOOK_R = {
    profileName: 'permission-reviewer',
    kind: 'spawned',
    callerId: 'sub-r1',
    getModelConfig: haiku
  }
  BARE = { profileName: 'explore', kind: 'spawned', callerId: 'sub-x' }
  factoryCalls.length = 0
  mocks.wrapCalls.length = 0
  mocks.skillToolCalls.length = 0
  for (const fn of [
    mocks.broadcast,
    mocks.requestUserInputFor,
    mocks.statusByName,
    mocks.ensureServerByName,
    mocks.declarationsOf,
    mocks.registrationsFromDeclarations,
    mocks.getRegistrationsByServerName,
    mocks.findEnabled,
    mocks.findModelInvocable,
    mocks.findAll,
    mocks.createAgentTool,
    mocks.sandboxGloballyActive,
    mocks.pick,
    mocks.pickSettings,
    mocks.projectPick,
    mocks.getDesktopSecurityContext,
    mocks.resolveProjectConfig,
    mocks.findAllEnabledModels,
    mocks.forSession,
    mocks.log.warn
  ]) {
    fn.mockReset()
  }
  mocks.statusByName.mockReturnValue('disconnected')
  mocks.ensureServerByName.mockResolvedValue({ ok: true })
  mocks.declarationsOf.mockImplementation((server: string) =>
    (MCP_DECLS[server] ?? []).map((d) => ({ ...d }))
  )
  mocks.registrationsFromDeclarations.mockImplementation(
    (server: string, _sid: string, decls: readonly McpToolDeclaration[]) =>
      decls.map((d) => mcpRegistration(server, d))
  )
  // 启用着的三本里 `other` 只许用户调用（disable-model-invocation）：不上货架
  mocks.findEnabled.mockReturnValue([skill('builtin:drawing'), skill('pdf'), skill('other')])
  mocks.findModelInvocable.mockReturnValue([skill('builtin:drawing'), skill('pdf')])
  mocks.findAll.mockReturnValue([skill('builtin:drawing'), skill('pdf'), skill('other')])
  mocks.createAgentTool.mockImplementation(() => stubTool('agent'))
  mocks.sandboxGloballyActive.mockReturnValue(false)
  mocks.pick.mockReturnValue({ projectId: 'p1' })
  mocks.projectPick.mockReturnValue({ name: 'Proj', path: '/w/proj', systemPrompt: 'Be terse.' })
  mocks.getDesktopSecurityContext.mockImplementation(() => ({ sentinel: 'gate' }))
  mocks.findAllEnabledModels.mockReturnValue([])
  mocks.resolveProjectConfig.mockReturnValue({ workingDirectory: '/w/proj' })
  host = createDesktopToolHost({ sessionOf })
})

afterEach(() => {
  restorePlatform()
})

// ─── 内置工具 ───────────────────────────────────────────────────────────

describe('buildBuiltinTools', () => {
  it('H11-01 darwin：注册表里本平台有工厂的全部内置工具，注册表次序；没有 powershell / skill / agent，不按档案过滤', async () => {
    const tools = await host.buildBuiltinTools({ sessionId: 's1', sandboxed: false })
    const expected = getPlatformBuiltinToolEntries()
      .filter((e) => e.factory)
      .map((e) => e.name)
    expect(names(tools)).toEqual(expected)
    expect(names(tools)).toEqual(DARWIN_BUILTINS)
    for (const absent of ['powershell', 'skill', 'agent'])
      expect(names(tools)).not.toContain(absent)
  })

  it.each([
    ['linux', 'bash', 'powershell'],
    ['win32', 'powershell', 'bash']
  ])('H11-02 %s：有 %s、没有 %s', async (platform, present, absent) => {
    setPlatform(platform)
    const tools = names(await host.buildBuiltinTools({ sessionId: 's1', sandboxed: false }))
    expect(tools).toContain(present)
    expect(tools).not.toContain(absent)
  })

  it('H11-03 一个会话级 ToolContext：每个工厂拿到同一个 ctx（sessionId s1、没有 agent、有 agentOf）；emitChatEvent / requestUserInput 归 s1', async () => {
    await host.buildBuiltinTools({ sessionId: 's1', sandboxed: false })
    expect(factoryCalls.length).toBeGreaterThan(1)
    const ctx = factoryCalls[0].ctx
    for (const call of factoryCalls) expect(call.ctx).toBe(ctx)
    expect(ctx.sessionId).toBe('s1')
    expect(ctx.agent).toBeUndefined()
    expect(ctx.agentOf).toBeTypeOf('function')

    ctx.emitChatEvent!({ type: 'mcp_connecting', server: 'x', connecting: true })
    expect(mocks.broadcast).toHaveBeenCalledWith({
      type: 'mcp_connecting',
      server: 'x',
      connecting: true,
      sessionId: 's1'
    })

    const answer = Promise.resolve({ kind: 'cancel' })
    mocks.requestUserInputFor.mockReturnValue(answer)
    const question = { kind: 'ask', requestId: 'q1' } as never
    expect(ctx.requestUserInput!(question)).toBe(answer)
    expect(mocks.requestUserInputFor).toHaveBeenCalledWith('s1', question)
  })

  it('H11-04 / P2-06-28 打开时那一次是纯本地的：不碰 MCP / 技能 / 会话宿主 / 广播；会话行不存在也照常', async () => {
    mocks.pick.mockReturnValue(undefined)
    setLock('s1', lockD())
    const get = vi.spyOn(fake, 'get')
    const tools = await host.buildBuiltinTools({ sessionId: 's1' })
    expect(names(tools)).toEqual(DARWIN_BUILTINS)
    for (const fn of [
      mocks.statusByName,
      mocks.ensureServerByName,
      mocks.declarationsOf,
      mocks.registrationsFromDeclarations,
      mocks.getRegistrationsByServerName,
      mocks.findEnabled,
      mocks.findModelInvocable,
      mocks.findAll,
      mocks.broadcast
    ]) {
      expect(fn).not.toHaveBeenCalled()
    }
    expect(sessionOf).not.toHaveBeenCalled()
    expect(get).not.toHaveBeenCalled()
  })

  it('H11-05 / P2-06-28 每次都是新实例、会话之间互不相干：s2 的 ctx 归 s2，它的 agentOf 只问 sessionOf(s2)', async () => {
    const first = await host.buildBuiltinTools({ sessionId: 's1', sandboxed: false })
    const firstCtx = factoryCalls[0].ctx
    factoryCalls.length = 0
    const second = await host.buildBuiltinTools({ sessionId: 's1', sandboxed: false })
    const secondCtx = factoryCalls[0].ctx
    for (const tool of second) expect(first).not.toContain(tool)
    expect(secondCtx).not.toBe(firstCtx)

    factoryCalls.length = 0
    await host.buildBuiltinTools({ sessionId: 's2', sandboxed: false })
    const s2 = factoryCalls[0].ctx
    expect(s2.sessionId).toBe('s2')
    expect(sessionOf).not.toHaveBeenCalled()
    s2.agentOf!(1)
    expect(sessionOf.mock.calls).toEqual([['s2']])
  })

  // 根 agent 的技能货架经会话级 ctx 交给每个内置工具：`widget` 在没有 durable 调用时按它判断（WT4-TL-05）
  it.each([
    ['有 widget 技能', ['builtin:drawing', 'builtin:widget']],
    ['只有别的技能', ['builtin:drawing']],
    ['空货架', []]
  ])('WT4-TL-28 %s：widget 的工厂拿到的 ctx.rootSkills 就是交来的 skills', async (_l, skills) => {
    await host.buildBuiltinTools({ sessionId: 's1', sandboxed: false, skills })
    const widget = factoryCalls.find((c) => c.name === 'widget')
    expect(widget).toBeDefined()
    expect(widget!.ctx.rootSkills).toEqual(skills)
    // 会话级的那一份：每个内置工具看到的是同一个 ctx、同一份货架
    for (const call of factoryCalls) expect(call.ctx).toBe(widget!.ctx)
  })

  it('WT4-TL-28 没给 skills（还没有 agent 时的那一份）：ctx 上没有 rootSkills 键', async () => {
    await host.buildBuiltinTools({ sessionId: 's1', sandboxed: false })
    const widget = factoryCalls.find((c) => c.name === 'widget')
    expect(widget).toBeDefined()
    expect('rootSkills' in widget!.ctx).toBe(false)
  })

  it('H11-06 一个工厂抛错：其余照装、没有它，记一条点名它的警告（PIN-05）', async () => {
    registerBuiltinTool({
      name: 'boom',
      group: 'general',
      getLabel: () => 'boom',
      getHint: () => 'boom',
      factory: () => {
        throw new Error('kaboom')
      }
    })
    try {
      const tools = names(await host.buildBuiltinTools({ sessionId: 's1', sandboxed: false }))
      expect(tools).toEqual(DARWIN_BUILTINS)
      expect(mocks.log.warn).toHaveBeenCalledTimes(1)
      expect(String(mocks.log.warn.mock.calls[0][0])).toContain('boom')
    } finally {
      unregisterBuiltinTool('boom')
    }
  })
})

// ─── resolveAgentTools ─────────────────────────────────────────────────

describe('resolveAgentTools', () => {
  it('H11-14 结果的完整形状：agent、skill、两台 MCP（声明 + 工具）、skills、沙箱布尔；不含任何内置工具', async () => {
    const resolved = await host.resolveAgentTools(requestD(), { signal: signal() })
    expect(resolved.agent?.name).toBe('agent')
    expect(resolved.skill?.name).toBe('skill')
    expect(resolved.mcp?.map((m) => m.server)).toEqual(['context7', 'ssh'])
    expect(resolved.mcp?.[0].declarations).toEqual(D_C7)
    expect(resolved.mcp?.[0].tools).toHaveLength(2)
    expect(resolved.mcp?.[1].declarations).toEqual(D_SSH)
    expect(resolved.mcp?.[1].tools).toHaveLength(5)
    expect(resolved.skills).toEqual(['builtin:drawing', 'pdf'])
    expect(resolved.tools ?? []).toEqual([])
    expect(resolved.extraTools ?? []).toEqual([])
    expect(typeof resolved.sandboxed).toBe('boolean')

    const all = [
      resolved.agent!,
      resolved.skill!,
      ...resolved.mcp!.flatMap((m) => m.tools),
      ...(resolved.tools ?? []),
      ...(resolved.extraTools ?? [])
    ]
    for (const builtin of DARWIN_BUILTINS) expect(names(all)).not.toContain(builtin)
  })

  it('H11-15 派发工具：名单含 agent → createAgentTool 一次、只有 ctx（归 s1、询问经 broker）—— 没有第二个参数、没有模型配置（P2-05-52）；不含 → 不造（PIN-08）', async () => {
    const resolved = await host.resolveAgentTools(requestD(), { signal: signal() })
    expect(resolved.agent).toBeDefined()
    expect(mocks.createAgentTool).toHaveBeenCalledTimes(1)
    const call = mocks.createAgentTool.mock.calls[0] as unknown[]
    expect(call).toHaveLength(1)
    const ctx = call[0] as ToolContext
    expect(ctx.sessionId).toBe('s1')
    expect('modelConfig' in ctx).toBe(false)
    const question = { kind: 'ask', requestId: 'q2' } as never
    ctx.requestUserInput!(question)
    expect(mocks.requestUserInputFor).toHaveBeenCalledWith('s1', question)

    mocks.createAgentTool.mockClear()
    const without = await host.resolveAgentTools(requestD({ names: ['read', 'skill'] }), {
      signal: signal()
    })
    expect(without.agent).toBeUndefined()
    expect(mocks.createAgentTool).not.toHaveBeenCalled()
  })

  it("H11-16 SkillTool 的实参：恰好（'enabled'、项目路径）两个；无项目第二个是 undefined；名单没有 `skill` 就不造 —— 旧写法 `skill:<name>` 不算", async () => {
    await host.resolveAgentTools(requestD({ names: ['read', 'skill'] }), { signal: signal() })
    expect(mocks.skillToolCalls).toEqual([{ args: ['enabled', '/w/proj'] }])

    mocks.skillToolCalls.length = 0
    mocks.pick.mockReturnValue(undefined)
    await host.resolveAgentTools(requestD({ names: ['skill'] }), { signal: signal() })
    expect(mocks.skillToolCalls).toEqual([{ args: ['enabled', undefined] }])

    mocks.skillToolCalls.length = 0
    const none = await host.resolveAgentTools(requestD({ names: ['read', 'agent'] }), {
      signal: signal()
    })
    expect(mocks.skillToolCalls).toEqual([])
    expect(none.skill).toBeUndefined()
    expect(none.skills ?? []).toEqual([])

    // 归一名单里不会再有 `skill:` 条目（档案把它读作 `skill`、会话勾选不收它）；万一混进来也不点名任何技能
    const legacy = await host.resolveAgentTools(
      requestD({ names: ['read', 'skill:builtin:drawing', 'skill:pdf'] }),
      { signal: signal() }
    )
    expect(mocks.skillToolCalls).toEqual([])
    expect(legacy.skill).toBeUndefined()
    expect(legacy.skills ?? []).toEqual([])
  })

  it('H11-18 名单有 `skill`、但这一次一个模型可调用的都没有：构造一次，不挂 skill，skills 为空', async () => {
    mocks.findModelInvocable.mockReturnValue([])
    const resolved = await host.resolveAgentTools(requestD({ names: ['read', 'skill'] }), {
      signal: signal()
    })
    expect(mocks.skillToolCalls).toHaveLength(1)
    expect(resolved.skill).toBeUndefined()
    expect(resolved.skills).toEqual([])
  })

  it('H11-18b 货架是模型可调用的全部、不看名单点名：findModelInvocable 给几本就上几本（池序），按根会话的项目问', async () => {
    mocks.findModelInvocable.mockReturnValue([
      skill('zeta'),
      skill('builtin:drawing'),
      skill('alpha')
    ])
    const resolved = await host.resolveAgentTools(requestD(), { signal: signal() })
    expect(resolved.skills).toEqual(['zeta', 'builtin:drawing', 'alpha'])
    expect(mocks.findModelInvocable.mock.calls).toEqual([['/w/proj']])
    // 按锁重建才用的 findAll 在创建时一眼不看
    expect(mocks.findAll).not.toHaveBeenCalled()
  })

  it('H11-19 extraTools 原样交回：一条 next，包一次（H11-40 的选项），不混进 agent / skill / mcp', async () => {
    const next = stubTool('next')
    const resolved = await host.resolveAgentTools(requestD({ extraTools: [next] }), {
      signal: signal()
    })
    expect(names(resolved.extraTools ?? [])).toEqual(['next'])
    const wraps = mocks.wrapCalls.filter((c) => c.tool === next)
    expect(wraps).toHaveLength(1)
    expect(resolved.extraTools![0]).toBe(wraps[0].wrapped)
    expect(Object.keys(wraps[0].opts).sort()).toEqual([
      'executionHooks',
      'redaction',
      'security',
      'sessionId',
      'spill'
    ])
    const others = [resolved.agent, resolved.skill, ...(resolved.mcp ?? []).flatMap((m) => m.tools)]
    expect(others.map((t) => t?.name)).not.toContain('next')
  })

  it('P2-04-01（改写 H11-20）派生请求照常解析：没有 canSpawn → 不给 agent（失败即关）；skill / skills / 两台 MCP 都在', async () => {
    const resolving = host.resolveAgentTools(
      requestD({ kind: 'spawned', selfSessionId: 'agent-7' }),
      { signal: signal() }
    )
    const resolved = await resolving.catch((e: unknown) => {
      expect(String(e), 'never refused as unimplemented').not.toMatch(NOT_IMPLEMENTED)
      throw e
    })
    expect('agent' in resolved).toBe(false)
    expect(mocks.createAgentTool).not.toHaveBeenCalled()
    expect(resolved.skill?.name).toBe('skill')
    expect(resolved.skills).toEqual(['builtin:drawing', 'pdf'])
    expect(resolved.mcp?.map((m) => m.server)).toEqual(['context7', 'ssh'])
  })

  it('H11-21 调用前 signal 已落：拒绝；statusByName / ensure 都没调，什么都没广播', async () => {
    const controller = new AbortController()
    controller.abort(new Error('cancelled'))
    await expect(
      host.resolveAgentTools(requestD({ names: ['mcp:ssh'] }), { signal: controller.signal })
    ).rejects.toThrow('cancelled')
    expect(mocks.statusByName).not.toHaveBeenCalled()
    expect(mocks.ensureServerByName).not.toHaveBeenCalled()
    expect(mocks.broadcast).not.toHaveBeenCalled()
  })

  it('P2-06-28 解析（没有 MCP 调用）不问会话宿主：sessionOf / fake.get 都没调', async () => {
    setLock('s1', lockD())
    const get = vi.spyOn(fake, 'get')
    await host.resolveAgentTools(requestD(), { signal: signal() })
    expect(sessionOf).not.toHaveBeenCalled()
    expect(get).not.toHaveBeenCalled()
  })

  it('MTI-1 / P2-06-22 派生 agent：连接与取工具按根会话、调用方报它自己的 agentId', async () => {
    setLock('s1', lockD()).identities.set(2, SPAWN_E)
    mocks.statusByName.mockReturnValue('disconnected')
    await host.resolveAgentTools(requestD({ names: ['mcp:context7'] }), { signal: signal() })

    // 连接与工具都按根会话
    expect(mocks.ensureServerByName.mock.calls).toEqual([
      ['context7', { timeoutMs: LAZY_CONNECT_TIMEOUT_MS, sessionId: 's1' }]
    ])
    expect(mocks.declarationsOf.mock.calls).toEqual([['context7', 's1']])
    expect(mocks.registrationsFromDeclarations.mock.calls[0].slice(0, 2)).toEqual([
      'context7',
      's1'
    ])
    expect(mocks.broadcast).toHaveBeenCalled()
    for (const [event] of mocks.broadcast.mock.calls) expect(event.sessionId).toBe('s1')

    // 调用方报它自己的 agent id
    const created = callerIdOfCall(0)
    expect(created(2)).toBe('sub-a1')
    expect(created(1)).toBe('s1')

    // 重建：同样按根会话建，调用方照样按对话认
    const lock = lockD()
    await host.rebuildAgentTools(lock, { sessionId: 's1' })
    expect(mocks.registrationsFromDeclarations.mock.calls[1].slice(0, 3)).toEqual([
      'context7',
      's1',
      lock.mcp.context7
    ])
    expect(callerIdOfCall(1)(2)).toBe('sub-a1')

    expect(sessionOf).toHaveBeenCalled()
    for (const [id] of sessionOf.mock.calls) expect(id).toBe('s1')
  })
})

// ─── MCP 惰性连接 ────────────────────────────────────────────────────────

describe('MCP 惰性连接', () => {
  const ssh = { names: ['mcp:ssh'] }

  it('H11-22 连接实参与占位卡：statusByName(context7, s1) → ensure 恰一次（超时 + 根会话）；广播恰好 connecting true / false，false 在 ensure 落定之后（PIN-09）', async () => {
    const pending = deferred<{ ok: boolean }>()
    mocks.ensureServerByName.mockReturnValue(pending.promise)
    const resolving = host.resolveAgentTools(requestD({ names: ['mcp:context7'] }), {
      signal: signal()
    })
    await flush()
    expect(mocks.statusByName).toHaveBeenCalledWith('context7', 's1')
    expect(mocks.ensureServerByName.mock.calls).toEqual([
      ['context7', { timeoutMs: LAZY_CONNECT_TIMEOUT_MS, sessionId: 's1' }]
    ])
    expect(mocks.broadcast.mock.calls).toEqual([
      [{ type: 'mcp_connecting', sessionId: 's1', server: 'context7', connecting: true }]
    ])
    pending.resolve({ ok: true })
    await resolving
    expect(mocks.broadcast.mock.calls).toEqual([
      [{ type: 'mcp_connecting', sessionId: 's1', server: 'context7', connecting: true }],
      [{ type: 'mcp_connecting', sessionId: 's1', server: 'context7', connecting: false }]
    ])
  })

  it('H11-23 已连上：不发 mcp_connecting；ensure 仍调一次；工具在', async () => {
    mocks.statusByName.mockReturnValue('connected')
    const resolved = await host.resolveAgentTools(requestD(ssh), { signal: signal() })
    expect(mocks.broadcast).not.toHaveBeenCalled()
    expect(mocks.ensureServerByName).toHaveBeenCalledTimes(1)
    expect(resolved.mcp?.[0].tools).toHaveLength(5)
  })

  it('H11-24 声明与工具出自同一份快照：declarationsOf 一次（ensure 之后），按它 registrationsFromDeclarations 一次；工具按声明次序；不调 getRegistrationsByServerName（PIN-10）', async () => {
    const order: string[] = []
    mocks.ensureServerByName.mockImplementation(async () => {
      order.push('ensure')
      return { ok: true }
    })
    mocks.declarationsOf.mockImplementation((server: string) => {
      order.push('declarations')
      return (MCP_DECLS[server] ?? []).map((d) => ({ ...d }))
    })
    const resolved = await host.resolveAgentTools(requestD(ssh), { signal: signal() })
    expect(order).toEqual(['ensure', 'declarations'])
    expect(mocks.declarationsOf.mock.calls).toEqual([['ssh', 's1']])
    const entry = resolved.mcp![0]
    expect(entry.declarations).toEqual(JSON.parse(JSON.stringify(entry.declarations)))
    expect(mocks.registrationsFromDeclarations).toHaveBeenCalledTimes(1)
    const [server, sid, decls, opts] = mocks.registrationsFromDeclarations.mock.calls[0]
    expect([server, sid]).toEqual(['ssh', 's1'])
    expect(decls).toBe(entry.declarations)
    expect(Object.keys(opts as object)).toEqual(['callerIdOf'])
    expect(names(entry.tools)).toEqual([
      'mcp__ssh__list-hosts',
      'mcp__ssh__exec',
      'mcp__ssh__upload',
      'mcp__ssh__download',
      'mcp__ssh__sync'
    ])
    expect(mocks.getRegistrationsByServerName).not.toHaveBeenCalled()
  })

  it('H11-25 / P2-06-29 callerIdOf：根对话与别的（非派生）对话都报 s1；没有锁也一样', async () => {
    setLock('s1', lockD())
    await host.resolveAgentTools(requestD(ssh), { signal: signal() })
    const callerIdOf = callerIdOfCall(0)
    expect(callerIdOf(1)).toBe('s1')
    expect(callerIdOf(7)).toBe('s1')
    setLock('s1', undefined)
    expect(callerIdOf(1)).toBe('s1')
    expect(callerIdOf(7)).toBe('s1')
  })

  it('H11-26 连不上：照常解析、mcp 里只有连上的那台；一条点名它的 error 广播（在解析完成之前）；它的 connecting 对照发；不为它取声明 / 建工具', async () => {
    mocks.ensureServerByName.mockImplementation(async (server: string) =>
      server === 'broken' ? { ok: false, error: 'spawn npx ENOENT' } : { ok: true }
    )
    const resolved = await host.resolveAgentTools(requestD({ names: ['mcp:broken', 'mcp:ssh'] }), {
      signal: signal()
    })
    expect(resolved.mcp?.map((m) => m.server)).toEqual(['ssh'])
    const errors = mocks.broadcast.mock.calls.filter(([e]) => e.type === 'error')
    expect(errors).toEqual([
      [
        {
          type: 'error',
          sessionId: 's1',
          error: i18next.t('chat.mcpConnectFailed', { name: 'broken', error: 'spawn npx ENOENT' })
        }
      ]
    ])
    const brokenConnecting = mocks.broadcast.mock.calls
      .filter(([e]) => e.type === 'mcp_connecting' && e.server === 'broken')
      .map(([e]) => e.connecting)
    expect(brokenConnecting).toEqual([true, false])
    expect(mocks.declarationsOf.mock.calls.map(([s]) => s)).toEqual(['ssh'])
    expect(mocks.registrationsFromDeclarations.mock.calls.map(([s]) => s)).toEqual(['ssh'])
  })

  it('H11-27 不在启用列表里（{ok:false} 没有 error）：不报错，也不在 mcp 里', async () => {
    mocks.ensureServerByName.mockResolvedValue({ ok: false })
    const resolved = await host.resolveAgentTools(requestD(ssh), { signal: signal() })
    expect(resolved.mcp).toEqual([])
    expect(mocks.broadcast.mock.calls.filter(([e]) => e.type === 'error')).toEqual([])
  })

  it('H11-28 连接抛错：按连不上处理 —— 照常解析，错误广播带着原因，connecting:false 照发，别的服务器不受影响（PIN-11）', async () => {
    mocks.ensureServerByName.mockImplementation(async (server: string) => {
      if (server === 'broken') throw new Error('boom')
      return { ok: true }
    })
    const resolved = await host.resolveAgentTools(
      requestD({ names: ['mcp:broken', 'mcp:context7'] }),
      { signal: signal() }
    )
    expect(resolved.mcp?.map((m) => m.server)).toEqual(['context7'])
    const errors = mocks.broadcast.mock.calls.filter(([e]) => e.type === 'error')
    expect(errors).toHaveLength(1)
    expect(errors[0][0].error).toContain('boom')
    expect(mocks.broadcast).toHaveBeenCalledWith({
      type: 'mcp_connecting',
      sessionId: 's1',
      server: 'broken',
      connecting: false
    })
  })

  it('H11-29 并发但有序：两台的 ensure 都在任何一台落定之前发出；后连上的排在名单里靠前的位置', async () => {
    const c7 = deferred<{ ok: boolean }>()
    mocks.ensureServerByName.mockImplementation((server: string) =>
      server === 'context7' ? c7.promise : Promise.resolve({ ok: true })
    )
    const resolving = host.resolveAgentTools(requestD({ names: ['mcp:context7', 'mcp:ssh'] }), {
      signal: signal()
    })
    await flush()
    expect(mocks.ensureServerByName.mock.calls.map(([s]) => s)).toEqual(['context7', 'ssh'])
    c7.resolve({ ok: true })
    const resolved = await resolving
    expect(resolved.mcp?.map((m) => m.server)).toEqual(['context7', 'ssh'])
  })

  it('H11-30 连接途中被中止：当场拒绝（ensure 还没落定）；最后一条广播是 connecting:false，没有 error；之后 ensure 连上也不再广播、不取声明（PIN-09）', async () => {
    const pending = deferred<{ ok: boolean }>()
    mocks.ensureServerByName.mockReturnValue(pending.promise)
    const controller = new AbortController()
    const resolving = host.resolveAgentTools(requestD({ names: ['mcp:context7'] }), {
      signal: controller.signal
    })
    await flush()
    controller.abort(new Error('creation cancelled'))
    await expect(resolving).rejects.toThrow('creation cancelled')
    const last = mocks.broadcast.mock.calls.at(-1)?.[0]
    expect(last).toEqual({
      type: 'mcp_connecting',
      sessionId: 's1',
      server: 'context7',
      connecting: false
    })
    expect(mocks.broadcast.mock.calls.filter(([e]) => e.type === 'error')).toEqual([])

    const before = mocks.broadcast.mock.calls.length
    pending.resolve({ ok: true })
    await flush(10)
    expect(mocks.broadcast.mock.calls.length).toBe(before)
    expect(mocks.declarationsOf).not.toHaveBeenCalled()
  })

  it('H11-31 连上了但一个工具都没有：照记 {server, declarations: [], tools: []}（PIN-12）', async () => {
    const resolved = await host.resolveAgentTools(requestD({ names: ['mcp:empty'] }), {
      signal: signal()
    })
    expect(resolved.mcp).toEqual([{ server: 'empty', declarations: [], tools: [] }])
  })
})

// ─── rebuildAgentTools ────────────────────────────────────────────────────

describe('rebuildAgentTools', () => {
  it("LA-T1 full initialization (connect, option A): every server the lock names connects through the creation path — status, ensure with the lazy-connect timeout and the root session, the connecting pair — while the tools still come from the lock's declaration snapshot", async () => {
    const lock = lockD({ mcp: { context7: [...D_C7], ssh: [...D_SSH] } })
    mocks.statusByName.mockReturnValue('disconnected')
    const set = await host.rebuildAgentTools(lock, {
      sessionId: 's1',
      connect: { signal: signal() }
    })
    expect(mocks.statusByName.mock.calls).toEqual([['context7', 's1']])
    expect(mocks.ensureServerByName.mock.calls).toEqual([
      ['context7', { timeoutMs: LAZY_CONNECT_TIMEOUT_MS, sessionId: 's1' }],
      ['ssh', { timeoutMs: LAZY_CONNECT_TIMEOUT_MS, sessionId: 's1' }]
    ])
    const connecting = mocks.broadcast.mock.calls
      .filter(([event]) => event.type === 'mcp_connecting')
      .map(([event]) => [event.server, event.connecting])
    expect(connecting).toEqual([
      ['context7', true],
      ['context7', false]
    ])
    // 锁赢：不取活声明，按快照建
    expect(mocks.declarationsOf).not.toHaveBeenCalled()
    expect(mocks.registrationsFromDeclarations.mock.calls.map((call) => call.slice(0, 3))).toEqual([
      ['context7', 's1', lock.mcp.context7],
      ['ssh', 's1', lock.mcp.ssh]
    ])
    expect(set.mcp?.map((entry) => entry.server)).toEqual(['context7', 'ssh'])
  })

  it('LA-T2 a server that fails to connect during the full initialization broadcasts the same error as creation; the rebuild still returns its tools', async () => {
    const lock = lockD({ mcp: { context7: [...D_C7], ssh: [...D_SSH] } })
    mocks.ensureServerByName.mockImplementation(async (server: string) =>
      server === 'ssh' ? { ok: false, error: 'spawn npx ENOENT' } : { ok: true }
    )
    const set = await host.rebuildAgentTools(lock, {
      sessionId: 's1',
      connect: { signal: signal() }
    })
    expect(mocks.broadcast.mock.calls.filter(([event]) => event.type === 'error')).toEqual([
      [
        {
          type: 'error',
          sessionId: 's1',
          error: i18next.t('chat.mcpConnectFailed', { name: 'ssh', error: 'spawn npx ENOENT' })
        }
      ]
    ])
    expect(set.mcp?.map((entry) => entry.server)).toEqual(['context7', 'ssh'])
    expect(set.mcp?.find((entry) => entry.server === 'ssh')?.tools).toHaveLength(D_SSH.length)
  })

  it('LA-T3 the session closing during the full initialization (signal) rejects without an error broadcast', async () => {
    const controller = new AbortController()
    const pending = deferred<{ ok: boolean }>()
    mocks.ensureServerByName.mockReturnValue(pending.promise)
    mocks.statusByName.mockReturnValue('disconnected')
    const rebuilding = host.rebuildAgentTools(lockD(), {
      sessionId: 's1',
      connect: { signal: controller.signal }
    })
    await flush()
    controller.abort(new Error('closing'))
    await expect(rebuilding).rejects.toThrow('closing')
    expect(mocks.broadcast.mock.calls.filter(([event]) => event.type === 'error')).toEqual([])
    pending.resolve({ ok: true })
  })

  it('H11-32 / P2-06-28 不碰网络：不问状态、不连、不取声明 / 活注册项、不问会话宿主、不广播；不读会话配置', async () => {
    setLock('s1', lockD())
    const get = vi.spyOn(fake, 'get')
    await host.rebuildAgentTools(lockD(), { sessionId: 's1' })
    for (const fn of [
      mocks.statusByName,
      mocks.ensureServerByName,
      mocks.declarationsOf,
      mocks.getRegistrationsByServerName,
      mocks.broadcast,
      mocks.pickSettings
    ]) {
      expect(fn).not.toHaveBeenCalled()
    }
    expect(sessionOf).not.toHaveBeenCalled()
    expect(get).not.toHaveBeenCalled()
    for (const [, fields] of mocks.pick.mock.calls) expect(fields).not.toContain('settings')
  })

  it('H11-33 / P2-06-29 这一组出自锁：agent 在；SkillTool 按（{ known: 锁里的技能 }、项目路径）造；MCP 按锁里的声明建、callerIdOf(1) = s1；没有 tools / extras', async () => {
    setLock('s1', lockD())
    const lock = lockD()
    const set = await host.rebuildAgentTools(lock, { sessionId: 's1' })
    expect(set.agent?.name).toBe('agent')
    expect(mocks.skillToolCalls).toEqual([{ args: [{ known: lock.skills }, '/w/proj'] }])
    expect(set.mcp?.map((m) => m.server)).toEqual(['context7'])
    expect(mocks.registrationsFromDeclarations).toHaveBeenCalledTimes(1)
    const [server, sid, decls] = mocks.registrationsFromDeclarations.mock.calls[0]
    expect([server, sid, decls]).toEqual(['context7', 's1', lock.mcp.context7])
    expect(names(set.mcp![0].tools)).toEqual([
      'mcp__context7__resolve-library-id',
      'mcp__context7__get-library-docs'
    ])
    expect(callerIdOfCall(0)(1)).toBe('s1')
    expect(set.tools ?? []).toEqual([])
    expect((set as ResolvedAgentTools).extraTools).toBeUndefined()
  })

  it('H11-33b 重建的货架照锁、不看侧栏此刻的开关：模型可调用的一本都没有了，锁里的两本照样在架；findModelInvocable 一眼不看', async () => {
    mocks.findModelInvocable.mockReturnValue([])
    const set = await host.rebuildAgentTools(lockD(), { sessionId: 's1' })
    expect(set.skill?.description).toBe('skill: builtin:drawing, pdf')
    expect(mocks.findModelInvocable).not.toHaveBeenCalled()
  })

  it('H11-34 锁赢过此刻的状态：(a) 锁没有 agent → 没有；(b) 反过来 → 有；(c) 锁没技能 → 不造 SkillTool；(d) 锁没 MCP → 不建、不连', async () => {
    const without = lockD({ toolNames: lockD().toolNames.filter((n) => n !== 'agent') })
    expect((await host.rebuildAgentTools(without, { sessionId: 's1' })).agent).toBeUndefined()

    const withAgent = lockD({ profileName: 'bot', toolNames: ['read', 'agent'] })
    expect((await host.rebuildAgentTools(withAgent, { sessionId: 's1' })).agent).toBeDefined()

    mocks.skillToolCalls.length = 0
    const noSkills = await host.rebuildAgentTools(lockD({ skills: [] }), { sessionId: 's1' })
    expect(mocks.skillToolCalls).toEqual([])
    expect(noSkills.skill).toBeUndefined()

    mocks.registrationsFromDeclarations.mockClear()
    const noMcp = await host.rebuildAgentTools(lockD({ mcp: {} }), { sessionId: 's1' })
    expect(noMcp.mcp).toEqual([])
    expect(mocks.registrationsFromDeclarations).not.toHaveBeenCalled()
    expect(mocks.ensureServerByName).not.toHaveBeenCalled()
  })

  it('H11-36 服务器已从配置里删掉：按锁的声明照样建出两件 mcp__context7__*，不抛；调用时报「没连上」', async () => {
    const real = new McpManager({
      store: { findAll: () => [], findEnabled: () => [], findById: () => undefined } as never,
      createTransport: (() => {
        throw new Error('no transport')
      }) as never
    })
    mocks.registrationsFromDeclarations.mockImplementation(
      (
        server: string,
        sid: string,
        decls: readonly McpToolDeclaration[],
        opts: McpRegistrationOptions
      ) => real.registrationsFromDeclarations(server, sid, decls, opts)
    )
    const set = await host.rebuildAgentTools(lockD(), { sessionId: 's1' })
    const tools = set.mcp![0].tools
    expect(names(tools)).toEqual([
      'mcp__context7__resolve-library-id',
      'mcp__context7__get-library-docs'
    ])
    const raw = mocks.wrapCalls.find((c) => c.wrapped === tools[0])!.tool as ToolRegistration
    const result = await raw.execute(
      {},
      { callId: 'c1', taskId: 1, conversationId: 1 } as unknown as ToolExecutionApi,
      {} as Context
    )
    expect(result.isError).toBe(true)
    expect(JSON.stringify(result.output)).toContain('not connected')
  })

  it('H11-38 / P2-06-29 fork 上的锁（对话 5）照样重建，callerIdOf(5) = s1', async () => {
    setLock('s1', lockD({ conversationId: 5 as never }))
    const set = await host.rebuildAgentTools(lockD({ conversationId: 5 as never }), {
      sessionId: 's1'
    })
    expect(set.mcp).toHaveLength(1)
    expect(callerIdOfCall(0)(5)).toBe('s1')
  })

  it('P2-04-14（改写 H11-39）派生形的锁、没有记录字段：尽力重建 —— 没有 agent（无 canSpawn，失败即关）；skill 按锁造；MCP 在；没有 extraTools', async () => {
    const lock = lockD({ kind: 'spawned' })
    const set = await Promise.resolve()
      .then(() => host.rebuildAgentTools(lock, { sessionId: 's1' }))
      .catch((e: unknown) => {
        expect(String(e), 'never refused as unimplemented').not.toMatch(NOT_IMPLEMENTED)
        throw e
      })
    expect(set.agent).toBeUndefined()
    expect(mocks.createAgentTool).not.toHaveBeenCalled()
    expect(set.skill?.name).toBe('skill')
    expect(mocks.skillToolCalls).toEqual([{ args: [{ known: lock.skills }, '/w/proj'] }])
    expect(set.mcp?.map((m) => m.server)).toEqual(['context7'])
    expect('extraTools' in set).toBe(false)
  })
})

// ─── 包装 ──────────────────────────────────────────────────────────────

describe('包装', () => {
  it('H11-40 每条路上的每个工具恰好包一次；选项恰为 {sessionId s1, spill auto, security 函数, 执行钩子}，不带策略 / 上限；交出的是包装器的返回值', async () => {
    const builtin = await host.buildBuiltinTools({ sessionId: 's1', sandboxed: false })
    const next = stubTool('next')
    const resolved = await host.resolveAgentTools(requestD({ extraTools: [next] }), {
      signal: signal()
    })
    const rebuilt = await host.rebuildAgentTools(lockD(), { sessionId: 's1' })
    const returned = [
      ...builtin,
      resolved.agent!,
      resolved.skill!,
      ...resolved.mcp!.flatMap((m) => m.tools),
      ...resolved.extraTools!,
      rebuilt.agent!,
      rebuilt.skill!,
      ...rebuilt.mcp!.flatMap((m) => m.tools)
    ]
    expect(mocks.wrapCalls).toHaveLength(returned.length)
    expect(new Set(mocks.wrapCalls.map((c) => c.tool)).size).toBe(returned.length)
    for (const tool of returned) {
      const opts = wrapOf(tool)
      expect(Object.keys(opts).sort()).toEqual([
        'executionHooks',
        'redaction',
        'security',
        'sessionId',
        'spill'
      ])
      expect(opts.sessionId).toBe('s1')
      expect(opts.spill).toBe('auto')
      expect(opts.security).toBeTypeOf('function')
      // 产物记版本的执行前后钩子（services/artifacts/history）
      expect(opts.executionHooks).toEqual({
        before: expect.any(Function),
        after: expect.any(Function)
      })
    }
  })

  /** H11-44 的样本：内置 read、派发、技能、一件 MCP、一条附加的 next */
  async function sampleTools(): Promise<ToolRegistration[]> {
    const builtin = await host.buildBuiltinTools({ sessionId: 's1', sandboxed: false })
    const resolved = await host.resolveAgentTools(requestD({ extraTools: [stubTool('next')] }), {
      signal: signal()
    })
    return [
      builtin.find((t) => t.name === 'read')!,
      resolved.agent!,
      resolved.skill!,
      resolved.mcp![0].tools[0],
      resolved.extraTools![0]
    ]
  }

  it('H11-44 / P2-06-25 门的主体按调用现取：有锁 → work / root；没锁 → 没有档案名；锁换成 bot → 下一次报 bot；每种工具同一次调用同一个主体', async () => {
    const sample = await sampleTools()
    const subjectOf = (tool: object): Record<string, unknown> => {
      const ctx = securityCtxOf(tool)
      return {
        sessionId: ctx.sessionId,
        agentKind: ctx.agent?.kind ?? 'root',
        ...(ctx.agent?.profileName ? { profileName: ctx.agent.profileName } : {})
      }
    }

    setLock('s1', lockD())
    for (const tool of sample) {
      expect(subjectOf(tool)).toEqual({ sessionId: 's1', agentKind: 'root', profileName: 'work' })
    }
    setLock('s1', undefined)
    for (const tool of sample) {
      expect(subjectOf(tool)).toEqual({ sessionId: 's1', agentKind: 'root' })
    }
    setLock('s1', lockD({ profileName: 'bot' }))
    for (const tool of sample) {
      expect(subjectOf(tool)).toEqual({ sessionId: 's1', agentKind: 'root', profileName: 'bot' })
    }
  })

  it('P2-06-16 门的主体经宿主按对话认人，每种工具都一样：2 → SPAWN_E、3 → HOOK_R、1 → 根、4 → BARE', async () => {
    const session = setLock('s1', lockD())
    session.identities.set(2, SPAWN_E)
    session.identities.set(3, HOOK_R)
    session.identities.set(4, BARE)
    const sample = await sampleTools()
    // 同一条对话、每种工具都是同一个身份对象（运行时给的那一个，原样交回）
    for (const tool of sample) {
      const spawned = securityCtxOf(tool, 2)
      expect(spawned.agent).toBe(SPAWN_E)
      expect(spawned.sessionId).toBe('s1')
      expect(securityCtxOf(tool, 3).agent).toBe(HOOK_R)
      expect(securityCtxOf(tool, 4).agent).toBe(BARE)
      const root = securityCtxOf(tool, 1).agent
      expect(root).toMatchObject({ profileName: 'work', kind: 'root' })
      expect(root).not.toHaveProperty('callerId')
    }
  })
})

// ─── 调用方身份（P2-06：按对话认人） ──────────────────────────────────────

/** 会话级装配的那一个 ctx（内置工具工厂拿到的） */
async function sessionCtx(sessionId = 's1'): Promise<ToolContext> {
  factoryCalls.length = 0
  await host.buildBuiltinTools({ sessionId, sandboxed: false })
  return factoryCalls[0].ctx
}

describe('agentOf by conversation', () => {
  it('P2-06-01 派生与根按对话认：agentOf(2) 就是 SPAWN_E；agentOf(1) 就是 agentIdentity(1) 交回的那个对象（根、没有 callerId）；每次现问、不缓存', async () => {
    const session = setLock('s1', lockD())
    session.identities.set(2, SPAWN_E)
    const ctx = await sessionCtx()
    const lookup = vi.spyOn(session, 'agentIdentity')

    expect(ctx.agentOf!(2)).toBe(SPAWN_E)
    expect(ctx.agentOf!(2)?.callerId).toBe('sub-a1')
    lookup.mockClear()
    sessionOf.mockClear()

    expect(ctx.agentOf!(2)).toBe(SPAWN_E)
    const root = ctx.agentOf!(1)
    expect(root).toBe(lookup.mock.results[1].value)
    expect(root?.profileName).toBe('work')
    expect(root?.kind).toBe('root')
    expect('callerId' in root!).toBe(false)
    expect(lookup.mock.calls).toEqual([[2], [1]])
    expect(sessionOf.mock.calls).toEqual([['s1'], ['s1']])
  })

  it('P2-06-02 hook agent：agentOf(3) 就是 HOOK_R（spawned、callerId sub-r1）', async () => {
    setLock('s1', lockD()).identities.set(3, HOOK_R)
    const agent = (await sessionCtx()).agentOf!(3)
    expect(agent).toBe(HOOK_R)
    expect(agent?.kind).toBe('spawned')
    expect(agent?.callerId).toBe('sub-r1')
  })

  it('P2-06-03 不认识的 / 非派生的对话：原样交回 agentIdentity 给的（根身份），对话 id 原样传下去', async () => {
    const session = setLock('s1', lockD())
    const ctx = await sessionCtx()
    const lookup = vi.spyOn(session, 'agentIdentity')
    const fork = ctx.agentOf!(5)
    const unknown = ctx.agentOf!(999)
    expect(lookup.mock.calls).toEqual([[5], [999]])
    expect(fork).toBe(lookup.mock.results[0].value)
    expect(unknown).toBe(lookup.mock.results[1].value)
    expect(fork).toMatchObject({ profileName: 'work', kind: 'root' })
    expect(unknown).toMatchObject({ profileName: 'work', kind: 'root' })
  })

  it('P2-06-04 会话开着但没锁：根对话 / 不认识的 → undefined；派生的照认', async () => {
    setLock('s1', undefined).identities.set(2, SPAWN_E)
    const ctx = await sessionCtx()
    expect(ctx.agentOf!(1)).toBeUndefined()
    expect(ctx.agentOf!(999)).toBeUndefined()
    expect(ctx.agentOf!(2)).toBe(SPAWN_E)
    expect(withCallAgent(ctx, { conversationId: 1 }).agent).toBeUndefined()
    expect(withCallAgent(ctx, { conversationId: 2 }).agent).toBe(SPAWN_E)
  })

  it('P2-06-05a 会话没开：undefined，不抛；问过 sessionOf(s1)，从不打开 / peek', async () => {
    const ctx = await sessionCtx()
    expect(() => ctx.agentOf!(1)).not.toThrow()
    expect(ctx.agentOf!(1)).toBeUndefined()
    expect(ctx.agentOf!(2)).toBeUndefined()
    expect(sessionOf).toHaveBeenCalledWith('s1')
    expect(fake.calls.filter(([kind]) => kind === 'open' || kind === 'peek')).toEqual([])
  })

  it('P2-06-05b / P2-06-06 开着时建的 ctx：会话关了 → undefined，旧实例不再被问；重开后跟着新实例走', async () => {
    const first = setLock('s1', lockD())
    first.identities.set(2, SPAWN_E)
    const ctx = await sessionCtx()
    expect(ctx.agentOf!(2)).toBe(SPAWN_E)
    const lookup = vi.spyOn(first, 'agentIdentity')

    await fake.close('s1')
    expect(ctx.agentOf!(2)).toBeUndefined()
    expect(lookup).not.toHaveBeenCalled()

    // P2-06-06：重开（新实例、新锁、新记录）—— 旧 ctx 认的是新的
    const SPAWN_E2: AgentIdentity = { ...SPAWN_E, profileName: 'explore2', callerId: 'sub-a2' }
    const second = fake.put('s1', { lock: lockD({ profileName: 'bot' }) })
    second.identities.set(2, SPAWN_E2)
    expect(ctx.agentOf!(2)).toBe(SPAWN_E2)
    expect(ctx.agentOf!(1)?.profileName).toBe('bot')
    expect(lookup).not.toHaveBeenCalled()
  })

  it('P2-06-07 出错不抛（P1-11 PIN-15）：sessionOf 抛 / agentIdentity 抛 → undefined 并 warn（带会话 id）；各处落回兜底', async () => {
    const session = setLock('s1', lockD())
    session.identities.set(2, SPAWN_E)
    const ctx = await sessionCtx()

    // (a) sessionOf 抛
    sessionOf.mockImplementationOnce(() => {
      throw new Error('host gone')
    })
    expect(ctx.agentOf!(2)).toBeUndefined()
    expect(mocks.log.warn).toHaveBeenCalledTimes(1)
    expect(String(mocks.log.warn.mock.calls[0][0])).toContain('s1')

    // (b) agentIdentity 抛
    mocks.log.warn.mockClear()
    vi.spyOn(session, 'agentIdentity').mockImplementationOnce(() => {
      throw new Error('directory broken')
    })
    expect(ctx.agentOf!(2)).toBeUndefined()
    expect(mocks.log.warn).toHaveBeenCalledTimes(1)
    const warning = String(mocks.log.warn.mock.calls[0][0])
    expect(warning).toContain('s1')
    expect(warning).toContain('2')

    // (c) 经用它的地方：章、门的主体、MCP 调用方 id 都落回兜底
    const builtin = await host.buildBuiltinTools({ sessionId: 's1', sandboxed: false })
    await host.resolveAgentTools(requestD({ names: ['mcp:ssh'] }), { signal: signal() })
    sessionOf.mockImplementation(() => {
      throw new Error('host gone')
    })
    expect(agentActorOf(withCallAgent(ctx, { conversationId: 2 }))).toBe('shuvix-agent/unknown')
    expect(securityCtxOf(builtin.find((t) => t.name === 'read')!, 2).agent).toBeUndefined()
    expect(callerIdOfCall(0)(2)).toBe('s1')
  })

  it('P2-06-13 actor 经宿主 ctx 按对话盖章：1 → work/sonnet、2 → explore/haiku、3 → permission-reviewer/haiku、4 → explore/unknown；模型惰性取', async () => {
    const getModelConfig = vi.fn(haiku)
    const spawn: AgentIdentity = { ...SPAWN_E, getModelConfig }
    const session = setLock('s1', lockD())
    session.identities.set(2, spawn)
    session.identities.set(3, HOOK_R)
    session.identities.set(4, BARE)
    const ctx = await sessionCtx()
    const actor = (c: number): string => agentActorOf(withCallAgent(ctx, { conversationId: c }))

    expect(ctx.agentOf!(2)).toBe(spawn)
    expect(getModelConfig).not.toHaveBeenCalled()

    expect(actor(1)).toBe('shuvix-work/claude-sonnet-4-5')
    expect(actor(2)).toBe('shuvix-explore/claude-haiku-4-5')
    expect(getModelConfig).toHaveBeenCalledTimes(1)
    expect(actor(3)).toBe('shuvix-permission-reviewer/claude-haiku-4-5')
    expect(actor(4)).toBe('shuvix-explore/unknown')

    session.lock = undefined
    expect(actor(1)).toBe('shuvix-agent/unknown')
    expect(actor(2)).toBe('shuvix-explore/claude-haiku-4-5')
  })

  it('P2-06-26（改写 H11-45）根身份就是 agentIdentity(1) 给的对象：没有 callerId；模型配置取锁定的模型；actor = shuvix-work/claude-sonnet-4-5', async () => {
    const session = setLock('s1', lockD())
    const ctx = await sessionCtx()
    const lookup = vi.spyOn(session, 'agentIdentity')
    const agent = ctx.agentOf!(1)
    expect(agent).toBe(lookup.mock.results[0].value)
    expect(agent).not.toHaveProperty('callerId')
    expect(agent?.getModelConfig?.()).toEqual({
      provider: 'anthropic',
      model: 'claude-sonnet-4-5',
      capabilities: {}
    })
    expect(agentActorOf({ agent })).toBe('shuvix-work/claude-sonnet-4-5')
  })

  it('P2-06-27（改写 H11-46/47，保留 H11-50）现读：同一个 ctx 跟着锁走；模型那一截取 modelId、从不取 provider；只按 s1 问', async () => {
    const session = setLock('s1', undefined)
    const ctx = await sessionCtx()
    const actor = (): string => agentActorOf(withCallAgent(ctx, { conversationId: 1 }))
    expect(actor()).toBe('shuvix-agent/unknown')
    session.lock = lockD({ model: { provider: 'p', modelId: 'm1' } })
    expect(actor()).toBe('shuvix-work/m1')
    session.lock = undefined
    expect(ctx.agentOf!(1)).toBeUndefined()
    session.lock = lockD({ profileName: 'bot', model: { provider: 'p', modelId: 'm2' } })
    expect(actor()).toBe('shuvix-bot/m2')
    session.lock = lockD({ profileName: 'my bot' })
    expect(actor()).toBe('shuvix-my-bot/claude-sonnet-4-5')
    session.lock = lockD({ model: { provider: 'provider-x', modelId: 'model-y' } })
    expect(actor()).toBe('shuvix-work/model-y')
    expect(actor()).not.toContain('provider-x')
    expect(new Set(sessionOf.mock.calls.map(([id]) => id))).toEqual(new Set(['s1']))
  })
})

// ─── 调用方 id（MCP `_meta`） ──────────────────────────────────────────

describe('callerId by conversation', () => {
  it('P2-06-08 创建时的注册项：1 / 5 / 999 → s1；2 → sub-a1；3 → sub-r1', async () => {
    const session = setLock('s1', lockD())
    session.identities.set(2, SPAWN_E)
    session.identities.set(3, HOOK_R)
    await host.resolveAgentTools(requestD({ names: ['mcp:ssh'] }), { signal: signal() })
    const callerIdOf = callerIdOfCall(0)
    expect(callerIdOf(1)).toBe('s1')
    expect(callerIdOf(2)).toBe('sub-a1')
    expect(callerIdOf(3)).toBe('sub-r1')
    expect(callerIdOf(5)).toBe('s1')
    expect(callerIdOf(999)).toBe('s1')
  })

  it('P2-06-09 重建时的注册项：同一张表；fork 锁上 5 → s1、2 → sub-a1；重建期间不问 sessionOf', async () => {
    const session = setLock('s1', lockD())
    session.identities.set(2, SPAWN_E)
    session.identities.set(3, HOOK_R)
    await host.rebuildAgentTools(lockD(), { sessionId: 's1' })
    expect(sessionOf).not.toHaveBeenCalled()
    const callerIdOf = callerIdOfCall(0)
    expect(callerIdOf(1)).toBe('s1')
    expect(callerIdOf(2)).toBe('sub-a1')
    expect(callerIdOf(3)).toBe('sub-r1')
    expect(callerIdOf(5)).toBe('s1')
    expect(callerIdOf(999)).toBe('s1')
    expect(sessionOf).toHaveBeenCalled()

    sessionOf.mockClear()
    session.lock = lockD({ conversationId: 5 as never })
    await host.rebuildAgentTools(lockD({ conversationId: 5 as never }), { sessionId: 's1' })
    expect(sessionOf).not.toHaveBeenCalled()
    expect(callerIdOfCall(1)(5)).toBe('s1')
    expect(callerIdOfCall(1)(2)).toBe('sub-a1')
  })

  it('P2-06-10 按调用现取，不在注册那一刻定死：记录改了 → 新 id；锁清了 → 根报 s1；会话关了 → 都报 s1', async () => {
    const session = setLock('s1', lockD())
    session.identities.set(2, SPAWN_E)
    await host.rebuildAgentTools(lockD(), { sessionId: 's1' })
    const callerIdOf = callerIdOfCall(0)
    expect(callerIdOf(2)).toBe('sub-a1')

    session.identities.set(2, { ...SPAWN_E, callerId: 'sub-a2' })
    expect(callerIdOf(2)).toBe('sub-a2')

    session.lock = undefined
    expect(callerIdOf(1)).toBe('s1')
    expect(callerIdOf(2)).toBe('sub-a2')

    await fake.close('s1')
    expect(callerIdOf(1)).toBe('s1')
    expect(callerIdOf(2)).toBe('s1')
  })

  it('P2-06-11 落回会话 id：根身份没有 callerId；派生身份缺 callerId（PIN-03）；sessionOf 抛错 —— callerIdOf 自己从不抛', async () => {
    const session = setLock('s1', lockD())
    session.identities.set(4, { profileName: 'explore', kind: 'spawned' })
    await host.resolveAgentTools(requestD({ names: ['mcp:ssh'] }), { signal: signal() })
    const callerIdOf = callerIdOfCall(0)
    expect(callerIdOf(1)).toBe('s1')
    expect(callerIdOf(4)).toBe('s1')
    sessionOf.mockImplementation(() => {
      throw new Error('host gone')
    })
    expect(() => callerIdOf(4)).not.toThrow()
    expect(callerIdOf(4)).toBe('s1')
  })
})

// ─── 会话之间互不串 ─────────────────────────────────────────────────────

describe('cross-session isolation', () => {
  /** P2-06-23 的布置：s1 有派生 agent，s2 只有根；两边各建内置工具、各解析一次 ssh */
  async function twoSessions(): Promise<{
    s1Ctx: ToolContext
    s2Ctx: ToolContext
    s1Tools: readonly ToolRegistration[]
    s2Tools: readonly ToolRegistration[]
  }> {
    setLock('s1', lockD({ model: { provider: 'p', modelId: 'm1' } })).identities.set(2, SPAWN_E)
    setLock('s2', lockD({ profileName: 'bot', model: { provider: 'p', modelId: 'm2' } }))
    const s1Tools = await host.buildBuiltinTools({ sessionId: 's1', sandboxed: false })
    const s1Ctx = factoryCalls.at(-1)!.ctx
    const s2Tools = await host.buildBuiltinTools({ sessionId: 's2', sandboxed: false })
    const s2Ctx = factoryCalls.at(-1)!.ctx
    await host.resolveAgentTools(requestD({ names: ['mcp:ssh'] }), { signal: signal() })
    await host.resolveAgentTools(
      requestD({ names: ['mcp:ssh'], sessionId: 's2', rootSessionId: 's2', selfSessionId: 's2' }),
      { signal: signal() }
    )
    return { s1Ctx, s2Ctx, s1Tools, s2Tools }
  }

  const actorOf = (ctx: ToolContext, c: number): string =>
    agentActorOf(withCallAgent(ctx, { conversationId: c }))

  it('P2-06-23（并入 H11-54）两条会话、同一个对话 id：各认各的（身份、章、门的主体、调用方 id）', async () => {
    const { s1Ctx, s2Ctx, s1Tools, s2Tools } = await twoSessions()

    expect(s1Ctx.agentOf!(2)).toBe(SPAWN_E)
    const s2Agent = s2Ctx.agentOf!(2)
    expect(s2Agent).toMatchObject({ profileName: 'bot', kind: 'root' })
    expect(s2Agent).not.toHaveProperty('callerId')

    expect(actorOf(s1Ctx, 2)).toBe('shuvix-explore/claude-haiku-4-5')
    expect(actorOf(s1Ctx, 1)).toBe('shuvix-work/m1')
    expect(actorOf(s2Ctx, 2)).toBe('shuvix-bot/m2')

    const s1Gate = securityCtxOf(s1Tools[0], 2)
    expect(s1Gate.agent).toBe(SPAWN_E)
    expect(s1Gate.sessionId).toBe('s1')
    const s2Gate = securityCtxOf(s2Tools[0], 2)
    expect(s2Gate.agent).toMatchObject({ profileName: 'bot', kind: 'root' })
    expect(s2Gate.sessionId).toBe('s2')

    expect(callerIdOfCall(0)(2)).toBe('sub-a1')
    expect(callerIdOfCall(1)(2)).toBe('s2')

    sessionOf.mockClear()
    s1Ctx.agentOf!(2)
    actorOf(s1Ctx, 1)
    expect(new Set(sessionOf.mock.calls.map(([id]) => id))).toEqual(new Set(['s1']))
    sessionOf.mockClear()
    s2Ctx.agentOf!(2)
    actorOf(s2Ctx, 1)
    expect(new Set(sessionOf.mock.calls.map(([id]) => id))).toEqual(new Set(['s2']))
  })

  it('P2-06-24 一条会话关了：它落回兜底，另一条照旧', async () => {
    const { s1Ctx, s2Ctx } = await twoSessions()
    await fake.close('s2')

    expect(s2Ctx.agentOf!(2)).toBeUndefined()
    expect(callerIdOfCall(1)(2)).toBe('s2')
    expect(actorOf(s2Ctx, 2)).toBe('shuvix-agent/unknown')

    expect(s1Ctx.agentOf!(2)).toBe(SPAWN_E)
    expect(callerIdOfCall(0)(2)).toBe('sub-a1')
    expect(actorOf(s1Ctx, 2)).toMatch(/^shuvix-explore\//)
  })
})

// ─── `_meta` 端到端（真 McpManager + 真 SDK Server，P2-06-12 / PIN-07） ───────────

describe('MCP _meta end to end', () => {
  it('P2-06-12 / P2-07-08 可信（inproc 内置）的带调用方 id、taskId 与 conversationId，不可信的只带 toolCallId；根与派生共用会话 s1 那一份实例', async () => {
    const metas: Array<{ server: string; meta: unknown }> = []
    const scopes: Array<{ server: string; scope: unknown }> = []
    const store = {
      findById: (id: string) => rows.find((r) => r.id === id),
      findEnabled: () => rows,
      findAll: () => rows,
      updateCachedTools: () => {}
    }
    const rows = [
      mcpRow({ id: 'ssh-id', name: 'ssh', type: 'inproc', url: '', isBuiltin: 1 }),
      mcpRow({ id: 'web-id', name: 'web', type: 'http', isBuiltin: 0 })
    ]
    const real = new McpManager({
      store: store as never,
      createTransport: async (server, scope) => {
        scopes.push({ server: server.name, scope })
        const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
        const tool = server.name === 'ssh' ? 'exec' : 'search'
        const mcp = new Server(
          { name: server.name, version: '0.0.0' },
          { capabilities: { tools: {} } }
        )
        mcp.setRequestHandler(ListToolsRequestSchema, async () => ({
          tools: [{ name: tool, inputSchema: { type: 'object' as const, properties: {} } }]
        }))
        mcp.setRequestHandler(CallToolRequestSchema, async (request) => {
          metas.push({ server: server.name, meta: request.params._meta })
          return { content: [{ type: 'text' as const, text: 'ok' }] }
        })
        await mcp.connect(serverSide)
        return clientSide
      }
    })
    mocks.registrationsFromDeclarations.mockImplementation(
      (
        server: string,
        sid: string,
        decls: readonly McpToolDeclaration[],
        opts: McpRegistrationOptions
      ) => real.registrationsFromDeclarations(server, sid, decls, opts)
    )
    setLock('s1', lockD()).identities.set(2, SPAWN_E)

    const set = await host.rebuildAgentTools(
      lockD({ mcp: { ssh: [decl('exec', true)], web: [decl('search', false)] } }),
      { sessionId: 's1' }
    )
    const rawOf = (server: string): ToolRegistration => {
      const wrapped = set.mcp!.find((m) => m.server === server)!.tools[0]
      return mocks.wrapCalls.find((c) => c.wrapped === wrapped)!.tool as ToolRegistration
    }
    const call = async (server: string, api: Record<string, unknown>): Promise<void> => {
      const result = await rawOf(server).execute(
        {},
        api as unknown as ToolExecutionApi,
        {} as Context
      )
      expect(result.isError).toBeFalsy()
    }

    try {
      await call('ssh', { callId: 'pi-2', taskId: 21, conversationId: 2 })
      await call('ssh', { callId: 'pi-1', taskId: 20, conversationId: 1 })
      await call('web', { callId: 'pi-3', taskId: 22, conversationId: 2 })

      expect(metas.map((m) => m.server)).toEqual(['ssh', 'ssh', 'web'])
      // P2-07-08：可信的另带发起调用的对话（内置服务器经 agentOf 认主体）
      expect(metas[0].meta).toStrictEqual({
        'shuvix.dev/toolCallId': 'pi-2',
        'shuvix.dev/agentId': 'sub-a1',
        'shuvix.dev/taskId': 21,
        'shuvix.dev/conversationId': 2
      })
      expect(metas[1].meta).toStrictEqual({
        'shuvix.dev/toolCallId': 'pi-1',
        'shuvix.dev/agentId': 's1',
        'shuvix.dev/taskId': 20,
        'shuvix.dev/conversationId': 1
      })
      expect(metas[2].meta).toStrictEqual({ 'shuvix.dev/toolCallId': 'pi-3' })
      // ssh 只建过一份实例，按会话 s1 —— 根与派生共用
      expect(scopes.filter((s) => s.server === 'ssh')).toEqual([
        { server: 'ssh', scope: { sessionId: 's1' } }
      ])
    } finally {
      await real.disconnectAll()
    }
  })
})

// ─── 档案模型解析 ─────────────────────────────────────────────────────

describe('档案模型解析', () => {
  it('P2-04-38（改写 H11-67；P2-13 删了旧的 agentFactory 那半）resolveProfileModelSpec 还在：可用 → 模型配置含能力点，不可用 → null；ToolHost 的派生解析走得通', async () => {
    mocks.findAllEnabledModels.mockReturnValue([
      { providerId: 'prov-1', modelId: 'gpt-5', capabilities: '{"reasoning":true}' }
    ])
    expect(resolveProfileModelSpec('prov-1/gpt-5')).toEqual({
      provider: 'prov-1',
      model: 'gpt-5',
      capabilities: { reasoning: true }
    })
    expect(resolveProfileModelSpec('nope/missing')).toBeNull()

    // 同一份 coding 档案经 ToolHost 的派生解析照常解析
    const profile = inProcess(profileOf('coding'))
    const resolved = await host.resolveAgentTools(SR_D({ profile }), { signal: signal() })
    expect(resolved.agent?.name).toBe('agent')
  })
})

// ─── 与锁的拼法对得上 ───────────────────────────────────────────────────

describe('与运行时的拼法', () => {
  it('composeAgentTools 拼出 L_D 的工具次序（work 名单 + context7 一台）', async () => {
    const builtin = await host.buildBuiltinTools({ sessionId: 's1', sandboxed: true })
    const resolved = await host.resolveAgentTools(requestD({ names: N_W_WITHOUT_SSH }), {
      signal: signal()
    })
    expect(composeAgentTools({ names: N_W_WITHOUT_SSH, builtin, set: resolved }).toolNames).toEqual(
      lockD().toolNames
    )
  })
})

const N_W_WITHOUT_SSH = requestD().names.filter((n) => n !== 'mcp:ssh')

// ─── 派生 agent（P2-04：docs/pi-durable/p2-04-test-design.md，P2-04-xx） ───────────────

/** 根会话 s1 属于项目 p1，别的 id（agentId）什么都查不到 —— 按 agentId 查项目就会露馅 */
function keyedProjectLookup(): void {
  mocks.pick.mockImplementation((id: string) => (id === 's1' ? { projectId: 'p1' } : undefined))
}

/** 一组按 agent 工具里交出的全部工具 */
function allTools(set: AgentToolSet): ToolRegistration[] {
  return [
    ...(set.agent ? [set.agent] : []),
    ...(set.skill ? [set.skill] : []),
    ...(set.mcp ?? []).flatMap((m) => m.tools),
    ...(set.tools ?? []),
    ...(set.extraTools ?? [])
  ]
}

/** 派发工具的实参（P2-05 PIN-16：只有会话级的 ctx，调用方由工具从 api 读）与实参个数 */
function dispatchArgs(i = 0): { ctx: ToolContext; argCount: number } {
  const call = mocks.createAgentTool.mock.calls[i] as unknown[]
  return { ctx: call[0] as ToolContext, argCount: call.length }
}

describe('resolveAgentTools (spawned)', () => {
  it('P2-04-02 每样资源都按根会话找：状态 / 连接 / 声明 / 注册 / SkillTool 的项目 / 包装 / 派发工具的 ctx（P2-05-52）；没有一处收到 sub-a1；解析不问会话宿主', async () => {
    keyedProjectLookup()
    const resolved = await host.resolveAgentTools(
      SR_D({ names: ['read', 'agent', 'skill', 'mcp:context7'] }),
      { signal: signal() }
    )
    expect(mocks.statusByName.mock.calls).toEqual([['context7', 's1']])
    expect(mocks.ensureServerByName.mock.calls).toEqual([
      ['context7', { timeoutMs: LAZY_CONNECT_TIMEOUT_MS, sessionId: 's1' }]
    ])
    expect(mocks.declarationsOf.mock.calls).toEqual([['context7', 's1']])
    expect(mocks.registrationsFromDeclarations.mock.calls[0].slice(0, 2)).toEqual([
      'context7',
      's1'
    ])
    expect(mocks.skillToolCalls).toEqual([{ args: ['enabled', '/w/proj'] }])
    expect(mocks.findModelInvocable.mock.calls).toEqual([['/w/proj']])
    expect(mocks.pick.mock.calls.length).toBeGreaterThan(0)
    for (const [id] of mocks.pick.mock.calls) expect(id).toBe('s1')

    const tools = allTools(resolved)
    expect(tools.length).toBeGreaterThan(0)
    for (const tool of tools) {
      const opts = wrapOf(tool)
      expect(Object.keys(opts).sort()).toEqual([
        'executionHooks',
        'redaction',
        'security',
        'sessionId',
        'spill'
      ])
      expect(opts).toMatchObject({ sessionId: 's1', spill: 'auto' })
      expect(opts.security).toBeTypeOf('function')
    }

    // 派发工具的 ctx 也归根会话（P2-05-52：调用方由工具从 api 读，不再是 agentId）
    expect(dispatchArgs().ctx.sessionId).toBe('s1')
    const recorded = JSON.stringify([
      mocks.statusByName.mock.calls,
      mocks.ensureServerByName.mock.calls,
      mocks.declarationsOf.mock.calls,
      mocks.registrationsFromDeclarations.mock.calls.map((c) => c.slice(0, 3)),
      mocks.skillToolCalls,
      mocks.pick.mock.calls,
      mocks.projectPick.mock.calls,
      mocks.broadcast.mock.calls,
      mocks.wrapCalls.map((c) => c.opts),
      dispatchArgs().ctx.sessionId
    ])
    expect(recorded).not.toContain('sub-a1')
    expect(sessionOf).not.toHaveBeenCalled()
  })

  it("P2-04-03 派生 agent 的技能货架同根：会话勾选（pickSettings，连同里面的 `skill:other` / `mcp:custom`）一眼不看；coding 归一名单写了 `skill` → SkillTool 一次（'enabled'），货架是模型可调用的全部；不带未声明的 MCP", async () => {
    mocks.pickSettings.mockReturnValue({ enabledTools: ['skill:other', 'mcp:custom'] })
    const names = normalizeToolNames('spawned', profileOf('coding').tools, undefined)
    expect(names).toContain('skill')
    expect(names.filter((n) => n.startsWith('skill:'))).toEqual([])
    const resolved = await host.resolveAgentTools(SR_D({ names }), { signal: signal() })
    expect(mocks.skillToolCalls).toHaveLength(1)
    expect(mocks.skillToolCalls[0].args[0]).toBe('enabled')
    // 架上 = findModelInvocable 的假数据（只许用户调用的 other 不在其中）
    expect(resolved.skills).toEqual(['builtin:drawing', 'pdf'])
    expect(resolved.mcp?.map((m) => m.server)).toEqual([])
    expect(mocks.pickSettings).not.toHaveBeenCalled()
  })

  it("P2-04-04 派生的上架规则同根：恰好（'enabled'、根会话项目）两个实参、不查 findAll（不按锁）；一个都不在架 → 构造一次、不挂、skills 为空", async () => {
    const names = ['read', 'skill']
    const resolved = await host.resolveAgentTools(SR_D({ names }), { signal: signal() })
    expect(resolved.skills).toEqual(['builtin:drawing', 'pdf'])
    expect(mocks.skillToolCalls).toEqual([{ args: ['enabled', '/w/proj'] }])
    expect(mocks.findAll).not.toHaveBeenCalled()

    mocks.skillToolCalls.length = 0
    mocks.findModelInvocable.mockReturnValue([])
    const none = await host.resolveAgentTools(SR_D({ names }), { signal: signal() })
    expect(mocks.skillToolCalls).toHaveLength(1)
    expect('skill' in none).toBe(false)
    expect(none.skills).toEqual([])
  })

  it('P2-04-05 MCP 惰性连接与失败，广播都落到根会话：只剩 ssh；两对 connecting + 一条点名 broken 的 error（解析完成之前）；不为 broken 取声明 / 建工具（PIN-03）', async () => {
    mocks.ensureServerByName.mockImplementation(async (server: string) =>
      server === 'broken' ? { ok: false, error: 'spawn npx ENOENT' } : { ok: true }
    )
    let atResolve = -1
    const resolved = await host
      .resolveAgentTools(SR_D({ names: ['mcp:broken', 'mcp:ssh'] }), { signal: signal() })
      .then((r) => {
        atResolve = mocks.broadcast.mock.calls.length
        return r
      })
    expect(resolved.mcp?.map((m) => m.server)).toEqual(['ssh'])
    const events = mocks.broadcast.mock.calls.map(([e]) => e)
    // broken 发 connecting true/false + error（3 条）；内置 ssh 不发 mcp_connecting
    expect(events).toHaveLength(3)
    expect(atResolve).toBe(3)
    for (const event of events) expect(event.sessionId).toBe('s1')
    expect(
      events
        .filter((e) => e.type === 'mcp_connecting' && e.server === 'broken')
        .map((e) => e.connecting)
    ).toEqual([true, false])
    expect(events.filter((e) => e.type === 'mcp_connecting' && e.server === 'ssh')).toEqual([])
    expect(events.filter((e) => e.type === 'error')).toEqual([
      {
        type: 'error',
        sessionId: 's1',
        error: i18next.t('chat.mcpConnectFailed', { name: 'broken', error: 'spawn npx ENOENT' })
      }
    ])
    expect(mocks.declarationsOf.mock.calls.map(([s]) => s)).toEqual(['ssh'])
    expect(mocks.registrationsFromDeclarations.mock.calls.map(([s]) => s)).toEqual(['ssh'])
  })

  it('P2-04-06 每个根会话一份实例：根先连上，派生再解析 → 不广播；两次 ensure 实参相同（s1）；两次注册都按 s1', async () => {
    await host.resolveAgentTools(requestD({ names: ['mcp:ssh'] }), { signal: signal() })
    mocks.statusByName.mockReturnValue('connected')
    mocks.broadcast.mockClear()
    await host.resolveAgentTools(SR_D({ names: ['mcp:ssh'] }), { signal: signal() })
    expect(mocks.broadcast).not.toHaveBeenCalled()
    const ensure = ['ssh', { timeoutMs: LAZY_CONNECT_TIMEOUT_MS, sessionId: 's1' }]
    expect(mocks.ensureServerByName.mock.calls).toEqual([ensure, ensure])
    expect(mocks.registrationsFromDeclarations.mock.calls.map((c) => c[1])).toEqual(['s1', 's1'])
  })

  it('P2-04-06 并发：根与派生同时等同一次连接 —— 两次 ensure 都在落定之前发出、都按 s1；它落定后两边都解析完', async () => {
    const pending = deferred<{ ok: boolean }>()
    mocks.ensureServerByName.mockReturnValue(pending.promise)
    const root = host.resolveAgentTools(requestD({ names: ['mcp:ssh'] }), { signal: signal() })
    const spawned = host.resolveAgentTools(SR_D({ names: ['mcp:ssh'] }), { signal: signal() })
    await flush()
    const ensure = ['ssh', { timeoutMs: LAZY_CONNECT_TIMEOUT_MS, sessionId: 's1' }]
    expect(mocks.ensureServerByName.mock.calls).toEqual([ensure, ensure])
    pending.resolve({ ok: true })
    const [a, b] = await Promise.all([root, spawned])
    expect(a.mcp?.map((m) => m.server)).toEqual(['ssh'])
    expect(b.mcp?.map((m) => m.server)).toEqual(['ssh'])
  })

  it('P2-04-07 派生创建的注册项的 callerIdOf（PIN-06，P2-06 已合）：1 → s1、2 → sub-a1；身份只按 s1 问；按调用现取（记录改了跟着变）', async () => {
    const session = setLock('s1', lockD())
    session.identities.set(2, SPAWN_E)
    await host.resolveAgentTools(SR_D({ names: ['mcp:ssh'] }), { signal: signal() })
    const callerIdOf = callerIdOfCall(0)
    expect(callerIdOf(1)).toBe('s1')
    expect(callerIdOf(2)).toBe('sub-a1')
    expect(sessionOf).toHaveBeenCalled()
    for (const [id] of sessionOf.mock.calls) expect(id).toBe('s1')

    // 不是从 req.selfSessionId / agentId 抄来的常量
    session.identities.set(2, { ...SPAWN_E, callerId: 'sub-a9' })
    expect(callerIdOf(2)).toBe('sub-a9')
  })

  it('P2-04-08 连接途中被中止：当场拒绝（ensure 未定）；最后一条广播是根会话的 connecting:false、没有 error；之后连上也不再广播、不取声明', async () => {
    const pending = deferred<{ ok: boolean }>()
    mocks.ensureServerByName.mockReturnValue(pending.promise)
    const controller = new AbortController()
    const resolving = host.resolveAgentTools(SR_D({ names: ['mcp:context7'] }), {
      signal: controller.signal
    })
    await flush()
    controller.abort(new Error('spawn cancelled'))
    await expect(resolving).rejects.toThrow('spawn cancelled')
    expect(mocks.broadcast.mock.calls.at(-1)?.[0]).toEqual({
      type: 'mcp_connecting',
      sessionId: 's1',
      server: 'context7',
      connecting: false
    })
    expect(mocks.broadcast.mock.calls.filter(([e]) => e.type === 'error')).toEqual([])

    const before = mocks.broadcast.mock.calls.length
    pending.resolve({ ok: true })
    await flush(10)
    expect(mocks.broadcast.mock.calls.length).toBe(before)
    expect(mocks.declarationsOf).not.toHaveBeenCalled()
  })

  it('P2-04-09 附加工具：各包一次（按 s1）、原样交回、不混进别的段；空数组 → 没有 extraTools 键（PIN-11）', async () => {
    const n1 = stubTool('next')
    const n2 = stubTool('x2')
    const resolved = await host.resolveAgentTools(SR_D({ extraTools: [n1, n2] }), {
      signal: signal()
    })
    expect(names(resolved.extraTools ?? [])).toEqual(['next', 'x2'])
    ;[n1, n2].forEach((raw, i) => {
      const wraps = mocks.wrapCalls.filter((c) => c.tool === raw)
      expect(wraps).toHaveLength(1)
      expect(Object.keys(wraps[0].opts).sort()).toEqual([
        'executionHooks',
        'redaction',
        'security',
        'sessionId',
        'spill'
      ])
      expect(wraps[0].opts.sessionId).toBe('s1')
      expect(resolved.extraTools![i]).toBe(wraps[0].wrapped)
    })
    const others = [resolved.agent, resolved.skill, ...(resolved.mcp ?? []).flatMap((m) => m.tools)]
    for (const name of ['next', 'x2']) expect(others.map((t) => t?.name)).not.toContain(name)

    const empty = await host.resolveAgentTools(SR_D({ extraTools: [] }), { signal: signal() })
    expect('extraTools' in empty).toBe(false)
  })

  it('P2-04-10 canSpawn 门与派发工具：true → 派发工具（ctx 归 s1、询问归 s1、只有 ctx 一个实参，P2-05-52）；false / 缺省 → 没有；名单没有 agent → 没有', async () => {
    const yes = await host.resolveAgentTools(SR_D(), { signal: signal() })
    expect(yes.agent?.name).toBe('agent')
    expect(mocks.createAgentTool).toHaveBeenCalledTimes(1)
    const { ctx, argCount } = dispatchArgs()
    expect(ctx.sessionId).toBe('s1')
    expect(argCount).toBe(1)
    const question = { kind: 'ask', requestId: 'q-sp' } as never
    ctx.requestUserInput!(question)
    expect(mocks.requestUserInputFor).toHaveBeenCalledWith('s1', question)

    const absentReq = SR_D()
    delete absentReq.canSpawn
    for (const req of [SR_D({ canSpawn: false }), absentReq]) {
      mocks.createAgentTool.mockClear()
      const resolved = await host.resolveAgentTools(req, { signal: signal() })
      expect('agent' in resolved).toBe(false)
      expect(mocks.createAgentTool).not.toHaveBeenCalled()
    }

    const noName = await host.resolveAgentTools(SR_D({ names: ['read'], canSpawn: true }), {
      signal: signal()
    })
    expect('agent' in noName).toBe(false)
    expect(mocks.createAgentTool).not.toHaveBeenCalled()
  })

  it('P2-04-11 根不看 canSpawn（P2-02 PIN-02）：requestD({canSpawn:false}) 照样有派发工具', async () => {
    const resolved = await host.resolveAgentTools(requestD({ canSpawn: false }), {
      signal: signal()
    })
    expect(resolved.agent).toBeDefined()
    expect(mocks.createAgentTool).toHaveBeenCalledTimes(1)
  })

  it('P2-04-12 沙箱（PIN-02）：派生解析照此刻的全局开关答；不跑内置工厂', async () => {
    mocks.sandboxGloballyActive.mockReturnValue(true)
    expect((await host.resolveAgentTools(SR_D(), { signal: signal() })).sandboxed).toBe(true)
    mocks.sandboxGloballyActive.mockReturnValue(false)
    expect((await host.resolveAgentTools(SR_D(), { signal: signal() })).sandboxed).toBe(false)
    expect(factoryCalls).toEqual([])
  })

  it('P2-04-13 派生工具的门按调用认人：agent / skill / MCP / next 在对话 2 上都是 s1 + SPAWN_E（经 agentIdentity(2)），每种工具同一个身份', async () => {
    const session = setLock('s1', lockD())
    session.identities.set(2, SPAWN_E)
    const resolved = await host.resolveAgentTools(SR_D({ extraTools: [stubTool('next')] }), {
      signal: signal()
    })
    const sample = [
      resolved.agent!,
      resolved.skill!,
      resolved.mcp![0].tools[0],
      resolved.extraTools![0]
    ]
    const lookup = vi.spyOn(session, 'agentIdentity')
    const agents = sample.map((tool) => {
      lookup.mockClear()
      const ctx = securityCtxOf(tool, 2)
      expect(ctx.sessionId).toBe('s1')
      expect(lookup.mock.calls).toEqual([[2]])
      return ctx.agent
    })
    for (const agent of agents) expect(agent).toBe(SPAWN_E)
  })

  it('P2-04-37 MTI-1 的派生请求版（PIN-06）：按 s1 连接；身份只按 s1 问、从不按 sub-a1；callerIdOf(2) = sub-a1', async () => {
    setLock('s1', lockD()).identities.set(2, SPAWN_E)
    await host.resolveAgentTools(SR_D({ names: ['mcp:ssh'] }), { signal: signal() })
    expect(mocks.ensureServerByName.mock.calls).toEqual([
      ['ssh', { timeoutMs: LAZY_CONNECT_TIMEOUT_MS, sessionId: 's1' }]
    ])
    expect(callerIdOfCall(0)(2)).toBe('sub-a1')
    expect(sessionOf.mock.calls.length).toBeGreaterThan(0)
    for (const [id] of sessionOf.mock.calls) expect(id).toBe('s1')
    expect(sessionOf).not.toHaveBeenCalledWith('sub-a1')
  })
})

describe('rebuildAgentTools (spawned)', () => {
  it('P2-04-15 不碰网络、按根会话建：不问状态 / 不连 / 不取声明与活注册项 / 不广播 / 不读会话配置 / 不问身份；注册按记录次序、s1', async () => {
    const record = SP_D({ mcp: { context7: [...D_C7], gone: [decl('x', false)] } })
    const set = await host.rebuildAgentTools(record, rctx(SP_D()))
    for (const fn of [
      mocks.statusByName,
      mocks.ensureServerByName,
      mocks.declarationsOf,
      mocks.getRegistrationsByServerName,
      mocks.broadcast,
      mocks.pickSettings
    ]) {
      expect(fn).not.toHaveBeenCalled()
    }
    expect(sessionOf).not.toHaveBeenCalled()
    const callerIdOf = { callerIdOf: expect.any(Function) }
    expect(mocks.registrationsFromDeclarations.mock.calls).toEqual([
      ['context7', 's1', [...D_C7], callerIdOf],
      ['gone', 's1', [decl('x', false)], callerIdOf]
    ])
    expect(set.mcp?.map((m) => m.server)).toEqual(['context7', 'gone'])
  })

  it.each([
    [true, true, true],
    [true, false, false],
    [false, true, false],
    [false, false, false]
  ])(
    'P2-04-16 重建的派发工具门：canSpawn=%s × 记录有 agent=%s → agent 在=%s',
    async (canSpawn, named, expected) => {
      const toolNames = named
        ? SP_D().toolNames
        : SP_D().toolNames.filter((name) => name !== 'agent')
      const set = await host.rebuildAgentTools(SP_D({ canSpawn, toolNames }), rctx(SP_D()))
      expect('agent' in set).toBe(expected)
      if (!expected) {
        expect(mocks.createAgentTool).not.toHaveBeenCalled()
        return
      }
      expect(set.agent?.name).toBe('agent')
      const { ctx, argCount } = dispatchArgs()
      expect(ctx.sessionId).toBe('s1')
      expect(argCount).toBe(1)
    }
  )

  it('P2-04-17 重建的技能：按（{ known: 记录的技能 }、根会话项目）造，描述出自 findAll；没有技能 → 不造、没有 skill；项目只按 s1 查', async () => {
    keyedProjectLookup()
    const set = await host.rebuildAgentTools(SP_D(), rctx(SP_D()))
    expect(mocks.skillToolCalls).toEqual([
      { args: [{ known: ['builtin:drawing', 'pdf'] }, '/w/proj'] }
    ])
    expect(set.skill?.description).toBe('skill: builtin:drawing, pdf')

    mocks.skillToolCalls.length = 0
    const none = await host.rebuildAgentTools(SP_D({ skills: [] }), rctx(SP_D()))
    expect(mocks.skillToolCalls).toEqual([])
    expect('skill' in none).toBe(false)
    expect(mocks.pick.mock.calls.length).toBeGreaterThan(0)
    for (const [id] of mocks.pick.mock.calls) expect(id).toBe('s1')
  })

  it('P2-04-18 next 只来自重建上下文：一条 next（unsafe），包一次（s1 / auto / security），原型链连到传入的那一个；只给 sessionId → 没有 extraTools（宿主从不自己造）', async () => {
    const context = rctx(SP_D())
    const raw = context.extraTools![0]
    const set = await host.rebuildAgentTools(SP_D(), context)
    expect(set.extraTools).toHaveLength(1)
    const next = set.extraTools![0]
    expect(next.name).toBe('next')
    expect(next.replay).toBe('unsafe')
    const wraps = mocks.wrapCalls.filter((c) => c.tool === raw)
    expect(wraps).toHaveLength(1)
    expect(wraps[0].wrapped).toBe(next)
    expect(Object.keys(wraps[0].opts).sort()).toEqual([
      'executionHooks',
      'redaction',
      'security',
      'sessionId',
      'spill'
    ])
    expect(wraps[0].opts).toMatchObject({ sessionId: 's1', spill: 'auto' })
    expect(wraps[0].opts.security).toBeTypeOf('function')
    expect(Object.prototype.isPrototypeOf.call(raw, next)).toBe(true)

    const bare = await host.rebuildAgentTools(SP_D(), { sessionId: 's1' })
    expect('extraTools' in bare).toBe(false)
  })

  it('P2-04-19 hook 派出的记录（titler）：没有 agent / skill，mcp 为空，附加工具只有 next；派发工具 / SkillTool / 注册都没调', async () => {
    const record = SP_D({
      profileName: 'titler',
      dispatch: 'hook',
      hook: 'auto-title',
      canSpawn: false,
      toolNames: ['session', 'next'],
      skills: [],
      mcp: {}
    })
    const set = await host.rebuildAgentTools(record, rctx(record))
    expect('agent' in set).toBe(false)
    expect('skill' in set).toBe(false)
    expect(set.mcp).toEqual([])
    expect(names(set.extraTools ?? [])).toEqual(['next'])
    expect(mocks.createAgentTool).not.toHaveBeenCalled()
    expect(mocks.skillToolCalls).toEqual([])
    expect(mocks.registrationsFromDeclarations).not.toHaveBeenCalled()
  })
})

describe('spawned wrapping and the L1 gate', () => {
  it('P2-04-23 next 也过 L1 门：真包装器按宿主给的选项包真 NextTool —— enforceInvocation 一次（n-2 / 21 / 2 / next）；结果仍带 details {result} 与 terminate', async () => {
    const enforceInvocation = vi.fn(async (_request: unknown) => ({ status: 'allow' as const }))
    mocks.getDesktopSecurityContext.mockImplementation(() => ({ enforceInvocation }))
    const raw = NX()
    await host.resolveAgentTools(SR_D({ names: ['read'], extraTools: [raw] }), {
      signal: signal()
    })
    const call = mocks.wrapCalls.find((c) => c.tool === raw)!
    const actual = await vi.importActual<typeof import('../../services/wrapToolOutput')>(
      '../../services/wrapToolOutput'
    )
    const wrapped = actual.wrapDurableTool(raw, call.opts as never)
    const { result } = await invokeTool(wrapped, { title: 'Gate me' } as never, {
      callId: 'n-2',
      taskId: 21,
      conversationId: 2
    })
    expect(enforceInvocation).toHaveBeenCalledTimes(1)
    expect(enforceInvocation.mock.calls[0]).toEqual([
      expect.objectContaining({
        toolCallId: 'n-2',
        taskId: 21,
        conversationId: 2,
        toolName: 'next',
        operation: undefined,
        mcp: undefined,
        onOther: 'return'
      })
    ])
    expect(result.details).toStrictEqual({ result: { title: 'Gate me' } })
    expect(result.control).toStrictEqual({ terminate: true })
  })

  it('P2-04-40（H11-40 延伸到派生路径）派生解析 + 派生重建：每个交出的工具恰好包一次，选项恰为 {s1, auto, security, 执行钩子}', async () => {
    const resolved = await host.resolveAgentTools(SR_D({ extraTools: [stubTool('next')] }), {
      signal: signal()
    })
    const rebuilt = await host.rebuildAgentTools(SP_D(), rctx(SP_D()))
    const returned = [...allTools(resolved), ...allTools(rebuilt)]
    expect(resolved.agent && resolved.skill && rebuilt.agent && rebuilt.skill).toBeTruthy()
    expect(resolved.extraTools).toHaveLength(1)
    expect(rebuilt.extraTools).toHaveLength(1)
    expect(mocks.wrapCalls).toHaveLength(returned.length)
    expect(new Set(mocks.wrapCalls.map((c) => c.tool)).size).toBe(returned.length)
    for (const tool of returned) {
      const opts = wrapOf(tool)
      expect(Object.keys(opts).sort()).toEqual([
        'executionHooks',
        'redaction',
        'security',
        'sessionId',
        'spill'
      ])
      expect(opts.sessionId).toBe('s1')
      expect(opts.spill).toBe('auto')
      expect(opts.security).toBeTypeOf('function')
    }
  })
})

// ─── 执行钩子：会话产物钉引用的版本、记版本 ─────────────────────────────────
//
//   EH-1 内置工具（会话级装配）：before = pinCallingReply(sessionOf(会话), 会话, call) **然后**
//        prepareArtifactHistory(会话)；after = recordArtifactChange(会话, call)，不再钉
//   EH-2 派生 agent 的工具：钩子按**根会话**走（sessionOf(rootSessionId)），call 里的对话 id 是派生 agent 自己的，
//        原样交给 pinCallingReply（由它判「不在当前对话里」）；会话没开 → session 参数是 undefined
//   EH-3 真包装器 + 宿主给的钩子：pinCallingReply 抛错也不让工具失败

type ExecutionHooksOf = {
  before: (call: { toolName: string; callId: string; conversationId: number }) => Promise<void>
  after: (call: { toolName: string; callId: string; conversationId: number }) => Promise<void>
}

describe('执行钩子（会话产物）', () => {
  beforeEach(() => {
    mocks.hookOrder.length = 0
    mocks.pinCallingReply.mockReset()
    mocks.prepareArtifactHistory.mockReset()
    mocks.recordArtifactChange.mockReset()
    mocks.pinCallingReply.mockImplementation(async () => {
      mocks.hookOrder.push('pin')
    })
    mocks.prepareArtifactHistory.mockImplementation(async () => {
      mocks.hookOrder.push('prepare')
    })
    mocks.recordArtifactChange.mockImplementation(async () => {
      mocks.hookOrder.push('record')
    })
  })

  it('EH-1 内置工具：before 先钉（会话、call）再补基线；after 记一版、不再钉', async () => {
    const session = sessionFor('s2')
    const tools = await host.buildBuiltinTools({ sessionId: 's2', sandboxed: false })
    const hooks = wrapOf(tools[0]).executionHooks as ExecutionHooksOf
    const call = { toolName: 'write', callId: 'c-eh1', conversationId: 1 }

    sessionOf.mockClear()
    await hooks.before(call)
    expect(mocks.hookOrder).toEqual(['pin', 'prepare'])
    expect(sessionOf).toHaveBeenCalledWith('s2')
    expect(mocks.pinCallingReply.mock.calls).toEqual([[session, 's2', call]])
    expect(mocks.pinCallingReply.mock.calls[0][0]).toBe(session)
    expect(mocks.prepareArtifactHistory.mock.calls).toEqual([['s2']])
    expect(mocks.recordArtifactChange).not.toHaveBeenCalled()

    await hooks.after(call)
    expect(mocks.hookOrder).toEqual(['pin', 'prepare', 'record'])
    expect(mocks.recordArtifactChange.mock.calls).toEqual([['s2', call]])
    expect(mocks.pinCallingReply).toHaveBeenCalledTimes(1)

    // 每个工具拿到的是同一套语义（按会话，不按工具）
    for (const tool of tools) {
      const opts = wrapOf(tool)
      expect(opts.executionHooks).toEqual({
        before: expect.any(Function),
        after: expect.any(Function)
      })
    }
  })

  it('EH-2 派生 agent：按根会话钉，派生对话的 id 原样交过去；会话没开 → session 为 undefined', async () => {
    const root = sessionFor('s1')
    const next = stubTool('next')
    await host.resolveAgentTools(SR_D({ extraTools: [next] }), { signal: signal() })
    const wrap = mocks.wrapCalls.find((c) => c.tool === next)!
    const hooks = wrap.opts.executionHooks as ExecutionHooksOf
    const call = { toolName: 'next', callId: 'c-eh2', conversationId: 7 }

    sessionOf.mockClear()
    await hooks.before(call)
    expect(sessionOf).toHaveBeenCalledWith('s1')
    expect(mocks.pinCallingReply.mock.calls).toEqual([[root, 's1', call]])
    expect(mocks.prepareArtifactHistory.mock.calls).toEqual([['s1']])
    expect(mocks.hookOrder).toEqual(['pin', 'prepare'])

    // 根会话此刻不在打开的表里（sessionOf → undefined）：照样调，由 pinCallingReply 自己判
    sessionOf.mockReturnValueOnce(undefined)
    await hooks.before({ ...call, callId: 'c-eh2b' })
    expect(mocks.pinCallingReply.mock.calls[1]).toEqual([
      undefined,
      's1',
      { ...call, callId: 'c-eh2b' }
    ])
  })

  it('EH-3 真包装器：pinCallingReply 抛错 → 工具照常执行、结果原样', async () => {
    const enforceInvocation = vi.fn(async () => ({ status: 'allowed' as const }))
    mocks.getDesktopSecurityContext.mockImplementation(() => ({ enforceInvocation }))
    mocks.pinCallingReply.mockImplementation(async () => {
      mocks.hookOrder.push('pin')
      throw new Error('pin blew up')
    })
    const execute = vi.fn(async () => ({ output: [{ type: 'text' as const, text: 'wrote it' }] }))
    const raw = stubTool('next', { execute })
    sessionFor('s1')
    await host.resolveAgentTools(SR_D({ names: ['read'], extraTools: [raw] }), {
      signal: signal()
    })
    const wrap = mocks.wrapCalls.find((c) => c.tool === raw)!
    const actual = await vi.importActual<typeof import('../../services/wrapToolOutput')>(
      '../../services/wrapToolOutput'
    )
    const wrapped = actual.wrapDurableTool(raw as never, wrap.opts as never)
    const { result } = await invokeTool(wrapped, {} as never, {
      callId: 'c-eh3',
      taskId: 3,
      conversationId: 1
    })
    expect(mocks.pinCallingReply).toHaveBeenCalledTimes(1)
    expect(execute).toHaveBeenCalledTimes(1)
    expect(enforceInvocation).toHaveBeenCalledTimes(1)
    expect(result.isError).toBeFalsy()
    expect(result.content).toEqual([{ type: 'text', text: 'wrote it' }])
    // after 照跑（工具真的执行了）
    expect(mocks.recordArtifactChange.mock.calls).toEqual([
      ['s1', { toolName: 'next', callId: 'c-eh3', conversationId: 1 }]
    ])
  })
})

// ─── reconfigureAgentTools（重配，2026-10-26） ────────────────────────────

describe('reconfigureAgentTools（重配：只解析变了的那几样）', () => {
  /** 重配的请求：s1、归一后的新名单、要新接上的服务器 */
  const reconfigureRequest = (
    names: readonly string[],
    servers: readonly string[] = []
  ): { sessionId: string; names: readonly string[]; servers: readonly string[] } => ({
    sessionId: 's1',
    names,
    servers
  })
  const reconfigure = (
    names: readonly string[],
    servers: readonly string[],
    options: { signal?: AbortSignal; connect: boolean }
  ): ReturnType<NonNullable<ToolHost['reconfigureAgentTools']>> =>
    host.reconfigureAgentTools!(reconfigureRequest(names, servers), {
      signal: options.signal ?? signal(),
      connect: options.connect
    })
  const connectingOf = (server: string): unknown[] =>
    mocks.broadcast.mock.calls
      .filter(([e]) => e.type === 'mcp_connecting' && e.server === server)
      .map(([e]) => e.connecting)

  it('HR-1 signal 已中止：当场以它的 reason 拒绝；不碰 MCP、不造 SkillTool、不包装、不广播', async () => {
    const controller = new AbortController()
    const reason = new Error('reconfigure cancelled')
    controller.abort(reason)
    await expect(
      reconfigure(['skill', 'mcp:ssh'], ['ssh'], { signal: controller.signal, connect: true })
    ).rejects.toBe(reason)
    for (const fn of [
      mocks.statusByName,
      mocks.ensureServerByName,
      mocks.declarationsOf,
      mocks.registrationsFromDeclarations,
      mocks.broadcast
    ]) {
      expect(fn).not.toHaveBeenCalled()
    }
    expect(mocks.skillToolCalls).toEqual([])
    expect(mocks.wrapCalls).toEqual([])
  })

  it('HR-2 connect:true：非内置走 statusByName，逐台 ensure（惰性超时 + 本会话）；只有没连着的非内置发 connecting 一对；声明在 ensure 之后取、按它建一次、每个工具包一次；次序 = servers 的次序', async () => {
    const order: string[] = []
    mocks.statusByName.mockImplementation((server: string) =>
      server === 'context7' ? 'disconnected' : 'connected'
    )
    mocks.ensureServerByName.mockImplementation(async (server: string) => {
      order.push(`ensure:${server}`)
      return { ok: true }
    })
    mocks.declarationsOf.mockImplementation((server: string) => {
      order.push(`declarations:${server}`)
      return (MCP_DECLS[server] ?? []).map((d) => ({ ...d }))
    })
    const result = await reconfigure(['mcp:context7', 'mcp:ssh'], ['ssh', 'context7'], {
      connect: true
    })
    expect(mocks.statusByName.mock.calls).toEqual([['context7', 's1']])
    expect(mocks.ensureServerByName.mock.calls).toEqual([
      ['ssh', { timeoutMs: LAZY_CONNECT_TIMEOUT_MS, sessionId: 's1' }],
      ['context7', { timeoutMs: LAZY_CONNECT_TIMEOUT_MS, sessionId: 's1' }]
    ])
    expect(order.indexOf('declarations:ssh')).toBeGreaterThan(order.indexOf('ensure:ssh'))
    expect(order.indexOf('declarations:context7')).toBeGreaterThan(order.indexOf('ensure:context7'))
    expect(connectingOf('ssh')).toEqual([])
    expect(connectingOf('context7')).toEqual([true, false])
    expect(mocks.registrationsFromDeclarations.mock.calls.map(([s, sid]) => [s, sid])).toEqual([
      ['ssh', 's1'],
      ['context7', 's1']
    ])
    expect(result.mcp.map((entry) => entry.server)).toEqual(['ssh', 'context7'])
    expect(result.mcp[0].declarations).toEqual(D_SSH)
    expect(result.mcp[1].declarations).toEqual(D_C7)
    expect(names(result.mcp[1].tools)).toEqual([
      'mcp__context7__resolve-library-id',
      'mcp__context7__get-library-docs'
    ])
    // 每个工具都是包装器的返回值，各包一次
    const tools = result.mcp.flatMap((entry) => entry.tools)
    expect(tools).toHaveLength(7)
    for (const tool of tools) {
      expect(mocks.wrapCalls.filter((c) => c.wrapped === tool)).toHaveLength(1)
    }
    expect('pending' in result).toBe(false)
  })

  it('HR-3 连不上：错误广播点名它，不在 mcp 里，connecting:false 照发；别的服务器照常', async () => {
    mocks.ensureServerByName.mockImplementation(async (server: string) =>
      server === 'broken' ? { ok: false, error: 'spawn npx ENOENT' } : { ok: true }
    )
    const result = await reconfigure(['mcp:broken', 'mcp:ssh'], ['broken', 'ssh'], {
      connect: true
    })
    expect(result.mcp.map((entry) => entry.server)).toEqual(['ssh'])
    expect(mocks.broadcast.mock.calls.filter(([e]) => e.type === 'error')).toEqual([
      [
        {
          type: 'error',
          sessionId: 's1',
          error: i18next.t('chat.mcpConnectFailed', { name: 'broken', error: 'spawn npx ENOENT' })
        }
      ]
    ])
    expect(connectingOf('broken')).toEqual([true, false])
    expect(mocks.declarationsOf.mock.calls.map(([s]) => s)).toEqual(['ssh'])
  })

  it('HR-4 connect:false（预判）：不 ensure、不发 mcp_connecting；已连着的交回声明 + 工具，其余按次序列进 pending；全都连着时没有 pending 键', async () => {
    mocks.statusByName.mockImplementation((server: string) =>
      server === 'context7' ? 'connected' : 'disconnected'
    )
    const result = await reconfigure(
      ['mcp:ssh', 'mcp:context7', 'mcp:broken'],
      ['ssh', 'context7', 'broken'],
      { connect: false }
    )
    expect(mocks.ensureServerByName).not.toHaveBeenCalled()
    expect(mocks.broadcast).not.toHaveBeenCalled()
    expect(result.mcp.map((entry) => entry.server)).toEqual(['context7'])
    expect(result.mcp[0].declarations).toEqual(D_C7)
    expect(names(result.mcp[0].tools)).toEqual([
      'mcp__context7__resolve-library-id',
      'mcp__context7__get-library-docs'
    ])
    expect(result.pending).toEqual(['ssh', 'broken'])
    expect(mocks.declarationsOf.mock.calls).toEqual([['context7', 's1']])

    mocks.statusByName.mockReturnValue('connected')
    const all = await reconfigure(['mcp:ssh'], ['ssh'], { connect: false })
    expect(all.mcp.map((entry) => entry.server)).toEqual(['ssh'])
    expect('pending' in all).toBe(false)
    expect(mocks.ensureServerByName).not.toHaveBeenCalled()
  })

  it('HR-5 重配从不造技能工具（货架在创建时定下）：名单里有 `skill` 也一次都不构造 SkillTool，结果里没有 skill / skills；侧栏的技能池一眼不看', async () => {
    for (const [names, connect] of [
      [['bash', 'skill', 'mcp:ssh'], true],
      [['skill'], false],
      [['bash', 'mcp:ssh'], true]
    ] as const) {
      const result = await reconfigure(names, [], { connect })
      expect(mocks.skillToolCalls).toEqual([])
      expect('skill' in result).toBe(false)
      expect('skills' in result).toBe(false)
    }
    expect(mocks.findModelInvocable).not.toHaveBeenCalled()
    expect(mocks.findEnabled).not.toHaveBeenCalled()
    expect(mocks.findAll).not.toHaveBeenCalled()
    expect(mocks.wrapCalls).toEqual([])
  })

  it('HR-6 从不造内置工具与派发工具；锁里已有、不在 servers 里的服务器一概不碰', async () => {
    setLock('s1', lockD({ mcp: { context7: D_C7.map((d) => ({ ...d })) } }))
    const result = await reconfigure([...N_W], [], { connect: true })
    expect(factoryCalls).toEqual([])
    expect(mocks.createAgentTool).not.toHaveBeenCalled()
    for (const fn of [
      mocks.statusByName,
      mocks.ensureServerByName,
      mocks.declarationsOf,
      mocks.registrationsFromDeclarations,
      mocks.getRegistrationsByServerName
    ]) {
      expect(fn).not.toHaveBeenCalled()
    }
    expect(result.mcp).toEqual([])
    // 没有新服务器时交回的只有一份空的 mcp（技能工具不在重配里，2026-10-28）
    expect(Object.keys(result).sort()).toEqual(['mcp'])
    expect(mocks.skillToolCalls).toEqual([])
  })

  it('HR-7 连接途中被中止：当场拒绝；最后一条广播是 connecting:false，没有 error；之后连上也不取声明', async () => {
    const pending = deferred<{ ok: boolean }>()
    mocks.ensureServerByName.mockReturnValue(pending.promise)
    const controller = new AbortController()
    const reconfiguring = reconfigure(['mcp:context7'], ['context7'], {
      signal: controller.signal,
      connect: true
    })
    await flush()
    controller.abort(new Error('reconfigure cancelled'))
    await expect(reconfiguring).rejects.toThrow('reconfigure cancelled')
    expect(mocks.broadcast.mock.calls.at(-1)?.[0]).toEqual({
      type: 'mcp_connecting',
      sessionId: 's1',
      server: 'context7',
      connecting: false
    })
    expect(mocks.broadcast.mock.calls.filter(([e]) => e.type === 'error')).toEqual([])
    pending.resolve({ ok: true })
    await flush(10)
    expect(mocks.declarationsOf).not.toHaveBeenCalled()
  })
})

describe('Codemode 内置 MCP callers 分流（CM-02..06）', () => {
  const ALL_SERVERS = ['browser', 'ssh', 'database', 'chrome', 'github', 'widget-expense'] as const
  const ALL_MCP_NAMES = ALL_SERVERS.map((s) => `mcp:${s}`)
  const ALL_MCP_DECLS: Record<string, McpToolDeclaration[]> = Object.fromEntries(
    ALL_SERVERS.map((s) => [s, [decl('ping', false)]])
  )

  const callersByServer = (): Record<string, ToolRegistration['callers'] | undefined> => {
    const map: Record<string, ToolRegistration['callers'] | undefined> = {}
    for (const [server, , , opts] of mocks.registrationsFromDeclarations.mock.calls as Array<
      [string, string, McpToolDeclaration[], McpRegistrationOptions | undefined]
    >) {
      map[server] = opts?.callers
    }
    return map
  }

  beforeEach(() => {
    mocks.declarationsOf.mockImplementation((server: string) =>
      (ALL_MCP_DECLS[server] ?? []).map((d) => ({ ...d }))
    )
  })

  it('CM-02 resolveAgentTools 默认分流（codemodeActive: true, mcpCallers: undefined）：browser/ssh/database 收拢为 ["tools"]，chrome/第三方/widget 为 undefined', async () => {
    await host.resolveAgentTools(
      requestD({
        names: ALL_MCP_NAMES,
        codemodeActive: true,
        mcpCallers: undefined
      }),
      { signal: signal() }
    )

    expect(callersByServer()).toEqual({
      browser: ['tools'],
      ssh: ['tools'],
      database: ['tools'],
      chrome: undefined,
      github: undefined,
      'widget-expense': undefined
    })
  })

  it('CM-03 resolveAgentTools 全收拢（codemodeActive: true, mcpCallers: ["tools"]）：所有服务器均收到 ["tools"]', async () => {
    await host.resolveAgentTools(
      requestD({
        names: ALL_MCP_NAMES,
        codemodeActive: true,
        mcpCallers: ['tools']
      }),
      { signal: signal() }
    )

    expect(callersByServer()).toEqual({
      browser: ['tools'],
      ssh: ['tools'],
      database: ['tools'],
      chrome: ['tools'],
      github: ['tools'],
      'widget-expense': ['tools']
    })
  })

  it('CM-04 resolveAgentTools 关闭 codemode（false / undefined）与派生 agent（kind: spawned）：全部收到 undefined', async () => {
    for (const req of [
      requestD({ names: ALL_MCP_NAMES, codemodeActive: false, mcpCallers: undefined }),
      requestD({ names: ALL_MCP_NAMES, codemodeActive: undefined, mcpCallers: undefined }),
      SR_D({ names: ALL_MCP_NAMES })
    ]) {
      mocks.registrationsFromDeclarations.mockClear()
      await host.resolveAgentTools(req, { signal: signal() })
      expect(callersByServer()).toEqual({
        browser: undefined,
        ssh: undefined,
        database: undefined,
        chrome: undefined,
        github: undefined,
        'widget-expense': undefined
      })
    }
  })

  it('CM-05 rebuildAgentTools 按锁重建保持 callers 分流（root codemode / codemodeMcpOnly / 无 codemode / spawned）', async () => {
    // ① root 锁含 codemode 且未设 codemodeMcpOnly → 仅 browser/ssh/database 为 ['tools']
    await host.rebuildAgentTools(
      lockD({
        toolNames: ALL_MCP_NAMES,
        mcp: ALL_MCP_DECLS,
        extensions: ['codemode']
      }),
      { sessionId: 's1' }
    )
    expect(callersByServer()).toEqual({
      browser: ['tools'],
      ssh: ['tools'],
      database: ['tools'],
      chrome: undefined,
      github: undefined,
      'widget-expense': undefined
    })

    // ② root 锁含 codemode 且 codemodeMcpOnly: true → 全部为 ['tools']
    mocks.registrationsFromDeclarations.mockClear()
    await host.rebuildAgentTools(
      lockD({
        toolNames: ALL_MCP_NAMES,
        mcp: ALL_MCP_DECLS,
        extensions: ['codemode'],
        codemodeMcpOnly: true
      }),
      { sessionId: 's1' }
    )
    expect(callersByServer()).toEqual({
      browser: ['tools'],
      ssh: ['tools'],
      database: ['tools'],
      chrome: ['tools'],
      github: ['tools'],
      'widget-expense': ['tools']
    })

    // ③ root 锁不含 codemode → 全部为 undefined
    mocks.registrationsFromDeclarations.mockClear()
    await host.rebuildAgentTools(
      lockD({
        toolNames: ALL_MCP_NAMES,
        mcp: ALL_MCP_DECLS,
        extensions: []
      }),
      { sessionId: 's1' }
    )
    expect(callersByServer()).toEqual({
      browser: undefined,
      ssh: undefined,
      database: undefined,
      chrome: undefined,
      github: undefined,
      'widget-expense': undefined
    })

    // ④ spawned 记录 → browser/ssh/database 为 undefined
    mocks.registrationsFromDeclarations.mockClear()
    const spawned = SP_D({
      toolNames: ['mcp:browser', 'mcp:ssh', 'mcp:database'],
      mcp: {
        browser: ALL_MCP_DECLS.browser,
        ssh: ALL_MCP_DECLS.ssh,
        database: ALL_MCP_DECLS.database
      }
    })
    await host.rebuildAgentTools(spawned, rctx(spawned))
    expect(callersByServer()).toEqual({
      browser: undefined,
      ssh: undefined,
      database: undefined
    })
  })

  it.each([true, false])(
    'CM-06 reconfigureAgentTools（connect: %s）保持 callers 分流',
    async (connect) => {
      if (!connect) mocks.statusByName.mockReturnValue('connected')

      // 默认分流：codemodeActive: true + mcpCallers: undefined
      await host.reconfigureAgentTools!(
        {
          sessionId: 's1',
          names: ALL_MCP_NAMES,
          servers: [...ALL_SERVERS],
          codemodeActive: true,
          mcpCallers: undefined
        },
        { signal: signal(), connect }
      )
      expect(callersByServer()).toEqual({
        browser: ['tools'],
        ssh: ['tools'],
        database: ['tools'],
        chrome: undefined,
        github: undefined,
        'widget-expense': undefined
      })

      // 全收拢：codemodeActive: true + mcpCallers: ['tools']
      mocks.registrationsFromDeclarations.mockClear()
      await host.reconfigureAgentTools!(
        {
          sessionId: 's1',
          names: ALL_MCP_NAMES,
          servers: [...ALL_SERVERS],
          codemodeActive: true,
          mcpCallers: ['tools']
        },
        { signal: signal(), connect }
      )
      expect(callersByServer()).toEqual({
        browser: ['tools'],
        ssh: ['tools'],
        database: ['tools'],
        chrome: ['tools'],
        github: ['tools'],
        'widget-expense': ['tools']
      })

      // 关闭 codemode：codemodeActive: false + mcpCallers: undefined
      mocks.registrationsFromDeclarations.mockClear()
      await host.reconfigureAgentTools!(
        {
          sessionId: 's1',
          names: ALL_MCP_NAMES,
          servers: [...ALL_SERVERS],
          codemodeActive: false,
          mcpCallers: undefined
        },
        { signal: signal(), connect }
      )
      expect(callersByServer()).toEqual({
        browser: undefined,
        ssh: undefined,
        database: undefined,
        chrome: undefined,
        github: undefined,
        'widget-expense': undefined
      })
    }
  )

  it('CM-DM-04 resolveAgentTools 内置 MCP 静默通知与停用/报错语义：browser/ssh/database 不广播 mcp_connecting（chrome 与第三方照常）；停用静默跳过不报错；真实报错仍广播 error 且其余照常返回', async () => {
    // 1) 静默通知：即使 statusByName !== 'connected'，browser/ssh/database 不发 mcp_connecting，
    //    而 chrome 与第三方 github 仍发 connecting: true → false
    mocks.statusByName.mockReturnValue('disconnected')
    mocks.broadcast.mockClear()

    await host.resolveAgentTools(
      requestD({
        names: ['mcp:browser', 'mcp:ssh', 'mcp:database', 'mcp:chrome', 'mcp:github'],
        codemodeActive: true
      }),
      { signal: signal() }
    )

    const connectingEvents = mocks.broadcast.mock.calls
      .map(([event]) => event)
      .filter((e) => e.type === 'mcp_connecting')
    expect(
      connectingEvents.filter((e) => ['browser', 'ssh', 'database'].includes(e.server))
    ).toEqual([])
    expect(connectingEvents.filter((e) => e.server === 'chrome').map((e) => e.connecting)).toEqual([
      true,
      false
    ])
    expect(connectingEvents.filter((e) => e.server === 'github').map((e) => e.connecting)).toEqual([
      true,
      false
    ])
    expect(mocks.broadcast.mock.calls.filter(([e]) => e.type === 'error')).toEqual([])

    // 2) 停用（{ ok: false } 无 error）：静默跳过、不广播 error，其余内置 MCP 照常返回
    mocks.broadcast.mockClear()
    mocks.ensureServerByName.mockImplementation(async (server: string) =>
      server === 'ssh' ? { ok: false } : { ok: true }
    )

    const disabledRes = await host.resolveAgentTools(
      requestD({
        names: ['mcp:browser', 'mcp:ssh', 'mcp:database'],
        codemodeActive: true
      }),
      { signal: signal() }
    )

    expect(disabledRes.mcp?.map((m) => m.server)).toEqual(['browser', 'database'])
    expect(mocks.broadcast.mock.calls.filter(([e]) => e.type === 'error')).toEqual([])
    expect(mocks.broadcast.mock.calls.filter(([e]) => e.type === 'mcp_connecting')).toEqual([])

    // 3) 真实连接报错（{ ok: false, error: 'boom' }）：仍广播 error，且其余内置 MCP 照常返回
    mocks.broadcast.mockClear()
    mocks.ensureServerByName.mockImplementation(async (server: string) =>
      server === 'ssh' ? { ok: false, error: 'boom' } : { ok: true }
    )

    const failedRes = await host.resolveAgentTools(
      requestD({
        names: ['mcp:browser', 'mcp:ssh', 'mcp:database'],
        codemodeActive: true
      }),
      { signal: signal() }
    )

    expect(failedRes.mcp?.map((m) => m.server)).toEqual(['browser', 'database'])
    const errors = mocks.broadcast.mock.calls
      .map(([event]) => event)
      .filter((e) => e.type === 'error')
    expect(errors).toHaveLength(1)
    expect(errors[0].sessionId).toBe('s1')
    expect(errors[0].error).toContain('ssh')
    expect(errors[0].error).toContain('boom')
  })
})

// ─── 知识库管理员 `next` 装配（DS-05 / DS-06） ─────────────────────────────

describe('knowledge-writer next tool 装配', () => {
  const libProfile = (): ReturnType<typeof profileOf> => profileOf('knowledge-writer')

  it('DS-05 root knowledge-writer 的 tools 含契约 next（extraTools 无 next），spawned 与 root work 无 next，且跨两次调用写 details', async () => {
    const resolved = await host.resolveAgentTools(
      requestD({ kind: 'root', profile: libProfile() as never }),
      { signal: signal() }
    )
    expect(names(resolved.extraTools ?? [])).not.toContain('next')
    const nexts = (resolved.tools ?? []).filter((t) => t.name === 'next')
    expect(nexts).toHaveLength(1)
    expect((nexts[0] as unknown as { parameters: unknown }).parameters).toEqual(
      KNOWLEDGE_LIBRARIAN_CONTRACT.schema
    )

    for (let i = 0; i < 2; i++) {
      const res = (
        await invokeTool(nexts[0] as unknown as ToolRegistration, {
          accepted: true,
          entries: [],
          report: `r${i}`
        })
      ).result
      expect(res.isError).toBeFalsy()
      expect(res.details).toEqual({ result: { accepted: true, entries: [], report: `r${i}` } })
      expect(res.control).toEqual({ terminate: true })
    }

    const spawned = await host.resolveAgentTools(
      requestD({ kind: 'spawned', selfSessionId: 'agent-kw', profile: libProfile() as never }),
      { signal: signal() }
    )
    expect(names(spawned.tools ?? [])).not.toContain('next')
    expect(names(spawned.extraTools ?? [])).not.toContain('next')

    const work = await host.resolveAgentTools(requestD({ kind: 'root' }), { signal: signal() })
    expect(names(work.tools ?? [])).not.toContain('next')
  })

  it('DS-06 rebuildAgentTools：knowledge-writer 锁重建出可重复写 details 的 next（不依赖 settings.knowledgeLibrarian）；work 锁无 next', async () => {
    mocks.pick.mockReturnValue({ projectId: null })
    const lock = lockD({
      kind: 'root',
      profileName: 'knowledge-writer',
      toolNames: ['read', 'next'],
      mcp: {},
      skills: []
    })
    const set = await host.rebuildAgentTools(lock, { sessionId: 's1' })
    const nexts = (set.tools ?? []).filter((t) => t.name === 'next')
    expect(nexts).toHaveLength(1)
    for (const report of ['first', 'second']) {
      const res = (
        await invokeTool(nexts[0] as unknown as ToolRegistration, {
          accepted: true,
          entries: [],
          report
        })
      ).result
      expect(res.isError).toBeFalsy()
      expect(res.details).toEqual({ result: { accepted: true, entries: [], report } })
    }
    for (const [, fields] of mocks.pick.mock.calls) expect(fields).not.toContain('settings')
    expect(mocks.pickSettings).not.toHaveBeenCalled()

    const workSet = await host.rebuildAgentTools(
      lockD({ kind: 'root', profileName: 'work', mcp: {}, skills: [] }),
      { sessionId: 's1' }
    )
    expect(names(workSet.tools ?? [])).not.toContain('next')
  })
})
