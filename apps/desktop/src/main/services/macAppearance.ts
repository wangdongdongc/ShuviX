/**
 * macOS 原生外观同步 —— 窗口毛玻璃（Vibrancy）与系统强调色（Accent Color）。
 *
 * 1. **系统强调色**：在 macOS 上读取 `systemPreferences.getAccentColor()`，通过 `insertCSS`
 *    覆盖 `[data-theme='default-light']` / `[data-theme='default-dark']` 的 `--theme-accent*`
 *    变量；其他编辑器主题（GitHub / Dracula / Nord 等）不受影响，保留各自标志性强调色。
 *    监听 `systemPreferences` 的 `accent-color-changed` 与 `nativeTheme` 的 `updated`
 *    事件，系统设置修改或明暗切换时实时同步到所有应用窗口。
 * 2. **毛玻璃侧栏标记**：仅对开启了 `vibrancy: 'sidebar'` 的主窗口与设置窗口在 `dom-ready`
 *    时于 `<html>` 写入 `data-mac-vibrancy="true"`，由渲染层 CSS 在默认主题下透明化侧栏
 *    背景，让原生 `NSVisualEffectView` 透出；切换到其他主题时恢复实色底，不与壁纸冲突。
 *
 * 非 macOS 平台一律为空操作；仅作用于 ShuviX 自己的渲染端页面（通过 `isAppRendererUrl`
 * 过滤，不碰外部网页 / 内嵌浏览器窗口）。
 */
import { app, nativeTheme, systemPreferences, type BrowserWindow, type WebContents } from 'electron'

export interface MacAccentTokens {
  accent: string
  hover: string
  muted: string
}

export interface MacWindowAppearanceOptions {
  /** 是否在该窗口启用 macOS 侧栏毛玻璃标记（`data-mac-vibrancy="true"`） */
  vibrancy?: boolean
}

interface TrackedEntry {
  vibrancy: boolean
  /** 当前文档已生效的 inserted CSS key（失败或未注入时保留旧值，避免泄漏） */
  cssKey: string | null
  /** 当前已生效或正在注入的目标 CSS 文本（用于去重） */
  accentCss: string | null
  /** 递增代次：用于识别重载/并发刷新/销毁后过期返回的异步 insertCSS */
  generation: number
}

/**
 * 解析 `systemPreferences.getAccentColor()` 返回的十六进制色值（`rrggbb` 或 `rrggbbaa`，可带 `#`）。
 * 返回规范化的 6 位小写 `#rrggbb`；无效输入返回 `null`。
 */
