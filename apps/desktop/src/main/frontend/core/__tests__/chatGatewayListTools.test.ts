/**
 * DefaultChatGateway.listTools 的 `declaredBy` —— 会话根 Agent 的档案在 `shuvix-tools` 里声明的
 * mcp: 项对这条会话缺省生效（名单归一：会话勾选在其上增减，`-<name>` 取消声明的一台），选择器与
 * 会话设置据此把它们画成「默认勾上、可以取消」，悬停说是哪个档案带的。
 *
 * 钉的是这张表：
 *  - 档案由会话形态推导（`resolveAgentProfileName(sid)`），没有会话回落 work；
 *  - 标记的值是档案显示名，显示名为空时退回档案名；
 *  - 只标 mcp 条目，内置工具条目照旧只带 `defaultEnabled`；
 *  - 只标**真的列出来**的条目：档案点了名但此刻不可用（服务器没配）不凭空造一条出来；按全名精确匹配；
 *  - 技能**不列**（2026-10-28：技能不按会话勾选，启用着的全部上带 `skill` 工具的 agent 的货架）——
 *    没有 `skill:<name>` 条目、没有 `__skills__` 组，也不去问 skillService；技能工具 `skill` 本身是一条
 *    普通的内置工具条目（`general` 组，档案写了它就 `defaultEnabled`）。
 *
 * 组件也是一台服务器（LT-W，2026-11-04）：条目显示组件的名字和说明，标 `isWidget`，不算内置（内置的记号和排序是给随产品发布的
 * 那几台的），组还是 `mcp:*`（选择器按组筛）。
 *
 * mock 骨架照抄 chatGatewayPrompt.test.ts（网关的 import 图带 SQLite / electron / 全部工具）。
 */
import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest'

interface McpInfo {
  name: string
  label: string
  group: string
  serverStatus?: string
  isBuiltin?: boolean
}
interface SkillShot {
  name: string
  description: string
}
interface ProfileShot {
  name: string
  displayName: string
  tools: string[]
}

const mocks = vi.hoisted(() => ({
  resolveAgentProfileName: vi.fn(),
  getProfile: vi.fn(),
  findEnabled: vi.fn(),
  findById: vi.fn(),
  projectPick: vi.fn(),
  mcpInfos: [] as McpInfo[],
  widgetFindById: vi.fn()
}))

vi.mock('../../../tools/allTools', () => ({}))
vi.mock('../../../services/widget/widgetRegistry', () => ({
  widgetRegistry: { findById: mocks.widgetFindById }
}))
vi.mock('../../../services/toolRegistry', () => {
  const entries = (names: string[]): object[] =>
    names.map((name) => ({
      name,
      group: 'general' as const,
      getLabel: () => name,
      getHint: () => `${name} hint`
    }))
  // 两份刻意不同：全量里多一个另一平台的 powershell，按平台过滤后的那份（这台 macOS / Linux
  // 上的）没有它 —— 工具列表该读后者（LT-P1）
  return {
    getBuiltinToolEntries: () => entries(['read', 'bash', 'powershell', 'skill']),
    getPlatformBuiltinToolEntries: () => entries(['read', 'bash', 'skill'])
  }
})
// 会话权限表（services/acl）不在这组用例里：空表（真的那份落 SQLite，这里不起库）
vi.mock('../../../services/acl', () => ({
  sessionAcl: { pathView: () => ({ read: [], write: [] }), sandboxEntries: () => [] }
}))
vi.mock('../../../services/sessionService', () => ({
  sessionService: {
    ensureAgentSession: vi.fn(),
    getAgentSession: vi.fn(),
    lockedAgentToolDefaults: vi.fn().mockResolvedValue(undefined),
    resolveAgentProfileName: mocks.resolveAgentProfileName
  }
}))
vi.mock('../../../services/messageService', () => ({ messageService: {} }))
vi.mock('../../../services/sessionStorage', () => ({
  recordSessionModel: vi.fn(),
  recordSessionThinkingLevel: vi.fn()
}))
vi.mock('../../../services/userInputBroker', () => ({ respondToUserInput: vi.fn() }))
vi.mock('../../../services/builtinMcp/dbConnections', () => ({
  dbManager: { getConnectionInfo: vi.fn() }
}))
vi.mock('../../../services/mcpService', () => ({
  mcpService: { getAllToolInfos: () => mocks.mcpInfos }
}))
vi.mock('../../../services/skillService', () => ({
  skillService: { findEnabled: mocks.findEnabled }
}))
vi.mock('../../../dao/sessionDao', () => ({
  sessionDao: { findById: mocks.findById, touchActive: vi.fn() }
}))
vi.mock('../../../dao/projectDao', () => ({ projectDao: { pick: mocks.projectPick } }))
vi.mock('../../../services/agentService', () => ({
  agentService: { getProfile: mocks.getProfile }
}))
vi.mock('../ChatFrontendRegistry', () => ({ chatFrontendRegistry: { broadcast: vi.fn() } }))
vi.mock('../../../services/sessionDayPromptService', () => ({
  recordUserEntry: vi.fn()
}))

