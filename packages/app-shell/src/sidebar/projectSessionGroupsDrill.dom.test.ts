// @vitest-environment jsdom
/**
 * ProjectSessionGroups 的两层导航（`drill`，手机布局的「聊天」页，jsdom）。
 *
 * 顶层（`scope: null`）：每个项目 / bot / 「聊天」是一行导航行，组的正文不画
 *   DR-1  导航行的次序（bot、项目、聊天）；没有会话行、没有「+」、没有空组的「新对话」
 *   DR-2  会话数（子会话不算；0 条不画）
 *   DR-3  点导航行 → `onOpen(组 key, 名字)`，不动折叠
 *   DR-4  「聊天」那一行包在 `[data-sidebar-section="temp-nav"]` 里
 *   DR-5  分节标题照旧，不是导航行
 *   DR-6  找不到文件的 bot、清单还没回来的 bot 也各是一行
 *   DR-7  顶层不取摘要、不扫知识库
 *   DR-8  右键导航行照旧开组菜单
 *
 * 进了某一组（`scope` = 组 key）：与桌面分组内一致 —— 顶部是知识库文件夹（bot 组先放 bot 文件再放 Bot 知识库），
 * 下面直接列出标准单行会话行（无收件箱式摘要、不拉取 `api.list`），最后是工具栏；两层摘要详情行保留在顶层搜索与平铺列表
 *   DR-10..14 只画那一组；工具栏里的「新对话」（项目 / 聊天直接建，bot 先选位置）；知识库文件夹 / Bot 文件排在会话与空态上方
 *             （归档 / 缺失 / pending registry 不展示）
 *   DR-15..16-row 标准单行会话行（无 detail/time/preview/row-dot、有图标与常规状态标记，不调用 `api.list`）
 *   DR-21..23 组内变更重渲染与 30/+30 分页全程零拉取 `api.list`
 *   DR-24..27 标准单行未读点（含 agent/pending/resident 优先级）、子会话折叠/展开、bot 行位置语义、点行与右键
 *   DR-28..31 空组与不在了的组（项目被删、bot 不在了、bot 归档了）
 *   DR-32 从组里回到顶层
 *
 * 不传 `drill`（桌面）：
 *   DR-40 一切照旧
 *
 * 2026-11-14 第二版（照着定下来的设计）：
 *   DR-41 工具栏：不给 `toolbarSlot` 画在列表末尾；给了元素画进那个元素；给 null 不画
 *   DR-42 组的菜单「⋯」：只在给了 `menuSlot` 元素、这一组有菜单时画（项目 / 聊天、bot、文件不在了的 bot）
 *   DR-43 工具栏中间那一句：「N 条会话 · M 条未读」；开了「只看未读」换成那一句
 *   DR-44 / DR-44-page 只看未读：只列未读或有询问的；全程不拉取 `api.list`；与分页交互；一条都没有是另一句空态；换一组再回来回到全部
 *   DR-47 顶层：一节里的导航行收进卡片（`.sb-card`）
 *   DR-48..55 顶层搜索（`drill.query`）：只画结果、按最近动过排、最多 50 条、行尾标它在哪一组、空态、
 *             两层摘要详情行与摘要引擎（DR-51a 时间分档、DR-51b 摘要优先级与降级、DR-51c 增量刷新、DR-51d 待回答问题提取）、
 *             空白不算搜索、组里不认、点一条就是选中、隐藏会话不可搜、搜索 ↔ 分组时序切换（DR-55）
 *
 * 2026-11-15 平铺（`drill.flat`，手机布局的日历按天列会话）：
 *   FL-1..7   一张卡片里的两层行、最近动过的在前、行上标它所在的组（子会话随父会话）、子会话各自成行
 *   FL-8..15  摘要（最后一条回复 / 还没有消息 / 正在回复 / 在等你回答）、只取前 30 条、圆点、时间
 *   FL-16..19 点行、不画选中、行菜单、定时运行的标记
 *   FL-20..25 空列表、`flat` 压过 `query`、组里不认、标题随 store、不改给进来的数组、桌面照旧
 *   FL-26..30 顶层列不出来的会话（项目不在列表里、隐藏载体项目里的笔记本、归档的 bot）和它们的子会话不列；
 *             列得出来的父会话的子会话照列
 *   FL-31..33 钟每分钟走一下（过了午夜「今天」变「昨天」）；不传 `drill` 不装这个钟；卸载时清掉
 *   FL-34     归档 bot 的会话开出的子会话、父会话不在当天那几条里：跟着父会话走，不列
 *
 * `drill.tempInPlace`（DR-TP1..5）：临时组「聊天」不进第二层，在顶层按桌面平铺分节直接列出单层会话行并带「查看更多」；
 * 项目 / bot 顶层仍是导航行、进组为标准单行会话与置顶知识库。
 *
 * `@shuvix/chat-ui` 换成替身（同 projectSessionGroupsRunning / Bots 那两份），`getChatApi().message.list` 是可数的 spy。
 * 替身的 store 不是响应式的：改了之后手动重渲染。文件是 `.ts`，一律 createElement。
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi, type Mock } from 'vitest'
import { act, createElement, type ComponentProps } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import i18n from 'i18next'
import { initReactI18next } from 'react-i18next'
import en from '@shuvix/chat-protocol/i18n/locales/en.json'
import type { ContextMenuItem } from '@shuvix/chat-protocol/types/contextMenu'
import type { SessionUnread } from '@shuvix/chat-protocol/sessionUnread'

interface StoreSession {
  id: string
  title: string
  projectId: string | null
  parentId: string | null
  storageKind?: string
  settings: Record<string, unknown>
  createdAt: number
  updatedAt: number
  lastActiveAt: number
}
interface PreviewMessage {
  id: string
  role: 'user' | 'assistant'
  content: string
  blocks?: Array<Record<string, unknown>>
}
const store = vi.hoisted(() => ({
  sessions: [] as StoreSession[],
  activeSessionId: null as string | null,
  setActiveSessionId: (_id: string | null) => {},
  streaming: {} as Record<string, boolean>,
  bgKinds: {} as Record<string, 'agent' | 'resident'>,
  unread: {} as Record<string, SessionUnread>,
  interrupted: {} as Record<string, boolean>,
  pending: {} as Record<string, number>,
  /** 各会话开着的询问卡片（只用到 kind / question / description / command） */
  sessionPendingInputs: {} as Record<string, Array<Record<string, unknown>>>
}))
const api = vi.hoisted(() => ({
  list: vi.fn<(id: string) => Promise<PreviewMessage[]>>()
}))

vi.mock('@shuvix/chat-ui', async () => {
  const { createElement: h } = await import('react')
  return {
    RedactedText: ({ text }: { text: string }) => text,
    RedactionSessionProvider: ({ children }: { children: unknown }) => children,
    BotAvatar: ({ name }: { name: string }) => h('span', { 'data-avatar': name }),
    useChatStore: Object.assign((selector: (s: typeof store) => unknown) => selector(store), {
      getState: () => store
    }),
    useBgTaskStore: (selector: (s: typeof store) => unknown) => selector(store),
    useUnreadStore: (selector: (s: { unread: Record<string, unknown> }) => unknown) =>
      selector({ unread: store.unread }),
    selectBgRunKinds: (s: typeof store) => s.bgKinds,
    selectStreamingSessions: (s: typeof store) => s.streaming,
    selectInterruptedSessions: (s: typeof store) => s.interrupted,
    selectAllPendingCounts: (s: typeof store) => s.pending,
    useChatHost: () => ({ appearance: { focusMode: false } }),
    useAppEvent: () => {},
    getChatApi: () => ({ message: { list: (id: string) => api.list(id) } })
  }
})

import {
  ProjectSessionGroups,
  TEMP_GROUP_KEY,
  type BotsSectionCaps,
  type ProjectSessionGroupsProps
} from './ProjectSessionGroups'
import type { BotGroupAdapter, BotGroupItem, BotRegistry } from './useBotRegistry'
import type { KnowledgeGroupAdapter, KnowledgeListing } from './KnowledgeTreeView'
import { ContextMenuProvider } from '../contextmenu/ContextMenuProvider'

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true

const PROJECT = { id: 'p1', name: 'Proj' }
const S = en.sidebar
type Drill = NonNullable<ProjectSessionGroupsProps['drill']>

let container: HTMLDivElement
let root: Root
/** 每次弹出的菜单项 */
let menus: ContextMenuItem[][]
/** 「用户」依次点的那几项（取空 = 取消） */
let picks: Array<string | null>

function bot(name: string, displayName = name, fileName = `${name}.md`): BotGroupItem {
  return { name, displayName, description: '', fileName }
}
function registryOf(over: Partial<BotRegistry> = {}): BotRegistry {
  return { bots: [], shadowed: [], invalid: [], ...over }
}
interface FakeAdapter extends BotGroupAdapter {
  list: Mock<() => Promise<BotRegistry>>
  newSession: Mock<BotGroupAdapter['newSession']>
}
function makeAdapter(registry: BotRegistry | (() => Promise<BotRegistry>)): FakeAdapter {
  return {
    list: vi.fn(typeof registry === 'function' ? registry : async () => registry),
    open: vi.fn(),
    create: vi.fn(),
    openFolder: vi.fn(),
    newSession: vi.fn(),
    archive: vi.fn(),
    deleteFile: vi.fn(),
    deleteSessions: vi.fn()
  }
}
/** 永远不回来的清单（还没扫回来） */
const pendingRegistry = (): Promise<BotRegistry> => new Promise<BotRegistry>(() => {})

const EMPTY_LISTING: KnowledgeListing = {
  entries: [],
  root: '/kb-shuvix',
  userRoot: '/kb-user',
  dirs: [],
  bundleNames: {}
}
const knowledgeAdapter = (): KnowledgeGroupAdapter & {
  list: Mock<() => Promise<KnowledgeListing>>
} => ({
  list: vi.fn(async () => EMPTY_LISTING),
  open: vi.fn(),
  openFolder: vi.fn()
})

function row(id: string, over: Partial<StoreSession> = {}): StoreSession {
  return {
    id,
    title: `Title ${id}`,
    projectId: PROJECT.id,
    parentId: null,
    storageKind: 'durable-sqlite-1',
    settings: {},
    createdAt: 1,
    updatedAt: 1,
    lastActiveAt: 1,
    ...over
  }
}
const temp = (id: string, over: Partial<StoreSession> = {}): StoreSession =>
  row(id, { projectId: null, ...over })
const botRow = (
  id: string,
  name: string,
  settings: Record<string, unknown> = {},
  over: Partial<StoreSession> = {}
): StoreSession => temp(id, { settings: { bot: name, ...settings }, ...over })
const many = (count: number): StoreSession[] =>
  Array.from({ length: count }, (_, i) => row(`n${i}`))

const reply = (content: string): PreviewMessage[] => [{ id: 'm1', role: 'assistant', content }]

interface Deferred<T> {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (error: Error) => void
}
function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (error: Error) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

async function flush(): Promise<void> {
  for (let i = 0; i < 6; i++) {
    await act(async () => {
      await Promise.resolve()
    })
  }
}

/** 最近一次 mount 用的 props：`rerender` 在它上面改几项再渲染一遍 */
let lastProps: Partial<ProjectSessionGroupsProps> = {}

async function mount(props: Partial<ProjectSessionGroupsProps> = {}): Promise<void> {
  lastProps = props
  type ProviderProps = ComponentProps<typeof ContextMenuProvider>
  const provider: Omit<ProviderProps, 'children'> = {
    render: async (items: ContextMenuItem[]) => {
      menus.push(items)
      const id = picks.length > 0 ? picks.shift()! : null
      if (id === null) return null
      const hit = items.find((item) => item.id === id)
      return hit && hit.enabled !== false ? id : null
    }
  }
  act(() =>
    root.render(
      createElement(
        ContextMenuProvider,
        provider as ProviderProps,
        createElement(ProjectSessionGroups, {
          projects: [PROJECT],
          collapsed: new Set<string>(),
          onToggleGroup: () => {},
          onNewChat: () => {},
          onDelete: () => {},
          onEditProject: () => {},
          projectsSection: {},
          ...props
        })
      )
    )
  )
  await flush()
}
const rerender = (over: Partial<ProjectSessionGroupsProps> = {}): Promise<void> =>
  mount({ ...lastProps, ...over })

const drillAt = (scope: string | null, onOpen: Drill['onOpen'] = () => {}): Drill => ({
  scope,
  onOpen
})
const botsCaps = (registry: BotRegistry | (() => Promise<BotRegistry>)): BotsSectionCaps => ({
  adapter: makeAdapter(registry)
})
const SCOUT = registryOf({ bots: [bot('scout', 'Scout')] })

const navKeys = (): string[] =>
  [...container.querySelectorAll('[data-group-nav]')].map(
    (el) => el.getAttribute('data-group-nav')!
  )
const navRow = (key: string): HTMLElement => {
  const el = container.querySelector<HTMLElement>(`[data-group-nav="${key}"]`)
  if (!el) throw new Error(`nav row ${key} not rendered`)
  return el
}
const navCount = (key: string): string | null =>
  navRow(key).querySelector('[data-group-count]')?.textContent ?? null
const scopeList = (): HTMLElement | null =>
  container.querySelector<HTMLElement>('[data-scope-list]')
const sessionRows = (): HTMLElement[] => [
  ...container.querySelectorAll<HTMLElement>('[data-session-row]')
]
const rowIds = (): string[] =>
  sessionRows().map(
    (r) => /^Title (.+)$/.exec(r.querySelector('span.truncate')?.textContent ?? '')?.[1] ?? '?'
  )
const rowEl = (id: string): HTMLElement => {
  const found = sessionRows().find(
    (el) => el.querySelector('span.truncate')?.textContent === `Title ${id}`
  )
  if (!found) throw new Error(`row ${id} not rendered`)
  return found
}
const previewOf = (id: string): HTMLElement | null =>
  rowEl(id).querySelector<HTMLElement>('[data-session-preview]')
const timeOf = (id: string): string | null =>
  rowEl(id).querySelector('[data-session-time]')?.textContent ?? null
const toneOf = (id: string): string | null =>
  previewOf(id)?.getAttribute('data-preview-tone') ?? null
/** 工具栏（不给 toolbarSlot 时画在列表末尾；给了元素时在那个元素里，见 `slot()`） */
const toolbar = (root: ParentNode = container): HTMLElement | null =>
  root.querySelector<HTMLElement>('[data-scope-toolbar]')
const filterButton = (root: ParentNode = container): HTMLElement =>
  root.querySelector<HTMLElement>('[data-scope-filter]')!
const countText = (root: ParentNode = container): string | null =>
  root.querySelector('[data-scope-count]')?.textContent ?? null
