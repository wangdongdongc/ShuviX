/**
 * sessionService —— 子会话的两处数据层语义（设计：docs/sub-session-design.md）。
 *
 *  1. **create({ parentId })**：projectId 恒随**父会话**，调用方传的 projectId 被忽略 ——
 *     工作目录是会话的地基，一条跨项目的子会话没有可用语义（它会在另一个目录里干活，
 *     而父级以为它在自己这边）。
 *  2. **delete 先递归删子**：父级没了，子会话多半也没有单独存在的意义；留下一批无主
 *     会话比删掉更糟。代价是删掉了用户能看见的对话，补偿在确认框的数量提示
 *     （useSessionDelete），不在这一层。
 *  3. **会话 Artifacts 的目录级联**：产物归这场对话（`~/.shuvix/artifacts/<sessionId>/`），
 *     会话没了它们也没有意义。目录跟着**产出它的那场会话**走、不上溯根会话，所以父子各有
 *     自己的目录 —— 删子会话不该动到父会话那一份（反向保护：哪天改回「一律写根会话目录」，
 *     那条用例会立刻红）。这里的 artifacts 根指到临时目录，别再让它落在真实 home 上。
 *  4. **会话权限表（services/acl）**：create 在行进库之后生成表 —— 子会话带上父会话 id（复制父会话授予的
 *     路径，见 acl/__tests__/sessionAcl.test.ts 的 ACL-8），顶层会话不继承；delete 子先于父、各自清表。
 *     服务本身换成记录型替身，这里只钉接线。
 *  5. **文件库的关联**（文件库 L1，docs/file-library-l1-tests.md §8.4 SV-LIB-1）：delete 对每场会话（级联删掉的子会话
 *     各一次）调 removeSessionLibraryLinks；文件留在库里（§10），文件库服务没有别的调用。`../fileLibrary` 整个换成记录型替身。
 *
 *  6. **删除的先后**（docs/file-library-timeline-tests.md §7.4 TL-96）：removeSessionLibraryLinks 先于删产物目录、先于删
 *     快照目录 —— 留在那两个目录里的库文件要先收进库。
 *
 * mock 面沿用 sessionServiceListChanged.test.ts（import 图全换假件）。
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import { fakeHost, resetFakeHost } from './support/fakeSessionHost'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'

const mocks = vi.hoisted(() => ({
  daoInsert: vi.fn(),
  daoDeleteById: vi.fn(),
  daoDeleteDayPrompts: vi.fn(),
  daoPick: vi.fn<(id: string, cols: string[]) => unknown>(),
  daoFindChildren: vi.fn<(id: string) => Array<{ id: string }>>(),
  findByKey: vi.fn(),
  getProfile: vi.fn(),
  messageClear: vi.fn(),
  killBySession: vi.fn(),
  agentRemove: vi.fn(async () => {}),
  aclInitialize: vi.fn<(id: string, inheritFrom?: { sessionId: string; fork: boolean }) => void>(),
  aclDeleteSession: vi.fn<(id: string) => void>(),
  /** 会话 Artifacts 根（临时目录）—— 桩在 utils/paths 上，每场会话一个子目录 */
  artifactsRoot: '',
  /** 文件库服务的每一次调用：[导出名, ...参数] */
  libraryCalls: vi.fn<(name: string, ...args: unknown[]) => void>(),
  /** services/fileLibrary 的全部导出（替身逐个记账） */
  libraryExports: [
    'setLibraryTable',
    'libraryItemDir',
    'toLibraryItemInfo',
    'libraryFileOf',
    'libraryPathOfRef',
    'addToLibrary',
    'trashLibraryItem',
    'restoreLibraryItem',
    'emptyLibraryTrash',
    'noteTargetId',
    'recordNoteLinks',
    'forgetNoteLinks',
    'recordSessionSent',
    'keepSentImages',
    'removeSessionLibraryLinks',
    'copySessionLibraryLinks',
    'recordSessionAttached',
    'describeLibraryItem',
    'isLibraryItemLinkedToSession'
  ]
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
    findById: (id: string) => ({
      id,
      title: id,
      projectId: null,
      parentId: null,
      storageKind: 'durable-sqlite-1',
      settings: {},
      createdAt: 1,
      updatedAt: 1,
      lastActiveAt: 1
    }),
    pick: mocks.daoPick,
    findChildren: mocks.daoFindChildren,
    updateProjectId: vi.fn(),
    updateTitle: vi.fn(),
    updateSettings: vi.fn(),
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
// 「默认项目/聊天智能体」设置项已删：create 不再读任何设置（末条用例钉着零调用）
vi.mock('../../dao/settingsDao', () => ({ settingsDao: { findByKey: mocks.findByKey } }))
vi.mock('../messageService', () => ({ messageService: { clear: mocks.messageClear } }))
vi.mock('../sessionStorage', () => ({
  isDurableSession: () => true,
  readSessionRunConfig: vi.fn(),
  recordSessionModel: vi.fn()
}))
vi.mock('../../i18n', () => ({ t: (key: string) => key }))
vi.mock('../../utils/paths', () => ({
  getTempWorkspace: vi.fn(() => '/nonexistent/e2e-tmp'),
  getToolResultsBase: vi.fn(() => '/nonexistent/e2e-results'),
  // 会话 Artifacts 的删除级联也在 sessionService.delete 里（目录不存在时 no-op）。
  // 指到临时目录而不是 /nonexistent：级联那几条用例要看目录**真的**没了
  getSessionArtifactsDir: (sid: string) => `${mocks.artifactsRoot}/${sid}`,
  // 摆出来的图的快照目录（TL-96 要看它在「收进库」时还在、之后没了）；同样落在临时目录
  getShownImagesDir: (sid: string) => `${mocks.artifactsRoot}-shown/${sid}`,
  isSafeSessionId: (id: string) =>
    !!id && !/[/\\]/.test(id) && id !== '.' && id !== '..' && !id.includes('..')
}))
vi.mock('../mcpService', () => ({ mcpService: { closeSession: vi.fn() } }))
vi.mock('../toolAggregator', () => ({
  filterAvailableTools: vi.fn((tools: string[]) => tools)
}))
vi.mock('../acl', () => ({
  sessionAcl: { initialize: mocks.aclInitialize, deleteSession: mocks.aclDeleteSession }
}))
vi.mock('../agentService', () => ({ agentService: { getProfile: mocks.getProfile } }))
// 文件库服务：每个导出都记账（回 undefined —— 没注入表时真实现也是这样早早返回）
vi.mock('../fileLibrary', () =>
  Object.fromEntries(
    mocks.libraryExports.map((name) => [
      name,
      (...args: unknown[]) => mocks.libraryCalls(name, ...args)
    ])
  )
)
// 会话运行时换成假宿主 / 假门面（真模块的依赖图带模型注册表、事件适配器）
vi.mock('../sessionHost', async () =>
  (await import('./support/fakeSessionHost')).sessionHostModuleMock()
)
vi.mock('../agentSession', async () =>
  (await import('./support/fakeSessionHost')).agentSessionModuleMock()
)
vi.mock('../bgTaskService', () => ({
  killBySession: mocks.killBySession,
  setBgTaskNotifier: vi.fn()
}))
vi.mock('../../agents/agentHost', () => ({ resolveProfileModelSpec: vi.fn() }))
vi.mock('../../utils/sessionConfigBroadcast', () => ({
  broadcastSessionConfigChanged: vi.fn(),
  broadcastSessionListChanged: vi.fn(),
  broadcastSessionTitleChanged: vi.fn()
}))

