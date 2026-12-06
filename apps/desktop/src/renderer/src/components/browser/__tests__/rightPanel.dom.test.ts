// @vitest-environment jsdom
/**
 * 桌面右侧面板（components/browser/RightPanel.tsx，jsdom）—— 两个标签：小组件、文件（文件时间线）；
 * 收件箱与日历已迁至左侧栏，智能体监视已迁至设置 → 监视器：
 *
 *   RP-01 仅渲染 widget 与 library 两个标签和内容区，不含 agents（也不含 inbox / calendar）
 *   RP-02 store 残留旧值 'agents' 时回落到 'widget'，且回落前那一帧不抛、两块均隐藏
 *   RP-03 其他遗留值（'files' / 'inbox' / 'calendar' / 'preview' / '' / 未知值）回落到 'widget'
 *   RP-04 widget 与 library 切换正常更新 activeTab、显隐与 LibraryTimeline 的 active
 *   其余保留断言：widget 徽标数、无 alert、WidgetPanel 不带 mobile、TL-133/134、RP-14、专注模式 RP-10..13
 *
 * `@shuvix/app-shell` 整份换成只有 PanelTabBar 与 LibraryTimeline 的替身；`@shuvix/chat-ui` 只有 useChatStore；
 * 不再 mock AgentMonitorPanel（右侧面板不该再引它）。i18n 走真 en 资源。
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi, type Mock } from 'vitest'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import i18n from 'i18next'
import { initReactI18next } from 'react-i18next'
import en from '@shuvix/chat-protocol/i18n/locales/en.json'

type Props = Record<string, unknown>

const rec = vi.hoisted(() => ({
  tabBar: [] as Props[],
  widgetPanel: [] as Props[],
  libraryPanel: [] as Props[],
  /** chat store 的 setActiveSessionId */
  openSession: null as unknown as Mock<(id: string | null) => void>,
  panel: {
    activeTab: 'widget' as string,
    setActiveTab: null as unknown as Mock<(tab: string) => void>,
    width: 360
  },
  widgets: [] as unknown[],
  /** useFocusDim 替身交回的值 */
  focusDim: { focusMode: false, dim: false },
  /** chat store 的 activeSessionId */
  activeSessionId: null as string | null
}))

vi.mock('@shuvix/app-shell', async () => {
  const { createElement: h } = await import('react')
  return {
    PanelTabBar: (props: Props) => {
      rec.tabBar.push(props)
      return h('div', { 'data-stub-tab-bar': '' })
    },
    LibraryTimeline: (props: Props) => {
      rec.libraryPanel.push(props)
      return h('div', { 'data-stub-library-panel': '' })
    },
    useFocusDim: () => rec.focusDim
  }
})

vi.mock('@shuvix/chat-ui', () => ({
  useChatStore: (
    selector: (s: { setActiveSessionId: unknown; activeSessionId: string | null }) => unknown
  ) => selector({ setActiveSessionId: rec.openSession, activeSessionId: rec.activeSessionId })
}))

vi.mock('../../../stores/browserStore', () => ({
  useBrowserStore: (selector: (s: typeof rec.panel) => unknown) => selector(rec.panel)
}))
vi.mock('../../../stores/widgetStore', () => ({
  useWidgetStore: (selector: (s: { widgets: unknown[] }) => unknown) =>
    selector({ widgets: rec.widgets })
}))
vi.mock('../WidgetPanel', async () => {
  const { createElement: h } = await import('react')
  return {
    WidgetPanel: (props: Props) => {
      rec.widgetPanel.push(props)
      return h('div', { 'data-stub-widget-panel': '' })
    }
  }
})

import { RightPanel } from '../RightPanel'

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true

let container: HTMLDivElement
let root: Root

beforeAll(async () => {
  if (i18n.isInitialized) {
    await i18n.changeLanguage('en')
    return
  }
  await i18n.use(initReactI18next).init({
    lng: 'en',
    resources: { en: { translation: en } },
    interpolation: { escapeValue: false },
    showSupportNotice: false
  })
})

beforeEach(() => {
  rec.tabBar.length = 0
  rec.widgetPanel.length = 0
  rec.libraryPanel.length = 0
  rec.openSession = vi.fn()
  rec.panel.activeTab = 'widget'
  rec.panel.setActiveTab = vi.fn()
  rec.widgets = []
  rec.focusDim = { focusMode: false, dim: false }
  rec.activeSessionId = null
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
})

