// @vitest-environment jsdom
/**
 * 收件箱面板的在跑记号（jsdom）—— 与侧栏同一套（S1，2026-11-11）：
 *
 *   INP-1 一张列表，按轻重缓急：等你回答 > agent 在干活 > 只剩后台命令 > 回复（未读与已读按 since 倒序混排）
 *   INP-2 agent 在干活的行：行首是会话图标（蓝色实心呼吸），读屏文字与悬停提示「An agent is working」，不写命令
 *   INP-3 只剩后台命令的行：绿色实心不动，提示「Only background commands are running」
 *   INP-4 行首图标的形状按会话种类：定时运行 / bot / 笔记本 / 普通 / 有子会话（实心两片）
 *   INP-5 只剩后台命令的预览：第一条开着的命令（只取第一行、去两头空白），再有就 +N；结束的、别的会话的不算
 *   INP-6 只有 hook agent / 只有结束了的命令 → 不收；什么都没有 → 空页
 *   INP-7 挂着询问的行不画会话图标（问号），预览是询问数
 *   INP-8 父会话停着：抬头是线框两片、灰色；子会话的圆点 running、resident；点开后各自的行带各自的种类
 *   INP-9 父会话只剩后台命令、子会话在跑：父行绿色实心两片，圆点 running；这一家排在只剩后台命令的别家前面
 *   INP-10 只剩后台命令又有出错的新回复：只有新回复那一行（红点）
 *   INP-11 侧栏视图切换上收件箱那一段的数字：等你回答 + 新回复，只是在跑的不算；有在等的才带琥珀点
 *
 * 已读历史持久留存、选中态、按键的范围（2026-11-16 起是侧栏的一种视图）
 *
 *   INP-R1..R9  点击未读原地变已读不跳位 + 切走保留；悬停按钮区分；全部标为已读显示条件；仅已读不空页；
 *               侧栏角标不计已读；父子圆点与归类；失败变已读样式；同 since 不重拉摘录；打开已读带选中态
 *   INH-7/13/15/19  未读选中态、各行选中态、点行开会话不关面板、一行/两行
 *   INK-1/2/3/8  J / K / ⏎ 与数字键只在焦点落在面板里时归它；换了会话，焦点从面板里交还出去
 *
 * 行下面的任务列表（2026-11-14，InboxTaskList.tsx）
 *
 *   INP-TL1..18  agent 在跑的行订视图、实时画当前请求的列表；新回复的行用摘录那次取回的消息画完成 / 已停止，替掉摘录；
 *                等你回答、只剩后台命令、停着的一家的抬头、跟踪项都不画（也不订视图）
 *
 * 回复行摘录拉取占位（InboxUnreadRow.tsx）
 *
 *   INP-PL1..11  拉取中占住一行预览高度防跳动：未读/已读回包替换、空/无正文/reject 撤占位回单层、任务列表回包区分未读/已读、
 *                20 条上限与递补、同 since 未读→已读不重拉不闪占位、a11y/减弱动画、乱序回包、since 变化重拉、非回复行与卸载安全
 *
 * 已归档的跟踪项不在收件箱里（2026-11-14，挪到设置 → 已归档 → 跟踪项）
 *
 *   IT-A1..8  只列在跟 / 等待中的；没有归档开关、没有恢复；只剩已归档的就没有这一节（空页）；行菜单没有恢复；
 *             归档最后一项后是空页但「已归档 · 撤销」还在，撤销写回原状态
 *
 * 摘要去 Markdown、原始命令代码展示与视觉层级回归（ID-01..05 / IV-01..04）
 *
 *   ID-01..05  未读/已读摘录去 Markdown 含脱敏占位符；空摘录回退与收起；收起询问去 Markdown 与审批回退命令 code；
 *              choice/form 问题剥离归空兜底
 *   IV-01..04  未读/已读标题与指示点层级；已读标题与摘要视觉层级分离；条目表面分隔与选中态切换；
 *              混合场景既有 data-* / aria-* 锚点与悬停按钮 aria-label 完整性
 *
 * `@shuvix/chat-ui` 整份换成替身（同 projectSessionGroupsRunning）；后台任务的口径用 chat-ui 的真函数
 * （taskRunKind / selectBgRunKinds，按相对路径取源码）。selectBgRunKinds 按 tasks 的引用记忆，每个用例写一份新的。
 * 缺省的替身没有 `agent.pendingInputs`（询问表取不到），挂着询问的会话画成普通的一行；用例要卡片时给 `store.api`
 * 换一份带 pendingInputs 的。`useChatStore.subscribe` 是活的（`setActive` 通知它）：放掉留着的那条靠订阅，
 * inboxStore 只订一次（模块级），所以监听集从头到尾不清。替身的 hook 不会让组件重渲染，store 一改就 `rerender()`。
 * 数字键的两个上下文与 `useOptionHotkeys` 取真的（按相对路径）：面板给的 guard 要真的传到表单替身那里。
 * 文件是 `.ts`，一律 createElement。
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import i18n from 'i18next'
import { initReactI18next } from 'react-i18next'
import en from '@shuvix/chat-protocol/i18n/locales/en.json'
import type { TaskInfo, TaskSubject } from '@shuvix/chat-protocol/types/task'
import type { SessionUnread } from '@shuvix/chat-protocol/sessionUnread'
import type {
  AskInputRequest,
  ChoiceInputRequest,
  FormInputRequest,
  InputRequest,
  InputResponse
} from '@shuvix/chat-protocol/types/inputRequest'
import type {
  AssistantBlock,
  AssistantMessage,
  ChatMessage,
  UserTextMessage
} from '@shuvix/chat-protocol/types/chatMessage'
import type { TrackingItem } from '@shuvix/chat-protocol/trackingNotes'

/** getChatApi() 交回的那一份（每个用例一份，同一用例里引用不变） */
interface FakeApi {
  agent: { pendingInputs?: () => Promise<Record<string, InputRequest[]>> }
  session: {
    markRead?: (id: string) => Promise<void>
    markUnread?: (id: string) => Promise<void>
    markAllRead?: () => Promise<void>
  }
  message: { list: (id: string) => Promise<unknown[]> }
}
type StoreListener = (state: unknown, prev: unknown) => void

interface StoreSession {
  id: string
  title: string
  projectId: string | null
  parentId: string | null
  settings: Record<string, unknown>
  createdAt: number
  updatedAt: number
  lastActiveAt: number
}
const store = vi.hoisted(() => ({
  sessions: [] as StoreSession[],
  activeSessionId: null as string | null,
  setActiveSessionId: (_id: string | null) => {},
  /** selectStreamingSessions 的结果 */
  streaming: {} as Record<string, boolean>,
  /** selectAllPendingCounts 的结果 */
  pending: {} as Record<string, number>,
  /** useBgTaskStore 的状态 */
  bg: { tasks: {} as Record<string, TaskInfo> },
  /** useUnreadStore 的状态 */
  unreadState: {
    unread: {} as Record<string, SessionUnread>,
    read: {} as Record<string, SessionUnread>
  },
  /** chatStore 的会话视图切片（在跑的行订了视图才读得到任务列表；缺省没有） */
  sessionViews: {} as Record<string, unknown>,
  /** useSessionView 被叫到的会话 */
  viewSubscriptions: [] as string[],
  /** useChatStore.subscribe 的监听（inboxStore 第一次 hold 时订上，之后一直在） */
  listeners: new Set<StoreListener>(),
  api: { agent: {}, session: {}, message: { list: async () => [] } } as FakeApi,
  respondToInput: (_arg: unknown): Promise<{ success: boolean }> =>
    Promise.resolve({ success: true }),
  /** 表单替身的数字键选了什么：[请求 id, 行] */
  picks: [] as Array<[string, number]>
}))

vi.mock('@shuvix/chat-ui', async () => {
  const bgTasks = await import('../../../chat-ui/src/stores/bgTaskStore')
  const optionRows = await import('../../../chat-ui/src/components/chat/inputs/OptionRows')
  const { createElement: h } = await import('react')
  return {
    RedactedText: ({ text }: { text: string }) => text,
    RedactionSessionProvider: ({ children }: { children: unknown }) => children,
    useChatStore: Object.assign((selector: (s: typeof store) => unknown) => selector(store), {
      getState: () => store,
      subscribe: (listener: StoreListener) => {
        store.listeners.add(listener)
        return () => store.listeners.delete(listener)
      }
    }),
    selectStreamingSessions: (s: typeof store) => s.streaming,
    // 在跑的行下面的任务列表：订视图只记下来，步骤行用真的组件
    useSessionView: (id: string) => {
      store.viewSubscriptions.push(id)
      return { status: 'loading' }
    },
    TaskListSteps: (await import('../../../chat-ui/src/components/chat/TaskListPanel'))
      .TaskListSteps,
    selectAllPendingCounts: (s: typeof store) => s.pending,
    useBgTaskStore: (selector: (s: typeof store.bg) => unknown) => selector(store.bg),
    selectBgRunKinds: bgTasks.selectBgRunKinds,
    taskRunKind: bgTasks.taskRunKind,
    useUnreadStore: (selector: (s: typeof store.unreadState) => unknown) =>
      selector(store.unreadState),
    getChatApi: () => store.api,
    getSessionChannelApi: () => ({
      agent: { respondToInput: (arg: unknown) => store.respondToInput(arg) }
    }),
    // 卡片里的表单：真的数字键 hook（两行），面板的 guard / 区域上下文要传得到这里
    InputRequestForm: ({
      request,
      onResponse
    }: {
      request: InputRequest
      onResponse: (response: InputResponse) => Promise<void>
    }) => {
      optionRows.useOptionHotkeys(2, (i) => store.picks.push([request.id, i]))
      return h(
        'div',
        { 'data-stub-form': request.id },
        h('textarea', { 'data-stub-textarea': '' }),
        h(
          'button',
          {
            type: 'button',
            'data-stub-submit': '',
            onClick: () => void onResponse({ kind: 'choice', selections: ['A'] })
          },
          'Send'
        )
      )
    },
    useChatHost: () => ({ appearance: { focusMode: false } }),
    useAppEvent: () => {},
    copyToClipboard: () => {},
    useDialogClose: () => ({}),
    OptionHotkeyGuardContext: optionRows.OptionHotkeyGuardContext,
    OptionHotkeyScopeContext: optionRows.OptionHotkeyScopeContext,
    OPTION_HOTKEY_SCOPE_ATTR: optionRows.OPTION_HOTKEY_SCOPE_ATTR
  }
})

import { InboxPanel, type InboxPanelProps } from './InboxPanel'
import { ContextMenuProvider } from '../contextmenu/ContextMenuProvider'
import { SidebarViewSwitch } from '../sidebar/SidebarViewSwitch'
import { useInboxSections } from './inboxStore'
import type { InboxTrackingAdapter } from './InboxTracking'

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true

let container: HTMLDivElement
let root: Root

/**
 * 侧栏那枚视图切换的接法（同桌面侧栏）：真的 `useInboxSections()`（不带 held），条数 = 等你回答 + 新回复，
 * 有在等的才带点。原先这里是侧栏的「收件箱」那一行（InboxRow，2026-11-16 删掉）
 */
function SwitchProbe(): React.JSX.Element {
  const { waiting, unread } = useInboxSections()
  return createElement(SidebarViewSwitch, {
    value: 'sessions',
    onChange: () => {},
    inboxAlert: waiting.length > 0,
    inboxCount: waiting.length + unread.length
  })
}
const inboxSegment = (): HTMLElement => {
  const el = container.querySelector<HTMLElement>('[data-sidebar-view="inbox"]')
  if (!el) throw new Error('no inbox segment')
  return el
}

function session(id: string, over: Partial<StoreSession> = {}): StoreSession {
  return {
    id,
    title: `Title ${id}`,
    projectId: null,
    parentId: null,
    settings: {},
    createdAt: 1,
    updatedAt: 1,
    lastActiveAt: 1,
    ...over
  }
}

function bash(
  taskId: string,
  sessionId: string,
  command = `cmd ${taskId}`,
  over: Partial<TaskInfo> = {},
  subjectOver: Partial<TaskSubject> = {}
): TaskInfo {
  return {
    taskId,
    kind: 'bash',
    sessionId,
    title: taskId,
    status: 'running',
    detached: true,
    startedAt: 1,
    endedAt: null,
    subject: {
      kind: 'bash',
      command,
      cwd: '/tmp',
      pid: 1,
      logPath: `/tmp/${taskId}.log`,
      exitCode: null,
      signal: null,
      logCapped: false,
      ...subjectOver
    } as TaskSubject,
    ...over
  }
}
function agentTask(taskId: string, sessionId: string, parentToolCallId?: string): TaskInfo {
  return {
    taskId,
    kind: 'agent',
    sessionId,
    title: taskId,
    status: 'running',
    detached: true,
    startedAt: 1,
    endedAt: null,
    subject: { kind: 'agent', profileName: 'explore', depth: 1, parentToolCallId }
  }
}
const dispatched = (taskId: string, sessionId: string): TaskInfo =>
  agentTask(taskId, sessionId, `call_${taskId}`)
const hookAgent = (taskId: string, sessionId: string): TaskInfo => agentTask(taskId, sessionId)

/** 每次都是一份新的 tasks 对象（selectBgRunKinds 按引用记忆） */
function setTasks(list: TaskInfo[]): void {
  store.bg = { tasks: Object.fromEntries(list.map((t) => [t.taskId, t])) }
}
const unreadEntry = (failed = false): SessionUnread => ({ since: 1, failed, manual: false })
const unreadAt = (since: number, failed = false): SessionUnread => ({
  since,
  failed,
  manual: false
})
const readAt = (since: number, readTime = since + 10, failed = false): SessionUnread => ({
  since,
  failed,
  manual: false,
  readAt: readTime
})

/** 选中换一条：写 store，再像 zustand 那样通知订阅者 (state, prev) */
function setActive(id: string | null): void {
  const prev = { ...store }
  store.activeSessionId = id
  for (const listener of [...store.listeners]) listener(store, prev)
}
/** 产品点开一条会话时调的那个（间谍） */
const selectSpy = vi.fn((id: string | null) => {
  setActive(id)
})

function choice(id: string, createdAt = 0): ChoiceInputRequest {
  return {
    id,
    kind: 'choice',
    toolName: 'ask',
    question: `Question ${id}?`,
    options: [
      { label: 'A', description: '' },
      { label: 'B', description: '' }
    ],
    createdAt
  }
}

async function flush(): Promise<void> {
  for (let i = 0; i < 4; i++) {
    await act(async () => {
      await Promise.resolve()
    })
  }
}

async function mountPage(props?: InboxPanelProps): Promise<void> {
  act(() => root.render(createElement<InboxPanelProps>(InboxPanel, props)))
  await flush()
}
/** 替身的 hook 不重渲染：store 改了之后手动再画一遍 */
async function rerender(): Promise<void> {
  await mountPage()
}

const itemRow = (id: string): HTMLElement | null =>
  container.querySelector<HTMLElement>(`[data-inbox-item="${id}"]`)
function mustRow(id: string): HTMLElement {
  const el = itemRow(id)
  if (!el) throw new Error(`no inbox row for ${id}`)
  return el
}
/** 行首那一格（InboxLine 把它放在与上层对齐的槽里） */
const leading = (row: HTMLElement): HTMLElement =>
  row.firstElementChild?.firstElementChild as HTMLElement