export function parseMacAccentHex(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null
  const clean = raw.trim().replace(/^#/, '')
  if (!/^[0-9a-f]{6}([0-9a-f]{2})?$/i.test(clean)) return null
  return `#${clean.slice(0, 6).toLowerCase()}`
}

function mixChannel(base: number, target: number, ratio: number): number {
  return Math.max(0, Math.min(255, Math.round(base * (1 - ratio) + target * ratio)))
}

function toHexByte(n: number): string {
  return n.toString(16).padStart(2, '0')
}

/**
 * 从 6 位 `#rrggbb` 派生强调色三件套：
 * - `accent`: 原值（6 位 hex，兼容 `terminalTheme.ts` 等拼接 alpha 后缀的消费方）
 * - `hover`: 浅色向黑混 14%，深色向白混 18%（6 位 hex）
 * - `muted`: 浅色 12% 透明底，深色 16% 透明底
 */
export function deriveAccentTokens(hex: string, scheme: 'light' | 'dark'): MacAccentTokens {
  const normalized = parseMacAccentHex(hex)
  if (!normalized) {
    throw new Error(`Invalid hex color: ${hex}`)
  }
  const r = parseInt(normalized.slice(1, 3), 16)
  const g = parseInt(normalized.slice(3, 5), 16)
  const b = parseInt(normalized.slice(5, 7), 16)

  const target = scheme === 'light' ? 0 : 255
  const ratio = scheme === 'light' ? 0.14 : 0.18
  const hr = mixChannel(r, target, ratio)
  const hg = mixChannel(g, target, ratio)
  const hb = mixChannel(b, target, ratio)

  return {
    accent: normalized,
    hover: `#${toHexByte(hr)}${toHexByte(hg)}${toHexByte(hb)}`,
    muted: `rgba(${r}, ${g}, ${b}, ${scheme === 'light' ? 0.12 : 0.16})`
  }
}

/** 生成覆盖默认深浅主题强调色的 CSS（不影响其他编辑器主题） */
export function buildMacAccentCss(accentHex: string): string {
  const light = deriveAccentTokens(accentHex, 'light')
  const dark = deriveAccentTokens(accentHex, 'dark')
  return [
    `[data-theme='default-light'] {`,
    `  --theme-accent: ${light.accent};`,
    `  --theme-accent-hover: ${light.hover};`,
    `  --theme-accent-muted: ${light.muted};`,
    `}`,
    `[data-theme='default-dark'] {`,
    `  --theme-accent: ${dark.accent};`,
    `  --theme-accent-hover: ${dark.hover};`,
    `  --theme-accent-muted: ${dark.muted};`,
    `}`
  ].join('\n')
}

/**
 * 判断 URL 是否为 ShuviX 自己的渲染端页面（生产包 `file://.../renderer/index.html` 或开发态 `ELECTRON_RENDERER_URL`）。
 * 外部网页、devtools、空白页一律返回 `false`，避免把应用主题 CSS 注入到第三方页面。
 */
export function isAppRendererUrl(
  url: string,
  devUrl: string | undefined = process.env['ELECTRON_RENDERER_URL']
): boolean {
  if (!url) return false
  if (devUrl) {
    try {
      const target = new URL(url)
      const base = new URL(devUrl)
      // 防止非特殊协议产生 opaque 'null' origin 导致 about:blank / data: / devtools: 误匹配
      if (base.origin !== 'null' && target.origin === base.origin) return true
    } catch {
      // ignore malformed URL
    }
  }
  try {
    const parsed = new URL(url)
    return parsed.protocol === 'file:' && parsed.pathname.endsWith('/renderer/index.html')
  } catch {
    return false
  }
}

const tracked = new Map<WebContents, TrackedEntry>()
let listenersInstalled = false

const onBrowserWindowCreated = (_event: Electron.Event, win: BrowserWindow): void => {
  attachMacWindowAppearance(win)
}
const onAccentColorChanged = (): void => {
  refreshAllMacAccentCss()
}
const onNativeThemeUpdated = (): void => {
  refreshAllMacAccentCss()
}

/** 读取当前 macOS 系统强调色（非 macOS 或异常时返回 `null`） */
export function readMacSystemAccentHex(): string | null {
  if (process.platform !== 'darwin') return null
  try {
    return parseMacAccentHex(systemPreferences.getAccentColor())
  } catch {
    return null
  }
}

async function applyAccentToWebContents(wc: WebContents, entry: TrackedEntry): Promise<void> {
  if (wc.isDestroyed()) {
    tracked.delete(wc)
    return
  }
  if (!isAppRendererUrl(wc.getURL())) return

  const hex = readMacSystemAccentHex()
  const nextCss = hex ? buildMacAccentCss(hex) : null
  if (entry.accentCss === nextCss) return

  const gen = ++entry.generation
  const prevKey = entry.cssKey
  const prevCss = entry.accentCss
  entry.accentCss = nextCss

  if (nextCss) {
    let insertedKey: string
    try {
      insertedKey = await wc.insertCSS(nextCss)
    } catch {
      // 仅在未被更新代次覆盖时恢复旧状态，保留 prevKey 以便后续成功时仍能清理
      if (entry.generation === gen) {
        entry.accentCss = prevCss
        entry.cssKey = prevKey
      }
      return
    }
    // 窗口已销毁或已进入更新代次（并发刷新 / 重载）：立刻回收刚插入的过期样式
    if (wc.isDestroyed() || entry.generation !== gen || !tracked.has(wc)) {
      if (!wc.isDestroyed()) {
        void wc.removeInsertedCSS(insertedKey).catch(() => {})
      }
      return
    }
    entry.cssKey = insertedKey
  } else {
    entry.cssKey = null
  }

  if (prevKey && !wc.isDestroyed()) {
    void wc.removeInsertedCSS(prevKey).catch(() => {})
  }
}

function applyWindowDomEffects(wc: WebContents, entry: TrackedEntry): void {
  if (wc.isDestroyed() || !isAppRendererUrl(wc.getURL())) return
  // dom-ready 代表新文档（含 reload / HMR），递增代次使在途异步注入失效，并清空旧文档的 cssKey
  entry.generation++
  entry.cssKey = null
  entry.accentCss = null
  if (entry.vibrancy) {
    void wc
      .executeJavaScript("document.documentElement.setAttribute('data-mac-vibrancy', 'true')")
      .catch(() => {})
  }
  void applyAccentToWebContents(wc, entry)
}

/** 刷新所有已跟踪应用窗口的系统强调色 CSS */
export function refreshAllMacAccentCss(): void {
  if (process.platform !== 'darwin') return
  for (const [wc, entry] of tracked) {
    void applyAccentToWebContents(wc, entry)
  }
}

/**
 * 为指定窗口挂载 macOS 原生外观同步（幂等；同窗口重复调用可升级 `vibrancy: true`）。
 * 非 macOS 平台直接返回。
 */
export function attachMacWindowAppearance(
  win: BrowserWindow,
  options?: MacWindowAppearanceOptions
): void {
  if (process.platform !== 'darwin') return
  const wc = win.webContents
  if (!wc || wc.isDestroyed()) return

  const existing = tracked.get(wc)
  if (existing) {
    if (options?.vibrancy && !existing.vibrancy) {
      existing.vibrancy = true
      if (isAppRendererUrl(wc.getURL())) {
        void wc
          .executeJavaScript("document.documentElement.setAttribute('data-mac-vibrancy', 'true')")
          .catch(() => {})
      }
    }
    return
  }

  const entry: TrackedEntry = {
    vibrancy: Boolean(options?.vibrancy),
    cssKey: null,
    accentCss: null,
    generation: 0
  }
  tracked.set(wc, entry)

  wc.on('dom-ready', () => applyWindowDomEffects(wc, entry))
  wc.once('destroyed', () => {
    entry.generation++
    tracked.delete(wc)
  })
}

/** 安装全局 macOS 外观监听（幂等；应在 `app.whenReady()` 中调用一次） */
export function installMacAppearanceListeners(): void {
  if (process.platform !== 'darwin' || listenersInstalled) return
  listenersInstalled = true

  app.on('browser-window-created', onBrowserWindowCreated)
  systemPreferences.on('accent-color-changed', onAccentColorChanged)
  nativeTheme.on('updated', onNativeThemeUpdated)
}

/** 仅供测试清理模块状态与全局监听器 */
export function resetMacAppearanceForTests(): void {
  if (listenersInstalled) {
    app.off('browser-window-created', onBrowserWindowCreated)
    systemPreferences.off('accent-color-changed', onAccentColorChanged)
    nativeTheme.off('updated', onNativeThemeUpdated)
  }
  tracked.clear()
  listenersInstalled = false
}
