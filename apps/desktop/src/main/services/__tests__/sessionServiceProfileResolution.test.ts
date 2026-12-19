/**
 * sessionService —— 会话根 Agent 档案的**形态推导**（`resolveAgentProfileName`）与「创建不落戳」。
 *
 * 契约（改制后）：档案不是用户选的，由会话形态推导 ——
 *   - Chrome 标签页会话（`chromeTab` 是合法绑定）→ `tab`，判定先于一切（RP-T*）；
 *   - 笔记本会话（`notebookPath` 非空）→ `notebook`；
 *   - bot 会话（`bot` 非空白）→ `bot`；
 *   - 其余按形态：有项目 `work`、无项目 `chat`；
 *   - **只有子会话**（`parentId` 非空）读 `settings.agentProfile`，且档案 md 还在才用；
 *   - 根会话上残留的戳（含旧基座名 `default`）**被忽略、不迁移、不清洗**；
 *   - `create` 不再写 `agentProfile` 键 —— 唯一写入口是子会话的 `pinAgentProfile`。
 *
 * 钉的是三条日后最容易被「顺手统一」做坏的性质：
 *   1. 读面：新实现只调 `sessionDao.pick(id, ['projectId','parentId','settings'])`，形态全部
 *      来自那一行 —— 所以这里的形态一律用 `daoPick` 的返回值表达，`pickSettings` 只是
 *      `resolveSessionAgentContext` 的旁路；
 *   2. 「根会话不读戳」是「旧数据只是遗留」这条承诺的唯一守卫：谁把 `parentId` 那个条件删掉，
 *      改制前切换时代的全部会话会集体换人格，而默认配置下没有任何报错；
 *   3. 「创建时定型」曾经存在过（`settings.agentProfile` 在 create 落显式值）——
 *      RP-11 守的就是它不被加回来。
 *
 * mock 面沿用 sessionServiceUserInput.test.ts（import 图全换假件，会话运行时换成假宿主，
 * logger 的 warn 可捕获）。
 *
 * RP-17 ownBotFile（会话权限表 `bot` 派生行的来源）跟着同一个形态判定走：只有落在基座 bot 上的会话去问
 * botService.fileOf，标签页 / 笔记本形态与普通会话直接 null、不问。
 *
 * RP-18 挂着工作项目引用（`settings.workProject`）的子会话推导成 work、工作目录是项目根；bot 根会话仍是 bot。
 */
import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest'
import type { AgentProfile } from '@shuvix/agent-runtime'

const mocks = vi.hoisted(() => ({
  daoPick: vi.fn<(id: string, cols: string[]) => unknown>(),
  daoPickSettings: vi.fn<(id: string, keys: string[]) => unknown>(),
  daoUpdateSettings: vi.fn(),
  daoInsert: vi.fn(),
  getProfile: vi.fn<(name: string) => unknown>(),
  readSessionRunConfig: vi.fn(),
  findModelsByProvider: vi.fn(() => []),
  findByKey: vi.fn<(key: string) => string | undefined>(),
  projectPick: vi.fn(),
  botFileOf: vi.fn<(sessionId: string) => string | null>(),
  warn: vi.fn()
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
    deleteById: vi.fn(),
    findChildren: vi.fn(() => []),
    updateProjectId: vi.fn(),
    updateTitle: vi.fn()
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
vi.mock('../toolAggregator', () => ({
  filterAvailableTools: vi.fn((tools: string[]) => tools)
}))
// 会话权限表（services/acl）不在这组用例里：建会话时的生成、删会话时的清理换成空操作
vi.mock('../acl', () => ({ sessionAcl: { initialize: vi.fn(), deleteSession: vi.fn() } }))
vi.mock('../agentService', () => ({ agentService: { getProfile: mocks.getProfile } }))
// bot 文件的解析（ownBotFile 的来源）：只数调用、给定返回值
vi.mock('../botService', () => ({ botService: { fileOf: mocks.botFileOf } }))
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
  broadcastSessionConfigChanged: vi.fn(),
  broadcastSessionListChanged: vi.fn(),
  broadcastSessionTitleChanged: vi.fn()
}))
vi.mock('../../frontend/core/ChatFrontendRegistry', () => ({
  chatFrontendRegistry: { broadcast: vi.fn() }
}))
vi.mock('../userInputBroker', () => ({ registerUserInputParticipant: vi.fn() }))
vi.mock('../../logger', () => ({
  createLogger: () => ({ info: () => {}, warn: mocks.warn, error: () => {} })
}))

