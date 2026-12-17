/**
 * JS ↔ iOS 原生 Liquid Glass 竖向控制轨桥接层。
 *
 * 仅在 iOS 原生壳支持 `UIGlassEffect`（`document.documentElement.dataset.nativeVerticalRail === 'true'`）
 * 时激活；桌面、浏览器与旧版壳自动回退到 HTML 版 `VerticalRail`，零副作用。
 *
 * 采用优先级所有权栈：
 *   - 10: 顶层壳（MobileShell 顶层/分组/资料库、展开横屏 ChatView）
 *   - 20: 推入的移动对话页（MobileChatView）
 *   - 30: 全屏浮层/抽屉/弹窗（设置浮层、详情页、文件/任务/产物页、PullDownMenu 等），用于临时隐藏原生控制轨
 */
import { useEffect, useId, useRef, useSyncExternalStore } from 'react'

export interface NativeRailItem {
  id: string
  /** SF Symbol 名称 */
  symbol: string
  active?: boolean
  disabled?: boolean
  badge?: number
  accessibilityLabel?: string
  tint?: 'accent' | 'default'
  dot?: 'accent' | 'warning'
}

export interface NativeRailGroup {
  id: string
  /** 空间锚点：'top' = 顶部导航区（固定 Y 不跳动），'bottom' = 底部拇指操作区 */
  zone?: 'top' | 'bottom'
  items: NativeRailItem[]
}

export interface NativeRailSpec {
  visible: boolean
  groups: NativeRailGroup[]
}

export interface NativeRailActionDetail {
  id: string
  rect: { left: number; top: number; right: number; bottom: number }
}

interface RailOwnerEntry {
  ownerId: string
  priority: number
  spec: NativeRailSpec
  onAction?: (detail: NativeRailActionDetail) => void
}

const LAYOUT_EVENT = 'shuvix-layout-metrics'
const ACTION_EVENT = 'shuvixNativeRailAction'

const owners = new Map<string, RailOwnerEntry>()
let listenerInstalled = false
let lastSentJson = ''

function subscribeNativeSupport(onChange: () => void): () => void {
  if (typeof window === 'undefined') return () => undefined
  window.addEventListener(LAYOUT_EVENT, onChange)
  return () => window.removeEventListener(LAYOUT_EVENT, onChange)
}

function snapshotNativeSupport(): boolean {
  if (typeof document === 'undefined') return false
  return document.documentElement.dataset.nativeVerticalRail === 'true'
}

export function useNativeVerticalRailEnabled(): boolean {
  return useSyncExternalStore(subscribeNativeSupport, snapshotNativeSupport, () => false)
}

function activeOwner(): RailOwnerEntry | null {
  let best: RailOwnerEntry | null = null
  for (const entry of owners.values()) {
    if (!best || entry.priority >= best.priority) {
      best = entry
    }
  }
  return best
}

function flushToNative(): void {
  if (typeof window === 'undefined') return
  const setter = (
    window as unknown as {
      __shuvixSetNativeVerticalRail?: (spec: NativeRailSpec) => void
    }
  ).__shuvixSetNativeVerticalRail
  if (!setter) return

  const top = activeOwner()
  const spec: NativeRailSpec = top?.spec ?? { visible: false, groups: [] }
  const json = JSON.stringify(spec)
  if (json === lastSentJson) return
  lastSentJson = json
  setter(spec)
}

function ensureActionListener(): void {
  if (listenerInstalled || typeof window === 'undefined') return
  listenerInstalled = true
  window.addEventListener(ACTION_EVENT, (ev: Event) => {
    const custom = ev as CustomEvent<NativeRailActionDetail | string>
    let detail: NativeRailActionDetail | null = null
    if (typeof custom.detail === 'string') {
      try {
        detail = JSON.parse(custom.detail) as NativeRailActionDetail
      } catch {
        detail = null
      }
    } else if (custom.detail && typeof custom.detail === 'object') {
      detail = custom.detail
    } else if ('id' in ev) {
      detail = ev as unknown as NativeRailActionDetail
    }
    if (!detail?.id) return
    const top = activeOwner()
    top?.onAction?.(detail)
  })
}

/**
 * 注册当前组件作为原生 Liquid Glass 控制轨的某个优先级拥有者。
 * 传 `spec = null` 时自动撤销本拥有者，交还给下层。
 */
export function useNativeVerticalRail(
  priority: number,
  spec: NativeRailSpec | null,
  onAction?: (detail: NativeRailActionDetail) => void
): void {
  const ownerId = useId()
  const enabled = useNativeVerticalRailEnabled()
  const onActionRef = useRef(onAction)
  useEffect(() => {
    onActionRef.current = onAction
  })
  const specJson = spec ? JSON.stringify(spec) : null

  useEffect(() => {
    if (!enabled || !specJson) {
      owners.delete(ownerId)
      flushToNative()
      return
    }
    ensureActionListener()
    const parsed = JSON.parse(specJson) as NativeRailSpec
    owners.set(ownerId, {
      ownerId,
      priority,
      spec: parsed,
      onAction: (detail) => onActionRef.current?.(detail)
    })
    flushToNative()
    return () => {
      owners.delete(ownerId)
      flushToNative()
    }
  }, [enabled, ownerId, priority, specJson])
}

/** 当全屏弹窗/抽屉/设置浮层打开时，临时隐藏原生 Liquid Glass 控制轨避免遮挡 */
export function useSuppressNativeVerticalRail(active: boolean): void {
  useNativeVerticalRail(30, active ? { visible: false, groups: [] } : null)
}
