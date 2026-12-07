/**
 * 输入能力与响应式断点感知（统一设计语言的极薄设备能力层）。
 *
 * 不按「桌面 vs 远程」分叉，而是直接看浏览器的物理输入能力与视口宽度：
 * - `useCoarsePointer`：手指 / 粗指针设备（iPad、手机等），用于软键盘回车行为、长按菜单等；
 * - `useNoHover`：无悬停设备，用于自动关闭依赖 hover 唤醒的专注模式淡化；
 * - `useDrawerSidebar`：视口较窄（< 960px，如 iPad 竖屏、分屏、桌面窄窗），侧栏改为带遮罩的浮层抽屉；
 * - `useOverlaySessionPanel`：视口不足以并排三栏（< 1120px，如 iPad 竖屏与 11" 横屏开侧栏），会话面板改为右侧浮层；
 * - `useVisualViewportHeight`：在 web 端把 `window.visualViewport.height` 同步到 `--app-viewport-h`，
 *   防止 iPadOS / iOS 软键盘弹起时把顶栏与输入卡片顶出视野。
 */
import { useCallback, useEffect, useSyncExternalStore } from 'react'
import { isWebHost } from '../host/hostMedia'

export const DRAWER_SIDEBAR_QUERY = '(max-width: 959.98px)'
export const OVERLAY_SESSION_PANEL_QUERY = '(max-width: 1119.98px)'
export const COARSE_POINTER_QUERY = '(pointer: coarse)'
export const NO_HOVER_QUERY = '(hover: none)'

function useMediaQuery(query: string): boolean {
  const subscribe = useCallback(
    (onChange: () => void) => {
      if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
        return () => undefined
      }
      const mq = window.matchMedia(query)
      mq.addEventListener('change', onChange)
      return () => mq.removeEventListener('change', onChange)
    },
    [query]
  )
  const getSnapshot = useCallback(
    () =>
      typeof window !== 'undefined' && typeof window.matchMedia === 'function'
        ? window.matchMedia(query).matches
        : false,
    [query]
  )
  return useSyncExternalStore(subscribe, getSnapshot, () => false)
}

/** 视口较窄（iPad 竖屏 / 分屏 / 桌面窄窗）：侧栏改为浮层抽屉 */
export function useDrawerSidebar(): boolean {
  return useMediaQuery(DRAWER_SIDEBAR_QUERY)
}

/** 视口不足以并排容纳会话面板：会话面板改为右侧浮层 */
export function useOverlaySessionPanel(): boolean {
  return useMediaQuery(OVERLAY_SESSION_PANEL_QUERY)
}

/** 粗指针（纯触屏设备，无外接鼠标/触控板） */
export function useCoarsePointer(): boolean {
  return useMediaQuery(COARSE_POINTER_QUERY)
}

/** 无悬停能力（纯触屏） */
export function useNoHover(): boolean {
  return useMediaQuery(NO_HOVER_QUERY)
}

/**
 * 同步 iPadOS / iOS Safari 软键盘弹出时的可见视口高度到 `--app-viewport-h`。
 * 仅在浏览器 web 宿主生效；桌面 Electron 窗口不干预。
 */
export function useVisualViewportHeight(): void {
  useEffect(() => {
    if (!isWebHost || typeof window === 'undefined') return
    const vv = window.visualViewport
    if (!vv) return
    const root = document.documentElement

    const sync = (): void => {
      // 软键盘收起时（vv.height 近似 innerHeight）清空变量，回归 CSS 100dvh / 100%
      const keyboardLikelyOpen = window.innerHeight - vv.height > 80
      if (keyboardLikelyOpen) {
        root.style.setProperty('--app-viewport-h', `${Math.round(vv.height)}px`)
        // 阻止 iOS / iPadOS Safari 聚焦输入框时把页面整体往上滚走（顶栏滚出视口）
        if (window.scrollY !== 0 || vv.offsetTop !== 0) window.scrollTo(0, 0)
      } else {
        root.style.removeProperty('--app-viewport-h')
      }
    }

    sync()
    vv.addEventListener('resize', sync)
    vv.addEventListener('scroll', sync)
    return () => {
      vv.removeEventListener('resize', sync)
      vv.removeEventListener('scroll', sync)
      root.style.removeProperty('--app-viewport-h')
    }
  }, [])
}
