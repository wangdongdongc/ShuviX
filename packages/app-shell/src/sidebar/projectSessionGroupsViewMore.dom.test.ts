// @vitest-environment jsdom
/**
 * ProjectSessionGroups 的「查看更多」分页（`[data-view-more]`，jsdom）。
 *
 * 契约：所有会话分组列表超出该视图默认展示条数（桌面树状及移动端顶层 `tempInPlace` 默认 8；
 * 移动端钻取单组 `drill.scope` 默认 30）时，底部显示 `[data-view-more]`（文案 `sidebar.viewMore` +
 * 剩余顶层会话数）；每次点击额外多展示一页（步长等于默认展示条数：`8 → 16 → 24 → …` 或
 * `30 → 60 → 90 → …`），直至全部展示后按钮消失，且各分组分页状态相互隔离。
 *
 *   VM-01 桌面树状 · 项目分组多页递增（20 条：8 → 16 → 20）
 *   VM-02 桌面树状 · 临时对话分组（TEMP_GROUP_KEY）多页递增（20 条：8 → 16 → 20）
 *   VM-03 桌面树状 · Bot 分组多页递增（生效 bot，20 条：8 → 16 → 20）
 *   VM-04 移动端 drill 顶层 tempInPlace 多页递增（临时区 8 → 16 → 20，项目/Bot 保持导航行）
 *   VM-05 移动端 drill 钻取单组 scope 多页递增（项目 / 临时 / Bot 各 75 条：30 → 60 → 75）
 *   VM-06 多分组状态隔离（项目 A / 项目 B / 临时 / Bot 同屏，只点项目 A 不影响其余三组）
 *   VM-07 临界边界（含整除边界）：桌面 N=8 与钻取 N=30 验证 T=0, N-1, N, N+1, 2N, 2N+1
 *   VM-08 子会话（parentId）不占用分页配额
 *   VM-09 Bot 分组特殊态分页（missing 孤儿组 & unknown 扫描中组：18 条 8 → 16 → 18）
 *   VM-10 会话列表动态增删时的分页一致性
 *   VM-11 移动端 drill.scope 切换隔离 & unreadOnly 过滤分页
 *   VM-12 事件冒泡隔离（不触发 onToggleGroup / onSelect）& 折叠重展开保持已展开页数
 *   VM-13 多语种 sidebar.viewMore 文案契约（en / zh / ja）
 *   VM-14 多页连续点击（3 页以上：桌面 25 条与钻取 100 条）
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi, type Mock } from 'vitest'
import { act, createElement, type ComponentProps } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import i18n from 'i18next'
import { initReactI18next } from 'react-i18next'
import en from '@shuvix/chat-protocol/i18n/locales/en.json'
import zh from '@shuvix/chat-protocol/i18n/locales/zh.json'
import ja from '@shuvix/chat-protocol/i18n/locales/ja.json'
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

const store = vi.hoisted(() => ({
  sessions: [] as StoreSession[],
  activeSessionId: null as string | null,
  setActiveSessionId: (_id: string | null) => {},
  streaming: {} as Record<string, boolean>,
  bgKinds: {} as Record<string, 'agent' | 'resident'>,
  unread: {} as Record<string, SessionUnread>,
  interrupted: {} as Record<string, boolean>,
  pending: {} as Record<string, number>,
  sessionPendingInputs: {} as Record<string, Array<Record<string, unknown>>>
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
    selectStreamingSessions: (s: typeof store) => s.streaming,
    useBgTaskStore: () => ({}),
    selectBgRunKinds: () => store.bgKinds,
    useUnreadStore: (selector: (s: { unread: Record<string, SessionUnread> }) => unknown) =>
      selector({ unread: store.unread }),
    selectInterruptedSessions: (s: typeof store) => s.interrupted,
    selectAllPendingCounts: (s: typeof store) => s.pending,
    useChatHost: () => ({ appearance: { focusMode: false } }),
    useAppEvent: () => {},
    getChatApi: () => ({ message: { list: async () => [] } })
  }
})

import {
  ProjectSessionGroups,
  TEMP_GROUP_KEY,
  botGroupKey,
  type BotsSectionCaps,
  type DrillNav,
  type ProjectSessionGroupsProps
} from './ProjectSessionGroups'
import type { BotGroupAdapter, BotGroupItem, BotRegistry } from './useBotRegistry'
import { ContextMenuProvider } from '../contextmenu/ContextMenuProvider'

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true

const PROJECT_A = { id: 'proj-a', name: 'Alpha' }
const PROJECT_B = { id: 'proj-b', name: 'Beta' }
const S = en.sidebar

let container: HTMLDivElement
let root: Root
let lastProps: Partial<ProjectSessionGroupsProps> = {}
let onToggleGroup: Mock<(key: string) => void>
let onSelect: Mock<(id: string) => void>

function bot(name: string, displayName = name, fileName = `${name}.md`): BotGroupItem {
  return { name, displayName, description: '', fileName }
}

function makeBotAdapter(registry: BotRegistry | (() => Promise<BotRegistry>)): BotGroupAdapter {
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

function botsCaps(
  items: BotGroupItem[],
  over?: Partial<BotRegistry> | (() => Promise<BotRegistry>)
): BotsSectionCaps {
  const adapter =
    typeof over === 'function'
      ? makeBotAdapter(over)
      : makeBotAdapter({ bots: items, shadowed: [], invalid: [], ...over })
  return { adapter }
}

function makeSession(id: string, over: Partial<StoreSession> = {}): StoreSession {
  return {
    id,
    title: `Title ${id}`,
    projectId: null,
    parentId: null,
    storageKind: 'durable-sqlite-1',
    settings: {},
    createdAt: 1,
    updatedAt: 1,
    lastActiveAt: 1,
    ...over
  }
}

function projSessions(count: number, projectId = PROJECT_A.id, prefix = 'p'): StoreSession[] {
  return Array.from({ length: count }, (_, i) =>
    makeSession(`${prefix}${i}`, { projectId, createdAt: i + 1, lastActiveAt: count - i })
  )
}

function tempSessions(count: number, prefix = 't'): StoreSession[] {
  return Array.from({ length: count }, (_, i) =>
    makeSession(`${prefix}${i}`, { projectId: null, createdAt: i + 1, lastActiveAt: count - i })
  )
}

function botSessions(count: number, botName: string, prefix = 'b'): StoreSession[] {
  return Array.from({ length: count }, (_, i) =>
    makeSession(`${prefix}${i}`, {
      projectId: null,
      settings: { bot: botName },
      createdAt: i + 1,
      lastActiveAt: count - i
    })
  )
}

function drillAt(scope: string | null, over: Partial<DrillNav> = {}): DrillNav {
  return { scope, onOpen: vi.fn(), ...over }
}

async function flush(): Promise<void> {
  for (let i = 0; i < 6; i++) {
    await act(async () => {
      await Promise.resolve()
    })
  }
}

async function renderTree(props: Partial<ProjectSessionGroupsProps> = {}): Promise<void> {
  lastProps = props
  type ProviderProps = ComponentProps<typeof ContextMenuProvider>
  const provider: Omit<ProviderProps, 'children'> = { render: async () => null }
  act(() => {
    root.render(
      createElement(
        ContextMenuProvider,
        provider as ProviderProps,
        createElement(ProjectSessionGroups, {
          projects: [PROJECT_A],
          collapsed: new Set<string>(),
          onToggleGroup,
          onNewChat: () => {},
          onSelect,
          projectsSection: {},
          ...props
        })
      )
    )
  })
  await flush()
}

async function rerender(patch?: Partial<ProjectSessionGroupsProps>): Promise<void> {
  await renderTree(patch ? { ...lastProps, ...patch } : lastProps)
}

async function click(el: HTMLElement): Promise<void> {
  act(() => {
    el.dispatchEvent(new MouseEvent('click', { bubbles: true }))
  })
  await flush()
}

const topRows = (rootEl: ParentNode = container): HTMLElement[] => [
  ...rootEl.querySelectorAll<HTMLElement>('[data-session-row]:not([data-sub])')
]

const subRows = (rootEl: ParentNode = container): HTMLElement[] => [
  ...rootEl.querySelectorAll<HTMLElement>('[data-session-row][data-sub]')
]

const topRowTitles = (rootEl: ParentNode = container): string[] =>
  topRows(rootEl).map((r) => r.querySelector('span.truncate')?.textContent ?? '')

const viewMoreIn = (rootEl: ParentNode = container): HTMLElement | null =>
  rootEl.querySelector<HTMLElement>('[data-view-more]')

/** 找到指定项目组的包裹容器（含组头与正文） */
function projectGroupBox(name: string): HTMLElement {
  const headers = [...container.querySelectorAll<HTMLElement>('[data-group="project"]')]
  const header = headers.find((h) => h.querySelector('span.truncate')?.textContent === name)
  if (!header?.parentElement) throw new Error(`project group not found: ${name}`)
  return header.parentElement
}

