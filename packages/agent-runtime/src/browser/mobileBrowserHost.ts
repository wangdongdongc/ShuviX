/**
 * 移动端内置浏览器跨端宿主适配器（`ShuviXBrowserPluginApi` → `WebViewHost` + `BrowserSearchHost` +
 * `BrowserHistoryService` + `window.api.browserView` / `browserData` UI）。
 *
 * iOS 与 Android 共享 100% 业务与状态管理，仅通过注入原生 `ShuviXBrowserPluginApi` 实例接入。
 */
import type { BrowserSearchHost } from '../webSearch/browserSearch'
import type { NavKind } from './backend'
import type { WebViewHost, WebViewTabInfo } from './domBackend'
import { DOM_TELEMETRY_INIT_SCRIPT } from './domOps'
import type { BrowserHistoryService } from './historyService'
import type {
  NativeBrowserPluginListenerHandle,
  NativeBrowserTabRecord,
  ShuviXBrowserPluginApi
} from './mobilePluginContract'

export interface MobileBrowserTabRow {
  id: string
  url: string
  title: string
  active: boolean
  cdpAttached: boolean
  cdpIntercepting: boolean
  crashed: boolean
  loading: boolean
  canGoBack: boolean
  canGoForward: boolean
  zoomPercent: number
  agentSessionId?: string
  agentSessionTitle?: string
  openerSessionId?: string
  agentDevtoolsCalls: number
}

export interface MobileSiteSummary {
  site: string
  cookieCount: number
  cookieBytes: number
  usageBytes: number
  localStorage: boolean
  originCount: number
  lastAccessed?: number
}

export interface MobileBrowserHostOptions {
  /** 原生插件实现（iOS Swift / Android Kotlin / 测试 mock） */
  plugin: ShuviXBrowserPluginApi
  /** 当前运行环境是否具备原生浏览器容器（桌面 Web 预览为 false） */
  nativeAvailable: boolean
  /** 可选浏览器历史服务（接通共享 `browser_history_*` SQLite 表） */
  history?: BrowserHistoryService
  /** 查会话标题（用于展示「正被哪个会话使用」） */
  sessionTitleOf?: (sessionId: string) => string | undefined
  /** 标签状态变化时派发 `browser.tabsChanged` */
  onTabsChanged?: (count: number) => void
  /** 日志回调 */
  onInfo?: (message: string) => void
}

function parseJsonValue<T>(json: string): T {
  if (json === '' || json === 'undefined') return undefined as T
  return JSON.parse(json) as T
}

export class MobileBrowserHost {
  private readonly plugin: ShuviXBrowserPluginApi
  private readonly native: boolean
  private readonly history?: BrowserHistoryService
  private readonly agentUsage = new Map<string, string>()
  private lastTabCount = 0
  private listeners: NativeBrowserPluginListenerHandle[] = []
  private configured = false
  private initEpoch = 0

  constructor(private readonly options: MobileBrowserHostOptions) {
    this.plugin = options.plugin
    this.native = options.nativeAvailable
    this.history = options.history
  }

  get isSupported(): boolean {
    return this.native
  }

  async initialize(): Promise<void> {
    if (!this.native || this.configured) return
    this.configured = true
    const epoch = ++this.initEpoch
    await this.plugin
      .configure({ telemetryScript: DOM_TELEMETRY_INIT_SCRIPT })
      .catch(() => undefined)
    if (this.initEpoch !== epoch) return

    const register = async <T extends NativeBrowserPluginListenerHandle>(
      p: Promise<T>
    ): Promise<void> => {
      const handle = await p.catch(() => null)
      if (!handle) return
      if (this.initEpoch !== epoch) {
        await handle.remove().catch(() => undefined)
        return
      }
      this.listeners.push(handle)
    }

    await register(
      this.plugin.addListener('browserTabsChanged', (payload) => {
        if (typeof payload?.count === 'number') this.lastTabCount = payload.count
        this.options.onTabsChanged?.(this.lastTabCount)
      })
    )

    if (this.history) {
      const hist = this.history
      await register(
        this.plugin.addListener('browserNavigationCommitted', (payload) => {
          if (!payload?.tabId || !payload?.url) return
          void hist.noteCommit(payload.tabId, payload.url, {
            sameDocument: Boolean(payload.sameDocument),
            title: payload.title
          })
        })
      )
      await register(
        this.plugin.addListener('browserTitleChanged', (payload) => {
          if (!payload?.tabId || !payload?.title) return
          void hist.noteTitle(payload.tabId, payload.title)
        })
      )
    }
  }

  async dispose(): Promise<void> {
    this.initEpoch++
    this.configured = false
    const handles = this.listeners
    this.listeners = []
    await Promise.all(handles.map((h) => h.remove().catch(() => undefined)))
  }

  noteAgentUse(tabId: string, sessionId: string): void {
    this.history?.noteAgent(tabId, sessionId)
    if (this.agentUsage.get(tabId) === sessionId) return
    this.agentUsage.set(tabId, sessionId)
    this.options.onTabsChanged?.(this.lastTabCount)
  }