let sessionService: typeof import('../sessionService').sessionService

/**
 * 真实 home 的 artifacts 根 —— 哨兵盯的就是它（不存在记 null）。`getSessionArtifactsDir`
 * 的桩漏一条的表现是**往真实 home 写盘**，这比「断言路径以 tmp 开头」更抓得住。
 */
const HOME_ARTIFACTS = join(homedir(), '.shuvix', 'artifacts')
const homeSnapshot = (): string[] | null => {
  try {
    return readdirSync(HOME_ARTIFACTS).sort()
  } catch {
    return null
  }
}
let homeBefore: string[] | null = null

/** 给某场会话种一件 artifact，返回它的目录 */
const seedArtifacts = (sessionId: string): string => {
  const dir = join(mocks.artifactsRoot, sessionId)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'chart.svg'), '<svg/>', 'utf-8')
  return dir
}

beforeAll(async () => {
  homeBefore = homeSnapshot()
  mocks.artifactsRoot = join(mkdtempSync(join(tmpdir(), 'shuvix-session-artifacts-')), 'artifacts')
  ;({ sessionService } = await import('../sessionService'))
})

afterAll(() => {
  expect(homeSnapshot()).toEqual(homeBefore)
  rmSync(join(mocks.artifactsRoot, '..'), { recursive: true, force: true })
})