import { buildBuiltinProfiles } from '@shuvix/agent-runtime'
import { createInlineMdReader } from '@shuvix/agent-runtime/builtinAgents/inlineSources'

let chatGateway: (typeof import('../DefaultChatGateway'))['chatGateway']

beforeAll(async () => {
  ;({ chatGateway } = await import('../DefaultChatGateway'))
})

const SID = 's1'
const MCP_CTX: McpInfo = {
  name: 'mcp:ctx',
  label: 'ctx',
  group: 'mcp:ctx',
  serverStatus: 'connected'
}
const MCP_OTHER: McpInfo = { name: 'mcp:other', label: 'other', group: 'mcp:other' }
const BUILTIN_DRAWING: SkillShot = { name: 'builtin:drawing', description: 'draw inline figures' }
const USER_FOO: SkillShot = { name: 'foo', description: 'foo skill' }

const WORK: ProfileShot = {
  name: 'work',
  displayName: 'Work',
  tools: ['read', 'mcp:ctx', 'skill']
}

type Row = Awaited<ReturnType<typeof chatGateway.listTools>>[number]
const rowOf = (rows: Row[], name: string): Row | undefined => rows.find((r) => r.name === name)
/** 带了 declaredBy 的条目（名 → 值） */
const declaredOf = (rows: Row[]): Record<string, string> =>
  Object.fromEntries(
    rows.filter((r) => r.declaredBy !== undefined).map((r) => [r.name, r.declaredBy!])
  )

beforeEach(() => {
  mocks.resolveAgentProfileName.mockReset()
  mocks.resolveAgentProfileName.mockReturnValue('work')
  mocks.getProfile.mockReset()
  mocks.getProfile.mockImplementation((name: string) => (name === 'work' ? WORK : undefined))
  mocks.findEnabled.mockReset()
  mocks.findEnabled.mockReturnValue([BUILTIN_DRAWING, USER_FOO])
  mocks.findById.mockReset()
  mocks.findById.mockReturnValue({ id: SID, projectId: null })
  mocks.projectPick.mockReset()
  mocks.mcpInfos = [MCP_CTX, MCP_OTHER]
  mocks.widgetFindById.mockReset()
})