const knowledgeBox = (): HTMLElement | null =>
  container.querySelector<HTMLElement>('[data-scope-knowledge]')
const searchResults = (): HTMLElement | null =>
  container.querySelector<HTMLElement>('[data-search-results]')
/** 宿主页面里的一个槽（列表之外的元素：顶栏右边 / 底栏），用例结束时摘掉 */
function slot(): HTMLElement {
  const el = document.createElement('div')
  el.setAttribute('data-test-slot', '')
  document.body.appendChild(el)
  return el
}
const newChatRow = (): HTMLElement | null =>
  container.querySelector<HTMLElement>('[data-scope-new-chat]')
const emptyHint = (): HTMLElement | null =>
  container.querySelector<HTMLElement>('[data-scope-empty]')
const viewMore = (): HTMLElement | null => container.querySelector<HTMLElement>('[data-view-more]')
const calledIds = (): string[] => api.list.mock.calls.map(([id]) => id)
/** a 在 b 之前（文档顺序） */
const before = (a: Element, b: Element): boolean =>
  Boolean(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING)

async function click(el: Element): Promise<void> {
  await act(async () => {
    el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
  })
  await flush()
}
async function rightClick(el: Element): Promise<void> {
  await act(async () => {
    el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
  })
  await flush()
}

beforeAll(async () => {
  await i18n.use(initReactI18next).init({
    lng: 'en',
    resources: { en: { translation: en } },
    showSupportNotice: false
  })
})

beforeEach(() => {
  menus = []
  picks = []
  lastProps = {}
  store.sessions = []
  store.activeSessionId = null
  store.setActiveSessionId = () => {}
  store.streaming = {}
  store.bgKinds = {}
  store.unread = {}
  store.interrupted = {}
  store.pending = {}
  store.sessionPendingInputs = {}
  document.querySelectorAll('[data-test-slot]').forEach((el) => el.remove())
  api.list.mockReset()
  api.list.mockImplementation(async () => [])
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
})

/** DR-1 的那一套：项目里两条、一条临时、bot scout 一条 */
const baseSessions = (): StoreSession[] => [row('a1'), row('a2'), temp('t1'), botRow('b1', 'scout')]

// ─── 顶层 ─────────────────────────────────────

describe('drill top level', () => {
  it('DR-1 one nav row per group, in the order bot, project, chats; no session rows or add buttons', async () => {
    store.sessions = baseSessions()
    await mount({ drill: drillAt(null), bots: botsCaps(SCOUT) })

    expect(navKeys()).toEqual(['bot:scout', 'p1', TEMP_GROUP_KEY])
    expect(sessionRows()).toHaveLength(0)
    expect(container.querySelector('[data-group-add]')).toBeNull()
    expect(container.querySelector('[data-temp-new-chat]')).toBeNull()
    expect(scopeList()).toBeNull()
  })

  it('DR-1 an empty chats group is a nav row too, without the inline new-chat row', async () => {
    store.sessions = [row('a1')]
    await mount({ drill: drillAt(null) })
    expect(navKeys()).toEqual(['p1', TEMP_GROUP_KEY])
    expect(container.querySelector('[data-temp-new-chat]')).toBeNull()
    expect(container.querySelector('[data-group-add]')).toBeNull()
  })

  it('DR-2 each nav row shows its session count; an empty group shows none', async () => {
    store.sessions = baseSessions()
    await mount({
      drill: drillAt(null),
      bots: botsCaps(SCOUT),
      projects: [PROJECT, { id: 'p2', name: 'Empty' }]
    })
    expect(navCount('p1')).toBe('2')
    expect(navCount(TEMP_GROUP_KEY)).toBe('1')
    expect(navCount('bot:scout')).toBe('1')
    expect(navCount('p2')).toBeNull()
  })

  it('DR-2 sub-sessions are not counted', async () => {
    store.sessions = [
      row('a1'),
      row('c1', { parentId: 'a1', createdAt: 2 }),
      row('c2', { parentId: 'a1', createdAt: 3 })
    ]
    await mount({ drill: drillAt(null) })
    expect(navCount('p1')).toBe('1')
  })

  it('DR-3 clicking a nav row opens that group with its key and label, without toggling', async () => {
    store.sessions = baseSessions()
    const onOpen = vi.fn()
    const onToggleGroup = vi.fn()
    await mount({
      drill: drillAt(null, onOpen),
      bots: botsCaps(SCOUT),
      onToggleGroup,
      projects: [PROJECT, { id: 'p2', name: '' }]
    })

    await click(navRow('p1').querySelector('button')!)
    await click(navRow(TEMP_GROUP_KEY).querySelector('button')!)
    await click(navRow('bot:scout').querySelector('button')!)
    await click(navRow('p2').querySelector('button')!)
    expect(onOpen.mock.calls).toEqual([
      ['p1', 'Proj'],
      [TEMP_GROUP_KEY, S.tempChats],
      ['bot:scout', 'Scout'],
      ['p2', S.unnamedProject]
    ])
    expect(onToggleGroup).not.toHaveBeenCalled()
    // 还在顶层：点一下不就地展开
    expect(sessionRows()).toHaveLength(0)
  })

  it('DR-4 the chats nav row sits in its own temp-nav wrapper', async () => {
    store.sessions = baseSessions()
    await mount({ drill: drillAt(null) })
    const wrapper = container.querySelector('[data-sidebar-section="temp-nav"]')
    expect(wrapper).not.toBeNull()
    expect(wrapper!.contains(navRow(TEMP_GROUP_KEY))).toBe(true)
    expect(wrapper!.contains(navRow('p1'))).toBe(false)
  })

  it('DR-5 the section headers remain and are not nav rows', async () => {
    store.sessions = baseSessions()
    await mount({ drill: drillAt(null), bots: botsCaps(SCOUT) })
    const sections = [...container.querySelectorAll<HTMLElement>('[data-group="section"]')]
    expect(sections).toHaveLength(2)
    expect(sections[0].textContent).toContain(S.botsGroup)
    expect(sections[1].textContent).toContain(S.projects)
    for (const section of sections) expect(section.hasAttribute('data-group-nav')).toBe(false)
  })

  it('DR-6 a bot whose file is missing is a nav row inside its missing group', async () => {
    store.sessions = [botRow('g1', 'ghost'), botRow('g2', 'ghost')]
    const onOpen = vi.fn()
    await mount({ drill: drillAt(null, onOpen), bots: botsCaps(registryOf()) })

    const group = container.querySelector('[data-bot-missing-group="ghost"]')
    expect(group).not.toBeNull()
    expect(group!.contains(navRow('bot:ghost'))).toBe(true)
    expect(navCount('bot:ghost')).toBe('2')
    expect(sessionRows()).toHaveLength(0)
    await click(navRow('bot:ghost').querySelector('button')!)
    expect(onOpen.mock.calls).toEqual([['bot:ghost', 'ghost']])
  })

  it('DR-6 while the registry is pending a bot is a nav row labelled by its name', async () => {
    store.sessions = [botRow('b1', 'scout')]
    const onOpen = vi.fn()
    await mount({ drill: drillAt(null, onOpen), bots: botsCaps(pendingRegistry) })

    expect(container.querySelector('[data-bot-group-pending]')!.contains(navRow('bot:scout'))).toBe(
      true
    )
    expect(navRow('bot:scout').textContent).toContain('scout')
    expect(navCount('bot:scout')).toBe('1')
    expect(sessionRows()).toHaveLength(0)
    await click(navRow('bot:scout').querySelector('button')!)
    expect(onOpen.mock.calls).toEqual([['bot:scout', 'scout']])
  })

  it('DR-7 the top level fetches no previews and scans no knowledge base', async () => {
    store.sessions = baseSessions()
    const projectKnowledge = knowledgeAdapter()
    await mount({
      drill: drillAt(null),
      bots: botsCaps(
        registryOf({ bots: [{ ...bot('scout', 'Scout'), knowledgeBundle: 'bots/k1' }] })
      ),
      projectKnowledge
    })
    expect(api.list).not.toHaveBeenCalled()
    expect(projectKnowledge.list).not.toHaveBeenCalled()
    expect(container.querySelector('[data-project-knowledge]')).toBeNull()
    expect(container.querySelector('[data-bot-knowledge]')).toBeNull()
  })

  it('DR-8 a context menu on a project nav row still opens the group menu', async () => {
    store.sessions = baseSessions()
    const onNewChat = vi.fn()
    picks = ['new-chat']
    await mount({ drill: drillAt(null), onNewChat })
    await rightClick(navRow('p1'))
    expect(menus).toHaveLength(1)
    expect(menus[0].map((item) => item.id)).toEqual(['new-chat', 'edit-project'])
    expect(onNewChat.mock.calls).toEqual([['p1']])
  })
})

// ─── 进了某一组 ─────────────────────────────────────