let sessionService: (typeof import('../sessionService'))['sessionService']

beforeAll(async () => {
  ;({ sessionService } = await import('../sessionService'))
})

let seq = 0
let SID = ''

beforeEach(() => {
  seq += 1
  SID = `rp-${seq}`
  for (const m of Object.values(mocks)) m.mockReset()
  mocks.findModelsByProvider.mockReturnValue([])
  mocks.findByKey.mockReturnValue(undefined)
  mocks.readSessionRunConfig.mockResolvedValue({})
  mocks.projectPick.mockReturnValue(undefined)
  mocks.daoPick.mockReturnValue(undefined)
  mocks.daoPickSettings.mockReturnValue(undefined)
  mocks.getProfile.mockReturnValue(undefined)
  mocks.botFileOf.mockReturnValue(null)
})

/** 一份会话行的形态（`pick` 无论要哪几列都回整行；`pickSettings` 回 settings 那一格） */
interface Shape {
  projectId?: string | null
  parentId?: string | null
  settings?: Record<string, unknown>
}

/** 让被测会话呈现某种形态 —— 形态只来自 `pick` 那一行，见文件头第 1 条 */
function world(shape: Shape): void {
  const row = {
    projectId: shape.projectId ?? null,
    parentId: shape.parentId ?? null,
    settings: shape.settings
  }
  mocks.daoPick.mockReturnValue(row)
  mocks.daoPickSettings.mockReturnValue(shape.settings)
}

/** 一份真存在的档案（getProfile 有值即可，resolve 只看「在不在」） */
const existing = (name: string): Partial<AgentProfile> => ({
  name,
  tools: [],
  promptBlocks: []
})

const resolve = (): string => sessionService.resolveAgentProfileName(SID)

describe('RP-2 笔记本会话恒 notebook', () => {
  it.each([
    ['有项目、根会话', { projectId: 'p1', parentId: null }],
    ['无项目、根会话', { projectId: null, parentId: null }],
    ['子会话且带戳', { projectId: 'p1', parentId: 'P' }]
  ])("%s：notebookPath 非空 → 'notebook'，忽略 agentProfile 且不查档案", (_label, shape) => {
    // 防「notebook 也去读戳」的顺手统一：笔记本判定在戳之前，子会话也不例外
    world({ ...shape, settings: { notebookPath: 'notes/a.md', agentProfile: 'coding' } })
    expect(resolve()).toBe('notebook')
    expect(mocks.getProfile).not.toHaveBeenCalled()
  })

  it('notebookPath 为空串 = 非笔记本 → 走形态', () => {
    world({ projectId: null, settings: { notebookPath: '' } })
    expect(resolve()).toBe('chat')
  })
})

describe('RP-3 根会话按形态：有项目 work / 无项目 chat', () => {
  it("有项目 → 'work'；不查档案、不读设置项", () => {
    world({ projectId: 'p1', parentId: null, settings: {} })
    expect(resolve()).toBe('work')
    expect(mocks.getProfile).not.toHaveBeenCalled()
    // 「默认项目智能体 / 默认聊天智能体」两个设置项已删：这里读任何设置都是复活的迹象
    expect(mocks.findByKey).not.toHaveBeenCalled()
  })

  it("无项目 → 'chat'；settings 整格为 undefined 的行同样", () => {
    world({ projectId: null, parentId: null, settings: {} })
    expect(resolve()).toBe('chat')

    world({ projectId: null, parentId: null, settings: undefined })
    expect(resolve()).toBe('chat')
    expect(mocks.getProfile).not.toHaveBeenCalled()
    expect(mocks.findByKey).not.toHaveBeenCalled()
  })
})