const iconIn = (row: HTMLElement): SVGElement => {
  const svg = row.querySelector<SVGElement>('[data-session-icon]')
  if (!svg) throw new Error('no session icon in the row')
  return svg
}
const has = (el: Element, cls: string): boolean => el.classList.contains(cls)

beforeAll(async () => {
  // jsdom 没有 scrollIntoView（开着的卡片挂上时会滚到它）
  if (!Element.prototype.scrollIntoView) Element.prototype.scrollIntoView = () => {}
  await i18n.use(initReactI18next).init({
    lng: 'en',
    resources: { en: { translation: en } },
    showSupportNotice: false
  })
})

beforeEach(() => {
  store.sessions = []
  store.activeSessionId = null
  store.streaming = {}
  store.pending = {}
  store.unreadState = { unread: {}, read: {} }
  store.sessionViews = {}
  store.viewSubscriptions = []
  store.api = { agent: {}, session: {}, message: { list: async () => [] } }
  store.respondToInput = vi.fn(async () => ({ success: true }))
  store.picks = []
  selectSpy.mockClear()
  store.setActiveSessionId = selectSpy
  setTasks([])
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  ;(document.activeElement as HTMLElement | null)?.blur?.()
})

describe('INP-1 one list, by priority', () => {
  it('INP-1 waiting, then agent working, then background commands only, then replies (unread & read mixed by since desc)', async () => {
    store.sessions = [
      session('A', { lastActiveAt: 300 }),
      session('B', { lastActiveAt: 100 }),
      session('C', { lastActiveAt: 200 }),
      session('D', { lastActiveAt: 400 }),
      session('E', { lastActiveAt: 50 }),
      session('F', { lastActiveAt: 600 })
    ]
    store.pending = { E: 1 }
    store.streaming = { C: true }
    store.unreadState = {
      unread: { D: unreadAt(100) },
      read: { F: readAt(250) }
    }
    setTasks([bash('d1', 'D'), dispatched('b1', 'B'), bash('a1', 'A')])
    await mountPage()

    const order = [
      ...container.querySelectorAll<HTMLElement>('[data-inbox-item],[data-inbox-unread]')
    ].map((el) => el.getAttribute('data-inbox-item') ?? el.getAttribute('data-inbox-unread'))
    expect(order).toEqual(['E', 'C', 'B', 'A', 'F', 'D'])

    expect(mustRow('E').getAttribute('data-inbox-kind')).toBe('waiting')
    expect(mustRow('C').getAttribute('data-run')).toBe('agent')
    expect(mustRow('B').getAttribute('data-run')).toBe('agent')
    expect(mustRow('A').getAttribute('data-run')).toBe('resident')
    expect(itemRow('D')).toBeNull()
    expect(
      container.querySelector('[data-inbox-unread="F"]')?.hasAttribute('data-inbox-read')
    ).toBe(true)
    expect(
      container.querySelector('[data-inbox-unread="D"]')?.hasAttribute('data-inbox-read')
    ).toBe(false)
  })
})

describe('INP-2 / INP-3 the leading glyph', () => {
  it('INP-2 agent working (turn plus an open command): blue, solid, breathing; no command preview', async () => {
    store.sessions = [session('S')]
    store.streaming = { S: true }
    setTasks([bash('t1', 'S')])
    await mountPage()
    const row = mustRow('S')
    const cell = leading(row)
    expect(cell.getAttribute('role')).toBe('img')
    expect(cell.getAttribute('aria-label')).toBe(en.sidebar.runAgent)
    expect(cell.getAttribute('title')).toBe(en.sidebar.runAgent)
    const svg = iconIn(row)
    expect(svg.getAttribute('data-session-icon')).toBe('chat')
    expect(svg.getAttribute('data-run')).toBe('agent')
    expect(svg.getAttribute('fill')).toBe('currentColor')
    for (const cls of ['text-accent', 'animate-pulse', 'motion-reduce:animate-none']) {
      expect(has(svg, cls), cls).toBe(true)
    }
    expect(row.querySelector('[data-inbox-commands]')).toBeNull()
  })

  it('INP-3 background commands only: green, solid, still', async () => {
    store.sessions = [session('S')]
    setTasks([bash('t1', 'S')])
    await mountPage()
    const row = mustRow('S')
    const cell = leading(row)
    expect(cell.getAttribute('aria-label')).toBe(en.sidebar.runResident)
    expect(cell.getAttribute('title')).toBe(en.sidebar.runResident)
    const svg = iconIn(row)
    expect(svg.getAttribute('data-run')).toBe('resident')
    expect(svg.getAttribute('fill')).toBe('currentColor')
    expect(has(svg, 'text-success')).toBe(true)
    expect(has(svg, 'animate-pulse')).toBe(false)
  })
})

describe('INP-4 shape by session type', () => {
  it.each<[string, Record<string, unknown>, string]>([
    ['trigger run', { triggerRun: true }, 'trigger'],
    ['bot', { bot: 'b' }, 'bot'],
    ['notebook', { notebookPath: 'n.md' }, 'notebook'],
    ['trigger run of a bot', { triggerRun: true, bot: 'b' }, 'trigger'],
    ['plain', {}, 'chat']
  ])('INP-4 %s → %s', async (_label, settings, shape) => {
    store.sessions = [session('S', { settings })]
    store.streaming = { S: true }
    await mountPage()
    expect(iconIn(mustRow('S')).getAttribute('data-session-icon')).toBe(shape)
  })

  it('INP-4 plain with an idle child in the store → family, solid', async () => {
    store.sessions = [session('S'), session('K', { parentId: 'S' })]
    store.streaming = { S: true }
    await mountPage()
    const svg = iconIn(mustRow('S'))
    expect(svg.getAttribute('data-session-icon')).toBe('family')
    expect(has(svg, 'lucide-messages-square-solid')).toBe(true)
  })
})

describe('INP-5 the background-command preview', () => {
  it('INP-5 the first open command, first line trimmed, then +N', async () => {
    store.sessions = [session('S'), session('O')]
    setTasks([
      bash('t1', 'S', '  tail -f log  ', { startedAt: 1 }),
      bash('t2', 'S', 'npm run dev\n--port 3000', { startedAt: 2 }),
      bash('t3', 'S', 'echo done', { startedAt: 3, status: 'done', endedAt: 4 }),
      bash('t4', 'S', 'top', { startedAt: 4 }, { host: 'devbox', pid: -1 }),
      bash('o1', 'O', 'other', { startedAt: 0 })
    ])
    await mountPage()
    const preview = mustRow('S').querySelector<HTMLElement>('[data-inbox-commands]')
    expect(preview?.getAttribute('data-inbox-commands')).toBe('3')
    expect(preview!.querySelector('.font-mono')?.textContent).toBe('tail -f log')
    const more = [...preview!.children].find((el) => !el.classList.contains('font-mono'))
    expect(more?.textContent).toBe(' +2')
  })

  it('INP-5 a single command: its first line, no +N', async () => {
    store.sessions = [session('S')]
    setTasks([bash('t2', 'S', 'npm run dev\n--port 3000', { startedAt: 2 })])
    await mountPage()
    const preview = mustRow('S').querySelector<HTMLElement>('[data-inbox-commands]')
    expect(preview?.getAttribute('data-inbox-commands')).toBe('1')
    expect(preview!.querySelector('.font-mono')?.textContent).toBe('npm run dev')
    expect(preview!.textContent).toBe('npm run dev')
  })
})

describe('INP-6 what does not count', () => {
  it.each<[string, () => TaskInfo]>([
    ['only a hook-agent task', () => hookAgent('h1', 'S')],
    ['only a finished bash', () => bash('t1', 'S', 'x', { status: 'done', endedAt: 2 })]
  ])('INP-6 %s → not listed, the page is empty', async (_label, make) => {
    store.sessions = [session('S')]
    setTasks([make()])
    await mountPage()
    expect(itemRow('S')).toBeNull()
    expect(container.querySelector('[data-inbox-empty]')).not.toBeNull()
  })
})

describe('INP-7 a waiting row', () => {
  it('INP-7 asks + turn + command: one waiting row, no session icon, the ask count as preview', async () => {
    store.sessions = [session('S')]
    store.pending = { S: 1 }
    store.streaming = { S: true }
    setTasks([bash('t1', 'S')])
    await mountPage()
    expect(container.querySelectorAll('[data-inbox-item]')).toHaveLength(1)
    const row = mustRow('S')
    expect(row.getAttribute('data-inbox-kind')).toBe('waiting')
    expect(row.getAttribute('data-run')).toBe('agent')
    expect(row.querySelector('[data-session-icon]')).toBeNull()
    expect(row.textContent).toContain(en.inbox.asks_one.replace('{{count}}', '1'))
  })
})

describe('INP-8 an idle family head', () => {
  it('INP-8 outline head, pips running + resident, children folded until the toggle', async () => {
    store.sessions = [
      session('R'),
      session('K1', { parentId: 'R', createdAt: 2 }),
      session('K2', { parentId: 'R', createdAt: 3 })
    ]
    setTasks([bash('k1', 'K1', 'serve'), dispatched('k2', 'K2')])
    await mountPage()

    const head = container.querySelector<HTMLElement>('[data-inbox-family-head="R"]')
    expect(head).not.toBeNull()
    const svg = iconIn(head!)
    expect(svg.getAttribute('data-session-icon')).toBe('family')
    expect(has(svg, 'lucide-messages-square')).toBe(true)
    expect(has(svg, 'lucide-messages-square-solid')).toBe(false)
    expect(has(svg, 'text-text-tertiary')).toBe(true)
    expect(svg.hasAttribute('data-run')).toBe(false)

    const pips = [...head!.querySelectorAll('[data-pip]')].map((p) => p.getAttribute('data-pip'))
    expect(pips).toEqual(['running', 'resident'])
    const toggle = head!.querySelector<HTMLButtonElement>('[data-inbox-family-toggle]')
    expect(toggle?.getAttribute('aria-expanded')).toBe('false')
    expect(itemRow('K1')).toBeNull()
    expect(itemRow('K2')).toBeNull()

    act(() => toggle!.click())
    expect(mustRow('K2').getAttribute('data-run')).toBe('agent')
    expect(mustRow('K1').getAttribute('data-run')).toBe('resident')
    expect(mustRow('K1').querySelector('[data-inbox-commands]')).not.toBeNull()
  })
})

describe('INP-9 a resident parent with a running child', () => {
  it('INP-9 green solid family icon, one running pip, ranked before another resident family', async () => {
    store.sessions = [
      session('R', { lastActiveAt: 100 }),
      session('K', { parentId: 'R', lastActiveAt: 200 }),
      session('O', { lastActiveAt: 900 })
    ]
    store.streaming = { K: true }
    setTasks([bash('r1', 'R'), bash('o1', 'O')])
    await mountPage()

    const row = mustRow('R')
    expect(row.getAttribute('data-run')).toBe('resident')
    const svg = iconIn(row)
    expect(svg.getAttribute('data-session-icon')).toBe('family')
    expect(has(svg, 'lucide-messages-square-solid')).toBe(true)
    expect(has(svg, 'text-success')).toBe(true)
    const pips = [...row.querySelectorAll('[data-pip]')].map((p) => p.getAttribute('data-pip'))
    expect(pips).toEqual(['running'])

    const order = [...container.querySelectorAll<HTMLElement>('[data-inbox-item]')].map((el) =>
      el.getAttribute('data-inbox-item')
    )
    expect(order.indexOf('R')).toBeGreaterThanOrEqual(0)
    expect(order.indexOf('R')).toBeLessThan(order.indexOf('O'))
  })
})

describe('INP-10 resident with a failed new reply', () => {
  it('INP-10 only the unread row, marked failed, with a red dot', async () => {
    store.sessions = [session('S')]
    store.unreadState = { unread: { S: unreadEntry(true) }, read: {} }
    setTasks([bash('t1', 'S')])
    await mountPage()
    expect(itemRow('S')).toBeNull()
    const rows = container.querySelectorAll<HTMLElement>('[data-inbox-unread]')
    expect(rows).toHaveLength(1)
    const row = rows[0]
    expect(row.getAttribute('data-inbox-unread')).toBe('S')
    expect(row.hasAttribute('data-inbox-failed')).toBe(true)
    expect(leading(row).querySelector('.bg-error')).not.toBeNull()
  })
})

describe('INP-11 the sidebar inbox count', () => {
  const mountRow = (): HTMLElement => {
    act(() => root.render(createElement(SwitchProbe)))
    return inboxSegment()
  }

  it.each<[string, () => void, string, boolean]>([
    [
      'resident + unread',
      () => {
        setTasks([bash('t1', 'S')])
        store.unreadState = { unread: { S: unreadEntry() }, read: {} }
      },
      '1',
      false
    ],
    ['resident only', () => setTasks([bash('t1', 'S')]), '0', false],
    [
      'background agent + unread',
      () => {
        setTasks([dispatched('d1', 'S')])
        store.unreadState = { unread: { S: unreadEntry() }, read: {} }
      },
      '0',
      false
    ],
    [
      'asks + resident',
      () => {
        setTasks([bash('t1', 'S')])
        store.pending = { S: 1 }
      },
      '1',
      true
    ]
  ])('INP-11 %s', (_label, arrange, count, alert) => {
    store.sessions = [session('S')]
    arrange()
    const el = mountRow()
    expect(el.getAttribute('data-inbox-count')).toBe(count)
    expect(el.querySelector('[data-view-alert]') !== null).toBe(alert)
  })
})

// ─── 已读历史持久留存与选中态（INP-R / INH） ──────────────────────────────────────

const unreadRow = (id: string): HTMLElement | null =>
  container.querySelector<HTMLElement>(`[data-inbox-unread="${id}"]`)
function mustUnread(id: string): HTMLElement {
  const el = unreadRow(id)
  if (!el) throw new Error(`no unread row for ${id}`)
  return el
}
/** 行里点开会话的那颗按钮（行首那一格不是按钮时，它就是行里的第一颗） */
const openButtonOf = (row: HTMLElement): HTMLButtonElement => {
  const el = row.querySelector<HTMLButtonElement>('button')
  if (!el) throw new Error('no open button in the row')
  return el
}
/** 上层那一行：标题 + 时间 */
const firstLine = (row: HTMLElement): HTMLElement =>
  openButtonOf(row).firstElementChild as HTMLElement
const titleOf = (row: HTMLElement): HTMLElement => firstLine(row).firstElementChild as HTMLElement
const metaOf = (row: HTMLElement): HTMLElement => firstLine(row).lastElementChild as HTMLElement
const unreadOrder = (): string[] =>
  [...container.querySelectorAll<HTMLElement>('[data-inbox-unread]')].map(
    (el) => el.getAttribute('data-inbox-unread')!
  )
const panelRoot = (): HTMLElement => {
  const el = container.querySelector<HTMLElement>('[data-inbox-panel]')
  if (!el) throw new Error('no inbox panel')
  return el
}
const isSelected = (el: Element): boolean =>
  el.getAttribute('aria-current') === 'true' && el.getAttribute('data-selected') === ''

const S_UNREAD = unreadAt(200)
const U_UNREAD = unreadAt(100)