describe('drill inside a group: the page', () => {
  it('DR-10 only that group is drawn: its rows first, the toolbar last, without fetching previews', async () => {
    store.sessions = baseSessions()
    await mount({ drill: drillAt('p1'), bots: botsCaps(SCOUT) })

    expect(container.querySelectorAll('[data-scope-list]')).toHaveLength(1)
    expect(scopeList()!.getAttribute('data-scope-list')).toBe('p1')
    expect(container.querySelector('[data-group-nav]')).toBeNull()
    expect(container.querySelector('[data-group="section"]')).toBeNull()
    expect(container.querySelector('[data-group]')).toBeNull()
    expect(rowIds()).toEqual(['a1', 'a2'])
    // 第一行就是会话，不再有「新对话」那一行；新对话在末尾的工具栏里
    expect(scopeList()!.firstElementChild).toBe(rowEl('a1'))
    expect(scopeList()!.lastElementChild).toBe(toolbar())
    expect(toolbar()!.contains(newChatRow())).toBe(true)
    expect(newChatRow()!.getAttribute('aria-label')).toBe(S.newChat)
    expect(container.querySelectorAll('[data-scope-new-chat]')).toHaveLength(1)
    expect(api.list).not.toHaveBeenCalled()
  })

  it('DR-11 the new-chat button of a project starts a chat in that project', async () => {
    store.sessions = baseSessions()
    const onNewChat = vi.fn()
    await mount({ drill: drillAt('p1'), onNewChat })
    await click(newChatRow()!)
    expect(onNewChat.mock.calls).toEqual([['p1']])
  })

  it('DR-11 the new-chat button of the chats group starts a temporary chat', async () => {
    store.sessions = baseSessions()
    const onNewChat = vi.fn()
    await mount({ drill: drillAt(TEMP_GROUP_KEY), bots: botsCaps(SCOUT), onNewChat })
    expect(rowIds()).toEqual(['t1'])
    await click(newChatRow()!)
    expect(onNewChat.mock.calls).toEqual([[null]])
  })

  it('DR-12 the new-chat button of a bot opens the location picker first', async () => {
    store.sessions = baseSessions()
    const caps = botsCaps(SCOUT)
    const adapter = caps.adapter as FakeAdapter
    const onNewChat = vi.fn()
    await mount({ drill: drillAt('bot:scout'), bots: caps, onNewChat })
    expect(rowIds()).toEqual(['b1'])

    // 关掉菜单：什么都不建
    await click(newChatRow()!)
    expect(menus).toHaveLength(1)
    const where = menus[0].find((item) => item.id === 'where')
    expect(where).toBeDefined()
    expect(where!.enabled).toBe(false)
    expect(menus[0].some((item) => item.id === 'temp')).toBe(true)
    expect(adapter.newSession).not.toHaveBeenCalled()

    picks = ['temp']
    await click(newChatRow()!)
    expect(adapter.newSession.mock.calls).toEqual([['scout', { temp: true }]])
    expect(onNewChat).not.toHaveBeenCalled()
  })

  it('DR-13 a bot scope while the registry is pending: no new-chat button, the sessions are listed', async () => {
    store.sessions = baseSessions()
    await mount({ drill: drillAt('bot:scout'), bots: botsCaps(pendingRegistry) })
    expect(newChatRow()).toBeNull()
    expect(rowIds()).toEqual(['b1'])
    expect(emptyHint()).toBeNull()
  })

  it('DR-13 a bot scope whose file is missing: no new-chat button, the sessions are listed', async () => {
    store.sessions = [botRow('g1', 'ghost')]
    await mount({ drill: drillAt('bot:ghost'), bots: botsCaps(SCOUT) })
    expect(newChatRow()).toBeNull()
    expect(rowIds()).toEqual(['g1'])
    expect(emptyHint()).toBeNull()
  })

  it('DR-14a a project scope shows its knowledge folder above the sessions and toolbar', async () => {
    store.sessions = baseSessions()
    const projectKnowledge = knowledgeAdapter()
    await mount({ drill: drillAt('p1'), projectKnowledge })
    const folder = container.querySelector('[data-project-knowledge="p1"]')
    expect(folder).not.toBeNull()
    expect(scopeList()!.firstElementChild).toBe(knowledgeBox())
    expect(scopeList()!.contains(folder)).toBe(true)
    expect(knowledgeBox()!.contains(folder)).toBe(true)
    expect(before(folder!, rowEl('a1'))).toBe(true)
    expect(before(folder!, toolbar()!)).toBe(true)
    expect(container.querySelector('[data-bot-knowledge]')).toBeNull()
  })

  it('DR-14b a bot scope shows the bot file and bot knowledge folder above the sessions and toolbar', async () => {
    store.sessions = baseSessions()
    const projectKnowledge = knowledgeAdapter()
    const caps = botsCaps(
      registryOf({ bots: [{ ...bot('scout', 'Scout'), knowledgeBundle: 'bots/k1' }] })
    )
    const adapter = caps.adapter as FakeAdapter
    await mount({
      drill: drillAt('bot:scout'),
      bots: caps,
      projectKnowledge
    })
    const fileRow = container.querySelector<HTMLElement>('[data-bot-file="scout"]')
    const folder = container.querySelector('[data-bot-knowledge="scout"]')
    expect(fileRow).not.toBeNull()
    expect(folder).not.toBeNull()
    expect(scopeList()!.firstElementChild).toBe(knowledgeBox())
    expect(knowledgeBox()!.contains(fileRow)).toBe(true)
    expect(knowledgeBox()!.contains(folder)).toBe(true)
    expect(before(fileRow!, folder!)).toBe(true)
    expect(before(folder!, rowEl('b1'))).toBe(true)
    expect(before(rowEl('b1'), toolbar()!)).toBe(true)
    expect(container.querySelector('[data-project-knowledge]')).toBeNull()
    await click(fileRow!)
    expect((adapter.open as Mock).mock.calls).toEqual([['scout.md', 'Scout']])
  })

  it('DR-14c a bot without a base still shows its bot file above sessions; chats and hosts without knowledge show neither', async () => {
    store.sessions = baseSessions()
    const projectKnowledge = knowledgeAdapter()
    await mount({ drill: drillAt('bot:scout'), bots: botsCaps(SCOUT), projectKnowledge })
    const fileRow = container.querySelector<HTMLElement>('[data-bot-file="scout"]')
    expect(fileRow).not.toBeNull()
    expect(knowledgeBox()!.contains(fileRow)).toBe(true)
    expect(before(fileRow!, rowEl('b1'))).toBe(true)
    expect(container.querySelector('[data-bot-knowledge]')).toBeNull()

    await rerender({ drill: drillAt(TEMP_GROUP_KEY) })
    expect(scopeList()!.getAttribute('data-scope-list')).toBe(TEMP_GROUP_KEY)
    expect(container.querySelector('[data-project-knowledge]')).toBeNull()
    expect(container.querySelector('[data-bot-knowledge]')).toBeNull()
    expect(container.querySelector('[data-bot-file]')).toBeNull()
    expect(knowledgeBox()).toBeNull()

    await rerender({ drill: drillAt('p1'), projectKnowledge: undefined })
    expect(rowIds()).toEqual(['a1', 'a2'])
    expect(container.querySelector('[data-project-knowledge]')).toBeNull()
    expect(knowledgeBox()).toBeNull()
  })

  it('DR-14d an empty project or bot scope still shows knowledge and bot file above the empty hint', async () => {
    store.sessions = []
    const projectKnowledge = knowledgeAdapter()
    await mount({ drill: drillAt('p1'), projectKnowledge })
    expect(emptyHint()!.textContent).toBe(en.mobile.scopeEmpty)
    const projectFolder = container.querySelector('[data-project-knowledge="p1"]')
    expect(projectFolder).not.toBeNull()
    expect(scopeList()!.firstElementChild).toBe(knowledgeBox())
    expect(before(projectFolder!, emptyHint()!)).toBe(true)

    await rerender({
      drill: drillAt('bot:scout'),
      bots: botsCaps(
        registryOf({ bots: [{ ...bot('scout', 'Scout'), knowledgeBundle: 'bots/k1' }] })
      )
    })
    expect(emptyHint()!.textContent).toBe(en.mobile.scopeEmpty)
    const fileWithBase = container.querySelector('[data-bot-file="scout"]')
    const botFolder = container.querySelector('[data-bot-knowledge="scout"]')
    expect(fileWithBase).not.toBeNull()
    expect(botFolder).not.toBeNull()
    expect(before(fileWithBase!, botFolder!)).toBe(true)
    expect(before(botFolder!, emptyHint()!)).toBe(true)

    await rerender({ drill: drillAt('bot:scout'), bots: botsCaps(SCOUT) })
    expect(emptyHint()!.textContent).toBe(en.mobile.scopeEmpty)
    const fileWithoutBase = container.querySelector('[data-bot-file="scout"]')
    expect(fileWithoutBase).not.toBeNull()
    expect(container.querySelector('[data-bot-knowledge]')).toBeNull()
    expect(before(fileWithoutBase!, emptyHint()!)).toBe(true)
  })

  it('DR-14e a filter-empty project or bot scope keeps knowledge and bot file above the empty hint', async () => {
    store.sessions = [row('a1'), botRow('b1', 'scout')]
    const projectKnowledge = knowledgeAdapter()
    await mount({
      drill: drillAt('p1'),
      bots: botsCaps(
        registryOf({ bots: [{ ...bot('scout', 'Scout'), knowledgeBundle: 'bots/k1' }] })
      ),
      projectKnowledge
    })
    await click(filterButton())
    expect(emptyHint()!.textContent).toBe(en.mobile.filterEmpty)
    const projectFolder = container.querySelector('[data-project-knowledge="p1"]')
    expect(projectFolder).not.toBeNull()
    expect(before(projectFolder!, emptyHint()!)).toBe(true)

    await rerender({ drill: drillAt('bot:scout') })
    await click(filterButton())
    expect(emptyHint()!.textContent).toBe(en.mobile.filterEmpty)
    const fileRow = container.querySelector('[data-bot-file="scout"]')
    const botFolder = container.querySelector('[data-bot-knowledge="scout"]')
    expect(fileRow).not.toBeNull()
    expect(botFolder).not.toBeNull()
    expect(before(fileRow!, botFolder!)).toBe(true)
    expect(before(botFolder!, emptyHint()!)).toBe(true)
  })

  it('DR-14f an archived bot scope shows scopeGone with no knowledge or bot file', async () => {
    store.sessions = [botRow('o1', 'old')]
    const projectKnowledge = knowledgeAdapter()
    const archivedRegistry = registryOf({
      bots: [{ ...bot('scout', 'Scout'), knowledgeBundle: 'bots/k1' }],
      archived: ['old']
    })

    await mount({
      drill: drillAt('bot:old'),
      bots: botsCaps(archivedRegistry),
      projectKnowledge
    })
    expect(emptyHint()!.textContent).toBe(en.mobile.scopeGone)
    expect(knowledgeBox()).toBeNull()
    expect(container.querySelector('[data-bot-file]')).toBeNull()
    expect(container.querySelector('[data-bot-knowledge]')).toBeNull()
    expect(projectKnowledge.list).not.toHaveBeenCalled()
  })

  it('DR-14f a missing bot scope lists its sessions with no knowledge or bot file', async () => {
    store.sessions = [botRow('g1', 'ghost')]
    const projectKnowledge = knowledgeAdapter()

    await mount({
      drill: drillAt('bot:ghost'),
      bots: botsCaps(
        registryOf({ bots: [{ ...bot('scout', 'Scout'), knowledgeBundle: 'bots/k1' }] })
      ),
      projectKnowledge
    })
    expect(rowIds()).toEqual(['g1'])
    expect(knowledgeBox()).toBeNull()
    expect(container.querySelector('[data-bot-file]')).toBeNull()
    expect(container.querySelector('[data-bot-knowledge]')).toBeNull()
    expect(projectKnowledge.list).not.toHaveBeenCalled()
  })

  it('DR-14f a bot scope while the registry is pending lists its sessions with no knowledge or bot file', async () => {
    store.sessions = [botRow('b1', 'scout')]
    const projectKnowledge = knowledgeAdapter()

    await mount({
      drill: drillAt('bot:scout'),
      bots: botsCaps(pendingRegistry),
      projectKnowledge
    })
    expect(rowIds()).toEqual(['b1'])
    expect(knowledgeBox()).toBeNull()
    expect(container.querySelector('[data-bot-file]')).toBeNull()
    expect(container.querySelector('[data-bot-knowledge]')).toBeNull()
    expect(projectKnowledge.list).not.toHaveBeenCalled()
  })
})

describe('drill inside a group: rows', () => {
  it.each<[string, string, string[]]>([
    ['project', 'p1', ['a1', 'a2']],
    ['bot', 'bot:scout', ['b1']],
    ['chats', TEMP_GROUP_KEY, ['t1']]
  ])(
    'DR-15 every row in a %s scope is a standard single-line row without fetching previews',
    async (_label, scope, expectedIds) => {
      store.sessions = baseSessions()
      await mount({ drill: drillAt(scope), bots: botsCaps(SCOUT) })
      expect(rowIds()).toEqual(expectedIds)
      for (const el of sessionRows()) {
        expect(el.querySelector('[data-session-detail]')).toBeNull()
        expect(el.querySelector('[data-session-time]')).toBeNull()
        expect(el.querySelector('[data-session-preview]')).toBeNull()
        expect(el.querySelector('[data-row-dot]')).toBeNull()
        expect(el.querySelector('svg')).not.toBeNull()
      }
      expect(api.list).not.toHaveBeenCalled()
    }
  )

  it('DR-16-row standard single-line rows in a scope keep their regular status marks without fetching previews', async () => {
    store.sessions = [
      row('s-agent'),
      row('s-resident'),
      row('s-asks'),
      row('s-interrupted'),
      row('s-goal', { settings: { goalManagerOf: 'worker-1' } }),
      row('s-trigger', { settings: { triggerRun: true } })
    ]
    store.streaming = { 's-agent': true }
    store.bgKinds = { 's-resident': 'resident' }
    store.pending = { 's-asks': 2 }
    store.interrupted = { 's-interrupted': true }
    await mount({ drill: drillAt('p1') })

    expect(rowEl('s-agent').getAttribute('data-run')).toBe('agent')
    expect(rowEl('s-agent').hasAttribute('data-running')).toBe(true)

    expect(rowEl('s-resident').getAttribute('data-run')).toBe('resident')
    expect(rowEl('s-resident').hasAttribute('data-running')).toBe(true)

    const asksMark = rowEl('s-asks').querySelector('[data-pending-asks="2"]')
    expect(asksMark).not.toBeNull()
    expect(asksMark!.closest('[data-row-dot]')).toBeNull()
    expect(rowEl('s-asks').querySelector('[data-session-preview]')).toBeNull()

    expect(rowEl('s-interrupted').querySelector('[data-interrupted]')).not.toBeNull()
    expect(rowEl('s-goal').querySelector('[data-goal-mark="manager"]')).not.toBeNull()
    expect(rowEl('s-trigger').hasAttribute('data-trigger-run')).toBe(true)

    expect(api.list).not.toHaveBeenCalled()
  })

  it('DR-21 zero preview fetches inside a group on mount and across state changes', async () => {
    store.sessions = [...baseSessions(), row('c1', { parentId: 'a1', createdAt: 2 })]
    await mount({ drill: drillAt('p1'), bots: botsCaps(SCOUT) })
    expect(api.list).not.toHaveBeenCalled()

    store.sessions = [...store.sessions]
    await rerender()
    expect(api.list).not.toHaveBeenCalled()

    const mutations: Array<() => void> = [
      () => {
        store.sessions = store.sessions.map((s) => (s.id === 'a2' ? { ...s, lastActiveAt: 99 } : s))
      },
      () => {
        store.streaming = { a2: true }
      },
      () => {
        store.unread = { a2: { since: 5 } as SessionUnread }
      },
      () => {
        store.pending = { a2: 1 }
      },
      () => {
        store.sessionPendingInputs = {
          a2: [{ id: 'q1', toolName: 'ask', createdAt: 1, kind: 'choice', question: 'Continue?' }]
        }
      }
    ]
    for (const mutate of mutations) {
      mutate()
      await rerender()
      expect(api.list).not.toHaveBeenCalled()
    }
  })

  it('DR-22 / DR-23 30 sessions: 30 rows, no view-more, and zero preview fetches', async () => {
    store.sessions = many(30)
    await mount({ drill: drillAt('p1') })
    expect(sessionRows()).toHaveLength(30)
    expect(viewMore()).toBeNull()
    expect(api.list).not.toHaveBeenCalled()
  })

  it('DR-22 / DR-23 31 sessions: 30 rows then view-more shows the last one, with zero preview fetches', async () => {
    store.sessions = many(31)
    await mount({ drill: drillAt('p1') })
    expect(sessionRows()).toHaveLength(30)
    expect(viewMore()!.textContent).toBe(`${S.viewMore}1`)
    expect(api.list).not.toHaveBeenCalled()

    await click(viewMore()!)
    expect(sessionRows()).toHaveLength(31)
    expect(viewMore()).toBeNull()
    expect(api.list).not.toHaveBeenCalled()
  })

  it('DR-22 / DR-23 65 sessions: view-more adds 30 and leaves 5, with zero preview fetches', async () => {
    store.sessions = many(65)
    await mount({ drill: drillAt('p1') })
    expect(sessionRows()).toHaveLength(30)
    expect(viewMore()!.textContent).toBe(`${S.viewMore}35`)
    expect(api.list).not.toHaveBeenCalled()

    await click(viewMore()!)
    expect(sessionRows()).toHaveLength(60)
    expect(viewMore()!.textContent).toBe(`${S.viewMore}5`)
    expect(api.list).not.toHaveBeenCalled()

    await click(viewMore()!)
    expect(sessionRows()).toHaveLength(65)
    expect(viewMore()).toBeNull()
    expect(api.list).not.toHaveBeenCalled()
  })

  it('DR-24 unread markers in a scope follow standard single-line priority without a dot column', async () => {
    store.sessions = [row('s1'), row('s2')]
    store.unread = { s1: { since: 1 } as SessionUnread }
    await mount({ drill: drillAt('p1') })
    expect(rowEl('s1').querySelector('[data-row-dot]')).toBeNull()
    const dot = rowEl('s1').querySelector('[data-unread]')
    expect(dot).not.toBeNull()
    expect(dot!.getAttribute('data-unread')).toBe('')
    expect(rowEl('s2').querySelector('[data-unread]')).toBeNull()

    store.unread = { s1: { since: 1, failed: true } as SessionUnread }
    await rerender()
    expect(rowEl('s1').querySelector('[data-unread]')!.getAttribute('data-unread')).toBe('failed')

    // streaming (run='agent') suppresses unread dot
    store.streaming = { s1: true }
    await rerender()
    expect(rowEl('s1').getAttribute('data-run')).toBe('agent')
    expect(rowEl('s1').querySelector('[data-unread]')).toBeNull()

    // pending > 0 suppresses unread dot
    store.streaming = {}
    store.pending = { s1: 1 }
    await rerender()
    expect(rowEl('s1').querySelector('[data-unread]')).toBeNull()

    // resident bg task keeps unread dot
    store.pending = {}
    store.bgKinds = { s1: 'resident' }
    await rerender()
    expect(rowEl('s1').getAttribute('data-run')).toBe('resident')
    expect(rowEl('s1').querySelector('[data-unread]')!.getAttribute('data-unread')).toBe('failed')
  })

  it('DR-25 sub-sessions fold and expand under their parent as standard single-line rows without fetching previews', async () => {
    store.sessions = [row('a1'), row('c1', { parentId: 'a1', createdAt: 2 })]
    const onSelect = vi.fn()
    await mount({ drill: drillAt('p1'), onSelect })

    const parent = rowEl('a1')
    const toggle = parent.querySelector<HTMLElement>('[data-subs-toggle]')
    expect(toggle).not.toBeNull()
    expect(parent.firstElementChild).toBe(toggle)
    expect(parent.getAttribute('data-subs')).toBe('collapsed')
    expect(parent.getAttribute('data-sub-count')).toBe('1')
    expect(api.list).not.toHaveBeenCalled()

    await click(toggle!)
    expect(onSelect).not.toHaveBeenCalled()
    expect(rowEl('a1').getAttribute('data-subs')).toBe('expanded')
    const child = rowEl('c1')
    expect(child.hasAttribute('data-sub')).toBe(true)
    expect(child.querySelector('[data-session-detail]')).toBeNull()
    expect(child.querySelector('[data-session-time]')).toBeNull()
    expect(child.querySelector('[data-session-preview]')).toBeNull()
    expect(child.querySelector('[data-row-dot]')).toBeNull()
    expect(child.querySelector('svg')).not.toBeNull()
    expect(api.list).not.toHaveBeenCalled()

    await click(child)
    expect(onSelect.mock.calls).toEqual([['c1']])
  })

  it('DR-26 bot rows keep their location semantics (temp, project, archived, gone); bot sub-sessions and project rows have none', async () => {
    store.sessions = [
      botRow('b1', 'scout'),
      botRow('b2', 'scout', { workProject: 'p1' }),
      botRow('b3', 'scout', { workProject: 'p-arch' }),
      botRow('b4', 'scout', { workProject: 'p-gone' }),
      temp('bc1', { parentId: 'b1', createdAt: 2 }),
      row('a1')
    ]
    await mount({
      drill: drillAt('bot:scout'),
      bots: { ...botsCaps(SCOUT), archivedProjects: [{ id: 'p-arch', name: 'Archived Proj' }] }
    })
    const location = (id: string): string | null =>
      rowEl(id).querySelector('[data-session-location]')?.textContent ?? null
    expect(location('b1')).toBe(S.botTempLocation)
    expect(location('b2')).toBe('Proj')
    expect(location('b3')).toBe('Archived Proj')
    expect(location('b4')).toBe(S.botProjectGone)

    await click(rowEl('b1').querySelector('[data-subs-toggle]')!)
    expect(rowEl('bc1').querySelector('[data-session-location]')).toBeNull()

    await rerender({ drill: drillAt('p1') })
    expect(rowIds()).toEqual(['a1'])
    expect(rowEl('a1').querySelector('[data-session-location]')).toBeNull()
  })

  it('DR-27 a row click selects through onSelect', async () => {
    store.sessions = baseSessions()
    const onSelect = vi.fn()
    const setActive = vi.fn()
    store.setActiveSessionId = setActive
    await mount({ drill: drillAt('p1'), onSelect })
    await click(rowEl('a2'))
    expect(onSelect.mock.calls).toEqual([['a2']])
    expect(setActive).not.toHaveBeenCalled()
  })

  it('DR-27 without onSelect a row click selects through the store', async () => {
    store.sessions = baseSessions()
    const setActive = vi.fn()
    store.setActiveSessionId = setActive
    await mount({ drill: drillAt('p1') })
    await click(rowEl('a2'))
    expect(setActive.mock.calls).toEqual([['a2']])
  })

  it('DR-27 a context menu on a row opens the session menu', async () => {
    store.sessions = baseSessions()
    await mount({ drill: drillAt('p1') })
    await rightClick(rowEl('a1'))
    expect(menus).toHaveLength(1)
    const ids = menus[0].map((item) => item.id)
    expect(ids).toContain('export-session')
    expect(ids).toContain('delete-session')
  })
})