describe('RP-4 根会话残留戳被忽略、不迁移', () => {
  it.each([
    ['coding 在项目会话上', 'p1', 'coding', 'work'],
    ['旧基座名 default 在项目会话上', 'p1', 'default', 'work'],
    ['work 在无项目会话上', null, 'work', 'chat'],
    ['chat 在项目会话上', 'p1', 'chat', 'work']
  ])('%s → 仍按形态；不查档案、不清洗、不告警', (_label, projectId, stamped, expected) => {
    // 这是「旧数据只是遗留」承诺的唯一守卫。getProfile 给一份真存在的档案 —— 谁把
    // `parentId` 那个条件删掉，这里会拿到戳而不是形态基座
    world({ projectId, parentId: null, settings: { agentProfile: stamped } })
    mocks.getProfile.mockImplementation((name) => existing(name))
    expect(resolve()).toBe(expected)
    expect(mocks.getProfile).not.toHaveBeenCalled()
    // 不迁移：戳留在 settings 里只是遗留数据，不写库、不 warn（几百条老会话每次打开都
    // 告警一次，只会把真正该看的日志淹掉）
    expect(mocks.daoUpdateSettings).not.toHaveBeenCalled()
    expect(mocks.warn).not.toHaveBeenCalled()
  })
})

describe('RP-5 / RP-6 / RP-7 子会话（parentId 非空）才读戳', () => {
  it('RP-5 戳生效：档案还在 → 该名字，getProfile 恰以它调用一次', () => {
    world({ projectId: 'p1', parentId: 'P', settings: { agentProfile: 'coding' } })
    mocks.getProfile.mockReturnValue(existing('coding'))
    expect(resolve()).toBe('coding')
    expect(mocks.getProfile.mock.calls).toEqual([['coding']])
  })

  it.each([
    ['有项目 → work', 'p1', 'work'],
    ['无项目 → chat', null, 'chat']
  ])('RP-6 戳的档案已被删：回落**形态基座**（%s），warn 一次，不清戳', (_l, projectId, base) => {
    // 回落形态基座而不是一律 work：无项目父级开的子会话没有理由突然变成项目人格。
    // 不清戳：删了档案再放回来就恢复 —— 「顺手清戳」会让恢复失效
    world({ projectId, parentId: 'P', settings: { agentProfile: 'ghost' } })
    mocks.getProfile.mockReturnValue(undefined)
    expect(resolve()).toBe(base)
    expect(mocks.warn).toHaveBeenCalledTimes(1)
    const msg = String(mocks.warn.mock.calls[0][0])
    expect(msg).toContain('ghost')
    expect(msg).toContain(SID)
    expect(mocks.daoUpdateSettings).not.toHaveBeenCalled()
  })

  it('RP-7 无戳的子会话随父形态（projectId 恒随父，形态天然一致），不查档案', () => {
    world({ projectId: 'p-parent', parentId: 'P', settings: {} })
    expect(resolve()).toBe('work')

    world({ projectId: null, parentId: 'P', settings: {} })
    expect(resolve()).toBe('chat')
    expect(mocks.getProfile).not.toHaveBeenCalled()
  })
})