describe('INP-R1 opening unread turns it read in place and keeps it after switching away', () => {
  it('INP-R1 keeps order, shows data-inbox-read, normal session icon, non-bold title, and stays after switching to another session', async () => {
    store.sessions = [session('S'), session('U'), session('T')]
    store.unreadState = { unread: { S: S_UNREAD, U: U_UNREAD }, read: {} }
    store.api.session.markRead = vi.fn(async () => {})
    store.api.session.markUnread = vi.fn(async () => {})
    await mountPage()

    const timeBefore = metaOf(mustUnread('S')).textContent
    act(() => openButtonOf(mustUnread('S')).click())
    expect(selectSpy.mock.calls).toEqual([['S']])
    expect(container.querySelector('[data-inbox-panel]')).not.toBeNull()

    // 主进程把 S 写上 readAt，从 unread 挪到 read
    store.unreadState = {
      unread: { U: U_UNREAD },
      read: { S: { ...S_UNREAD, readAt: 500 } }
    }
    await rerender()

    expect(unreadOrder()).toEqual(['S', 'U'])
    const s = mustUnread('S')
    expect(s.hasAttribute('data-inbox-read')).toBe(true)
    expect(isSelected(s)).toBe(true)
    expect(titleOf(s).classList.contains('font-semibold')).toBe(false)
    const icon = leading(s).querySelector<SVGElement>('[data-session-icon="chat"]')
    expect(icon).not.toBeNull()
    expect(icon!.getAttribute('fill')).toBe('currentColor')
    expect(has(icon!, 'text-accent')).toBe(true)
    expect(leading(s).querySelector('.bg-accent')).toBeNull()
    expect(metaOf(s).textContent).toBe(timeBefore)

    // U 保持未读样式
    const u = mustUnread('U')
    expect(u.hasAttribute('data-inbox-read')).toBe(false)
    expect(u.hasAttribute('aria-current')).toBe(false)
    expect(titleOf(u).classList.contains('font-semibold')).toBe(true)
    expect(leading(u).querySelector('.bg-accent')).not.toBeNull()

    // 切走会话后，S 依然留在列表里（且不再高亮选中，图标回到非激活态）
    act(() => setActive('T'))
    await rerender()
    expect(unreadOrder()).toEqual(['S', 'U'])
    const sAfter = mustUnread('S')
    expect(sAfter.hasAttribute('data-inbox-read')).toBe(true)
    expect(sAfter.hasAttribute('aria-current')).toBe(false)
    expect(sAfter.hasAttribute('data-selected')).toBe(false)
  })
})

describe('INP-R2 hover action buttons for unread vs read rows', () => {
  it('INP-R2 unread row renders mark-read calling markRead; read row renders mark-unread calling markUnread; omitted when API missing', async () => {
    const markRead = vi.fn(async () => {})
    const markUnread = vi.fn(async () => {})
    store.sessions = [session('U'), session('R')]
    store.unreadState = {
      unread: { U: unreadAt(200) },
      read: { R: readAt(100, 150) }
    }
    store.api.session.markRead = markRead
    store.api.session.markUnread = markUnread
    await mountPage()

    const readBtn = container.querySelector<HTMLButtonElement>('[data-inbox-mark-read="U"]')
    const unreadBtn = container.querySelector<HTMLButtonElement>('[data-inbox-mark-unread="R"]')
    expect(readBtn).not.toBeNull()
    expect(unreadBtn).not.toBeNull()
    expect(container.querySelector('[data-inbox-mark-unread="U"]')).toBeNull()
    expect(container.querySelector('[data-inbox-mark-read="R"]')).toBeNull()

    act(() => readBtn!.click())
    expect(markRead).toHaveBeenCalledWith('U')
    act(() => unreadBtn!.click())
    expect(markUnread).toHaveBeenCalledWith('R')

    // 无对应 API 时不渲染
    store.api.session = {}
    await rerender()
    expect(container.querySelector('[data-inbox-mark-read]')).toBeNull()
    expect(container.querySelector('[data-inbox-mark-unread]')).toBeNull()
  })
})

describe('INP-R3 mark all read button visibility', () => {
  it('INP-R3 only read history → no button', async () => {
    store.sessions = [session('R')]
    store.unreadState = { unread: {}, read: { R: readAt(200, 300) } }
    store.api.session.markAllRead = vi.fn(async () => {})
    await mountPage()
    expect(mustUnread('R').hasAttribute('data-inbox-read')).toBe(true)
    expect(container.querySelector('[data-inbox-mark-all-read]')).toBeNull()
  })

  it('INP-R3 live unread + markAllRead API → button shown and fires once per click', async () => {
    const markAllRead = vi.fn(async () => {})
    store.sessions = [session('R'), session('U')]
    store.unreadState = { unread: { U: U_UNREAD }, read: { R: readAt(200, 300) } }
    store.api.session.markAllRead = markAllRead
    await mountPage()
    const button = container.querySelector<HTMLButtonElement>('[data-inbox-mark-all-read]')
    expect(button).not.toBeNull()
    act(() => button!.click())
    expect(markAllRead).toHaveBeenCalledTimes(1)
  })

  it('INP-R3 live unread without markAllRead API → no button', async () => {
    store.sessions = [session('U')]
    store.unreadState = { unread: { U: U_UNREAD }, read: {} }
    await mountPage()
    expect(unreadRow('U')).not.toBeNull()
    expect(container.querySelector('[data-inbox-mark-all-read]')).toBeNull()
  })
})

describe('INP-R4 read-only history is not empty state', () => {
  it('INP-R4 renders sessions section and read row without empty state', async () => {
    store.sessions = [session('R')]
    store.unreadState = { unread: {}, read: { R: readAt(200, 300) } }
    await mountPage()
    expect(container.querySelector('[data-inbox-empty]')).toBeNull()
    expect(container.querySelector('[data-inbox-section="sessions"]')).not.toBeNull()
    expect(mustUnread('R').hasAttribute('data-inbox-read')).toBe(true)
  })
})

describe('INP-R5 sidebar inbox badge excludes read history', () => {
  it('INP-R5 SwitchProbe does not count read rows in data-inbox-count; live unread is counted', async () => {
    store.sessions = [session('R'), session('U')]
    store.unreadState = { unread: {}, read: { R: readAt(200, 300) } }
    const both = (): void =>
      act(() =>
        root.render(
          createElement('div', null, createElement(SwitchProbe), createElement(InboxPanel))
        )
      )
    both()
    await flush()
    expect(inboxSegment().getAttribute('data-inbox-count')).toBe('0')
    expect(mustUnread('R').hasAttribute('data-inbox-read')).toBe(true)

    store.unreadState = { unread: { U: U_UNREAD }, read: { R: readAt(200, 300) } }
    both()
    await flush()
    expect(inboxSegment().getAttribute('data-inbox-count')).toBe('1')
  })
})

describe('INP-R6 parent-child pips and family placement with read history', () => {
  it('INP-R6 distinguishes read vs unread child pips; idle parent head with only read child; read parent + running child lands in running', async () => {
    store.sessions = [
      // 家庭 1：P1 停着，子 K 已读 + 子 L 未读
      session('P1'),
      session('K', { parentId: 'P1' }),
      session('L', { parentId: 'P1' }),
      // 家庭 2：P2 停着，仅有已读子会话 M
      session('P2'),
      session('M', { parentId: 'P2' }),
      // 家庭 3：P3 已读 + 子 R 在跑 → 整家归入运行中，排在回复前
      session('P3'),
      session('R', { parentId: 'P3' })
    ]
    store.streaming = { R: true }
    store.unreadState = {
      unread: { L: unreadAt(100) },
      read: { K: readAt(300, 310), M: readAt(50, 60), P3: readAt(10, 20) }
    }
    await mountPage()

    // P1 的圆点：K(read) 在前，L(unread) 在后
    const head1 = container.querySelector<HTMLElement>('[data-inbox-family-head="P1"]')!
    const pips1 = [...head1.querySelectorAll<HTMLElement>('[data-pip]')]
    expect(pips1.map((p) => p.getAttribute('data-pip'))).toEqual(['read', 'unread'])
    expect(has(pips1[0], 'bg-text-tertiary/50')).toBe(true)
    expect(has(pips1[1], 'bg-accent')).toBe(true)

    // P2 仅有已读子会话，也渲染父抬头与灰色圆点
    const head2 = container.querySelector<HTMLElement>('[data-inbox-family-head="P2"]')!
    expect(head2).not.toBeNull()
    expect(
      [...head2.querySelectorAll('[data-pip]')].map((p) => p.getAttribute('data-pip'))
    ).toEqual(['read'])

    // P3 已读 + 子 R 在跑 → P3 行本身带 data-inbox-read 与 running 圆点，且排在 P1/P2 之前
    const head3 = mustUnread('P3')
    expect(head3.hasAttribute('data-inbox-read')).toBe(true)
    expect(head3.querySelector('[data-pip="running"]')).not.toBeNull()
    expect(itemRow('R')).toBeNull()

    const headsOrder = [
      ...container.querySelectorAll<HTMLElement>(
        '[data-inbox-unread="P3"],[data-inbox-family-head="P1"],[data-inbox-family-head="P2"]'
      )
    ].map((el) => el.getAttribute('data-inbox-unread') ?? el.getAttribute('data-inbox-family-head'))
    expect(headsOrder).toEqual(['P3', 'P1', 'P2'])
  })
})

describe('INP-R7 failed unread becomes read', () => {
  it('INP-R7 clears data-inbox-failed and red dot, drawing the session type icon instead', async () => {
    store.sessions = [session('B', { settings: { bot: 'helper' } })]
    store.unreadState = { unread: { B: unreadAt(200, true) }, read: {} }
    await mountPage()

    const before = mustUnread('B')
    expect(before.hasAttribute('data-inbox-failed')).toBe(true)
    expect(leading(before).querySelector('.bg-error')).not.toBeNull()

    store.unreadState = { unread: {}, read: { B: readAt(200, 300, true) } }
    await rerender()

    const after = mustUnread('B')
    expect(after.hasAttribute('data-inbox-read')).toBe(true)
    expect(after.hasAttribute('data-inbox-failed')).toBe(false)
    expect(leading(after).querySelector('.bg-error')).toBeNull()
    expect(iconIn(after).getAttribute('data-session-icon')).toBe('bot')
  })
})

describe('INP-R8 unread → read transition with same since does not refetch message.list', () => {
  it('INP-R8 calls message.list once and keeps excerpt across unread → read transition', async () => {
    const listSpy = vi.fn(async () => [
      { id: 'm1', role: 'assistant', content: 'Finished!', blocks: [] }
    ])
    store.sessions = [session('S')]
    store.unreadState = { unread: { S: S_UNREAD }, read: {} }
    store.api.message.list = listSpy
    await mountPage()

    expect(listSpy).toHaveBeenCalledTimes(1)
    expect(mustUnread('S').textContent).toContain('Finished!')

    store.unreadState = { unread: {}, read: { S: { ...S_UNREAD, readAt: 500 } } }
    await rerender()

    expect(listSpy).toHaveBeenCalledTimes(1)
    expect(mustUnread('S').hasAttribute('data-inbox-read')).toBe(true)
    expect(mustUnread('S').textContent).toContain('Finished!')
  })
})

describe('INP-R9 opening a read row selects it and keeps panel open', () => {
  it('INP-R9 clicking a read row selects it with aria-current="true" & data-selected="" without closing panel', async () => {
    store.sessions = [session('R')]
    store.unreadState = { unread: {}, read: { R: readAt(200, 300) } }
    await mountPage()

    expect(isSelected(mustUnread('R'))).toBe(false)
    act(() => openButtonOf(mustUnread('R')).click())
    expect(selectSpy.mock.calls).toEqual([['R']])
    await rerender()

    expect(container.querySelector('[data-inbox-panel]')).not.toBeNull()
    expect(isSelected(mustUnread('R'))).toBe(true)
  })
})

describe('INH-7 selected while still unread', () => {
  it('INH-7 the open session with a live unread: selected, but bold with dot and ✓', async () => {
    store.sessions = [session('S')]
    store.unreadState = { unread: { S: S_UNREAD }, read: {} }
    store.api.session.markRead = vi.fn(async () => {})
    store.activeSessionId = 'S'
    await mountPage()
    const s = mustUnread('S')
    expect(isSelected(s)).toBe(true)
    expect(s.hasAttribute('data-inbox-read')).toBe(false)
    expect(titleOf(s).classList.contains('font-semibold')).toBe(true)
    expect(leading(s).querySelector('.bg-accent')).not.toBeNull()
    expect(container.querySelector('[data-inbox-mark-read="S"]')).not.toBeNull()
  })
})

describe('INH-13 the selected row, by row kind', () => {
  it.each<[string, () => void, string]>([
    [
      'a live unread row',
      () => {
        store.sessions = [session('X'), session('O')]
        store.unreadState = { unread: { X: S_UNREAD }, read: {} }
        store.streaming = { O: true }
      },
      '[data-inbox-unread="X"]'
    ],
    [
      'a read row',
      () => {
        store.sessions = [session('X'), session('O')]
        store.unreadState = { unread: {}, read: { X: readAt(200, 300) } }
        store.streaming = { O: true }
      },
      '[data-inbox-unread="X"][data-inbox-read]'
    ],
    [
      'a running row',
      () => {
        store.sessions = [session('X'), session('O')]
        store.streaming = { X: true, O: true }
      },
      '[data-inbox-item="X"][data-run="agent"]'
    ],
    [
      'a waiting row without pendingInputs',
      () => {
        store.sessions = [session('X'), session('O')]
        store.pending = { X: 1 }
        store.streaming = { O: true }
      },
      '[data-inbox-item="X"][data-inbox-kind="waiting"]'
    ],
    [
      'a collapsed ask row (another session’s ask is the open one)',
      () => {
        store.sessions = [
          session('Y', { lastActiveAt: 900 }),
          session('X', { lastActiveAt: 100 }),
          session('O')
        ]
        store.pending = { X: 1, Y: 1 }
        store.streaming = { O: true }
        store.api.agent.pendingInputs = async () => ({ X: [choice('qx')], Y: [choice('qy')] })
      },
      '[data-inbox-ask-session="X"]'
    ],
    [
      'an idle family head',
      () => {
        store.sessions = [session('X'), session('K', { parentId: 'X' }), session('O')]
        store.streaming = { K: true, O: true }
      },
      '[data-inbox-family-head="X"]'
    ]
  ])('INH-13 %s', async (_label, arrange, selector) => {
    arrange()
    store.activeSessionId = 'X'
    await mountPage()
    const target = container.querySelector<HTMLElement>(selector)
    expect(target).not.toBeNull()
    expect(isSelected(target!)).toBe(true)
    expect([...container.querySelectorAll('[aria-current]')]).toEqual([target])
    expect([...container.querySelectorAll('[data-selected]')]).toEqual([target])
  })
})

