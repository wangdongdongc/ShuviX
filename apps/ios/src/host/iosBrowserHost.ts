/**
 * iOS 内置浏览器宿主薄壳 —— 将 Capacitor 注册的 `ShuviXBrowser` 插件注入共享的 `MobileBrowserHost`。
 *
 * 全部跨端逻辑与契约已收口至 `@shuvix/agent-runtime`（`MobileBrowserHost` + `ShuviXBrowserPluginApi`），
 * 后续 Android 复刻时只需提供同名 Capacitor 插件 `ShuviXBrowserPlugin.kt` 并复用同一套薄壳。
 */
import { Capacitor, registerPlugin } from '@capacitor/core'
import {
  MobileBrowserHost,
  SHUVIX_BROWSER_PLUGIN_NAME,
  type BrowserHistoryService,
  type MobileBrowserTabRow,
  type NativeBrowserTabRecord,
  type ShuviXBrowserPluginApi
} from '@shuvix/agent-runtime'

export type {
  MobileBrowserTabRow as IosBrowserTabRow,
  NativeBrowserTabRecord,
  ShuviXBrowserPluginApi
}

const NativeBrowserPlugin = registerPlugin<ShuviXBrowserPluginApi>(SHUVIX_BROWSER_PLUGIN_NAME)

export interface IosBrowserHostOptions {
  /** 可选自定义插件（测试注入） */
  plugin?: ShuviXBrowserPluginApi
  /** 覆盖是否视为原生可用（测试注入；缺省走 `Capacitor.isNativePlatform()`） */
  nativeAvailable?: boolean
  /** 浏览器历史记录服务（可选，接通共享 `browser_history_*` SQLite 表） */
  history?: BrowserHistoryService
  /** 查会话标题（用于展示「正被哪个会话使用」） */
  sessionTitleOf?: (sessionId: string) => string | undefined
  /** 标签状态变化时派发 `browser.tabsChanged` */
  onTabsChanged?: (count: number) => void
  /** 日志回调 */
  onInfo?: (message: string) => void
}

export class IosBrowserHost extends MobileBrowserHost {
  constructor(options: IosBrowserHostOptions = {}) {
    super({
      plugin: options.plugin ?? NativeBrowserPlugin,
      nativeAvailable: options.nativeAvailable ?? Capacitor.isNativePlatform(),
      history: options.history,
      sessionTitleOf: options.sessionTitleOf,
      onTabsChanged: options.onTabsChanged,
      onInfo: options.onInfo
    })
  }
}