describe('DefaultChatGateway.listTools —— 档案声明的 mcp: 项', () => {
  it('LT-1 档案声明的 mcp:ctx 标上档案显示名，其余 mcp 条目不标；技能一条都不列，也不去问 skillService', async () => {
    const rows = await chatGateway.listTools(SID)
    expect(mocks.resolveAgentProfileName).toHaveBeenCalledWith(SID)
    expect(rowOf(rows, 'mcp:ctx')?.declaredBy).toBe('Work')
    // 条目确实列出来了（不是因为不在列表里才读到 undefined）
    expect(rowOf(rows, 'mcp:other')).toBeDefined()
    expect(rowOf(rows, 'mcp:other')?.declaredBy).toBeUndefined()
    // 技能不按会话勾选：启用着的 builtin:drawing / foo 都不成为选择器里的一行
    expect(rows.filter((r) => r.name.startsWith('skill:'))).toEqual([])
    expect(rows.filter((r) => r.group === '__skills__')).toEqual([])
    expect(mocks.findEnabled).not.toHaveBeenCalled()
  })

  it('LT-2 内置工具条目（read）从不带 declaredBy —— 它们照旧只用 defaultEnabled 表达档案白名单', async () => {
    const rows = await chatGateway.listTools(SID)
    const read = rowOf(rows, 'read')
    expect(read).toBeDefined()
    expect(read?.defaultEnabled).toBe(true)
    expect(read?.declaredBy).toBeUndefined()
    expect('declaredBy' in read!).toBe(false)
    // 档案没点名的内置工具：不勾，也不标
    expect(rowOf(rows, 'bash')).toMatchObject({ defaultEnabled: false })
    expect(rowOf(rows, 'bash')?.declaredBy).toBeUndefined()
  })

  it('LT-2b 技能工具 skill 是一条普通的内置工具（general 组）：档案写了它 → defaultEnabled，没写 → 不勾；从不带 declaredBy', async () => {
    const skill = rowOf(await chatGateway.listTools(SID), 'skill')
    expect(skill).toMatchObject({ name: 'skill', group: 'general', defaultEnabled: true })
    expect('declaredBy' in skill!).toBe(false)

    mocks.getProfile.mockImplementation((name: string) =>
      name === 'work' ? { ...WORK, tools: ['read', 'mcp:ctx'] } : undefined
    )
    expect(rowOf(await chatGateway.listTools(SID), 'skill')).toMatchObject({
      defaultEnabled: false
    })
  })

  it('LT-3 没有会话（项目编辑页那种调用）→ 回落 work 档案，不去推导形态；声明项照样标', async () => {
    const rows = await chatGateway.listTools()
    expect(mocks.resolveAgentProfileName).not.toHaveBeenCalled()
    expect(mocks.getProfile).toHaveBeenCalledWith('work')
    expect(declaredOf(rows)).toEqual({ 'mcp:ctx': 'Work' })
  })

  it('LT-4 会话形态推导出 bot → 用 bot 档案的声明与显示名', async () => {
    const BOT: ProfileShot = {
      name: 'bot',
      displayName: 'Bot Persona',
      tools: ['read', 'mcp:other', 'skill']
    }
    mocks.resolveAgentProfileName.mockReturnValue('bot')
    mocks.getProfile.mockImplementation((name: string) =>
      name === 'bot' ? BOT : name === 'work' ? WORK : undefined
    )
    const rows = await chatGateway.listTools(SID)
    expect(mocks.getProfile).toHaveBeenCalledWith('bot')
    // 标的是 bot 自己声明的那一项：work 声明的 mcp:ctx 在 bot 会话里不标
    expect(declaredOf(rows)).toEqual({ 'mcp:other': 'Bot Persona' })
  })

  it('LT-5 档案显示名为空串 → 退回档案名（悬停提示总得说出是谁声明的）', async () => {
    mocks.getProfile.mockImplementation((name: string) =>
      name === 'work' ? { ...WORK, displayName: '' } : undefined
    )
    const rows = await chatGateway.listTools(SID)
    expect(declaredOf(rows)).toEqual({ 'mcp:ctx': 'work' })
  })

  it('LT-6 档案解析不出来（getProfile 回 undefined）→ 不抛、一个条目都不标', async () => {
    mocks.getProfile.mockReturnValue(undefined)
    const rows = await chatGateway.listTools(SID)
    expect(rows.length).toBeGreaterThan(0)
    expect(declaredOf(rows)).toEqual({})
  })

  it('LT-7 档案点了名但此刻不可用的 mcp:gone（以及一条解析侧本会归成 skill 的残留 skill:missing）→ 不凭空造条目，列表长度不变', async () => {
    const baseline = (await chatGateway.listTools(SID)).length
    mocks.getProfile.mockImplementation((name: string) =>
      name === 'work' ? { ...WORK, tools: [...WORK.tools, 'mcp:gone', 'skill:missing'] } : undefined
    )
    const rows = await chatGateway.listTools(SID)
    expect(rows).toHaveLength(baseline)
    expect(rowOf(rows, 'mcp:gone')).toBeUndefined()
    expect(rowOf(rows, 'skill:missing')).toBeUndefined()
    expect(declaredOf(rows)).toEqual({ 'mcp:ctx': 'Work' })
  })

  it('LT-8 技能启用与否不影响列表：侧栏里开着几个、关着几个，列出来的都是同一份（技能本就不在其中）', async () => {
    const withSkills = await chatGateway.listTools(SID)
    mocks.findEnabled.mockReturnValue([])
    expect(await chatGateway.listTools(SID)).toEqual(withSkills)
    mocks.findEnabled.mockReturnValue([BUILTIN_DRAWING])
    expect(await chatGateway.listTools(SID)).toEqual(withSkills)
    expect(rowOf(withSkills, 'skill:builtin:drawing')).toBeUndefined()
  })

  it('LT-9 按全名精确匹配：档案点的是 mcp:ct（前缀相同的另一个名字），就不标 mcp:ctx', async () => {
    mocks.getProfile.mockImplementation((name: string) =>
      name === 'work' ? { ...WORK, tools: ['read', 'mcp:ct'] } : undefined
    )
    const rows = await chatGateway.listTools(SID)
    expect(rowOf(rows, 'mcp:ctx')).toBeDefined()
    expect(rowOf(rows, 'mcp:ctx')?.declaredBy).toBeUndefined()
    expect(declaredOf(rows)).toEqual({})
  })
})