describe('INH-15 clicking rows opens the session; the panel stays', () => {
  it('INH-15 a running row and a family head call setActiveSessionId once each', async () => {
    store.sessions = [session('A'), session('R'), session('K', { parentId: 'R' })]
    store.streaming = { A: true, K: true }
    await mountPage()
    act(() => openButtonOf(mustRow('A')).click())
    expect(selectSpy.mock.calls).toEqual([['A']])
    expect(container.querySelector('[data-inbox-panel]')).not.toBeNull()

    selectSpy.mockClear()
    const head = container.querySelector<HTMLElement>('[data-inbox-family-head="R"]')!
    act(() => openButtonOf(head).click())
    expect(selectSpy.mock.calls).toEqual([['R']])
    expect(container.querySelector('[data-inbox-panel]')).not.toBeNull()
  })

  it('IN-A2 the expanded ask card marks its title span with data-inbox-card-title', async () => {
    store.sessions = [session('Y', { lastActiveAt: 900 })]
    store.pending = { Y: 1 }
    store.api.agent.pendingInputs = async () => ({ Y: [choice('qy')] })
    await mountPage()
    const card = container.querySelector<HTMLElement>('[data-inbox-card-session="Y"]')!
    const titles = card.querySelectorAll<HTMLElement>('[data-inbox-card-title]')
    expect(titles).toHaveLength(1)
    expect(titles[0].tagName).toBe('SPAN')
    expect(titles[0].textContent).toBe('Title Y')
    expect(card.querySelector('[data-inbox-collapse]')!.contains(titles[0])).toBe(true)
  })

  it('INH-15 a collapsed ask row expands in place without opening; the card ↗ opens the session', async () => {
    store.sessions = [session('Y', { lastActiveAt: 900 }), session('X', { lastActiveAt: 100 })]
    store.pending = { X: 1, Y: 1 }
    store.api.agent.pendingInputs = async () => ({ X: [choice('qx')], Y: [choice('qy')] })
    await mountPage()
    expect(container.querySelector('[data-inbox-card-session="Y"]')).not.toBeNull()
    const row = container.querySelector<HTMLElement>('[data-inbox-ask-session="X"]')!
    act(() => openButtonOf(row).click())
    const card = container.querySelector<HTMLElement>('[data-inbox-card-session="X"]')
    expect(card).not.toBeNull()
    expect(selectSpy).not.toHaveBeenCalled()

    act(() => card!.querySelector<HTMLButtonElement>('[data-inbox-open-session]')!.click())
    expect(selectSpy.mock.calls).toEqual([['X']])
    expect(container.querySelector('[data-inbox-panel]')).not.toBeNull()
  })
})

describe('INH-19 one line or two', () => {
  const lines = (row: HTMLElement): number => openButtonOf(row).children.length

  it('INH-19 agent running → 1 line; resident with a command → 2', async () => {
    store.sessions = [session('A'), session('B')]
    store.streaming = { A: true }
    setTasks([bash('t1', 'B', 'npm run dev')])
    await mountPage()
    expect(lines(mustRow('A'))).toBe(1)
    expect(lines(mustRow('B'))).toBe(2)
  })

  it.each<[string, unknown[], number]>([
    [
      'an assistant message with text',
      [{ id: 'm1', role: 'assistant', content: 'Done.', blocks: [] }],
      2
    ],
    ['no messages', [], 1]
  ])('INH-19 unread row, message.list returns %s → %d line(s)', async (_label, messages, n) => {
    store.sessions = [session('S')]
    store.unreadState = { unread: { S: S_UNREAD }, read: {} }
    store.api.message.list = async () => messages
    await mountPage()
    expect(lines(mustUnread('S'))).toBe(n)
  })
})

// ─── 按键只在焦点落在面板里时归它（INK） ──────────────────────────────────────

/** 在此刻的焦点（没有就 body）上按一下；回「被拦下了没有」 */
function pressKey(key: string, target?: Element): boolean {
  const at = target ?? document.activeElement ?? document.body
  let dispatched = true
  act(() => {
    dispatched = at.dispatchEvent(
      new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, composed: true })
    )
  })
  return !dispatched
}
const openCard = (): string | null =>
  container.querySelector('[data-inbox-card-session]')?.getAttribute('data-inbox-card-session') ??
  null

async function arrangeTwoAsks(): Promise<void> {
  store.sessions = [session('S1', { lastActiveAt: 900 }), session('S2', { lastActiveAt: 100 })]
  store.pending = { S1: 1, S2: 1 }
  store.api.agent.pendingInputs = async () => ({ S1: [choice('q1')], S2: [choice('q2')] })
  await mountPage()
}

describe('INK-1 / INK-2 J, K and Enter', () => {
  it('INK-1 J on the body does nothing; J / K with focus in the panel step through the asks', async () => {
    await arrangeTwoAsks()
    expect(openCard()).toBe('S1')
    ;(document.activeElement as HTMLElement | null)?.blur?.()
    expect(pressKey('j', document.body)).toBe(false)
    expect(openCard()).toBe('S1')

    panelRoot().focus()
    expect(document.activeElement).toBe(panelRoot())
    expect(pressKey('j')).toBe(true)
    expect(openCard()).toBe('S2')
    expect(pressKey('k')).toBe(true)
    expect(openCard()).toBe('S1')
  })

  it('INK-2 with everything collapsed: Enter on the body is ignored, on the panel opens S1, on a row button is left alone', async () => {
    await arrangeTwoAsks()
    act(() => container.querySelector<HTMLButtonElement>('[data-inbox-collapse]')!.click())
    expect(openCard()).toBeNull()

    expect(pressKey('Enter', document.body)).toBe(false)
    expect(openCard()).toBeNull()

    panelRoot().focus()
    expect(pressKey('Enter')).toBe(true)
    expect(openCard()).toBe('S1')

    act(() => container.querySelector<HTMLButtonElement>('[data-inbox-collapse]')!.click())
    expect(openCard()).toBeNull()
    const rowButton = openButtonOf(
      container.querySelector<HTMLElement>('[data-inbox-ask-session="S1"]')!
    )
    rowButton.focus()
    expect(document.activeElement).toBe(rowButton)
    expect(pressKey('Enter')).toBe(false)
    expect(openCard()).toBeNull()
  })
})

describe('INK-3 digit keys on the open card', () => {
  it('INK-3 only with focus in the panel, never while typing', async () => {
    store.sessions = [session('S1')]
    store.pending = { S1: 1 }
    store.api.agent.pendingInputs = async () => ({ S1: [choice('q1')] })
    await mountPage()
    expect(container.querySelector('[data-stub-form="q1"]')).not.toBeNull()
    ;(document.activeElement as HTMLElement | null)?.blur?.()
    expect(pressKey('1', document.body)).toBe(false)
    expect(store.picks).toEqual([])

    panelRoot().focus()
    expect(pressKey('1')).toBe(true)
    expect(store.picks).toEqual([['q1', 0]])

    const textarea = container.querySelector<HTMLTextAreaElement>('[data-stub-textarea]')!
    textarea.focus()
    expect(document.activeElement).toBe(textarea)
    pressKey('1')
    expect(store.picks).toEqual([['q1', 0]])
  })
})

describe('INK-8 focus is handed back when another session opens', () => {
  it('INK-8 focus in the panel is blurred on a switch; focus outside is left alone', async () => {
    store.sessions = [session('A'), session('B')]
    store.streaming = { A: true, B: true }
    await mountPage()
    const button = openButtonOf(mustRow('A'))
    button.focus()
    expect(document.activeElement).toBe(button)
    act(() => setActive('B'))
    await rerender()
    expect(document.activeElement).toBe(document.body)

    const outside = document.createElement('button')
    document.body.appendChild(outside)
    try {
      outside.focus()
      expect(document.activeElement).toBe(outside)
      act(() => setActive('A'))
      await rerender()
      expect(document.activeElement).toBe(outside)
    } finally {
      outside.remove()
    }
  })
})

describe('inbox asks beside the main conversation', () => {
  async function mountAsks(pending: Record<string, ChoiceInputRequest[]>): Promise<void> {
    const entries = Object.entries(pending)
    store.sessions = entries.map(([id], index) =>
      session(id, { lastActiveAt: entries.length - index })
    )
    store.pending = Object.fromEntries(entries.map(([id, requests]) => [id, requests.length]))
    store.activeSessionId = 'A'
    store.api.agent.pendingInputs = async () => pending
    await mountPage({ chatVisible: true })
  }

  const summaries = (id: string): HTMLElement[] => [
    ...container.querySelectorAll<HTMLElement>(`[data-inbox-ask-session="${id}"]`)
  ]

  it('summarizes every ask from the active session and opens the first other ask, including after collapse', async () => {
    await mountAsks({ A: [choice('a1'), choice('a2')], B: [choice('b1')] })

    expect(summaries('A').map((row) => row.textContent)).toEqual([
      expect.stringContaining('Question a1?'),
      expect.stringContaining('Question a2?')
    ])
    expect(openCard()).toBe('B')

    act(() => container.querySelector<HTMLButtonElement>('[data-inbox-collapse]')!.click())
    expect(openCard()).toBeNull()

    panelRoot().focus()
    expect(pressKey('Enter')).toBe(true)
    expect(openCard()).toBe('B')
    await flush()
  })

  it('skips the active session when stepping or submitting and leaves no card when only that session remains', async () => {
    await mountAsks({ B: [choice('b1')], A: [choice('a1')], C: [choice('c1')] })
    expect(openCard()).toBe('B')

    panelRoot().focus()
    expect(pressKey('j')).toBe(true)
    expect(openCard()).toBe('C')
    expect(pressKey('k')).toBe(true)
    expect(openCard()).toBe('B')

    const submit = async (): Promise<void> => {
      await act(async () =>
        container.querySelector<HTMLButtonElement>('[data-stub-submit]')!.click()
      )
    }
    await submit()
    expect(store.respondToInput).toHaveBeenCalledExactlyOnceWith({
      sessionId: 'B',
      requestId: 'b1',
      response: { kind: 'choice', selections: ['A'] }
    })
    expect(openCard()).toBe('C')
    await submit()
    expect(store.respondToInput).toHaveBeenNthCalledWith(2, {
      sessionId: 'C',
      requestId: 'c1',
      response: { kind: 'choice', selections: ['A'] }
    })
    expect(container.querySelectorAll('[data-inbox-ask-session]')).toHaveLength(1)
    expect(summaries('A')).toHaveLength(1)
    expect(openCard()).toBeNull()

    panelRoot().focus()
    for (const key of ['j', 'k', 'Enter']) {
      expect(pressKey(key)).toBe(false)
      expect(openCard()).toBeNull()
    }
  })

  it('updates the summary when the active session or conversation visibility changes', async () => {
    await mountAsks({ A: [choice('a1')], B: [choice('b1')] })
    expect(summaries('A')).toHaveLength(1)
    expect(openCard()).toBe('B')

    act(() => setActive('B'))
    await mountPage({ chatVisible: true })
    expect(summaries('B')).toHaveLength(1)
    expect(openCard()).toBe('A')

    await mountPage({ chatVisible: false })
    act(() => openButtonOf(summaries('B')[0]).click())
    expect(openCard()).toBe('B')
    expect(summaries('B')).toHaveLength(0)
    await flush()

    await mountPage({ chatVisible: true })
    expect(summaries('B')).toHaveLength(1)
    expect(openCard()).toBe('A')
  })

  it('releases inbox focus on a click of the already-active summary, so digits leave the open ask alone', async () => {
    await mountAsks({ A: [choice('a1')], B: [choice('b1')] })
    expect(openCard()).toBe('B')

    const summary = openButtonOf(summaries('A')[0])
    summary.focus()
    expect(document.activeElement).toBe(summary)
    act(() => summary.click())
    expect(panelRoot().contains(document.activeElement)).toBe(false)
    expect(openCard()).toBe('B')
    expect(pressKey('1')).toBe(false)
    expect(store.picks).toEqual([])
    expect(store.respondToInput).not.toHaveBeenCalled()
  })
})

// ─── 行下面的任务列表（INP-TL） ──────────────────────────────────────