describe('RP-8 / RP-9 边界', () => {
  it("RP-8 会话不存在（pick 为 undefined）：不抛，返回 'chat'（钉现状）", () => {
    // 现状：无行 = 无项目 = chat（返回类型不可空：每条会话恒有一份根档案）
    mocks.daoPick.mockReturnValue(undefined)
    expect(() => resolve()).not.toThrow()
    expect(resolve()).toBe('chat')
  })

  it('RP-9 遗留的 bots 名单不劫持任何形态：根会话按形态；子会话才读戳', () => {
    // 群聊时代的 `settings.bots` 已没有读者（v19 删掉了名单非空的旧聊天会话，空数组的那些
    // 本来就是普通会话）。它留在库里的任何形状都不该再被当成一种形态
    for (const bots of [[], ['a']]) {
      world({ projectId: 'p1', parentId: null, settings: { bots } })
      expect(resolve(), JSON.stringify(bots)).toBe('work')
    }

    world({ projectId: null, parentId: null, settings: { bots: ['a'], agentProfile: 'coding' } })
    mocks.getProfile.mockReturnValue(existing('coding'))
    expect(resolve()).toBe('chat')
    expect(mocks.getProfile).not.toHaveBeenCalled()

    world({ projectId: null, parentId: 'P', settings: { bots: ['a'], agentProfile: 'coding' } })
    expect(resolve()).toBe('coding')
  })
})

describe('RP-10 推导结果真的送进了运行时（resolveAgentProfileName → resolveAgentConfig → 锁的创建）', () => {
  it("项目根会话：resolveAgentConfig 给出档案 'work'、工作目录项目根", async () => {
    world({ projectId: 'p1', parentId: null, settings: {} })
    mocks.projectPick.mockReturnValue({ path: '/proj', settings: {} })
    mocks.getProfile.mockImplementation((name: string) => existing(name))

    const config = await sessionService.resolveAgentConfig(SID)
    expect(config.profile.name).toBe('work')
    expect(config.cwd).toBe('/proj')
  })

  it('带戳子会话：档案是戳的档案名', async () => {
    world({ projectId: 'p1', parentId: 'P', settings: { agentProfile: 'coding' } })
    mocks.getProfile.mockImplementation((name: string) => existing(name))

    expect((await sessionService.resolveAgentConfig(SID)).profile.name).toBe('coding')
  })
})

/**
 * RP-12 … RP-16：bot 会话 —— `settings.bot` 非空白 → 基座 `bot`。
 *
 * 它与上面三条基座同一性质：**由形态推导**，没有设置项、没有选择器、没有切换命令。
 * 分支次序是 Chrome 标签页(chromeTab) → 笔记本(notebookPath) → bot 会话(bot) → 子会话戳 → 项目/无项目。
 */
describe('RP-12 bot 会话恒 bot —— 项目分支压不过它', () => {
  it.each([
    ['有项目', 'p1'],
    ['无项目', null]
  ])('%s：bot 非空 → bot；不查档案、不读设置项', (_label, projectId) => {
    // 一条 bot 会话可以归属项目（它的子会话就在那个项目里干活），但它的人格不是 work ——
    // 谁把 bot 那条判定挪到项目分支之后，项目里的 bot 会集体变回普通工作会话
    world({ projectId, parentId: null, settings: { bot: 'scout' } })
    expect(resolve()).toBe('bot')
    expect(mocks.getProfile).not.toHaveBeenCalled()
    expect(mocks.findByKey).not.toHaveBeenCalled()
  })
})

describe('RP-13 分支次序钉板：畸形组合归进一种既有形态，不生出第三种', () => {
  it('notebookPath + bot → notebook（笔记本判定先于 bot）', () => {
    // 正常路径下这种组合不可能出现（两个创建入口各写各的键）。它是数据损坏，而损坏时
    // 唯一安全的做法是**落进一种已经裁决过的形态**，不是发明第三种。
    //
    // 注入侧据此对齐：agentSession 按**解析出来的档案名**判断要不要注入人设围栏，而不是
    // 按「settings 里有没有 bot 这个键」。所以这条会话拿不到人设围栏 —— 它跑在 notebook
    // 基座上、是一条笔记本会话
    world({
      projectId: 'p1',
      parentId: null,
      settings: { notebookPath: 'notes/a.md', bot: 'scout' }
    })
    expect(resolve()).toBe('notebook')
    expect(mocks.getProfile).not.toHaveBeenCalled()
  })
})

