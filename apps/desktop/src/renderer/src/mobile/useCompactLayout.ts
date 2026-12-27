/**
 * 要不要用手机布局（MobileShell）：只看浏览器里的 web 客户端 —— 桌面应用的窗口永远是桌面布局，手机布局的
 * 任何东西都碰不到它。
 *
 * 两条触发路径：
 * - 窄屏：`width < 640px`（手机竖屏，或缩得很窄的浏览器窗口）；软键盘不会改变视口宽度，始终实时生效；
 * - 触屏矮横屏：`(pointer: coarse) and (max-width: 959.98px) and (max-height: 500px)`（手机横屏，如 844×390）。
 *   限定 `max-width: 959.98px` 排除全屏 iPad 横屏（≥ 1024px 宽）；对 640–959px 之间的平板竖屏 / 分屏 /
 *   折叠展开态，若当前处于桌面布局且可编辑控件已聚焦，则忽略仅由软键盘弹出（`interactive-widget=resizes-content`）
 *   导致的高度缩减，防止把 `<ChatView>` 卸载换成 `<MobileShell>`、打断焦点并把键盘立刻弹回。
 */
import { useSyncExternalStore } from 'react'
import { isWebHost } from '../host/hostMedia'

export const COMPACT_WIDTH_QUERY = '(max-width: 639.98px)'
export const COMPACT_SHORT_TOUCH_QUERY =
  '(pointer: coarse) and (max-width: 959.98px) and (max-height: 500px)'
export const COMPACT_LAYOUT_QUERY = `${COMPACT_WIDTH_QUERY}, ${COMPACT_SHORT_TOUCH_QUERY}`

/** 失焦后等待软键盘收起动画落定的宽限时间（ms）：避免失焦瞬间键盘未完全收回而误切进手机布局 */
export const KEYBOARD_DISMISS_SETTLE_MS = 600

const NON_TEXT_INPUT_TYPES = new Set([
  'button',
  'checkbox',
  'color',
  'file',
  'hidden',
  'image',
  'radio',
  'range',
  'reset',
  'submit'
])

function isContentEditableElement(el: HTMLElement): boolean {
  if (el.isContentEditable) return true
  const nearest = el.closest('[contenteditable]')
  if (!nearest) return false
  const val = nearest.getAttribute('contenteditable')?.toLowerCase() ?? ''
  return val === '' || val === 'true' || val === 'plaintext-only'
}

function isEditableElement(el: Element | null): boolean {
  if (!el || !(el instanceof HTMLElement)) return false
  if (el instanceof HTMLTextAreaElement) return !el.disabled && !el.readOnly
  if (el instanceof HTMLInputElement) {
    if (el.disabled || el.readOnly) return false
    return !NON_TEXT_INPUT_TYPES.has(el.type.toLowerCase())
  }
  return isContentEditableElement(el)
}

function hasFocusedEditable(): boolean {
  if (typeof document === 'undefined') return false
  let active: Element | null = document.activeElement
  while (active && 'shadowRoot' in active && active.shadowRoot?.activeElement) {
    active = active.shadowRoot.activeElement
  }
  return isEditableElement(active)
}

const listeners = new Set<() => void>()
let current = false
let suppressedShortTouch = false
let settleTimer: ReturnType<typeof setTimeout> | null = null
let widthMql: MediaQueryList | null = null
let shortTouchMql: MediaQueryList | null = null

function clearSettleTimer(): void {
  if (settleTimer !== null) {
    clearTimeout(settleTimer)
    settleTimer = null
  }
}

function emit(): void {
  for (const listener of [...listeners]) listener()
}

function evaluateMedia(): void {
  if (!widthMql || !shortTouchMql) return
  const narrow = widthMql.matches
  const shortTouch = shortTouchMql.matches

  let next: boolean
  if (narrow) {
    clearSettleTimer()
    suppressedShortTouch = false
    next = true
  } else if (!shortTouch) {
    clearSettleTimer()
    suppressedShortTouch = false
    next = false
  } else if (current) {
    // 已在手机布局（例如手机竖屏打字时转横屏）：继续保持手机布局
    next = true
  } else if (suppressedShortTouch || hasFocusedEditable()) {
    // 桌面/平板布局下可编辑控件聚焦时仅高度缩到 ≤ 500px：视为软键盘弹出，不切手机布局
    suppressedShortTouch = true
    next = false
  } else {
    next = true
  }

  if (next !== current) {
    current = next
    emit()
  }
}

function onFocusIn(): void {
  if (hasFocusedEditable()) clearSettleTimer()
}

function onFocusOut(): void {
  if (!suppressedShortTouch || settleTimer !== null) return
  settleTimer = setTimeout(() => {
    settleTimer = null
    if (!suppressedShortTouch) return
    if (hasFocusedEditable()) return
    suppressedShortTouch = false
    evaluateMedia()
  }, KEYBOARD_DISMISS_SETTLE_MS)
}

function detach(): void {
  clearSettleTimer()
  widthMql?.removeEventListener('change', evaluateMedia)
  shortTouchMql?.removeEventListener('change', evaluateMedia)
  if (typeof document !== 'undefined') {
    document.removeEventListener('focusin', onFocusIn, true)
    document.removeEventListener('focusout', onFocusOut, true)
  }
  widthMql = null
  shortTouchMql = null
  suppressedShortTouch = false
  current = false
}

function subscribe(onChange: () => void): () => void {
  if (!isWebHost || typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return () => undefined
  }
  if (listeners.size === 0) {
    widthMql = window.matchMedia(COMPACT_WIDTH_QUERY)
    shortTouchMql = window.matchMedia(COMPACT_SHORT_TOUCH_QUERY)
    suppressedShortTouch = false
    current = widthMql.matches || shortTouchMql.matches
    widthMql.addEventListener('change', evaluateMedia)
    shortTouchMql.addEventListener('change', evaluateMedia)
    if (typeof document !== 'undefined') {
      document.addEventListener('focusin', onFocusIn, true)
      document.addEventListener('focusout', onFocusOut, true)
    }
  }
  listeners.add(onChange)
  return () => {
    listeners.delete(onChange)
    if (listeners.size === 0) detach()
  }
}

function snapshot(): boolean {
  if (!isWebHost || typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return false
  }
  if (listeners.size > 0) return current
  return (
    window.matchMedia(COMPACT_WIDTH_QUERY).matches ||
    window.matchMedia(COMPACT_SHORT_TOUCH_QUERY).matches
  )
}

export function useCompactLayout(): boolean {
  return useSyncExternalStore(subscribe, snapshot, () => false)
}