  private assertSupported(): void {
    if (!this.native) {
      throw new Error(
        'The built-in mobile browser requires the native iOS/Android app shell and is unavailable in web preview.'
      )
    }
  }

  private toTabInfo(rec: NativeBrowserTabRecord): WebViewTabInfo {
    return {
      id: rec.id,
      url: rec.url ?? '',
      title: rec.title ?? '',
      loading: Boolean(rec.loading),
      active: Boolean(rec.active),
      crashed: Boolean(rec.crashed),
      canGoBack: Boolean(rec.canGoBack),
      canGoForward: Boolean(rec.canGoForward)
    }
  }

  /** 供 `@shuvix/agent-runtime` 的 `createDomBrowserBackend` 使用 */
  webViewHost(): WebViewHost {
    return {
      listTabs: async () => {
        if (!this.native) return []
        const { tabs } = await this.plugin.listTabs()
        return (tabs ?? []).map((t) => this.toTabInfo(t))
      },
      getTab: async (tabId) => {
        if (!this.native) return undefined
        const { tabs } = await this.plugin.listTabs()
        const found = (tabs ?? []).find((t) => t.id === tabId)
        return found ? this.toTabInfo(found) : undefined
      },
      createTab: async (url, opts) => {
        this.assertSupported()
        const { tab } = await this.plugin.createTab({
          url,
          openerSessionId: opts?.openerSessionId,
          foreground: false
        })
        if (opts?.openerSessionId) {
          this.history?.noteAgent(tab.id, opts.openerSessionId)
        }
        return this.toTabInfo(tab)
      },
      closeTab: async (tabId) => {
        this.assertSupported()
        this.agentUsage.delete(tabId)
        this.history?.forgetTab(tabId)
        await this.plugin.closeTab({ tabId })
      },
      navigate: async (tabId, nav: NavKind, url) => {
        this.assertSupported()
        await this.plugin.navigate({ tabId, nav, ...(url !== undefined ? { url } : {}) })
      },
      recoverTab: async (tabId) => {
        if (!this.native) return false
        if (typeof this.plugin.recoverTab === 'function') {
          const res = await this.plugin.recoverTab({ tabId })
          return Boolean(res?.recovered)
        }
        await this.plugin.navigate({ tabId, nav: 'reload' })
        return true
      },
      evaluate: async <T>(tabId: string, expression: string): Promise<T> => {
        this.assertSupported()
        const { json } = await this.plugin.evaluate({ tabId, expression, world: 'isolated' })
        return parseJsonValue<T>(json)
      },
      evaluateInPage: async <T>(tabId: string, expression: string): Promise<T> => {
        this.assertSupported()
        const { json } = await this.plugin.evaluate({ tabId, expression, world: 'page' })
        return parseJsonValue<T>(json)
      },
      screenshot: async (tabId, opts) => {
        this.assertSupported()
        return await this.plugin.screenshot({
          tabId,
          ...(opts?.clip ? { clip: opts.clip } : {})
        })
      },
      printToPdf: async (tabId) => {
        this.assertSupported()
        return await this.plugin.printToPdf({ tabId })
      },
      noteAgentUse: (tabId, sessionId) => this.noteAgentUse(tabId, sessionId)
    }
  }

