/**
 * sessionService —— 'session.listChanged' 广播口径。
 *
 * 契约：会话列表**成员**变化（create / delete / updateProjectId）落库后必须广播一次
 * 信号事件（broadcastSessionListChanged），且广播在 dao 写入**之后** —— 订阅端收到
 * 事件即重拉 session.list，先广播后落库会拉到旧列表。标题更新不在此列（它有专属的
 * titleChanged 事件，且用户改名刻意不广播 —— 见 sessionServiceTitle.test.ts）。
 *
 * mock 面沿用 sessionServiceTitle.test.ts 的做法：import 图全换假件，
 * 只留 chat-protocol / agent-runtime 真件。
 */
import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  daoInsert: vi.fn(),
  daoDeleteById: vi.fn(),
  daoDeleteDayPrompts: vi.fn(),
  daoUpdateProjectId: vi.fn(),
  daoUpdateTitle: vi.fn(),
  daoUpdateSettings: vi.fn(),
  broadcastListChanged: vi.fn(),
  broadcastTitleChanged: vi.fn(),
  calls: [] as string[]
}))

vi.mock('../projectService', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../projectService')>()
  const { withOpenProjectAdmission } = await import('./support/projectServiceMock')
  return withOpenProjectAdmission(actual)
})

vi.mock('../../dao/sessionDao', () => ({
  sessionDao: {
    insert: mocks.daoInsert,
    deleteById: mocks.daoDeleteById,
    findById: () => undefined,
    updateProjectId: mocks.daoUpdateProjectId,
    updateTitle: mocks.daoUpdateTitle,
    updateSettings: mocks.daoUpdateSettings,
    touchActive: vi.fn(),
    // 删除先递归删子会话（本组用例都是无子会话的顶层会话）
    findChildren: () => [],
    pick: (_id: string, cols: string[]) =>
      cols.includes('projectId') ? { projectId: null, settings: {} } : undefined,
    // 删除先读它借用的工作目录（会话 fork 共用的临时工作区），再判断临时工作区还有没有人用
    pickSettings: () => undefined,
    existsWithWorkingDirectory: () => false,
    existsWithTempDirOwner: () => false
  }
}))
vi.mock('../../dao/sessionDayPromptDao', () => ({
  sessionDayPromptDao: { deleteBySessionId: mocks.daoDeleteDayPrompts }
}))
vi.mock('../sessionDayPromptService', () => ({
  recordUserEntry: vi.fn(),
  recordSessionCreated: vi.fn()
}))
vi.mock('../../dao/httpLogDao', () => ({ httpLogDao: { deleteBySessionId: vi.fn() } }))
vi.mock('../../dao/providerDao', () => ({ providerDao: {} }))
// create 为项目会话读项目的扩展能力（继承进 settings.enabledTools）
vi.mock('../../dao/projectDao', () => ({ projectDao: { pick: vi.fn() } }))
// create 会读默认档案设置（general.default*Agent）；未设 ⇒ 回落基座 default / chat
vi.mock('../../dao/settingsDao', () => ({ settingsDao: { findByKey: vi.fn() } }))
vi.mock('../messageService', () => ({ messageService: { clear: vi.fn() } }))
vi.mock('../sessionStorage', () => ({
  isDurableSession: () => true,
  readSessionRunConfig: vi.fn(),
  recordSessionModel: vi.fn()
}))
vi.mock('../../i18n', () => ({ t: (key: string) => key }))
vi.mock('../../utils/paths', () => ({
  getTempWorkspace: vi.fn(() => '/nonexistent/e2e-tmp'),
  getToolResultsBase: vi.fn(() => '/nonexistent/e2e-results'),
  // 会话 Artifacts 的删除级联也在 sessionService.delete 里（目录不存在时 no-op）
  getSessionArtifactsDir: (sid: string) => `/nonexistent/shuvix-unit/artifacts/${sid}`,
  isSafeSessionId: (id: string) =>
    !!id && !/[/\\]/.test(id) && id !== '.' && id !== '..' && !id.includes('..')
}))
vi.mock('../mcpService', () => ({ mcpService: { closeSession: vi.fn() } }))
vi.mock('../toolAggregator', () => ({
  filterAvailableTools: vi.fn((tools: string[]) => tools)
}))
// 会话权限表（services/acl）不在这组用例里：建会话时的生成、删会话时的清理换成空操作
vi.mock('../acl', () => ({ sessionAcl: { initialize: vi.fn(), deleteSession: vi.fn() } }))
vi.mock('../agentService', () => ({ agentService: { getProfile: vi.fn() } }))
// 会话运行时换成假宿主 / 假门面（真模块的依赖图带模型注册表、事件适配器）
vi.mock('../sessionHost', async () =>
  (await import('./support/fakeSessionHost')).sessionHostModuleMock()
)
vi.mock('../agentSession', async () =>
  (await import('./support/fakeSessionHost')).agentSessionModuleMock()
)
vi.mock('../bgTaskService', () => ({ killBySession: vi.fn(), setBgTaskNotifier: vi.fn() }))
vi.mock('../../agents/agentHost', () => ({
  resolveProfileModelSpec: vi.fn()
}))
vi.mock('../../utils/sessionConfigBroadcast', () => ({
  broadcastSessionConfigChanged: vi.fn(),
  broadcastSessionListChanged: mocks.broadcastListChanged,
  broadcastSessionTitleChanged: mocks.broadcastTitleChanged
}))