describe('drill inside a group: empty and gone', () => {
  it('DR-28 a project with no sessions: the empty hint and the new-chat button', async () => {
    store.sessions = [temp('t1')]
    await mount({ drill: drillAt('p1') })
    expect(emptyHint()!.textContent).toBe(en.mobile.scopeEmpty)
    expect(newChatRow()).not.toBeNull()
    expect(sessionRows()).toHaveLength(0)
  })

  it('DR-28 the chats group with no sessions: the empty hint and the new-chat button', async () => {
    store.sessions = [row('a1')]
    await mount({ drill: drillAt(TEMP_GROUP_KEY) })
    expect(emptyHint()!.textContent).toBe(en.mobile.scopeEmpty)
    expect(newChatRow()).not.toBeNull()
    expect(sessionRows()).toHaveLength(0)
  })

  it('DR-28 a bot with no sessions: the empty hint and the new-chat button', async () => {
    await mount({ drill: drillAt('bot:scout'), bots: botsCaps(SCOUT) })
    expect(emptyHint()!.textContent).toBe(en.mobile.scopeEmpty)
    expect(newChatRow()).not.toBeNull()
  })

  it('DR-29 a project that is gone: the gone hint, no new-chat button, no knowledge folder', async () => {
    store.sessions = baseSessions()
    const projectKnowledge = knowledgeAdapter()
    await mount({ drill: drillAt('deleted-project-id'), projectKnowledge })
    expect(scopeList()!.getAttribute('data-scope-list')).toBe('deleted-project-id')
    expect(emptyHint()!.textContent).toBe(en.mobile.scopeGone)
    expect(newChatRow()).toBeNull()
    expect(container.querySelector('[data-project-knowledge]')).toBeNull()
    expect(sessionRows()).toHaveLength(0)
    expect(projectKnowledge.list).not.toHaveBeenCalled()
  })

  it('DR-29 a key from the object prototype is not a project', async () => {
    store.sessions = baseSessions()
    await mount({ drill: drillAt('toString') })
    expect(emptyHint()!.textContent).toBe(en.mobile.scopeGone)
    expect(newChatRow()).toBeNull()
  })

  it('DR-30 a bot that does not exist and has no sessions is gone', async () => {
    store.sessions = baseSessions()
    await mount({ drill: drillAt('bot:nobody'), bots: botsCaps(SCOUT) })
    expect(emptyHint()!.textContent).toBe(en.mobile.scopeGone)
    expect(newChatRow()).toBeNull()
    expect(sessionRows()).toHaveLength(0)
  })

  it('DR-30 while the registry is pending an unknown bot reads as empty, not gone', async () => {
    store.sessions = baseSessions()
    await mount({ drill: drillAt('bot:nobody'), bots: botsCaps(pendingRegistry) })
    expect(emptyHint()!.textContent).toBe(en.mobile.scopeEmpty)
    expect(newChatRow()).toBeNull()
  })

  it('DR-30 a bot whose file is missing but which still has sessions lists them', async () => {
    store.sessions = [botRow('g1', 'ghost'), botRow('g2', 'ghost')]
    await mount({ drill: drillAt('bot:ghost'), bots: botsCaps(SCOUT) })
    expect(rowIds()).toEqual(['g1', 'g2'])
    expect(emptyHint()).toBeNull()
  })

  it('DR-31 an archived bot has no nav row and its group lists nothing', async () => {
    store.sessions = [botRow('o1', 'old'), botRow('o2', 'old'), row('a1')]
    const registry = registryOf({ bots: [bot('scout', 'Scout')], archived: ['old'] })
    await mount({ drill: drillAt(null), bots: botsCaps(registry) })
    expect(navKeys()).toEqual(['bot:scout', 'p1', TEMP_GROUP_KEY])
    expect(container.querySelector('[data-bot-missing-group]')).toBeNull()

    await rerender({ drill: drillAt('bot:old') })
    expect(scopeList()!.getAttribute('data-scope-list')).toBe('bot:old')
    expect(sessionRows()).toHaveLength(0)
    expect(emptyHint()!.textContent).toBe(en.mobile.scopeGone)
    expect(newChatRow()).toBeNull()
    expect(api.list).not.toHaveBeenCalled()
  })

  it('DR-32 leaving a group brings the nav rows back', async () => {
    store.sessions = baseSessions()
    await mount({ drill: drillAt('p1'), bots: botsCaps(SCOUT) })
    expect(scopeList()).not.toBeNull()
    expect(navKeys()).toEqual([])

    await rerender({ drill: drillAt(null) })
    expect(scopeList()).toBeNull()
    expect(navKeys()).toEqual(['bot:scout', 'p1', TEMP_GROUP_KEY])
    expect(sessionRows()).toHaveLength(0)
  })
})

// ─── 桌面（不传 drill） ─────────────────────────────────────

describe('without drill (desktop)', () => {
  it('DR-40 the tree is unchanged: no nav rows, no detail rows, no preview fetches', async () => {
    store.sessions = baseSessions()
    await mount({ bots: botsCaps(SCOUT) })

    expect(container.querySelector('[data-group-nav]')).toBeNull()
    expect(container.querySelector('[data-group-count]')).toBeNull()
    expect(scopeList()).toBeNull()
    expect(container.querySelector('[data-session-detail]')).toBeNull()
    expect(container.querySelector('[data-session-time]')).toBeNull()
    expect(container.querySelector('[data-sidebar-section="temp-nav"]')).toBeNull()
    expect(container.querySelector('[data-row-dot]')).toBeNull()
    expect(container.querySelector('.sb-card')).toBeNull()
    expect(container.querySelector('[data-nav-card]')).toBeNull()
    expect(container.querySelector('[data-scope-toolbar]')).toBeNull()
    expect(container.querySelector('[data-search-results]')).toBeNull()
    expect(
      container.querySelector('[data-sidebar-section="bots"]')!.classList.contains('sb-card')
    ).toBe(false)
    expect(rowIds()).toEqual(expect.arrayContaining(['a1', 'a2', 't1', 'b1']))
    expect(api.list).not.toHaveBeenCalled()

    const tempHeader = container.querySelector<HTMLElement>('[data-group="temp"]')!
    expect(tempHeader.classList.contains('sb-section')).toBe(true)
    expect(tempHeader.querySelector('[data-group-add]')).not.toBeNull()
  })

  it('DR-40 an expanded project shows 8 rows before view-more', async () => {
    store.sessions = many(10)
    await mount()
    expect(sessionRows()).toHaveLength(8)
    expect(viewMore()!.textContent).toBe(`${S.viewMore}2`)
    expect(api.list).not.toHaveBeenCalled()
  })
})

// ─── 第二版：工具栏、菜单、只看未读、问题、卡片、搜索 ─────────────────────────────────────

/** 一份菜单的各项（分隔线记成它的 type） */
const menuIds = (items: ContextMenuItem[]): string[] =>
  items.map((item) => item.id ?? item.type ?? '?')
const scopeMenu = (root: ParentNode): HTMLElement | null =>
  root.querySelector<HTMLElement>('[data-scope-menu]')
/** 结果 / 列表里各行的标题（按画出来的次序） */
const rowTitles = (): string[] =>
  sessionRows().map((r) => r.querySelector('span.truncate')?.textContent ?? '?')
const rowByTitle = (title: string): HTMLElement => {
  const found = sessionRows().find((r) => r.querySelector('span.truncate')?.textContent === title)
  if (!found) throw new Error(`no row titled ${title}`)
  return found
}
const locationOfRow = (el: Element): string | null =>
  el.querySelector('[data-session-location]')?.textContent ?? null

describe('drill inside a group: the toolbar', () => {
  it('DR-41 without toolbarSlot the toolbar is drawn at the end of the list, with its three parts', async () => {
    store.sessions = baseSessions()
    await mount({ drill: drillAt('p1') })
    expect(scopeList()!.lastElementChild).toBe(toolbar())
    expect(toolbar()!.querySelector('[data-scope-filter]')).not.toBeNull()
    expect(toolbar()!.querySelector('[data-scope-count]')).not.toBeNull()
    expect(toolbar()!.querySelector('[data-scope-new-chat]')).not.toBeNull()
    expect(filterButton().getAttribute('aria-label')).toBe(en.mobile.filterUnread)
  })

  it('DR-41 with a toolbarSlot element the toolbar is drawn into it, not into the list', async () => {
    store.sessions = baseSessions()
    const bar = slot()
    const onNewChat = vi.fn()
    await mount({ drill: { ...drillAt('p1'), toolbarSlot: bar }, onNewChat })
    expect(toolbar()).toBeNull()
    expect(toolbar(bar)).not.toBeNull()
    expect(document.querySelectorAll('[data-scope-toolbar]')).toHaveLength(1)
    expect(countText(bar)).toBe('2 chats')
    expect(rowIds()).toEqual(['a1', 'a2'])

    // 画在列表之外，点了照样是这一组的新对话
    await click(bar.querySelector('[data-scope-new-chat]')!)
    expect(onNewChat.mock.calls).toEqual([['p1']])
  })

  it('DR-41 with toolbarSlot null the toolbar is not drawn at all', async () => {
    store.sessions = baseSessions()
    await mount({ drill: { ...drillAt('p1'), toolbarSlot: null } })
    expect(document.querySelector('[data-scope-toolbar]')).toBeNull()
    expect(document.querySelector('[data-scope-new-chat]')).toBeNull()
    expect(rowIds()).toEqual(['a1', 'a2'])
  })

  it('DR-41 the top level draws no toolbar, slot or not', async () => {
    store.sessions = baseSessions()
    const bar = slot()
    await mount({ drill: { ...drillAt(null), toolbarSlot: bar, menuSlot: slot() } })
    expect(document.querySelector('[data-scope-toolbar]')).toBeNull()
    expect(document.querySelector('[data-scope-menu]')).toBeNull()
  })

  it('DR-41 a group with no way to start a chat has a toolbar without the new-chat button', async () => {
    store.sessions = [botRow('g1', 'ghost')]
    await mount({ drill: drillAt('bot:ghost'), bots: botsCaps(SCOUT) })
    expect(toolbar()).not.toBeNull()
    expect(newChatRow()).toBeNull()
    expect(countText()).toBe('1 chat')
  })

  it.each<[string, () => void, string]>([
    [
      'four chats, one unread',
      () => {
        store.sessions = [row('s1'), row('s2'), row('s3'), row('s4')]
        store.unread = { s2: { since: 1 } as SessionUnread }
      },
      '4 chats · 1 unread'
    ],
    [
      'one chat, nothing unread',
      () => {
        store.sessions = [row('s1')]
      },
      '1 chat'
    ],
    [
      'no chats',
      () => {
        store.sessions = [temp('t1')]
      },
      '0 chats'
    ],
    [
      'a pending ask counts as unread',
      () => {
        store.sessions = [row('s1'), row('s2'), row('s3')]
        store.unread = { s1: { since: 1 } as SessionUnread }
        store.pending = { s2: 1 }
      },
      '3 chats · 2 unread'
    ],
    [
      'a chat that is unread and has an ask counts once',
      () => {
        store.sessions = [row('s1'), row('s2')]
        store.unread = { s1: { since: 1 } as SessionUnread }
        store.pending = { s1: 2 }
      },
      '2 chats · 1 unread'
    ],
    [
      'unread chats of other groups are not counted',
      () => {
        store.sessions = [row('s1'), temp('t1')]
        store.unread = { t1: { since: 1 } as SessionUnread }
      },
      '1 chat'
    ]
  ])('DR-43 the count text: %s', async (_label, arrange, expected) => {
    arrange()
    await mount({ drill: drillAt('p1') })
    expect(countText()).toBe(expected)
  })

  it('DR-43 sub-sessions are not counted', async () => {
    store.sessions = [row('a1'), row('c1', { parentId: 'a1', createdAt: 2 })]
    await mount({ drill: drillAt('p1') })
    expect(countText()).toBe('1 chat')
  })
})