describe('INP-TL the task list under a row', () => {
  const STEPS = ['Read the code', 'Write the fix', 'Run the tests']
  type St = 'pending' | 'in_progress' | 'completed'

  const tlUser = (id: string, sid: string): UserTextMessage => ({
    id,
    sessionId: sid,
    role: 'user',
    type: 'text',
    content: 'please',
    model: '',
    createdAt: 0,
    metadata: null
  })
  const tlAssistant = (id: string, sid: string, blocks: AssistantBlock[]): AssistantMessage => ({
    id,
    sessionId: sid,
    role: 'assistant',
    type: 'message',
    content: blocks
      .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
      .map((b) => b.text)
      .join(''),
    model: 'm',
    createdAt: 0,
    blocks,
    metadata: null
  })
  const planCall = (
    id: string,
    args: Record<string, unknown>,
    name = 'update_plan'
  ): AssistantBlock => ({ type: 'tool', toolCallId: id, toolName: name, args, result: 'ok' })
  const readCall = (id: string): AssistantBlock => ({
    type: 'tool',
    toolCallId: id,
    toolName: 'read',
    args: {},
    result: 'x'
  })
  const itemsArgs = (...st: St[]): Record<string, unknown> => ({
    items: st.map((status, i) => ({ content: STEPS[i], status }))
  })

  /** 一个请求：用户消息 + 发列表的卡（带一次别的工具，所以还没以终答收尾） */
  function req(
    sid: string,
    args = itemsArgs('in_progress', 'pending', 'pending'),
    name?: string
  ): ChatMessage[] {
    return [
      tlUser(`u-${sid}`, sid),
      tlAssistant(`a-${sid}`, sid, [planCall(`p-${sid}`, args, name), readCall(`r-${sid}`)])
    ]
  }
  const answer = (sid: string, text = 'All done.'): ChatMessage =>
    tlAssistant(`f-${sid}`, sid, [{ type: 'text', text }])

  function setView(sid: string, messages: ChatMessage[], state: 'busy' | 'idle' = 'busy'): void {
    store.sessionViews = { ...store.sessionViews, [sid]: { messages, run: { state } } }
  }

  const listOf = (sid: string): HTMLElement | null =>
    container.querySelector<HTMLElement>(`[data-inbox-task-list="${sid}"]`)
  const stepStatuses = (el: HTMLElement): Array<string | null> =>
    [...el.querySelectorAll('[data-task-step]')].map((li) => li.getAttribute('data-status'))

  it('INP-TL1 agent row, busy view with 3 steps → the list under the row, phase running; still a running row', async () => {
    store.sessions = [session('S')]
    store.streaming = { S: true }
    setView('S', req('S'))
    await mountPage()
    const row = mustRow('S')
    expect(row.getAttribute('data-inbox-kind')).toBe('running')
    const list = listOf('S')
    expect(list).not.toBeNull()
    expect(row.contains(list)).toBe(true)
    expect(openButtonOf(row).contains(list)).toBe(false)
    expect(list!.getAttribute('data-task-list-phase')).toBe('running')
    expect(stepStatuses(list!)).toEqual(['in_progress', 'pending', 'pending'])
    expect([...list!.querySelectorAll('[data-task-step]')].map((li) => li.textContent)).toEqual(
      STEPS
    )
    expect(store.viewSubscriptions).toContain('S')
  })

  it('INP-TL2 the view advances → statuses update in place, the row is not remounted', async () => {
    store.sessions = [session('S')]
    store.streaming = { S: true }
    setView('S', req('S'))
    await mountPage()
    const row = mustRow('S')
    const button = openButtonOf(row)
    setView('S', [
      ...req('S'),
      tlAssistant('a2-S', 'S', [planCall('p2-S', { advance: true }), readCall('r2-S')])
    ])
    await rerender()
    expect(mustRow('S')).toBe(row)
    expect(openButtonOf(row)).toBe(button)
    expect(stepStatuses(listOf('S')!)).toEqual(['completed', 'in_progress', 'pending'])
  })

  it('INP-TL3 no list in the current request (or only in an earlier one) → no list; the row looks like the no-view case', async () => {
    store.sessions = [session('S')]
    store.streaming = { S: true }
    await mountPage()
    const baseline = mustRow('S').outerHTML

    setView('S', [tlUser('u1', 'S'), tlAssistant('a1', 'S', [readCall('r1')])])
    await rerender()
    expect(listOf('S')).toBeNull()
    expect(mustRow('S').outerHTML).toBe(baseline)

    // 列表在上一个请求里：新的一轮开始就清掉了
    setView('S', [...req('S'), answer('S'), tlUser('u2', 'S'), tlAssistant('a3', 'S', [])])
    await rerender()
    expect(listOf('S')).toBeNull()
    expect(mustRow('S').outerHTML).toBe(baseline)
  })

  it('INP-TL4 view not loaded → no list, no throw; it subscribes', async () => {
    store.sessions = [session('S')]
    store.streaming = { S: true }
    await mountPage()
    expect(mustRow('S')).not.toBeNull()
    expect(listOf('S')).toBeNull()
    expect(store.viewSubscriptions).toContain('S')
  })

  it('INP-TL5 a waiting row (run agent, a list in the view) → no list, no subscription', async () => {
    store.sessions = [session('S')]
    store.pending = { S: 1 }
    store.streaming = { S: true }
    setView('S', req('S'))
    await mountPage()
    expect(mustRow('S').getAttribute('data-inbox-kind')).toBe('waiting')
    expect(listOf('S')).toBeNull()
    expect(store.viewSubscriptions).not.toContain('S')
  })

  it('INP-TL6 a resident row → no list, the command preview stays, no subscription', async () => {
    store.sessions = [session('S')]
    setTasks([bash('t1', 'S', 'npm run dev')])
    setView('S', req('S'))
    await mountPage()
    const row = mustRow('S')
    expect(row.getAttribute('data-run')).toBe('resident')
    expect(listOf('S')).toBeNull()
    expect(row.querySelector('[data-inbox-commands]')?.textContent).toBe('npm run dev')
    expect(store.viewSubscriptions).not.toContain('S')
  })

  it('INP-TL7 a click on the list of a running row opens it once', async () => {
    store.sessions = [session('S')]
    store.streaming = { S: true }
    setView('S', req('S'))
    await mountPage()
    act(() => listOf('S')!.querySelector<HTMLElement>('[data-task-step]')!.click())
    expect(selectSpy.mock.calls).toEqual([['S']])
  })

  it('INP-TL8 unread row whose request ended with a final answer → done, all completed, no excerpt', async () => {
    store.sessions = [session('S')]
    store.unreadState = { unread: { S: S_UNREAD }, read: {} }
    store.api.message.list = async () => [...req('S'), answer('S')]
    await mountPage()
    const row = mustUnread('S')
    const list = listOf('S')
    expect(list).not.toBeNull()
    expect(row.contains(list)).toBe(true)
    expect(list!.getAttribute('data-task-list-phase')).toBe('done')
    expect(stepStatuses(list!)).toEqual(['completed', 'completed', 'completed'])
    expect(openButtonOf(row).children).toHaveLength(1)
    expect(row.textContent).not.toContain('All done.')
    // 新回复的行不订视图（用摘录那次取回来的消息）
    expect(store.viewSubscriptions).not.toContain('S')
  })

  it('INP-TL9 unread row without a final answer → stopped, statuses as they were', async () => {
    store.sessions = [session('S')]
    store.unreadState = { unread: { S: S_UNREAD }, read: {} }
    store.api.message.list = async () => req('S', itemsArgs('completed', 'in_progress', 'pending'))
    await mountPage()
    const list = listOf('S')!
    expect(list.getAttribute('data-task-list-phase')).toBe('stopped')
    expect(stepStatuses(list)).toEqual(['completed', 'in_progress', 'pending'])
    expect(list.querySelector('svg.lucide-circle-pause')).not.toBeNull()
  })

  it('INP-TL10 unread row without a list → the excerpt as before, no list', async () => {
    store.sessions = [session('S')]
    store.unreadState = { unread: { S: S_UNREAD }, read: {} }
    store.api.message.list = async () => [tlUser('u1', 'S'), answer('S', 'Done.')]
    await mountPage()
    const row = mustUnread('S')
    expect(listOf('S')).toBeNull()
    expect(openButtonOf(row).children).toHaveLength(2)
    expect(openButtonOf(row).children[1].textContent).toBe('Done.')
  })

  it("INP-TL11 a click on an unread row's list selects the session", async () => {
    store.sessions = [session('S'), session('U')]
    store.unreadState = { unread: { S: S_UNREAD, U: U_UNREAD }, read: {} }
    store.api.session.markRead = vi.fn(async () => {})
    store.api.message.list = async (id: string) => (id === 'S' ? [...req('S'), answer('S')] : [])
    await mountPage()
    act(() => listOf('S')!.querySelector<HTMLElement>('[data-task-step]')!.click())
    expect(selectSpy.mock.calls).toEqual([['S']])
  })

  it('INP-TL12 a read reply row hides its task list and falls back to the reply excerpt', async () => {
    store.sessions = [session('S'), session('U')]
    store.unreadState = { unread: { S: S_UNREAD, U: U_UNREAD }, read: {} }
    store.api.session.markRead = vi.fn(async () => {})
    store.api.message.list = async (id: string) => (id === 'S' ? [...req('S'), answer('S')] : [])
    await mountPage()
    expect(listOf('S')).not.toBeNull()
    act(() => openButtonOf(mustUnread('S')).click())
    store.unreadState = {
      unread: { U: U_UNREAD },
      read: { S: { ...S_UNREAD, readAt: 500 } }
    }
    await rerender()
    const row = mustUnread('S')
    expect(row.hasAttribute('data-inbox-read')).toBe(true)
    expect(listOf('S')).toBeNull()
    expect(row.querySelector('[data-inbox-line-preview]')?.textContent).toBe('All done.')
  })

  it('INP-TL13 message.list rejects → no excerpt, no list, no crash', async () => {
    store.sessions = [session('S')]
    store.unreadState = { unread: { S: S_UNREAD }, read: {} }
    store.api.message.list = async () => {
      throw new Error('nope')
    }
    await mountPage()
    const row = mustUnread('S')
    expect(listOf('S')).toBeNull()
    expect(openButtonOf(row).children).toHaveLength(1)
  })

  it('INP-TL14 idle family head with a running child → no list on the head; the expanded child shows its own', async () => {
    store.sessions = [session('R'), session('K', { parentId: 'R' })]
    store.streaming = { K: true }
    setView('R', req('R'), 'idle')
    setView('K', req('K'))
    await mountPage()
    const head = container.querySelector<HTMLElement>('[data-inbox-family-head="R"]')!
    expect(head.querySelector('[data-inbox-task-list]')).toBeNull()
    expect(listOf('R')).toBeNull()
    expect(store.viewSubscriptions).not.toContain('R')

    act(() => head.querySelector<HTMLButtonElement>('[data-inbox-family-toggle]')!.click())
    const child = mustRow('K')
    const list = listOf('K')
    expect(list).not.toBeNull()
    expect(child.contains(list)).toBe(true)
    expect(list!.getAttribute('data-task-list-phase')).toBe('running')
  })

  it('INP-TL15 [WB] a root that is itself running and has children → its row shows its list', async () => {
    store.sessions = [session('R'), session('K', { parentId: 'R' })]
    store.streaming = { R: true, K: true }
    setView('R', req('R'))
    await mountPage()
    const row = mustRow('R')
    expect(row.querySelector('[data-pip]')).not.toBeNull()
    const list = listOf('R')
    expect(list).not.toBeNull()
    expect(row.contains(list)).toBe(true)
    expect(list!.getAttribute('data-task-list-phase')).toBe('running')
  })

  it('INP-TL16 [WB] agent row only through a dispatched child task (view idle, ended with an answer) → done', async () => {
    store.sessions = [session('S')]
    setTasks([dispatched('d1', 'S')])
    setView('S', [...req('S'), answer('S')], 'idle')
    await mountPage()
    expect(mustRow('S').getAttribute('data-run')).toBe('agent')
    const list = listOf('S')!
    expect(list.getAttribute('data-task-list-phase')).toBe('done')
    expect(stepStatuses(list)).toEqual(['completed', 'completed', 'completed'])
  })

  it('INP-TL17 [WB] tracking items → no list, no subscription', async () => {
    const items: TrackingItem[] = [
      {
        fileName: 'a.md',
        title: 'Track A',
        updatedAt: 1,
        path: '/x/a.md',
        status: 'active',
        latest: 'latest'
      }
    ]
    const tracking: InboxTrackingAdapter = {
      list: async () => items,
      open: () => {},
      openFolder: () => {},
      setStatus: async () => {}
    }
    // InboxPanel 的参数带缺省值（`= {}`），createElement 的重载认不出它收 props：按它的签名收窄一下
    const Panel = InboxPanel as (props: { tracking?: InboxTrackingAdapter }) => React.JSX.Element
    act(() => root.render(createElement(Panel, { tracking })))
    await flush()
    expect(container.querySelector('[data-tracking-item="a.md"]')).not.toBeNull()
    expect(container.querySelector('[data-inbox-task-list]')).toBeNull()
    expect(store.viewSubscriptions).toEqual([])
  })

  it('INP-TL18 [WB] legacy mcp__plan__update calls → the list is shown', async () => {
    store.sessions = [session('S')]
    store.streaming = { S: true }
    setView('S', req('S', itemsArgs('completed', 'in_progress', 'pending'), 'mcp__plan__update'))
    await mountPage()
    const list = listOf('S')
    expect(list).not.toBeNull()
    expect(stepStatuses(list!)).toEqual(['completed', 'in_progress', 'pending'])
  })
})

describe('IT-A archived tracked items are not in the inbox', () => {
  const tItem = (
    fileName: string,
    status: TrackingItem['status'],
    over: Partial<TrackingItem> = {}
  ): TrackingItem => ({
    fileName,
    title: `Track ${fileName}`,
    updatedAt: 1,
    path: `/x/${fileName}`,
    status,
    latest: `latest ${fileName}`,
    conclusion: `conclusion ${fileName}`,
    ...over
  })
  // InboxPanel 的参数带缺省值（`= {}`），createElement 的重载认不出它收 props：按它的签名收窄一下
  const Panel = InboxPanel as (props: { tracking?: InboxTrackingAdapter }) => React.JSX.Element

  function adapterOf(items: TrackingItem[]): InboxTrackingAdapter & {
    setStatus: ReturnType<typeof vi.fn>
  } {
    return {
      list: async () => items.map((x) => ({ ...x })),
      open: () => {},
      openFolder: () => {},
      revealFile: () => {},
      remove: async () => {},
      setStatus: vi.fn(async () => {})
    }
  }
  /** 菜单渲染器替身：记下每次弹出的菜单项，取消（null） */
  let menus: Array<Array<{ id?: string; type?: string }>> = []
  const render = (items: Array<{ id?: string; type?: string }>): Promise<string | null> => {
    menus.push(items)
    return Promise.resolve(null)
  }
  // ContextMenuProvider 的 children 是必填 prop：createElement 第三个参数给的 children 它的重载认不出来，按可选收窄一下
  const MenuHost = ContextMenuProvider as (props: {
    render: typeof render
    children?: React.ReactNode
  }) => React.JSX.Element
  async function mountWith(tracking?: InboxTrackingAdapter): Promise<void> {
    menus = []
    act(() => root.render(createElement(MenuHost, { render }, createElement(Panel, { tracking }))))
    await flush()
  }
  const trackingRows = (): string[] =>
    [...container.querySelectorAll('[data-tracking-item]')].map(
      (el) => el.getAttribute('data-tracking-item') ?? ''
    )

  it('IT-A1 active + waiting + archived → only the active and waiting rows', async () => {
    await mountWith(
      adapterOf([tItem('a.md', 'active'), tItem('w.md', 'waiting'), tItem('z.md', 'archived')])
    )
    expect(trackingRows().sort()).toEqual(['a.md', 'w.md'])
    expect(container.querySelector('[data-tracking-status="archived"]')).toBeNull()
    expect(container.querySelector('[data-inbox-section="tracking"]')).not.toBeNull()
  })

  it('IT-A2 no archived toggle and no restore button', async () => {
    await mountWith(
      adapterOf([tItem('a.md', 'active'), tItem('z.md', 'archived'), tItem('y.md', 'archived')])
    )
    expect(container.querySelector('[data-tracking-archived-toggle]')).toBeNull()
    expect(container.querySelector('[data-tracking-restore]')).toBeNull()
    expect(container.textContent).not.toContain('Track z.md')
  })

  it('IT-A3 every item archived, no sessions → no tracking section, the empty state shows', async () => {
    await mountWith(adapterOf([tItem('z.md', 'archived'), tItem('y.md', 'archived')]))
    expect(container.querySelector('[data-inbox-section="tracking"]')).toBeNull()
    expect(container.querySelector('[data-inbox-empty]')).not.toBeNull()
  })

  it('IT-A4 one archived item + one unread session → the session block shows, the tracking section does not', async () => {
    store.sessions = [session('U')]
    store.unreadState = { unread: { U: unreadEntry() }, read: {} }
    await mountWith(adapterOf([tItem('z.md', 'archived')]))
    expect(container.querySelector('[data-inbox-unread="U"]')).not.toBeNull()
    expect(container.querySelector('[data-inbox-section="tracking"]')).toBeNull()
    expect(container.querySelector('[data-inbox-empty]')).toBeNull()
  })

  it('IT-A5 the row menu has no restore', async () => {
    await mountWith(adapterOf([tItem('a.md', 'active'), tItem('w.md', 'waiting')]))
    const ids = (): string[] => menus[menus.length - 1].map((m) => m.id ?? m.type ?? '')
    const rowOf = (file: string): HTMLElement =>
      container.querySelector<HTMLElement>(`[data-tracking-item="${file}"]`)!
    await act(async () => {
      rowOf('a.md').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true }))
    })
    expect(ids()).toEqual([
      'archive',
      'waiting',
      'separator',
      'reveal',
      'copy-path',
      'separator',
      'delete'
    ])
    await act(async () => {
      rowOf('w.md').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true }))
    })
    expect(ids()).toEqual([
      'archive',
      'active',
      'separator',
      'reveal',
      'copy-path',
      'separator',
      'delete'
    ])
    expect(menus.flat().some((m) => m.id === 'restore')).toBe(false)
  })

  it('IT-A6 / IT-A7 archiving the only live item → empty page with the toast; Undo puts it back', async () => {
    const adapter = adapterOf([tItem('w.md', 'waiting'), tItem('z.md', 'archived')])
    await mountWith(adapter)
    const circle = container.querySelector<HTMLButtonElement>(
      '[data-tracking-item="w.md"] [data-tracking-archive]'
    )!
    await act(async () => circle.click())
    await flush()
    expect(adapter.setStatus).toHaveBeenCalledWith('w.md', 'archived')
    expect(container.querySelector('[data-tracking-item="w.md"]')).toBeNull()
    expect(container.querySelector('[data-inbox-empty]')).not.toBeNull()
    const toast = container.querySelector('[data-inbox-archived]')
    expect(toast).not.toBeNull()
    expect(toast!.textContent).toContain('Track w.md')

    // IT-A7 撤销：写回原来的状态（等待中仍是等待中），行回来
    await act(async () => container.querySelector<HTMLButtonElement>('[data-inbox-undo]')!.click())
    await flush()
    expect(adapter.setStatus).toHaveBeenLastCalledWith('w.md', 'waiting')
    const back = container.querySelector('[data-tracking-item="w.md"]')
    expect(back).not.toBeNull()
    expect(back!.getAttribute('data-tracking-status')).toBe('waiting')
    expect(container.querySelector('[data-inbox-empty]')).toBeNull()
  })

  it('IT-A8 [WB] no adapter → no tracking section, the empty state shows', async () => {
    await mountWith(undefined)
    expect(container.querySelector('[data-inbox-section="tracking"]')).toBeNull()
    expect(container.querySelector('[data-inbox-empty]')).not.toBeNull()
  })
})

