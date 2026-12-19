/**
 * sessionService —— 会话的扩展能力勾选（`settings.enabledTools`，只收 mcp: 与取消档案声明项的
 * 记号 `-mcp:`，见 chat-protocol `toolSelection.ts`）。技能不在勾选里（2026-10-28：启用着的全部上带
 * `skill` 工具的 agent 的货架）—— 继承、抄父会话、写入口都把旧的 `skill:` / `-skill:` 条目滤掉。
 *
 * 契约：
 *   - `create` **恒写键**（空数组也写）：项目会话继承项目**保存过**的勾选，项目没保存过 /
 *     无项目 / 项目已删为空；子会话抄父会话（取消记号一并继承 / 抄过去）。继承只做净化与去重，**不按可用性过滤**
 *     （MCP 的可用 = 此刻已连接，过滤后落库就是永久丢项）；
 *   - 缺键的旧行在首次解析时按同一条规则补一次并落库（子会话抄父会话、不替父会话落库），
 *     之后是快照，不随项目配置漂移；
 *   - 勾选在创建根 Agent 时读（运行时创建 agent 时调 `resolveAgentConfig`），此刻才按可用性过滤；
 *     `agent.init().enabledTools` 回原值；
 *   - 唯一写入口 `updateEnabledTools`（2026-10-26 起）**任何时刻都接受**：先写设置、广播，再把改动交给那条会话的
 *     agent 重配（会话开着 → 交给它；没开但锁镜像说锁着 → peek 打开，存储不在就算了；都不是 → 不碰运行时）。
 *     `initAgent().created` 仍按锁回答（会话开着看运行时的锁，没开着看锁镜像 / peek 读真正的锁；销毁在途锁还在）；
 *     重配本身的细节（被拒 / 取消 / 等它落定）见 sessionServiceReconfigure.test.ts；
 *   - agent_created / agent_closing 归运行时的锁广播，sessionService 不发（见 sessionHostWiring 的 D10-39）；
 *   - ET-B1 bot 会话引用的工作项目（`settings.workProject`）与所属项目同样是继承 / 补键的来源。
 *
 * mock 面沿用 sessionServiceProfileResolution.test.ts（import 图全换假件、会话运行时换成假宿主），
 * 只把 sessionDao / projectDao 换成一张**内存行表**：补键用例要能读回自己刚写的值，
 * `pick(id, cols)` 按列返回。
 */
import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest'
import { normalizeToolNames } from '@shuvix/agent-runtime'
import { fakeHost, gate, lockRecord, resetFakeHost } from './support/fakeSessionHost'

const mocks = vi.hoisted(() => ({
  daoPick: vi.fn<(id: string, cols: string[]) => unknown>(),
  daoPickSettings: vi.fn<(id: string, keys: string[]) => unknown>(),
  daoUpdateSettings: vi.fn<(id: string, patch: Record<string, unknown>) => void>(),
  daoInsert: vi.fn<(session: { id: string; settings: Record<string, unknown> }) => void>(),
  daoFindById: vi.fn<(id: string) => unknown>(),
  projectPick: vi.fn<(id: string, cols: string[]) => unknown>(),
  readSessionRunConfig: vi.fn(),
  findModelsByProvider: vi.fn<(provider: string) => unknown[]>(() => []),
  listProviders: vi.fn<() => unknown[]>(() => []),
  findByKey: vi.fn<(key: string) => string | undefined>(),
  filterAvailableTools: vi.fn<(tools: string[], projectPath?: string) => string[]>(),
  broadcast: vi.fn<(event: Record<string, unknown>) => void>(),
  broadcastSessionConfigChanged: vi.fn<(sessionId: string) => void>(),
  daoTouchActive: vi.fn<(id: string) => void>()
}))

vi.mock('../projectService', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../projectService')>()
  const { withOpenProjectAdmission } = await import('./support/projectServiceMock')
  return withOpenProjectAdmission(actual)
})

vi.mock('../../dao/sessionDao', () => ({
  sessionDao: {
    pick: mocks.daoPick,
    pickSettings: mocks.daoPickSettings,
    updateSettings: mocks.daoUpdateSettings,
    insert: mocks.daoInsert,
    findById: mocks.daoFindById,
    deleteById: vi.fn(),
    findChildren: vi.fn(() => []),
    updateProjectId: vi.fn(),
    updateTitle: vi.fn(),
    touchActive: mocks.daoTouchActive
  }
}))
vi.mock('../../dao/sessionDayPromptDao', () => ({
  sessionDayPromptDao: { deleteBySessionId: vi.fn() }
}))
vi.mock('../sessionDayPromptService', () => ({
  recordUserEntry: vi.fn(),
  recordSessionCreated: vi.fn()
}))
vi.mock('../../dao/httpLogDao', () => ({ httpLogDao: { deleteBySessionId: vi.fn() } }))
vi.mock('../../dao/providerDao', () => ({
  providerDao: {
    findModelsByProvider: mocks.findModelsByProvider,
    findEnabled: vi.fn(() => []),
    findEnabledModels: vi.fn(() => [])
  }
}))
vi.mock('../../dao/projectDao', () => ({ projectDao: { pick: mocks.projectPick } }))
// provider 行（锁里的 pi provider id 译回行 id 用，LA-D）
vi.mock('../models', () => ({
  providerCredentialPort: { listProviders: mocks.listProviders }
}))
vi.mock('../../dao/settingsDao', () => ({ settingsDao: { findByKey: mocks.findByKey } }))
vi.mock('../messageService', () => ({ messageService: { clear: vi.fn() } }))
vi.mock('../sessionStorage', () => ({
  isDurableSession: () => true,
  readSessionRunConfig: mocks.readSessionRunConfig,
  recordSessionModel: vi.fn()
}))
vi.mock('../../i18n', () => ({ t: (key: string) => key }))
vi.mock('../../utils/paths', () => ({
  getTempWorkspace: (sid: string) => `/nonexistent/shuvix-unit/tmp/${sid}`,
  getToolResultsBase: () => '/nonexistent/shuvix-unit/tool-results'
}))
vi.mock('../mcpService', () => ({ mcpService: { closeSession: vi.fn() } }))
vi.mock('../toolAggregator', () => ({ filterAvailableTools: mocks.filterAvailableTools }))
// 会话权限表（services/acl）不在这组用例里：建会话时的生成、删会话时的清理换成空操作
vi.mock('../acl', () => ({ sessionAcl: { initialize: vi.fn(), deleteSession: vi.fn() } }))
vi.mock('../agentService', () => ({
  agentService: {
    getProfile: vi.fn((name: string) => ({
      name,
      tools: [],
      promptBlocks: []
    }))
  }
}))
// 会话运行时换成假宿主 / 假门面（真模块的依赖图带模型注册表、事件适配器）
vi.mock('../sessionHost', async () =>
  (await import('./support/fakeSessionHost')).sessionHostModuleMock()
)
vi.mock('../agentSession', async () =>
  (await import('./support/fakeSessionHost')).agentSessionModuleMock()
)
vi.mock('../bgTaskService', () => ({ killBySession: vi.fn(), setBgTaskNotifier: vi.fn() }))
vi.mock('../../agents/agentHost', () => ({ resolveProfileModelSpec: vi.fn() }))
vi.mock('../../utils/sessionConfigBroadcast', () => ({
  broadcastSessionConfigChanged: mocks.broadcastSessionConfigChanged,
  broadcastSessionListChanged: vi.fn(),
  broadcastSessionTitleChanged: vi.fn()
}))
vi.mock('../../frontend/core/ChatFrontendRegistry', () => ({
  chatFrontendRegistry: { broadcast: mocks.broadcast }
}))
vi.mock('../userInputBroker', () => ({ registerUserInputParticipant: vi.fn() }))
vi.mock('../../logger', () => ({
  createLogger: () => ({ info: () => {}, warn: () => {}, error: () => {} })
}))

