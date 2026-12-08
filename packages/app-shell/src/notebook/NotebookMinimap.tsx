/**
 * 笔记本右侧目录（Notion 式）—— 平时只是一列短横线：长短表示相对级别，当前章节那条加深；
 * 悬停横线列或键盘聚焦进来时，整列换成一张目录卡片，点标题跳转。
 */
import { useEffect, useRef } from 'react'
import { useTranslation } from 'react-i18next'
import { relativeLevels, type NotebookHeading } from './notebookHeadings'

/** 横线宽度（px），按相对级别取；比最后一档更深的级别沿用最后一档 */
const DASH_WIDTHS = [16, 11, 7, 5]
/** 刻度轨最多展示的短横线数量，避免长文档把右侧轨拉得过长 */
const MAX_RAIL_DASHES = 15

/** 把 child 滚到可滚动容器 box 的中间（只动 box 自己，不像 scrollIntoView 那样连带滚动祖先） */
function centerIn(box: HTMLElement, child: HTMLElement): void {
  box.scrollTop = child.offsetTop - (box.clientHeight - child.offsetHeight) / 2
}

export function NotebookMinimap({
  headings,
  activeIndex,
  onJump
}: {
  headings: NotebookHeading[]
  /** 当前章节在 headings 里的下标；-1 = 还没读到第一个标题 */
  activeIndex: number
  onJump: (line: number) => void
}): React.JSX.Element {
  const { t } = useTranslation()
  const railRef = useRef<HTMLDivElement>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const levels = relativeLevels(headings)
  const hasHierarchy = levels.some((l) => l > 0)

  const railDashes = (() => {
    const n = headings.length
    if (n <= MAX_RAIL_DASHES) {
      return headings.map((h, i) => ({
        key: `${i}-${h.line}`,
        level: levels[i],
        active: i === activeIndex
      }))
    }
    const buckets: Array<{ level: number; active: boolean }> = Array.from(
      { length: MAX_RAIL_DASHES },
      () => ({ level: Number.POSITIVE_INFINITY, active: false })
    )
    for (let i = 0; i < n; i++) {
      const b = Math.min(MAX_RAIL_DASHES - 1, Math.floor((i * MAX_RAIL_DASHES) / n))
      const bucket = buckets[b]!
      if (levels[i] < bucket.level) bucket.level = levels[i]
      if (i === activeIndex) bucket.active = true
    }
    return buckets.map((bucket, b) => ({
      key: `bucket-${b}`,
      level: bucket.level,
      active: bucket.active
    }))
  })()
  const activeDashIdx = railDashes.findIndex((d) => d.active)

  // 标题多到横线列被 max-h 截住时，让当前章节的横线留在可见范围里
  useEffect(() => {
    const rail = railRef.current
    if (!rail || activeDashIdx < 0 || rail.scrollHeight <= rail.clientHeight) return
    const dash = rail.children[activeDashIdx]
    if (dash instanceof HTMLElement) centerIn(rail, dash)
  }, [activeDashIdx, railDashes.length])

  // 卡片展开时把当前项滚到卡片中间（卡片平时只是透明，仍在排版里，此刻就能量到位置）
  const revealActive = (): void => {
    const list = listRef.current
    const item = activeIndex >= 0 ? list?.children[activeIndex] : undefined
    if (list && item instanceof HTMLElement) centerIn(list, item)
  }

  // 横线列离右缘留 mr-1：编辑器 4px 宽的滚动条就在最右侧，悬停区不能盖住它。横线列 relative —— centerIn 用的
  // offsetTop 以最近的定位祖先为准，不定位就会量到 nav 上去
  // 展开条件用 :focus-visible 而不是 focus-within：鼠标点完一项后按钮仍握着焦点，
  // focus-within 会让卡片在鼠标移开后一直开着（只读预览跳转不会把焦点交还编辑器）
  const open = 'group-hover:opacity-100 group-has-[:focus-visible]:opacity-100'
  const hiddenWhenOpen = 'group-hover:opacity-0 group-has-[:focus-visible]:opacity-0'

  return (
    <nav
      aria-label={t('notebook.outline')}
      onFocus={revealActive}
      className="group pointer-events-none absolute inset-y-0 right-0 z-10 flex items-center"
    >
      <div
        ref={railRef}
        aria-hidden
        onMouseEnter={revealActive}
        className={`pointer-events-auto relative mr-1 flex max-h-[68%] flex-col items-end gap-[7px] overflow-hidden px-2 py-3 transition-opacity duration-150 ${hiddenWhenOpen}`}
      >
        {railDashes.map((dash) => (
          <span
            key={dash.key}
            style={{ width: DASH_WIDTHS[Math.min(dash.level, DASH_WIDTHS.length - 1)] }}
            className={`block h-[2px] shrink-0 rounded-full transition-colors duration-150 ${
              dash.active ? 'bg-text-primary' : 'bg-text-tertiary/55'
            }`}
          />
        ))}
      </div>
      <div
        className={`pointer-events-none absolute right-1 top-1/2 flex max-h-[68%] w-52 -translate-y-1/2 flex-col overflow-hidden rounded-2xl border border-border-secondary/25 bg-bg-primary/65 opacity-0 shadow-[0_8px_28px_-8px_rgba(0,0,0,0.09)] backdrop-blur-2xl backdrop-saturate-150 transition-opacity duration-150 group-hover:pointer-events-auto group-has-[:focus-visible]:pointer-events-auto ${open}`}
      >
        <div
          ref={listRef}
          className="thin-scrollbar min-h-0 flex-1 space-y-0.5 overflow-y-auto px-2 py-3 [mask-image:linear-gradient(to_bottom,transparent,black_12px,black_calc(100%-12px),transparent)]"
        >
          {headings.map((h, i) => {
            const level = levels[i]
            const toneClass =
              i === activeIndex
                ? 'font-medium text-text-primary'
                : level === 0
                  ? 'text-text-secondary hover:text-text-primary'
                  : level === 1
                    ? 'text-text-secondary/80 hover:text-text-primary'
                    : 'text-text-tertiary/85 hover:text-text-primary'
            const sectionGap = hasHierarchy && i > 0 && level === 0 ? 'mt-1.5' : ''
            return (
              <button
                key={`${i}-${h.line}`}
                type="button"
                onClick={(e) => {
                  // 鼠标点完就还掉焦点（detail > 0 = 指针点击，键盘触发为 0）：只读预览不会把焦点交还编辑器，
                  // 按钮留着焦点的话，下一次按键就让它 :focus-visible、把卡片又顶开
                  if (e.detail > 0) e.currentTarget.blur()
                  onJump(h.line)
                }}
                title={h.text}
                aria-current={i === activeIndex ? 'location' : undefined}
                style={{ paddingLeft: 8 + level * 10 }}
                className={`block w-full rounded-lg py-1 pr-2 text-left text-[11.5px] leading-[1.35] transition-colors hover:bg-bg-hover/35 ${sectionGap} ${toneClass}`}
              >
                <span className="block overflow-hidden whitespace-nowrap [mask-image:linear-gradient(to_right,black_84%,transparent)]">
                  {h.text}
                </span>
              </button>
            )
          })}
        </div>
      </div>
    </nav>
  )
}
