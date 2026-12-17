/**
 * 读取 iPhone Duo / iOS 27.1+ 的系统竖向控制栏方向（`UITraitCollection.verticalBarEdge`）。
 *
 * 仅当 iOS 原生壳（`apps/ios`）把 `document.documentElement.dataset.verticalBarEdge` 设为
 * `'leading'` 或 `'trailing'` 时激活；桌面端、普通 iPhone、iPad 与普通浏览器恒为 `'none'`，
 * 保证其他端 UI 零变化。
 */
import { useSyncExternalStore } from 'react'

export type VerticalBarEdge = 'none' | 'leading' | 'trailing'

const EVENT_NAME = 'shuvix-layout-metrics'

function subscribe(onChange: () => void): () => void {
  if (typeof window === 'undefined') return () => undefined
  window.addEventListener(EVENT_NAME, onChange)
  return () => window.removeEventListener(EVENT_NAME, onChange)
}

function snapshot(): VerticalBarEdge {
  if (typeof document === 'undefined') return 'none'
  const edge = document.documentElement.dataset.verticalBarEdge
  return edge === 'leading' || edge === 'trailing' ? edge : 'none'
}

export function useVerticalBarEdge(): VerticalBarEdge {
  return useSyncExternalStore(subscribe, snapshot, () => 'none')
}

function topTrailingOnlySnapshot(): boolean {
  if (typeof document === 'undefined') return false
  return document.documentElement.dataset.topTrailingOnlyStatusBar === 'true'
}

/**
 * 仅在 iPhone Duo 展开态等「只有右上角有状态栏、左上角无遮挡」的 iOS 形态下返回 `true`。
 * 桌面端、普通 iPhone、iPad 与普通浏览器恒为 `false`。
 */
export function useTopTrailingOnlyStatusBar(): boolean {
  return useSyncExternalStore(subscribe, topTrailingOnlySnapshot, () => false)
}