let sessionService: (typeof import('../sessionService'))['sessionService']
let agentService: (typeof import('../agentService'))['agentService']

beforeAll(async () => {
  ;({ sessionService } = await import('../sessionService'))
  ;({ agentService } = await import('../agentService'))
})

// ─── 内存行表（sessionDao / projectDao 的替身） ─────────────────────────────

interface MemSession {
  id: string
  title: string
  projectId: string | null
  parentId: string | null
  settings: Record<string, unknown>
  createdAt: number
  updatedAt: number
  lastActiveAt: number
}

interface MemProject {
  id: string
  path: string
  settings: Record<string, unknown>
}

const sessions = new Map<string, MemSession>()
const projects = new Map<string, MemProject>()

/** `pick(id, cols)`：行不存在回 undefined，否则只回请求的列（深拷贝 —— 调用方改不到表） */
function pickCols(row: object | undefined, cols: readonly string[]): unknown {
  if (!row) return undefined
  const source = row as Record<string, unknown>
  return Object.fromEntries(cols.map((c) => [c, structuredClone(source[c])]))
}

function seedSession(row: {
  id: string
  projectId?: string | null
  parentId?: string | null
  settings?: Record<string, unknown>
}): void {
  sessions.set(row.id, {
    id: row.id,
    title: row.id,
    projectId: row.projectId ?? null,
    parentId: row.parentId ?? null,
    settings: row.settings ?? {},
    createdAt: 0,
    updatedAt: 0,
    lastActiveAt: 0
  })
}

function seedProject(id: string, settings: Record<string, unknown> = {}): void {
  projects.set(id, { id, path: `/nonexistent/shuvix-unit/projects/${id}`, settings })
}

/** 最近一次 `create` 落库的 settings（insert 收到的那一份） */
const insertedSettings = (): Record<string, unknown> =>
  mocks.daoInsert.mock.calls.at(-1)![0].settings

/** 对某一行的 updateSettings 调用 */
const writesTo = (id: string): unknown[][] =>
  mocks.daoUpdateSettings.mock.calls.filter((c) => c[0] === id)

let seq = 0
let SID = ''

beforeEach(() => {
  seq += 1
  // 每条用例一个新 id：sessionService 是模块单例，前面用例建出的运行时不回收
  SID = `ext-${seq}`
  sessions.clear()
  projects.clear()
  for (const m of Object.values(mocks)) m.mockReset()

  mocks.daoPick.mockImplementation((id, cols) => pickCols(sessions.get(id), cols))
  mocks.daoPickSettings.mockImplementation((id, keys) => pickCols(sessions.get(id)?.settings, keys))
  // 与真 DAO 同语义：json_set 按键合并进 settings
  mocks.daoUpdateSettings.mockImplementation((id, patch) => {
    const row = sessions.get(id)
    if (row) row.settings = { ...row.settings, ...structuredClone(patch) }
  })
  mocks.daoInsert.mockImplementation((session) => {
    sessions.set(session.id, structuredClone(session) as MemSession)
  })
  mocks.daoFindById.mockImplementation((id) => structuredClone(sessions.get(id)))
  mocks.projectPick.mockImplementation((id, cols) => pickCols(projects.get(id), cols))
  mocks.readSessionRunConfig.mockResolvedValue({})
  mocks.findModelsByProvider.mockReturnValue([])
  mocks.listProviders.mockReturnValue([])
  mocks.findByKey.mockReturnValue(undefined)
  mocks.filterAvailableTools.mockImplementation((tools) => tools)
  resetFakeHost()
})

// ─── create：恒写键 + 继承 ──────────────────────────────────────────────────

describe('EXT-U-6 / 7 / 8 create 恒写键，项目会话继承项目保存过的勾选', () => {
  it.each([
    ['不属于任何项目', (): unknown => sessionService.create({})],
    [
      '项目从没保存过扩展能力（settings 为空）',
      (): unknown => {
        seedProject('p-empty', {})
        return sessionService.create({ projectId: 'p-empty' })
      }
    ],
    [
      '项目保存过空勾选',
      (): unknown => {
        seedProject('p-none', { enabledTools: [] })
        return sessionService.create({ projectId: 'p-none' })
      }
    ],
    [
      '给了 projectId 但项目行不存在',
      (): unknown => sessionService.create({ projectId: 'p-ghost' })
    ]
  ])('EXT-U-6 %s → 落库 settings 里有 enabledTools 键且为 []', (_label, create) => {
    // 缺键专指改制前的旧会话（首次解析时会被补键）：新会话哪怕是空也必须写键，
    // 否则它会被当成旧会话、按项目「后来」的配置补进去
    create()
    expect(mocks.daoInsert).toHaveBeenCalledTimes(1)
    const settings = insertedSettings()
    expect('enabledTools' in settings).toBe(true)
    expect(settings.enabledTools).toEqual([])
  })

  it.each([
    ['普通会话', {}],
    ['bot 会话', { bot: 'scout' }],
    ['笔记本会话', { notebookPath: 'n.md' }]
  ])('EXT-U-7 %s：继承项目保存过的勾选（项目里存着的旧 skill: 条目不继承）', (_label, extra) => {
    seedProject('p1', { enabledTools: ['mcp:a', 'skill:b', 'mcp:c'] })
    sessionService.create({ projectId: 'p1', ...extra })
    expect(insertedSettings().enabledTools).toEqual(['mcp:a', 'mcp:c'])
  })

  it('EXT-U-8 继承只留 mcp:（大小写敏感、去重保序；skill: 丢掉），且不按此刻可用性过滤', () => {
    seedProject('p1', {
      enabledTools: ['bash', 'mcp:b', 'skill:b', 'MCP:Up', 'mcp:a', 'mcp:b', 'skill:b']
    })
    sessionService.create({ projectId: 'p1' })
    expect(insertedSettings().enabledTools).toEqual(['mcp:b', 'mcp:a'])

    // MCP 的「可用」= 此刻已连接：刚启动还没连上的服务器若在这里被滤掉，落库就是永久丢项
    mocks.filterAvailableTools.mockImplementation((tools) => tools.filter((n) => n !== 'mcp:a'))
    sessionService.create({ projectId: 'p1' })
    expect(insertedSettings().enabledTools).toEqual(['mcp:b', 'mcp:a'])
  })

  it.each([
    ['普通会话', {}],
    ['bot 会话', { bot: 'scout' }],
    ['笔记本会话', { notebookPath: 'n.md' }]
  ])(
    'EXT-U-8b %s：项目里取消档案声明项的记号原样继承（净化只丢内置名、固定内置 MCP 与畸形记号、去重保序）',
    (_label, extra) => {
      // 项目上取消了档案声明的第三方 MCP → 这个项目里每一条新会话都不带它（bot / 笔记本会话也一样）；
      // 固定内置 MCP 与旧的技能取消记号 `-skill:…` 不再是记号，与内置名一起丢掉
      seedProject('p1', {
        enabledTools: [
          '-mcp:custom',
          '-mcp:browser',
          'bash',
          '-read',
          'mcp:b',
          '-mcp:custom',
          '--mcp:z',
          '-skill:builtin:drawing',
          'skill:b'
        ]
      })
      sessionService.create({ projectId: 'p1', ...extra })
      expect(insertedSettings().enabledTools).toEqual(['-mcp:custom', 'mcp:b'])
    }
  )
})

