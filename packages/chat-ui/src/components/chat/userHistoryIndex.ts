/**
 * 对话历史用户消息索引 —— 纯逻辑（零 React 依赖），供右侧刻度轨、目录卡片、快捷键步进共用。
 *
 * 将「尚未加载的压缩前历史索引（后端轻量返回）」与「当前已加载的可见项（已翻出的压缩段 + 活上下文）」
 * 合并成一条按时间从旧到新排列的用户消息列表，并支持按视口位置反推当前轮次与关键词过滤。
 */
import type { CompactedUserMessage } from '@shuvix/chat-protocol/types/chatMessage'
import {
  isUserHistoryMessage,
  summarizeUserMessageText
} from '@shuvix/chat-protocol/utils/inlineTokens'
import type { VisibleItem } from './MessageRenderer'

export interface UserHistoryEntry {
  /** 消息 id（稳定唯一键） */
  readonly id: string
  /** 1 起序号（在全部用户消息中的次序） */
  readonly ordinal: number
  /** 展示用单行纯文本摘要（纯图片无文字时为空串，由 UI 渲染占位文案） */
  readonly text: string
  /** 附图数量 */
  readonly imageCount: number
  /** 发送时间戳（ms） */
  readonly createdAt: number
  /** 在当前已加载 `items` 中的下标；-1 = 仍在未加载的压缩前历史中 */
  readonly itemIndex: number
  /** 是否属于压缩前历史（已加载或未加载均为 true） */
  readonly compacted: boolean
  /** 未加载压缩段的目标 compactionId；已加载项为 null */
  readonly compactionId: string | null
}

/**
 * 合并未加载压缩索引与当前已加载的可见项，产出完整的用户消息目录（最旧在前）。
 * 排除排队占位气泡（`item.queued`）与系统注入/通知（`isUserHistoryMessage`）。
 */
export function buildUserHistoryEntries(
  items: readonly VisibleItem[],
  prependedCount: number,
  compactedIndex: readonly CompactedUserMessage[]
): UserHistoryEntry[] {
  const loaded: Array<Omit<UserHistoryEntry, 'ordinal'>> = []
  const loadedIds = new Set<string>()

  for (let i = 0; i < items.length; i++) {
    const item = items[i]
    if (!item || item.queued) continue
    if (!isUserHistoryMessage(item.msg)) continue
    loadedIds.add(item.msg.id)
    loaded.push({
      id: item.msg.id,
      text: summarizeUserMessageText(item.msg.content, item.msg.metadata?.inlineTokens),
      imageCount: item.msg.metadata?.images?.length ?? 0,
      createdAt: item.msg.createdAt,
      itemIndex: i,
      compacted: i < prependedCount,
      compactionId: null
    })
  }

  const unloaded: Array<Omit<UserHistoryEntry, 'ordinal'>> = []
  for (const entry of compactedIndex) {
    if (loadedIds.has(entry.id)) continue
    unloaded.push({
      id: entry.id,
      text: entry.text,
      imageCount: entry.imageCount,
      createdAt: entry.createdAt,
      itemIndex: -1,
      compacted: true,
      compactionId: entry.compactionId
    })
  }

  const merged = unloaded.length === 0 ? loaded : [...unloaded, ...loaded]
  return merged.map((entry, idx) => ({ ...entry, ordinal: idx + 1 }))
}

/** 刻度轨最多展示的短横线数量，避免长对话把右侧轨拉成一条长梯子 */
export const MAX_RAIL_DASHES = 15

export interface RailDash {
  readonly key: string
  readonly active: boolean
  readonly compacted: boolean
}

/**
 * 把全部用户消息映射为右侧刻度轨的短横线列表：
 * - 不超过 `maxDashes` 时 1:1 映射
 * - 超过时等比压缩到 `maxDashes` 个连续桶，保留整体进度感（头/中/尾位置一目了然）：
 *   当前 `activeIndex` 落入的桶高亮；桶内全部条目都属压缩前历史时视为压缩刻度。
 */
export function buildRailDashes(
  entries: readonly UserHistoryEntry[],
  activeIndex: number,
  maxDashes = MAX_RAIL_DASHES
): RailDash[] {
  const n = entries.length
  if (n === 0 || maxDashes <= 0) return []
  if (n <= maxDashes) {
    return entries.map((entry, i) => ({
      key: entry.id,
      active: i === activeIndex,
      compacted: entry.compacted
    }))
  }
  const buckets: Array<{ active: boolean; allCompacted: boolean }> = Array.from(
    { length: maxDashes },
    () => ({ active: false, allCompacted: true })
  )
  for (let i = 0; i < n; i++) {
    const b = Math.min(maxDashes - 1, Math.floor((i * maxDashes) / n))
    const bucket = buckets[b]!
    if (i === activeIndex) bucket.active = true
    if (!entries[i]!.compacted) bucket.allCompacted = false
  }
  return buckets.map((bucket, b) => ({
    key: `bucket-${b}`,
    active: bucket.active,
    compacted: bucket.allCompacted
  }))
}

/** 本地日历零点（ms） */
function localDayStart(d: Date): number {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime()
}

/** 本地日历天唯一键（`YYYY-M-D`）；无效或非正时间戳返回 null */
export function historyDayKey(timestamp: number): string | null {
  if (!Number.isFinite(timestamp) || timestamp <= 0) return null
  const d = new Date(timestamp)
  if (Number.isNaN(d.getTime())) return null
  return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`
}

/**
 * 大纲里的按天时间锚点文案：今天 / 昨天 / 同年短月日 / 跨年带年份。
 * `now` 由调用方传入，方便单测与跨午夜刷新。
 */
export function formatHistoryDayLabel(
  timestamp: number,
  now: number,
  opts: { today: string; yesterday: string; locale?: string }
): string {
  const d = new Date(timestamp)
  const today = new Date(now)
  const diffDays = Math.round((localDayStart(today) - localDayStart(d)) / 86_400_000)
  if (diffDays === 0) return opts.today
  if (diffDays === 1) return opts.yesterday
  const formatOpts: Intl.DateTimeFormatOptions = {
    month: 'short',
    day: 'numeric',
    ...(d.getFullYear() === today.getFullYear() ? {} : { year: 'numeric' })
  }
  try {
    return new Intl.DateTimeFormat(opts.locale, formatOpts).format(d)
  } catch {
    return new Intl.DateTimeFormat(undefined, formatOpts).format(d)
  }
}

/**
 * 按当前视口可见区间 `[startIndex, endIndex]` 反推用户正在浏览哪一轮（在 `entries` 中的下标）。
 *
 * 规则：直接定位到当前窗口中显示的最下面那一项（`endIndex`）所属的用户消息——即最后一个
 * `itemIndex <= endIndex` 的已加载用户消息；找不到时返回 -1。
 */
export function activeUserHistoryIndex(
  entries: readonly UserHistoryEntry[],
  _startIndex: number,
  endIndex: number
): number {
  let active = -1
  for (let i = 0; i < entries.length; i++) {
    const idx = entries[i]!.itemIndex
    if (idx < 0) continue
    if (idx <= endIndex) active = i
    else break
  }
  return active
}
