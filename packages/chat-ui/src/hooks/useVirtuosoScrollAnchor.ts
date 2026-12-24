import { useEffect, useLayoutEffect, useRef, type RefObject } from 'react'

/**
 * 虚拟列表（`[data-virtuoso-scroller]`）里大块内容原地展开/收起时的顶边钉住。
 *
 * 像 `StepGroup` 这种展开后上万像素、收起瞬间塌回一行的块：收起会让 Virtuoso 重测单项与列表总高并做滚动补偿，
 * 浏览器原生 scroll anchoring 也会跟着挪 `scrollTop`，结果人没动却被弹到很远的对话位置。
 *
 * 用法：在触发展开/收起的状态更新**之前**调 `capture(keepVisibleAtTop)`，本 hook 会在随后那次提交的
 * `useLayoutEffect` 里把元素顶边钉回捕获时的位置（`keepVisibleAtTop = true` 时若顶边已滚出视口上沿则落回距顶 12px），
 * 并盯住随后的尺寸观察与若干帧内的虚拟列表补偿；用户一主动滚动/按键立刻松手。不在虚拟列表里时什么都不做。
 */
export function useVirtuosoScrollAnchor(
  ref: RefObject<HTMLElement | null>
): (keepVisibleAtTop: boolean) => void {
  const anchorRef = useRef<{ scroller: HTMLElement; targetTop: number } | null>(null)
  const stopActiveRef = useRef<(() => void) | null>(null)

  useEffect(() => () => stopActiveRef.current?.(), [])

  useLayoutEffect(() => {
    const anchor = anchorRef.current
    anchorRef.current = null
    if (!anchor) return

    stopActiveRef.current?.()

    const { scroller, targetTop } = anchor
    const correct = (): void => {
      const el = ref.current
      if (!el || !scroller.isConnected) return
      const nowTop = el.getBoundingClientRect().top - scroller.getBoundingClientRect().top
      const delta = nowTop - targetTop
      if (Math.abs(delta) > 0.5) scroller.scrollTop += delta
    }
    correct()

    let rafId = 0
    let framesLeft = 4
    const listeners = new AbortController()
    const el = ref.current
    const itemEl = el?.closest<HTMLElement>('[data-index]') ?? el
    const listEl = scroller.querySelector<HTMLElement>('[data-testid="virtuoso-item-list"]')
    const ro =
      typeof ResizeObserver !== 'undefined'
        ? new ResizeObserver(() => {
            correct()
          })
        : null
    if (ro) {
      if (itemEl) ro.observe(itemEl)
      if (listEl && listEl !== itemEl) ro.observe(listEl)
    }

    const stop = (): void => {
      cancelAnimationFrame(rafId)
      ro?.disconnect()
      listeners.abort()
      if (stopActiveRef.current === stop) stopActiveRef.current = null
    }
    stopActiveRef.current = stop

    for (const type of ['wheel', 'touchstart', 'pointerdown', 'keydown']) {
      scroller.addEventListener(type, stop, { passive: true, signal: listeners.signal })
    }

    const tick = (): void => {
      correct()
      framesLeft -= 1
      if (framesLeft <= 0) {
        stop()
      } else {
        rafId = requestAnimationFrame(tick)
      }
    }
    rafId = requestAnimationFrame(tick)
  })

  return (keepVisibleAtTop: boolean): void => {
    const el = ref.current
    if (!el) return
    const scroller = el.closest<HTMLElement>('[data-virtuoso-scroller]')
    if (!scroller) return
    const top = el.getBoundingClientRect().top - scroller.getBoundingClientRect().top
    anchorRef.current = {
      scroller,
      targetTop: keepVisibleAtTop ? Math.max(12, top) : top
    }
  }
}