describe('EXT-U-9 / 10 子会话抄父会话的勾选', () => {
  const PARENT = 'parent-row'

  it('EXT-U-9 (a) 抄的是父会话的勾选（净化 + 去重），不是项目那份', () => {
    seedProject('p1', { enabledTools: ['mcp:proj'] })
    seedSession({
      id: PARENT,
      projectId: 'p1',
      settings: { enabledTools: ['mcp:p', 'read', 'skill:p', 'mcp:p'] }
    })
    sessionService.create({ parentId: PARENT })
    expect(insertedSettings().enabledTools).toEqual(['mcp:p'])
  })

  it('EXT-U-9 (b) 父会话勾的是空 → 子会话也是空，不回落项目那份', () => {
    // 空勾选也是用户的一个选择（「这条对话一个扩展都不要」），子会话照抄
    seedProject('p1', { enabledTools: ['mcp:proj'] })
    seedSession({ id: PARENT, projectId: 'p1', settings: { enabledTools: [] } })
    sessionService.create({ parentId: PARENT })
    expect(insertedSettings().enabledTools).toEqual([])
  })

  it('EXT-U-9c 父会话的取消记号一并抄过去（不回落项目那份）', () => {
    seedProject('p1', { enabledTools: ['mcp:proj'] })
    seedSession({
      id: PARENT,
      projectId: 'p1',
      settings: { enabledTools: ['-mcp:x', 'mcp:p', '-skill:y'] }
    })
    sessionService.create({ parentId: PARENT })
    expect(insertedSettings().enabledTools).toEqual(['-mcp:x', 'mcp:p'])
  })

  it('EXT-U-10 父会话是缺键旧行 → 按父会话的项目继承；create 不替父会话落库', () => {
    seedProject('p1', { enabledTools: ['mcp:x', 'skill:x'] })
    seedSession({ id: PARENT, projectId: 'p1', settings: {} })
    sessionService.create({ parentId: PARENT })
    expect(insertedSettings().enabledTools).toEqual(['mcp:x'])
    // 父会话的补键归它自己的首次解析；create 顺手替它写，会绕开「只补一次」的那条路
    expect(writesTo(PARENT)).toEqual([])
    expect('enabledTools' in sessions.get(PARENT)!.settings).toBe(false)
  })
})

// ─── 旧会话补键 ─────────────────────────────────────────────────────────────

describe('EXT-U-11 缺键的旧根会话：首次解析按同一条规则补一次并落库', () => {
  it('EXT-U-11 首次 initAgent 补项目那份并恰好写一次；之后项目改了也不漂移', async () => {
    // 补键与继承同一条净化：项目里存着的旧 skill: 条目补不进来
    seedProject('p1', { enabledTools: ['mcp:x', 'skill:legacy'] })
    seedSession({ id: SID, projectId: 'p1', parentId: null, settings: {} })

    const first = await sessionService.initAgent(SID)
    expect(writesTo(SID)).toEqual([[SID, { enabledTools: ['mcp:x'] }]])
    expect(first.enabledTools).toEqual(['mcp:x'])
    // 补键 bump updatedAt（DAO updateSettings），不算用户动手
    expect(mocks.daoTouchActive).not.toHaveBeenCalled()

    // 补上之后就是一份快照：项目配置的后续修改不再波及这条会话
    projects.get('p1')!.settings = { enabledTools: ['mcp:y'] }
    const second = await sessionService.initAgent(SID)
    expect(writesTo(SID)).toHaveLength(1)
    expect(second.enabledTools).toEqual(['mcp:x'])
  })

  it('EXT-U-11 无项目的旧会话补的是 []，键确实被写入', async () => {
    seedSession({ id: SID, projectId: null, settings: {} })
    expect((await sessionService.initAgent(SID)).enabledTools).toEqual([])
    expect(writesTo(SID)).toEqual([[SID, { enabledTools: [] }]])
    expect(sessions.get(SID)!.settings.enabledTools).toEqual([])
  })

  it('EXT-U-11 首次解析走 resolveAgentConfig（创建 agent 时）同样补键，toolOverlay 就是补上的值', async () => {
    seedProject('p1', { enabledTools: ['mcp:x'] })
    seedSession({ id: SID, projectId: 'p1', settings: {} })

    const config = await sessionService.resolveAgentConfig(SID)
    expect(writesTo(SID)).toEqual([[SID, { enabledTools: ['mcp:x'] }]])
    expect(config.toolOverlay).toEqual(['mcp:x'])
  })

  it('EXT-U-11 补键同样不按可用性过滤：此刻离线的 MCP 照样补进去', async () => {
    seedProject('p1', { enabledTools: ['mcp:x', 'mcp:offline'] })
    seedSession({ id: SID, projectId: 'p1', settings: {} })
    mocks.filterAvailableTools.mockImplementation((tools) =>
      tools.filter((n) => n !== 'mcp:offline')
    )

    const init = await sessionService.initAgent(SID)
    expect(writesTo(SID)).toEqual([[SID, { enabledTools: ['mcp:x', 'mcp:offline'] }]])
    expect(init.enabledTools).toEqual(['mcp:x', 'mcp:offline'])
  })
})