/**
 * 平台特定的内置工具：工具列表是「这台机器上能用什么」，读按平台过滤后的注册表视图 —— 档案点了
 * `bash, powershell` 两个，这台机器上只有其中一个，另一个既不出现、也不凭空造一行来标。
 */
describe('DefaultChatGateway.listTools —— 另一个平台的命令工具不列', () => {
  it('LT-P1 档案点了 powershell（Windows 版）：内置段没有这一行，也没有它的 declaredBy；bash 照列', async () => {
    mocks.getProfile.mockImplementation((name: string) =>
      name === 'work' ? { ...WORK, tools: ['bash', 'powershell', ...WORK.tools] } : undefined
    )
    const rows = await chatGateway.listTools(SID)
    expect(rowOf(rows, 'powershell')).toBeUndefined()
    expect(rows.filter((r) => r.name === 'powershell')).toEqual([])
    expect(declaredOf(rows)).not.toHaveProperty('powershell')
    // 这台机器上有的那个照旧：勾着（档案点了名），不带 declaredBy（内置条目从不带）
    expect(rowOf(rows, 'bash')).toMatchObject({ defaultEnabled: true })
    expect(rowOf(rows, 'bash')?.declaredBy).toBeUndefined()
    expect(rows.filter((r) => r.group === 'general').map((r) => r.name)).toEqual([
      'read',
      'bash',
      'skill'
    ])
  })
})

/**
 * 内置 `chrome`（用户真实的 Chrome）不是会话可勾选的扩展能力：只出现在声明它的档案那里 ——
 * Chrome 标签页会话的基座 `tab`（那里没有选择器，也取消不了它）。桌面自己的会话（以及没有会话的
 * 项目编辑页）的选择器里根本见不到它。
 */
