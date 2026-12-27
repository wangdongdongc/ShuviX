/**
 * 移动端内置浏览器原生插件跨端契约（`ShuviXBrowser` v1）。
 *
 * iOS (`ShuviXBrowserPlugin.swift` / `WKWebView`) 与后续 Android (`ShuviXBrowserPlugin.kt` / `android.webkit.WebView`)
 * 共用本契约定义：方法名、入参字段、返回结构与事件名完全一致，上层 `MobileBrowserHost` / `DomBrowserBackend` /
 * `BrowserHistoryService` / `createBrowserSearchRunner` 无需针对平台分叉。
 */

/** Capacitor 原生插件注册名 */
export const SHUVIX_BROWSER_PLUGIN_NAME = 'ShuviXBrowser' as const

/** 跨端插件契约版本号 */
export const SHUVIX_BROWSER_CONTRACT_VERSION = 1 as const

/** 标签页 User-Agent 模式：default = 平台移动默认 UA；desktop = 桌面版 UA（后台搜索首选，绕过移动版强导流与精简 DOM） */
export type NativeBrowserUserAgentMode = 'default' | 'desktop'

export interface NativeBrowserTabRecord {
  id: string
  url: string
  title: string
  active?: boolean
  loading: boolean
  crashed?: boolean
  canGoBack?: boolean
  canGoForward?: boolean
  openerSessionId?: string
}

export interface NativeBrowserSiteDataRecord {
  site: string
  origins?: string[]
  cookieCount?: number
  storageBytes?: number
}

export interface NativeBrowserTabsChangedEvent {
  count?: number
}

export interface NativeBrowserNavEvent {
  tabId: string
  url: string
  title?: string
  sameDocument?: boolean
}

export interface NativeBrowserTitleEvent {
  tabId: string
  title: string
}

export interface NativeBrowserPluginListenerHandle {
  remove(): Promise<void>
}

export type NativeBrowserEventMap = {
  browserTabsChanged: NativeBrowserTabsChangedEvent
  browserNavigationCommitted: NativeBrowserNavEvent
  browserTitleChanged: NativeBrowserTitleEvent
}

export interface ShuviXBrowserPluginApi {
  /** 初始化注入脚本（console/network 遥测）与可选桌面 UA 覆盖 */
  configure(options: {
    telemetryScript?: string
    desktopUserAgent?: string
  }): Promise<{ ok: boolean }>

  /** 列出当前所有标签页快照 */
  listTabs(): Promise<{ tabs: NativeBrowserTabRecord[] }>

  /** 新建标签页（默认后台停放；foreground=true 时标为当前活跃页） */
  createTab(options: {
    url?: string
    openerSessionId?: string
    foreground?: boolean
    userAgent?: NativeBrowserUserAgentMode
  }): Promise<{ tab: NativeBrowserTabRecord }>

  /** 关闭并释放标签页 */
  closeTab(options: { tabId: string }): Promise<{ ok: boolean }>

  /** 标签页导航控制 */
  navigate(options: {
    tabId: string
    nav: 'goto' | 'back' | 'forward' | 'reload' | 'stop'
    url?: string
  }): Promise<{ ok: boolean }>

  /**
   * 尝试恢复已崩溃/被系统回收进程的标签页（可选；未实现时宿主退回 `navigate(reload)`）。
   * 若在防崩溃循环冷却期内，原生端应返回 `{ recovered: false }`。
   */
  recoverTab?(options: { tabId: string }): Promise<{ recovered: boolean }>

  /** 在指定标签页内执行 JS 表达式并返回 JSON 序列化结果 */
  evaluate(options: {
    tabId: string
    expression: string
    world?: 'isolated' | 'page'
  }): Promise<{ json: string }>

  /** 截取视口或局部元素截图（PNG base64） */
  screenshot(options: {
    tabId: string
    width?: number
    clip?: { x: number; y: number; width: number; height: number }
  }): Promise<{ data: string; mimeType: string }>

  /** 导出当前页面为 PDF（base64） */
  printToPdf(options: { tabId: string }): Promise<{ data: string }>

  /** 将指定标签页切到前台全屏可交互视图（零重载接管当前 WebView） */
  presentTab(options: { tabId: string }): Promise<{ ok: boolean }>

  /** 关闭前台可交互浏览页并将 WebView 停放回后台容器 */
  dismissBrowser(): Promise<{ ok: boolean }>

  /** 携带内置浏览器同分区 Cookie 探测 1-hop 3xx 跳转目标地址 */
  followRedirect(options: { url: string }): Promise<{ url?: string }>

  /** 列出站点存储/Cookie 摘要 */
  listSiteData(): Promise<{ sites: NativeBrowserSiteDataRecord[] }>

  /** 清空全部内置浏览器站点数据与 Cookie */
  clearAllData(): Promise<{ ok: boolean }>

  /** 订阅原生端标签/导航/标题事件 */
  addListener<K extends keyof NativeBrowserEventMap>(
    eventName: K,
    listener: (payload: NativeBrowserEventMap[K]) => void
  ): Promise<NativeBrowserPluginListenerHandle>
}