// ─── 宿主接管「打开会话」（`onSelectSession`，手机布局） ──────────────────────────────────────

/**
 * 手机布局把 `onSelectSession` 传进来：那里「打开」还要把对话页推进来，点的是此刻已经活跃的那一条也要推。
 * 给了它，面板里每一处「打开这条会话」都走它，不再写 store；不给照旧（INH-15）。
 *
 *   IS-1 运行中的行；IS-2 家的头行；IS-3 未读行（先留着那一条再回调）；IS-4 已经活跃的那一条照样回调；
 *   IS-5 不给 → store；IS-6 询问卡片上的「打开会话」
 */
describe('IS onSelectSession takes over opening a session', () => {
  const onSelectSession = vi.fn((_id: string) => {})
  /** 同一份 props 再画一遍（替身的 hook 不重渲染） */
  async function mountSelecting(): Promise<void> {
    // InboxPanel 的参数带缺省值（`= {}`），createElement 的重载认不出它的 props 类型 —— 显式收窄
    const Panel = InboxPanel as (props: {
      onSelectSession?: (id: string) => void
    }) => React.JSX.Element
    act(() => root.render(createElement(Panel, { onSelectSession })))
    await flush()
  }

  beforeEach(() => {
    onSelectSession.mockClear()
  })

  it('IS-1 a running row calls onSelectSession, not the store', async () => {
    store.sessions = [session('A'), session('B')]
    store.streaming = { A: true }
    await mountSelecting()
    act(() => openButtonOf(mustRow('A')).click())
    expect(onSelectSession.mock.calls).toEqual([['A']])
    expect(selectSpy).not.toHaveBeenCalled()
    expect(container.querySelector('[data-inbox-panel]')).not.toBeNull()
  })

  it('IS-2 a family head calls onSelectSession, not the store', async () => {
    store.sessions = [session('R'), session('K', { parentId: 'R' })]
    store.streaming = { K: true }
    await mountSelecting()
    const head = container.querySelector<HTMLElement>('[data-inbox-family-head="R"]')!
    act(() => openButtonOf(head).click())
    expect(onSelectSession.mock.calls).toEqual([['R']])
    expect(selectSpy).not.toHaveBeenCalled()
  })

  it('IS-3 an unread row calls onSelectSession, not the store', async () => {
    store.sessions = [session('S'), session('U'), session('T')]
    store.unreadState = { unread: { S: S_UNREAD, U: U_UNREAD }, read: {} }
    store.api.session.markRead = vi.fn(async () => {})
    await mountSelecting()
    act(() => openButtonOf(mustUnread('S')).click())
    expect(onSelectSession.mock.calls).toEqual([['S']])
    expect(selectSpy).not.toHaveBeenCalled()
  })

  it('IS-4 the row of the session that is already active still calls onSelectSession', async () => {
    store.sessions = [session('A')]
    store.streaming = { A: true }
    store.activeSessionId = 'A'
    await mountSelecting()
    act(() => openButtonOf(mustRow('A')).click())
    expect(onSelectSession.mock.calls).toEqual([['A']])
    expect(selectSpy).not.toHaveBeenCalled()
  })

  it('IS-5 without the prop a row click goes to the store', async () => {
    store.sessions = [session('A')]
    store.streaming = { A: true }
    await mountPage()
    act(() => openButtonOf(mustRow('A')).click())
    expect(selectSpy.mock.calls).toEqual([['A']])
    expect(onSelectSession).not.toHaveBeenCalled()
  })

  it("IS-6 the ask card's open-session button calls onSelectSession, not the store", async () => {
    store.sessions = [session('Y', { lastActiveAt: 900 }), session('X', { lastActiveAt: 100 })]
    store.pending = { X: 1, Y: 1 }
    store.api.agent.pendingInputs = async () => ({ X: [choice('qx')], Y: [choice('qy')] })
    await mountSelecting()
    const row = container.querySelector<HTMLElement>('[data-inbox-ask-session="X"]')!
    act(() => openButtonOf(row).click())
    const card = container.querySelector<HTMLElement>('[data-inbox-card-session="X"]')
    expect(card).not.toBeNull()
    expect(onSelectSession).not.toHaveBeenCalled()

    act(() => card!.querySelector<HTMLButtonElement>('[data-inbox-open-session]')!.click())
    expect(onSelectSession.mock.calls).toEqual([['X']])
    expect(selectSpy).not.toHaveBeenCalled()
  })

  it('IS-6 the open card of the already active session opens it through onSelectSession too', async () => {
    store.sessions = [session('Y', { lastActiveAt: 900 })]
    store.pending = { Y: 1 }
    store.activeSessionId = 'Y'
    store.api.agent.pendingInputs = async () => ({ Y: [choice('qy')] })
    await mountSelecting()
    const card = container.querySelector<HTMLElement>('[data-inbox-card-session="Y"]')
    expect(card).not.toBeNull()
    act(() => card!.querySelector<HTMLButtonElement>('[data-inbox-open-session]')!.click())
    expect(onSelectSession.mock.calls).toEqual([['Y']])
    expect(selectSpy).not.toHaveBeenCalled()
  })
})

// ─── 回复行摘录拉取占位（INP-PL） ──────────────────────────────────────