/** 找到临时对话组的包裹容器（含组头与正文） */
function tempGroupBox(): HTMLElement {
  const header = container.querySelector<HTMLElement>('[data-group="temp"]')
  if (!header?.parentElement) throw new Error('temp group not found')
  return header.parentElement
}

/** 找到 bot 组的包裹容器 */
function botGroupBox(name: string): HTMLElement {
  const el = container.querySelector<HTMLElement>(`[data-bot-group="${name}"]`)
  if (!el) throw new Error(`bot group not found: ${name}`)
  return el
}

/** 找到孤儿（missing）bot 组的包裹容器 */
function missingBotGroupBox(name: string): HTMLElement {
  const el = container.querySelector<HTMLElement>(`[data-bot-missing-group="${name}"]`)
  if (!el) throw new Error(`missing bot group not found: ${name}`)
  return el
}

async function expandBot(box: HTMLElement): Promise<void> {
  const btn = box.querySelector<HTMLButtonElement>('[data-group="bot"] button')
  if (!btn) throw new Error('bot group toggle button not found')
  await click(btn)
}

function groupCollapseState(box: HTMLElement): string {
  const collapse = box.querySelector<HTMLElement>('.grid')
  return collapse?.style.gridTemplateRows ?? ''
}

beforeAll(async () => {
  await i18n.use(initReactI18next).init({
    lng: 'en',
    fallbackLng: 'en',
    resources: {
      en: { translation: en },
      zh: { translation: zh },
      ja: { translation: ja }
    },
    interpolation: { escapeValue: false },
    showSupportNotice: false
  })
})