function render(): void {
  act(() => root.render(createElement(RightPanel)))
}

interface TabItem {
  key: string
  label: string
  badge?: number
  alert?: boolean
}
const lastTabs = (): TabItem[] => rec.tabBar.at(-1)!.tabs as TabItem[]
const tabOf = (key: string): TabItem => lastTabs().find((t) => t.key === key)!
const filled = (n: number): unknown[] => Array.from({ length: n }, (_, i) => ({ i }))
/** 某块面板替身的外层（各面板共存、按 visibility 切换的那一层） */
const wrapperOf = (name: 'widget' | 'library'): HTMLElement => {
  const stub = container.querySelector<HTMLElement>(`[data-stub-${name}-panel]`)
  if (!stub) throw new Error(`${name} panel not mounted`)
  const wrapper = stub.parentElement!
  // 外层带着自己的名字（e2e 的页面对象按它找面板）
  expect(wrapper.getAttribute('data-right-panel-pane')).toBe(name)
  return wrapper
}
const hidden = (el: HTMLElement): boolean =>
  el.style.visibility === 'hidden' && el.style.pointerEvents === 'none'
const shown = (el: HTMLElement): boolean =>
  el.style.visibility === '' && el.style.pointerEvents === ''

describe('the right panel tabs', () => {
  it('RP-01 widget and library only — no agents tab', () => {
    render()
    expect(lastTabs().map((t) => t.key)).toEqual(['widget', 'library'])
    expect(lastTabs().map((t) => t.label)).toEqual([en.panel.widget, en.library.tab])
    expect(lastTabs().some((t) => t.key === 'agents')).toBe(false)
  })

  it.each([[0], [3]])('the widget badge is the widget count (%i); no alert anywhere', (n) => {
    rec.widgets = filled(n)
    render()
    expect(tabOf('widget').badge).toBe(n)
    expect(tabOf('library').badge).toBeUndefined()
    expect(lastTabs()).toHaveLength(2)
    for (const tab of lastTabs()) expect(tab.alert).toBeFalsy()
  })

  it('RP-02 a residual "agents" active tab falls back to "widget" once and renders safely before fallback', () => {
    rec.panel.activeTab = 'agents'
    expect(() => render()).not.toThrow()
    expect(rec.panel.setActiveTab.mock.calls).toEqual([['widget']])
    expect(hidden(wrapperOf('widget'))).toBe(true)
    expect(hidden(wrapperOf('library'))).toBe(true)
    expect(rec.libraryPanel.at(-1)!.active).toBe(false)
  })

  it.each(['files', 'inbox', 'calendar', 'preview', '', 'nonsense'])(
    'RP-03 a removed or unknown active tab %j → setActiveTab("widget") once',
    (tab) => {
      rec.panel.activeTab = tab
      render()
      expect(rec.panel.setActiveTab.mock.calls).toEqual([['widget']])
    }
  )

  it.each(['widget', 'library'])('valid active tab %s → left alone', (tab) => {
    rec.panel.activeTab = tab
    render()
    expect(rec.panel.setActiveTab).not.toHaveBeenCalled()
  })

  it('RP-04 selecting widget / library writes the store and toggles visibility + LibraryTimeline active', () => {
    render()
    const onSelect = rec.tabBar.at(-1)!.onSelect as (key: string) => void
    expect(shown(wrapperOf('widget'))).toBe(true)
    expect(hidden(wrapperOf('library'))).toBe(true)
    expect(rec.libraryPanel.at(-1)!.active).toBe(false)

    act(() => onSelect('library'))
    expect(rec.panel.setActiveTab.mock.calls).toEqual([['library']])

    rec.panel.activeTab = 'library'
    render()
    expect(hidden(wrapperOf('widget'))).toBe(true)
    expect(shown(wrapperOf('library'))).toBe(true)
    expect(rec.libraryPanel.at(-1)!.active).toBe(true)

    act(() => onSelect('widget'))
    expect(rec.panel.setActiveTab.mock.calls).toEqual([['library'], ['widget']])

    rec.panel.activeTab = 'widget'
    render()
    expect(shown(wrapperOf('widget'))).toBe(true)
    expect(hidden(wrapperOf('library'))).toBe(true)
    expect(rec.libraryPanel.at(-1)!.active).toBe(false)
  })

  it('TL-134 a persisted "library" tab stays: no fallback write, the tab bar shows it active', () => {
    rec.panel.activeTab = 'library'
    render()
    expect(rec.panel.setActiveTab).not.toHaveBeenCalled()
    expect(rec.tabBar.at(-1)!.activeKey).toBe('library')
  })
})

