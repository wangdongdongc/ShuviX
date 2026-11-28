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

/**
 * 按 Virtuoso 当前可见区间 `[startIndex, endIndex]` 反推用户正在浏览哪一轮（在 `entries` 中的下标）。
 *
 * 规则：
 * 1. 优先取最后一个 `itemIndex <= startIndex` 的已加载用户消息（即当前视口顶部所处的那一轮）；
 * 2. 若视口顶部在第一条用户消息之前（如开头是日期/压缩分隔线），则取落在可见区间内（`<= endIndex`）
 *    的第一条已加载用户消息；
 * 3. 都找不到时返回 -1。
 */
export function activeUserHistoryIndex(
  entries: readonly UserHistoryEntry[],
  startIndex: number,
  endIndex: number
): number {
  let active = -1
  let firstInView = -1
  for (let i = 0; i < entries.length; i++) {
    const idx = entries[i]!.itemIndex
    if (idx < 0) continue
    if (idx <= startIndex) {
      active = i
    } else {
      if (firstInView < 0 && idx <= endIndex) firstInView = i
      break
    }
  }
  return active >= 0 ? active : firstInView
}

/**
 * 过滤目录项：空白查询原样返回；支持多词（空格分隔，全部命中，忽略大小写）与 `#序号` 快捷匹配。
 */
export function filterUserHistoryEntries(
  entries: readonly UserHistoryEntry[],
  query: string
): readonly UserHistoryEntry[] {
  const trimmed = query.trim().toLowerCase()
  if (!trimmed) return entries
  const terms = trimmed.split(/\s+/)
  return entries.filter((entry) => {
    const lowerText = entry.text.toLowerCase()
    const ordinalTag = `#${entry.ordinal}`
    return terms.every((term) => {
      if (/^#\d+$/.test(term)) {
        return ordinalTag === term || ordinalTag.startsWith(term) || lowerText.includes(term)
      }
      return lowerText.includes(term)
    })
  })
}
