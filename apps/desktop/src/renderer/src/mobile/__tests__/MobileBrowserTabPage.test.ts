// @vitest-environment jsdom
/**
 * 手机布局浏览器「可交互打开」入口与 hostInfo 联动单测（MB-UI-01..MB-UI-04）：
 *   - MB-UI-01：MobileBrowserTabPage 在 interactive={true} 且非内部页时展示 [data-mobile-browser-tab-open-live]，点击调 activateTab(tab.id)
 *   - MB-UI-02：MobileBrowserTabPage 在 interactive={false} 或缺省时不展示 [data-mobile-browser-tab-open-live]
 *   - MB-UI-03：MobileBrowserTabPage 在 interactive={true} 且为内部页（internalPage）时不展示 [data-mobile-browser-tab-open-live]
 *   - MB-UI-04：MobileBrowserPages 联动 window.api.browserView.hostInfo()（interactive: true / 缺省 / false / reject）
 */
import { act, createElement } from 'react'
import en from '@shuvix/chat-protocol/i18n/locales/en.json'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { MobileBrowserTabPage } from '../MobileBrowser'
import { MobileBrowserPages } from '../MobileBrowserPages'
import { browserTabPage } from '../browserHistory'
import type { TabRow } from '../../components/browser/tabsManagerPure'
import {
  click,
  flush,
  initEnI18n,
  installFakeApi,
  installRaf,
  mountInto,
  type FakeApi,
  type Mounted
} from '../../components/browser/__tests__/browserDomSupport'

const row = (over: Partial<TabRow> = {}): TabRow =>
  ({
    id: 'tab-live-1',
    url: 'https://example.com/',
    title: 'Example Page',
    active: false,
    cdpAttached: false,
    cdpIntercepting: false,
    crashed: false,
    loading: false,
    canGoBack: false,
    canGoForward: false,
    zoomPercent: 100,
    agentDevtoolsCalls: 0,
    ...over
  }) as TabRow

let api: FakeApi
let mounted: Mounted | null = null

beforeAll(async () => {
  await initEnI18n()
})

beforeEach(() => {
  api = installFakeApi()
  api.browserView.capture.mockResolvedValue('data:image/png;base64,AA==')
  api.browserView.activateTab.mockResolvedValue(undefined)
  installRaf()
})

afterEach(() => {
  if (mounted) {
    mounted.unmount()
    mounted = null
  }
  vi.restoreAllMocks()
})

describe('MobileBrowserTabPage · 原生可交互打开按钮（MB-UI-01..MB-UI-03）', () => {
  it('MB-UI-01 interactive={true} 且非内部页时展示 [data-mobile-browser-tab-open-live] 并点击调用 activateTab(tab.id)', async () => {
    mounted = await mountInto(MobileBrowserTabPage, {
      state: { tabs: [row()], listError: null, reload: vi.fn() },
      tabId: 'tab-live-1',
      interactive: true,
      onBack: vi.fn(),
      onOpenSession: vi.fn()
    })
    await flush()

    const btn = mounted.container.querySelector<HTMLButtonElement>(
      '[data-mobile-browser-tab-open-live]'
    )
    expect(btn).not.toBeNull()
    expect(btn!.textContent).toBe(en.browser.manager.open)

    click(btn!)
    await flush()
    expect(api.browserView.activateTab).toHaveBeenCalledTimes(1)
    expect(api.browserView.activateTab).toHaveBeenCalledWith('tab-live-1')
  })

  it('MB-UI-02 interactive={false} 或缺省时不展示 [data-mobile-browser-tab-open-live]', async () => {
    mounted = await mountInto(MobileBrowserTabPage, {
      state: { tabs: [row()], listError: null, reload: vi.fn() },
      tabId: 'tab-live-1',
      interactive: false,
      onBack: vi.fn(),
      onOpenSession: vi.fn()
    })
    await flush()
    expect(mounted.container.querySelector('[data-mobile-browser-tab-open-live]')).toBeNull()

    // 缺省 interactive
    act(() => {
      mounted!.root.render(
        createElement(MobileBrowserTabPage, {
          state: { tabs: [row()], listError: null, reload: vi.fn() },
          tabId: 'tab-live-1',
          onBack: vi.fn(),
          onOpenSession: vi.fn()
        })
      )
    })
    await flush()
    expect(mounted.container.querySelector('[data-mobile-browser-tab-open-live]')).toBeNull()
  })

  it('MB-UI-03 interactive={true} 但为内部页（internalPage）时不展示 [data-mobile-browser-tab-open-live]', async () => {
    mounted = await mountInto(MobileBrowserTabPage, {
      state: {
        tabs: [row({ internalPage: 'settings' })],
        listError: null,
        reload: vi.fn()
      },
      tabId: 'tab-live-1',
      interactive: true,
      onBack: vi.fn(),
      onOpenSession: vi.fn()
    })
    await flush()
    expect(mounted.container.querySelector('[data-mobile-browser-tab-open-live]')).toBeNull()
  })
})

describe('MobileBrowserPages · hostInfo.interactive 联动（MB-UI-04）', () => {
  async function mountPagesWithHostInfo(
    hostInfoImpl: () => Promise<{ headless: boolean; interactive?: boolean }>
  ): Promise<Mounted> {
    api.browserView.listTabs.mockResolvedValue([row()])
    api.browserView.hostInfo = vi.fn(hostInfoImpl)
    const m = await mountInto(MobileBrowserPages, {
      stack: ['tabs', browserTabPage('tab-live-1')],
      onPush: vi.fn(),
      onBack: vi.fn(),
      onOpenSession: vi.fn()
    })
    await flush()
    return m
  }

  it('MB-UI-04a hostInfo() 返回 interactive: true 时显示按钮并触发 activateTab', async () => {
    mounted = await mountPagesWithHostInfo(async () => ({ headless: false, interactive: true }))
    const btn = mounted.container.querySelector<HTMLButtonElement>(
      '[data-mobile-browser-tab-open-live]'
    )
    expect(btn).not.toBeNull()
    click(btn!)
    await flush()
    expect(api.browserView.activateTab).toHaveBeenCalledWith('tab-live-1')
  })

  it('MB-UI-04b hostInfo() 缺省 interactive 字段时不显示按钮', async () => {
    mounted = await mountPagesWithHostInfo(async () => ({ headless: false }))
    expect(mounted.container.querySelector('[data-mobile-browser-tab-open-live]')).toBeNull()
  })

  it('MB-UI-04c hostInfo() 返回 interactive: false 时不显示按钮', async () => {
    mounted = await mountPagesWithHostInfo(async () => ({ headless: false, interactive: false }))
    expect(mounted.container.querySelector('[data-mobile-browser-tab-open-live]')).toBeNull()
  })

  it('MB-UI-04d hostInfo() 拒绝时安全回退且不显示按钮', async () => {
    mounted = await mountPagesWithHostInfo(async () => {
      throw new Error('hostInfo unavailable')
    })
    expect(mounted.container.querySelector('[data-mobile-browser-tab-open-live]')).toBeNull()
    expect(
      mounted.container.querySelector('[data-mobile-browser-tab-detail="tab-live-1"]')
    ).not.toBeNull()
  })
})
