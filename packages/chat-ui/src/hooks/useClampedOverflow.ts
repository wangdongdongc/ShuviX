import { useLayoutEffect, useState, type RefObject } from 'react'

/** 仅在折叠时测量，展开时保留上次结果，让收起按钮继续可用。 */
export function useClampedOverflow(
  ref: RefObject<HTMLElement | null>,
  text: string,
  clamped: boolean
): boolean {
  const [overflowing, setOverflowing] = useState(false)

  useLayoutEffect(() => {
    const el = ref.current
    if (!el || !clamped) return
    const measure = (): void => setOverflowing(el.scrollHeight > el.clientHeight + 1)
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    return () => observer.disconnect()
  }, [ref, text, clamped])

  return overflowing
}