beforeEach(() => {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  store.sessions = []
  store.activeSessionId = null
  store.streaming = {}
  store.bgKinds = {}
  store.unread = {}
  store.interrupted = {}
  store.pending = {}
  store.sessionPendingInputs = {}
  lastProps = {}
  onToggleGroup = vi.fn()
  onSelect = vi.fn()
})

afterEach(async () => {
  act(() => root.unmount())
  container.remove()
  if (i18n.language !== 'en') {
    await act(async () => {
      await i18n.changeLanguage('en')
    })
  }
})

// ─── VM-01 ~ VM-05: 核心分组与视图步长 ────────────────────────────────────────

describe('ProjectSessionGroups view-more pagination: core groups and views', () => {
  it('VM-01 desktop tree · project group pages by 8 (20 sessions: 8 → 16 → 20)', async () => {
    store.sessions = projSessions(20, PROJECT_A.id)
    await renderTree({ projects: [PROJECT_A], collapsed: new Set() })

    const box = projectGroupBox(PROJECT_A.name)
    expect(topRows(box)).toHaveLength(8)
    expect(topRowTitles(box)).toEqual(Array.from({ length: 8 }, (_, i) => `Title p${i}`))
    expect(viewMoreIn(box)!.textContent).toBe(`${S.viewMore}12`)

    await click(viewMoreIn(box)!)
    expect(topRows(box)).toHaveLength(16)
    expect(topRowTitles(box)).toEqual(Array.from({ length: 16 }, (_, i) => `Title p${i}`))
    expect(viewMoreIn(box)!.textContent).toBe(`${S.viewMore}4`)

    await click(viewMoreIn(box)!)
    expect(topRows(box)).toHaveLength(20)
    expect(topRowTitles(box)).toEqual(Array.from({ length: 20 }, (_, i) => `Title p${i}`))
    expect(viewMoreIn(box)).toBeNull()
  })

  it('VM-02 desktop tree · temp group (TEMP_GROUP_KEY) pages by 8 (20 sessions: 8 → 16 → 20)', async () => {
    store.sessions = tempSessions(20)
    await renderTree({ projects: [] })

    const box = tempGroupBox()
    expect(topRows(box)).toHaveLength(8)
    expect(viewMoreIn(box)!.textContent).toBe(`${S.viewMore}12`)

    await click(viewMoreIn(box)!)
    expect(topRows(box)).toHaveLength(16)
    expect(viewMoreIn(box)!.textContent).toBe(`${S.viewMore}4`)

    await click(viewMoreIn(box)!)
    expect(topRows(box)).toHaveLength(20)
    expect(viewMoreIn(box)).toBeNull()
  })

  it('VM-03 desktop tree · active bot group pages by 8 after expanding (20 sessions: 8 → 16 → 20)', async () => {
    store.sessions = botSessions(20, 'scout')
    await renderTree({
      projects: [],
      bots: botsCaps([bot('scout', 'Scout')])
    })

    const box = botGroupBox('scout')
    expect(groupCollapseState(box)).toBe('0fr')
    await expandBot(box)
    expect(groupCollapseState(box)).toBe('1fr')

    expect(topRows(box)).toHaveLength(8)
    expect(viewMoreIn(box)!.textContent).toBe(`${S.viewMore}12`)

    await click(viewMoreIn(box)!)
    expect(topRows(box)).toHaveLength(16)
    expect(viewMoreIn(box)!.textContent).toBe(`${S.viewMore}4`)

    await click(viewMoreIn(box)!)
    expect(topRows(box)).toHaveLength(20)
    expect(viewMoreIn(box)).toBeNull()
  })

  it('VM-04 mobile drill top level with tempInPlace pages temp by 8 while keeping project and bot as nav rows', async () => {
    store.sessions = [
      ...tempSessions(20),
      ...projSessions(2, PROJECT_A.id),
      ...botSessions(2, 'scout')
    ]
    await renderTree({
      projects: [PROJECT_A],
      bots: botsCaps([bot('scout', 'Scout')]),
      drill: drillAt(null, { tempInPlace: true })
    })

    // 项目与 Bot 保持导航行不展开
    expect(container.querySelector(`[data-group-nav="${PROJECT_A.id}"]`)).not.toBeNull()
    expect(container.querySelector(`[data-group-nav="${botGroupKey('scout')}"]`)).not.toBeNull()
    expect(container.querySelector(`[data-group-nav="${TEMP_GROUP_KEY}"]`)).toBeNull()

    const box = tempGroupBox()
    expect(topRows(container)).toHaveLength(8)
    expect(topRows(box)).toHaveLength(8)
    expect(viewMoreIn(box)!.textContent).toBe(`${S.viewMore}12`)

    await click(viewMoreIn(box)!)
    expect(topRows(box)).toHaveLength(16)
    expect(viewMoreIn(box)!.textContent).toBe(`${S.viewMore}4`)

    await click(viewMoreIn(box)!)
    expect(topRows(box)).toHaveLength(20)
    expect(viewMoreIn(box)).toBeNull()
  })

  it.each([
    {
      label: 'project scope',
      scope: PROJECT_A.id,
      make: () => projSessions(75, PROJECT_A.id),
      props: (): Partial<ProjectSessionGroupsProps> => ({ projects: [PROJECT_A] })
    },
    {
      label: 'temp scope (TEMP_GROUP_KEY)',
      scope: TEMP_GROUP_KEY,
      make: () => tempSessions(75),
      props: (): Partial<ProjectSessionGroupsProps> => ({ projects: [] })
    },
    {
      label: 'bot scope (bot:scout)',
      scope: botGroupKey('scout'),
      make: () => botSessions(75, 'scout'),
      props: (): Partial<ProjectSessionGroupsProps> => ({
        projects: [],
        bots: botsCaps([bot('scout', 'Scout')])
      })
    }
  ])('VM-05 mobile drill $label pages by 30 (75 sessions: 30 → 60 → 75)', async (tc) => {
    store.sessions = tc.make()
    await renderTree({ ...tc.props(), drill: drillAt(tc.scope) })

    const scopeEl = container.querySelector<HTMLElement>(`[data-scope-list="${tc.scope}"]`)!
    expect(topRows(scopeEl)).toHaveLength(30)
    expect(viewMoreIn(scopeEl)!.textContent).toBe(`${S.viewMore}45`)

    await click(viewMoreIn(scopeEl)!)
    expect(topRows(scopeEl)).toHaveLength(60)
    expect(viewMoreIn(scopeEl)!.textContent).toBe(`${S.viewMore}15`)

    await click(viewMoreIn(scopeEl)!)
    expect(topRows(scopeEl)).toHaveLength(75)
    expect(viewMoreIn(scopeEl)).toBeNull()
  })
})

