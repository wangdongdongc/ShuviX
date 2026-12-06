// @vitest-environment jsdom
/**
 * 桌面右侧面板（components/browser/RightPanel.tsx，jsdom）—— 只剩小组件标签；
 * 收件箱、日历与文件时间线已迁至左侧栏，智能体监视已迁至设置 → 监视器：
 *
 *   RP-01 仅渲染 widget 一个标签和内容区，不含 library / agents / inbox / calendar
 *   RP-02 store 残留旧值 'agents' / 'library' 时回落到 'widget'，且回落前那一帧不抛、内容区隐藏
 *   RP-03 其他遗留值（'files' / 'inbox' / 'calendar' / 'preview' / '' / 未知值）回落到 'widget'
 *   其余保留断言：widget 徽标数、无 alert、WidgetPanel 不带 mobile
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
  panel: {
    activeTab: 'widget' as string,
    setActiveTab: null as unknown as Mock<(tab: string) => void>,
    width: 360
  },
  widgets: [] as unknown[]
}))

vi.mock('@shuvix/app-shell', async () => {
  const { createElement: h } = await import('react')
  return {
    PanelTabBar: (props: Props) => {
      rec.tabBar.push(props)
      return h('div', { 'data-stub-tab-bar': '' })
    }
  }
})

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
  rec.panel.activeTab = 'widget'
  rec.panel.setActiveTab = vi.fn()
  rec.widgets = []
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
const widgetWrapper = (): HTMLElement => {
  const stub = container.querySelector<HTMLElement>('[data-stub-widget-panel]')
  if (!stub) throw new Error('widget panel not mounted')
  const wrapper = stub.parentElement!
  expect(wrapper.getAttribute('data-right-panel-pane')).toBe('widget')
  return wrapper
}
const hidden = (el: HTMLElement): boolean =>
  el.style.visibility === 'hidden' && el.style.pointerEvents === 'none'
const shown = (el: HTMLElement): boolean =>
  el.style.visibility === '' && el.style.pointerEvents === ''

describe('the right panel tabs', () => {
  it('RP-01 widget only — no library or agents tab', () => {
    render()
    expect(lastTabs().map((t) => t.key)).toEqual(['widget'])
    expect(lastTabs().map((t) => t.label)).toEqual([en.panel.widget])
  })

  it.each([[0], [3]])('the widget badge is the widget count (%i); no alert anywhere', (n) => {
    rec.widgets = filled(n)
    render()
    expect(tabOf('widget').badge).toBe(n)
    expect(lastTabs()).toHaveLength(1)
    for (const tab of lastTabs()) expect(tab.alert).toBeFalsy()
  })

  it.each(['library', 'agents', 'files', 'inbox', 'calendar', 'preview', '', 'nonsense'])(
    'RP-02/RP-03 a removed or unknown active tab %j → setActiveTab("widget") once and renders safely before fallback',
    (tab) => {
      rec.panel.activeTab = tab
      expect(() => render()).not.toThrow()
      expect(rec.panel.setActiveTab.mock.calls).toEqual([['widget']])
      expect(hidden(widgetWrapper())).toBe(true)
    }
  )

  it('valid active tab widget → left alone and visible', () => {
    rec.panel.activeTab = 'widget'
    render()
    expect(rec.panel.setActiveTab).not.toHaveBeenCalled()
    expect(shown(widgetWrapper())).toBe(true)
  })
})

describe('the right panel content', () => {
  it('RP-01 single widget pane only; no library, agents, inbox, or calendar', () => {
    render()
    const content = widgetWrapper().parentElement!
    expect(content.children).toHaveLength(1)
    expect(content.children[0]).toBe(widgetWrapper())
    expect(container.querySelector('[data-right-panel-pane="library"]')).toBeNull()
    expect(container.querySelector('[data-right-panel-pane="agents"]')).toBeNull()
    expect(container.querySelector('[data-inbox-panel]')).toBeNull()
    expect(container.querySelector('[data-calendar-panel]')).toBeNull()
  })

  it('WidgetPanel is rendered with no `mobile` prop', () => {
    render()
    expect(rec.widgetPanel.length).toBeGreaterThan(0)
    for (const props of rec.widgetPanel) {
      expect('mobile' in props).toBe(false)
      expect(props.mobile).toBeUndefined()
    }
  })
})