describe('drill inside a group: the group menu', () => {
  it('DR-42 a project: the menu button in the slot opens the group menu', async () => {
    store.sessions = baseSessions()
    const top = slot()
    const onEditProject = vi.fn()
    picks = ['edit-project']
    await mount({ drill: { ...drillAt('p1'), menuSlot: top }, onEditProject })
    expect(scopeMenu(container)).toBeNull()
    expect(scopeMenu(top)).not.toBeNull()
    expect(scopeMenu(top)!.getAttribute('aria-label')).toBe(S.moreActions)

    await click(scopeMenu(top)!)
    expect(menus).toHaveLength(1)
    expect(menuIds(menus[0])).toEqual(['new-chat', 'edit-project'])
    expect(onEditProject.mock.calls).toEqual([['p1']])
  })

  it('DR-42 the chats group: the same menu as a long press on its nav row', async () => {
    store.sessions = baseSessions()
    const top = slot()
    const onNewChat = vi.fn()
    picks = ['new-chat']
    await mount({ drill: { ...drillAt(TEMP_GROUP_KEY), menuSlot: top }, onNewChat })
    await click(scopeMenu(top)!)
    expect(menuIds(menus[0])).toEqual(['new-chat'])
    expect(onNewChat.mock.calls).toEqual([[null]])
  })

  it('DR-42 a bot: the bot menu', async () => {
    store.sessions = baseSessions()
    const top = slot()
    const caps = botsCaps(SCOUT)
    const adapter = caps.adapter as FakeAdapter
    picks = ['archive-bot']
    await mount({ drill: { ...drillAt('bot:scout'), menuSlot: top }, bots: caps })
    await click(scopeMenu(top)!)
    expect(menuIds(menus[0])).toEqual(['new-bot-chat', 'separator', 'archive-bot'])
    expect(adapter.archive).toHaveBeenCalledTimes(1)
    expect((adapter.archive as Mock).mock.calls[0][0]).toMatchObject({ name: 'scout' })
  })

  it('DR-42 a bot whose file is missing: the menu that deletes its sessions', async () => {
    store.sessions = [botRow('g1', 'ghost'), botRow('g2', 'ghost')]
    const top = slot()
    const caps = botsCaps(SCOUT)
    const adapter = caps.adapter as FakeAdapter
    picks = ['delete-sessions']
    await mount({ drill: { ...drillAt('bot:ghost'), menuSlot: top }, bots: caps })
    await click(scopeMenu(top)!)
    expect(menuIds(menus[0])).toEqual(['delete-sessions'])
    expect((adapter.deleteSessions as Mock).mock.calls).toEqual([['ghost', 2]])
  })

  it('DR-42 a missing bot on a host that cannot delete its sessions has no menu', async () => {
    store.sessions = [botRow('g1', 'ghost')]
    const top = slot()
    const caps = botsCaps(SCOUT)
    delete (caps.adapter as Partial<BotGroupAdapter>).deleteSessions
    await mount({ drill: { ...drillAt('bot:ghost'), menuSlot: top }, bots: caps })
    expect(rowIds()).toEqual(['g1'])
    expect(scopeMenu(document)).toBeNull()
  })

  it.each<[string, string, () => BotsSectionCaps | undefined]>([
    ['a project that is gone', 'deleted-project-id', () => undefined],
    ['a bot that does not exist', 'bot:nobody', () => botsCaps(SCOUT)],
    ['a bot while the registry is pending', 'bot:scout', () => botsCaps(pendingRegistry)],
    [
      'an archived bot',
      'bot:old',
      () => botsCaps(registryOf({ bots: [bot('scout', 'Scout')], archived: ['old'] }))
    ]
  ])('DR-42 %s has no menu', async (_label, scope, caps) => {
    store.sessions = [...baseSessions(), botRow('o1', 'old')]
    await mount({ drill: { ...drillAt(scope), menuSlot: slot() }, bots: caps() })
    expect(scopeList()!.getAttribute('data-scope-list')).toBe(scope)
    expect(scopeMenu(document)).toBeNull()
  })

  it.each<[string, HTMLElement | null | undefined]>([
    ['not given', undefined],
    ['null', null]
  ])('DR-42 with menuSlot %s there is no menu button anywhere', async (_label, menuSlot) => {
    store.sessions = baseSessions()
    await mount({ drill: { ...drillAt('p1'), menuSlot } })
    expect(scopeMenu(document)).toBeNull()
  })
})

describe('drill inside a group: unread only', () => {
  const arrange = (): void => {
    store.sessions = [row('s1'), row('s2'), row('s3'), row('s4'), temp('t1')]
    store.unread = { s2: { since: 1 } as SessionUnread, t1: { since: 1 } as SessionUnread }
    store.pending = { s4: 1 }
  }

  it('DR-44 the filter lists only chats that are unread or have a pending ask', async () => {
    arrange()
    await mount({ drill: drillAt('p1') })
    expect(filterButton().getAttribute('aria-pressed')).toBe('false')
    expect(rowIds()).toEqual(['s1', 's2', 's3', 's4'])
    expect(api.list).not.toHaveBeenCalled()

    await click(filterButton())
    expect(filterButton().getAttribute('aria-pressed')).toBe('true')
    expect(rowIds()).toEqual(['s2', 's4'])
    expect(countText()).toBe(en.mobile.filterOn)
    expect(api.list).not.toHaveBeenCalled()

    await click(filterButton())
    expect(filterButton().getAttribute('aria-pressed')).toBe('false')
    expect(rowIds()).toEqual(['s1', 's2', 's3', 's4'])
    expect(countText()).toBe('4 chats · 2 unread')
    expect(api.list).not.toHaveBeenCalled()
  })

  it('DR-44 nothing unread: its own hint, the new-chat button stays', async () => {
    store.sessions = [row('s1'), row('s2')]
    await mount({ drill: drillAt('p1') })
    await click(filterButton())
    expect(sessionRows()).toHaveLength(0)
    expect(emptyHint()!.textContent).toBe(en.mobile.filterEmpty)
    expect(newChatRow()).not.toBeNull()
    expect(countText()).toBe(en.mobile.filterOn)
  })

  it('DR-44 a chat read while the filter is on leaves the list', async () => {
    arrange()
    await mount({ drill: drillAt('p1') })
    await click(filterButton())
    store.unread = {}
    await rerender()
    expect(rowIds()).toEqual(['s4'])
  })

  it('DR-44 the filter belongs to the group it was turned on in', async () => {
    arrange()
    await mount({ drill: drillAt('p1') })
    await click(filterButton())
    expect(rowIds()).toEqual(['s2', 's4'])

    await rerender({ drill: drillAt(TEMP_GROUP_KEY) })
    expect(filterButton().getAttribute('aria-pressed')).toBe('false')
    expect(rowIds()).toEqual(['t1'])
    expect(countText()).toBe('1 chat · 1 unread')
  })

  it('DR-44 switching to another group and back starts unfiltered', async () => {
    arrange()
    await mount({ drill: drillAt('p1') })
    await click(filterButton())
    await rerender({ drill: drillAt(TEMP_GROUP_KEY) })
    await rerender({ drill: drillAt('p1') })
    expect(filterButton().getAttribute('aria-pressed')).toBe('false')
    expect(rowIds()).toEqual(['s1', 's2', 's3', 's4'])
  })

  // 手机上的实际走法：退回顶层再进同一组
  it('DR-44 leaving to the top level and entering the group again starts unfiltered', async () => {
    arrange()
    await mount({ drill: drillAt('p1') })
    await click(filterButton())
    await rerender({ drill: drillAt(null) })
    await rerender({ drill: drillAt('p1') })
    expect(filterButton().getAttribute('aria-pressed')).toBe('false')
    expect(rowIds()).toEqual(['s1', 's2', 's3', 's4'])
  })

  it('DR-44 a group that is gone still says so with the filter on', async () => {
    arrange()
    await mount({ drill: drillAt('deleted-project-id') })
    await click(filterButton())
    expect(filterButton().getAttribute('aria-pressed')).toBe('true')
    expect(emptyHint()!.textContent).toBe(en.mobile.scopeGone)
  })

  it('DR-44-page unread filter hides view-more when filtered count fits and still pages at 30 when all 35 are unread', async () => {
    store.sessions = many(35)
    store.unread = {
      n0: { since: 1 } as SessionUnread,
      n34: { since: 2 } as SessionUnread
    }
    await mount({ drill: drillAt('p1') })
    expect(sessionRows()).toHaveLength(30)
    expect(viewMore()!.textContent).toBe(`${S.viewMore}5`)
    expect(api.list).not.toHaveBeenCalled()

    await click(filterButton())
    expect(rowIds()).toEqual(['n0', 'n34'])
    expect(viewMore()).toBeNull()
    expect(api.list).not.toHaveBeenCalled()

    // 全部 35 条均未读时，开启只看未读仍按 30 条分页，点击查看更多展示剩余 5 条
    store.unread = Object.fromEntries(
      store.sessions.map((s) => [s.id, { since: 1 } as SessionUnread])
    )
    await rerender()
    expect(sessionRows()).toHaveLength(30)
    expect(viewMore()!.textContent).toBe(`${S.viewMore}5`)
    expect(api.list).not.toHaveBeenCalled()

    await click(viewMore()!)
    expect(sessionRows()).toHaveLength(35)
    expect(viewMore()).toBeNull()
    expect(api.list).not.toHaveBeenCalled()
  })
})

describe('drill top level: cards', () => {
  it('DR-47 the nav rows of each section sit in a card', async () => {
    store.sessions = baseSessions()
    await mount({
      drill: drillAt(null),
      bots: botsCaps(SCOUT),
      projects: [PROJECT, { id: 'p2', name: 'Other' }]
    })
    const botsCard = container.querySelector<HTMLElement>('[data-sidebar-section="bots"]')!
    expect(botsCard.classList.contains('sb-card')).toBe(true)
    expect(botsCard.contains(navRow('bot:scout'))).toBe(true)

    const projectCards = container.querySelectorAll<HTMLElement>('[data-nav-card]')
    expect(projectCards).toHaveLength(1)
    expect(projectCards[0].classList.contains('sb-card')).toBe(true)
    expect(projectCards[0].contains(navRow('p1'))).toBe(true)
    expect(projectCards[0].contains(navRow('p2'))).toBe(true)
    expect(projectCards[0].contains(navRow('bot:scout'))).toBe(false)
    expect(projectCards[0].contains(navRow(TEMP_GROUP_KEY))).toBe(false)

    const tempCard = container.querySelector<HTMLElement>('[data-sidebar-section="temp-nav"]')!
    expect(tempCard.classList.contains('sb-card')).toBe(true)
    expect(tempCard.contains(navRow(TEMP_GROUP_KEY))).toBe(true)
    // 分节标题在卡片外面
    for (const header of container.querySelectorAll('[data-group="section"]')) {
      expect(header.closest('.sb-card')).toBeNull()
    }
  })

  it('DR-47 a group page has no cards', async () => {
    store.sessions = baseSessions()
    await mount({ drill: drillAt('p1'), bots: botsCaps(SCOUT) })
    expect(container.querySelector('.sb-card')).toBeNull()
    expect(container.querySelector('[data-nav-card]')).toBeNull()
  })
})