// ─── VM-06: 多分组状态隔离 ────────────────────────────────────────────────────

describe('ProjectSessionGroups view-more pagination: isolation', () => {
  it('VM-06 clicking view-more in project A leaves project B, temp, and bot groups untouched', async () => {
    store.sessions = [
      ...projSessions(20, PROJECT_A.id, 'a'),
      ...projSessions(20, PROJECT_B.id, 'b'),
      ...tempSessions(20, 't'),
      ...botSessions(20, 'scout', 'bot')
    ]
    await renderTree({
      projects: [PROJECT_A, PROJECT_B],
      collapsed: new Set(),
      bots: botsCaps([bot('scout', 'Scout')])
    })

    const boxA = projectGroupBox(PROJECT_A.name)
    const boxB = projectGroupBox(PROJECT_B.name)
    const boxTemp = tempGroupBox()
    const boxBot = botGroupBox('scout')
    await expandBot(boxBot)

    for (const box of [boxA, boxB, boxTemp, boxBot]) {
      expect(topRows(box)).toHaveLength(8)
      expect(viewMoreIn(box)!.textContent).toBe(`${S.viewMore}12`)
    }

    await click(viewMoreIn(boxA)!)

    expect(topRows(boxA)).toHaveLength(16)
    expect(viewMoreIn(boxA)!.textContent).toBe(`${S.viewMore}4`)

    for (const box of [boxB, boxTemp, boxBot]) {
      expect(topRows(box)).toHaveLength(8)
      expect(viewMoreIn(box)!.textContent).toBe(`${S.viewMore}12`)
    }
  })
})