describe('EXT-U-11b 缺键的旧子会话：补键抄父会话，不替父会话落库', () => {
  it('EXT-U-11b 父会话有勾选 → 子会话补父会话那份；父行 0 写入', async () => {
    seedProject('p1', { enabledTools: ['mcp:proj'] })
    seedSession({ id: 'P', projectId: 'p1', settings: { enabledTools: ['mcp:p', 'skill:p'] } })
    seedSession({ id: SID, projectId: 'p1', parentId: 'P', settings: {} })

    const init = await sessionService.initAgent(SID)
    expect(writesTo(SID)).toEqual([[SID, { enabledTools: ['mcp:p'] }]])
    expect(init.enabledTools).toEqual(['mcp:p'])
    expect(writesTo('P')).toEqual([])
  })

  it('EXT-U-11b 父会话也缺键 → 按父会话自己的项目算；父行仍 0 写入', async () => {
    // 子行的 projectId 故意与父行不同（正常数据里二者恒相同）：钉的是「按父会话的项目」——
    // 与父会话下次自己解析出来的是同一份 —— 而不是碰巧落在同一个项目上
    seedProject('p1', { enabledTools: ['mcp:proj'] })
    seedProject('p-child', { enabledTools: ['mcp:child-proj'] })
    seedSession({ id: 'P', projectId: 'p1', settings: {} })
    seedSession({ id: SID, projectId: 'p-child', parentId: 'P', settings: {} })

    const init = await sessionService.initAgent(SID)
    expect(writesTo(SID)).toEqual([[SID, { enabledTools: ['mcp:proj'] }]])
    expect(init.enabledTools).toEqual(['mcp:proj'])
    expect(writesTo('P')).toEqual([])
    expect('enabledTools' in sessions.get('P')!.settings).toBe(false)
  })
})

// ─── 只在创建 Agent 时读一次 ────────────────────────────────────────────────

describe('EXT-U-12 勾选只在创建根 Agent 时读一次，此刻才按可用性过滤', () => {
  it('EXT-U-12 init 回原值、创建 agent 时读到过滤后的；不写库；每次创建现读', async () => {
    seedProject('p1')
    seedSession({
      id: SID,
      projectId: 'p1',
      settings: { enabledTools: ['mcp:ok', 'mcp:offline'] }
    })
    mocks.filterAvailableTools.mockImplementation((tools) =>
      tools.filter((n) => n !== 'mcp:offline')
    )

    // UI 要的是原值：离线的 MCP 显示为已勾，整份替换写入时才不会被抹掉
    expect((await sessionService.initAgent(SID)).enabledTools).toEqual(['mcp:ok', 'mcp:offline'])

    expect((await sessionService.resolveAgentConfig(SID)).toolOverlay).toEqual(['mcp:ok'])
    // 过滤只作用于这一次创建：设置里的原值不动（服务器下次连上、重建 agent 就又回来了）
    expect(mocks.daoUpdateSettings).not.toHaveBeenCalled()
    expect(sessions.get(SID)!.settings.enabledTools).toEqual(['mcp:ok', 'mcp:offline'])

    // 只打开会话不读配置（创建 agent 才读，锁住之后运行时不再读 —— 见运行时的 LS-03）
    await sessionService.ensureAgentSession(SID)
    expect(fakeHost.callsOf('open')).toEqual([SID])
    // 下一次创建现读：库里改了就是改了的那份
    sessions.get(SID)!.settings.enabledTools = ['mcp:changed']
    expect((await sessionService.resolveAgentConfig(SID)).toolOverlay).toEqual(['mcp:changed'])
  })

  it('EXT-U-12c 勾选里的固定内置 MCP（含 mcp:chrome / mcp:ssh / mcp:browser / mcp:database 及其取消记号）都不作数：init、过滤与创建都见不到它们；不写库', async () => {
    seedProject('p1')
    seedSession({
      id: SID,
      projectId: 'p1',
      settings: { enabledTools: ['mcp:chrome', '-mcp:chrome', 'mcp:ssh', '-mcp:browser', 'mcp:x'] }
    })

    expect((await sessionService.initAgent(SID)).enabledTools).toEqual(['mcp:x'])
    const config = await sessionService.resolveAgentConfig(SID)
    const filtered = mocks.filterAvailableTools.mock.calls.map(([tools]) => tools)
    expect(filtered.length).toBeGreaterThan(0)
    for (const tools of filtered) expect(tools).toEqual(['mcp:x'])
    expect(config.toolOverlay).toEqual(['mcp:x'])
    expect(mocks.daoUpdateSettings).not.toHaveBeenCalled()
    expect(sessions.get(SID)!.settings.enabledTools).toEqual([
      'mcp:chrome',
      '-mcp:chrome',
      'mcp:ssh',
      '-mcp:browser',
      'mcp:x'
    ])
  })

  it('EXT-U-12d 第三方 MCP 取消记号一路传到创建：init 回原值、过滤收到它、toolOverlay 带着它；不写库', async () => {
    seedProject('p1')
    seedSession({
      id: SID,
      projectId: 'p1',
      settings: { enabledTools: ['-mcp:custom', 'mcp:x'] }
    })

    expect((await sessionService.initAgent(SID)).enabledTools).toEqual(['-mcp:custom', 'mcp:x'])
    const config = await sessionService.resolveAgentConfig(SID)
    const filtered = mocks.filterAvailableTools.mock.calls.map(([tools]) => tools)
    expect(filtered.length).toBeGreaterThan(0)
    for (const tools of filtered) expect(tools).toEqual(['-mcp:custom', 'mcp:x'])
    expect(config.toolOverlay).toContain('-mcp:custom')
    expect(config.toolOverlay).toEqual(['-mcp:custom', 'mcp:x'])
    expect(mocks.daoUpdateSettings).not.toHaveBeenCalled()
  })

  it('EXT-U-12e 会话自己存着旧的 skill: / -skill: 条目：读的时候就滤掉 —— init 回的、过滤收到的、toolOverlay 都只有 mcp:；库里那行不改写', async () => {
    seedProject('p1')
    seedSession({
      id: SID,
      projectId: 'p1',
      settings: { enabledTools: ['mcp:a', 'skill:x', '-skill:builtin:drawing'] }
    })

    expect((await sessionService.initAgent(SID)).enabledTools).toEqual(['mcp:a'])
    const config = await sessionService.resolveAgentConfig(SID)
    const filtered = mocks.filterAvailableTools.mock.calls.map(([tools]) => tools)
    expect(filtered.length).toBeGreaterThan(0)
    for (const tools of filtered) expect(tools).toEqual(['mcp:a'])
    expect(config.toolOverlay).toEqual(['mcp:a'])
    // 读侧滤，不回写：那几条旧条目留在库里也什么都不做（下一次整份写入时自然被替换掉）
    expect(mocks.daoUpdateSettings).not.toHaveBeenCalled()
    expect(sessions.get(SID)!.settings.enabledTools).toEqual([
      'mcp:a',
      'skill:x',
      '-skill:builtin:drawing'
    ])
  })
})