  /** 供 `@shuvix/agent-runtime` 的 `createBrowserSearchRunner` 使用 */
  searchHost(): BrowserSearchHost {
    return {
      createTab: async (url, opts) => {
        this.assertSupported()
        const { tab } = await this.plugin.createTab({
          url,
          openerSessionId: opts.openerSessionId,
          foreground: false,
          ...(opts.preferDesktopUserAgent ? { userAgent: 'desktop' as const } : {})
        })
        this.history?.noteAgent(tab.id, opts.openerSessionId)
        return tab.id
      },
      closeTab: async (tabId) => {
        this.agentUsage.delete(tabId)
        this.history?.forgetTab(tabId)
        await this.plugin.closeTab({ tabId }).catch(() => undefined)
      },
      evalScript: async <T>(tabId: string, code: string) => {
        if (!this.native) return { alive: false as const }
        try {
          const { json } = await this.plugin.evaluate({
            tabId,
            expression: code,
            world: 'isolated'
          })
          return { alive: true as const, value: parseJsonValue<T>(json) }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err)
          if (/No browser tab|crashed/i.test(msg)) return { alive: false as const }
          return { alive: true as const, value: undefined }
        }
      },
      isLoading: async (tabId) => {
        if (!this.native) return false
        const { tabs } = await this.plugin.listTabs()
        const found = (tabs ?? []).find((t) => t.id === tabId)
        return Boolean(found?.loading)
      },
      getUrl: async (tabId) => {
        if (!this.native) return undefined
        const { tabs } = await this.plugin.listTabs()
        return (tabs ?? []).find((t) => t.id === tabId)?.url
      },
      noteAgentUse: (tabId, sessionId) => this.noteAgentUse(tabId, sessionId),
      followRedirect: async (url) => {
        if (!this.native) return undefined
        const res = await this.plugin.followRedirect({ url }).catch(() => ({ url: undefined }))
        return res.url
      },
      onInfo: (msg) => this.options.onInfo?.(msg)
    }
  }

  // ─── `window.api.browserView.*` 与 `window.api.browserData.*` 面向 UI 的方法 ───

  async listTabRows(): Promise<MobileBrowserTabRow[]> {
    if (!this.native) return []
    const { tabs } = await this.plugin.listTabs()
    this.lastTabCount = tabs?.length ?? 0
    const liveIds = new Set((tabs ?? []).map((t) => t.id))
    for (const id of this.agentUsage.keys()) {
      if (!liveIds.has(id)) this.agentUsage.delete(id)
    }
    return (tabs ?? []).map((t) => {
      const agentSessionId = this.agentUsage.get(t.id)
      const agentSessionTitle = agentSessionId
        ? this.options.sessionTitleOf?.(agentSessionId)
        : undefined
      return {
        id: t.id,
        url: t.url ?? '',
        title: t.title ?? '',
        active: Boolean(t.active),
        cdpAttached: false,
        cdpIntercepting: false,
        crashed: Boolean(t.crashed),
        loading: Boolean(t.loading),
        canGoBack: Boolean(t.canGoBack),
        canGoForward: Boolean(t.canGoForward),
        zoomPercent: 100,
        ...(agentSessionId ? { agentSessionId } : {}),
        ...(agentSessionTitle ? { agentSessionTitle } : {}),
        ...(t.openerSessionId ? { openerSessionId: t.openerSessionId } : {}),
        agentDevtoolsCalls: 0
      }
    })
  }

  async createUserTab(url?: string): Promise<string> {
    this.assertSupported()
    const { tab } = await this.plugin.createTab({
      url: url || 'about:blank',
      foreground: true
    })
    if (url && url !== 'about:blank') {
      this.history?.noteUserNavigation(tab.id, 'typed')
    } else {
      this.history?.noteUser(tab.id)
    }
    return tab.id
  }

  async closeUserTab(tabId: string): Promise<void> {
    this.assertSupported()
    this.agentUsage.delete(tabId)
    this.history?.forgetTab(tabId)
    await this.plugin.closeTab({ tabId })
  }

  async presentTab(tabId: string): Promise<void> {
    this.assertSupported()
    this.history?.noteUser(tabId)
    await this.plugin.presentTab({ tabId })
  }

  async openBrowserWindow(): Promise<void> {
    this.assertSupported()
    const { tabs } = await this.plugin.listTabs()
    const target = (tabs ?? []).find((t) => t.active) ?? tabs?.[0]
    if (target) {
      this.history?.noteUser(target.id)
      await this.plugin.presentTab({ tabId: target.id })
    } else {
      const { tab } = await this.plugin.createTab({
        url: 'https://www.google.com',
        foreground: true
      })
      this.history?.noteUserNavigation(tab.id, 'typed')
      await this.plugin.presentTab({ tabId: tab.id })
    }
  }

  async navigateUserTab(
    tabId: string,
    nav: 'goto' | 'back' | 'forward' | 'reload' | 'stop',
    url?: string
  ): Promise<void> {
    this.assertSupported()
    if (nav === 'goto') {
      this.history?.noteUserNavigation(tabId, 'typed')
    } else {
      this.history?.noteUser(tabId)
    }
    try {
      await this.plugin.navigate({ tabId, nav, ...(url !== undefined ? { url } : {}) })
    } catch (err) {
      if (nav === 'goto') this.history?.noteFailed(tabId)
      throw err
    }
  }

  async getTabUrl(tabId: string): Promise<string> {
    if (!this.native) return ''
    const { tabs } = await this.plugin.listTabs()
    return (tabs ?? []).find((t) => t.id === tabId)?.url ?? ''
  }

  async captureTabDataUrl(tabId: string, width?: number): Promise<string> {
    if (!this.native) return ''
    try {
      const { data, mimeType } = await this.plugin.screenshot({ tabId, width })
      return data ? `data:${mimeType || 'image/png'};base64,${data}` : ''
    } catch {
      return ''
    }
  }

  async listSites(): Promise<MobileSiteSummary[]> {
    if (!this.native) return []
    const { sites } = await this.plugin.listSiteData()
    return (sites ?? []).map((s) => ({
      site: s.site,
      cookieCount: s.cookieCount ?? 0,
      cookieBytes: 0,
      usageBytes: s.storageBytes ?? 0,
      localStorage: false,
      originCount: s.origins?.length ?? 1
    }))
  }

  async clearAllSiteData(): Promise<void> {
    if (!this.native) return
    await this.plugin.clearAllData()
  }
}