// ─── VM-07: 临界边界（含整除边界） ───────────────────────────────────────────

describe('ProjectSessionGroups view-more pagination: exact boundaries', () => {
  it.each([0, 7, 8])('VM-07 desktop (N=8): T=%i shows all rows and no view-more', async (total) => {
    store.sessions = projSessions(total, PROJECT_A.id)
    await renderTree({ projects: [PROJECT_A] })
    const box = projectGroupBox(PROJECT_A.name)
    expect(topRows(box)).toHaveLength(total)
    expect(viewMoreIn(box)).toBeNull()
  })

  it('VM-07 desktop (N=8): T=9 (N+1) shows 8 (1 left) then 9 with no view-more', async () => {
    store.sessions = projSessions(9, PROJECT_A.id)
    await renderTree({ projects: [PROJECT_A] })
    const box = projectGroupBox(PROJECT_A.name)

    expect(topRows(box)).toHaveLength(8)
    expect(viewMoreIn(box)!.textContent).toBe(`${S.viewMore}1`)

    await click(viewMoreIn(box)!)
    expect(topRows(box)).toHaveLength(9)
    expect(viewMoreIn(box)).toBeNull()
  })

  it('VM-07 desktop (N=8): T=16 (2N exact multiple) hides view-more immediately after 1 click without showing 0', async () => {
    store.sessions = projSessions(16, PROJECT_A.id)
    await renderTree({ projects: [PROJECT_A] })
    const box = projectGroupBox(PROJECT_A.name)

    expect(topRows(box)).toHaveLength(8)
    expect(viewMoreIn(box)!.textContent).toBe(`${S.viewMore}8`)

    await click(viewMoreIn(box)!)
    expect(topRows(box)).toHaveLength(16)
    expect(viewMoreIn(box)).toBeNull()
  })

  it('VM-07 desktop (N=8): T=17 (2N+1) leaves 1 after 1 click and hides view-more after 2 clicks', async () => {
    store.sessions = projSessions(17, PROJECT_A.id)
    await renderTree({ projects: [PROJECT_A] })
    const box = projectGroupBox(PROJECT_A.name)

    expect(topRows(box)).toHaveLength(8)
    expect(viewMoreIn(box)!.textContent).toBe(`${S.viewMore}9`)

    await click(viewMoreIn(box)!)
    expect(topRows(box)).toHaveLength(16)
    expect(viewMoreIn(box)!.textContent).toBe(`${S.viewMore}1`)

    await click(viewMoreIn(box)!)
    expect(topRows(box)).toHaveLength(17)
    expect(viewMoreIn(box)).toBeNull()
  })

  it.each([0, 29, 30])(
    'VM-07 drill scope (N=30): T=%i shows all rows and no view-more',
    async (total) => {
      store.sessions = projSessions(total, PROJECT_A.id)
      await renderTree({ projects: [PROJECT_A], drill: drillAt(PROJECT_A.id) })
      expect(topRows()).toHaveLength(total)
      expect(viewMoreIn()).toBeNull()
    }
  )

  it('VM-07 drill scope (N=30): T=31 (N+1) shows 30 (1 left) then 31 with no view-more', async () => {
    store.sessions = projSessions(31, PROJECT_A.id)
    await renderTree({ projects: [PROJECT_A], drill: drillAt(PROJECT_A.id) })

    expect(topRows()).toHaveLength(30)
    expect(viewMoreIn()!.textContent).toBe(`${S.viewMore}1`)

    await click(viewMoreIn()!)
    expect(topRows()).toHaveLength(31)
    expect(viewMoreIn()).toBeNull()
  })

  it('VM-07 drill scope (N=30): T=60 (2N exact multiple) hides view-more immediately after 1 click without showing 0', async () => {
    store.sessions = projSessions(60, PROJECT_A.id)
    await renderTree({ projects: [PROJECT_A], drill: drillAt(PROJECT_A.id) })

    expect(topRows()).toHaveLength(30)
    expect(viewMoreIn()!.textContent).toBe(`${S.viewMore}30`)

    await click(viewMoreIn()!)
    expect(topRows()).toHaveLength(60)
    expect(viewMoreIn()).toBeNull()
  })

  it('VM-07 drill scope (N=30): T=61 (2N+1) leaves 1 after 1 click and hides view-more after 2 clicks', async () => {
    store.sessions = projSessions(61, PROJECT_A.id)
    await renderTree({ projects: [PROJECT_A], drill: drillAt(PROJECT_A.id) })

    expect(topRows()).toHaveLength(30)
    expect(viewMoreIn()!.textContent).toBe(`${S.viewMore}31`)

    await click(viewMoreIn()!)
    expect(topRows()).toHaveLength(60)
    expect(viewMoreIn()!.textContent).toBe(`${S.viewMore}1`)

    await click(viewMoreIn()!)
    expect(topRows()).toHaveLength(61)
    expect(viewMoreIn()).toBeNull()
  })
})

