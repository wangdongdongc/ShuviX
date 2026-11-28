/**
 * 对话历史用户消息定位器（仿 NotebookMinimap，Notion 式右侧刻度轨 + 展开目录卡片 + 窄屏/触屏降级）。
 *
 * 宽屏桌面态：平时在滚动条左侧排一列极细短横线（当前轮次加深，压缩前历史更淡）；悬停或按快捷键
 * （⌘/Ctrl + J）原地展开目录卡片，支持关键词筛选、键盘上下选择与点击直达（含未加载压缩段按需拉取）。
 * 窄屏（如 Chrome 侧边栏 / 桌面窄窗）与触屏态（手机 Web）：隐藏刻度轨避免遮挡右对齐气泡，改为
 * 悬浮目录按钮；触屏弹出底部 TouchSheet，非触屏弹出浮层卡片。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Image as ImageIcon, ListTree, Loader2, Search, X } from 'lucide-react'
import { useChatDensity } from '../../host/chatHostContext'
import { useClickOutside } from '../../hooks/useClickOutside'
import { TouchSheet } from '../common/TouchSheet'
import { filterUserHistoryEntries, type UserHistoryEntry } from './userHistoryIndex'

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
  /** 外部受控打开状态（快捷键 ⌘/Ctrl+J 触发） */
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
  const { t } = useTranslation()
  const touch = useChatDensity() === 'touch'
  const showRail = wide && !touch

  const [hovered, setHovered] = useState(false)
  const [query, setQuery] = useState('')
  const [cursor, setCursor] = useState(-1)

  const containerRef = useRef<HTMLDivElement>(null)
  const railRef = useRef<HTMLDivElement>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const searchInputRef = useRef<HTMLInputElement>(null)
  const hoverCloseTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)

  const panelOpen = open || (showRail && hovered)

  const filtered = useMemo(() => filterUserHistoryEntries(entries, query), [entries, query])

  const activeId = activeIndex >= 0 ? entries[activeIndex]?.id : undefined

  // 刻度多到被 max-h 截住时，保持当前轮次的横线留在可见区中间
  useEffect(() => {
    const rail = railRef.current
    if (!rail || activeIndex < 0 || rail.scrollHeight <= rail.clientHeight) return
    const dash = rail.children[activeIndex]
    if (dash instanceof HTMLElement) centerIn(rail, dash)
  }, [activeIndex, entries.length, showRail])

  // 面板展开时：把当前项滚到卡片中间；受控打开（快捷键/按钮）时自动聚焦搜索框
  useEffect(() => {
    if (!panelOpen) return
    const frame = requestAnimationFrame(() => {
      const list = listRef.current
      if (list && activeId) {
        const currentEl = list.querySelector<HTMLElement>(
          `[data-history-entry-id=${JSON.stringify(activeId)}]`
        )
        if (currentEl) centerIn(list, currentEl)
      }
      if (open) searchInputRef.current?.focus()
    })
    return () => cancelAnimationFrame(frame)
  }, [panelOpen, open, activeId])

  useEffect(() => () => clearTimeout(hoverCloseTimer.current), [])

  const closePanel = useCallback(() => {
    setHovered(false)
    setQuery('')
    setCursor(-1)
    onOpenChange(false)
  }, [onOpenChange])

  // 面板打开（非触屏，含悬停输入搜索词后）时点击外部关闭
  useClickOutside(containerRef, closePanel, panelOpen && !touch)

  // 面板打开时任意焦点下按 Esc 关闭（包括悬停打开未聚焦搜索框、或焦点在列表项上时）
  useEffect(() => {
    if (!panelOpen) return
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') {
        e.preventDefault()
        closePanel()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [panelOpen, closePanel])

  const handleMouseEnter = useCallback(() => {
    clearTimeout(hoverCloseTimer.current)
    setHovered(true)
  }, [])

  const handleMouseLeave = useCallback(() => {
    // 若用户正在卡片内输入搜索词或由快捷键主动打开，移开鼠标不强行关闭
    if (open || query.length > 0) return
    clearTimeout(hoverCloseTimer.current)
    hoverCloseTimer.current = setTimeout(() => {
      setHovered(false)
      setCursor(-1)
    }, 120)
  }, [open, query.length])

  const selectEntry = useCallback(
    (entry: UserHistoryEntry) => {
      onJump(entry)
      closePanel()
    },
    [onJump, closePanel]
  )

  const handleSearchKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLInputElement>) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        closePanel()
        return
      }
      if (filtered.length === 0) return
      if (e.key === 'ArrowDown') {
        e.preventDefault()
        setCursor((prev) => (prev < 0 ? 0 : Math.min(prev + 1, filtered.length - 1)))
      } else if (e.key === 'ArrowUp') {
        e.preventDefault()
        setCursor((prev) => (prev < 0 ? filtered.length - 1 : Math.max(prev - 1, 0)))
      } else if (e.key === 'Enter') {
        e.preventDefault()
        const target =
          cursor >= 0 && cursor < filtered.length ? filtered[cursor] : filtered[filtered.length - 1]
        if (target) selectEntry(target)
      }
    },
    [filtered, cursor, selectEntry, closePanel]
  )

  // 键盘移动光标时保持选中项在列表可见区内
  useEffect(() => {
    if (cursor < 0) return
    const list = listRef.current
    const target = filtered[cursor]
    if (!list || !target) return
    const el = list.querySelector<HTMLElement>(
      `[data-history-entry-id=${JSON.stringify(target.id)}]`
    )
    el?.scrollIntoView({ block: 'nearest' })
  }, [cursor, filtered])

  if (entries.length < MINIMAP_MIN_ENTRIES) return null

  const renderPanelContent = (isTouchSheet: boolean): React.JSX.Element => (
    <div className="flex min-h-0 flex-1 flex-col">
      {/* 顶部筛选栏 */}
      <div
        className={`flex items-center gap-1.5 border-b border-border-secondary/60 ${
          isTouchSheet ? 'px-4 py-2.5' : 'px-2.5 py-1.5'
        }`}
      >
        <Search size={13} className="shrink-0 text-text-tertiary" aria-hidden />
        <input
          ref={searchInputRef}
          type="text"
          value={query}
          onChange={(e) => {
            setQuery(e.target.value)
            setCursor(0)
          }}
          onKeyDown={handleSearchKeyDown}
          placeholder={t('chat.userHistorySearchPlaceholder')}
          aria-label={t('chat.userHistorySearchPlaceholder')}
          data-user-history-search=""
          className="min-w-0 flex-1 bg-transparent text-[12px] text-text-primary placeholder:text-text-tertiary focus:outline-none"
        />
        {query ? (
          <button
            type="button"
            onClick={() => {
              setQuery('')
              setCursor(-1)
              searchInputRef.current?.focus()
            }}
            aria-label={t('common.clear')}
            className="rounded p-0.5 text-text-tertiary hover:bg-bg-hover hover:text-text-secondary"
          >
            <X size={12} />
          </button>
        ) : null}
        <span className="shrink-0 text-[11px] tabular-nums text-text-tertiary">
          {query ? `${filtered.length}/${entries.length}` : entries.length}
        </span>
      </div>

      {/* 列表体 */}
      <div
        ref={listRef}
        data-user-history-list=""
        className={`thin-scrollbar min-h-0 flex-1 overflow-y-auto ${
          isTouchSheet ? 'px-2 py-1.5' : 'p-1.5'
        }`}
      >
        {canLoadMoreCompacted && !query && (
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

        {filtered.length === 0 ? (
          <div className="py-6 text-center text-[12px] text-text-tertiary">
            {t('chat.userHistoryNoMatch')}
          </div>
        ) : (
          filtered.map((entry, idx) => {
            const isCurrent = entry.id === activeId
            const isFocused = idx === cursor
            const isJumping = jumpingToId === entry.id
            const preview =
              entry.text ||
              (entry.imageCount > 1
                ? t('chat.userHistoryImages', { count: entry.imageCount })
                : t('chat.userHistoryImage'))
            return (
              <button
                key={entry.id}
                type="button"
                data-history-entry-id={entry.id}
                data-history-compacted={entry.compacted ? '' : undefined}
                aria-current={isCurrent ? 'location' : undefined}
                title={preview}
                onClick={(e) => {
                  if (e.detail > 0) e.currentTarget.blur()
                  selectEntry(entry)
                }}
                onMouseEnter={() => setCursor(idx)}
                className={`flex w-full items-center gap-2 rounded-md text-left transition-colors ${
                  isTouchSheet ? 'px-2.5 py-2 text-[13px]' : 'px-2 py-1.5 text-[12px]'
                } leading-[1.35] ${
                  isFocused ? 'bg-bg-hover' : isCurrent ? 'bg-bg-hover/60' : 'hover:bg-bg-hover'
                } ${
                  isCurrent
                    ? 'font-medium text-text-primary'
                    : entry.compacted
                      ? 'text-text-tertiary hover:text-text-secondary'
                      : 'text-text-secondary hover:text-text-primary'
                }`}
              >
                <span className="w-6 shrink-0 text-right text-[10px] tabular-nums text-text-tertiary/80">
                  #{entry.ordinal}
                </span>
                <span className="min-w-0 flex-1 truncate">{preview}</span>
                {entry.imageCount > 0 && entry.text && (
                  <ImageIcon size={11} className="shrink-0 text-text-tertiary/80" aria-hidden />
                )}
                {isJumping && (
                  <Loader2 size={11} className="shrink-0 animate-spin text-accent" aria-hidden />
                )}
              </button>
            )
          })
        )}
      </div>
    </div>
  )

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
            panelOpen ? 'opacity-0 pointer-events-none' : 'opacity-100'
          }`}
        >
          {entries.map((entry, i) => {
            const isCurrent = i === activeIndex
            return (
              <span
                key={entry.id}
                data-history-dash-active={isCurrent ? '' : undefined}
                style={{ width: isCurrent ? 16 : entry.compacted ? 7 : 10 }}
                className={`block h-[2px] shrink-0 rounded-full transition-[width,background-color] duration-150 ${
                  isCurrent
                    ? 'bg-text-primary'
                    : entry.compacted
                      ? 'bg-text-tertiary/30'
                      : 'bg-text-tertiary/55'
                }`}
              />
            )
          })}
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
          className="pointer-events-auto absolute flex h-7 w-7 items-center justify-center rounded-full border border-border-secondary/60 bg-bg-primary/80 text-text-secondary shadow-md backdrop-blur-md transition-colors hover:bg-bg-hover hover:text-text-primary"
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
          className={`pointer-events-auto absolute flex max-h-[68%] w-72 flex-col overflow-hidden rounded-xl border border-border-secondary bg-bg-primary shadow-xl ${
            showRail ? 'right-1 top-1/2 -translate-y-1/2' : ''
          }`}
        >
          {renderPanelContent(false)}
        </div>
      )}
    </div>
  )
}