let sessionService: typeof import('../sessionService').sessionService

beforeAll(async () => {
  ;({ sessionService } = await import('../sessionService'))
})

beforeEach(() => {
  vi.clearAllMocks()
  mocks.calls.length = 0
  // 顺序断言：dao 写入与广播共用一本流水账
  mocks.daoInsert.mockImplementation(() => mocks.calls.push('insert'))
  mocks.daoDeleteById.mockImplementation(() => mocks.calls.push('deleteById'))
  mocks.daoDeleteDayPrompts.mockImplementation(() => mocks.calls.push('deleteDayPrompts'))
  mocks.daoUpdateProjectId.mockImplementation(() => mocks.calls.push('updateProjectId'))
  mocks.broadcastListChanged.mockImplementation(() => mocks.calls.push('broadcast'))
})

describe('session.listChanged 广播', () => {
  it('create：落库后广播一次（含 notebookPath 变体 —— wiki/memory 开会话同走此口）', () => {
    sessionService.create()
    expect(mocks.calls).toEqual(['insert', 'broadcast'])

    mocks.calls.length = 0
    sessionService.create({ projectId: 'p1', notebookPath: 'notes/a.md' })
    expect(mocks.calls).toEqual(['insert', 'broadcast'])
  })

  it('delete：清日历索引后 deleteById，再广播一次', async () => {
    await sessionService.delete('s1')
    expect(mocks.broadcastListChanged).toHaveBeenCalledTimes(1)
    expect(mocks.calls.indexOf('deleteDayPrompts')).toBeLessThan(mocks.calls.indexOf('deleteById'))
    expect(mocks.calls.indexOf('deleteById')).toBeLessThan(mocks.calls.indexOf('broadcast'))
    expect(mocks.daoDeleteDayPrompts).toHaveBeenCalledWith('s1')
  })

  it('updateProjectId：移动项目也是列表分组变化 → 广播', () => {
    sessionService.updateProjectId('s1', 'p2')
    expect(mocks.calls).toEqual(['updateProjectId', 'broadcast'])
  })

  it('updateTitle 不触发 listChanged（标题有专属事件，且用户改名刻意不广播）', () => {
    sessionService.updateTitle('s1', '新标题', 'user')
    sessionService.updateTitle('s1', '自动标题', 'auto')
    expect(mocks.broadcastListChanged).not.toHaveBeenCalled()
  })
})