// ─── VM-08 ~ VM-14: 子会话、特殊态、动态变更、交互与文案 ────────────────────

describe('ProjectSessionGroups view-more pagination: sub-sessions, special states, and mutations', () => {
  it('VM-08 sub-sessions (parentId) do not consume top-level pagination quota', async () => {
    const parents = projSessions(10, PROJECT_A.id, 'p')
    const subsOfFirst = Array.from({ length: 3 }, (_, i) =>
      makeSession(`p0-sub${i}`, { projectId: PROJECT_A.id, parentId: 'p0', createdAt: 100 + i })
    )
    const subsOfNinth = Array.from({ length: 2 }, (_, i) =>
      makeSession(`p8-sub${i}`, { projectId: PROJECT_A.id, parentId: 'p8', createdAt: 200 + i })
    )
    store.sessions = [...parents, ...subsOfFirst, ...subsOfNinth]
    await renderTree({ projects: [PROJECT_A] })

    const box = projectGroupBox(PROJECT_A.name)
    expect(topRows(box)).toHaveLength(8)
    expect(subRows(box)).toHaveLength(3)
    expect(topRowTitles(box)).not.toContain('Title p8')
    expect(viewMoreIn(box)!.textContent).toBe(`${S.viewMore}2`)

    await click(viewMoreIn(box)!)
    expect(topRows(box)).toHaveLength(10)
    expect(subRows(box)).toHaveLength(5)
    expect(topRowTitles(box)).toContain('Title p8')
    expect(viewMoreIn(box)).toBeNull()
  })

  it('VM-09 missing bot orphan group pages by 8 (18 sessions: 8 → 16 → 18)', async () => {
    store.sessions = botSessions(18, 'ghost')
    await renderTree({
      projects: [],
      bots: botsCaps([])
    })

    const box = missingBotGroupBox('ghost')
    await expandBot(box)
    expect(groupCollapseState(box)).toBe('1fr')

    expect(topRows(box)).toHaveLength(8)
    expect(viewMoreIn(box)!.textContent).toBe(`${S.viewMore}10`)

    await click(viewMoreIn(box)!)
    expect(topRows(box)).toHaveLength(16)
    expect(viewMoreIn(box)!.textContent).toBe(`${S.viewMore}2`)

    await click(viewMoreIn(box)!)
    expect(topRows(box)).toHaveLength(18)
    expect(viewMoreIn(box)).toBeNull()
  })

  it('VM-09 unknown (scanning/pending registry) bot group pages by 8 (18 sessions: 8 → 16 → 18)', async () => {
    store.sessions = botSessions(18, 'pendingbot')
    await renderTree({
      projects: [],
      bots: botsCaps([], () => new Promise<BotRegistry>(() => {}))
    })

    const box = container.querySelector<HTMLElement>(
      '[data-bot-group="pendingbot"][data-bot-group-pending]'
    )!
    expect(box).not.toBeNull()
    await expandBot(box)
    expect(groupCollapseState(box)).toBe('1fr')

    expect(topRows(box)).toHaveLength(8)
    expect(viewMoreIn(box)!.textContent).toBe(`${S.viewMore}10`)

    await click(viewMoreIn(box)!)
    expect(topRows(box)).toHaveLength(16)
    expect(viewMoreIn(box)!.textContent).toBe(`${S.viewMore}2`)

    await click(viewMoreIn(box)!)
    expect(topRows(box)).toHaveLength(18)
    expect(viewMoreIn(box)).toBeNull()
  })

  it('VM-10 dynamic deletions collapse remaining count and hide view-more when total fits current limit', async () => {
    store.sessions = projSessions(18, PROJECT_A.id)
    await renderTree({ projects: [PROJECT_A] })
    const box = projectGroupBox(PROJECT_A.name)

    await click(viewMoreIn(box)!)
    expect(topRows(box)).toHaveLength(16)
    expect(viewMoreIn(box)!.textContent).toBe(`${S.viewMore}2`)

    store.sessions = store.sessions.slice(0, 15)
    await rerender()
    expect(topRows(box)).toHaveLength(15)
    expect(viewMoreIn(box)).toBeNull()
  })

  it('VM-10 adding a 9th session to an 8-session group reveals view-more with remaining 1', async () => {
    store.sessions = projSessions(8, PROJECT_A.id)
    await renderTree({ projects: [PROJECT_A] })
    const box = projectGroupBox(PROJECT_A.name)

    expect(topRows(box)).toHaveLength(8)
    expect(viewMoreIn(box)).toBeNull()

    store.sessions = projSessions(9, PROJECT_A.id)
    await rerender()
    expect(topRows(box)).toHaveLength(8)
    expect(viewMoreIn(box)!.textContent).toBe(`${S.viewMore}1`)
  })

  it('VM-10 adding a session after expanding to 16 keeps 16 visible and increments remaining count', async () => {
    store.sessions = projSessions(20, PROJECT_A.id)
    await renderTree({ projects: [PROJECT_A] })
    const box = projectGroupBox(PROJECT_A.name)

    await click(viewMoreIn(box)!)
    expect(topRows(box)).toHaveLength(16)
    expect(viewMoreIn(box)!.textContent).toBe(`${S.viewMore}4`)

    store.sessions = projSessions(21, PROJECT_A.id)
    await rerender()
    expect(topRows(box)).toHaveLength(16)
    expect(viewMoreIn(box)!.textContent).toBe(`${S.viewMore}5`)
  })

  it('VM-11 drill.scope switching isolates pagination across scopes', async () => {
    store.sessions = [
      ...projSessions(70, PROJECT_A.id, 'a'),
      ...projSessions(70, PROJECT_B.id, 'b')
    ]
    await renderTree({
      projects: [PROJECT_A, PROJECT_B],
      drill: drillAt(PROJECT_A.id)
    })

    expect(topRows()).toHaveLength(30)
    await click(viewMoreIn()!)
    expect(topRows()).toHaveLength(60)
    expect(viewMoreIn()!.textContent).toBe(`${S.viewMore}10`)

    await rerender({ drill: drillAt(PROJECT_B.id) })
    expect(topRows()).toHaveLength(30)
    expect(viewMoreIn()!.textContent).toBe(`${S.viewMore}40`)
  })

  it('VM-11 unreadOnly filter in an unexpanded scope pages unread sessions by 30 (65 unread: 30 → 60 → 65)', async () => {
    const all = projSessions(80, PROJECT_A.id, 'u')
    store.sessions = all
    store.unread = Object.fromEntries(
      all.slice(0, 65).map((s, idx) => [s.id, { since: idx + 1 } as SessionUnread])
    )
    await renderTree({
      projects: [PROJECT_A],
      drill: drillAt(PROJECT_A.id)
    })

    const filterBtn = container.querySelector<HTMLButtonElement>('[data-scope-filter]')!
    await click(filterBtn)
    expect(filterBtn.getAttribute('aria-pressed')).toBe('true')

    expect(topRows()).toHaveLength(30)
    expect(viewMoreIn()!.textContent).toBe(`${S.viewMore}35`)

    await click(viewMoreIn()!)
    expect(topRows()).toHaveLength(60)
    expect(viewMoreIn()!.textContent).toBe(`${S.viewMore}5`)

    await click(viewMoreIn()!)
    expect(topRows()).toHaveLength(65)
    expect(viewMoreIn()).toBeNull()
  })

  it('VM-12 clicking view-more does not trigger onToggleGroup/onSelect and survives external collapse/re-expand', async () => {
    store.sessions = projSessions(20, PROJECT_A.id)
    await renderTree({ projects: [PROJECT_A], collapsed: new Set() })
    const box = projectGroupBox(PROJECT_A.name)

    await click(viewMoreIn(box)!)
    expect(onToggleGroup).not.toHaveBeenCalled()
    expect(onSelect).not.toHaveBeenCalled()
    expect(topRows(box)).toHaveLength(16)
    expect(viewMoreIn(box)!.textContent).toBe(`${S.viewMore}4`)

    await rerender({ collapsed: new Set([PROJECT_A.id]) })
    expect(groupCollapseState(box)).toBe('0fr')

    await rerender({ collapsed: new Set() })
    expect(groupCollapseState(box)).toBe('1fr')
    expect(topRows(box)).toHaveLength(16)
    expect(viewMoreIn(box)!.textContent).toBe(`${S.viewMore}4`)
  })

  it('VM-13 locale contract: en / zh / ja sidebar.viewMore are non-empty, interpolation-free, and rendered with count', async () => {
    const locales = [
      { lng: 'en', text: en.sidebar.viewMore },
      { lng: 'zh', text: zh.sidebar.viewMore },
      { lng: 'ja', text: ja.sidebar.viewMore }
    ] as const

    for (const loc of locales) {
      expect(typeof loc.text).toBe('string')
      expect(loc.text.trim().length).toBeGreaterThan(0)
      expect(loc.text).not.toMatch(/\{\{.*?\}\}/)
    }

    store.sessions = projSessions(20, PROJECT_A.id)
    await renderTree({ projects: [PROJECT_A] })

    for (const loc of locales) {
      await act(async () => {
        await i18n.changeLanguage(loc.lng)
      })
      await rerender()
      const btn = viewMoreIn(projectGroupBox(PROJECT_A.name))!
      expect(btn.textContent).toBe(`${loc.text}12`)
    }
  })

  it('VM-14 multi-page clicking (3+ pages): desktop 25 sessions (8→16→24→25) and scope 100 sessions (30→60→90→100)', async () => {
    store.sessions = projSessions(25, PROJECT_A.id)
    await renderTree({ projects: [PROJECT_A] })
    const box = projectGroupBox(PROJECT_A.name)

    expect(topRows(box)).toHaveLength(8)
    expect(viewMoreIn(box)!.textContent).toBe(`${S.viewMore}17`)

    await click(viewMoreIn(box)!)
    expect(topRows(box)).toHaveLength(16)
    expect(viewMoreIn(box)!.textContent).toBe(`${S.viewMore}9`)

    await click(viewMoreIn(box)!)
    expect(topRows(box)).toHaveLength(24)
    expect(viewMoreIn(box)!.textContent).toBe(`${S.viewMore}1`)

    await click(viewMoreIn(box)!)
    expect(topRows(box)).toHaveLength(25)
    expect(viewMoreIn(box)).toBeNull()

    // 移动端钻取 100 条会话：30 → 60 → 90 → 100
    store.sessions = projSessions(100, PROJECT_B.id, 's')
    await renderTree({ projects: [PROJECT_B], drill: drillAt(PROJECT_B.id) })

    expect(topRows()).toHaveLength(30)
    expect(viewMoreIn()!.textContent).toBe(`${S.viewMore}70`)

    await click(viewMoreIn()!)
    expect(topRows()).toHaveLength(60)
    expect(viewMoreIn()!.textContent).toBe(`${S.viewMore}40`)

    await click(viewMoreIn()!)
    expect(topRows()).toHaveLength(90)
    expect(viewMoreIn()!.textContent).toBe(`${S.viewMore}10`)

    await click(viewMoreIn()!)
    expect(topRows()).toHaveLength(100)
    expect(viewMoreIn()).toBeNull()
  })
})