describe('RP-14 / RP-15 边角', () => {
  it.each([
    ['空串', '', 'p1', 'work'],
    ['纯空白', '   \t', 'p1', 'work'],
    ['纯空白、无项目', '  ', null, 'chat']
  ])('RP-14 bot 是 %s → 落回形态基座（%s）', (_label, bot, projectId, expected) => {
    // 与 notebookPath 的空串同一口径：一个被写空的键不是一种形态。判定走
    // boundBotOf 的 trim，别处手写 `!!bot` 会在这里分叉
    world({ projectId, parentId: null, settings: { bot } })
    expect(resolve()).toBe(expected)
  })

  it('RP-15 bot 会话上遗留的根 settings.agentProfile 仍被忽略', () => {
    // 根会话不读戳这条承诺对 bot 会话同样成立，而且它排在戳之前：即便戳指着一份真存在的
    // 档案，bot 会话的根 Agent 也恒是基座 bot
    world({
      projectId: 'p1',
      parentId: null,
      settings: { bot: 'scout', agentProfile: 'coding' }
    })
    mocks.getProfile.mockImplementation((name) => existing(name))
    expect(resolve()).toBe('bot')
    expect(mocks.getProfile).not.toHaveBeenCalled()
    expect(mocks.daoUpdateSettings).not.toHaveBeenCalled()
    expect(mocks.warn).not.toHaveBeenCalled()
  })
})

describe('RP-16 形态推导确实被消费：resolveAgentConfig 给出 bot', () => {
  it("bot 会话：档案是 'bot'（不是 work，哪怕它归属项目）", async () => {
    // 与 RP-10 同一条链路（resolveAgentProfileName → resolveAgentConfig → 锁的创建）。
    // 断言它到底送进去了：bot 段落按根档案名选（运行时 promptExtensionsFor）
    world({ projectId: 'p1', parentId: null, settings: { bot: 'scout' } })
    mocks.projectPick.mockReturnValue({ path: '/proj', settings: {} })
    mocks.getProfile.mockImplementation((name: string) => existing(name))

    const config = await sessionService.resolveAgentConfig(SID)
    expect(config.profile.name).toBe('bot')
    expect(config.cwd).toBe('/proj')
  })
})

describe('RP-11 create 不再落戳', () => {
  /** 最近一次落库的 settings */
  const insertedSettings = (): Record<string, unknown> =>
    (mocks.daoInsert.mock.calls.at(-1)![0] as { settings: Record<string, unknown> }).settings

  it.each([
    ['有项目', () => sessionService.create({ projectId: 'p1' })],
    ['无项目', () => sessionService.create({})],
    [
      '子会话（父行有项目）',
      () => {
        mocks.daoPick.mockReturnValue({ projectId: 'p-parent', settings: {} })
        return sessionService.create({ parentId: 'P' })
      }
    ],
    ['笔记本', () => sessionService.create({ notebookPath: 'notes/a.md' })],
    ['bot 会话', () => sessionService.create({ bot: 'scout' })]
  ])('%s：落库 settings 里没有 agentProfile 键；不读设置项、不查档案', (_label, create) => {
    create()
    expect(mocks.daoInsert).toHaveBeenCalledTimes(1)
    // `in` 而不是 toMatchObject：缺省的 undefined 也能过宽松比较，而「键在不在」正是支点
    expect('agentProfile' in insertedSettings()).toBe(false)
    // 不读档案相关设置项（允许读与档案无关的全局运行环境默认项）
    const profileSettingCalls = mocks.findByKey.mock.calls.filter(
      ([key]) => key !== 'runtime.defaultEnvironmentId'
    )
    expect(profileSettingCalls).toEqual([])
    expect(mocks.getProfile).not.toHaveBeenCalled()
  })
})

