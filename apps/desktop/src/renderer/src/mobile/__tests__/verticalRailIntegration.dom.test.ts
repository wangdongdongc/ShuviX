// @vitest-environment jsdom
/**
 * 竖向控制轨在折叠态（MobileChatView）与展开态（ChatView）的集成及双态一致性契约（jsdom）。
 *
 * C. 折叠态集成（MobileChatView.tsx）
 *   MC-01  折叠态竖向控制轨（leading / trailing）HTML 回退布局、去旧顶栏/菜单、固定入口顺序与文案
 *   MC-02  折叠态 HTML 回退点击交互（推入全屏子页 + 浏览器历史 + 推页后隐藏 HTML 控制轨）
 *   MC-03  折叠态原生控制轨桥接等价性、不可用项防误触发（无产物不推页）、推页抑制与返回恢复
 *   MC-04  折叠态无活跃会话（activeSessionId === null）：无底部胶囊、原生仅保留 chat-nav
 *   MC-05  回归：verticalBarEdge === 'none' 不渲染控制轨/不上报原生 spec，恢复旧顶栏与「⋯」菜单
 *   MC-06  折叠态动态时序：会话中途切换 verticalBarEdge 与 activeSessionId 无残留旧会话数据
 *
 * D. 展开态集成与双态一致性（ChatView.tsx + MobileChatView.tsx）
 *   CV-01  展开态竖向控制轨（leading / trailing）HTML 回退布局、顶部侧栏+终端、底部胶囊与顶栏去重
 *   CV-02  展开态右侧 SessionPanel 展开/切换/收起与 SessionConfigDialog 打开/关闭
 *   CV-03  展开态 useSessionPanelTool 兜底（tasks / 遗留 subagent / artifacts 归零回落 files 后点 files 直接收起）
 *   CV-04  展开态悬浮占位态（pinnedMode='placeholder'）：仅保留 session-config，误发原生工具事件不打开面板
 *   CV-05  展开态无活跃会话（activeSessionId === null）：仅保留顶部控制胶囊与 desktop-panels
 *   CV-06  展开态原生控制轨桥接等价性（priority 10、active 重推）与弹窗抑制/恢复
 *   CV-07  展开态悬浮窗模式（pinnedMode='floating'）：即使 verticalBarEdge !== 'none' 仍保留顶栏 SessionToolbar + 置顶/关闭
 *   CV-08  回归：展开态 verticalBarEdge === 'none' 不渲染控制轨/不上报原生 spec，顶栏正常渲染 SessionToolbar
 *   CV-09  折叠态 vs 展开态跨视图一致性：同一状态下原生 zone:'bottom' 组与 HTML [data-session-rail-action] 逐项完全一致
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, createElement, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import i18n from 'i18next'
import { initReactI18next } from 'react-i18next'
import en from '@shuvix/chat-protocol/i18n/locales/en.json'
import zh from '@shuvix/chat-protocol/i18n/locales/zh.json'
import ja from '@shuvix/chat-protocol/i18n/locales/ja.json'
import type { AppEvent } from '@shuvix/chat-protocol/appEvents'
import type { SessionArtifact } from '@shuvix/chat-protocol/artifacts'
import type { ChatApi } from '@shuvix/chat-protocol/chatApi'
import type { TaskInfo } from '@shuvix/chat-protocol/types/task'
import { setChatApi, useBgTaskStore, useChatStore } from '@shuvix/chat-ui'

type Props = Record<string, unknown>

const stubs = vi.hoisted(() => ({
  createTerminalTab: vi.fn(),
  pinChatUnpin: vi.fn(async () => undefined),
  pinChatFocus: vi.fn(async () => undefined),
  pinChatPin: vi.fn(async () => undefined),
  pinChatGetAlwaysOnTop: vi.fn(async () => ({ alwaysOnTop: true })),
  pinChatSetAlwaysOnTop: vi.fn(async ({ value }: { value: boolean }) => ({ alwaysOnTop: value }))
}))

vi.mock('@shuvix/app-shell', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@shuvix/app-shell')>()
  const { createElement: h } = await import('react')
  return {
    ...actual,
    ChatBody: ({ header, rightActions, contentOverride, sessionPanel, overlays }: Props) => {
      const sid = useChatStore((s) => s.activeSessionId)
      return h(
        'div',
        { 'data-stub-chat-body': '' },
        header !== undefined
          ? (header as never)
          : h('div', { 'data-stub-chat-header': '' }, rightActions as never),
        contentOverride ? (contentOverride as never) : null,
        sid && !contentOverride ? (sessionPanel as never) : null,
        overlays as never
      )
    },
    SessionPanel: ({ sessionId }: { sessionId: string | null }) => {
      const tool = actual.useSessionPanelTool(sessionId)
      return h('div', { 'data-stub-session-panel': tool ?? 'closed' })
    },
    SessionConfigDialog: ({ sessionId, onClose }: { sessionId: string; onClose: () => void }) =>
      h(
        'div',
        { 'data-stub-session-config': sessionId },
        h('button', { type: 'button', 'data-stub-close-config': '', onClick: onClose }, 'Close')
      ),
    FilesPanel: () => null,
    MediaUrlProvider: ({ children }: { children: ReactNode }) => children,
    StatusBanner: () => null,
    WelcomeView: () => null,
    ConfirmDialog: ({ title, onConfirm }: { title: string; onConfirm: () => void }) =>
      h(
        'div',
        { 'data-stub-confirm': '' },
        h('span', null, title),
        h('button', { type: 'button', onClick: onConfirm }, 'OK')
      ),
    useInboxSections: () => ({ waiting: [], unread: [], running: [] }),
    useSessionExport: () => async () => undefined
  }
})

vi.mock('../MobileFilesPage', async () => {
  const { createElement: h } = await import('react')
  return {
    MobileFilesPage: ({ sessionId, onBack }: { sessionId: string; onBack: () => void }) =>
      h(
        'div',
        { 'data-stub-page': 'files', 'data-stub-page-session': sessionId },
        h('button', { type: 'button', 'data-stub-page-back': '', onClick: onBack }, 'Back')
      )
  }
})

vi.mock('../MobileTasksPage', async () => {
  const { createElement: h } = await import('react')
  return {
    MobileTasksPage: ({ sessionId, onBack }: { sessionId: string; onBack: () => void }) =>
      h(
        'div',
        { 'data-stub-page': 'tasks', 'data-stub-page-session': sessionId },
        h('button', { type: 'button', 'data-stub-page-back': '', onClick: onBack }, 'Back')
      ),
    MobileTaskDetailPage: ({ sessionId, onBack }: { sessionId: string; onBack: () => void }) =>
      h(
        'div',
        { 'data-stub-page': 'task-detail', 'data-stub-page-session': sessionId },
        h('button', { type: 'button', 'data-stub-page-back': '', onClick: onBack }, 'Back')
      )
  }
})

vi.mock('../MobileArtifactsPage', async () => {
  const { createElement: h } = await import('react')
  return {
    MobileArtifactsPage: ({ sessionId, onBack }: { sessionId: string; onBack: () => void }) =>
      h(
        'div',
        { 'data-stub-page': 'artifacts', 'data-stub-page-session': sessionId },
        h('button', { type: 'button', 'data-stub-page-back': '', onClick: onBack }, 'Back')
      ),
    MobileArtifactDetailPage: ({ sessionId, onBack }: { sessionId: string; onBack: () => void }) =>
      h(
        'div',
        { 'data-stub-page': 'artifact-detail', 'data-stub-page-session': sessionId },
        h('button', { type: 'button', 'data-stub-page-back': '', onClick: onBack }, 'Back')
      )
  }
})

vi.mock('../MobileSessionDetails', async () => {
  const { createElement: h } = await import('react')
  return {
    MobileSessionDetails: ({
      sessionId,
      page,
      onBack
    }: {
      sessionId: string
      page: string
      onBack: () => void
    }) =>
      h(
        'div',
        { 'data-stub-details': page, 'data-stub-details-session': sessionId },
        h('button', { type: 'button', 'data-stub-details-back': '', onClick: onBack }, 'Back')
      )
  }
})

vi.mock('../MobileEmptyChat', () => ({ MobileEmptyChat: () => null }))
vi.mock('../useSessionLocation', () => ({ useSessionLocation: () => 'Project' }))
vi.mock('../../components/notebook/NotebookSessionView', () => ({
  NotebookSessionView: () => null
}))
vi.mock('../../host/hostMedia', () => ({ hostMediaResolver: {}, isWebHost: false }))
vi.mock('../../components/chat/WelcomeView', () => ({ EmptySessionHint: () => null }))
vi.mock('../../components/chat/BotBindingChip', () => ({ BotBindingChip: () => null }))
vi.mock('../../components/chat/AgentProfileChip', () => ({ AgentProfileChip: () => null }))
vi.mock('../../components/chat/BrowserWindowButton', () => ({ BrowserWindowButton: () => null }))
vi.mock('../../stores/panelLayout', () => ({
  persistPanelLayout: vi.fn(),
  loadPanelLayout: vi.fn(async () => ({}))
}))
vi.mock('../../stores/terminalStore', () => ({
  useTerminalStore: {
    getState: () => ({
      tabs: [],
      createTab: stubs.createTerminalTab
    })
  },
  resolveCurrentSessionTerminalTarget: () => ({})
}))
vi.mock('../../stores/agentMonitorStore', () => ({
  subscribeAgentMonitor: () => () => undefined,
  useAgentMonitorStore: (selector: (s: { entries: unknown[]; loading: boolean }) => unknown) =>
    selector({ entries: [], loading: false })
}))

import { useSidebarStore as useSharedSidebarStore } from '@shuvix/app-shell'
import { useBottomPanelStore } from '../../stores/bottomPanelStore'
import { useSessionPanelStore } from '../../stores/sessionPanelStore'
import { useNativeVerticalRail, type NativeRailSpec } from '../nativeRailBridge'
import { MobileChatView } from '../MobileChatView'
import { ChatView } from '../../components/chat/ChatView'

const DesktopChatView: (props: { pinnedMode?: 'floating' | 'placeholder' }) => React.JSX.Element =
  ChatView

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true

interface NativeRailWindow extends Window {
  __shuvixSetNativeVerticalRail?: (spec: NativeRailSpec) => void
}

const nativeWindow = window as unknown as NativeRailWindow
const LOCALES = { en, zh, ja } as const

let container: HTMLDivElement
let root: Root | null = null
let sidSeq = 0
let eventListeners: Set<(event: AppEvent) => void>
let artifactResponses: Map<string, () => Promise<SessionArtifact[]>>
let artifactListMock: ReturnType<
  typeof vi.fn<(p: { sessionId: string }) => Promise<SessionArtifact[]>>
>
let nativeSpecs: NativeRailSpec[]
let nativeSetter: ReturnType<typeof vi.fn<(spec: NativeRailSpec) => void>>
let onBack: ReturnType<typeof vi.fn<() => void>>

function nextSid(prefix = 'vr'): string {
  sidSeq += 1
  return `${prefix}-${sidSeq}`
}

function makeSession(id: string, title = 'Chat Session'): Record<string, unknown> {
  return {
    id,
    title,
    projectId: 'proj-1',
    parentId: null,
    storageKind: 'durable-sqlite-1',
    settings: {}
  }
}

function makeArtifact(sessionId: string, name: string): SessionArtifact {
  return {
    sessionId,
    name,
    title: name,
    path: `/artifacts/${sessionId}/${name}`,
    versions: 1,
    updatedAt: 1000
  }
}

function makeTask(sessionId: string, taskId: string, running: boolean): TaskInfo {
  return {
    taskId,
    kind: 'bash',
    sessionId,
    title: `task-${taskId}`,
    status: running ? 'running' : 'done',
    detached: true,
    startedAt: 1000,
    endedAt: running ? null : 2000,
    subject: {
      kind: 'bash',
      command: 'echo ok',
      cwd: '/tmp',
      pid: 321,
      logPath: `/tmp/${taskId}.log`,
      exitCode: running ? null : 0,
      signal: null,
      logCapped: false
    }
  }
}

function installHostApi(): void {
  const api = {
    app: { platform: 'darwin' },
    events: {
      subscribe: (cb: (event: AppEvent) => void) => {
        eventListeners.add(cb)
        return () => {
          eventListeners.delete(cb)
        }
      }
    },
    artifact: {
      list: artifactListMock,
      read: vi.fn(async () => null)
    },
    session: {
      fork: vi.fn(async () => ({ success: false, reason: 'failed' })),
      list: vi.fn(async () => [])
    },
    pinChat: {
      getAlwaysOnTop: stubs.pinChatGetAlwaysOnTop,
      setAlwaysOnTop: stubs.pinChatSetAlwaysOnTop,
      pin: stubs.pinChatPin,
      unpin: stubs.pinChatUnpin,
      focus: stubs.pinChatFocus
    }
  } as unknown as ChatApi
  setChatApi(api)
}

function installNativeSetter(): void {
  nativeSpecs = []
  nativeSetter = vi.fn((spec: NativeRailSpec) => {
    nativeSpecs.push(spec)
  })
  nativeWindow.__shuvixSetNativeVerticalRail = nativeSetter
}

async function flush(): Promise<void> {
  await act(async () => {
    for (let i = 0; i < 6; i += 1) {
      await Promise.resolve()
    }
  })
}

async function emitAppEvent(event: AppEvent): Promise<void> {
  act(() => {
    for (const cb of [...eventListeners]) cb(event)
  })
  await flush()
}

function setLayoutDataset(patch: {
  verticalBarEdge?: string | null
  nativeVerticalRail?: string | null
}): void {
  if ('verticalBarEdge' in patch) {
    if (patch.verticalBarEdge === null || patch.verticalBarEdge === undefined) {
      delete document.documentElement.dataset.verticalBarEdge
    } else {
      document.documentElement.dataset.verticalBarEdge = patch.verticalBarEdge
    }
  }
  if ('nativeVerticalRail' in patch) {
    if (patch.nativeVerticalRail === null || patch.nativeVerticalRail === undefined) {
      delete document.documentElement.dataset.nativeVerticalRail
    } else {
      document.documentElement.dataset.nativeVerticalRail = patch.nativeVerticalRail
    }
  }
  act(() => {
    window.dispatchEvent(new Event('shuvix-layout-metrics'))
  })
}

function dispatchNativeAction(id: string): void {
  act(() => {
    window.dispatchEvent(
      new CustomEvent('shuvixNativeRailAction', {
        detail: { id, rect: { left: 0, top: 0, right: 44, bottom: 44 } }
      })
    )
  })
}

async function historyBack(): Promise<void> {
  await act(async () => {
    await new Promise<void>((resolve) => {
      window.addEventListener('popstate', () => resolve(), { once: true })
      window.history.back()
    })
  })
  await flush()
}

function render(node: ReactNode): void {
  if (!root) root = createRoot(container)
  act(() => {
    root!.render(node)
  })
}

function unmount(): void {
  if (!root) return
  act(() => {
    root!.unmount()
  })
  root = null
}

function click(el: Element): void {
  act(() => {
    el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
  })
}

function railActionButtons(scope: ParentNode = container): HTMLButtonElement[] {
  return Array.from(scope.querySelectorAll<HTMLButtonElement>('[data-session-rail-action]'))
}

function railActionButton(kind: string, scope: ParentNode = container): HTMLButtonElement {
  const btn = scope.querySelector<HTMLButtonElement>(`[data-session-rail-action="${kind}"]`)
  if (!btn) throw new Error(`Missing [data-session-rail-action="${kind}"]`)
  return btn
}

function isRailActionActive(btn: HTMLButtonElement): boolean {
  return btn.className.includes('bg-accent/15')
}

function setActiveSession(
  sid: string | null,
  extraSessions: Array<Record<string, unknown>> = []
): void {
  const sessions = sid ? [makeSession(sid), ...extraSessions] : extraSessions
  act(() => {
    useChatStore.setState({
      activeSessionId: sid,
      sessions: sessions as never
    })
  })
}

beforeAll(async () => {
  if (!i18n.isInitialized) {
    await i18n.use(initReactI18next).init({
      lng: 'en',
      fallbackLng: 'en',
      resources: {
        en: { translation: en },
        zh: { translation: zh },
        ja: { translation: ja }
      },
      interpolation: { escapeValue: false }
    })
  } else {
    for (const [lang, bundle] of Object.entries(LOCALES)) {
      if (!i18n.hasResourceBundle(lang, 'translation')) {
        i18n.addResourceBundle(lang, 'translation', bundle, true, true)
      }
    }
  }
})

beforeEach(async () => {
  container = document.createElement('div')
  document.body.appendChild(container)
  eventListeners = new Set()
  artifactResponses = new Map()
  artifactListMock = vi.fn(({ sessionId }: { sessionId: string }) => {
    const responder = artifactResponses.get(sessionId)
    return responder ? responder() : Promise.resolve([])
  })
  onBack = vi.fn()
  stubs.createTerminalTab.mockClear()
  stubs.pinChatUnpin.mockClear()
  stubs.pinChatFocus.mockClear()
  stubs.pinChatPin.mockClear()
  stubs.pinChatGetAlwaysOnTop.mockClear()
  stubs.pinChatSetAlwaysOnTop.mockClear()

  installHostApi()
  installNativeSetter()
  window.history.replaceState({}, '')

  useBgTaskStore.getState().replaceAll([])
  useChatStore.setState({ activeSessionId: null, sessions: [] })
  useSessionPanelStore.setState({ openBySession: {} })
  useSharedSidebarStore.setState({ isOpen: true })
  useBottomPanelStore.setState({ isOpen: false })

  delete document.documentElement.dataset.verticalBarEdge
  delete document.documentElement.dataset.nativeVerticalRail
  delete document.documentElement.dataset.topTrailingOnlyStatusBar

  if (i18n.language !== 'en') {
    await act(async () => {
      await i18n.changeLanguage('en')
    })
  }
})

afterEach(() => {
  unmount()
  container.remove()
  useBgTaskStore.getState().replaceAll([])
  useChatStore.setState({ activeSessionId: null, sessions: [] })
  useSessionPanelStore.setState({ openBySession: {} })
  delete document.documentElement.dataset.verticalBarEdge
  delete document.documentElement.dataset.nativeVerticalRail
  delete document.documentElement.dataset.topTrailingOnlyStatusBar
  delete nativeWindow.__shuvixSetNativeVerticalRail
})

// ── C. 折叠态集成（MobileChatView.tsx） ──────────────────────────────────────

describe('MobileChatView vertical rail integration', () => {
  it('MC-01 renders leading/trailing HTML fallback layout, hides legacy header/menu, and matches desktop labels & order', async () => {
    const sid = nextSid('mc01')
    setActiveSession(sid)
    artifactResponses.set(sid, () => Promise.resolve([makeArtifact(sid, 'chart.svg')]))
    act(() => {
      useBgTaskStore
        .getState()
        .replaceSession(sid, [makeTask(sid, `${sid}-t1`, true), makeTask(sid, `${sid}-t2`, false)])
    })

    for (const edge of ['leading', 'trailing'] as const) {
      setLayoutDataset({ verticalBarEdge: edge })
      render(createElement(MobileChatView, { onBack }))
      await flush()

      const wrapper = container.firstElementChild as HTMLElement
      expect(wrapper.className).toContain(edge === 'leading' ? 'flex-row-reverse' : 'flex-row')

      const aside = container.querySelector<HTMLElement>(
        `aside[data-mobile-rail="${edge}"][data-rail-role="chat"]`
      )
      expect(aside).not.toBeNull()

      // Legacy header and menu must not be rendered
      expect(container.querySelector('[data-mobile-chat-header]')).toBeNull()
      expect(container.querySelector('[data-mobile-chat-menu]')).toBeNull()

      // Top back button retained
      const backBtn = aside!.querySelector<HTMLButtonElement>('[data-mobile-back]')
      expect(backBtn).not.toBeNull()

      // Bottom capsule items in fixed order with desktop i18n labels & running badge
      const btns = railActionButtons(aside!)
      expect(btns.map((b) => b.dataset.sessionRailAction)).toEqual([
        'files',
        'artifacts',
        'tasks',
        'config'
      ])
      expect(btns.map((b) => b.getAttribute('aria-label'))).toEqual([
        en.panel.files,
        en.panel.artifacts,
        en.panel.tasks,
        en.sessionConfig.title
      ])
      expect(btns.map((b) => b.getAttribute('title'))).toEqual([
        en.panel.files,
        en.panel.artifacts,
        en.panel.tasks,
        en.sessionConfig.title
      ])
      expect(btns[2].querySelector('[data-rail-badge]')?.textContent).toBe('1')
      expect(btns[1].querySelector('[data-rail-badge]')).toBeNull()
    }

    // Back button invokes onBack
    click(container.querySelector('[data-mobile-back]')!)
    expect(onBack).toHaveBeenCalledTimes(1)
  })

  it('MC-02 pushes mobile pages & history entries on HTML fallback clicks and hides HTML rail while sub-pages are open', async () => {
    const sid = nextSid('mc02')
    setActiveSession(sid)
    artifactResponses.set(sid, () => Promise.resolve([makeArtifact(sid, 'a.svg')]))
    act(() => {
      useBgTaskStore.getState().replaceSession(sid, [makeTask(sid, `${sid}-t1`, true)])
    })
    setLayoutDataset({ verticalBarEdge: 'trailing' })

    render(createElement(MobileChatView, { onBack }))
    await flush()

    const aside = (): HTMLElement =>
      container.querySelector<HTMLElement>('aside[data-mobile-rail="trailing"]')!

    expect(aside().style.display).not.toBe('none')

    // Panel actions: files / artifacts / tasks
    for (const kind of ['files', 'artifacts', 'tasks'] as const) {
      click(railActionButton(kind))
      expect(container.querySelector(`[data-mobile-panel-layer="${kind}"]`)).not.toBeNull()
      expect((window.history.state as Record<string, unknown>).shuvixMobilePanel).toEqual([kind])
      // HTML fallback rail must be hidden when panel is open
      expect(aside().style.display).toBe('none')

      await historyBack()
      expect(container.querySelector(`[data-mobile-panel-layer="${kind}"]`)).toBeNull()
      expect(aside().style.display).not.toBe('none')
    }

    // Config action -> MobileSessionDetails('index')
    click(railActionButton('config'))
    expect(container.querySelector('[data-stub-details="index"]')).not.toBeNull()
    expect((window.history.state as Record<string, unknown>).shuvixMobileDetail).toBe('index')
    // HTML fallback rail must be hidden when details page is open
    expect(aside().style.display).toBe('none')

    await historyBack()
    expect(container.querySelector('[data-stub-details]')).toBeNull()
    expect(aside().style.display).not.toBe('none')
  })

  it('MC-03 bridges native rail at priority 20, guards unavailable actions, and suppresses/restores on sub-page navigation', async () => {
    const sid = nextSid('mc03')
    setActiveSession(sid)
    // Start with 0 artifacts and 0 tasks to test unavailable action guard first
    artifactResponses.set(sid, () => Promise.resolve([]))
    setLayoutDataset({ verticalBarEdge: 'trailing', nativeVerticalRail: 'true' })

    // Mount a lower priority 10 owner alongside MobileChatView to verify priority 20 dominance
    const lowerSpec: NativeRailSpec = {
      visible: true,
      groups: [{ id: 'lower-p10', zone: 'top', items: [{ id: 'noop', symbol: 'star' }] }]
    }
    function LowerOwner(): null {
      useNativeVerticalRail(10, lowerSpec)
      return null
    }

    render(
      createElement(
        'div',
        null,
        createElement(LowerOwner, { key: 'lower' }),
        createElement(MobileChatView, { key: 'mobile', onBack })
      )
    )
    await flush()

    // Priority 20 MobileChatView spec overrides lower priority 10
    const initialSpec = nativeSpecs.at(-1)!
    expect(initialSpec.visible).toBe(true)
    expect(initialSpec.groups.map((g) => ({ id: g.id, zone: g.zone }))).toEqual([
      { id: 'chat-nav', zone: 'top' },
      { id: 'chat-actions', zone: 'bottom' }
    ])
    expect(initialSpec.groups[0].items.map((i) => i.id)).toEqual(['chat-back'])
    expect(initialSpec.groups[1].items.map((i) => i.id)).toEqual([
      'session-files',
      'session-config'
    ])

    // Dispatching unavailable session-artifacts or session-tasks must NOT push any page or history
    const historyLenBefore = window.history.length
    dispatchNativeAction('session-artifacts')
    dispatchNativeAction('session-tasks')
    expect(container.querySelector('[data-mobile-panel-layer]')).toBeNull()
    expect(window.history.length).toBe(historyLenBefore)

    // Now make artifacts and tasks available
    artifactResponses.set(sid, () => Promise.resolve([makeArtifact(sid, 'pic.svg')]))
    await emitAppEvent({ type: 'artifacts.changed', sessionIds: [sid] })
    act(() => {
      useBgTaskStore.getState().replaceSession(sid, [makeTask(sid, `${sid}-t1`, true)])
    })
    await flush()

    const fullSpec = nativeSpecs.at(-1)!
    expect(fullSpec.groups[1].items.map((i) => i.id)).toEqual([
      'session-files',
      'session-artifacts',
      'session-tasks',
      'session-config'
    ])

    // Native actions for files / artifacts / tasks push pages, suppress native rail, and restore on back
    for (const [id, page] of [
      ['session-files', 'files'],
      ['session-artifacts', 'artifacts'],
      ['session-tasks', 'tasks']
    ] as const) {
      dispatchNativeAction(id)
      expect(container.querySelector(`[data-mobile-panel-layer="${page}"]`)).not.toBeNull()
      expect(nativeSpecs.at(-1)).toEqual({ visible: false, groups: [] })

      await historyBack()
      expect(container.querySelector(`[data-mobile-panel-layer="${page}"]`)).toBeNull()
      expect(nativeSpecs.at(-1)).toEqual(fullSpec)
    }

    // Native action for session-config pushes details, suppresses native rail, and restores on back
    dispatchNativeAction('session-config')
    expect(container.querySelector('[data-stub-details="index"]')).not.toBeNull()
    expect(nativeSpecs.at(-1)).toEqual({ visible: false, groups: [] })

    await historyBack()
    expect(container.querySelector('[data-stub-details]')).toBeNull()
    expect(nativeSpecs.at(-1)).toEqual(fullSpec)

    // Native chat-back invokes onBack
    dispatchNativeAction('chat-back')
    expect(onBack).toHaveBeenCalledTimes(1)
  })

  it('MC-04 omits bottom session capsule and chat-actions group when activeSessionId is null', async () => {
    setActiveSession(null)
    setLayoutDataset({ verticalBarEdge: 'trailing' })
    render(createElement(MobileChatView, { onBack }))
    await flush()

    const aside = container.querySelector<HTMLElement>('aside[data-mobile-rail="trailing"]')
    expect(aside).not.toBeNull()
    expect(aside!.querySelector('[data-mobile-back]')).not.toBeNull()
    expect(railActionButtons(aside!)).toHaveLength(0)

    // Enable native rail -> only chat-nav top group, no chat-actions bottom group
    setLayoutDataset({ nativeVerticalRail: 'true' })
    await flush()
    const spec = nativeSpecs.at(-1)!
    expect(spec.visible).toBe(true)
    expect(spec.groups).toHaveLength(1)
    expect(spec.groups[0]).toMatchObject({ id: 'chat-nav', zone: 'top' })
  })

  it('MC-05 regression: verticalBarEdge=none renders legacy header & pull-down menu and emits no native rail spec', async () => {
    const sid = nextSid('mc05')
    setActiveSession(sid)
    setLayoutDataset({ verticalBarEdge: 'none', nativeVerticalRail: 'true' })
    nativeSpecs.length = 0
    nativeSetter.mockClear()

    render(createElement(MobileChatView, { onBack }))
    await flush()

    expect(container.querySelector('[data-mobile-rail]')).toBeNull()
    expect(nativeSpecs.filter((s) => s.visible || s.groups.length > 0)).toEqual([])

    expect(container.querySelector('[data-mobile-chat-header]')).not.toBeNull()
    const menuBtn = container.querySelector<HTMLButtonElement>('[data-mobile-chat-menu]')
    expect(menuBtn).not.toBeNull()

    click(menuBtn!)
    expect(document.body.querySelector('[data-mobile-pulldown]')).not.toBeNull()
  })

  it('MC-06 updates rail layout and session data without stale leakage across edge and session switches', async () => {
    const sidA = nextSid('mc06-a')
    const sidB = nextSid('mc06-b')
    const sidC = nextSid('mc06-c')

    artifactResponses.set(sidA, () => Promise.resolve([makeArtifact(sidA, 'a.svg')]))
    artifactResponses.set(sidB, () => Promise.resolve([]))
    artifactResponses.set(sidC, () => Promise.resolve([]))

    act(() => {
      useBgTaskStore
        .getState()
        .replaceAll([
          makeTask(sidA, `${sidA}-t1`, true),
          makeTask(sidC, `${sidC}-t1`, true),
          makeTask(sidC, `${sidC}-t2`, true)
        ])
      useChatStore.setState({
        activeSessionId: sidA,
        sessions: [makeSession(sidA, 'A'), makeSession(sidB, 'B'), makeSession(sidC, 'C')] as never
      })
    })

    // Start in 'none'
    setLayoutDataset({ verticalBarEdge: 'none' })
    render(createElement(MobileChatView, { onBack }))
    await flush()
    expect(container.querySelector('[data-mobile-rail]')).toBeNull()
    expect(container.querySelector('[data-mobile-chat-header]')).not.toBeNull()

    // Switch to 'leading'
    setLayoutDataset({ verticalBarEdge: 'leading' })
    await flush()
    expect((container.firstElementChild as HTMLElement).className).toContain('flex-row-reverse')
    expect(container.querySelector('aside[data-mobile-rail="leading"]')).not.toBeNull()
    expect(railActionButtons().map((b) => b.dataset.sessionRailAction)).toEqual([
      'files',
      'artifacts',
      'tasks',
      'config'
    ])
    expect(railActionButton('tasks').querySelector('[data-rail-badge]')?.textContent).toBe('1')

    // Switch to 'trailing'
    setLayoutDataset({ verticalBarEdge: 'trailing' })
    await flush()
    expect((container.firstElementChild as HTMLElement).className).toContain('flex-row')
    expect((container.firstElementChild as HTMLElement).className).not.toContain('flex-row-reverse')
    expect(container.querySelector('aside[data-mobile-rail="trailing"]')).not.toBeNull()

    // Switch activeSessionId from A -> B (0 artifacts, 0 tasks): no stale artifacts/tasks
    act(() => {
      useChatStore.setState({ activeSessionId: sidB })
    })
    await flush()
    expect(railActionButtons().map((b) => b.dataset.sessionRailAction)).toEqual(['files', 'config'])

    // Switch activeSessionId from B -> C (0 artifacts, 2 running tasks)
    act(() => {
      useChatStore.setState({ activeSessionId: sidC })
    })
    await flush()
    expect(railActionButtons().map((b) => b.dataset.sessionRailAction)).toEqual([
      'files',
      'tasks',
      'config'
    ])
    expect(railActionButton('tasks').querySelector('[data-rail-badge]')?.textContent).toBe('2')

    // Switch back to 'none'
    setLayoutDataset({ verticalBarEdge: 'none' })
    await flush()
    expect(container.querySelector('[data-mobile-rail]')).toBeNull()
    expect(container.querySelector('[data-mobile-chat-header]')).not.toBeNull()
  })
})

// ── D. 展开态集成与双态一致性（ChatView.tsx） ─────────────────────────────────

describe('ChatView vertical rail integration & cross-view consistency', () => {
  it('CV-01 renders leading/trailing desktop vertical rail with top sidebar+terminal, bottom session capsule, and no duplicate header SessionToolbar', async () => {
    const sid = nextSid('cv01')
    setActiveSession(sid)
    artifactResponses.set(sid, () => Promise.resolve([makeArtifact(sid, 'doc.md')]))
    act(() => {
      useBgTaskStore.getState().replaceSession(sid, [makeTask(sid, `${sid}-t1`, true)])
    })

    for (const edge of ['leading', 'trailing'] as const) {
      setLayoutDataset({ verticalBarEdge: edge })
      render(createElement(ChatView))
      await flush()

      const wrapper = container.firstElementChild as HTMLElement
      expect(wrapper.className).toContain(edge === 'leading' ? 'flex-row-reverse' : 'flex-row')

      const aside = container.querySelector<HTMLElement>(
        `aside[data-mobile-rail="${edge}"][data-rail-role="desktop"]`
      )
      expect(aside).not.toBeNull()

      // Top capsule: sidebar + terminal (2 buttons)
      const capsules = aside!.querySelectorAll<HTMLElement>('.liquid-glass-surface')
      expect(capsules).toHaveLength(2)
      const topButtons = Array.from(capsules[0].querySelectorAll<HTMLButtonElement>('button'))
      expect(topButtons).toHaveLength(2)
      expect(topButtons[1].getAttribute('aria-label')).toBe(en.panel.terminal)

      // Bottom capsule: fixed order [files, artifacts, tasks(badge=1), config]
      const bottomButtons = railActionButtons(capsules[1])
      expect(bottomButtons.map((b) => b.dataset.sessionRailAction)).toEqual([
        'files',
        'artifacts',
        'tasks',
        'config'
      ])
      expect(bottomButtons[2].querySelector('[data-rail-badge]')?.textContent).toBe('1')

      // Header must NOT duplicate [data-session-tool]
      expect(container.querySelectorAll('[data-session-tool]')).toHaveLength(0)
    }

    // Top capsule buttons control sidebar and bottom terminal panel
    const aside = container.querySelector<HTMLElement>('aside[data-rail-role="desktop"]')!
    const topButtons = Array.from(
      aside.querySelector('.liquid-glass-surface')!.querySelectorAll<HTMLButtonElement>('button')
    )
    const sidebarBefore = useSharedSidebarStore.getState().isOpen
    click(topButtons[0])
    expect(useSharedSidebarStore.getState().isOpen).toBe(!sidebarBefore)
    click(topButtons[1])
    expect(useBottomPanelStore.getState().isOpen).toBe(true)
    expect(stubs.createTerminalTab).toHaveBeenCalledTimes(1)
  })

  it('CV-02 toggles and switches SessionPanel tabs and opens/closes SessionConfigDialog', async () => {
    const sid = nextSid('cv02')
    setActiveSession(sid)
    artifactResponses.set(sid, () => Promise.resolve([makeArtifact(sid, 'x.svg')]))
    act(() => {
      useBgTaskStore.getState().replaceSession(sid, [makeTask(sid, `${sid}-t1`, true)])
    })
    setLayoutDataset({ verticalBarEdge: 'trailing' })

    render(createElement(ChatView))
    await flush()

    // Initially collapsed
    expect(useSessionPanelStore.getState().openBySession[sid]).toBeUndefined()
    expect(isRailActionActive(railActionButton('files'))).toBe(false)
    expect(isRailActionActive(railActionButton('artifacts'))).toBe(false)
    expect(isRailActionActive(railActionButton('tasks'))).toBe(false)

    // Click files -> opens files
    click(railActionButton('files'))
    expect(useSessionPanelStore.getState().openBySession[sid]).toBe('files')
    expect(isRailActionActive(railActionButton('files'))).toBe(true)
    expect(isRailActionActive(railActionButton('artifacts'))).toBe(false)

    // Click artifacts -> switches to artifacts
    click(railActionButton('artifacts'))
    expect(useSessionPanelStore.getState().openBySession[sid]).toBe('artifacts')
    expect(isRailActionActive(railActionButton('files'))).toBe(false)
    expect(isRailActionActive(railActionButton('artifacts'))).toBe(true)

    // Click tasks -> switches to tasks
    click(railActionButton('tasks'))
    expect(useSessionPanelStore.getState().openBySession[sid]).toBe('tasks')
    expect(isRailActionActive(railActionButton('artifacts'))).toBe(false)
    expect(isRailActionActive(railActionButton('tasks'))).toBe(true)

    // Click tasks again -> collapses panel (openBySession[sid] === null)
    click(railActionButton('tasks'))
    expect(useSessionPanelStore.getState().openBySession[sid]).toBeNull()
    expect(isRailActionActive(railActionButton('tasks'))).toBe(false)

    // Click config -> opens SessionConfigDialog, closing it restores state
    expect(container.querySelector('[data-stub-session-config]')).toBeNull()
    click(railActionButton('config'))
    expect(container.querySelector(`[data-stub-session-config="${sid}"]`)).not.toBeNull()

    click(container.querySelector('[data-stub-close-config]')!)
    expect(container.querySelector('[data-stub-session-config]')).toBeNull()
  })

  it('CV-03 falls back active tool to files when tasks/subagent or artifacts drop to 0, so clicking files collapses panel directly', async () => {
    const sid = nextSid('cv03')
    setActiveSession(sid)
    let currentArtifacts: SessionArtifact[] = [makeArtifact(sid, 'chart.svg')]
    artifactResponses.set(sid, () => Promise.resolve(currentArtifacts))
    act(() => {
      useBgTaskStore.getState().replaceSession(sid, [makeTask(sid, `${sid}-t1`, false)])
    })
    setLayoutDataset({ verticalBarEdge: 'trailing' })

    render(createElement(ChatView))
    await flush()

    // Case 1: panel on 'tasks', then tasks cleared -> falls back to 'files', tasks gone, clicking files closes panel
    act(() => {
      useSessionPanelStore.getState().show(sid, 'tasks')
    })
    expect(isRailActionActive(railActionButton('tasks'))).toBe(true)

    act(() => {
      useBgTaskStore.getState().removeFinished(sid)
    })
    expect(container.querySelector('[data-session-rail-action="tasks"]')).toBeNull()
    expect(isRailActionActive(railActionButton('files'))).toBe(true)

    click(railActionButton('files'))
    expect(useSessionPanelStore.getState().openBySession[sid]).toBeNull()
    expect(isRailActionActive(railActionButton('files'))).toBe(false)

    // Case 2: legacy stored 'subagent' with taskCount = 0 -> falls back to 'files', clicking files closes panel
    act(() => {
      useSessionPanelStore.getState().show(sid, 'subagent')
    })
    expect(isRailActionActive(railActionButton('files'))).toBe(true)

    click(railActionButton('files'))
    expect(useSessionPanelStore.getState().openBySession[sid]).toBeNull()

    // Case 3: panel on 'artifacts', then artifacts drop to 0 -> falls back to 'files', artifacts gone, clicking files closes panel
    act(() => {
      useSessionPanelStore.getState().show(sid, 'artifacts')
    })
    expect(isRailActionActive(railActionButton('artifacts'))).toBe(true)

    currentArtifacts = []
    await emitAppEvent({ type: 'artifacts.changed', sessionIds: [sid] })
    expect(container.querySelector('[data-session-rail-action="artifacts"]')).toBeNull()
    expect(isRailActionActive(railActionButton('files'))).toBe(true)

    click(railActionButton('files'))
    expect(useSessionPanelStore.getState().openBySession[sid]).toBeNull()
  })

  it('CV-04 placeholder mode keeps only session-config in HTML & native rail and ignores stray tool native events', async () => {
    const sid = nextSid('cv04')
    setActiveSession(sid)
    artifactResponses.set(sid, () => Promise.resolve([makeArtifact(sid, 'diagram.svg')]))
    act(() => {
      useBgTaskStore.getState().replaceSession(sid, [makeTask(sid, `${sid}-t1`, true)])
    })
    setLayoutDataset({ verticalBarEdge: 'trailing', nativeVerticalRail: 'true' })

    render(createElement(DesktopChatView, { pinnedMode: 'placeholder' }))
    await flush()

    // HTML bottom capsule only has config
    expect(railActionButtons().map((b) => b.dataset.sessionRailAction)).toEqual(['config'])

    // Native desktop-session group only has session-config
    const spec = nativeSpecs.at(-1)!
    const bottomGroup = spec.groups.find((g) => g.zone === 'bottom')
    expect(bottomGroup).toEqual({
      id: 'desktop-session',
      zone: 'bottom',
      items: [
        {
          id: 'session-config',
          symbol: 'slider.horizontal.3',
          accessibilityLabel: en.sessionConfig.title
        }
      ]
    })

    // Stray native events for files/artifacts/tasks must NOT open SessionPanel
    dispatchNativeAction('session-files')
    dispatchNativeAction('session-artifacts')
    dispatchNativeAction('session-tasks')
    expect(useSessionPanelStore.getState().openBySession[sid]).toBeUndefined()

    // Clicking HTML session-config opens SessionConfigDialog; closing and dispatching native session-config also opens it
    click(railActionButton('config'))
    expect(container.querySelector(`[data-stub-session-config="${sid}"]`)).not.toBeNull()
    click(container.querySelector('[data-stub-close-config]')!)
    expect(container.querySelector('[data-stub-session-config]')).toBeNull()

    dispatchNativeAction('session-config')
    expect(container.querySelector(`[data-stub-session-config="${sid}"]`)).not.toBeNull()
  })

  it('CV-05 omits bottom session capsule and native zone:bottom group when activeSessionId is null', async () => {
    setActiveSession(null)
    setLayoutDataset({ verticalBarEdge: 'trailing', nativeVerticalRail: 'true' })

    render(createElement(ChatView))
    await flush()

    const aside = container.querySelector<HTMLElement>(
      'aside[data-mobile-rail="trailing"][data-rail-role="desktop"]'
    )
    expect(aside).not.toBeNull()
    expect(aside!.querySelectorAll('.liquid-glass-surface')).toHaveLength(1)
    expect(railActionButtons(aside!)).toHaveLength(0)

    const spec = nativeSpecs.at(-1)!
    expect(spec.visible).toBe(true)
    expect(spec.groups.map((g) => ({ id: g.id, zone: g.zone }))).toEqual([
      { id: 'desktop-panels', zone: 'top' }
    ])
  })

  it('CV-06 bridges native rail at priority 10, syncs active updates, and suppresses/restores on SessionConfigDialog', async () => {
    const sid = nextSid('cv06')
    setActiveSession(sid)
    artifactResponses.set(sid, () => Promise.resolve([makeArtifact(sid, 'a.svg')]))
    act(() => {
      useBgTaskStore.getState().replaceSession(sid, [makeTask(sid, `${sid}-t1`, true)])
    })
    setLayoutDataset({ verticalBarEdge: 'trailing', nativeVerticalRail: 'true' })

    render(createElement(ChatView))
    await flush()

    const initialSpec = nativeSpecs.at(-1)!
    expect(initialSpec.visible).toBe(true)
    expect(initialSpec.groups.map((g) => ({ id: g.id, zone: g.zone }))).toEqual([
      { id: 'desktop-panels', zone: 'top' },
      { id: 'desktop-session', zone: 'bottom' }
    ])

    // Dispatch desktop-sidebar & desktop-terminal -> toggles stores & re-pushes active flags
    const sidebarBefore = useSharedSidebarStore.getState().isOpen
    dispatchNativeAction('desktop-sidebar')
    expect(useSharedSidebarStore.getState().isOpen).toBe(!sidebarBefore)
    expect(
      nativeSpecs.at(-1)!.groups[0].items.find((i) => i.id === 'desktop-sidebar')?.active
    ).toBe(!sidebarBefore)

    dispatchNativeAction('desktop-terminal')
    expect(useBottomPanelStore.getState().isOpen).toBe(true)
    expect(stubs.createTerminalTab).toHaveBeenCalledTimes(1)
    expect(
      nativeSpecs.at(-1)!.groups[0].items.find((i) => i.id === 'desktop-terminal')?.active
    ).toBe(true)

    // Dispatch session-files / artifacts / tasks -> updates store & re-pushes active flags
    dispatchNativeAction('session-files')
    expect(useSessionPanelStore.getState().openBySession[sid]).toBe('files')
    expect(nativeSpecs.at(-1)!.groups[1].items.find((i) => i.id === 'session-files')?.active).toBe(
      true
    )

    dispatchNativeAction('session-artifacts')
    expect(useSessionPanelStore.getState().openBySession[sid]).toBe('artifacts')
    expect(nativeSpecs.at(-1)!.groups[1].items.find((i) => i.id === 'session-files')?.active).toBe(
      false
    )
    expect(
      nativeSpecs.at(-1)!.groups[1].items.find((i) => i.id === 'session-artifacts')?.active
    ).toBe(true)

    dispatchNativeAction('session-tasks')
    expect(useSessionPanelStore.getState().openBySession[sid]).toBe('tasks')
    expect(nativeSpecs.at(-1)!.groups[1].items.find((i) => i.id === 'session-tasks')?.active).toBe(
      true
    )

    // Toggle off tasks
    dispatchNativeAction('session-tasks')
    expect(useSessionPanelStore.getState().openBySession[sid]).toBeNull()
    expect(nativeSpecs.at(-1)!.groups[1].items.find((i) => i.id === 'session-tasks')?.active).toBe(
      false
    )

    // Open SessionConfigDialog via native action -> suppresses native rail
    const specBeforeDialog = nativeSpecs.at(-1)!
    dispatchNativeAction('session-config')
    expect(container.querySelector(`[data-stub-session-config="${sid}"]`)).not.toBeNull()
    expect(nativeSpecs.at(-1)).toEqual({ visible: false, groups: [] })

    // Close SessionConfigDialog -> restores desktop native rail spec
    click(container.querySelector('[data-stub-close-config]')!)
    expect(container.querySelector('[data-stub-session-config]')).toBeNull()
    expect(nativeSpecs.at(-1)).toEqual(specBeforeDialog)

    // Verify priority 10: a priority 15 owner overrides ChatView, and removing it restores ChatView
    const higherSpec: NativeRailSpec = {
      visible: true,
      groups: [{ id: 'higher-p15', zone: 'top', items: [{ id: 'h1', symbol: 'star' }] }]
    }
    function HigherOwner(): null {
      useNativeVerticalRail(15, higherSpec)
      return null
    }
    render(
      createElement(
        'div',
        null,
        createElement(ChatView, { key: 'chat' }),
        createElement(HigherOwner, { key: 'higher' })
      )
    )
    await flush()
    expect(nativeSpecs.at(-1)).toEqual(higherSpec)
    render(createElement('div', null, createElement(ChatView, { key: 'chat' })))
    await flush()
    expect(nativeSpecs.at(-1)).toEqual(specBeforeDialog)
  })

  it('CV-07 keeps floating window SessionToolbar + pin/close buttons even when verticalBarEdge is set', async () => {
    const sid = nextSid('cv07')
    setActiveSession(sid)
    artifactResponses.set(sid, () => Promise.resolve([makeArtifact(sid, 'f.svg')]))
    act(() => {
      useBgTaskStore.getState().replaceSession(sid, [makeTask(sid, `${sid}-t1`, true)])
    })
    setLayoutDataset({ verticalBarEdge: 'trailing', nativeVerticalRail: 'true' })
    nativeSpecs.length = 0
    nativeSetter.mockClear()

    render(createElement(DesktopChatView, { pinnedMode: 'floating' }))
    await flush()

    // Vertical rail disabled and no native spec reported
    expect(container.querySelector('[data-mobile-rail]')).toBeNull()
    expect(nativeSpecs.filter((s) => s.visible || s.groups.length > 0)).toEqual([])

    // Floating header retains SessionToolbar + always-on-top + unpin/close buttons
    const toolBtns = Array.from(
      container.querySelectorAll<HTMLButtonElement>('[data-stub-chat-header] [data-session-tool]')
    )
    expect(toolBtns.map((b) => b.dataset.sessionTool)).toEqual(['files', 'artifacts', 'tasks'])
    expect(
      container.querySelector(`button[title="${en.pinChat.disableAlwaysOnTop}"]`)
    ).not.toBeNull()
    expect(container.querySelector(`button[title="${en.pinChat.unpin}"]`)).not.toBeNull()
  })

  it('CV-08 regression: verticalBarEdge=none renders desktop header SessionToolbar and emits no native rail spec', async () => {
    const sid = nextSid('cv08')
    setActiveSession(sid)
    artifactResponses.set(sid, () => Promise.resolve([makeArtifact(sid, 'r.svg')]))
    act(() => {
      useBgTaskStore.getState().replaceSession(sid, [makeTask(sid, `${sid}-t1`, true)])
    })
    setLayoutDataset({ verticalBarEdge: 'none', nativeVerticalRail: 'true' })
    nativeSpecs.length = 0
    nativeSetter.mockClear()

    render(createElement(ChatView))
    await flush()

    expect(container.querySelector('[data-mobile-rail]')).toBeNull()
    expect(nativeSpecs.filter((s) => s.visible || s.groups.length > 0)).toEqual([])

    const toolBtns = Array.from(
      container.querySelectorAll<HTMLButtonElement>('[data-stub-chat-header] [data-session-tool]')
    )
    expect(toolBtns.map((b) => b.dataset.sessionTool)).toEqual(['files', 'artifacts', 'tasks'])
  })

  it('CV-09 guarantees item-by-item parity between MobileChatView and ChatView (collapsed panel) in both native and HTML modes across locales', async () => {
    const sid = nextSid('cv09')
    setActiveSession(sid)
    artifactResponses.set(sid, () => Promise.resolve([makeArtifact(sid, 'diagram.svg')]))
    act(() => {
      useBgTaskStore
        .getState()
        .replaceSession(sid, [
          makeTask(sid, `${sid}-t1`, true),
          makeTask(sid, `${sid}-t2`, true),
          makeTask(sid, `${sid}-t3`, false)
        ])
    })

    for (const lang of ['en', 'zh', 'ja'] as const) {
      await act(async () => {
        await i18n.changeLanguage(lang)
      })

      // 1. Compare HTML fallback [data-session-rail-action] sequences
      setLayoutDataset({ verticalBarEdge: 'trailing', nativeVerticalRail: null })

      render(createElement(MobileChatView, { onBack }))
      await flush()
      const mobileHtml = railActionButtons().map((b) => ({
        kind: b.dataset.sessionRailAction,
        ariaLabel: b.getAttribute('aria-label'),
        title: b.getAttribute('title'),
        badge: b.querySelector('[data-rail-badge]')?.textContent ?? null
      }))
      unmount()

      render(createElement(ChatView))
      await flush()
      const desktopHtml = railActionButtons().map((b) => ({
        kind: b.dataset.sessionRailAction,
        ariaLabel: b.getAttribute('aria-label'),
        title: b.getAttribute('title'),
        badge: b.querySelector('[data-rail-badge]')?.textContent ?? null
      }))
      unmount()

      expect(mobileHtml, `HTML parity (${lang})`).toEqual(desktopHtml)
      expect(mobileHtml.map((x) => x.kind)).toEqual(['files', 'artifacts', 'tasks', 'config'])
      expect(mobileHtml[2].badge).toBe('2')

      // 2. Compare native zone:'bottom' items (id, symbol, badge, accessibilityLabel, order)
      setLayoutDataset({ verticalBarEdge: 'trailing', nativeVerticalRail: 'true' })

      render(createElement(MobileChatView, { onBack }))
      await flush()
      const mobileNativeBottom = nativeSpecs.at(-1)!.groups.find((g) => g.zone === 'bottom')!.items
      unmount()

      render(createElement(ChatView))
      await flush()
      const desktopNativeBottom = nativeSpecs.at(-1)!.groups.find((g) => g.zone === 'bottom')!.items
      unmount()

      expect(mobileNativeBottom, `Native bottom parity (${lang})`).toEqual(desktopNativeBottom)
    }
  })
})