beforeEach(() => {
  vi.clearAllMocks()
  resetFakeHost()
  mocks.daoFindChildren.mockReturnValue([])
  mocks.daoPick.mockReturnValue(undefined)
})

const inserted = (): Record<string, unknown> =>
  mocks.daoInsert.mock.calls[0][0] as Record<string, unknown>

describe('create —— 子会话的 parentId 与项目继承', () => {
  it('不传 parentId ⇒ 顶层会话（parentId 落 null，不是 undefined —— 那是一列）', () => {
    sessionService.create({ projectId: 'p1' })
    expect(inserted()).toMatchObject({ parentId: null, projectId: 'p1' })
  })

  it('传 parentId ⇒ projectId 恒随父会话（调用方传的被忽略）', () => {
    mocks.daoPick.mockReturnValue({ projectId: 'parent-project', settings: {} })
    sessionService.create({ parentId: 'P', projectId: 'somewhere-else' })
    expect(inserted()).toMatchObject({ parentId: 'P', projectId: 'parent-project' })
  })

  it('父会话是临时会话（无项目）⇒ 子会话也无项目', () => {
    mocks.daoPick.mockReturnValue({ projectId: null, settings: {} })
    sessionService.create({ parentId: 'P', projectId: 'p9' })
    expect(inserted()).toMatchObject({ parentId: 'P', projectId: null })
  })

  it('子会话借父会话的临时目录：父会话自己借着的那个（fork）优先，否则父会话本身；顶层会话不写这个键', () => {
    mocks.daoPick.mockReturnValue({ projectId: 'parent-project', settings: {} })
    sessionService.create({ parentId: 'P' })
    expect((inserted().settings as Record<string, unknown>).tempDirOwner).toBe('P')

    vi.clearAllMocks()
    mocks.daoPick.mockReturnValue({ projectId: 'parent-project', settings: { tempDirOwner: 'S' } })
    sessionService.create({ parentId: 'P' })
    expect((inserted().settings as Record<string, unknown>).tempDirOwner).toBe('S')

    vi.clearAllMocks()
    sessionService.create({ projectId: 'p1' })
    expect(inserted().settings).not.toHaveProperty('tempDirOwner')
  })

  it('父会话行已不存在 ⇒ 退回调用方给的 projectId（不因为一个坏指针拒绝建会话）', () => {
    mocks.daoPick.mockReturnValue(undefined)
    sessionService.create({ parentId: 'gone', projectId: 'p1' })
    expect(inserted()).toMatchObject({ parentId: 'gone', projectId: 'p1' })
  })

  it('权限表在行进库之后生成：顶层会话不继承；子会话带上父会话 id（复制父会话授予的路径，不是 fork）', () => {
    const top = sessionService.create({ projectId: 'p1' })
    expect(mocks.aclInitialize.mock.calls).toEqual([[top.id, undefined]])
    expect(mocks.daoInsert.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.aclInitialize.mock.invocationCallOrder[0]
    )

    vi.clearAllMocks()
    mocks.daoPick.mockReturnValue({ projectId: 'parent-project', settings: {} })
    const child = sessionService.create({ parentId: 'P' })
    expect(mocks.aclInitialize.mock.calls).toEqual([[child.id, { sessionId: 'P', fork: false }]])
    expect(mocks.daoInsert.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.aclInitialize.mock.invocationCallOrder[0]
    )
  })

  it('子会话不落戳，档案随父形态推导（父有项目 work / 父无项目 chat）', () => {
    // 「不落戳 + 随父形态」是 subSessionRunner 不再显式切档案的前提：projectId 恒随父，
    // 于是 resolveAgentProfileName 对父子推导出同一个基座；父级点名档案才由 pinAgentProfile
    // 写戳。谁把「创建时定型」加回来，这里落库的 settings 就会多出一个键
    mocks.daoPick.mockReturnValue({ projectId: 'parent-project', settings: {} })
    sessionService.create({ parentId: 'P' })
    const row = inserted() as { id: string; settings: Record<string, unknown> }
    expect('agentProfile' in row.settings).toBe(false)
    expect(mocks.findByKey).not.toHaveBeenCalled()
    // 把落库行原样喂回读面：推导结果就是父形态的基座，且不查档案
    mocks.daoPick.mockReturnValue(row)
    expect(sessionService.resolveAgentProfileName(row.id)).toBe('work')
    expect(mocks.getProfile).not.toHaveBeenCalled()

    vi.clearAllMocks()
    mocks.daoPick.mockReturnValue({ projectId: null, settings: {} })
    sessionService.create({ parentId: 'P' })
    const scratch = inserted() as { id: string; settings: Record<string, unknown> }
    expect('agentProfile' in scratch.settings).toBe(false)
    mocks.daoPick.mockReturnValue(scratch)
    expect(sessionService.resolveAgentProfileName(scratch.id)).toBe('chat')
  })
})

