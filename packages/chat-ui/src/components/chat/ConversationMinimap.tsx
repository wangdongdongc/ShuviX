/**
 * 对话历史用户消息定位器（仿 NotebookMinimap，Notion 式右侧刻度轨 + 极简目录卡片 + 窄屏/触屏降级）。
 *
 * 宽屏桌面态：平时在滚动条左侧排一列极细短横线（当前轮次加深，压缩前历史更淡）；悬停或按快捷键
 * （⌘/Ctrl + J）原地展开紧凑目录卡片，支持键盘上下选择与点击直达（含未加载压缩段按需拉取）。
 * 窄屏（如 Chrome 侧边栏 / 桌面窄窗）与触屏态（手机 Web）：隐藏刻度轨避免遮挡右对齐气泡，改为
 * 悬浮目录按钮；触屏弹出底部 TouchSheet，非触屏弹出浮层卡片。
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { ListTree, Loader2 } from 'lucide-react'
import { useChatDensity } from '../../host/chatHostContext'
import { useClickOutside } from '../../hooks/useClickOutside'
import { TouchSheet } from '../common/TouchSheet'
import {
  buildRailDashes,
  formatHistoryDayLabel,
  historyDayKey,
  type UserHistoryEntry
} from './userHistoryIndex'

/** 至少这么多条用户消息才显示定位器，短对话保持干净 */
export const MINIMAP_MIN_ENTRIES = 3

/** 把 child 滚到可滚动容器 box 的中间（只动 box 自己，不连带滚动祖先） */
function centerIn(box: HTMLElement, child: HTMLElement): void {
  box.scrollTop = child.offsetTop - (box.clientHeight - child.offsetHeight) / 2
}

export interface ConversationMinimapProps {
  /** 全部用户消息条目（最旧在前，已合并未加载的压缩前历史索引） */
  entries: readonly UserHistoryEntry[]
  /** 当前视口所在轮次在 `entries` 里的下标；-1 = 未定位 */
  activeIndex: number
  /** 容器是否足够宽以展示右侧刻度轨（窄屏自动降级为按钮入口） */
  wide: boolean
  /** 外部受控打开状态（快捷键 ⌘/Ctrl+J 或窄屏/触屏按钮触发） */
  open: boolean
  onOpenChange: (open: boolean) => void
  /** 正在按需拉取未加载压缩段以跳转到的目标消息 id */
  jumpingToId: string | null
  /** 宿主不支持全量压缩索引但仍有更早压缩段时，提供手动加载入口 */
  canLoadMoreCompacted: boolean
  loadingCompacted: boolean
  onLoadMoreCompacted: () => void
  /** 点击或回车跳转到某条用户消息 */
  onJump: (entry: UserHistoryEntry) => void
}