describe('drill top level: search', () => {
  const searching = (query: string | undefined, scope: string | null = null): Drill => ({
    ...drillAt(scope),
    query
  })
  /** 标题各不相同、最后动手的时间也各不相同的一套 */
  const titled = (): StoreSession[] => [
    row('a1', { title: 'Alpha plan', lastActiveAt: 10 }),
    row('a2', { title: 'Beta', lastActiveAt: 40 }),
    row('c1', { title: 'alpha child', parentId: 'a2', createdAt: 2, lastActiveAt: 5 }),
    temp('t1', { title: 'alphabet soup', lastActiveAt: 30 }),
    botRow('b1', 'scout', {}, { title: 'ALPHA bot', lastActiveAt: 20 }),
    temp('t2', { title: 'Gamma', lastActiveAt: 50 })
  ]

  it('DR-48 a query replaces the top level with the matching chats, most recently active first', async () => {
    store.sessions = titled()
    await mount({ drill: searching('alp'), bots: botsCaps(SCOUT) })

    expect(searchResults()).not.toBeNull()
    expect(container.querySelector('[data-group-nav]')).toBeNull()
    expect(container.querySelector('[data-group]')).toBeNull()
    expect(container.querySelector('[data-sidebar-section]')).toBeNull()
    expect(scopeList()).toBeNull()
    expect(container.querySelector('[data-search-empty]')).toBeNull()
    // 不分大小写；子会话也找得到
    expect(rowTitles()).toEqual(['alphabet soup', 'ALPHA bot', 'Alpha plan', 'alpha child'])
    for (const el of sessionRows()) {
      expect(searchResults()!.contains(el)).toBe(true)
      expect(el.querySelector('[data-session-detail]')).not.toBeNull()
      expect(el.querySelector('[data-session-time]')).not.toBeNull()
      expect(el.querySelector('[data-row-dot]')).not.toBeNull()
    }
  })

  it('DR-48 the query is trimmed and matched case-insensitively', async () => {
    store.sessions = titled()
    await mount({ drill: searching('  ALPHA P  ') })
    expect(rowTitles()).toEqual(['Alpha plan'])
  })

  it('DR-49 each result says which group it is in', async () => {
    store.sessions = titled()
    await mount({ drill: searching('alp'), bots: botsCaps(SCOUT) })
    expect(locationOfRow(rowByTitle('alphabet soup'))).toBe(S.tempChats)
    expect(locationOfRow(rowByTitle('ALPHA bot'))).toBe('Scout')
    expect(locationOfRow(rowByTitle('Alpha plan'))).toBe('Proj')
    // 子会话跟着父会话的组
    expect(locationOfRow(rowByTitle('alpha child'))).toBe('Proj')
  })

  it('DR-49 a project without a name and a bot whose registry is pending are still named', async () => {
    store.sessions = titled()
    await mount({
      drill: searching('alp'),
      bots: botsCaps(pendingRegistry),
      projects: [{ id: 'p1', name: '' }]
    })
    expect(locationOfRow(rowByTitle('Alpha plan'))).toBe(S.unnamedProject)
    expect(locationOfRow(rowByTitle('ALPHA bot'))).toBe('scout')
  })

  it('DR-50 no match: the empty hint, no rows', async () => {
    store.sessions = titled()
    await mount({ drill: searching('zzz') })
    expect(searchResults()).not.toBeNull()
    expect(sessionRows()).toHaveLength(0)
    expect(container.querySelector('[data-search-empty]')!.textContent).toBe(en.mobile.searchEmpty)
    expect(container.querySelector('[data-group-nav]')).toBeNull()
    expect(api.list).not.toHaveBeenCalled()
  })

  it('DR-51 at most 50 results are listed and previews are fetched for the 30 most recent', async () => {
    store.sessions = Array.from({ length: 60 }, (_, i) =>
      row(`n${i}`, { title: `match ${i}`, lastActiveAt: i + 1 })
    )
    await mount({ drill: searching('match') })
    expect(sessionRows()).toHaveLength(50)
    expect(rowTitles()[0]).toBe('match 59')
    expect(rowTitles()[49]).toBe('match 10')
    expect(container.querySelector('[data-view-more]')).toBeNull()
    expect(calledIds()).toEqual(Array.from({ length: 30 }, (_, i) => `n${59 - i}`))
  })

  it('DR-51 a result shows its fetched preview and its state like a detail row', async () => {
    store.sessions = titled()
    store.unread = { a1: { since: 1 } as SessionUnread }
    store.streaming = { t1: true }
    api.list.mockImplementation(async (id) => reply(`reply of ${id}`))
    await mount({ drill: searching('alp') })
    expect(calledIds().sort()).toEqual(['a1', 'b1', 'c1', 't1'])
    const preview = (title: string): string | null =>
      rowByTitle(title).querySelector('[data-session-preview]')?.textContent ?? null
    expect(preview('Alpha plan')).toBe('reply of a1')
    expect(preview('alphabet soup')).toBe(en.inbox.replying)
    expect(rowByTitle('Alpha plan').querySelector('[data-row-dot] [data-unread]')).not.toBeNull()
  })

  it('DR-51a search result time labels: HH:MM today, Yesterday, short weekday within a week, YYYY-MM-DD earlier', async () => {
    const now = new Date()
    const daysAgo = (days: number): number =>
      new Date(now.getFullYear(), now.getMonth(), now.getDate() - days, 12).getTime()
    store.sessions = [
      row('a1', { lastActiveAt: now.getTime() }),
      row('a2', { lastActiveAt: daysAgo(1) }),
      row('a3', { lastActiveAt: daysAgo(3) }),
      row('a4', { lastActiveAt: new Date(2020, 2, 5, 12).getTime() })
    ]
    await mount({ drill: searching('Title') })
    expect(timeOf('a1')).toMatch(/^\d{2}:\d{2}$/)
    expect(timeOf('a2')).toBe(en.mobile.yesterday)
    expect(timeOf('a3')).toBe(
      new Intl.DateTimeFormat('en', { weekday: 'short' }).format(new Date(daysAgo(3)))
    )
    expect(timeOf('a4')).toBe('2020-03-05')
  })

  it('DR-51b waiting questions win over replying and the last reply', async () => {
    store.sessions = [row('s1'), row('s2')]
    store.pending = { s1: 2, s2: 1 }
    store.streaming = { s1: true }
    api.list.mockImplementation(async () => reply('a finished reply'))
    await mount({ drill: searching('Title') })

    expect(previewOf('s1')!.textContent).toBe('2 questions waiting')
    expect(toneOf('s1')).toBe('waiting')
    expect(previewOf('s2')!.textContent).toBe('1 question waiting')
    expect(toneOf('s2')).toBe('waiting')
  })

  it('DR-51b a running session says replying even when a preview was fetched', async () => {
    store.sessions = [row('s1')]
    store.streaming = { s1: true }
    api.list.mockImplementation(async () => reply('a finished reply'))
    await mount({ drill: searching('Title') })
    expect(api.list).toHaveBeenCalledTimes(1)
    expect(previewOf('s1')!.textContent).toBe(en.inbox.replying)
    expect(toneOf('s1')).toBe('normal')
  })

  it('DR-51b an idle session has no preview before fetch resolves and shows stripped Markdown after', async () => {
    store.sessions = [row('s1')]
    const pending = deferred<PreviewMessage[]>()
    api.list.mockImplementation(() => pending.promise)
    await mount({ drill: searching('Title') })
    expect(previewOf('s1')).toBeNull()

    await act(async () => pending.resolve(reply('**Done** with `x`')))
    await flush()
    expect(previewOf('s1')!.textContent).toBe('Done with x')
    expect(toneOf('s1')).toBe('normal')
  })

  it.each<[string, () => Promise<PreviewMessage[]>]>([
    ['resolves with no messages', async () => []],
    [
      'rejects',
      async () => {
        throw new Error('disconnected')
      }
    ],
    ['has only a code block', async () => reply('```\nonly code\n```')]
  ])('DR-51b idle and fetch %s: "No messages yet", muted', async (_label, impl) => {
    store.sessions = [row('s1')]
    api.list.mockImplementation(impl)
    await mount({ drill: searching('Title') })
    expect(api.list).toHaveBeenCalledTimes(1)
    expect(previewOf('s1')!.textContent).toBe(en.mobile.noMessages)
    expect(toneOf('s1')).toBe('muted')
    expect(timeOf('s1')).not.toBeNull()
  })

  it('DR-51c each matching result is fetched once and unchanged re-renders do not refetch', async () => {
    store.sessions = [
      row('a1', { lastActiveAt: 2 }),
      row('a2', { lastActiveAt: 1 }),
      row('other', { title: 'Unrelated' })
    ]
    await mount({ drill: searching('Title') })
    expect(calledIds()).toEqual(['a1', 'a2'])

    store.sessions = [...store.sessions]
    await rerender()
    expect(api.list).toHaveBeenCalledTimes(2)
  })

  it.each<[string, () => void]>([
    [
      'lastActiveAt',
      () => {
        store.sessions = store.sessions.map((s) => (s.id === 'a2' ? { ...s, lastActiveAt: 99 } : s))
      }
    ],
    [
      'streaming',
      () => {
        store.streaming = { a2: true }
      }
    ],
    [
      'unread.since',
      () => {
        store.unread = { a2: { since: 5 } as SessionUnread }
      }
    ],
    [
      'pending',
      () => {
        store.pending = { a2: 1 }
      }
    ]
  ])('DR-51c changing %s refetches only that matching session once', async (_label, change) => {
    store.sessions = [row('a1', { lastActiveAt: 2 }), row('a2', { lastActiveAt: 1 })]
    await mount({ drill: searching('Title') })
    expect(calledIds()).toEqual(['a1', 'a2'])

    change()
    await rerender()
    expect(calledIds()).toEqual(['a1', 'a2', 'a2'])
    await rerender()
    expect(api.list).toHaveBeenCalledTimes(3)
  })

  describe('DR-51d waiting question extraction in search results', () => {
    const waiting = (question: string): string => `${en.mobile.waitingPrefix}${question}`
    const askBlock = (question: unknown, result?: string): Record<string, unknown> => ({
      type: 'tool',
      toolCallId: 'c1',
      toolName: 'ask',
      args: { question },
      ...(result === undefined ? {} : { result })
    })

    it.each<[string, Record<string, unknown>, string]>([
      [
        'a choice request: its question',
        { kind: 'choice', question: 'Which branch?' },
        'Which branch?'
      ],
      [
        'an approval request: its description',
        { kind: 'ask', description: 'Delete the build folder', command: 'rm -rf build' },
        'Delete the build folder'
      ],
      [
        'an approval request without a description: its command',
        { kind: 'ask', command: 'rm -rf build' },
        'rm -rf build'
      ],
      [
        'an approval request with a blank description: its command',
        { kind: 'ask', description: '   ', command: 'rm -rf build' },
        'rm -rf build'
      ],
      [
        'line breaks are flattened',
        { kind: 'choice', question: 'Which\n   branch?' },
        'Which branch?'
      ]
    ])('DR-51d from the open card, %s', async (_label, request, expected) => {
      store.sessions = [row('s1')]
      store.pending = { s1: 1 }
      store.sessionPendingInputs = {
        s1: [{ id: 'q1', toolName: 'ask', createdAt: 1, ...request }]
      }
      api.list.mockImplementation(async () => reply('a finished reply'))
      await mount({ drill: searching('Title') })
      expect(previewOf('s1')!.textContent).toBe(waiting(expected))
      expect(toneOf('s1')).toBe('waiting')
    })

    it('DR-51d with several cards open the first one is shown', async () => {
      store.sessions = [row('s1')]
      store.pending = { s1: 2 }
      store.sessionPendingInputs = {
        s1: [
          { id: 'q1', kind: 'choice', question: 'First?' },
          { id: 'q2', kind: 'choice', question: 'Second?' }
        ]
      }
      await mount({ drill: searching('Title') })
      expect(previewOf('s1')!.textContent).toBe(waiting('First?'))
    })

    it('DR-51d without a card in the store shows count before fetch then extracts unanswered ask block', async () => {
      store.sessions = [row('s1')]
      store.pending = { s1: 1 }
      const pending = deferred<PreviewMessage[]>()
      api.list.mockImplementation(() => pending.promise)
      await mount({ drill: searching('Title') })
      expect(previewOf('s1')!.textContent).toBe('1 question waiting')
      expect(toneOf('s1')).toBe('waiting')

      await act(async () =>
        pending.resolve([
          {
            id: 'm1',
            role: 'assistant',
            content: 'Let me check.',
            blocks: [askBlock('Which **branch**?')]
          }
        ])
      )
      await flush()
      expect(previewOf('s1')!.textContent).toBe(waiting('Which branch?'))
      expect(toneOf('s1')).toBe('waiting')
    })

    it('DR-51d the open card wins over fetched messages', async () => {
      store.sessions = [row('s1')]
      store.pending = { s1: 1 }
      store.sessionPendingInputs = {
        s1: [{ id: 'q1', kind: 'choice', question: 'From the card?' }]
      }
      api.list.mockImplementation(async () => [
        { id: 'm1', role: 'assistant', content: '', blocks: [askBlock('From the messages?')] }
      ])
      await mount({ drill: searching('Title') })
      expect(previewOf('s1')!.textContent).toBe(waiting('From the card?'))
    })

    it('DR-51d an answered ask in messages falls back to the waiting count', async () => {
      store.sessions = [row('s1')]
      store.pending = { s1: 1 }
      api.list.mockImplementation(async () => [
        { id: 'm1', role: 'assistant', content: 'ok', blocks: [askBlock('Old one?', 'yes')] }
      ])
      await mount({ drill: searching('Title') })
      expect(previewOf('s1')!.textContent).toBe('1 question waiting')
      expect(toneOf('s1')).toBe('waiting')
    })

    it('DR-51d a stale card in store without pendingCount is not shown as waiting', async () => {
      store.sessions = [row('s1')]
      store.sessionPendingInputs = { s1: [{ id: 'q1', kind: 'choice', question: 'Stale?' }] }
      api.list.mockImplementation(async () => reply('a finished reply'))
      await mount({ drill: searching('Title') })
      expect(previewOf('s1')!.textContent).toBe('a finished reply')
      expect(toneOf('s1')).toBe('normal')
    })
  })

  it.each<[string, string | undefined]>([
    ['whitespace only', '   '],
    ['empty', ''],
    ['not given', undefined]
  ])('DR-52 a query that is %s is no search: the nav rows stay', async (_label, query) => {
    store.sessions = titled()
    await mount({ drill: searching(query), bots: botsCaps(SCOUT) })
    expect(searchResults()).toBeNull()
    expect(navKeys()).toEqual(['bot:scout', 'p1', TEMP_GROUP_KEY])
    expect(sessionRows()).toHaveLength(0)
    expect(api.list).not.toHaveBeenCalled()
  })

  it('DR-52 a query is ignored while a group is open and renders standard rows without fetching previews', async () => {
    store.sessions = titled()
    await mount({ drill: searching('alp', 'p1') })
    expect(searchResults()).toBeNull()
    expect(scopeList()!.getAttribute('data-scope-list')).toBe('p1')
    // 这一组的全部顶层会话，不只是标题对得上的
    expect(rowTitles()).toEqual(['Alpha plan', 'Beta', 'alpha child'])
    for (const el of sessionRows()) {
      expect(el.querySelector('[data-session-detail]')).toBeNull()
    }
    expect(api.list).not.toHaveBeenCalled()
  })

  it('DR-52 clearing the query brings the top level back', async () => {
    store.sessions = titled()
    await mount({ drill: searching('alp') })
    expect(searchResults()).not.toBeNull()
    await rerender({ drill: searching('') })
    expect(searchResults()).toBeNull()
    expect(navKeys()).toEqual(['p1', TEMP_GROUP_KEY])
  })

  it('DR-53 clicking a result selects that chat through onSelect', async () => {
    store.sessions = titled()
    const onSelect = vi.fn()
    const setActive = vi.fn()
    store.setActiveSessionId = setActive
    await mount({ drill: searching('alp'), onSelect })
    await click(rowByTitle('alpha child'))
    await click(rowByTitle('Alpha plan'))
    expect(onSelect.mock.calls).toEqual([['c1'], ['a1']])
    expect(setActive).not.toHaveBeenCalled()
  })

  it('DR-53 without onSelect a result selects through the store; a long press opens its menu', async () => {
    store.sessions = titled()
    const setActive = vi.fn()
    store.setActiveSessionId = setActive
    await mount({ drill: searching('alp') })
    await click(rowByTitle('Alpha plan'))
    expect(setActive.mock.calls).toEqual([['a1']])
    await rightClick(rowByTitle('Alpha plan'))
    expect(menus).toHaveLength(1)
    expect(menuIds(menus[0])).toContain('delete-session')
  })

  // 搜索只在顶层列得出来的会话里找：隐藏载体项目、不在列表里的项目、归档的 bot 的会话搜不到
  it('DR-54 chats the top level does not show are not found either', async () => {
    store.sessions = [
      // 隐藏载体项目里的笔记本会话（智能体档案）、项目不在列表里的会话（归档 / 已删）、归档了的 bot 的会话
      row('h1', {
        title: 'alpha note',
        projectId: '__agents__',
        settings: { notebookPath: 'a.md' }
      }),
      row('g1', { title: 'alpha gone', projectId: 'not-in-the-list' }),
      botRow('o1', 'old', {}, { title: 'alpha old' })
    ]
    const caps = (): BotsSectionCaps =>
      botsCaps(registryOf({ bots: [bot('scout', 'Scout')], archived: ['old'] }))
    await mount({ drill: drillAt(null), bots: caps() })
    expect(navCount('p1')).toBeNull()
    expect(navCount(TEMP_GROUP_KEY)).toBeNull()
    expect(navKeys()).toEqual(['bot:scout', 'p1', TEMP_GROUP_KEY])

    await rerender({ drill: searching('alpha') })
    expect(rowTitles()).toEqual([])
    expect(container.querySelector('[data-search-empty]')).not.toBeNull()
  })

  it('DR-55 switching search → scope → search toggles detail/standard rows and reuses or incrementally refreshes previews', async () => {
    store.sessions = titled()
    let revision = 1
    api.list.mockImplementation(async (id) => reply(`reply ${id} v${revision}`))

    // 1. 顶层搜索：触发 api.list 并渲染两层详情行
    await mount({ drill: searching('alp'), bots: botsCaps(SCOUT) })
    expect(searchResults()).not.toBeNull()
    expect(calledIds().sort()).toEqual(['a1', 'b1', 'c1', 't1'])
    expect(rowByTitle('Alpha plan').querySelector('[data-session-detail]')).not.toBeNull()
    expect(rowByTitle('Alpha plan').querySelector('[data-session-preview]')!.textContent).toBe(
      'reply a1 v1'
    )
    const callsAfterSearch = api.list.mock.calls.length

    // 2. 切入分组（即使仍带 query）：标准单行，不新增 api.list 调用
    await rerender({ drill: searching('alp', 'p1') })
    expect(scopeList()!.getAttribute('data-scope-list')).toBe('p1')
    expect(searchResults()).toBeNull()
    for (const el of sessionRows()) {
      expect(el.querySelector('[data-session-detail]')).toBeNull()
      expect(el.querySelector('[data-session-preview]')).toBeNull()
    }
    expect(api.list).toHaveBeenCalledTimes(callsAfterSearch)

    // 3. 回到顶层搜索：恢复详情行并复用已缓存摘要（未变动不重拉）
    await rerender({ drill: searching('alp') })
    expect(searchResults()).not.toBeNull()
    expect(rowByTitle('Alpha plan').querySelector('[data-session-detail]')).not.toBeNull()
    expect(rowByTitle('Alpha plan').querySelector('[data-session-preview]')!.textContent).toBe(
      'reply a1 v1'
    )
    expect(api.list).toHaveBeenCalledTimes(callsAfterSearch)

    // 4. 变更其中一条的 lastActiveAt 后按戳增量刷新仅该条一次
    revision = 2
    store.sessions = store.sessions.map((s) => (s.id === 'a1' ? { ...s, lastActiveAt: 999 } : s))
    await rerender({ drill: searching('alp') })
    expect(api.list).toHaveBeenCalledTimes(callsAfterSearch + 1)
    expect(calledIds().at(-1)).toBe('a1')
    expect(rowByTitle('Alpha plan').querySelector('[data-session-preview]')!.textContent).toBe(
      'reply a1 v2'
    )
    expect(rowByTitle('alphabet soup').querySelector('[data-session-preview]')!.textContent).toBe(
      'reply t1 v1'
    )
  })
})