// ─── 写入口 ────────────────────────────────────────────────────────────────

describe('EXT-U-13 / 14 / 15 写入口 updateEnabledTools', () => {
  it('EXT-U-13 没有运行时：整份替换、只收 mcp:（去重保序、大小写敏感；skill: 丢掉），不按可用性过滤；每次广播一次；没开、没镜像 → 不碰运行时', async () => {
    seedSession({ id: SID, settings: { enabledTools: ['mcp:old'] } })
    // mcp:unknown 此刻不可用 —— 照样落库（可用性只在创建 Agent 时过滤）
    mocks.filterAvailableTools.mockImplementation((tools) =>
      tools.filter((n) => n !== 'mcp:unknown')
    )

    expect(
      await sessionService.updateEnabledTools(SID, [
        'mcp:a',
        'bash',
        'skill:a',
        'mcp:b',
        'mcp:a',
        'MCP:c',
        'mcp:unknown'
      ])
    ).toBe(true)
    expect(writesTo(SID)).toEqual([[SID, { enabledTools: ['mcp:a', 'mcp:b', 'mcp:unknown'] }]])
    expect(mocks.broadcastSessionConfigChanged.mock.calls).toEqual([[SID]])
    expect(mocks.daoTouchActive).not.toHaveBeenCalled()

    // 整份替换：空数组就是清空，不是「没意见」
    expect(await sessionService.updateEnabledTools(SID, [])).toBe(true)
    expect(writesTo(SID)[1]).toEqual([SID, { enabledTools: [] }])
    expect(sessions.get(SID)!.settings.enabledTools).toEqual([])
    expect(mocks.broadcastSessionConfigChanged.mock.calls).toEqual([[SID], [SID]])
    // 会话没开、也没有锁镜像：不 open / peek，没有可重配的 agent
    expect(fakeHost.calls).toEqual([])
  })

  it('EXT-U-13b 取消记号照收（去重保序）；内置名的 -read、双减号、大写前缀、旧的 -skill: 不是记号，丢掉；锁着照样接受并交给 agent 重配', async () => {
    seedSession({ id: SID, settings: { enabledTools: [] } })
    expect(
      await sessionService.updateEnabledTools(SID, [
        '-mcp:a',
        'mcp:a',
        '-read',
        '--mcp:b',
        '-MCP:c',
        '-mcp:a',
        '-skill:x',
        '-mcp:d'
      ])
    ).toBe(true)
    expect(writesTo(SID)).toEqual([[SID, { enabledTools: ['-mcp:a', 'mcp:a', '-mcp:d'] }]])
    expect(mocks.broadcastSessionConfigChanged.mock.calls).toEqual([[SID]])

    // 锁着（开着）：取消一项第三方 MCP 同样是改勾选 —— 写下、广播，再交给锁住的 agent 重配恰一次（在写入之后）
    // 固定内置 MCP（如 -mcp:browser / mcp:ssh）则会被剔除
    const session = fakeHost.put(SID, { lock: lockRecord() })
    const reconfigure = vi.spyOn(session, 'reconfigureAgent')
    expect(await sessionService.updateEnabledTools(SID, ['-mcp:custom', '-mcp:browser'])).toBe(true)
    expect(writesTo(SID)).toHaveLength(2)
    expect(sessions.get(SID)!.settings.enabledTools).toEqual(['-mcp:custom'])
    expect(mocks.broadcastSessionConfigChanged).toHaveBeenCalledTimes(2)
    expect(session.callsOf('reconfigureAgent')).toHaveLength(1)
    expect(reconfigure.mock.invocationCallOrder[0]).toBeGreaterThan(
      mocks.daoUpdateSettings.mock.invocationCallOrder[1]
    )
  })

  it('EXT-U-14 锁着（开着看运行时的锁 / 没开看锁镜像）/ 销毁在途都接受并写下；开着 → 重配恰一次，没开 → peek（存储在才重配）；initAgent().created 照旧按锁回答', async () => {
    seedSession({ id: SID, settings: { enabledTools: [] } })

    // ① 没开着、锁镜像说有 agent（上一次进程里建的），存储不在：写下；peek 落空，不重配
    sessions.get(SID)!.settings.agentLocked = true
    expect(await sessionService.updateEnabledTools(SID, ['mcp:a'])).toBe(true)
    expect(sessions.get(SID)!.settings.enabledTools).toEqual(['mcp:a'])
    expect(fakeHost.callsOf('peek')).toEqual([SID])
    expect((await sessionService.initAgent(SID)).created).toBe(true)

    // ①' 存储在：peek 打开它（打开时锁保留了），把改动交给它重配
    fakeHost.storages.add(SID)
    fakeHost.configure = (reopened) => {
      reopened.lock = lockRecord()
    }
    expect(await sessionService.updateEnabledTools(SID, ['mcp:b'])).toBe(true)
    expect(sessions.get(SID)!.settings.enabledTools).toEqual(['mcp:b'])
    const session = fakeHost.get(SID)!
    expect(session.callsOf('reconfigureAgent')).toHaveLength(1)
    fakeHost.configure = undefined

    // ② 开着、锁着：以运行时的锁为准 —— 写下、重配
    expect(await sessionService.updateEnabledTools(SID, ['mcp:c'])).toBe(true)
    expect(session.callsOf('reconfigureAgent')).toHaveLength(2)
    expect((await sessionService.initAgent(SID)).created).toBe(true)

    // ③ 销毁在途：锁还在 —— 照样写下、交给它（真运行时在那里取消 / 等它，见 lock 的用例）
    const release = gate()
    session.destroyGate = release
    const r = sessionService.invalidateAgent(SID)
    expect(await sessionService.updateEnabledTools(SID, ['mcp:d'])).toBe(true)
    expect(sessions.get(SID)!.settings.enabledTools).toEqual(['mcp:d'])
    expect(session.callsOf('reconfigureAgent')).toHaveLength(3)
    // 销毁可能卡很久：窗口刷新时事件早已错过，前端的 created 只能靠这一位打底
    expect((await sessionService.initAgent(SID)).created).toBe(true)
    expect(writesTo(SID).map(([, patch]) => patch)).toEqual([
      { enabledTools: ['mcp:a'] },
      { enabledTools: ['mcp:b'] },
      { enabledTools: ['mcp:c'] },
      { enabledTools: ['mcp:d'] }
    ])
    expect(mocks.broadcastSessionConfigChanged).toHaveBeenCalledTimes(4)
    expect(mocks.daoTouchActive).not.toHaveBeenCalled()

    // ④ 解锁：created 回 false（开着的会话以运行时的锁为准，不看过时的镜像）；写入照常
    release.release()
    await r
    expect((await sessionService.initAgent(SID)).created).toBe(false)
    expect(await sessionService.updateEnabledTools(SID, ['mcp:e'])).toBe(true)
    expect(sessions.get(SID)!.settings.enabledTools).toEqual(['mcp:e'])
  })

  it('EXT-U-15 (a) 会话不存在 → false，零写入零广播', async () => {
    expect(await sessionService.updateEnabledTools('no-such-session', ['mcp:a'])).toBe(false)
    expect(mocks.daoUpdateSettings).not.toHaveBeenCalled()
    expect(mocks.broadcastSessionConfigChanged).not.toHaveBeenCalled()
  })

  it('EXT-U-15 (b) 创建被拒之后不会锁死：没有锁，写入照常放行（交给开着的会话重配也无害：没锁就什么都不改）', async () => {
    seedSession({ id: SID, settings: { enabledTools: [] } })
    // 打开着、第一次发送的创建被拒（模型被拒）—— 运行时什么都不写，锁始终没有
    const session = fakeHost.put(SID)
    session.submitResults = [{ error: 'no model', code: 'no_model' }]
    await session.submitUser('hi')
    expect(session.lock).toBeUndefined()

    expect(await sessionService.updateEnabledTools(SID, ['mcp:a'])).toBe(true)
    expect(writesTo(SID)).toEqual([[SID, { enabledTools: ['mcp:a'] }]])
    expect(session.callsOf('reconfigureAgent')).toHaveLength(1)
    expect(session.lock).toBeUndefined()
  })
})