export function ConversationMinimap({
  entries,
  activeIndex,
  wide,
  open,
  onOpenChange,
  jumpingToId,
  canLoadMoreCompacted,
  loadingCompacted,
  onLoadMoreCompacted,
  onJump
}: ConversationMinimapProps): React.JSX.Element | null {
  const { t, i18n } = useTranslation()
  const touch = useChatDensity() === 'touch'
  const showRail = wide && !touch

  const [hovered, setHovered] = useState(false)
  const [cursor, setCursor] = useState(-1)
  const [now, setNow] = useState(() => Date.now())

  const containerRef = useRef<HTMLDivElement>(null)
  const railRef = useRef<HTMLDivElement>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const hoverCloseTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)

  const panelOpen = open || (showRail && hovered)
  const activeId = activeIndex >= 0 ? entries[activeIndex]?.id : undefined
  const railDashes = buildRailDashes(entries, activeIndex)
  const activeDashIdx = railDashes.findIndex((d) => d.active)

  // 刻度多到被 max-h 截住时，保持当前轮次的横线留在可见区中间
  useEffect(() => {
    const rail = railRef.current
    if (!rail || activeDashIdx < 0 || rail.scrollHeight <= rail.clientHeight) return
    const dash = rail.children[activeDashIdx]
    if (dash instanceof HTMLElement) centerIn(rail, dash)
  }, [activeDashIdx, railDashes.length, showRail])

  // 面板展开时：刷新当前日期基准并把当前项滚到卡片中间
  useEffect(() => {
    if (!panelOpen) return
    const frame = requestAnimationFrame(() => {
      setNow(Date.now())
      const list = listRef.current
      if (list && activeId) {
        const currentEl = list.querySelector<HTMLElement>(
          `[data-history-entry-id=${JSON.stringify(activeId)}]`
        )
        if (currentEl) centerIn(list, currentEl)
      }
    })
    return () => cancelAnimationFrame(frame)
  }, [panelOpen, activeId])

  useEffect(() => () => clearTimeout(hoverCloseTimer.current), [])

  const closePanel = useCallback(() => {
    setHovered(false)
    setCursor(-1)
    onOpenChange(false)
  }, [onOpenChange])

  // 面板打开（非触屏）时点击外部关闭
  useClickOutside(containerRef, closePanel, panelOpen && !touch)

  const selectEntry = useCallback(
    (entry: UserHistoryEntry) => {
      onJump(entry)
      closePanel()
    },
    [onJump, closePanel]
  )

  // 面板打开时支持 Esc 关闭与 ↑/↓/Enter 键盘选择跳转
  useEffect(() => {
    if (!panelOpen) return
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.isComposing) return
      if (e.key === 'Escape') {
        e.preventDefault()
        closePanel()
        return
      }
      if (entries.length === 0) return
      if (e.key === 'ArrowDown' && !e.altKey && !e.metaKey && !e.ctrlKey) {
        e.preventDefault()
        setCursor((prev) => (prev < 0 ? 0 : Math.min(prev + 1, entries.length - 1)))
      } else if (e.key === 'ArrowUp' && !e.altKey && !e.metaKey && !e.ctrlKey) {
        e.preventDefault()
        setCursor((prev) => (prev < 0 ? entries.length - 1 : Math.max(prev - 1, 0)))
      } else if (e.key === 'Enter' && !e.altKey && !e.metaKey && !e.ctrlKey) {
        const target =
          cursor >= 0 && cursor < entries.length ? entries[cursor] : entries[entries.length - 1]
        if (target) {
          e.preventDefault()
          selectEntry(target)
        }
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [panelOpen, entries, cursor, selectEntry, closePanel])

  const handleMouseEnter = useCallback(() => {
    clearTimeout(hoverCloseTimer.current)
    setHovered(true)
  }, [])

  const handleMouseLeave = useCallback(() => {
    if (open) return
    clearTimeout(hoverCloseTimer.current)
    hoverCloseTimer.current = setTimeout(() => {
      setHovered(false)
      setCursor(-1)
    }, 120)
  }, [open])

  // 键盘移动光标时保持选中项在列表可见区内
  useEffect(() => {
    if (cursor < 0) return
    const list = listRef.current
    const target = entries[cursor]
    if (!list || !target) return
    const el = list.querySelector<HTMLElement>(
      `[data-history-entry-id=${JSON.stringify(target.id)}]`
    )
    el?.scrollIntoView({ block: 'nearest' })
  }, [cursor, entries])

  if (entries.length < MINIMAP_MIN_ENTRIES) return null

  // 最后一条压缩前历史消息的下标：在其下方画一条与正文一致的压缩边界分隔线
  let lastCompactedIdx = -1
  for (let i = entries.length - 1; i >= 0; i--) {
    if (entries[i]!.compacted) {
      lastCompactedIdx = i
      break
    }
  }

  const renderPanelContent = (isTouchSheet: boolean): React.JSX.Element => {
    const todayKey = historyDayKey(now)
    const showDayAnchors = entries.some((entry) => {
      const key = historyDayKey(entry.createdAt)
      return key !== null && key !== todayKey
    })
    let prevDayKey: string | null = null
    return (
      <div
        ref={listRef}
        data-user-history-list=""
        onMouseMove={cursor >= 0 ? () => setCursor(-1) : undefined}
        className={`thin-scrollbar min-h-0 flex-1 space-y-0.5 overflow-y-auto ${
          isTouchSheet
            ? 'px-2 py-1.5'
            : 'px-2 py-3 [mask-image:linear-gradient(to_bottom,transparent,black_12px,black_calc(100%-12px),transparent)]'
        }`}
      >
        {canLoadMoreCompacted && (
          <button
            type="button"
            disabled={loadingCompacted}
            onClick={onLoadMoreCompacted}
            className="mb-1 flex w-full items-center justify-center gap-1.5 rounded-md border border-dashed border-border-secondary/70 py-1 text-[11px] text-text-tertiary transition-colors hover:bg-bg-hover hover:text-text-secondary disabled:opacity-60"
          >
            {loadingCompacted && <Loader2 size={11} className="animate-spin" />}
            <span>{t('chat.userHistoryLoadOlder')}</span>
          </button>
        )}

        {entries.map((entry, idx) => {
          const isCurrent = entry.id === activeId
          const isFocused = idx === cursor
          const isJumping = jumpingToId === entry.id
          const dayKey = showDayAnchors ? historyDayKey(entry.createdAt) : null
          const showDayAnchor = dayKey !== null && dayKey !== prevDayKey
          if (dayKey !== null) prevDayKey = dayKey
          const preview =
            entry.text ||
            (entry.imageCount > 1
              ? t('chat.userHistoryImages', { count: entry.imageCount })
              : t('chat.userHistoryImage'))
          return (
            <div key={entry.id}>
              {showDayAnchor && (
                <div
                  data-history-day-anchor={dayKey}
                  className={`flex select-none items-center gap-2 px-2 pb-0.5 text-[10px] font-medium tracking-wide text-text-tertiary/60 ${
                    idx === 0 ? '' : idx - 1 === lastCompactedIdx ? 'mt-1' : 'mt-2'
                  }`}
                >
                  <span>
                    {formatHistoryDayLabel(entry.createdAt, now, {
                      today: t('library.today'),
                      yesterday: t('library.yesterday'),
                      locale: i18n.language
                    })}
                  </span>
                  <span className="h-px flex-1 bg-border-secondary/35" />
                </div>
              )}
              <button
                type="button"
                data-history-entry-id={entry.id}
                data-history-compacted={entry.compacted ? '' : undefined}
                aria-current={isCurrent ? 'location' : undefined}
                title={preview}
                onClick={(e) => {
                  if (e.detail > 0) e.currentTarget.blur()
                  selectEntry(entry)
                }}
                className={`flex w-full items-center gap-1.5 rounded-lg text-left transition-colors ${
                  isTouchSheet
                    ? 'px-3 py-2 text-[13px] leading-[1.35]'
                    : 'px-2 py-1 text-[11.5px] leading-[1.35]'
                } ${isFocused ? 'bg-bg-hover/50' : 'hover:bg-bg-hover/35'} ${
                  isCurrent
                    ? entry.compacted
                      ? 'font-medium text-text-secondary'
                      : 'font-medium text-text-primary'
                    : entry.compacted
                      ? 'text-text-tertiary/65 hover:text-text-secondary'
                      : 'text-text-secondary/85 hover:text-text-primary'
                }`}
              >
                <span
                  className={
                    isTouchSheet
                      ? 'min-w-0 flex-1 truncate'
                      : 'min-w-0 flex-1 overflow-hidden whitespace-nowrap [mask-image:linear-gradient(to_right,black_84%,transparent)]'
                  }
                >
                  {preview}
                </span>
                {isJumping && (
                  <Loader2 size={11} className="shrink-0 animate-spin text-accent" aria-hidden />
                )}
              </button>
              {idx === lastCompactedIdx && (
                <div
                  data-history-compaction-divider=""
                  className="my-1.5 flex select-none items-center gap-2 px-2 text-[10px] text-text-tertiary/55"
                >
                  <span>{t('compact.dividerLabel')}</span>
                  <span className="h-px flex-1 bg-border-secondary/35" />
                </div>
              )}
            </div>
          )
        })}
      </div>
    )
  }

  // 触屏态：底部右侧小圆钮 + TouchSheet 抽屉
  if (touch) {
    return (
      <>
        <button
          type="button"
          data-user-history-trigger=""
          aria-label={t('chat.userHistoryOutline')}
          title={t('chat.userHistoryOutline')}
          onClick={() => onOpenChange(true)}
          style={{
            bottom: 'calc(var(--chat-input-h, 0px) + 4px)',
            right: 'calc(var(--chat-scrollbar-w, 0px) + 12px)'
          }}
          className="absolute flex h-8 w-8 items-center justify-center rounded-full border border-border-secondary/60 bg-bg-primary/85 text-text-secondary shadow-md backdrop-blur-md active:bg-bg-hover"
        >
          <ListTree size={15} />
        </button>
        {open && (
          <TouchSheet name="user-history" onClose={closePanel} title={t('chat.userHistoryOutline')}>
            {renderPanelContent(true)}
          </TouchSheet>
        )}
      </>
    )
  }

  // 非触屏态（宽屏显示右侧刻度轨，窄屏显示悬浮触发按钮；共享浮层卡片）
  return (
    <div
      ref={containerRef}
      onMouseEnter={showRail ? handleMouseEnter : undefined}
      onMouseLeave={showRail ? handleMouseLeave : undefined}
      style={{
        right: 'calc(var(--chat-scrollbar-w, 0px) + 4px)'
      }}
      className={
        showRail
          ? 'pointer-events-none absolute inset-y-0 z-10 flex items-center'
          : 'pointer-events-none absolute inset-y-0 z-10'
      }
    >
      {showRail ? (
        <nav
          ref={railRef}
          aria-label={t('chat.userHistoryOutline')}
          data-user-history-rail=""
          className={`pointer-events-auto relative flex max-h-[68%] flex-col items-end gap-[7px] overflow-hidden px-2 py-3 transition-opacity duration-150 ${
            panelOpen ? 'opacity-0' : 'opacity-100'
          }`}
        >
          {railDashes.map((dash) => (
            <span
              key={dash.key}
              data-history-dash=""
              data-history-dash-active={dash.active ? '' : undefined}
              style={{ width: dash.active ? 16 : dash.compacted ? 7 : 10 }}
              className={`block h-[2px] shrink-0 rounded-full transition-[width,background-color] duration-150 ${
                dash.active
                  ? 'bg-text-primary'
                  : dash.compacted
                    ? 'bg-text-tertiary/30'
                    : 'bg-text-tertiary/55'
              }`}
            />
          ))}
        </nav>
      ) : (
        <button
          type="button"
          data-user-history-trigger=""
          aria-label={t('chat.userHistoryOutline')}
          title={t('chat.userHistoryOutline')}
          aria-expanded={panelOpen}
          onClick={() => onOpenChange(!open)}
          style={{
            bottom: 'calc(var(--chat-input-h, 0px) + 4px)',
            right: '8px'
          }}
          className="pointer-events-auto absolute flex h-7 w-7 items-center justify-center rounded-full border border-border-secondary/40 bg-bg-primary/75 text-text-secondary shadow-sm backdrop-blur-md transition-colors hover:bg-bg-hover/60 hover:text-text-primary"
        >
          <ListTree size={14} />
        </button>
      )}

      {panelOpen && (
        <div
          role="dialog"
          aria-label={t('chat.userHistoryOutline')}
          data-user-history-panel=""
          style={
            showRail ? undefined : { bottom: 'calc(var(--chat-input-h, 0px) + 38px)', right: '8px' }
          }
          className={`pointer-events-auto absolute flex max-h-[68%] w-52 flex-col overflow-hidden rounded-2xl border border-border-secondary/25 bg-bg-primary/65 shadow-[0_8px_28px_-8px_rgba(0,0,0,0.09)] backdrop-blur-2xl backdrop-saturate-150 ${
            showRail ? 'right-0 top-1/2 -translate-y-1/2' : ''
          }`}
        >
          {renderPanelContent(false)}
        </div>
      )}
    </div>
  )
}
