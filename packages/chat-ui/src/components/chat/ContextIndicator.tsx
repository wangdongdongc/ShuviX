import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useTranslation } from 'react-i18next'
import { Loader2, Minimize2, RefreshCw } from 'lucide-react'
import type {
  SessionContextStatus,
  SystemPromptSectionDiff
} from '@shuvix/chat-protocol/contextStatus'
import type { SystemPromptSectionKey } from '@shuvix/chat-protocol/systemPromptStatus'
import { getHostApi } from '../../api/chatApi'
import { selectIsStreaming, selectSessionRun, useChatStore } from '../../stores/chatStore'
import { useChatDensity } from '../../host/chatHostContext'
import { SystemPromptDiffDialog } from './SystemPromptDiffDialog'

const CTX_RING_R = 6
const CTX_RING_C = 2 * Math.PI * CTX_RING_R

/** 紧凑 token 数字格式化：`640` / `12.4k` / `200k` / `1.2M` */
export function formatCompactTokens(tokens: number): string {
  const n = Math.max(0, Math.round(tokens))
  if (n < 1000) return String(n)
  if (n < 1_000_000) {
    const k = n / 1000
    const formatted = k >= 100 ? Math.round(k).toString() : k.toFixed(1).replace(/\.0$/, '')
    return `${formatted}k`
  }
  const m = n / 1_000_000
  return `${m.toFixed(1).replace(/\.0$/, '')}M`
}

interface BreakdownSegment {
  key: 'systemPrompt' | 'tools' | 'messages' | 'toolResults'
  label: string
  tokens: number
  color: string
}

export interface ContextIndicatorProps {
  sessionId: string | null
  /** 会话尚未建存储或精简宿主无 `agent.contextStatus` 时的兜底窗口上限 */
  fallbackMaxContextTokens: number
  /** 会话尚未建存储或精简宿主无 `agent.contextStatus` 时的兜底已用量 */
  fallbackUsedContextTokens: number | null
  /** 当前模型标识（切换模型后触发一次只读刷新） */
  modelKey?: string
  /** 移动端单行胶囊上方的轻浮状态条样式：展示小进度环 + 百分比 */
  subtle?: boolean
}

/**
 * 统一的上下文入口与磨砂详情浮窗（合并原上下文用量环与 `SystemPromptIndicator`）。
 *
 * - 入口：小进度环 + 紧凑百分比（触屏仅留环），系统提示词来源变更时右上角附带柔和提示点。
 * - 浮窗（Portal 到 `document.body`）：容量总览与自动压缩刻度线 → 4 类堆叠构成与缓存命中率 →
 *   冻结的系统提示词来源清单与变更标记 → 一键压缩上下文 / 重建提示词。
 */