describe('INP-PL reply excerpt loading placeholder', () => {
  interface Deferred<T> {
    promise: Promise<T>
    resolve: (value: T) => void
    reject: (reason?: unknown) => void
  }

  function deferred<T>(): Deferred<T> {
    let resolve!: (value: T) => void
    let reject!: (reason?: unknown) => void
    const promise = new Promise<T>((res, rej) => {
      resolve = res
      reject = rej
    })
    return { promise, resolve, reject }
  }

  const userMsg = (id: string, sid: string, content = 'hello'): UserTextMessage => ({
    id,
    sessionId: sid,
    role: 'user',
    type: 'text',
    content,
    model: '',
    createdAt: 0,
    metadata: null
  })

  const assistantMsg = (id: string, sid: string, blocks: AssistantBlock[]): AssistantMessage => ({
    id,
    sessionId: sid,
    role: 'assistant',
    type: 'message',
    content: blocks
      .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
      .map((b) => b.text)
      .join(''),
    model: 'm',
    createdAt: 0,
    blocks,
    metadata: null
  })

  const textReply = (sid: string, text: string): ChatMessage[] => [
    userMsg(`u-${sid}`, sid),
    assistantMsg(`a-${sid}`, sid, [{ type: 'text', text }])
  ]

  const planMessages = (sid: string, finalText?: string): ChatMessage[] => {
    const msgs: ChatMessage[] = [
      userMsg(`u-${sid}`, sid),
      assistantMsg(`a-${sid}`, sid, [
        {
          type: 'tool',
          toolCallId: `p-${sid}`,
          toolName: 'update_plan',
          args: {
            items: [
              { content: 'Step 1', status: 'completed' },
              { content: 'Step 2', status: 'in_progress' }
            ]
          },
          result: 'ok'
        }
      ])
    ]
    if (finalText !== undefined) {
      msgs.push(assistantMsg(`f-${sid}`, sid, [{ type: 'text', text: finalText }]))
    }
    return msgs
  }

  const loadingOf = (row: HTMLElement): HTMLElement | null =>
    row.querySelector<HTMLElement>('[data-inbox-line-preview] [data-inbox-preview-loading]')
  const previewOf = (row: HTMLElement): HTMLElement | null =>
    row.querySelector<HTMLElement>('[data-inbox-line-preview]')
  const taskListOf = (sid: string): HTMLElement | null =>
    container.querySelector<HTMLElement>(`[data-inbox-task-list="${sid}"]`)

  it('INP-PL1 loading placeholder resolves to assistant excerpt on both unread and read rows', async () => {
    const pendingById = new Map<string, Deferred<ChatMessage[]>>()
    store.sessions = [session('U'), session('R')]
    store.unreadState = {
      unread: { U: unreadAt(200) },
      read: { R: readAt(100, 150) }
    }
    store.api.message.list = vi.fn((id: string) => {
      const d = deferred<ChatMessage[]>()
      pendingById.set(id, d)
      return d.promise
    })

    await mountPage()

    const uRow = mustUnread('U')
    const rRow = mustUnread('R')
    expect(openButtonOf(uRow).children).toHaveLength(2)
    expect(openButtonOf(rRow).children).toHaveLength(2)
    expect(loadingOf(uRow)).not.toBeNull()
    expect(loadingOf(rRow)).not.toBeNull()

    pendingById.get('U')!.resolve(textReply('U', 'Unread reply text'))
    pendingById.get('R')!.resolve(textReply('R', 'Read reply text'))
    await flush()

    expect(loadingOf(mustUnread('U'))).toBeNull()
    expect(loadingOf(mustUnread('R'))).toBeNull()
    expect(openButtonOf(mustUnread('U')).children).toHaveLength(2)
    expect(openButtonOf(mustUnread('R')).children).toHaveLength(2)
    expect(previewOf(mustUnread('U'))?.textContent).toBe('Unread reply text')
    expect(previewOf(mustUnread('R'))?.textContent).toBe('Read reply text')
  })

  it.each<[string, ChatMessage[]]>([
    ['empty array', []],
    ['only user message', [userMsg('u1', 'S', 'hello')]],
    [
      'assistant with tool call and no text',
      [
        userMsg('u1', 'S', 'hello'),
        assistantMsg('a1', 'S', [
          { type: 'tool', toolCallId: 't1', toolName: 'read', args: {}, result: 'ok' }
        ])
      ]
    ]
  ])(
    'INP-PL2 response without assistant text (%s) removes placeholder and collapses to 1 line',
    async (_label, messages) => {
      const d = deferred<ChatMessage[]>()
      store.sessions = [session('S')]
      store.unreadState = { unread: { S: unreadAt(200) }, read: {} }
      store.api.message.list = vi.fn(() => d.promise)

      await mountPage()

      const row = mustUnread('S')
      expect(openButtonOf(row).children).toHaveLength(2)
      expect(loadingOf(row)).not.toBeNull()

      d.resolve(messages)
      await flush()

      expect(row.querySelector('[data-inbox-preview-loading]')).toBeNull()
      expect(previewOf(row)).toBeNull()
      expect(openButtonOf(row).children).toHaveLength(1)
    }
  )

  it('INP-PL3 message.list rejection removes placeholder and collapses to 1 line without throwing', async () => {
    const d = deferred<ChatMessage[]>()
    store.sessions = [session('S')]
    store.unreadState = { unread: { S: unreadAt(200) }, read: {} }
    store.api.message.list = vi.fn(() => d.promise)

    await mountPage()

    const row = mustUnread('S')
    expect(openButtonOf(row).children).toHaveLength(2)
    expect(loadingOf(row)).not.toBeNull()

    d.reject(new Error('network failure'))
    await flush()

    expect(row.querySelector('[data-inbox-preview-loading]')).toBeNull()
    expect(previewOf(row)).toBeNull()
    expect(openButtonOf(row).children).toHaveLength(1)
  })

  it('INP-PL4 plan response switches unread to task list while read rows keep excerpt or collapse to 1 line', async () => {
    const pendingById = new Map<string, Deferred<ChatMessage[]>>()
    store.sessions = [session('U'), session('R1'), session('R2')]
    store.unreadState = {
      unread: { U: unreadAt(300) },
      read: { R1: readAt(200, 250), R2: readAt(100, 150) }
    }
    store.api.message.list = vi.fn((id: string) => {
      const d = deferred<ChatMessage[]>()
      pendingById.set(id, d)
      return d.promise
    })

    await mountPage()

    for (const id of ['U', 'R1', 'R2']) {
      const row = mustUnread(id)
      expect(openButtonOf(row).children).toHaveLength(2)
      expect(loadingOf(row)).not.toBeNull()
      expect(taskListOf(id)).toBeNull()
    }

    pendingById.get('U')!.resolve(planMessages('U', 'Final U'))
    pendingById.get('R1')!.resolve(planMessages('R1', 'Final R1'))
    pendingById.get('R2')!.resolve(planMessages('R2'))
    await flush()

    // U: 撤掉占位、按钮回 1 层、下方出现任务列表
    const uRow = mustUnread('U')
    expect(uRow.querySelector('[data-inbox-preview-loading]')).toBeNull()
    expect(previewOf(uRow)).toBeNull()
    expect(openButtonOf(uRow).children).toHaveLength(1)
    expect(taskListOf('U')).not.toBeNull()

    // R1: 占位替换为终答正文、保持 2 层、无任务列表
    const r1Row = mustUnread('R1')
    expect(r1Row.querySelector('[data-inbox-preview-loading]')).toBeNull()
    expect(openButtonOf(r1Row).children).toHaveLength(2)
    expect(previewOf(r1Row)?.textContent).toBe('Final R1')
    expect(taskListOf('R1')).toBeNull()

    // R2: 无正文，撤掉占位回 1 层、无任务列表
    const r2Row = mustUnread('R2')
    expect(r2Row.querySelector('[data-inbox-preview-loading]')).toBeNull()
    expect(previewOf(r2Row)).toBeNull()
    expect(openButtonOf(r2Row).children).toHaveLength(1)
    expect(taskListOf('R2')).toBeNull()
  })

  it('INP-PL5 caps excerpt fetching and loading placeholders to the top 20 replies by since desc', async () => {
    const ids = Array.from({ length: 22 }, (_, i) => `S${String(i + 1).padStart(2, '0')}`)
    store.sessions = ids.map((id) => session(id))
    const unread: Record<string, SessionUnread> = {}
    const read: Record<string, SessionUnread> = {}
    ids.forEach((id, i) => {
      const since = (22 - i) * 100
      if (i % 2 === 0) unread[id] = unreadAt(since)
      else read[id] = readAt(since, since + 10)
    })
    store.unreadState = { unread, read }

    const called: string[] = []
    store.api.message.list = vi.fn((id: string) => {
      called.push(id)
      return deferred<ChatMessage[]>().promise
    })

    await mountPage()

    const top20 = ids.slice(0, 20)
    const overflow = ids.slice(20)
    expect(called).toEqual(top20)

    for (const id of top20) {
      const row = mustUnread(id)
      expect(loadingOf(row)).not.toBeNull()
      expect(openButtonOf(row).children).toHaveLength(2)
    }
    for (const id of overflow) {
      const row = mustUnread(id)
      expect(called).not.toContain(id)
      expect(row.querySelector('[data-inbox-preview-loading]')).toBeNull()
      expect(previewOf(row)).toBeNull()
      expect(openButtonOf(row).children).toHaveLength(1)
    }
  })

  it('INP-PL6 unread → read with same since does not refetch or flash placeholder (settled & pending)', async () => {
    // ① 已回包场景：含任务列表 + 正文，切为已读直接变单行正文，不重拉、不闪占位
    const d1 = deferred<ChatMessage[]>()
    const listSpy1 = vi.fn(() => d1.promise)
    store.sessions = [session('S')]
    store.unreadState = { unread: { S: unreadAt(200) }, read: {} }
    store.api.message.list = listSpy1

    await mountPage()
    d1.resolve(planMessages('S', 'Settled summary'))
    await flush()

    expect(listSpy1).toHaveBeenCalledTimes(1)
    expect(taskListOf('S')).not.toBeNull()
    expect(loadingOf(mustUnread('S'))).toBeNull()

    store.unreadState = { unread: {}, read: { S: readAt(200, 500) } }
    await rerender()

    expect(listSpy1).toHaveBeenCalledTimes(1)
    expect(mustUnread('S').querySelector('[data-inbox-preview-loading]')).toBeNull()
    expect(taskListOf('S')).toBeNull()
    expect(previewOf(mustUnread('S'))?.textContent).toBe('Settled summary')
    expect(openButtonOf(mustUnread('S')).children).toHaveLength(2)

    // ② 拉取中场景：pending 期间切为已读，不发起第 2 次请求、保持占位，回包后按已读展示正文无任务列表
    act(() => root.unmount())
    root = createRoot(container)
    const d2 = deferred<ChatMessage[]>()
    const listSpy2 = vi.fn(() => d2.promise)
    store.sessions = [session('T')]
    store.unreadState = { unread: { T: unreadAt(300) }, read: {} }
    store.api.message.list = listSpy2

    await mountPage()
    expect(listSpy2).toHaveBeenCalledTimes(1)
    expect(loadingOf(mustUnread('T'))).not.toBeNull()

    store.unreadState = { unread: {}, read: { T: readAt(300, 600) } }
    await rerender()

    expect(listSpy2).toHaveBeenCalledTimes(1)
    expect(loadingOf(mustUnread('T'))).not.toBeNull()
    expect(openButtonOf(mustUnread('T')).children).toHaveLength(2)

    d2.resolve(planMessages('T', 'Pending summary'))
    await flush()

    const tRow = mustUnread('T')
    expect(tRow.querySelector('[data-inbox-preview-loading]')).toBeNull()
    expect(taskListOf('T')).toBeNull()
    expect(previewOf(tRow)?.textContent).toBe('Pending summary')
    expect(openButtonOf(tRow).children).toHaveLength(2)
  })

  it('INP-PL7 placeholder accessibility and reduced-motion contract', async () => {
    store.sessions = [session('S')]
    store.unreadState = { unread: { S: unreadAt(200) }, read: {} }
    store.api.message.list = vi.fn(() => deferred<ChatMessage[]>().promise)

    await mountPage()

    const placeholder = loadingOf(mustUnread('S'))
    expect(placeholder).not.toBeNull()
    expect(placeholder!.getAttribute('aria-hidden')).toBe('true')
    expect(placeholder!.textContent).toBe('')
    const bar = placeholder!.firstElementChild
    expect(bar).not.toBeNull()
    expect(has(bar!, 'animate-pulse')).toBe(true)
    expect(has(bar!, 'motion-reduce:animate-none')).toBe(true)
  })

  it('INP-PL8 out-of-order responses update each row independently', async () => {
    const pendingById = new Map<string, Deferred<ChatMessage[]>>()
    store.sessions = [session('A'), session('B')]
    store.unreadState = { unread: { A: unreadAt(200), B: unreadAt(100) }, read: {} }
    store.api.message.list = vi.fn((id: string) => {
      const d = deferred<ChatMessage[]>()
      pendingById.set(id, d)
      return d.promise
    })

    await mountPage()

    expect(loadingOf(mustUnread('A'))).not.toBeNull()
    expect(loadingOf(mustUnread('B'))).not.toBeNull()

    pendingById.get('A')!.resolve(textReply('A', 'Reply A'))
    await flush()

    expect(mustUnread('A').querySelector('[data-inbox-preview-loading]')).toBeNull()
    expect(previewOf(mustUnread('A'))?.textContent).toBe('Reply A')
    expect(openButtonOf(mustUnread('A')).children).toHaveLength(2)
    expect(loadingOf(mustUnread('B'))).not.toBeNull()
    expect(openButtonOf(mustUnread('B')).children).toHaveLength(2)

    pendingById.get('B')!.resolve([])
    await flush()

    expect(mustUnread('B').querySelector('[data-inbox-preview-loading]')).toBeNull()
    expect(previewOf(mustUnread('B'))).toBeNull()
    expect(openButtonOf(mustUnread('B')).children).toHaveLength(1)
    expect(previewOf(mustUnread('A'))?.textContent).toBe('Reply A')
  })

  it('INP-PL9 newer reply with changed since re-enters loading placeholder and updates excerpt', async () => {
    const d1 = deferred<ChatMessage[]>()
    const d2 = deferred<ChatMessage[]>()
    const listSpy = vi.fn<(_id: string) => Promise<ChatMessage[]>>()
    listSpy.mockReturnValueOnce(d1.promise).mockReturnValueOnce(d2.promise)

    store.sessions = [session('S')]
    store.unreadState = { unread: { S: unreadAt(100) }, read: {} }
    store.api.message.list = listSpy

    await mountPage()
    d1.resolve(textReply('S', 'Old'))
    await flush()

    expect(listSpy).toHaveBeenCalledTimes(1)
    expect(listSpy).toHaveBeenCalledWith('S')
    expect(previewOf(mustUnread('S'))?.textContent).toBe('Old')

    store.unreadState = { unread: { S: unreadAt(200) }, read: {} }
    await rerender()

    expect(listSpy).toHaveBeenCalledTimes(2)
    expect(listSpy).toHaveBeenLastCalledWith('S')
    expect(loadingOf(mustUnread('S'))).not.toBeNull()
    expect(openButtonOf(mustUnread('S')).children).toHaveLength(2)
    expect(previewOf(mustUnread('S'))?.textContent).toBe('')

    d2.resolve(textReply('S', 'New'))
    await flush()

    expect(mustUnread('S').querySelector('[data-inbox-preview-loading]')).toBeNull()
    expect(previewOf(mustUnread('S'))?.textContent).toBe('New')
    expect(openButtonOf(mustUnread('S')).children).toHaveLength(2)
  })

  it('INP-PL10 removing a top reply promotes the 21st item into the fetch window with placeholder', async () => {
    const ids = Array.from({ length: 21 }, (_, i) => `S${String(i + 1).padStart(2, '0')}`)
    store.sessions = ids.map((id) => session(id))
    const unread: Record<string, SessionUnread> = {}
    ids.forEach((id, i) => {
      unread[id] = unreadAt((21 - i) * 100)
    })
    store.unreadState = { unread, read: {} }

    const pendingById = new Map<string, Deferred<ChatMessage[]>>()
    const listSpy = vi.fn((id: string) => {
      const d = deferred<ChatMessage[]>()
      pendingById.set(id, d)
      return d.promise
    })
    store.api.message.list = listSpy

    await mountPage()

    expect(pendingById.has('S21')).toBe(false)
    expect(mustUnread('S21').querySelector('[data-inbox-preview-loading]')).toBeNull()
    expect(openButtonOf(mustUnread('S21')).children).toHaveLength(1)

    // 移除第 1 条会话，原第 21 条递补进入前 20 条
    const remaining = ids.slice(1)
    store.sessions = remaining.map((id) => session(id))
    const nextUnread: Record<string, SessionUnread> = {}
    for (const id of remaining) nextUnread[id] = unread[id]
    store.unreadState = { unread: nextUnread, read: {} }
    await rerender()

    expect(listSpy).toHaveBeenCalledWith('S21')
    expect(pendingById.has('S21')).toBe(true)
    expect(loadingOf(mustUnread('S21'))).not.toBeNull()
    expect(openButtonOf(mustUnread('S21')).children).toHaveLength(2)

    pendingById.get('S21')!.resolve(textReply('S21', 'Promoted reply'))
    await flush()

    expect(mustUnread('S21').querySelector('[data-inbox-preview-loading]')).toBeNull()
    expect(previewOf(mustUnread('S21'))?.textContent).toBe('Promoted reply')
    expect(openButtonOf(mustUnread('S21')).children).toHaveLength(2)
  })

  it('INP-PL11 non-reply rows never render placeholder and unmounting while pending settles safely', async () => {
    // ① 非回复行：运行中 / 后台命令 / 等待中 均不渲染占位
    store.sessions = [session('RUN'), session('RES'), session('WAIT')]
    store.streaming = { RUN: true }
    store.pending = { WAIT: 1 }
    setTasks([bash('b1', 'RES', 'npm run dev')])
    await mountPage()

    expect(mustRow('RUN').querySelector('[data-inbox-preview-loading]')).toBeNull()
    expect(mustRow('RES').querySelector('[data-inbox-preview-loading]')).toBeNull()
    expect(mustRow('WAIT').querySelector('[data-inbox-preview-loading]')).toBeNull()
    expect(container.querySelector('[data-inbox-preview-loading]')).toBeNull()

    // ② 回复行 pending 期间卸载组件，随后 resolve / reject 不抛异常
    const dOk = deferred<ChatMessage[]>()
    const dErr = deferred<ChatMessage[]>()
    store.sessions = [session('OK'), session('ERR')]
    store.streaming = {}
    store.pending = {}
    setTasks([])
    store.unreadState = { unread: { OK: unreadAt(200), ERR: unreadAt(100) }, read: {} }
    store.api.message.list = vi.fn((id: string) => (id === 'OK' ? dOk.promise : dErr.promise))
    await rerender()

    expect(loadingOf(mustUnread('OK'))).not.toBeNull()
    expect(loadingOf(mustUnread('ERR'))).not.toBeNull()

    act(() => root.unmount())

    dOk.resolve(textReply('OK', 'After unmount'))
    dErr.reject(new Error('After unmount'))
    await flush()
  })
})

// ─── 摘要去 Markdown、原始命令代码与空摘录收起（ID-01..05） ──────────────────────

describe('ID reply excerpts and collapsed ask summaries', () => {
  interface Deferred<T> {
    promise: Promise<T>
    resolve: (value: T) => void
  }
  function deferred<T>(): Deferred<T> {
    let resolve!: (value: T) => void
    const promise = new Promise<T>((res) => {
      resolve = res
    })
    return { promise, resolve }
  }

  const assistantText = (
    id: string,
    sid: string,
    content: string,
    metadata: AssistantMessage['metadata'] = null
  ): AssistantMessage => ({
    id,
    sessionId: sid,
    role: 'assistant',
    type: 'message',
    content,
    model: 'm',
    createdAt: 0,
    blocks: content ? [{ type: 'text', text: content }] : [],
    metadata
  })

  const askRequest = (
    id: string,
    command: string,
    description?: string,
    createdAt = 0
  ): AskInputRequest => ({
    id,
    kind: 'ask',
    toolName: 'bash',
    command,
    description,
    createdAt
  })

  const formRequest = (id: string, question: string, createdAt = 0): FormInputRequest => ({
    id,
    kind: 'form',
    toolName: 'ask',
    question,
    fields: [{ key: 'token', label: 'Token', type: 'text' }],
    createdAt
  })

  const choiceWith = (id: string, question: string, createdAt = 0): ChoiceInputRequest => ({
    ...choice(id, createdAt),
    question
  })

  const previewOf = (row: HTMLElement): HTMLElement | null =>
    row.querySelector<HTMLElement>('[data-inbox-line-preview]')

  it('ID-01 renders Markdown-stripped single-line excerpt with intact redaction placeholder on unread and read rows', async () => {
    const md = [
      '## **部署**完成',
      '- 查看 [发布日志](https://example.com/log)',
      '- 凭证 `{{REDACTED_API_KEY_k3v7x2mq}}`'
    ].join('\n')
    store.sessions = [session('U'), session('R')]
    store.unreadState = {
      unread: { U: unreadAt(200) },
      read: { R: readAt(100, 150) }
    }
    store.api.message.list = async (id: string) => [assistantText(`a-${id}`, id, md)]
    await mountPage()

    const expected = '部署完成 查看 发布日志 凭证 {{REDACTED_API_KEY_k3v7x2mq}}'
    expect(previewOf(mustUnread('U'))?.textContent).toBe(expected)
    expect(previewOf(mustUnread('R'))?.textContent).toBe(expected)
  })

  it('ID-02 falls back to earlier non-empty assistant message when trailing message is fence-only, image-only, or compaction summary', async () => {
    store.sessions = [session('S1'), session('S2'), session('S3')]
    store.unreadState = {
      unread: { S1: unreadAt(300), S2: unreadAt(200) },
      read: { S3: readAt(100, 150) }
    }
    store.api.message.list = async (id: string) => {
      if (id === 'S1') {
        return [
          assistantText('a1', id, '**早期有效回复**'),
          assistantText('a2', id, '```ts\nconst x = 1\n```')
        ]
      }
      if (id === 'S2') {
        return [
          assistantText('a1', id, '> 引用中的 _正文_'),
          assistantText('a2', id, '![preview](chart.png)')
        ]
      }
      return [
        assistantText('a1', id, '检查 `my_file.py` 完成'),
        assistantText('a2', id, '这是一段压缩摘要', { isCompactionSummary: true })
      ]
    }
    await mountPage()

    expect(previewOf(mustUnread('S1'))?.textContent).toBe('早期有效回复')
    expect(previewOf(mustUnread('S2'))?.textContent).toBe('引用中的 正文')
    expect(previewOf(mustUnread('S3'))?.textContent).toBe('检查 my_file.py 完成')
  })

  it.each<[string, AssistantMessage[]]>([
    [
      'all messages strip to empty',
      [
        assistantText('a1', 'S', '```js\nconsole.log(1)\n```'),
        assistantText('a2', 'S', '![](a.png)'),
        assistantText('a3', 'S', '---')
      ]
    ],
    [
      'all messages are compaction summaries',
      [
        assistantText('a1', 'S', '摘要一', { isCompactionSummary: true }),
        assistantText('a2', 'S', '摘要二', { isCompactionSummary: true })
      ]
    ]
  ])('ID-02 hides preview and collapses to 1 line when %s', async (_label, messages) => {
    const d = deferred<ChatMessage[]>()
    store.sessions = [session('S')]
    store.unreadState = { unread: { S: unreadAt(200) }, read: {} }
    store.api.message.list = vi.fn(() => d.promise)
    await mountPage()

    expect(mustUnread('S').querySelector('[data-inbox-preview-loading]')).not.toBeNull()

    d.resolve(messages)
    await flush()

    const row = mustUnread('S')
    expect(row.querySelector('[data-inbox-preview-loading]')).toBeNull()
    expect(previewOf(row)).toBeNull()
    expect(row.querySelector('[data-inbox-line-open]')?.children).toHaveLength(1)
  })

  it('ID-03 collapsed ask rows strip Markdown without rendering <code> for choice, form, and described ask', async () => {
    store.sessions = [
      session('ANCHOR', { lastActiveAt: 900 }),
      session('C', { lastActiveAt: 300 }),
      session('F', { lastActiveAt: 200 }),
      session('A', { lastActiveAt: 100 })
    ]
    store.pending = { ANCHOR: 1, C: 1, F: 1, A: 1 }
    store.api.agent.pendingInputs = async () => ({
      ANCHOR: [choice('q0')],
      C: [choiceWith('qc', '## 请选择 **部署环境**（[文档](https://example.com)）')],
      F: [formRequest('qf', '填写 `API_TOKEN` 与 _说明_')],
      A: [askRequest('qa', 'rm -rf dist', '清理 **构建目录** `dist`')]
    })
    await mountPage()

    const rowC = container.querySelector<HTMLElement>('[data-inbox-ask-session="C"]')!
    const rowF = container.querySelector<HTMLElement>('[data-inbox-ask-session="F"]')!
    const rowA = container.querySelector<HTMLElement>('[data-inbox-ask-session="A"]')!

    expect(previewOf(rowC)?.textContent).toBe('请选择 部署环境（文档）')
    expect(previewOf(rowC)?.querySelector('code')).toBeNull()

    expect(previewOf(rowF)?.textContent).toBe('填写 API_TOKEN 与 说明')
    expect(previewOf(rowF)?.querySelector('code')).toBeNull()

    expect(previewOf(rowA)?.textContent).toBe('清理 构建目录 dist')
    expect(previewOf(rowA)?.querySelector('code')).toBeNull()
  })

  it('ID-04 collapsed ask without valid description falls back to verbatim command in monospace <code>', async () => {
    const cmd = 'python my_file.py --glob "**/*.ts" | grep {{REDACTED_API_KEY_k3v7x2mq}}'
    store.sessions = [
      session('ANCHOR', { lastActiveAt: 900 }),
      session('A1', { lastActiveAt: 300 }),
      session('A2', { lastActiveAt: 200 }),
      session('A3', { lastActiveAt: 100 })
    ]
    store.pending = { ANCHOR: 1, A1: 1, A2: 1, A3: 1 }
    store.api.agent.pendingInputs = async () => ({
      ANCHOR: [choice('q0')],
      A1: [askRequest('qa1', cmd)],
      A2: [askRequest('qa2', cmd, '   \n\t ')],
      A3: [askRequest('qa3', cmd, '---')]
    })
    await mountPage()

    for (const id of ['A1', 'A2', 'A3']) {
      const row = container.querySelector<HTMLElement>(`[data-inbox-ask-session="${id}"]`)!
      const code = row.querySelector<HTMLElement>('[data-inbox-line-preview] code')
      expect(code, `${id} should render <code>`).not.toBeNull()
      expect(has(code!, 'font-mono'), `${id} code font-mono`).toBe(true)
      expect(code!.textContent, `${id} verbatim command`).toBe(cmd)
    }
  })

  it('ID-05 collapsed choice and form fall back to raw question when Markdown strips to empty', async () => {
    store.sessions = [
      session('ANCHOR', { lastActiveAt: 900 }),
      session('C', { lastActiveAt: 200 }),
      session('F', { lastActiveAt: 100 })
    ]
    store.pending = { ANCHOR: 1, C: 1, F: 1 }
    store.api.agent.pendingInputs = async () => ({
      ANCHOR: [choice('q0')],
      C: [choiceWith('qc', '---')],
      F: [formRequest('qf', '---')]
    })
    await mountPage()

    const rowC = container.querySelector<HTMLElement>('[data-inbox-ask-session="C"]')!
    const rowF = container.querySelector<HTMLElement>('[data-inbox-ask-session="F"]')!
    expect(previewOf(rowC)?.textContent).toBe('---')
    expect(previewOf(rowF)?.textContent).toBe('---')
  })
})