// ─── hasAgentRuntime：与 initAgent().created 同一口径；写入口任何时刻都接受 ────────

describe('ML-U-1 hasAgentRuntime 与 initAgent().created 同一口径；updateEnabledTools 每个时刻都接受', () => {
  /**
   * 三个面此刻说的是什么：hasAgentRuntime 与 initAgent().created（前端据此决定改模型 / 扩展能力之前要不要先
   * 预判提示词缓存）该一致；updateEnabledTools（2026-10-26 起）不看锁、每个时刻都写得进去。
   * 写入探针用的是会话现有的那份勾选 —— 原样重写一遍，不改变后续时刻的状态。
   */
  async function snapshot(): Promise<{ runtime: boolean; created: boolean; writable: boolean }> {
    const runtime = sessionService.hasAgentRuntime(SID)
    const created = (await sessionService.initAgent(SID)).created
    const writable = await sessionService.updateEnabledTools(SID, ['mcp:a'])
    return { runtime, created, writable }
  }
  const LOCKED = { runtime: true, created: true, writable: true }
  const FREE = { runtime: false, created: false, writable: true }

  it('ML-U-1 没开 / 开着没锁 / 锁着 / 销毁中 / 销毁完 / 没开但镜像为真（initAgent peek 打开它读真正的锁，option A）：每个时刻两面一致、写入都接受', async () => {
    seedSession({ id: SID, settings: { enabledTools: ['mcp:a'] } })

    // ① 没开、没有镜像
    expect(await snapshot()).toEqual(FREE)

    // ② 打开但还没创建 agent
    await sessionService.ensureAgentSession(SID)
    const session = fakeHost.get(SID)!
    expect(await snapshot()).toEqual(FREE)

    // ③ 锁着
    session.lock = lockRecord()
    expect(await snapshot()).toEqual(LOCKED)

    // ④ 销毁在途（锁还在）
    const release = gate()
    session.destroyGate = release
    const r = sessionService.invalidateAgent(SID)
    expect(sessionService.hasAgentRuntime(SID)).toBe(true)
    expect(await snapshot()).toEqual(LOCKED)

    // ⑤ 销毁完：解锁
    release.release()
    await r
    expect(await snapshot()).toEqual(FREE)

    // ⑥ 会话没开着、镜像为真：initAgent 先 peek 打开它、按真正的锁回答（option A）——
    //   打开时锁保留了（同一进程里 LRU 关掉的 / 上个进程留下、有可续的工作）→ 有 agent
    await fakeHost.close(SID)
    sessions.get(SID)!.settings.agentLocked = true
    fakeHost.configure = (reopened) => {
      reopened.lock = lockRecord()
    }
    expect(await snapshot()).toEqual(LOCKED)
    // initAgent 那一次 peek 打开了它；写入口看到它开着，不再 peek
    expect(fakeHost.callsOf('peek')).toEqual([SID])
    //   上个进程留下、空闲：打开时锁清掉了 → initAgent 之后两面都说没有（镜像过时，运行时为准）
    await fakeHost.close(SID)
    fakeHost.configure = undefined
    expect(sessionService.hasAgentRuntime(SID)).toBe(true)
    expect((await sessionService.initAgent(SID)).created).toBe(false)
    expect(fakeHost.callsOf('peek')).toEqual([SID, SID])
    expect(await snapshot()).toEqual(FREE)
    //   镜像为假：不 peek
    await fakeHost.close(SID)
    sessions.get(SID)!.settings.agentLocked = false
    expect(await snapshot()).toEqual(FREE)
    expect(fakeHost.callsOf('peek')).toEqual([SID, SID])
  })

  it('ML-U-1 开着但没锁、镜像过时说有 → 以运行时为准：没有 agent', async () => {
    seedSession({ id: SID, settings: { enabledTools: ['mcp:a'], agentLocked: true } })
    fakeHost.put(SID)
    expect(await snapshot()).toEqual(FREE)
  })

  it('ML-U-1 会话不存在 → hasAgentRuntime false（不抛）', () => {
    expect(sessionService.hasAgentRuntime('no-such-session')).toBe(false)
  })
})

