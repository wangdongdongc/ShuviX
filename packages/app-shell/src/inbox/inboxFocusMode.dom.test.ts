// @vitest-environment jsdom
/**
 * 收件箱专注模式（方案 B）与当前跟踪项选中态（jsdom）：
 *
 *   INF-02 专注模式激活前提（focusMode && activeSessionId）与 [data-inbox-panel] 的 group/inbox 容器
 *   INF-03 当前打开会话豁免淡化（运行中 / 未读 / 已读 / 空闲父抬头 / 未读子会话 / 已读子会话）
 *   INF-04 全部「等你回答」豁免淡化（含 pendingInputs 展开卡 + 折叠行，以及无 pendingInputs 的占位行）
 *   INF-05 含等待子会话的父抬头豁免淡化（空闲 / 运行中 / 未读 / 已读父抬头）与负例对照
 *   INF-06 InboxTrackingSection 当前打开选中态与匹配边界（项目 id / notebookPath / 无效会话）
 *   INF-07 空态（无 tracking 或仅有 archived 跟踪项）淡化与恢复
 *   INF-08 同一挂载实例内的动态切换时序（会话 ↔ 跟踪项 ↔ 子询问归零 ↔ 关闭专注模式 ↔ 清空当前会话）
 *   INF-09 淡化下点击交互不阻塞，以及 activeSessionId 变更后面板内焦点归还（blur）
 *   IV-05  已读带摘录行在专注模式下的未选中/选中淡化、表面/层级样式与点击交互不回归
 *
 * mock 沿用 inboxPanel.dom.test.ts 的 `@shuvix/chat-ui` 替身，并将 `focusMode` 暴露为可变字段。
 * 文件是 `.ts`，一律 createElement。
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import i18n from 'i18next'
import { initReactI18next } from 'react-i18next'
import en from '@shuvix/chat-protocol/i18n/locales/en.json'
import type { TaskInfo } from '@shuvix/chat-protocol/types/task'
import type { SessionUnread } from '@shuvix/chat-protocol/sessionUnread'
import type { ChoiceInputRequest, InputRequest } from '@shuvix/chat-protocol/types/inputRequest'
import { TRACKING_PROJECT_ID, type TrackingItem } from '@shuvix/chat-protocol/trackingNotes'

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
  focusMode: false,
  sessions: [] as StoreSession[],
  activeSessionId: null as string | null,
  setActiveSessionId: (_id: string | null) => {},
  streaming: {} as Record<string, boolean>,
  pending: {} as Record<string, number>,
  bg: { tasks: {} as Record<string, TaskInfo> },
  unreadState: {
    unread: {} as Record<string, SessionUnread>,
    read: {} as Record<string, SessionUnread>
  },
  sessionViews: {} as Record<string, unknown>,
  listeners: new Set<StoreListener>(),
  api: { agent: {}, session: {}, message: { list: async () => [] } } as FakeApi,
  respondToInput: (_arg: unknown): Promise<{ success: boolean }> =>
    Promise.resolve({ success: true })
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
    useSessionView: () => ({ status: 'loading' }),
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
    InputRequestForm: ({ request }: { request: InputRequest }) =>
      h('div', { 'data-stub-form': request.id }),
    useChatHost: () => ({ appearance: { focusMode: store.focusMode } }),
    useAppEvent: () => {},
    copyToClipboard: () => {},
    useDialogClose: () => ({}),
    OptionHotkeyGuardContext: optionRows.OptionHotkeyGuardContext,
    OptionHotkeyScopeContext: optionRows.OptionHotkeyScopeContext,
    OPTION_HOTKEY_SCOPE_ATTR: optionRows.OPTION_HOTKEY_SCOPE_ATTR
  }
})

import { InboxPanel, type InboxPanelProps } from './InboxPanel'
import {
  InboxTrackingSection,
  type InboxTrackingAdapter,
  type InboxTrackingSectionProps
} from './InboxTracking'

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true

const DIM_CLASSES = [
  'opacity-30',
  'group-hover/inbox:opacity-100',
  'group-focus-within/inbox:opacity-100'
] as const

// InboxPanel 的参数带缺省值（`= {}`），显式收窄以便 createElement 传 props
const Panel = InboxPanel as (props: InboxPanelProps) => React.JSX.Element

let container: HTMLDivElement
let root: Root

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

function tItem(
  fileName: string,
  status: TrackingItem['status'],
  over: Partial<TrackingItem> = {}
): TrackingItem {
  return {
    fileName,
    title: `Track ${fileName}`,
    updatedAt: 100,
    path: `/x/${fileName}`,
    status,
    latest: `latest ${fileName}`,
    ...over
  }
}

function adapterOf(items: TrackingItem[]): InboxTrackingAdapter & {
  open: ReturnType<typeof vi.fn<(fileName: string, title?: string) => void>>
  setStatus: ReturnType<typeof vi.fn>
} {
  return {
    list: async () => items.map((x) => ({ ...x })),
    open: vi.fn<(fileName: string, title?: string) => void>(),
    openFolder: () => {},
    setStatus: vi.fn(async () => {})
  }
}

function setActive(id: string | null): void {
  const prev = { ...store }
  store.activeSessionId = id
  for (const listener of [...store.listeners]) listener(store, prev)
}

const selectSpy = vi.fn((id: string | null) => {
  setActive(id)
})

async function flush(): Promise<void> {
  for (let i = 0; i < 4; i++) {
    await act(async () => {
      await Promise.resolve()
    })
  }
}

async function mountPanel(props: InboxPanelProps = {}): Promise<void> {
  act(() => root.render(createElement(Panel, props)))
  await flush()
}

function mountTrackingSection(props: InboxTrackingSectionProps): void {
  act(() => root.render(createElement(InboxTrackingSection, props)))
}

function mustEl(selector: string): HTMLElement {
  const el = container.querySelector<HTMLElement>(selector)
  if (!el) throw new Error(`element not found: ${selector}`)
  return el
}

function expectDimmed(el: Element, label?: string): void {
  for (const cls of DIM_CLASSES) {
    expect(el.classList.contains(cls), `${label ?? el.tagName} missing ${cls}`).toBe(true)
  }
}

function expectBright(el: Element, label?: string): void {
  for (const cls of DIM_CLASSES) {
    expect(el.classList.contains(cls), `${label ?? el.tagName} unexpectedly has ${cls}`).toBe(false)
  }
}

function expectSelected(el: Element, label?: string): void {
  expect(el.getAttribute('data-selected'), `${label ?? el.tagName} data-selected`).toBe('')
  expect(el.getAttribute('aria-current'), `${label ?? el.tagName} aria-current`).toBe('true')
}

function expectNotSelected(el: Element, label?: string): void {
  expect(el.hasAttribute('data-selected'), `${label ?? el.tagName} data-selected`).toBe(false)
  expect(el.hasAttribute('aria-current'), `${label ?? el.tagName} aria-current`).toBe(false)
}

beforeAll(async () => {
  if (!Element.prototype.scrollIntoView) Element.prototype.scrollIntoView = () => {}
  await i18n.use(initReactI18next).init({
    lng: 'en',
    resources: { en: { translation: en } },
    showSupportNotice: false
  })
})

beforeEach(() => {
  store.focusMode = false
  store.sessions = []
  store.activeSessionId = null
  store.streaming = {}
  store.pending = {}
  store.bg = { tasks: {} }
  store.unreadState = { unread: {}, read: {} }
  store.sessionViews = {}
  store.api = { agent: {}, session: {}, message: { list: async () => [] } }
  store.respondToInput = vi.fn(async () => ({ success: true }))
  selectSpy.mockClear()
  store.setActiveSessionId = selectSpy
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  ;(document.activeElement as HTMLElement | null)?.blur?.()
})

// ─── INF-02 专注模式激活前提与 group/inbox 容器 ───────────────────────────────────

describe('INF-02 focus mode activation precondition and group/inbox container', () => {
  function setupMixedContent(): InboxTrackingAdapter {
    store.sessions = [session('RUN'), session('UNR'), session('RD'), session('other')]
    store.streaming = { RUN: true }
    store.unreadState = {
      unread: { UNR: unreadAt(200) },
      read: { RD: readAt(100) }
    }
    return adapterOf([tItem('a.md', 'active'), tItem('b.md', 'waiting')])
  }

  function allTrackedTargets(): Array<[string, HTMLElement]> {
    return [
      ['tracking heading', mustEl('[data-inbox-section="tracking"] h2')],
      ['sessions heading', mustEl('[data-inbox-section="sessions"] h2')],
      ['tracking a.md', mustEl('[data-tracking-item="a.md"]')],
      ['tracking b.md', mustEl('[data-tracking-item="b.md"]')],
      ['running RUN', mustEl('[data-inbox-item="RUN"]')],
      ['unread UNR', mustEl('[data-inbox-unread="UNR"]')],
      ['read RD', mustEl('[data-inbox-unread="RD"][data-inbox-read]')]
    ]
  }

  it.each<[string, boolean, string | null]>([
    ['focusMode=false, activeSessionId="other" → nothing dimmed', false, 'other'],
    ['focusMode=true, activeSessionId=null → nothing dimmed', true, null]
  ])('INF-02 %s', async (_label, focusMode, activeSessionId) => {
    const tracking = setupMixedContent()
    store.focusMode = focusMode
    store.activeSessionId = activeSessionId
    await mountPanel({ tracking })

    for (const [name, el] of allTrackedTargets()) {
      expectBright(el, name)
    }
  })

  it('INF-02 focusMode=true, activeSessionId="other" → group/inbox container and all non-exempt items dimmed', async () => {
    const tracking = setupMixedContent()
    store.focusMode = true
    store.activeSessionId = 'other'
    await mountPanel({ tracking })

    const panel = mustEl('[data-inbox-panel]')
    expect(panel.classList.contains('group/inbox')).toBe(true)

    for (const [name, el] of allTrackedTargets()) {
      expectDimmed(el, name)
    }
  })
})

// ─── INF-03 当前打开会话豁免淡化 ─────────────────────────────────────────────────

describe('INF-03 active session row is exempt from dimming', () => {
  it('INF-03 running session active → selected & bright, sibling rows and heading dimmed', async () => {
    store.focusMode = true
    store.sessions = [session('RUN'), session('UNR')]
    store.streaming = { RUN: true }
    store.unreadState = { unread: { UNR: unreadAt(100) }, read: {} }
    store.activeSessionId = 'RUN'
    await mountPanel()

    const run = mustEl('[data-inbox-item="RUN"]')
    expectSelected(run, 'RUN')
    expectBright(run, 'RUN')

    expectDimmed(mustEl('[data-inbox-unread="UNR"]'), 'UNR')
    expectNotSelected(mustEl('[data-inbox-unread="UNR"]'), 'UNR')
    expectDimmed(mustEl('[data-inbox-section="sessions"] h2'), 'sessions heading')
  })

  it('INF-03 unread reply active → selected & bright, sibling rows and heading dimmed', async () => {
    store.focusMode = true
    store.sessions = [session('RUN'), session('UNR')]
    store.streaming = { RUN: true }
    store.unreadState = { unread: { UNR: unreadAt(100) }, read: {} }
    store.activeSessionId = 'UNR'
    await mountPanel()

    const unr = mustEl('[data-inbox-unread="UNR"]')
    expectSelected(unr, 'UNR')
    expectBright(unr, 'UNR')

    expectDimmed(mustEl('[data-inbox-item="RUN"]'), 'RUN')
    expectDimmed(mustEl('[data-inbox-section="sessions"] h2'), 'sessions heading')
  })

  it('INF-03 read reply active → selected & bright, sibling rows and heading dimmed', async () => {
    store.focusMode = true
    store.sessions = [session('RUN'), session('RD')]
    store.streaming = { RUN: true }
    store.unreadState = { unread: {}, read: { RD: readAt(100) } }
    store.activeSessionId = 'RD'
    await mountPanel()

    const rd = mustEl('[data-inbox-unread="RD"][data-inbox-read]')
    expectSelected(rd, 'RD')
    expectBright(rd, 'RD')

    expectDimmed(mustEl('[data-inbox-item="RUN"]'), 'RUN')
    expectDimmed(mustEl('[data-inbox-section="sessions"] h2'), 'sessions heading')
  })

  it('INF-03 idle family head active → head selected & bright, child and heading dimmed', async () => {
    store.focusMode = true
    store.sessions = [session('P'), session('C', { parentId: 'P' })]
    store.unreadState = { unread: { C: unreadAt(100) }, read: {} }
    store.activeSessionId = 'P'
    await mountPanel()

    const head = mustEl('[data-inbox-family-head="P"]')
    expectSelected(head, 'P')
    expectBright(head, 'P')

    const child = mustEl('[data-inbox-unread="C"]')
    expectNotSelected(child, 'C')
    expectDimmed(child, 'C')
    expectDimmed(mustEl('[data-inbox-section="sessions"] h2'), 'sessions heading')
  })

  it.each<[string, 'unread' | 'read']>([
    ['unread child active → child selected & bright, idle parent head stays dimmed', 'unread'],
    ['read child active → child selected & bright, idle parent head stays dimmed', 'read']
  ])('INF-03 %s', async (_label, kind) => {
    store.focusMode = true
    store.sessions = [session('P'), session('C', { parentId: 'P' })]
    store.unreadState =
      kind === 'unread'
        ? { unread: { C: unreadAt(100) }, read: {} }
        : { unread: {}, read: { C: readAt(100) } }
    store.activeSessionId = 'C'
    await mountPanel()

    const childSel =
      kind === 'read' ? '[data-inbox-unread="C"][data-inbox-read]' : '[data-inbox-unread="C"]'
    const child = mustEl(childSel)
    expectSelected(child, 'C')
    expectBright(child, 'C')

    const head = mustEl('[data-inbox-family-head="P"]')
    expectNotSelected(head, 'P')
    expectDimmed(head, 'P')
    expectDimmed(mustEl('[data-inbox-section="sessions"] h2'), 'sessions heading')
  })
})

// ─── INF-04 全部「等你回答」豁免淡化 ────────────────────────────────────────────

describe('INF-04 waiting asks stay bright in focus mode', () => {
  it('INF-04 with agent.pendingInputs: expanded card and collapsed ask row stay bright; non-active running/unread rows dim', async () => {
    store.focusMode = true
    store.activeSessionId = 'other'
    store.sessions = [
      session('W1', { lastActiveAt: 300 }),
      session('W2', { lastActiveAt: 200 }),
      session('RUN', { lastActiveAt: 100 }),
      session('UNR', { lastActiveAt: 50 }),
      session('other')
    ]
    store.pending = { W1: 1, W2: 1 }
    store.streaming = { RUN: true }
    store.unreadState = { unread: { UNR: unreadAt(100) }, read: {} }
    store.api.agent.pendingInputs = async () => ({
      W1: [choice('q1', 100)],
      W2: [choice('q2', 200)]
    })
    await mountPanel()

    const card = mustEl('[data-inbox-card][data-inbox-card-session="W1"]')
    const collapsed = mustEl('[data-inbox-ask][data-inbox-ask-session="W2"]')
    expectBright(card, 'expanded ask card')
    expectBright(collapsed, 'collapsed ask row')

    expectDimmed(mustEl('[data-inbox-item="RUN"]'), 'RUN')
    expectDimmed(mustEl('[data-inbox-unread="UNR"]'), 'UNR')
    expectDimmed(mustEl('[data-inbox-section="sessions"] h2'), 'sessions heading')
  })

  it('INF-04 without agent.pendingInputs: waiting placeholder row stays bright while running row dims', async () => {
    store.focusMode = true
    store.activeSessionId = 'other'
    store.sessions = [session('W1'), session('RUN'), session('other')]
    store.pending = { W1: 1 }
    store.streaming = { RUN: true }
    store.api.agent = {}
    await mountPanel()

    const waitingRow = mustEl('[data-inbox-item="W1"][data-inbox-kind="waiting"]')
    expectBright(waitingRow, 'waiting placeholder row')

    expectDimmed(mustEl('[data-inbox-item="RUN"]'), 'RUN')
    expectDimmed(mustEl('[data-inbox-section="sessions"] h2'), 'sessions heading')
  })
})

// ─── INF-05 含等待子会话的父抬头豁免与负例对照 ───────────────────────────────────

describe('INF-05 parent head exemption when holding a waiting child vs negative controls', () => {
  type ParentKind = 'idle' | 'running' | 'unread' | 'read'
  type ChildKind = 'waiting' | 'running' | 'unread' | 'read'

  function arrangeFamily(parentKind: ParentKind, childKind: ChildKind): string {
    store.focusMode = true
    store.activeSessionId = 'other'
    store.sessions = [session('P'), session('C', { parentId: 'P' }), session('other')]

    if (parentKind === 'running') store.streaming.P = true
    if (parentKind === 'unread') store.unreadState.unread.P = unreadAt(200)
    if (parentKind === 'read') store.unreadState.read.P = readAt(200)

    if (childKind === 'waiting') store.pending.C = 1
    if (childKind === 'running') store.streaming.C = true
    if (childKind === 'unread') store.unreadState.unread.C = unreadAt(100)
    if (childKind === 'read') store.unreadState.read.C = readAt(100)

    if (parentKind === 'idle') return '[data-inbox-family-head="P"]'
    if (parentKind === 'running') return '[data-inbox-item="P"]'
    if (parentKind === 'unread') return '[data-inbox-unread="P"]:not([data-inbox-read])'
    return '[data-inbox-unread="P"][data-inbox-read]'
  }

  it.each<ParentKind>(['idle', 'running', 'unread', 'read'])(
    'INF-05 %s parent with waiting child → parent head stays bright',
    async (parentKind) => {
      const headSel = arrangeFamily(parentKind, 'waiting')
      await mountPanel()
      expectBright(mustEl(headSel), `${parentKind} parent with waiting child`)
    }
  )

  it.each<[ParentKind, Exclude<ChildKind, 'waiting'>]>([
    ['idle', 'running'],
    ['idle', 'unread'],
    ['idle', 'read'],
    ['running', 'running'],
    ['running', 'unread'],
    ['running', 'read'],
    ['unread', 'running'],
    ['unread', 'unread'],
    ['unread', 'read'],
    ['read', 'running'],
    ['read', 'unread'],
    ['read', 'read']
  ])(
    'INF-05 negative control: %s parent with only %s child → parent head dims',
    async (parentKind, childKind) => {
      const headSel = arrangeFamily(parentKind, childKind)
      await mountPanel()
      expectDimmed(mustEl(headSel), `${parentKind} parent with ${childKind} child`)
    }
  )
})

// ─── INF-06 跟踪项当前打开选中态与匹配边界 ──────────────────────────────────────

describe('INF-06 InboxTrackingSection active tracking selection and matching boundaries', () => {
  const ITEMS: TrackingItem[] = [
    tItem('a.md', 'active'),
    tItem('b.md', 'waiting'),
    tItem('z.md', 'archived')
  ]

  function renderSection(): void {
    mountTrackingSection({
      adapter: adapterOf(ITEMS),
      items: ITEMS,
      now: 1000,
      patch: () => {},
      rescan: () => {},
      onArchived: () => {},
      dim: true
    })
  }

  it('INF-06 matches active tracking session by TRACKING_PROJECT_ID + notebookPath and shifts on switch', () => {
    store.sessions = [
      session('SA', { projectId: TRACKING_PROJECT_ID, settings: { notebookPath: 'a.md' } }),
      session('SB', { projectId: TRACKING_PROJECT_ID, settings: { notebookPath: 'b.md' } })
    ]
    store.activeSessionId = 'SA'
    renderSection()

    expect(container.querySelector('[data-tracking-item="z.md"]')).toBeNull()

    // ① 选中 a.md：a.md 选中且不淡化，b.md 和分节头 h2 淡化
    const rowA = mustEl('[data-tracking-item="a.md"]')
    const rowB = mustEl('[data-tracking-item="b.md"]')
    const heading = mustEl('[data-inbox-section="tracking"] h2')
    expectSelected(rowA, 'a.md')
    expectBright(rowA, 'a.md')
    expectNotSelected(rowB, 'b.md')
    expectDimmed(rowB, 'b.md')
    expectDimmed(heading, 'tracking heading')

    // ② 切至 b.md：选中与豁免同步转移
    store.activeSessionId = 'SB'
    renderSection()

    expectNotSelected(mustEl('[data-tracking-item="a.md"]'), 'a.md after switch')
    expectDimmed(mustEl('[data-tracking-item="a.md"]'), 'a.md after switch')
    expectSelected(mustEl('[data-tracking-item="b.md"]'), 'b.md after switch')
    expectBright(mustEl('[data-tracking-item="b.md"]'), 'b.md after switch')
    expectDimmed(mustEl('[data-inbox-section="tracking"] h2'), 'tracking heading after switch')
  })

  it.each<[string, StoreSession[], string | null]>([
    [
      'non-tracking project with same notebookPath',
      [session('S1', { projectId: 'other-project', settings: { notebookPath: 'a.md' } })],
      'S1'
    ],
    [
      'null projectId with same notebookPath',
      [session('S1', { projectId: null, settings: { notebookPath: 'a.md' } })],
      'S1'
    ],
    [
      'tracking project missing notebookPath',
      [session('S1', { projectId: TRACKING_PROJECT_ID, settings: {} })],
      'S1'
    ],
    [
      'activeSessionId not found in sessions',
      [session('SA', { projectId: TRACKING_PROJECT_ID, settings: { notebookPath: 'a.md' } })],
      'nonexistent'
    ]
  ])('INF-06 negative boundary (%s) → all dimmed, none selected', (_label, sessions, activeId) => {
    store.sessions = sessions
    store.activeSessionId = activeId
    renderSection()

    for (const file of ['a.md', 'b.md']) {
      const row = mustEl(`[data-tracking-item="${file}"]`)
      expectNotSelected(row, file)
      expectDimmed(row, file)
    }
    expectDimmed(mustEl('[data-inbox-section="tracking"] h2'), 'tracking heading')
  })
})

// ─── INF-07 空态淡化与恢复 ───────────────────────────────────────────────────────

describe('INF-07 empty state dimming and recovery', () => {
  it.each<[string, () => InboxPanelProps]>([
    ['without tracking adapter', () => ({})],
    [
      'with only archived tracking items',
      () => ({ tracking: adapterOf([tItem('z.md', 'archived')]) })
    ]
  ])(
    'INF-07 %s: dimmed under focusMode + activeSessionId, restored when either turns off',
    async (_label, makeProps) => {
      const props = makeProps()
      store.focusMode = true
      store.activeSessionId = 'other'
      await mountPanel(props)

      expectDimmed(mustEl('[data-inbox-empty]'), 'empty state when active')

      store.focusMode = false
      await mountPanel(props)
      expectBright(mustEl('[data-inbox-empty]'), 'empty state after focusMode=false')

      store.focusMode = true
      store.activeSessionId = null
      await mountPanel(props)
      expectBright(mustEl('[data-inbox-empty]'), 'empty state after activeSessionId=null')
    }
  )
})

// ─── INF-08 动态切换时序 ─────────────────────────────────────────────────────────

describe('INF-08 dynamic transition sequence within one mounted InboxPanel', () => {
  it('INF-08 running → tracking notebook → child ask cleared → focusMode off → activeSessionId cleared', async () => {
    const tracking = adapterOf([tItem('track.md', 'active')])
    store.sessions = [
      session('RUN'),
      session('NOTE', {
        projectId: TRACKING_PROJECT_ID,
        settings: { notebookPath: 'track.md' }
      }),
      session('P'),
      session('C', { parentId: 'P' })
    ]
    store.streaming = { RUN: true, C: true }
    store.pending = { C: 1 }
    store.focusMode = true
    store.activeSessionId = 'RUN'

    // ① 选中运行中会话 → RUN 清晰且选中、跟踪项淡化、含等待子会话的父抬头 P 清晰
    await mountPanel({ tracking })
    expectSelected(mustEl('[data-inbox-item="RUN"]'), 'step 1 RUN')
    expectBright(mustEl('[data-inbox-item="RUN"]'), 'step 1 RUN')
    expectNotSelected(mustEl('[data-tracking-item="track.md"]'), 'step 1 track.md')
    expectDimmed(mustEl('[data-tracking-item="track.md"]'), 'step 1 track.md')
    expectBright(mustEl('[data-inbox-family-head="P"]'), 'step 1 parent P')

    // ② 切至跟踪项笔记本 → track.md 选中且清晰、RUN 取消选中并淡化
    setActive('NOTE')
    await mountPanel({ tracking })
    expectSelected(mustEl('[data-tracking-item="track.md"]'), 'step 2 track.md')
    expectBright(mustEl('[data-tracking-item="track.md"]'), 'step 2 track.md')
    expectNotSelected(mustEl('[data-inbox-item="RUN"]'), 'step 2 RUN')
    expectDimmed(mustEl('[data-inbox-item="RUN"]'), 'step 2 RUN')
    expectBright(mustEl('[data-inbox-family-head="P"]'), 'step 2 parent P')

    // ③ 子询问归零（子会话仍在运行，父抬头保留）→ 父抬头 P 转为淡化
    store.pending = {}
    await mountPanel({ tracking })
    expectDimmed(mustEl('[data-inbox-family-head="P"]'), 'step 3 parent P')
    expectSelected(mustEl('[data-tracking-item="track.md"]'), 'step 3 track.md')
    expectBright(mustEl('[data-tracking-item="track.md"]'), 'step 3 track.md')

    // ④ 关闭 focusMode=false → 全部淡化清除、选中态保留
    store.focusMode = false
    await mountPanel({ tracking })
    expectBright(mustEl('[data-inbox-item="RUN"]'), 'step 4 RUN')
    expectBright(mustEl('[data-inbox-family-head="P"]'), 'step 4 parent P')
    expectBright(mustEl('[data-inbox-section="tracking"] h2'), 'step 4 tracking heading')
    expectBright(mustEl('[data-inbox-section="sessions"] h2'), 'step 4 sessions heading')
    expectSelected(mustEl('[data-tracking-item="track.md"]'), 'step 4 track.md')

    // ⑤ activeSessionId=null → 选中态清除
    setActive(null)
    await mountPanel({ tracking })
    expectNotSelected(mustEl('[data-tracking-item="track.md"]'), 'step 5 track.md')
    expectBright(mustEl('[data-tracking-item="track.md"]'), 'step 5 track.md')
  })
})

// ─── INF-09 淡化下交互不阻塞与打开会话后焦点归还 ────────────────────────────────

describe('INF-09 interactions stay unblocked while dimmed and focus blurs on activeSessionId change', () => {
  it('INF-09 clicking dimmed session and tracking rows fires callbacks; changing activeSessionId blurs panel focus', async () => {
    const tracking = adapterOf([tItem('a.md', 'active')])
    const onSelectSession = vi.fn()
    store.focusMode = true
    store.activeSessionId = 'other'
    store.sessions = [session('RUN'), session('UNR'), session('other')]
    store.streaming = { RUN: true }
    store.unreadState = { unread: { UNR: unreadAt(100) }, read: {} }

    const props: InboxPanelProps = { tracking, onSelectSession }
    await mountPanel(props)

    const runRow = mustEl('[data-inbox-item="RUN"]')
    const unreadRow = mustEl('[data-inbox-unread="UNR"]')
    const trackRow = mustEl('[data-tracking-item="a.md"]')
    expectDimmed(runRow, 'RUN')
    expectDimmed(unreadRow, 'UNR')
    expectDimmed(trackRow, 'a.md')

    // 淡化下点击会话行与跟踪项仍正常触发回调
    act(() => runRow.querySelector<HTMLButtonElement>('[data-inbox-line-open]')!.click())
    act(() => unreadRow.querySelector<HTMLButtonElement>('[data-inbox-line-open]')!.click())
    act(() => trackRow.querySelector<HTMLButtonElement>('[data-tracking-open]')!.click())
    expect(onSelectSession.mock.calls).toEqual([['RUN'], ['UNR']])
    expect(tracking.open).toHaveBeenCalledWith('a.md', 'Track a.md')

    // 面板内按钮聚焦后 activeSessionId 变更 → 焦点被 blur() 移出面板
    const panel = mustEl('[data-inbox-panel]')
    const btn = runRow.querySelector<HTMLButtonElement>('[data-inbox-line-open]')!
    act(() => btn.focus())
    expect(panel.contains(document.activeElement)).toBe(true)

    setActive('RUN')
    await mountPanel(props)
    expect(panel.contains(document.activeElement)).toBe(false)
  })
})

// ─── IV-05 已读带摘录行专注模式淡化与点击交互回归 ────────────────────────────────

describe('IV-05 read row with reply excerpt in focus mode', () => {
  it('IV-05 dims unselected read row with stripped excerpt, keeps click interactive, and brightens when selected', async () => {
    const onSelectSession = vi.fn((id: string) => {
      setActive(id)
    })
    store.focusMode = true
    store.activeSessionId = 'other'
    store.sessions = [session('RD'), session('RD2'), session('other')]
    store.unreadState = {
      unread: {},
      read: { RD: readAt(200), RD2: readAt(100) }
    }
    store.api.message.list = async (id: string) => [
      {
        id: `m-${id}`,
        sessionId: id,
        role: 'assistant',
        type: 'message',
        content: `## **已完成** 任务 ${id}`,
        model: 'm',
        createdAt: 0,
        blocks: [{ type: 'text', text: `## **已完成** 任务 ${id}` }],
        metadata: null
      }
    ]

    const props: InboxPanelProps = { onSelectSession }
    await mountPanel(props)

    // 未选中态：已读带摘录行淡化且去 Markdown 预览可见，具备未选中表面与层级样式
    const rd = mustEl('[data-inbox-unread="RD"][data-inbox-read]')
    const rdTitle = rd.querySelector<HTMLElement>('[data-inbox-line-title]')!
    const rdPreview = rd.querySelector<HTMLElement>('[data-inbox-line-preview]')!
    expectNotSelected(rd, 'RD unselected')
    expectDimmed(rd, 'RD unselected')
    expect(rd.classList.contains('bg-bg-tertiary/35')).toBe(true)
    expect(rdTitle.classList.contains('font-medium')).toBe(true)
    expect(rdTitle.classList.contains('text-text-primary/85')).toBe(true)
    expect(rdPreview.textContent).toBe('已完成 任务 RD')
    expect(rdPreview.classList.contains('text-text-tertiary/85')).toBe(true)

    // 淡化下点击仍可触发选中回调，不阻塞交互
    const openBtn = rd.querySelector<HTMLButtonElement>('[data-inbox-line-open]')!
    act(() => openBtn.click())
    expect(onSelectSession).toHaveBeenCalledExactlyOnceWith('RD')

    // 选中态：RD 豁免淡化、切换选中表面与文本层级；另一条已读带摘录行 RD2 保持淡化
    await mountPanel(props)
    const rdSelected = mustEl('[data-inbox-unread="RD"][data-inbox-read]')
    const rdSelectedTitle = rdSelected.querySelector<HTMLElement>('[data-inbox-line-title]')!
    const rdSelectedPreview = rdSelected.querySelector<HTMLElement>('[data-inbox-line-preview]')!
    expectSelected(rdSelected, 'RD selected')
    expectBright(rdSelected, 'RD selected')
    expect(rdSelected.classList.contains('bg-bg-active/80')).toBe(true)
    expect(rdSelectedTitle.classList.contains('text-text-primary')).toBe(true)
    expect(rdSelectedPreview.textContent).toBe('已完成 任务 RD')
    expect(rdSelectedPreview.classList.contains('text-text-secondary/80')).toBe(true)

    const rd2 = mustEl('[data-inbox-unread="RD2"][data-inbox-read]')
    expectNotSelected(rd2, 'RD2')
    expectDimmed(rd2, 'RD2')
    expect(rd2.querySelector('[data-inbox-line-preview]')?.textContent).toBe('已完成 任务 RD2')
  })
})