// ─── 视觉层级、条目分隔与既有锚点完整性回归（IV-01..04） ────────────────────────

describe('IV visual hierarchy, item separation, and anchor integrity', () => {
  const titleEl = (row: HTMLElement): HTMLElement =>
    row.querySelector<HTMLElement>('[data-inbox-line-title]')!
  const previewEl = (row: HTMLElement): HTMLElement =>
    row.querySelector<HTMLElement>('[data-inbox-line-preview]')!

  it('IV-01 distinguishes unread (normal/failed) vs read title weight, color, and leading indicator', async () => {
    store.sessions = [session('U'), session('UF'), session('R')]
    store.unreadState = {
      unread: { U: unreadAt(300, false), UF: unreadAt(200, true) },
      read: { R: readAt(100, 150) }
    }
    await mountPage()

    // 未读普通：font-semibold + text-text-primary + 蓝点
    const u = mustUnread('U')
    expect(has(titleEl(u), 'font-semibold')).toBe(true)
    expect(has(titleEl(u), 'text-text-primary')).toBe(true)
    expect(leading(u).querySelector('.bg-accent')).not.toBeNull()
    expect(leading(u).querySelector('[data-session-icon]')).toBeNull()

    // 未读失败：font-semibold + text-text-primary + 红点
    const uf = mustUnread('UF')
    expect(has(titleEl(uf), 'font-semibold')).toBe(true)
    expect(has(titleEl(uf), 'text-text-primary')).toBe(true)
    expect(leading(uf).querySelector('.bg-error')).not.toBeNull()
    expect(leading(uf).querySelector('[data-session-icon]')).toBeNull()

    // 已读未选中：无 font-semibold，具 font-medium + text-text-primary/85 + 会话图标
    const r = mustUnread('R')
    expect(r.hasAttribute('data-inbox-read')).toBe(true)
    expect(has(titleEl(r), 'font-semibold')).toBe(false)
    expect(has(titleEl(r), 'font-medium')).toBe(true)
    expect(has(titleEl(r), 'text-text-primary/85')).toBe(true)
    expect(has(titleEl(r), 'text-text-primary')).toBe(false)
    expect(leading(r).querySelector('[data-session-icon]')).not.toBeNull()
    expect(leading(r).querySelector('.bg-accent')).toBeNull()
    expect(leading(r).querySelector('.bg-error')).toBeNull()

    // 已读选中：标题切为 text-text-primary，仍无 font-semibold、具 font-medium
    act(() => setActive('R'))
    await rerender()
    const rSelected = mustUnread('R')
    expect(has(titleEl(rSelected), 'font-semibold')).toBe(false)
    expect(has(titleEl(rSelected), 'font-medium')).toBe(true)
    expect(has(titleEl(rSelected), 'text-text-primary')).toBe(true)
    expect(has(titleEl(rSelected), 'text-text-primary/85')).toBe(false)
  })

  it('IV-02 separates read row title and preview visual hierarchy in unselected and selected states', async () => {
    store.sessions = [session('R')]
    store.unreadState = { unread: {}, read: { R: readAt(100, 150) } }
    store.api.message.list = async () => [
      { id: 'm1', role: 'assistant', content: 'Summary line', blocks: [] }
    ]
    await mountPage()

    // 未选中态
    const r = mustUnread('R')
    expect(has(titleEl(r), 'font-medium')).toBe(true)
    expect(has(titleEl(r), 'text-[13px]')).toBe(true)
    expect(has(titleEl(r), 'text-text-primary/85')).toBe(true)
    expect(has(previewEl(r), 'font-normal')).toBe(true)
    expect(has(previewEl(r), 'text-[11.5px]')).toBe(true)
    expect(has(previewEl(r), 'text-text-tertiary/85')).toBe(true)
    expect(has(previewEl(r), 'text-text-secondary/80')).toBe(false)

    // 选中态
    act(() => setActive('R'))
    await rerender()
    const rSel = mustUnread('R')
    expect(has(titleEl(rSel), 'font-medium')).toBe(true)
    expect(has(titleEl(rSel), 'text-[13px]')).toBe(true)
    expect(has(titleEl(rSel), 'text-text-primary')).toBe(true)
    expect(has(previewEl(rSel), 'font-normal')).toBe(true)
    expect(has(previewEl(rSel), 'text-[11.5px]')).toBe(true)
    expect(has(previewEl(rSel), 'text-text-secondary/80')).toBe(true)
    expect(has(previewEl(rSel), 'text-text-tertiary/85')).toBe(false)
  })

  it('IV-03 applies gap-1.5 list spacing, card surfaces, and swaps selected classes on click', async () => {
    store.sessions = [session('S1'), session('S2'), session('S3')]
    store.unreadState = {
      unread: { S1: unreadAt(200) },
      read: { S2: readAt(100, 150) }
    }
    store.streaming = { S3: true }
    store.activeSessionId = 'S1'
    await mountPage()

    const listContainer = container.querySelector<HTMLElement>(
      '[data-inbox-section="sessions"] > div'
    )!
    expect(has(listContainer, 'gap-1.5')).toBe(true)

    const s1 = mustUnread('S1')
    const s2 = mustUnread('S2')
    const s3 = mustRow('S3')

    for (const row of [s1, s2, s3]) {
      expect(has(row, 'rounded-[10px]')).toBe(true)
    }
    expect(has(s1, 'bg-bg-active/80')).toBe(true)
    expect(has(s1, 'bg-bg-tertiary/35')).toBe(false)
    expect(isSelected(s1)).toBe(true)

    expect(has(s2, 'bg-bg-tertiary/35')).toBe(true)
    expect(has(s2, 'bg-bg-active/80')).toBe(false)
    expect(isSelected(s2)).toBe(false)

    expect(has(s3, 'bg-bg-tertiary/35')).toBe(true)
    expect(has(s3, 'bg-bg-active/80')).toBe(false)

    // 点击 S2 切换会话 → 新旧行表面与选中属性互换
    act(() => openButtonOf(s2).click())
    await rerender()

    const s1After = mustUnread('S1')
    const s2After = mustUnread('S2')
    expect(has(s1After, 'bg-bg-tertiary/35')).toBe(true)
    expect(has(s1After, 'bg-bg-active/80')).toBe(false)
    expect(s1After.hasAttribute('data-selected')).toBe(false)
    expect(s1After.hasAttribute('aria-current')).toBe(false)

    expect(has(s2After, 'bg-bg-active/80')).toBe(true)
    expect(has(s2After, 'bg-bg-tertiary/35')).toBe(false)
    expect(isSelected(s2After)).toBe(true)
  })

  it('IV-04 preserves data-* / aria-* anchors and hover action aria-labels across mixed inbox rows', async () => {
    const tracking: InboxTrackingAdapter = {
      list: async () => [
        {
          fileName: 'track.md',
          title: 'Track item',
          updatedAt: 100,
          path: '/x/track.md',
          status: 'active',
          latest: 'Latest progress'
        }
      ],
      open: () => {},
      openFolder: () => {},
      setStatus: async () => {}
    }

    // 混合场景 A：未读、已读（选中）、运行中、展开/收起询问、空闲父抬头、跟踪项
    store.sessions = [
      session('W0', { lastActiveAt: 900 }),
      session('W1', { lastActiveAt: 800 }),
      session('RUN', { lastActiveAt: 700 }),
      session('P', { lastActiveAt: 600 }),
      session('K', { parentId: 'P', lastActiveAt: 500 }),
      session('U', { lastActiveAt: 400 }),
      session('R', { lastActiveAt: 300 })
    ]
    store.pending = { W0: 1, W1: 1 }
    store.streaming = { RUN: true, K: true }
    store.unreadState = {
      unread: { U: unreadAt(200) },
      read: { R: readAt(100, 150) }
    }
    store.activeSessionId = 'R'
    store.api.agent.pendingInputs = async () => ({
      W0: [choice('q0')],
      W1: [choice('q1')]
    })
    store.api.session.markRead = vi.fn(async () => {})
    store.api.session.markUnread = vi.fn(async () => {})
    store.api.message.list = async () => [
      { id: 'm1', role: 'assistant', content: 'Reply preview', blocks: [] }
    ]

    await mountPage({ tracking })

    const rowU = mustUnread('U')
    const rowR = mustUnread('R')
    const rowRun = mustRow('RUN')
    const rowAsk = container.querySelector<HTMLElement>('[data-inbox-ask-session="W1"]')!
    const rowHead = container.querySelector<HTMLElement>('[data-inbox-family-head="P"]')!
    const rowTrack = container.querySelector<HTMLElement>('[data-tracking-item="track.md"]')!

    for (const [name, row] of [
      ['unread', rowU],
      ['read', rowR],
      ['running', rowRun],
      ['collapsed ask', rowAsk],
      ['idle family head', rowHead],
      ['tracking item', rowTrack]
    ] as const) {
      expect(row.querySelector('[data-inbox-line-slot]'), `${name} slot`).not.toBeNull()
      expect(row.querySelector('[data-inbox-line-open]'), `${name} open`).not.toBeNull()
      expect(row.querySelector('[data-inbox-line-title]'), `${name} title`).not.toBeNull()
    }

    for (const [name, row] of [
      ['unread', rowU],
      ['read', rowR],
      ['collapsed ask', rowAsk]
    ] as const) {
      expect(row.querySelector('[data-inbox-line-meta]'), `${name} meta`).not.toBeNull()
    }

    for (const [name, row] of [
      ['unread', rowU],
      ['read', rowR],
      ['collapsed ask', rowAsk],
      ['tracking item', rowTrack]
    ] as const) {
      expect(row.querySelector('[data-inbox-line-preview]'), `${name} preview`).not.toBeNull()
    }

    expect(isSelected(rowR)).toBe(true)
    expect(rowU.querySelector('[data-inbox-mark-read="U"]')?.getAttribute('aria-label')).toBe(
      en.inbox.markRead
    )
    expect(rowR.querySelector('[data-inbox-mark-unread="R"]')?.getAttribute('aria-label')).toBe(
      en.sidebar.markUnread
    )
    expect(rowTrack.querySelector('[data-tracking-archive]')?.getAttribute('aria-label')).toBe(
      en.inbox.trackingArchive
    )

    // 混合场景 B：无 pendingInputs 时的等待占位行锚点与选中态
    store.api.agent = {}
    store.sessions = [session('WP')]
    store.pending = { WP: 1 }
    store.streaming = {}
    store.unreadState = { unread: {}, read: {} }
    store.activeSessionId = 'WP'
    await mountPage()

    const rowWaiting = mustRow('WP')
    expect(rowWaiting.getAttribute('data-inbox-kind')).toBe('waiting')
    expect(rowWaiting.querySelector('[data-inbox-line-slot]')).not.toBeNull()
    expect(rowWaiting.querySelector('[data-inbox-line-open]')).not.toBeNull()
    expect(rowWaiting.querySelector('[data-inbox-line-title]')).not.toBeNull()
    expect(rowWaiting.querySelector('[data-inbox-line-preview]')).not.toBeNull()
    expect(isSelected(rowWaiting)).toBe(true)
  })
})