describe('the right panel content', () => {
  it('RP-01 two always-mounted panels: widget and library; no agents, inbox, or calendar', () => {
    render()
    const content = wrapperOf('widget').parentElement!
    expect(wrapperOf('library').parentElement).toBe(content)
    expect(content.children).toHaveLength(2)
    expect(content.children[0]).toBe(wrapperOf('widget'))
    expect(content.children[1]).toBe(wrapperOf('library'))
    expect(container.querySelector('[data-right-panel-pane="agents"]')).toBeNull()
    expect(container.querySelector('[data-inbox-panel]')).toBeNull()
    expect(container.querySelector('[data-calendar-panel]')).toBeNull()
  })

  it('TL-133 the timeline opens a session through the chat store', () => {
    render()
    const onOpenSession = rec.libraryPanel.at(-1)!.onOpenSession as (id: string) => void
    act(() => onOpenSession('S1'))
    expect(rec.openSession.mock.calls).toEqual([['S1']])
  })

  it('RP-14 the timeline reveals a file through window.api.app.revealPath', () => {
    const revealPath = vi.fn(async () => ({ success: true }))
    const target = window as unknown as { api?: unknown }
    const before = target.api
    target.api = { app: { revealPath } }
    try {
      render()
      const onRevealPath = rec.libraryPanel.at(-1)!.onRevealPath
      expect(onRevealPath).toBeTypeOf('function')
      act(() => (onRevealPath as (path: string) => void)('/a/b.png'))
      expect(revealPath.mock.calls).toEqual([['/a/b.png']])
    } finally {
      target.api = before
    }
  })

  it.each(['widget', 'library'])(
    'WidgetPanel is rendered with no `mobile` prop (active tab: %s)',
    (tab) => {
      rec.panel.activeTab = tab
      render()
      expect(rec.widgetPanel.length).toBeGreaterThan(0)
      for (const props of rec.widgetPanel) {
        expect('mobile' in props).toBe(false)
        expect(props.mobile).toBeUndefined()
      }
    }
  )

  it('a stale "inbox" before the fallback lands: both panels hidden, nothing throws', () => {
    rec.panel.activeTab = 'inbox'
    expect(() => render()).not.toThrow()
    expect(hidden(wrapperOf('widget'))).toBe(true)
    expect(hidden(wrapperOf('library'))).toBe(true)
    expect(rec.libraryPanel.at(-1)!.active).toBe(false)
  })
})

describe('focus mode in the file timeline', () => {
  it('RP-10 focus mode not dimming, S1 selected: focusSessionId is null', () => {
    rec.activeSessionId = 'S1'
    render()
    expect(rec.libraryPanel.at(-1)!.focusSessionId).toBeNull()
  })

  it('RP-11 focus mode dimming, S1 selected: focusSessionId is S1; opening and active are unchanged', () => {
    rec.focusDim = { focusMode: true, dim: true }
    rec.activeSessionId = 'S1'
    rec.panel.activeTab = 'library'
    render()
    const props = rec.libraryPanel.at(-1)!
    expect(props.focusSessionId).toBe('S1')
    expect(props.onOpenSession).toBe(rec.openSession)
    expect(props.active).toBe(true)
  })

  it('RP-11 the same with the library tab not open: active stays false', () => {
    rec.focusDim = { focusMode: true, dim: true }
    rec.activeSessionId = 'S1'
    render()
    expect(rec.libraryPanel.at(-1)!.focusSessionId).toBe('S1')
    expect(rec.libraryPanel.at(-1)!.active).toBe(false)
  })

  it('RP-12 focus mode dimming, no session selected: focusSessionId is null', () => {
    rec.focusDim = { focusMode: true, dim: true }
    rec.activeSessionId = null
    render()
    expect(rec.libraryPanel.at(-1)!.focusSessionId).toBeNull()
  })

  it('RP-13 focus mode dimming, selection S1 → S2: focusSessionId follows', () => {
    rec.focusDim = { focusMode: true, dim: true }
    rec.activeSessionId = 'S1'
    render()
    expect(rec.libraryPanel.at(-1)!.focusSessionId).toBe('S1')
    rec.activeSessionId = 'S2'
    render()
    expect(rec.libraryPanel.at(-1)!.focusSessionId).toBe('S2')
  })
})