describe('LA-D initAgent reports the locked agent, not the session settings (option A)', () => {
  const ROWS = [
    { id: 'row-anthropic', name: 'Anthropic', isBuiltin: true, isEnabled: true },
    { id: 'custom-row', name: 'My proxy', isBuiltin: false, isEnabled: true }
  ]
  const SETTINGS_RUN = { provider: 'custom-row', model: 'settings-model', thinkingLevel: 'low' }

  beforeEach(() => {
    mocks.readSessionRunConfig.mockResolvedValue(SETTINGS_RUN)
    mocks.listProviders.mockReturnValue(ROWS)
    mocks.findModelsByProvider.mockImplementation((provider) =>
      provider === 'row-anthropic'
        ? [{ modelId: 'claude-x', capabilities: JSON.stringify({ reasoning: true, vision: true }) }]
        : [
            { modelId: 'settings-model', capabilities: JSON.stringify({ reasoning: false }) },
            { modelId: 'proxy-model', capabilities: JSON.stringify({ vision: true }) }
          ]
    )
  })

  it('LA-D1 open and locked: the locked model (pi id → provider row id) with its capabilities, the live thinking level and the selection the lock was created from — none of it from the settings', async () => {
    seedSession({ id: SID, settings: { enabledTools: ['mcp:settings-only', 'mcp:a'] } })
    fakeHost.put(SID, {
      lock: lockRecord({
        model: { provider: 'anthropic', modelId: 'claude-x' },
        thinkingLevel: 'medium',
        mcp: { ssh: [] },
        skills: ['pdf', 'builtin:drawing'],
        // 连不上的 tavily 也在创建时的勾选里（界面照旧画成「已勾 + 离线」）
        selection: ['mcp:ssh', 'mcp:tavily']
      }),
      thinkingLevel: 'high'
    })
    const result = await sessionService.initAgent(SID)
    expect(result).toEqual({
      success: true,
      created: true,
      provider: 'row-anthropic',
      model: 'claude-x',
      capabilities: { reasoning: true, vision: true },
      modelMetadata: { thinkingLevel: 'high' },
      workingDirectory: expect.any(String),
      enabledTools: ['mcp:ssh', 'mcp:tavily']
    })
    // 会话开着：不 peek
    expect(fakeHost.callsOf('peek')).toEqual([])
    // 会话设置一个字都没动
    expect(sessions.get(SID)!.settings.enabledTools).toEqual(['mcp:settings-only', 'mcp:a'])
  })

  it("EXT-U-12d (locked, as LA-D1) the lock's selection carries the opt-out it was created from, not the settings", async () => {
    seedSession({ id: SID, settings: { enabledTools: ['mcp:a'] } })
    fakeHost.put(SID, {
      lock: lockRecord({
        model: { provider: 'anthropic', modelId: 'claude-x' },
        selection: ['-mcp:browser', 'mcp:x']
      })
    })
    expect(await sessionService.initAgent(SID)).toMatchObject({
      created: true,
      enabledTools: ['-mcp:browser', 'mcp:x']
    })
    expect(sessions.get(SID)!.settings.enabledTools).toEqual(['mcp:a'])
  })

  it('LA-D2 a custom provider keeps its row id; a provider row that is gone leaves the pi id as it is (no capabilities)', async () => {
    seedSession({ id: SID, settings: { enabledTools: [] } })
    const session = fakeHost.put(SID, {
      lock: lockRecord({ model: { provider: 'custom-row', modelId: 'proxy-model' } })
    })
    expect(await sessionService.initAgent(SID)).toMatchObject({
      created: true,
      provider: 'custom-row',
      model: 'proxy-model',
      capabilities: { vision: true },
      modelMetadata: { thinkingLevel: 'off' },
      enabledTools: []
    })
    session.lock = lockRecord({ model: { provider: 'gone', modelId: 'old-model' } })
    expect(await sessionService.initAgent(SID)).toMatchObject({
      created: true,
      provider: 'gone',
      model: 'old-model',
      capabilities: {}
    })
  })

  it('LA-D5 a lock from before the selection was recorded: the tool selection falls back to the settings (frozen while locked); the model still comes from the lock', async () => {
    seedSession({ id: SID, settings: { enabledTools: ['mcp:settings-only'] } })
    fakeHost.put(SID, {
      lock: lockRecord({ model: { provider: 'anthropic', modelId: 'claude-x' } })
    })
    expect(await sessionService.initAgent(SID)).toMatchObject({
      created: true,
      provider: 'row-anthropic',
      model: 'claude-x',
      enabledTools: ['mcp:settings-only']
    })
  })

  it('LA-D3 not locked: the session settings, as before', async () => {
    seedSession({ id: SID, settings: { enabledTools: ['mcp:settings-only'] } })
    fakeHost.put(SID)
    expect(await sessionService.initAgent(SID)).toEqual({
      success: true,
      created: false,
      provider: 'custom-row',
      model: 'settings-model',
      capabilities: { reasoning: false },
      modelMetadata: { thinkingLevel: 'low' },
      workingDirectory: expect.any(String),
      enabledTools: ['mcp:settings-only']
    })
  })

  it('LA-D4 closed while the mirror says locked: initAgent peeks it open — a kept lock reports the lock; a lock cleared at that open (idle, earlier process) reports the settings with created false', async () => {
    seedSession({ id: SID, settings: { enabledTools: ['mcp:settings-only'], agentLocked: true } })
    fakeHost.storages.add(SID)
    fakeHost.configure = (reopened) => {
      reopened.lock = lockRecord({ model: { provider: 'anthropic', modelId: 'claude-x' } })
    }
    expect(await sessionService.initAgent(SID)).toMatchObject({
      created: true,
      provider: 'row-anthropic',
      model: 'claude-x'
    })
    expect(fakeHost.callsOf('peek')).toEqual([SID])
    expect(fakeHost.callsOf('open')).toEqual([])

    await fakeHost.close(SID)
    fakeHost.configure = undefined
    expect(await sessionService.initAgent(SID)).toMatchObject({
      created: false,
      provider: 'custom-row',
      model: 'settings-model',
      enabledTools: ['mcp:settings-only']
    })
    expect(fakeHost.callsOf('peek')).toEqual([SID, SID])
  })
})

// ─── bot 会话引用的工作项目 ───────────────────────────────────────────────

/**
 * ET-B1：bot 会话只归属 bot（`projectId` 空），项目以引用 `settings.workProject` 记下 —— 但「新会话按项目来」这条
 * 照引用算（用户 2026-10-31：选了项目的 bot 会话按项目来）。新建、旧行补键、旧子会话补键都读引用的那个项目。
 */