/**
 * RP-T*：Chrome 标签页会话 —— `settings.chromeTab` 是合法绑定 → 基座 `tab`（只有它声明
 * `mcp:chrome`，也就是用户真实的 Chrome）。它排在**最前**：create 不会让它同时是笔记本 / bot /
 * 子会话，但行里万一真有那些键，也不能让它落到一个没有 mcp:chrome 的基座上。
 */
describe('RP-T1 标签页会话恒 tab —— 项目、子会话戳都压不过它', () => {
  const TAB = { installId: 'i1', runId: 'r1', tabId: 5 }

  it.each([
    ['只有 chromeTab', { projectId: null, parentId: null, settings: { chromeTab: TAB } }],
    ['chromeTab + 项目', { projectId: 'p1', parentId: null, settings: { chromeTab: TAB } }],
    [
      '带 coding 戳的子会话 + chromeTab',
      { projectId: 'p1', parentId: 'P', settings: { chromeTab: TAB, agentProfile: 'coding' } }
    ]
  ])("%s → 'tab'；不查档案、不读设置项", (_label, shape) => {
    world(shape)
    mocks.getProfile.mockImplementation((name) => existing(name))
    expect(resolve()).toBe('tab')
    expect(mocks.getProfile).not.toHaveBeenCalled()
    expect(mocks.findByKey).not.toHaveBeenCalled()
  })
})

describe('RP-T2 分支次序：chromeTab 先于笔记本与 bot；不合法的绑定不是一种形态', () => {
  const TAB = { installId: 'i1', runId: 'r1', tabId: 5 }

  it("notebookPath + chromeTab → 'tab'", () => {
    world({ projectId: 'p1', settings: { notebookPath: 'notes/a.md', chromeTab: TAB } })
    expect(resolve()).toBe('tab')
  })

  it("bot + chromeTab → 'tab'", () => {
    world({ projectId: null, settings: { bot: 'scout', chromeTab: TAB } })
    expect(resolve()).toBe('tab')
  })

  it.each([
    ['tabId 是字符串、无项目', null, { ...TAB, tabId: '5' }, 'chat'],
    ['tabId 是 -1、有项目', 'p1', { ...TAB, tabId: -1 }, 'work'],
    ['缺 runId、无项目', null, { installId: 'i1', tabId: 5 }, 'chat'],
    ['不是对象、有项目', 'p1', 'i1:r1:5', 'work']
  ])('不合法的 chromeTab（%s）→ 按形态落 %s', (_label, projectId, chromeTab, expected) => {
    world({ projectId, settings: { chromeTab } })
    expect(resolve()).toBe(expected)
  })

  it("不合法的 chromeTab 不挡后面的分支：+ notebookPath → 'notebook'", () => {
    world({
      projectId: 'p1',
      settings: { chromeTab: { ...TAB, tabId: 1.5 }, notebookPath: 'n.md' }
    })
    expect(resolve()).toBe('notebook')
  })
})

describe('RP-T3 推导结果送进了运行时：resolveAgentConfig 给出 tab', () => {
  it("标签页会话：档案 'tab'，工作目录是临时工作区", async () => {
    world({
      projectId: null,
      parentId: null,
      settings: { chromeTab: { installId: 'i1', runId: 'r1', tabId: 5 } }
    })
    mocks.getProfile.mockImplementation((name: string) => existing(name))

    const config = await sessionService.resolveAgentConfig(SID)
    expect(config.profile.name).toBe('tab')
    expect(config.cwd).toBe(`/nonexistent/shuvix-unit/tmp/${SID}`)
  })
})