describe('delete —— 递归删子会话', () => {
  it('先删子后删父：子会话的资源清理（bg 任务 / 转写）一样跑完整条链', async () => {
    mocks.daoFindChildren.mockImplementation((id: string) =>
      id === 'P' ? [{ id: 'c1' }, { id: 'c2' }] : []
    )
    await sessionService.delete('P')

    const deleted = mocks.daoDeleteById.mock.calls.map((c) => c[0])
    expect(deleted).toEqual(['c1', 'c2', 'P'])
    // 子会话不是「顺手删一行」：它们各自走了完整的清理链
    expect(mocks.killBySession.mock.calls.map((c) => c[0])).toEqual(['c1', 'c2', 'P'])
    // 会话存储经宿主关掉并删除（会话没开过也照样删）
    expect(fakeHost.callsOf('delete')).toEqual(['c1', 'c2', 'P'])
    // 日历索引：删父时子先清、各自 deleteBySessionId，且都在对应 deleteById 之前
    expect(mocks.daoDeleteDayPrompts.mock.calls.map((c) => c[0])).toEqual(['c1', 'c2', 'P'])
    const dayOrder = mocks.daoDeleteDayPrompts.mock.invocationCallOrder
    const idOrder = mocks.daoDeleteById.mock.invocationCallOrder
    expect(dayOrder[0]).toBeLessThan(idOrder[0])
    expect(dayOrder[1]).toBeLessThan(idOrder[1])
    expect(dayOrder[2]).toBeLessThan(idOrder[2])
    // 权限表同样子先于父、各自清
    expect(mocks.aclDeleteSession.mock.calls.map((c) => c[0])).toEqual(['c1', 'c2', 'P'])
  })

  it('删子会话本身不牵连父级（只往下走，不往上走）', async () => {
    mocks.daoFindChildren.mockReturnValue([])
    await sessionService.delete('c1')
    expect(mocks.daoDeleteById.mock.calls.map((c) => c[0])).toEqual(['c1'])
  })
})

