import { registerPlugin } from '@capacitor/core'

export type VerticalBarEdge = 'none' | 'leading' | 'trailing'

export interface IosLayoutMetrics {
  safeTop: number
  leadingSafeTop?: number
  safeRight: number
  safeBottom: number
  safeLeft: number
  verticalBarEdge: VerticalBarEdge
  horizontalSizeClass: 'compact' | 'regular'
  topTrailingInset: number
  topLeadingInset: number
  verticalBarTopOffset: number
  topTrailingOnlyStatusBar?: boolean
  topTrailingStatusWidth?: number
  topTrailingStatusHeight?: number
  nativeVerticalRailSupported?: boolean
}

interface ShuviXSystemLayoutPlugin {
  getLayoutMetrics(): Promise<Partial<IosLayoutMetrics>>
  setVerticalRail(options: { visible: boolean; groups: unknown[] }): Promise<void>
  setAppearance(options: { mode: string; backgroundColor?: string }): Promise<void>
  appReady(): Promise<void>
}

const ShuviXSystemLayout = registerPlugin<ShuviXSystemLayoutPlugin>('ShuviXSystem')

function clampPx(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.round(value) : 0
}

function normalizeEdge(value: unknown): VerticalBarEdge {
  return value === 'leading' || value === 'trailing' ? value : 'none'
}

export function applyIosLayoutMetrics(raw: Partial<IosLayoutMetrics>): void {
  const root = document.documentElement
  const safeTop = clampPx(raw.safeTop)
  const leadingSafeTop =
    typeof raw.leadingSafeTop === 'number' ? clampPx(raw.leadingSafeTop) : safeTop
  const safeRight = clampPx(raw.safeRight)
  const safeBottom = clampPx(raw.safeBottom)
  const safeLeft = clampPx(raw.safeLeft)
  const topTrailingInset = clampPx(raw.topTrailingInset)
  const topLeadingInset = clampPx(raw.topLeadingInset)
  const verticalBarTopOffset = clampPx(raw.verticalBarTopOffset)
  const verticalBarEdge = normalizeEdge(raw.verticalBarEdge)
  const topTrailingOnlyStatusBar = raw.topTrailingOnlyStatusBar === true
  const topTrailingStatusWidth = clampPx(raw.topTrailingStatusWidth)
  const topTrailingStatusHeight = clampPx(raw.topTrailingStatusHeight)

  root.dataset.iosNative = 'true'
  root.dataset.verticalBarEdge = verticalBarEdge
  root.dataset.topTrailingOnlyStatusBar = topTrailingOnlyStatusBar ? 'true' : 'false'
  if (raw.nativeVerticalRailSupported === true) {
    root.dataset.nativeVerticalRail = 'true'
  }
  if (raw.horizontalSizeClass === 'regular' || raw.horizontalSizeClass === 'compact') {
    root.dataset.iosHorizontalSizeClass = raw.horizontalSizeClass
  }

  root.style.setProperty('--shuvix-safe-top', `max(env(safe-area-inset-top, 0px), ${safeTop}px)`)
  root.style.setProperty('--shuvix-safe-top-leading', `${leadingSafeTop}px`)
  root.style.setProperty(
    '--shuvix-safe-right',
    `max(env(safe-area-inset-right, 0px), ${safeRight}px)`
  )
  root.style.setProperty(
    '--shuvix-safe-bottom',
    `max(env(safe-area-inset-bottom, 0px), ${safeBottom}px)`
  )
  root.style.setProperty('--shuvix-safe-left', `max(env(safe-area-inset-left, 0px), ${safeLeft}px)`)
  root.style.setProperty('--shuvix-top-trailing-inset', `${topTrailingInset}px`)
  root.style.setProperty('--shuvix-top-leading-inset', `${topLeadingInset}px`)
  root.style.setProperty('--shuvix-vertical-bar-top', `${verticalBarTopOffset}px`)
  root.style.setProperty('--shuvix-top-trailing-status-w', `${topTrailingStatusWidth}px`)
  root.style.setProperty('--shuvix-top-trailing-status-h', `${topTrailingStatusHeight}px`)

  window.dispatchEvent(new Event('shuvix-layout-metrics'))
}