// ─── 平铺：日历按天的那一列（`drill.flat`） ─────────────────────────────────────

describe('drill top level: the flat list', () => {
  const NOW = new Date(2025, 5, 18, 15, 30, 0).getTime()
  const flat = (over: Partial<Drill> = {}): Drill => ({ ...drillAt(null), flat: true, ...over })
  const flatList = (): HTMLElement | null =>
    container.querySelector<HTMLElement>('[data-flat-list]')
  /** 当天的那几条既是 `sessionsOverride` 也在 store 里（找父会话读 store） */
  async function mountFlat(
    list: StoreSession[],
    props: Partial<ProjectSessionGroupsProps> = {}
  ): Promise<void> {
    store.sessions = list
    await mount({
      drill: flat(),
      sessionsOverride: list as never,
      hideEmptyGroups: true,
      bots: botsCaps(SCOUT),
      ...props
    })
  }
  /** 项目、聊天、bot 各一条，标题与最后动手的时间各不相同 */
  const mixed = (): StoreSession[] => [
    row('a1', { title: 'Plan the launch', lastActiveAt: 10 }),
    temp('t1', { title: 'Loose notes', lastActiveAt: 40 }),
    botRow('b1', 'scout', {}, { title: 'Morning digest', lastActiveAt: 20 }),
    row('a2', { title: 'Fix the dots', lastActiveAt: 30 })
  ]
  const previewText = (title: string): string | null =>
    rowByTitle(title).querySelector('[data-session-preview]')?.textContent ?? null
  const previewTone = (title: string): string | null =>
    rowByTitle(title).querySelector('[data-session-preview]')?.getAttribute('data-preview-tone') ??
    null
  const timeText = (title: string): string | null =>
    rowByTitle(title).querySelector('[data-session-time]')?.textContent ?? null

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('FL-1 one list and no groups: every row sits inside the flat list', async () => {
    await mountFlat(mixed())
    expect(container.querySelectorAll('[data-flat-list]')).toHaveLength(1)
    for (const anchor of [
      '[data-group-nav]',
      '[data-group]',
      '[data-sidebar-section]',
      '[data-nav-card]',
      '[data-search-results]',
      '[data-scope-list]',
      '[data-view-more]'
    ]) {
      expect(container.querySelector(anchor), anchor).toBeNull()
    }
    expect(sessionRows()).toHaveLength(4)
    for (const el of sessionRows()) expect(flatList()!.contains(el)).toBe(true)
  })

  it('FL-2 the most recently active chat is first, across projects, chats and bots', async () => {
    await mountFlat(mixed())
    expect(rowTitles()).toEqual([
      'Loose notes',
      'Fix the dots',
      'Morning digest',
      'Plan the launch'
    ])
  })

  it('FL-3 every row is a two-line row with a dot column, a time and its group', async () => {
    await mountFlat(mixed())
    for (const el of sessionRows()) {
      expect(el.querySelector('[data-session-detail]')).not.toBeNull()
      expect(el.querySelector('[data-row-dot]')).not.toBeNull()
      expect(el.querySelector('[data-session-time]')).not.toBeNull()
      expect(el.querySelector('[data-session-location]')).not.toBeNull()
    }
  })

  it('FL-4 each row names its group: the project, Chats, or the bot', async () => {
    await mountFlat(mixed())
    expect(locationOfRow(rowByTitle('Plan the launch'))).toBe('Proj')
    expect(locationOfRow(rowByTitle('Loose notes'))).toBe(S.tempChats)
    expect(locationOfRow(rowByTitle('Morning digest'))).toBe('Scout')
  })

  it('FL-5 a sub-session takes the group of its parent', async () => {
    await mountFlat([
      ...mixed(),
      row('c1', { title: 'Child of plan', parentId: 'a1', createdAt: 2, lastActiveAt: 5 }),
      temp('c2', { title: 'Child of digest', parentId: 'b1', createdAt: 2, lastActiveAt: 6 }),
      temp('c3', { title: 'Child of notes', parentId: 't1', createdAt: 2, lastActiveAt: 7 })
    ])
    expect(locationOfRow(rowByTitle('Child of plan'))).toBe('Proj')
    expect(locationOfRow(rowByTitle('Child of digest'))).toBe('Scout')
    expect(locationOfRow(rowByTitle('Child of notes'))).toBe(S.tempChats)
  })

  it('FL-6 sub-sessions are rows of their own, not folded under the parent', async () => {
    await mountFlat([
      row('a1', { title: 'Parent chat', lastActiveAt: 30 }),
      row('c1', { title: 'First child', parentId: 'a1', createdAt: 2, lastActiveAt: 20 }),
      row('c2', { title: 'Second child', parentId: 'a1', createdAt: 3, lastActiveAt: 10 })
    ])
    expect(rowTitles()).toEqual(['Parent chat', 'First child', 'Second child'])
    for (const el of sessionRows()) {
      expect(el.hasAttribute('data-sub')).toBe(false)
      expect(el.hasAttribute('data-sub-count')).toBe(false)
      expect(el.querySelector('[data-subs-toggle]')).toBeNull()
    }
  })

  it('FL-7 a project without a name, a bot whose registry is pending and a host without bots are still named', async () => {
    await mountFlat(mixed(), {
      projects: [{ id: 'p1', name: '' }],
      bots: botsCaps(pendingRegistry)
    })
    expect(locationOfRow(rowByTitle('Plan the launch'))).toBe(S.unnamedProject)
    expect(locationOfRow(rowByTitle('Morning digest'))).toBe('scout')

    // 宿主没有 bot 这一节：bot 会话落在「聊天」里
    await rerender({ bots: undefined, projects: [PROJECT] })
    expect(locationOfRow(rowByTitle('Morning digest'))).toBe(S.tempChats)
  })

  it('FL-8 the preview is the last reply', async () => {
    api.list.mockImplementation(async () => reply('hello there'))
    await mountFlat([row('a1', { title: 'Plan the launch' })])
    expect(previewText('Plan the launch')).toBe('hello there')
  })

  it('FL-9 a chat with no messages reads "No messages yet", muted', async () => {
    api.list.mockImplementation(async () => [])
    await mountFlat([row('a1', { title: 'Plan the launch' })])
    expect(previewText('Plan the launch')).toBe(en.mobile.noMessages)
    expect(previewTone('Plan the launch')).toBe('muted')
  })

  it('FL-10 a chat whose turn is running reads "Replying", whatever its last reply', async () => {
    store.streaming = { a1: true }
    api.list.mockImplementation(async () => reply('a finished reply'))
    await mountFlat([row('a1', { title: 'Plan the launch' })])
    expect(previewText('Plan the launch')).toBe(en.inbox.replying)
    expect(rowByTitle('Plan the launch').getAttribute('data-run')).toBe('agent')
  })

  it('FL-11 a waiting question wins over replying; the dot column carries the asks mark', async () => {
    store.pending = { a1: 1 }
    store.streaming = { a1: true }
    store.sessionPendingInputs = {
      a1: [{ id: 'q1', toolName: 'ask', createdAt: 1, kind: 'choice', question: 'Ship it?' }]
    }
    api.list.mockImplementation(async () => reply('a finished reply'))
    await mountFlat([row('a1', { title: 'Plan the launch' })])
    expect(previewText('Plan the launch')).toBe(`${en.mobile.waitingPrefix}Ship it?`)
    expect(previewTone('Plan the launch')).toBe('waiting')
    expect(
      rowByTitle('Plan the launch').querySelector('[data-row-dot] [data-pending-asks]')
    ).not.toBeNull()

    // 不知道问的是什么：写条数
    store.sessionPendingInputs = {}
    await rerender()
    expect(previewText('Plan the launch')).toBe(i18n.t('inbox.asks', { count: 1 }))
    expect(previewTone('Plan the launch')).toBe('waiting')
  })

  it('FL-12 no preview line before the fetch returns; it appears once it does', async () => {
    const pending = deferred<PreviewMessage[]>()
    api.list.mockImplementation(() => pending.promise)
    await mountFlat([row('a1', { title: 'Plan the launch' })])
    expect(rowByTitle('Plan the launch').querySelector('[data-session-preview]')).toBeNull()

    await act(async () => pending.resolve(reply('late reply')))
    await flush()
    expect(previewText('Plan the launch')).toBe('late reply')
  })

  it('FL-13 every chat of the day is listed, previews are fetched for the 30 most recent', async () => {
    await mountFlat(
      Array.from({ length: 40 }, (_, i) =>
        row(`n${i}`, { title: `Chat number ${i}`, lastActiveAt: i + 1 })
      )
    )
    expect(sessionRows()).toHaveLength(40)
    expect(viewMore()).toBeNull()
    expect(rowTitles()[0]).toBe('Chat number 39')
    expect(rowTitles()[39]).toBe('Chat number 0')
    expect(calledIds()).toEqual(Array.from({ length: 30 }, (_, i) => `n${39 - i}`))
  })

  it('FL-14 the dot column: unread, failed, or empty', async () => {
    store.unread = { a1: { since: 1 } as SessionUnread }
    await mountFlat([
      row('a1', { title: 'Plan the launch', lastActiveAt: 2 }),
      row('a2', { title: 'Fix the dots', lastActiveAt: 1 })
    ])
    const dot = rowByTitle('Plan the launch').querySelector('[data-row-dot] [data-unread]')
    expect(dot).not.toBeNull()
    expect(dot!.getAttribute('data-unread')).toBe('')
    expect(rowByTitle('Fix the dots').querySelector('[data-row-dot]')!.childElementCount).toBe(0)

    store.unread = { a1: { since: 1, failed: true } as SessionUnread }
    await rerender()
    expect(
      rowByTitle('Plan the launch')
        .querySelector('[data-row-dot] [data-unread]')!
        .getAttribute('data-unread')
    ).toBe('failed')
  })

  it('FL-15 the time is the list-time label: hours and minutes today, "Yesterday" the day before', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(NOW)
    await mountFlat([
      row('a1', { title: 'Plan the launch', lastActiveAt: new Date(2025, 5, 18, 9, 5).getTime() }),
      row('a2', { title: 'Fix the dots', lastActiveAt: new Date(2025, 5, 17, 23, 59).getTime() })
    ])
    expect(timeText('Plan the launch')).toBe('09:05')
    expect(timeText('Fix the dots')).toBe(en.mobile.yesterday)
  })

  it('FL-16 a tap selects through onSelect, for a root row and for a sub-session row', async () => {
    const onSelect = vi.fn()
    const setActive = vi.fn()
    store.setActiveSessionId = setActive
    await mountFlat(
      [
        row('a1', { title: 'Parent chat', lastActiveAt: 2 }),
        row('c1', { title: 'First child', parentId: 'a1', createdAt: 2, lastActiveAt: 1 })
      ],
      { onSelect }
    )
    await click(rowByTitle('Parent chat'))
    await click(rowByTitle('First child'))
    expect(onSelect.mock.calls).toEqual([['a1'], ['c1']])
    expect(setActive).not.toHaveBeenCalled()
  })

  it('FL-16 without onSelect a tap selects through the store', async () => {
    const setActive = vi.fn()
    store.setActiveSessionId = setActive
    await mountFlat([row('a1', { title: 'Plan the launch' })])
    await click(rowByTitle('Plan the launch'))
    expect(setActive.mock.calls).toEqual([['a1']])
  })

  it('FL-17 the active chat is not drawn selected', async () => {
    store.activeSessionId = 'a1'
    await mountFlat([row('a1', { title: 'Plan the launch' })])
    expect(rowByTitle('Plan the launch').className).not.toContain('bg-bg-active')
  })

  it('FL-18 a long press opens the row menu, with the calendar entries, and its picks call back', async () => {
    const onCopyLink = vi.fn()
    const onConfigureSession = vi.fn()
    const onDelete = vi.fn()
    await mountFlat([row('a1', { title: 'Plan the launch' })], {
      onCopyLink,
      onConfigureSession,
      onDelete
    })
    await rightClick(rowByTitle('Plan the launch'))
    expect(menus).toHaveLength(1)
    expect(menuIds(menus[0])).toEqual(
      expect.arrayContaining(['copy-link', 'session-config', 'export-session', 'delete-session'])
    )

    for (const pick of ['copy-link', 'session-config', 'delete-session']) {
      picks.push(pick)
      await rightClick(rowByTitle('Plan the launch'))
    }
    expect(onCopyLink.mock.calls).toEqual([['a1']])
    expect(onConfigureSession.mock.calls).toEqual([['a1']])
    expect(onDelete.mock.calls).toEqual([['a1']])
  })

  it('FL-19 a scheduled run keeps its mark', async () => {
    await mountFlat([
      botRow('b1', 'scout', { triggerRun: true }, { title: 'Morning digest', lastActiveAt: 2 }),
      botRow('b2', 'scout', {}, { title: 'Asked by hand', lastActiveAt: 1 })
    ])
    expect(rowByTitle('Morning digest').hasAttribute('data-trigger-run')).toBe(true)
    expect(rowByTitle('Asked by hand').hasAttribute('data-trigger-run')).toBe(false)
  })

  it('FL-20 an empty day: the list is there with no rows, no hint, no card, no fetch', async () => {
    await mountFlat([])
    expect(flatList()).not.toBeNull()
    expect(sessionRows()).toHaveLength(0)
    expect(container.querySelector('[data-search-empty]')).toBeNull()
    expect(flatList()!.classList.contains('rounded-xl')).toBe(false)
    expect(api.list).not.toHaveBeenCalled()
  })

  it('FL-20 a day with chats: the rows sit in one card', async () => {
    await mountFlat(mixed())
    expect(flatList()!.classList.contains('rounded-xl')).toBe(true)
    expect(flatList()!.classList.contains('bg-bg-secondary')).toBe(true)
  })

  it('FL-21 flat wins over a query: every chat is listed, not the search results', async () => {
    await mountFlat(mixed(), { drill: flat({ query: 'plan' }) })
    expect(flatList()).not.toBeNull()
    expect(searchResults()).toBeNull()
    expect(sessionRows()).toHaveLength(4)
  })

  it('FL-22 flat is ignored inside a group', async () => {
    await mountFlat(mixed(), { drill: { ...drillAt('p1'), flat: true } })
    expect(container.querySelector('[data-scope-list="p1"]')).not.toBeNull()
    expect(flatList()).toBeNull()
  })

  it('FL-23 a row shows the title the store has now, not the one in the given list', async () => {
    const stale = [row('a1', { title: 'Old title' })]
    store.sessions = [row('a1', { title: 'New title' })]
    await mount({ drill: flat(), sessionsOverride: stale as never, hideEmptyGroups: true })
    expect(rowTitles()).toEqual(['New title'])
  })

  it('FL-24 the given array is not reordered', async () => {
    const list = mixed()
    const order = list.map((s) => s.id)
    await mountFlat(list)
    expect(list.map((s) => s.id)).toEqual(order)
    expect(rowTitles()[0]).toBe('Loose notes')
  })

  it('FL-25 without drill the same list is the per-project tree, with no two-line rows and no fetch', async () => {
    const list = mixed()
    store.sessions = list
    await mount({ sessionsOverride: list as never, hideEmptyGroups: true, bots: botsCaps(SCOUT) })
    expect(container.querySelector('[data-group]')).not.toBeNull()
    expect(flatList()).toBeNull()
    expect(container.querySelector('[data-session-detail]')).toBeNull()
    expect(api.list).not.toHaveBeenCalled()
  })

  // 平铺只列顶层列得出来的会话（同搜索，DR-54）：藏起来的那几种和它们的子会话不列
  it('FL-26 a chat whose project is not in the list (archived or deleted) is not listed, nor its sub-session', async () => {
    await mountFlat([
      row('g1', { title: 'Gone project chat', projectId: 'not-in-the-list', lastActiveAt: 30 }),
      row('gc', {
        title: 'Gone project child',
        projectId: 'not-in-the-list',
        parentId: 'g1',
        createdAt: 2,
        lastActiveAt: 20
      }),
      row('a1', { title: 'Plan the launch', lastActiveAt: 10 })
    ])
    expect(rowTitles()).toEqual(['Plan the launch'])
    expect(calledIds()).toEqual(['a1'])
  })

  it('FL-27 a notebook session in a hidden carrier project is not listed', async () => {
    await mountFlat([
      row('h1', {
        title: 'Agent profile note',
        projectId: '__agents__',
        settings: { notebookPath: 'a.md' },
        lastActiveAt: 30
      }),
      temp('t1', { title: 'Loose notes', lastActiveAt: 10 })
    ])
    expect(rowTitles()).toEqual(['Loose notes'])
  })

  it('FL-28 a chat of an archived bot is not listed, nor its sub-session', async () => {
    await mountFlat(
      [
        botRow('o1', 'old', {}, { title: 'Old bot chat', lastActiveAt: 30 }),
        temp('oc', { title: 'Old bot child', parentId: 'o1', createdAt: 2, lastActiveAt: 20 }),
        botRow('b1', 'scout', {}, { title: 'Morning digest', lastActiveAt: 10 })
      ],
      { bots: botsCaps(registryOf({ bots: [bot('scout', 'Scout')], archived: ['old'] })) }
    )
    expect(rowTitles()).toEqual(['Morning digest'])
    expect(locationOfRow(rowByTitle('Morning digest'))).toBe('Scout')
  })

  it('FL-29 with nothing but hidden chats the list is empty and nothing is fetched', async () => {
    await mountFlat(
      [
        row('g1', { title: 'Gone project chat', projectId: 'not-in-the-list' }),
        row('h1', {
          title: 'Agent profile note',
          projectId: '__agents__',
          settings: { notebookPath: 'a.md' }
        }),
        botRow('o1', 'old', {}, { title: 'Old bot chat' })
      ],
      { bots: botsCaps(registryOf({ bots: [bot('scout', 'Scout')], archived: ['old'] })) }
    )
    expect(flatList()).not.toBeNull()
    expect(sessionRows()).toHaveLength(0)
    expect(flatList()!.classList.contains('rounded-xl')).toBe(false)
    // bot 的清单是异步扫回来的：扫回来之前还不知道 old 归档了，那一条不在这里断
    expect(calledIds()).not.toContain('g1')
    expect(calledIds()).not.toContain('h1')
  })

  // 父会话不在当天那几条里时，子会话是平铺出来的顶层行；它跟着父会话走 —— 父会话在归档的 bot 名下，它也不列
  it('FL-34 a sub-session of an archived bot chat is not listed when its parent was not active that day', async () => {
    // 父会话在 store 里、不在当天的那几条里
    const parent = botRow('o1', 'old', {}, { title: 'Old bot chat' })
    const child = temp('oc', { title: 'Old bot child', parentId: 'o1', createdAt: 2 })
    store.sessions = [parent, child]
    await mount({
      drill: flat(),
      sessionsOverride: [child] as never,
      hideEmptyGroups: true,
      bots: botsCaps(registryOf({ bots: [bot('scout', 'Scout')], archived: ['old'] }))
    })
    expect(rowTitles()).toEqual([])
  })

  it('FL-30 the sub-session of a listed chat is still listed, beside hidden ones', async () => {
    await mountFlat([
      row('g1', { title: 'Gone project chat', projectId: 'not-in-the-list', lastActiveAt: 50 }),
      row('a1', { title: 'Parent chat', lastActiveAt: 40 }),
      row('c1', { title: 'First child', parentId: 'a1', createdAt: 2, lastActiveAt: 30 }),
      temp('t1', { title: 'Loose notes', lastActiveAt: 20 }),
      temp('c2', { title: 'Notes child', parentId: 't1', createdAt: 2, lastActiveAt: 10 })
    ])
    expect(rowTitles()).toEqual(['Parent chat', 'First child', 'Loose notes', 'Notes child'])
  })

  it('FL-31 the clock ticks every minute: past midnight a time of today becomes "Yesterday"', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date(2025, 5, 18, 23, 59, 30).getTime())
    await mountFlat([
      row('a1', { title: 'Plan the launch', lastActiveAt: new Date(2025, 5, 18, 23, 50).getTime() })
    ])
    expect(timeText('Plan the launch')).toBe('23:50')

    act(() => {
      vi.advanceTimersByTime(59_000)
    })
    expect(timeText('Plan the launch')).toBe('23:50')
    act(() => {
      vi.advanceTimersByTime(1_000)
    })
    expect(timeText('Plan the launch')).toBe(en.mobile.yesterday)
  })

  it('FL-32 the clock is installed for any drill and cleared on unmount', async () => {
    const set = vi.spyOn(window, 'setInterval')
    const clear = vi.spyOn(window, 'clearInterval')
    store.sessions = mixed()
    await mount({ drill: drillAt('p1') })
    const minuteTimers = set.mock.calls.filter(([, ms]) => ms === 60_000)
    expect(minuteTimers).toHaveLength(1)
    const id = set.mock.results[set.mock.calls.indexOf(minuteTimers[0])].value

    act(() => root.render(null))
    expect(clear).toHaveBeenCalledWith(id)
  })

  it('FL-33 without drill (desktop) no clock is installed', async () => {
    const set = vi.spyOn(window, 'setInterval')
    const list = mixed()
    store.sessions = list
    await mount({ sessionsOverride: list as never, hideEmptyGroups: true, bots: botsCaps(SCOUT) })
    expect(set.mock.calls.filter(([, ms]) => ms === 60_000)).toHaveLength(0)
  })
})