describe('DefaultChatGateway.listTools —— 内置 mcp:chrome 只给声明它的档案', () => {
  const MCP_BROWSER: McpInfo = {
    name: 'mcp:browser',
    label: 'browser',
    group: 'mcp:browser',
    isBuiltin: true
  }
  const MCP_CHROME: McpInfo = {
    name: 'mcp:chrome',
    label: 'chrome',
    group: 'mcp:chrome',
    isBuiltin: true
  }
  const TAB: ProfileShot = {
    name: 'tab',
    displayName: 'Chrome Tab',
    tools: ['mcp:chrome', 'ask', 'skill']
  }

  beforeEach(() => {
    mocks.mcpInfos = [MCP_BROWSER, MCP_CHROME, MCP_CTX]
    mocks.getProfile.mockImplementation((name: string) =>
      name === 'work' ? WORK : name === 'tab' ? TAB : undefined
    )
  })

  it('LT-C1 work 档案的会话：没有 mcp:chrome 这一行；browser 与别的 MCP 照列', async () => {
    const rows = await chatGateway.listTools(SID)
    expect(rowOf(rows, 'mcp:chrome')).toBeUndefined()
    expect(rowOf(rows, 'mcp:browser')).toBeDefined()
    expect(rowOf(rows, 'mcp:ctx')?.declaredBy).toBe('Work')
  })

  it("LT-C2 tab 档案的会话：mcp:chrome 在，标成 'Chrome Tab' 声明的；mcp:browser 不标", async () => {
    mocks.resolveAgentProfileName.mockReturnValue('tab')
    const rows = await chatGateway.listTools(SID)
    expect(rowOf(rows, 'mcp:chrome')).toMatchObject({
      name: 'mcp:chrome',
      label: 'chrome',
      isBuiltin: true,
      declaredBy: 'Chrome Tab'
    })
    expect(rowOf(rows, 'mcp:browser')).toBeDefined()
    expect(rowOf(rows, 'mcp:browser')?.declaredBy).toBeUndefined()
    expect(declaredOf(rows)).toEqual({ 'mcp:chrome': 'Chrome Tab' })
  })

  it('LT-C3 没有会话（项目编辑页）→ 回落 work，没有 mcp:chrome', async () => {
    const rows = await chatGateway.listTools()
    expect(rowOf(rows, 'mcp:chrome')).toBeUndefined()
    expect(mocks.resolveAgentProfileName).not.toHaveBeenCalled()
  })

  it('LT-C4 tab 档案声明了但内置 chrome 行不在（被删 / 停用）→ 不凭空造一条', async () => {
    mocks.resolveAgentProfileName.mockReturnValue('tab')
    mocks.mcpInfos = [MCP_BROWSER, MCP_CTX]
    const rows = await chatGateway.listTools(SID)
    expect(rowOf(rows, 'mcp:chrome')).toBeUndefined()
    expect(declaredOf(rows)).toEqual({})
  })

  it('LT-C5 别的档案（bot / 子会话钉的 coding）同样见不到 mcp:chrome', async () => {
    mocks.getProfile.mockImplementation((name: string) =>
      name === 'coding'
        ? { name: 'coding', displayName: 'Coding', tools: ['read', 'bash'] }
        : undefined
    )
    mocks.resolveAgentProfileName.mockReturnValue('coding')
    expect(rowOf(await chatGateway.listTools(SID), 'mcp:chrome')).toBeUndefined()
  })
})

/**
 * 没有会话时调用方可以点名档案（`options.profile`）：欢迎页直接发送新建的是无项目会话（基座
 * chat），所以它的工具选择器按 chat 画声明项；不点名（项目编辑页）回落 work。有会话时 options
 * 不作数 —— 档案恒由会话形态推导。
 */