describe('ET-B1 引用的工作项目同样是勾选的来源', () => {
  it('ET-B1 create({bot, workProject}) 继承那个项目保存过的勾选；只给 projectId 的旧入口同样', () => {
    seedProject('p1', { enabledTools: ['mcp:a', 'skill:b', '-mcp:custom', '-mcp:browser'] })
    sessionService.create({ bot: 'scout', workProject: 'p1' })
    expect(insertedSettings().workProject).toBe('p1')
    expect(insertedSettings().enabledTools).toEqual(['mcp:a', '-mcp:custom'])

    sessionService.create({ bot: 'scout', projectId: 'p1' })
    expect(insertedSettings().enabledTools).toEqual(['mcp:a', '-mcp:custom'])
  })

  it('ET-B1 工作项目不在 → 临时会话，勾选为 []', () => {
    sessionService.create({ bot: 'scout', workProject: 'p-ghost' })
    expect('workProject' in insertedSettings()).toBe(false)
    expect(insertedSettings().enabledTools).toEqual([])
  })

  it('ET-B1 bot 会话的子会话抄父会话的勾选（不回落项目那份）；父会话缺键 → 按父会话引用的项目算', () => {
    seedProject('p1', { enabledTools: ['mcp:proj'] })
    seedSession({
      id: 'B',
      projectId: null,
      settings: { bot: 'scout', workProject: 'p1', enabledTools: ['mcp:mine'] }
    })
    sessionService.create({ parentId: 'B' })
    expect(insertedSettings().enabledTools).toEqual(['mcp:mine'])
    expect(insertedSettings().workProject).toBe('p1')

    seedSession({ id: 'B2', projectId: null, settings: { bot: 'scout', workProject: 'p1' } })
    sessionService.create({ parentId: 'B2' })
    expect(insertedSettings().enabledTools).toEqual(['mcp:proj'])
    expect(writesTo('B2')).toEqual([])
  })

  it('ET-B1 缺键的旧 bot 根会话（只有引用）：首次解析按引用的项目补一次', async () => {
    seedProject('p1', { enabledTools: ['mcp:x', 'skill:legacy'] })
    seedSession({ id: SID, projectId: null, settings: { bot: 'scout', workProject: 'p1' } })

    const init = await sessionService.initAgent(SID)
    expect(writesTo(SID)).toEqual([[SID, { enabledTools: ['mcp:x'] }]])
    expect(init.enabledTools).toEqual(['mcp:x'])
  })

  it('ET-B1 缺键的旧子会话，父会话也缺键 → 按父会话引用的项目算；父行 0 写入', async () => {
    seedProject('p1', { enabledTools: ['mcp:proj'] })
    seedSession({ id: 'P', projectId: null, settings: { bot: 'scout', workProject: 'p1' } })
    seedSession({ id: SID, projectId: null, parentId: 'P', settings: { workProject: 'p1' } })

    const init = await sessionService.initAgent(SID)
    expect(writesTo(SID)).toEqual([[SID, { enabledTools: ['mcp:proj'] }]])
    expect(init.enabledTools).toEqual(['mcp:proj'])
    expect(writesTo('P')).toEqual([])
  })

  it('ET-B1 引用的项目被删 → 缺键的旧行补 []，不抛', async () => {
    seedSession({ id: SID, projectId: null, settings: { bot: 'scout', workProject: 'p-gone' } })
    expect((await sessionService.initAgent(SID)).enabledTools).toEqual([])
    expect(writesTo(SID)).toEqual([[SID, { enabledTools: [] }]])
  })
})

describe('固定内置 MCP 过滤与历史库残留兼容（CF-03 / CF-04）', () => {
  it('CF-03 updateEnabledTools 剥离固定内置 MCP 与非法项并去重保序；rootToolState 与 inheritedSelection 同样剥离历史残留', async () => {
    seedSession({ id: SID, settings: { enabledTools: [] } })

    expect(
      await sessionService.updateEnabledTools(SID, [
        'mcp:browser',
        '-mcp:ssh',
        'mcp:github',
        'mcp:database',
        '-mcp:chrome',
        'mcp:widget-expense',
        'skill:x',
        'mcp:github',
        '-mcp:slack'
      ])
    ).toBe(true)

    expect(writesTo(SID)).toEqual([
      [SID, { enabledTools: ['mcp:github', 'mcp:widget-expense', '-mcp:slack'] }]
    ])

    // rootToolState 剥离历史库中残留的固定内置 MCP（不进入 selection 与 optedOut）
    const legacyId = `${SID}-legacy`
    seedSession({
      id: legacyId,
      settings: {
        enabledTools: [
          'mcp:browser',
          '-mcp:ssh',
          'mcp:database',
          '-mcp:chrome',
          'mcp:github',
          '-mcp:slack'
        ]
      }
    })
    const state = sessionService.rootToolState(legacyId)
    expect(state.selection).toEqual(['mcp:github', '-mcp:slack'])
    expect([...state.optedOut]).toEqual(['mcp:slack'])

    // inheritedSelection：项目与父会话历史残留的固定内置条目在新建会话时均被剥离
    seedProject('p-legacy', {
      enabledTools: ['mcp:browser', '-mcp:ssh', 'mcp:github', 'mcp:widget-expense']
    })
    sessionService.create({ projectId: 'p-legacy' })
    expect(insertedSettings().enabledTools).toEqual(['mcp:github', 'mcp:widget-expense'])

    sessionService.create({ parentId: legacyId })
    expect(insertedSettings().enabledTools).toEqual(['mcp:github', '-mcp:slack'])
  })

  it('CF-04 历史库残留兼容：work 会话残留 -mcp:browser/-mcp:ssh 仍挂载三台内置 MCP；notebook 会话残留 mcp:browser 不挂载', async () => {
    const workProfile = {
      name: 'work',
      tools: ['bash', 'read', 'mcp:browser', 'mcp:ssh', 'mcp:database'],
      promptBlocks: []
    }
    const notebookProfile = {
      name: 'notebook',
      tools: ['read', 'doc_read'],
      promptBlocks: []
    }
    vi.mocked(agentService.getProfile).mockImplementation((name: string) => {
      if (name === 'work') return workProfile as never
      if (name === 'notebook') return notebookProfile as never
      return { name, tools: [], promptBlocks: [] } as never
    })

    try {
      // ① 历史 work 会话残留 '-mcp:browser', '-mcp:ssh', 'mcp:database', 'mcp:github'
      seedProject('p-work')
      seedSession({
        id: `${SID}-work`,
        projectId: 'p-work',
        settings: {
          enabledTools: ['-mcp:browser', '-mcp:ssh', 'mcp:database', 'mcp:github']
        }
      })
      const workConfig = await sessionService.resolveAgentConfig(`${SID}-work`)
      expect(workConfig.toolOverlay).toEqual(['mcp:github'])
      const workTools = normalizeToolNames('root', workConfig.profile.tools, workConfig.toolOverlay)
      expect(workTools).toContain('mcp:browser')
      expect(workTools).toContain('mcp:ssh')
      expect(workTools).toContain('mcp:database')
      expect(workTools).toContain('mcp:github')

      // ② 历史 notebook 会话残留 ['mcp:browser']
      seedSession({
        id: `${SID}-nb`,
        projectId: 'p-work',
        settings: {
          notebookPath: 'notes/a.md',
          enabledTools: ['mcp:browser']
        }
      })
      const nbConfig = await sessionService.resolveAgentConfig(`${SID}-nb`)
      expect(nbConfig.toolOverlay).toEqual([])
      const nbTools = normalizeToolNames('root', nbConfig.profile.tools, nbConfig.toolOverlay)
      expect(nbTools).not.toContain('mcp:browser')
    } finally {
      vi.mocked(agentService.getProfile).mockImplementation(
        (name: string) =>
          ({
            name,
            tools: [],
            promptBlocks: []
          }) as never
      )
    }
  })
})