describe('drill: tempInPlace', () => {
  it('DR-TP1 tempInPlace lays the Chats group out in place as a temp section of desktop rows while projects and bots stay nav rows', async () => {
    store.sessions = baseSessions()
    const onOpen = vi.fn()
    const onNewChat = vi.fn()
    await mount({
      drill: { ...drillAt(null, onOpen), tempInPlace: true },
      bots: botsCaps(SCOUT),
      onNewChat
    })

    const tempHeader = container.querySelector<HTMLElement>('[data-group="temp"]')!
    expect(tempHeader).not.toBeNull()
    expect(tempHeader.classList.contains('sb-section')).toBe(true)
    expect(tempHeader.hasAttribute('data-group-nav')).toBe(false)
    expect(tempHeader.textContent).toContain(S.tempChats)
    expect(tempHeader.closest('.sb-card')).toBeNull()
    expect(container.querySelector('[data-sidebar-section="temp-nav"]')).toBeNull()
    expect(container.querySelector(`[data-group-nav="${TEMP_GROUP_KEY}"]`)).toBeNull()

    expect(navKeys()).toEqual(['bot:scout', 'p1'])
    expect(navCount('p1')).toBe('2')

    expect(rowIds()).toEqual(['t1'])
    for (const el of sessionRows()) {
      expect(el.querySelector('[data-session-detail]')).toBeNull()
      expect(el.querySelector('[data-session-time]')).toBeNull()
      expect(el.querySelector('[data-session-preview]')).toBeNull()
      expect(el.querySelector('[data-row-dot]')).toBeNull()
      expect(el.querySelector('svg')).not.toBeNull()
    }
    expect(api.list).not.toHaveBeenCalled()

    await click(tempHeader.querySelector('[data-group-add]')!)
    expect(onNewChat.mock.calls).toEqual([[null]])
    expect(onOpen).not.toHaveBeenCalled()
    expect(scopeList()).toBeNull()
  })

  it('DR-TP2 tempInPlace shows 8 rows before view-more and pages by 8 without fetching previews', async () => {
    store.sessions = Array.from({ length: 18 }, (_, i) => temp(`t${i}`))
    await mount({ drill: { ...drillAt(null), tempInPlace: true } })

    expect(rowIds()).toEqual(['t0', 't1', 't2', 't3', 't4', 't5', 't6', 't7'])
    expect(viewMore()!.textContent).toBe(`${S.viewMore}10`)

    await click(viewMore()!)
    expect(sessionRows()).toHaveLength(16)
    expect(viewMore()!.textContent).toBe(`${S.viewMore}2`)
    expect(api.list).not.toHaveBeenCalled()

    await click(viewMore()!)
    expect(sessionRows()).toHaveLength(18)
    expect(viewMore()).toBeNull()
    expect(api.list).not.toHaveBeenCalled()
  })

  it('DR-TP3 tempInPlace with no temp sessions shows the temp section header and an inline New Chat row', async () => {
    store.sessions = [row('m1')]
    const onOpen = vi.fn()
    const onNewChat = vi.fn()
    await mount({ drill: { ...drillAt(null, onOpen), tempInPlace: true }, onNewChat })

    expect(container.querySelector('[data-group="temp"].sb-section')).not.toBeNull()
    const newChat = container.querySelector<HTMLElement>('[data-temp-new-chat]')!
    expect(newChat.textContent).toBe(S.newChat)
    expect(sessionRows()).toHaveLength(0)

    await click(newChat)
    expect(onNewChat.mock.calls).toEqual([[null]])
    expect(onOpen).not.toHaveBeenCalled()
  })

  it('DR-TP4 entering a project scope with tempInPlace renders standard rows without previews, pins knowledge at top, and mounts slot portals', async () => {
    store.sessions = baseSessions()
    const projectKnowledge = knowledgeAdapter()
    const bar = slot()
    const menu = slot()
    await mount({
      drill: {
        ...drillAt('p1'),
        tempInPlace: true,
        toolbarSlot: bar,
        menuSlot: menu
      },
      projectKnowledge
    })

    expect(scopeList()!.getAttribute('data-scope-list')).toBe('p1')
    expect(rowIds()).toEqual(['a1', 'a2'])
    for (const el of sessionRows()) {
      expect(el.querySelector('[data-session-detail]')).toBeNull()
      expect(el.querySelector('[data-session-time]')).toBeNull()
      expect(el.querySelector('[data-session-preview]')).toBeNull()
      expect(el.querySelector('[data-row-dot]')).toBeNull()
      expect(el.querySelector('svg')).not.toBeNull()
    }
    expect(api.list).not.toHaveBeenCalled()

    const folder = container.querySelector('[data-project-knowledge="p1"]')
    expect(folder).not.toBeNull()
    expect(scopeList()!.firstElementChild).toBe(knowledgeBox())
    expect(before(folder!, rowEl('a1'))).toBe(true)

    expect(toolbar(bar)).not.toBeNull()
    expect(menu.querySelector('[data-scope-menu]')).not.toBeNull()
    expect(container.querySelector('[data-group="temp"].sb-section')).toBeNull()
  })

  it('DR-TP5 without tempInPlace (or tempInPlace false) the Chats group stays a top-level nav row', async () => {
    store.sessions = [row('a1'), temp('t1')]
    const expectNavForm = (): void => {
      expect(navKeys()).toEqual(['p1', TEMP_GROUP_KEY])
      const tempNav = container.querySelector('[data-sidebar-section="temp-nav"]')
      expect(tempNav).not.toBeNull()
      expect(tempNav!.contains(navRow(TEMP_GROUP_KEY))).toBe(true)
      expect(container.querySelector('[data-group="temp"].sb-section')).toBeNull()
      expect(sessionRows()).toHaveLength(0)
    }

    await mount({ drill: drillAt(null) })
    expectNavForm()

    await rerender({ drill: { ...drillAt(null), tempInPlace: false } })
    expectNavForm()
  })
})