describe('DefaultChatGateway.listTools —— 没有会话时按 options.profile 画（ML-U-7）', () => {
  const CHAT: ProfileShot = {
    name: 'chat',
    displayName: 'Chat Persona',
    tools: ['read', 'mcp:other', 'skill']
  }

  beforeEach(() => {
    mocks.getProfile.mockImplementation((name: string) =>
      name === 'work' ? WORK : name === 'chat' ? CHAT : undefined
    )
  })

  it("ML-U-7a 无 sid + {profile:'chat'} → 取 chat 档案、不推导形态；declaredBy 是 chat 的显示名", async () => {
    const rows = await chatGateway.listTools(undefined, { profile: 'chat' })
    expect(mocks.resolveAgentProfileName).not.toHaveBeenCalled()
    expect(mocks.getProfile).toHaveBeenCalledWith('chat')
    expect(mocks.getProfile).not.toHaveBeenCalledWith('work')
    // chat 没声明 mcp:ctx：欢迎页上它不标
    expect(declaredOf(rows)).toEqual({ 'mcp:other': 'Chat Persona' })
    expect(rowOf(rows, 'mcp:ctx')).toBeDefined()
    expect(rowOf(rows, 'mcp:ctx')?.declaredBy).toBeUndefined()
  })

  it('ML-U-7b 有 sid 时 options 不作数：按会话形态推导（这里推出 work）', async () => {
    mocks.resolveAgentProfileName.mockReturnValue('work')
    const rows = await chatGateway.listTools(SID, { profile: 'chat' })
    expect(mocks.resolveAgentProfileName).toHaveBeenCalledWith(SID)
    expect(mocks.getProfile).toHaveBeenCalledWith('work')
    expect(mocks.getProfile).not.toHaveBeenCalledWith('chat')
    expect(declaredOf(rows)).toEqual({ 'mcp:ctx': 'Work' })
  })

  it.each<[string, { profile?: string }]>([
    ["profile 为 ''", { profile: '' }],
    ['options 为 {}', {}]
  ])('ML-U-7c 无 sid、%s → 回落 work', async (_label, options) => {
    const rows = await chatGateway.listTools(undefined, options)
    expect(mocks.resolveAgentProfileName).not.toHaveBeenCalled()
    expect(mocks.getProfile).toHaveBeenCalledWith('work')
    expect(declaredOf(rows)).toEqual({ 'mcp:ctx': 'Work' })
  })

  it('ML-U-7d 无 sid、点名一个不存在的档案 → 不抛、一个条目都不标、列表照常', async () => {
    const baseline = (await chatGateway.listTools()).length
    const rows = await chatGateway.listTools(undefined, { profile: 'no-such-profile' })
    expect(mocks.getProfile).toHaveBeenCalledWith('no-such-profile')
    expect(rows).toHaveLength(baseline)
    expect(declaredOf(rows)).toEqual({})
    expect(rowOf(rows, 'read')?.defaultEnabled).toBe(false)
  })

  it.each(['en', 'zh', 'ja'])(
    "ML-U-7e (%s) 真内置 md：{profile:'chat'} 的技能工具 skill 默认勾上（内置条目，不带 declaredBy），没有任何 skill: 条目，也没有 mcp:chrome",
    async (language) => {
      const profiles = buildBuiltinProfiles({
        language,
        readMd: createInlineMdReader()
      })
      const chat = profiles.find((p) => p.name === 'chat')
      const work = profiles.find((p) => p.name === 'work')
      expect(chat, 'chat 档案存在').toBeDefined()
      expect(chat!.displayName).toBeTruthy()
      mocks.getProfile.mockImplementation((name: string) => profiles.find((p) => p.name === name))
      mocks.mcpInfos = [
        { name: 'mcp:browser', label: 'browser', group: 'mcp:browser', isBuiltin: true },
        { name: 'mcp:chrome', label: 'chrome', group: 'mcp:chrome', isBuiltin: true },
        MCP_CTX
      ]

      // 真内置档案写的是 `skill`（2026-10-28 起不再逐个点名 skill:builtin:<name>）
      expect(chat!.tools).toContain('skill')
      expect(chat!.tools.filter((tool) => tool.startsWith('skill:'))).toEqual([])
      const rows = await chatGateway.listTools(undefined, { profile: 'chat' })
      expect(rowOf(rows, 'skill')).toMatchObject({ group: 'general', defaultEnabled: true })
      expect(rowOf(rows, 'skill')?.declaredBy).toBeUndefined()
      expect(rows.filter((r) => r.name.startsWith('skill:'))).toEqual([])
      expect(rowOf(rows, 'mcp:chrome')).toBeUndefined()
      // chat 不声明 MCP：browser 照列、不标
      expect(rowOf(rows, 'mcp:browser')?.declaredBy).toBeUndefined()
      // 项目编辑页（work）同样默认勾上技能工具
      expect(work!.tools).toContain('skill')
      expect(rowOf(await chatGateway.listTools(), 'skill')).toMatchObject({ defaultEnabled: true })
    }
  )
})