/**
 * 订阅原生 iOS 安全区、右上/左上状态栏避让区与 iPhone Duo 竖向控制栏方向（`verticalBarEdge`）。
 * 仅在 `apps/ios` 入口调用，不影响桌面与普通 Web 端。
 */
export function installIosLayoutMetricsBridge(): void {
  document.documentElement.dataset.iosNative = 'true'
  ;(
    window as unknown as {
      __shuvixSetNativeVerticalRail?: (spec: { visible: boolean; groups: unknown[] }) => void
    }
  ).__shuvixSetNativeVerticalRail = (spec) => {
    void ShuviXSystemLayout.setVerticalRail(spec).catch(() => {
      // 旧版原生壳静默忽略
    })
  }

  window.addEventListener('shuvixLayoutMetrics', (ev: Event) => {
    const custom = ev as CustomEvent<Partial<IosLayoutMetrics> | string>
    let payload: Partial<IosLayoutMetrics> | null = null
    if (typeof custom.detail === 'string') {
      try {
        payload = JSON.parse(custom.detail) as Partial<IosLayoutMetrics>
      } catch {
        payload = null
      }
    } else if (custom.detail && typeof custom.detail === 'object') {
      payload = custom.detail
    } else if ('safeTop' in ev || 'verticalBarEdge' in ev) {
      payload = ev as unknown as Partial<IosLayoutMetrics>
    }
    if (payload) {
      applyIosLayoutMetrics(payload)
    }
  })

  void ShuviXSystemLayout.getLayoutMetrics()
    .then((metrics) => {
      if (metrics && typeof metrics === 'object') {
        applyIosLayoutMetrics(metrics)
      }
    })
    .catch(() => {
      // 旧版原生壳或非 Capacitor 环境静默回退到纯 CSS env(safe-area-inset-*)
    })
}

/**
 * 将当前主题模式（`light` / `dark` / `system`）与页面底色同步给原生 iOS 壳：
 * - 更新 `window.overrideUserInterfaceStyle`（状态栏、键盘、原生 Liquid Glass 轨与背景色一致）；
 * - 持久化到 `UserDefaults`，下次冷启动在 WKWebView 渲染首帧前就铺对底色，避免深/浅色闪烁。
 */
export function installIosAppearanceBridge(
  subscribeEvents?: (listener: (event: { type?: string; keys?: string[] }) => void) => () => void
): void {
  let lastKey = ''

  const sync = (): void => {
    let mode = 'system'
    try {
      const stored = window.localStorage.getItem('theme')
      if (stored === 'light' || stored === 'dark' || stored === 'system') {
        mode = stored
      }
    } catch {
      // ignore
    }
    const rawBg = document.body ? window.getComputedStyle(document.body).backgroundColor : ''
    const backgroundColor =
      rawBg && rawBg !== 'transparent' && rawBg !== 'rgba(0, 0, 0, 0)' ? rawBg : undefined
    const nextKey = `${mode}|${backgroundColor ?? ''}`
    if (nextKey === lastKey) return
    lastKey = nextKey
    void ShuviXSystemLayout.setAppearance({ mode, backgroundColor }).catch(() => {
      // 旧版原生壳或非 Capacitor 环境静默忽略
    })
  }

  sync()
  new MutationObserver(sync).observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['data-theme']
  })
  if (subscribeEvents) {
    subscribeEvents((ev) => {
      if (
        ev.type === 'settings.changed' &&
        (!ev.keys ||
          ev.keys.some(
            (k) => k === 'general.theme' || k === 'general.lightTheme' || k === 'general.darkTheme'
          ))
      ) {
        requestAnimationFrame(sync)
      }
    })
  }
}

let appReadyNotified = false

/** 通知原生壳首帧 UI 已完成绘制，触发启动镜像层平滑淡出（幂等）。 */
export function notifyIosAppReady(): void {
  if (appReadyNotified) return
  appReadyNotified = true
  void ShuviXSystemLayout.appReady().catch(() => {
    // 旧版原生壳或非 Capacitor 环境静默忽略
  })
}