export function ContextIndicator({
  sessionId,
  fallbackMaxContextTokens,
  fallbackUsedContextTokens,
  modelKey,
  subtle = false
}: ContextIndicatorProps): React.JSX.Element | null {
  const { t } = useTranslation()
  const touch = useChatDensity() === 'touch'
  const host = getHostApi()
  const queryContext = host?.agent.contextStatus
  const queryPromptDiff = host?.agent.systemPromptDiff
  const rebuildPrompt = host?.agent.rebuildSystemPrompt
  const compactAgent = host?.agent.compact

  const isStreaming = useChatStore(selectIsStreaming)
  const isCompacting = useChatStore((s) => !!selectSessionRun(s).compacting)
  const agentCreated = useChatStore((state) =>
    sessionId ? !!state.sessionAgentCreated[sessionId] : false
  )

  const [status, setStatus] = useState<{ sessionId: string; value: SessionContextStatus } | null>(
    null
  )
  const [openFor, setOpenFor] = useState<string | null>(null)
  const open = openFor !== null && openFor === sessionId
  const [popoverPos, setPopoverPos] = useState<{ bottom: number; right: number } | null>(null)

  const [rebuildingFor, setRebuildingFor] = useState<string | null>(null)
  const [rebuildBusyFor, setRebuildBusyFor] = useState<string | null>(null)
  const [compactingFor, setCompactingFor] = useState<string | null>(null)
  const [compactNotice, setCompactNotice] = useState<{ sessionId: string; text: string } | null>(
    null
  )
  const [diffDialog, setDiffDialog] = useState<{
    sessionId: string
    label: string
    loading: boolean
    error: boolean
    data: SystemPromptSectionDiff | null
  } | null>(null)

  const triggerRef = useRef<HTMLButtonElement>(null)
  const popoverRef = useRef<HTMLDivElement>(null)
  const requestRef = useRef(0)
  const diffRequestRef = useRef(0)
  const currentRef = useRef(sessionId)
  const streamingRef = useRef(isStreaming)

  useEffect(() => {
    currentRef.current = sessionId
  }, [sessionId])
  useEffect(() => {
    streamingRef.current = isStreaming
  }, [isStreaming])

  const refresh = useCallback(() => {
    if (!sessionId || !queryContext) return
    const request = ++requestRef.current
    queryContext(sessionId)
      .then((value) => {
        if (requestRef.current !== request) return
        setStatus({ sessionId, value })
        setRebuildBusyFor((cur) => (cur === sessionId ? null : cur))
      })
      .catch(() => {
        if (requestRef.current === request) setStatus(null)
      })
  }, [sessionId, queryContext])

  // 换会话、一轮跑完、压缩结束、agent 建好/关停、模型变化时刷新
  useEffect(() => {
    if (!isStreaming) refresh()
  }, [refresh, isStreaming, isCompacting, agentCreated, modelKey])

  // 窗口重获焦点 / 页面重新可见时刷新（例如在外部编辑器改了 CLAUDE.md）
  useEffect(() => {
    const onFocus = (): void => {
      if (!streamingRef.current) refresh()
    }
    const onVisible = (): void => {
      if (document.visibilityState === 'visible' && !streamingRef.current) refresh()
    }
    window.addEventListener('focus', onFocus)
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      window.removeEventListener('focus', onFocus)
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [refresh])

  // 计算 Portal 浮窗位置
  useLayoutEffect(() => {
    if (!open) {
      setPopoverPos(null)
      return
    }
    const update = (): void => {
      const rect = triggerRef.current?.getBoundingClientRect()
      if (!rect) return
      const panelWidth = Math.min(332, window.innerWidth - 16)
      const maxRight = Math.max(8, window.innerWidth - panelWidth - 8)
      setPopoverPos({
        bottom: Math.max(8, window.innerHeight - rect.top + 8),
        right: Math.min(Math.max(8, window.innerWidth - rect.right), maxRight)
      })
    }
    update()
    window.addEventListener('resize', update)
    window.addEventListener('scroll', update, true)
    return () => {
      window.removeEventListener('resize', update)
      window.removeEventListener('scroll', update, true)
    }
  }, [open])

  // 点外部 / Esc 收起
  useEffect(() => {
    if (!open) return
    const onPointer = (event: PointerEvent): void => {
      const target = event.target as Node
      if (triggerRef.current?.contains(target) || popoverRef.current?.contains(target)) return
      setOpenFor(null)
    }
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') setOpenFor(null)
    }
    document.addEventListener('pointerdown', onPointer)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('pointerdown', onPointer)
      document.removeEventListener('keydown', onKey)
    }
  }, [open])

  const data = status?.sessionId === sessionId ? status.value : null
  const contextWindow =
    data && data.contextWindow > 0 ? data.contextWindow : fallbackMaxContextTokens
  const usedTokens =
    data !== null && (data.usedTokens > 0 || data.promptFrozen)
      ? data.usedTokens
      : (fallbackUsedContextTokens ?? 0)
  const hasAnyUsed =
    data !== null ? data.usedTokens > 0 || data.promptFrozen : fallbackUsedContextTokens !== null

  const staleSections = data?.systemPrompt.stale ?? []
  const hasStale = staleSections.length > 0

  if (contextWindow <= 0 && !hasAnyUsed && !hasStale) return null

  const fraction = contextWindow > 0 ? Math.min(usedTokens / contextWindow, 1) : null
  const pct = fraction !== null ? Math.round(fraction * 100) : null
  const ringColor =
    fraction !== null && fraction >= 0.9
      ? 'text-error'
      : fraction !== null && fraction >= 0.75
        ? 'text-warning'
        : 'text-text-secondary group-hover/ctx:text-text-primary'

  const ariaLabel =
    contextWindow > 0
      ? t('input.contextUsage', {
          used: usedTokens.toLocaleString(),
          max: contextWindow.toLocaleString()
        })
      : t('input.contextUsageUnknownMax', { used: usedTokens.toLocaleString() })

  const autoCompactThreshold = data?.autoCompactThreshold ?? null
  const thresholdPct =
    autoCompactThreshold !== null && contextWindow > 0
      ? Math.min(100, (autoCompactThreshold / contextWindow) * 100)
      : null
  const remainingToCompact =
    autoCompactThreshold !== null ? Math.max(0, autoCompactThreshold - usedTokens) : null

  const breakdownSegments: BreakdownSegment[] = data
    ? [
        {
          key: 'systemPrompt',
          label: t('context.breakdown.systemPrompt'),
          tokens: data.breakdown.systemPrompt,
          color: 'color-mix(in srgb, var(--viz-1) 75%, transparent)'
        },
        {
          key: 'tools',
          label:
            data.toolCount > 0
              ? t('context.breakdown.toolsWithCount', { count: data.toolCount })
              : t('context.breakdown.tools'),
          tokens: data.breakdown.tools,
          color: 'color-mix(in srgb, var(--viz-4) 75%, transparent)'
        },
        {
          key: 'messages',
          label: t('context.breakdown.messages'),
          tokens: data.breakdown.messages,
          color: 'color-mix(in srgb, var(--viz-5) 75%, transparent)'
        },
        {
          key: 'toolResults',
          label: t('context.breakdown.toolResults'),
          tokens: data.breakdown.toolResults,
          color: 'color-mix(in srgb, var(--viz-2) 75%, transparent)'
        }
      ]
    : []

  const barDenom = contextWindow > 0 ? contextWindow : Math.max(usedTokens, 1)
  const hasBreakdown =
    data !== null &&
    data.breakdown.systemPrompt +
      data.breakdown.tools +
      data.breakdown.messages +
      data.breakdown.toolResults >
      0

  const rebuilding = rebuildingFor === sessionId
  const rebuildBusy = rebuildBusyFor === sessionId || isStreaming
  const compacting = compactingFor === sessionId || isCompacting
  const shownCompactNotice = compactNotice?.sessionId === sessionId ? compactNotice.text : null

  const handleToggle = (): void => {
    if (!sessionId) return
    const nextOpen = !open
    setOpenFor(nextOpen ? sessionId : null)
    if (nextOpen) {
      setCompactNotice(null)
      if (!isStreaming) refresh()
    }
  }

  const handleRebuild = async (): Promise<void> => {
    if (!sessionId || !rebuildPrompt) return
    const target = sessionId
    setRebuildingFor(target)
    setRebuildBusyFor(null)
    let busyNow = false
    try {
      busyNow = !(await rebuildPrompt(target)).success
    } catch {
      // ignore; refresh below reflects real state
    }
    setRebuildingFor((cur) => (cur === target ? null : cur))
    if (currentRef.current !== target) return
    if (busyNow) {
      setRebuildBusyFor(target)
      return
    }
    setOpenFor(null)
    setDiffDialog((cur) => (cur?.sessionId === target ? null : cur))
    refresh()
  }

  const handleCloseDiff = (): void => {
    diffRequestRef.current++
    setDiffDialog(null)
  }

  const handleOpenDiff = (key: SystemPromptSectionKey, label: string): void => {
    if (!sessionId || !queryPromptDiff) return
    const target = sessionId
    const req = ++diffRequestRef.current
    setOpenFor(null)
    setDiffDialog({ sessionId: target, label, loading: true, error: false, data: null })
    queryPromptDiff(target, key)
      .then((result) => {
        if (diffRequestRef.current !== req || currentRef.current !== target) return
        setDiffDialog({
          sessionId: target,
          label,
          loading: false,
          error: result === null,
          data: result
        })
      })
      .catch(() => {
        if (diffRequestRef.current !== req || currentRef.current !== target) return
        setDiffDialog({ sessionId: target, label, loading: false, error: true, data: null })
      })
  }

  const handleCompact = async (): Promise<void> => {
    if (!sessionId || !compactAgent) return
    const target = sessionId
    setCompactingFor(target)
    setCompactNotice(null)
    try {
      const res = await compactAgent({ sessionId: target })
      if (currentRef.current !== target) return
      if (res.ok) {
        setOpenFor(null)
        refresh()
      } else if (res.reason === 'nothing_to_compact') {
        setCompactNotice({ sessionId: target, text: t('context.compactNothing') })
      } else if (res.reason === 'busy' || res.reason === 'already_compacting') {
        setCompactNotice({ sessionId: target, text: t('context.compactBusy') })
      } else {
        setCompactNotice({ sessionId: target, text: t('context.compactFailed') })
      }
    } catch {
      if (currentRef.current === target) {
        setCompactNotice({ sessionId: target, text: t('context.compactFailed') })
      }
    } finally {
      setCompactingFor((cur) => (cur === target ? null : cur))
    }
  }

  const canCompact = !!sessionId && !!compactAgent && !isStreaming && !compacting && usedTokens > 0
  const showFooterActions = (hasStale && !!rebuildPrompt) || !!compactAgent

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        data-context-ring=""
        data-context-indicator=""
        data-context-stale={hasStale ? staleSections.map((s) => s.key).join(' ') : undefined}
        aria-label={ariaLabel}
        aria-expanded={open}
        title={open ? undefined : hasStale ? t('systemPrompt.staleTitle') : ariaLabel}
        onClick={handleToggle}
        className={`relative group/ctx flex-shrink-0 flex items-center justify-center transition-colors cursor-pointer ${
          subtle
            ? `h-7 rounded-full px-1.5 gap-1 text-[12px] tabular-nums ${
                open
                  ? 'bg-bg-tertiary/75 text-text-primary'
                  : 'text-text-tertiary active:bg-bg-hover/60'
              }`
            : touch
              ? 'h-9 w-9 -mx-1.5 rounded-full'
              : `h-7 rounded-full px-2 gap-1.5 text-[11px] tabular-nums ${
                  open
                    ? 'bg-bg-tertiary/75 text-text-primary'
                    : 'text-text-tertiary hover:bg-bg-tertiary/55 hover:text-text-secondary'
                }`
        }`}
      >
        <svg
          width={subtle ? 13 : 14}
          height={subtle ? 13 : 14}
          viewBox="0 0 16 16"
          className="flex-shrink-0"
        >
          <circle
            cx="8"
            cy="8"
            r={CTX_RING_R}
            fill="none"
            stroke="currentColor"
            strokeWidth="2.4"
            className="text-border-secondary/80 group-hover/ctx:text-text-tertiary transition-colors"
          />
          {fraction !== null && fraction > 0 && (
            <circle
              cx="8"
              cy="8"
              r={CTX_RING_R}
              fill="none"
              stroke="currentColor"
              strokeWidth="2.4"
              strokeLinecap="round"
              strokeDasharray={`${fraction * CTX_RING_C} ${CTX_RING_C}`}
              transform="rotate(-90 8 8)"
              className={`${ringColor} transition-colors`}
            />
          )}
        </svg>
        {(!touch || subtle) && (
          <span className="leading-none">
            {pct !== null ? `${pct}%` : formatCompactTokens(usedTokens)}
          </span>
        )}
        {hasStale && (
          <span
            data-context-stale-dot=""
            aria-hidden="true"
            className={
              touch && !subtle
                ? 'absolute top-2 right-2 w-1.5 h-1.5 rounded-full bg-accent'
                : 'w-[5px] h-[5px] rounded-full bg-accent/85 flex-shrink-0'
            }
          />
        )}
      </button>

      {open &&
        popoverPos &&
        createPortal(
          <div
            ref={popoverRef}
            data-context-popover=""
            role="dialog"
            aria-label={t('context.title')}
            style={{ bottom: popoverPos.bottom, right: popoverPos.right }}
            className="picker-panel fixed z-50 w-[332px] max-w-[calc(100vw-16px)] rounded-2xl border border-border-secondary/25 bg-bg-primary/80 shadow-[0_12px_36px_-10px_rgba(0,0,0,0.14)] backdrop-blur-2xl backdrop-saturate-150 p-3.5 flex flex-col gap-3 text-left"
          >
            {/* 顶部：容量总览 + 堆叠条 + 4 项明细 */}
            <div className="flex flex-col gap-2">
              <div className="flex items-baseline justify-between gap-2">
                <div className="flex items-center gap-1.5 min-w-0">
                  <span className="text-xs font-medium text-text-primary">
                    {t('context.title')}
                  </span>
                  {data && data.compactionCount > 0 && (
                    <span
                      data-context-compaction-count={data.compactionCount}
                      className="rounded-full bg-bg-tertiary/60 px-1.5 py-0.5 text-[10px] leading-none text-text-tertiary tabular-nums"
                    >
                      {t('context.compactedCount', { count: data.compactionCount })}
                    </span>
                  )}
                </div>
                <div className="flex items-baseline gap-1 text-[11px] tabular-nums flex-shrink-0">
                  <span className="font-medium text-text-primary">
                    {formatCompactTokens(usedTokens)}
                  </span>
                  {contextWindow > 0 && (
                    <span className="text-text-tertiary">
                      / {formatCompactTokens(contextWindow)}
                    </span>
                  )}
                  {pct !== null && (
                    <span className="text-text-secondary font-medium ml-0.5">{pct}%</span>
                  )}
                  {data && !data.measured && usedTokens > 0 && (
                    <span className="text-[10px] text-text-tertiary">
                      ({t('context.estimated')})
                    </span>
                  )}
                </div>
              </div>

              {/* 堆叠进度条 + 自动压缩阈值线 */}
              <div className="relative h-2 w-full rounded-full bg-bg-tertiary/60 overflow-hidden flex">
                {hasBreakdown ? (
                  breakdownSegments.map((seg) => {
                    if (seg.tokens <= 0) return null
                    const widthPct = Math.min(100, (seg.tokens / barDenom) * 100)
                    return (
                      <div
                        key={seg.key}
                        data-context-segment={seg.key}
                        style={{ width: `${widthPct}%`, backgroundColor: seg.color }}
                        className="h-full transition-[width] duration-200 first:rounded-l-full last:rounded-r-full"
                      />
                    )
                  })
                ) : fraction !== null && fraction > 0 ? (
                  <div
                    style={{ width: `${fraction * 100}%` }}
                    className="h-full rounded-full bg-accent/65 transition-[width] duration-200"
                  />
                ) : null}
                {thresholdPct !== null && (
                  <div
                    data-context-threshold-mark=""
                    title={t('context.autoCompactAt', {
                      threshold: formatCompactTokens(autoCompactThreshold!)
                    })}
                    style={{ left: `${thresholdPct}%` }}
                    className="absolute top-0 bottom-0 w-[1.5px] bg-text-primary/45 pointer-events-none"
                  />
                )}
              </div>

              {/* 自动压缩余量说明 */}
              {autoCompactThreshold !== null && remainingToCompact !== null && (
                <div className="flex items-center justify-between text-[10px] text-text-tertiary tabular-nums">
                  <span>
                    {t('context.autoCompactAt', {
                      threshold: formatCompactTokens(autoCompactThreshold)
                    })}
                  </span>
                  <span>
                    {remainingToCompact > 0
                      ? t('context.autoCompactRemaining', {
                          remaining: formatCompactTokens(remainingToCompact)
                        })
                      : t('context.autoCompactReached')}
                  </span>
                </div>
              )}

              {/* 构成 2×2 明细 */}
              {hasBreakdown && (
                <div
                  data-context-breakdown=""
                  className="grid grid-cols-2 gap-x-3 gap-y-1.5 rounded-xl bg-bg-tertiary/35 px-2.5 py-2"
                >
                  {breakdownSegments.map((seg) => (
                    <div
                      key={seg.key}
                      className="flex items-center justify-between gap-1.5 text-[11px] min-w-0"
                    >
                      <span className="flex items-center gap-1.5 min-w-0 text-text-secondary">
                        <span
                          className="w-2 h-2 rounded-full flex-shrink-0"
                          style={{ backgroundColor: seg.color }}
                        />
                        <span className="truncate">{seg.label}</span>
                      </span>
                      <span className="text-text-tertiary tabular-nums flex-shrink-0">
                        {formatCompactTokens(seg.tokens)}
                      </span>
                    </div>
                  ))}
                </div>
              )}

              {/* Prompt Cache 命中行 */}
              {data?.cache && data.cache.hitRate !== null && (
                <div
                  data-context-cache=""
                  className="flex items-center justify-between text-[10.5px] text-text-tertiary tabular-nums px-0.5"
                >
                  <span>
                    {t('context.cacheHitRate', {
                      rate: Math.round(data.cache.hitRate * 100)
                    })}
                  </span>
                  <span>
                    {t('context.cacheDetail', {
                      read: formatCompactTokens(data.cache.cacheRead),
                      input: formatCompactTokens(data.cache.input + data.cache.cacheWrite)
                    })}
                  </span>
                </div>
              )}
            </div>

            {/* 中段：系统提示词来源清单（已冻结时展示） */}
            {data && data.promptFrozen && data.promptSections.length > 0 && (
              <div data-context-sources="" className="flex flex-col gap-1.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[11px] font-medium text-text-secondary">
                    {t('context.sourcesTitle')}
                  </span>
                  {hasStale && (
                    <span className="rounded-full bg-accent/12 px-1.5 py-0.5 text-[10px] leading-none text-accent font-medium">
                      {t('context.sourcesStaleBadge', { count: staleSections.length })}
                    </span>
                  )}
                </div>
                <div className="rounded-xl bg-bg-tertiary/35 px-2.5 py-1.5 flex flex-col gap-1 max-h-44 overflow-y-auto">
                  {data.promptSections.map((sec) => {
                    const label =
                      sec.file ??
                      t(`context.source.${sec.key}`, {
                        defaultValue: t(`systemPrompt.source.${sec.key}`)
                      })
                    return (
                      <div
                        key={sec.key}
                        data-context-source={sec.key}
                        data-stale={sec.stale ? 'true' : undefined}
                        className="flex items-center justify-between gap-2 text-[11px] py-0.5"
                      >
                        <span className="flex items-center gap-1.5 min-w-0">
                          <span
                            className={`w-1.5 h-1.5 rounded-full flex-shrink-0 ${
                              sec.stale ? 'bg-accent' : 'bg-text-tertiary/35'
                            }`}
                          />
                          <span
                            className={`truncate ${
                              sec.stale ? 'text-text-primary font-medium' : 'text-text-secondary'
                            }`}
                          >
                            {label}
                          </span>
                          {sec.stale &&
                            (queryPromptDiff ? (
                              <button
                                type="button"
                                data-context-view-diff={sec.key}
                                title={t('context.viewDiff')}
                                onClick={() =>
                                  handleOpenDiff(sec.key as SystemPromptSectionKey, label)
                                }
                                className="rounded-md bg-accent/10 hover:bg-accent/20 px-1.5 py-0.5 text-[10px] leading-none text-accent font-medium transition-colors cursor-pointer flex-shrink-0"
                              >
                                {sec.tokens === 0
                                  ? t('context.sourcePending')
                                  : t('context.sourceStale')}
                              </button>
                            ) : (
                              <span className="text-[10px] text-accent flex-shrink-0">
                                {sec.tokens === 0
                                  ? t('context.sourcePending')
                                  : t('context.sourceStale')}
                              </span>
                            ))}
                        </span>
                        <span className="text-[10.5px] text-text-tertiary tabular-nums flex-shrink-0">
                          {sec.tokens > 0 ? formatCompactTokens(sec.tokens) : '—'}
                        </span>
                      </div>
                    )
                  })}
                </div>
                {hasStale && (
                  <p
                    data-context-stale-hint=""
                    className="text-[10.5px] leading-snug text-text-tertiary px-0.5"
                  >
                    {rebuildBusy ? t('systemPrompt.rebuildBusy') : t('systemPrompt.staleHint')}
                  </p>
                )}
              </div>
            )}

            {/* 压缩反馈提示 */}
            {shownCompactNotice && (
              <div
                data-context-compact-notice=""
                className="text-[11px] leading-snug text-text-secondary rounded-xl bg-bg-tertiary/45 px-2.5 py-1.5"
              >
                {shownCompactNotice}
              </div>
            )}

            {/* 底部快捷操作栏 */}
            {showFooterActions && (
              <div className="flex items-center gap-2 pt-0.5">
                {compactAgent && (
                  <button
                    type="button"
                    data-context-compact=""
                    onClick={() => void handleCompact()}
                    disabled={!canCompact}
                    className={`flex-1 flex items-center justify-center gap-1.5 rounded-xl px-2.5 py-1.5 text-[11px] font-medium transition-colors ${
                      canCompact
                        ? 'bg-bg-tertiary/55 text-text-primary hover:bg-bg-tertiary/90 cursor-pointer'
                        : 'bg-bg-tertiary/30 text-text-tertiary/60 cursor-not-allowed'
                    }`}
                  >
                    {compacting ? (
                      <Loader2 size={12} className="animate-spin" />
                    ) : (
                      <Minimize2 size={12} />
                    )}
                    <span>{compacting ? t('context.compacting') : t('context.compactAction')}</span>
                  </button>
                )}
                {hasStale && rebuildPrompt && (
                  <button
                    type="button"
                    data-context-rebuild=""
                    onClick={() => void handleRebuild()}
                    disabled={rebuilding || isStreaming}
                    className={`flex-1 flex items-center justify-center gap-1.5 rounded-xl px-2.5 py-1.5 text-[11px] font-medium transition-colors ${
                      rebuilding || isStreaming
                        ? 'bg-accent/30 text-white/70 cursor-not-allowed'
                        : 'bg-accent text-white hover:bg-accent-hover cursor-pointer'
                    }`}
                  >
                    {rebuilding ? (
                      <Loader2 size={12} className="animate-spin" />
                    ) : (
                      <RefreshCw size={12} />
                    )}
                    <span>{rebuilding ? t('context.rebuilding') : t('context.rebuildAction')}</span>
                  </button>
                )}
              </div>
            )}
          </div>,
          document.body
        )}

      <SystemPromptDiffDialog
        open={diffDialog !== null && diffDialog.sessionId === sessionId}
        label={diffDialog?.label ?? ''}
        loading={diffDialog?.loading ?? false}
        error={diffDialog?.error ?? false}
        diffData={diffDialog?.data ?? null}
        canRebuild={!isStreaming}
        rebuilding={rebuilding}
        rebuildBusy={rebuildBusy}
        onClose={handleCloseDiff}
        onRebuild={rebuildPrompt ? () => void handleRebuild() : undefined}
      />
    </>
  )
}