describe('DefaultChatGateway.listTools —— 组件', () => {
  /** getAllToolInfos 算出来的组件行：配置行 isBuiltin 是 1（调用归属靠它），所以这里也是 true */
  const widgetInfo = (id: string): McpInfo => ({
    name: `mcp:widget-${id}`,
    label: `widget-${id}`,
    group: `mcp:widget-${id}`,
    serverStatus: 'connected',
    isBuiltin: true
  })

  it('LT-W1 显示名、说明、isWidget、不算内置；组和状态照旧', async () => {
    mocks.mcpInfos = [widgetInfo('a-b')]
    mocks.widgetFindById.mockReturnValue({ id: 'a-b', name: 'Reading list', description: 'Books.' })

    const row = rowOf(await chatGateway.listTools(SID), 'mcp:widget-a-b')

    expect(mocks.widgetFindById).toHaveBeenCalledWith('a-b')
    expect(row).toMatchObject({
      name: 'mcp:widget-a-b',
      label: 'Reading list',
      hint: 'Books.',
      group: 'mcp:widget-a-b',
      serverStatus: 'connected',
      isBuiltin: false,
      isWidget: true
    })
  })

  it('LT-W2 没有说明 → 没有 hint 键；组件表里没有它（行还在缓存里）→ 名字退回服务器名，仍是组件', async () => {
    mocks.mcpInfos = [widgetInfo('a-b'), widgetInfo('c-d')]
    mocks.widgetFindById.mockImplementation((id: string) =>
      id === 'a-b' ? { id, name: 'A', description: '' } : undefined
    )
    const rows = await chatGateway.listTools(SID)
    expect(rowOf(rows, 'mcp:widget-a-b')).not.toHaveProperty('hint')
    expect(rowOf(rows, 'mcp:widget-c-d')).toMatchObject({
      label: 'widget-c-d',
      isWidget: true,
      isBuiltin: false
    })
  })

  it('LT-W3 别的条目：没有 isWidget，isBuiltin 照行；id 不合规的 `widget-foo` 不是组件；不去读组件表', async () => {
    mocks.mcpInfos = [
      { name: 'mcp:browser', label: 'browser', group: 'mcp:browser', isBuiltin: true },
      { name: 'mcp:widget-foo', label: 'widget-foo', group: 'mcp:widget-foo', isBuiltin: false },
      MCP_CTX
    ]
    const rows = await chatGateway.listTools(SID)
    for (const row of rows) expect(row, row.name).not.toHaveProperty('isWidget')
    expect(rowOf(rows, 'mcp:browser')!.isBuiltin).toBe(true)
    expect(rowOf(rows, 'mcp:widget-foo')!.label).toBe('widget-foo')
    expect(mocks.widgetFindById).not.toHaveBeenCalled()
  })

  it('LT-W4 档案声明了这个组件：declaredBy 照标（勾选算同意另说，见 widgetMcpServer.test WM-C4）', async () => {
    mocks.getProfile.mockReturnValue({ ...WORK, tools: ['mcp:widget-a-b'] })
    mocks.mcpInfos = [widgetInfo('a-b')]
    mocks.widgetFindById.mockReturnValue({ id: 'a-b', name: 'A', description: '' })
    expect(rowOf(await chatGateway.listTools(SID), 'mcp:widget-a-b')!.declaredBy).toBe('Work')
  })
})