describe('RP-17 ownBotFile：只有 bot 形态的会话去问 botService.fileOf', () => {
  const BOT_FILE = '/Users/u/.shuvix/bots/scout.md'
  const TAB = { installId: 'i1', runId: 'r1', tabId: 5 }

  it.each([
    ['有项目', 'p1'],
    ['无项目', null]
  ])('bot 会话（%s）→ 以会话 id 调 fileOf，原样交回它的值', (_label, projectId) => {
    world({ projectId, parentId: null, settings: { bot: 'scout' } })
    mocks.botFileOf.mockReturnValue(BOT_FILE)
    expect(sessionService.ownBotFile(SID)).toBe(BOT_FILE)
    expect(mocks.botFileOf.mock.calls).toEqual([[SID]])

    // 绑定的 md 不在：fileOf 回 null，它也回 null
    mocks.botFileOf.mockReturnValue(null)
    expect(sessionService.ownBotFile(SID)).toBeNull()
  })

  it.each([
    [
      'bot + notebookPath（笔记本形态）',
      { projectId: 'p1', settings: { bot: 'scout', notebookPath: 'notes/a.md' } }
    ],
    [
      'bot + chromeTab（标签页形态）',
      { projectId: null, settings: { bot: 'scout', chromeTab: TAB } }
    ],
    ['普通项目会话', { projectId: 'p1', settings: {} }],
    ['普通无项目会话', { projectId: null, settings: {} }],
    ['bot 是纯空白', { projectId: 'p1', settings: { bot: '  ' } }]
  ])('%s → null，不问 fileOf', (_label, shape) => {
    world(shape)
    mocks.botFileOf.mockReturnValue(BOT_FILE)
    expect(sessionService.ownBotFile(SID)).toBeNull()
    expect(mocks.botFileOf).not.toHaveBeenCalled()
  })

  it('会话不存在 → null，不问 fileOf', () => {
    mocks.daoPick.mockReturnValue(undefined)
    mocks.botFileOf.mockReturnValue(BOT_FILE)
    expect(sessionService.ownBotFile(SID)).toBeNull()
    expect(mocks.botFileOf).not.toHaveBeenCalled()
  })
})

/**
 * RP-18：bot 会话只归属 bot，项目只是它的工作位置（`settings.workProject`）。它的子会话（及 fork）带着同一份
 * 引用、`projectId` 为空 —— 形态推导照 chat-protocol `projectContextIdOf` 算它「在项目里」：基座 work、工作目录是
 * 项目根。bot 根会话本身仍是 bot（bot 判定先于项目分支，RP-12）。
 * （设计清单里叫 RP-17；本文件的 RP-17 已是 ownBotFile，这里顺延成 RP-18。）
 */
describe('RP-18 工作项目引用算「在项目里」', () => {
  it("挂着 workProject 的子会话 → 'work'（不是 chat）；resolveAgentConfig 的工作目录是项目根", async () => {
    world({ projectId: null, parentId: 'B', settings: { workProject: 'p1' } })
    expect(resolve()).toBe('work')

    mocks.projectPick.mockReturnValue({ path: '/proj', settings: {} })
    mocks.getProfile.mockImplementation((name: string) => existing(name))
    const config = await sessionService.resolveAgentConfig(SID)
    expect(config.profile.name).toBe('work')
    expect(config.cwd).toBe('/proj')
    expect(mocks.projectPick.mock.calls.every(([id]) => id === 'p1')).toBe(true)
  })

  it("挂着 workProject 的 bot 根会话仍是 'bot'", () => {
    world({ projectId: null, parentId: null, settings: { bot: 'scout', workProject: 'p1' } })
    expect(resolve()).toBe('bot')
    expect(mocks.getProfile).not.toHaveBeenCalled()
  })

  it("workProject 是空白 / 非字符串 → 不算引用，落回 'chat'", () => {
    for (const workProject of ['', '   ', 7, null]) {
      world({ projectId: null, parentId: 'B', settings: { workProject } })
      expect(resolve(), JSON.stringify(workProject)).toBe('chat')
    }
  })

  it('子会话上钉的档案照旧先于形态（workProject 不改这条）', () => {
    world({
      projectId: null,
      parentId: 'B',
      settings: { workProject: 'p1', agentProfile: 'coding' }
    })
    mocks.getProfile.mockImplementation((name: string) => existing(name))
    expect(resolve()).toBe('coding')
  })
})