describe('delete —— 文件库的关联（SV-LIB-1）', () => {
  it('SV-LIB-1 delete(S) 对 S 调一次 removeSessionLibraryLinks；文件库服务没有别的调用', async () => {
    await sessionService.delete('S')
    expect(mocks.libraryCalls.mock.calls).toEqual([['removeSessionLibraryLinks', 'S']])
  })

  it('SV-LIB-1 删父会话：级联删掉的每个子会话也各调一次（子先于父）；没有别的调用', async () => {
    mocks.daoFindChildren.mockImplementation((id: string) =>
      id === 'P' ? [{ id: 'c1' }, { id: 'c2' }] : id === 'c1' ? [{ id: 'g1' }] : []
    )
    await sessionService.delete('P')
    expect(mocks.libraryCalls.mock.calls).toEqual([
      ['removeSessionLibraryLinks', 'g1'],
      ['removeSessionLibraryLinks', 'c1'],
      ['removeSessionLibraryLinks', 'c2'],
      ['removeSessionLibraryLinks', 'P']
    ])
    expect(mocks.daoDeleteById.mock.calls.map((c) => c[0])).toEqual(['g1', 'c1', 'c2', 'P'])
  })
})

describe('delete —— 文件库先收，再删目录（TL-96）', () => {
  it('TL-96 removeSessionLibraryLinks 被调时产物目录与快照目录都还在；删完之后两个都没了', async () => {
    const artifacts = seedArtifacts('order')
    const shown = join(`${mocks.artifactsRoot}-shown`, 'order')
    mkdirSync(shown, { recursive: true })
    writeFileSync(join(shown, 'a.png'), 'png')
    const seen: Array<[string, boolean, boolean]> = []
    mocks.libraryCalls.mockImplementation((name: string) => {
      seen.push([name, existsSync(join(artifacts, 'chart.svg')), existsSync(join(shown, 'a.png'))])
    })
    let after: boolean[] = []
    try {
      await sessionService.delete('order')
      after = [existsSync(artifacts), existsSync(shown)]
    } finally {
      mocks.libraryCalls.mockReset()
      rmSync(`${mocks.artifactsRoot}-shown`, { recursive: true, force: true })
    }
    expect(seen).toEqual([['removeSessionLibraryLinks', true, true]])
    expect(after).toEqual([false, false])
  })
})

describe('delete —— 会话 Artifacts 目录的级联', () => {
  it('SA-1 删会话 ⇒ 它的 artifact 目录消失', async () => {
    const dir = seedArtifacts('solo')
    await sessionService.delete('solo')
    expect(existsSync(dir)).toBe(false)
  })

  it('SA-2 删父会话 ⇒ 父与子**各自**的目录都消失（目录跟着产出它的那场会话走）', async () => {
    // `work` 基座把具体活交给 `coding` 子会话，图往往是子代理画的：两份目录都得收
    mocks.daoFindChildren.mockImplementation((id: string) =>
      id === 'P' ? [{ id: 'c1' }, { id: 'c2' }] : []
    )
    const dirs = ['P', 'c1', 'c2'].map(seedArtifacts)
    await sessionService.delete('P')
    expect(dirs.map((d) => existsSync(d))).toEqual([false, false, false])
  })

  it('SA-3 删子会话不碰父会话的目录（反向保护）', async () => {
    // 哪天改回「一律写根会话目录」，这条会立刻红 —— 那时删一条子会话会把父会话的产物一起带走
    const parent = seedArtifacts('P2')
    const child = seedArtifacts('c3')
    await sessionService.delete('c3')
    expect(existsSync(child)).toBe(false)
    expect(existsSync(parent)).toBe(true)
  })

  it('SA-4 目录不存在时全程不抛（多数会话一件 artifact 都没有）', async () => {
    // 图缺省走 ```svg 围栏、根本不落盘，所以这才是常态路径
    mocks.daoFindChildren.mockImplementation((id: string) => (id === 'P3' ? [{ id: 'c4' }] : []))
    await expect(sessionService.delete('P3')).resolves.toBeUndefined()
    expect(existsSync(join(mocks.artifactsRoot, 'P3'))).toBe(false)
    expect(mocks.daoDeleteById.mock.calls.map((c) => c[0])).toEqual(['c4', 'P3'])
  })
})
