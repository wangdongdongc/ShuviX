/**
 * 对话历史用户消息索引纯逻辑单测（`userHistoryIndex.ts`）：
 *   UHI-IDX-01 正常合并与连续 #1, #2, … 编号，compacted / itemIndex / compactionId 字段
 *   UHI-IDX-02 过滤排队气泡 / 系统注入 / 系统通知 / 助手卡 / 错误行，保留全来源用户消息
 *   UHI-IDX-03 已加载压缩段与 compactedIndex 去重
 *   UHI-IDX-04 摘要提取（内联 Token displayText、空白折叠）与附图计数
 *   UHI-IDX-05 activeUserHistoryIndex 标准轮次反推
 *   UHI-IDX-06 activeUserHistoryIndex 边界（首屏无用户消息、全未加载、空列表、均在视口外）
 */
import { describe, expect, it } from 'vitest'
import type { ChatMessage, CompactedUserMessage } from '@shuvix/chat-protocol/types/chatMessage'
import {
  buildAtToken,
  buildPasteToken,
  makeTokenMarker
} from '@shuvix/chat-protocol/utils/inlineTokens'
import type { VisibleItem } from '../MessageRenderer'
import {
  activeUserHistoryIndex,
  buildUserHistoryEntries,
  type UserHistoryEntry
} from '../userHistoryIndex'

const userMsg = (
  id: string,
  content: string,
  metadata: Record<string, unknown> | null = null,
  createdAt = 1000
): ChatMessage =>
  ({
    id,
    sessionId: 's1',
    role: 'user',
    type: 'text',
    content,
    model: '',
    createdAt,
    metadata
  }) as ChatMessage

const assistantMsg = (id: string, content = 'reply'): ChatMessage =>
  ({
    id,
    sessionId: 's1',
    role: 'assistant',
    type: 'message',
    content,
    model: 'm',
    createdAt: 1000,
    metadata: null
  }) as ChatMessage

const item = (msg: ChatMessage, extra: Partial<VisibleItem> = {}): VisibleItem => ({
  key: `k:${msg.id}`,
  msg,
  ...extra
})

const compactedEntry = (
  id: string,
  text: string,
  compactionId = 'c1',
  extra: Partial<CompactedUserMessage> = {}
): CompactedUserMessage => ({
  id,
  compactionId,
  text,
  imageCount: 0,
  createdAt: 500,
  ...extra
})

describe('buildUserHistoryEntries', () => {
  it('UHI-IDX-01 合并未加载压缩索引与已加载项，连续 #1..#N 编号且 compacted/itemIndex/compactionId 准确', () => {
    const items: VisibleItem[] = [
      // prependedCount = 2（已翻出的压缩段）
      item(userMsg('u3', 'loaded compacted user', null, 300)),
      item(assistantMsg('a3')),
      // 活上下文（从下标 2 开始）
      item(assistantMsg('sum1')),
      item(userMsg('u4', 'live user 1', null, 400)),
      item(assistantMsg('a4')),
      item(userMsg('u5', 'live user 2', null, 500))
    ]
    const compactedIndex: CompactedUserMessage[] = [
      compactedEntry('u1', 'unloaded 1', 'c1', { createdAt: 100 }),
      compactedEntry('u2', 'unloaded 2', 'c2', { createdAt: 200 })
    ]

    const entries = buildUserHistoryEntries(items, 2, compactedIndex)
    expect(entries).toStrictEqual([
      {
        id: 'u1',
        ordinal: 1,
        text: 'unloaded 1',
        imageCount: 0,
        createdAt: 100,
        itemIndex: -1,
        compacted: true,
        compactionId: 'c1'
      },
      {
        id: 'u2',
        ordinal: 2,
        text: 'unloaded 2',
        imageCount: 0,
        createdAt: 200,
        itemIndex: -1,
        compacted: true,
        compactionId: 'c2'
      },
      {
        id: 'u3',
        ordinal: 3,
        text: 'loaded compacted user',
        imageCount: 0,
        createdAt: 300,
        itemIndex: 0,
        compacted: true,
        compactionId: null
      },
      {
        id: 'u4',
        ordinal: 4,
        text: 'live user 1',
        imageCount: 0,
        createdAt: 400,
        itemIndex: 3,
        compacted: false,
        compactionId: null
      },
      {
        id: 'u5',
        ordinal: 5,
        text: 'live user 2',
        imageCount: 0,
        createdAt: 500,
        itemIndex: 5,
        compacted: false,
        compactionId: null
      }
    ])
  })

  it('UHI-IDX-02 过滤排队气泡/系统注入/系统通知/助手卡/错误行，保留全来源用户消息', () => {
    const items: VisibleItem[] = [
      item(userMsg('u-remote', 'from remote', { origin: { kind: 'remote', deviceId: 'd1' } })),
      item(
        userMsg('u-chrome', 'from chrome', { origin: { kind: 'chrome', url: 'https://a.test' } })
      ),
      item(userMsg('u-inj', 'AGENTS.md', { isInstructionInjection: true })),
      item(userMsg('u-notice', '<date-change/>', { isSystemNotice: true })),
      item(assistantMsg('a1')),
      item({
        id: 'e1',
        sessionId: 's1',
        role: 'system_notify',
        type: 'error_event',
        content: 'error',
        model: '',
        createdAt: 1000,
        metadata: null
      } as ChatMessage),
      item(userMsg('u-queued', 'still queued'), {
        queued: { submissionId: 1, mode: 'followUp', text: 'still queued', imageCount: 0 }
      })
    ]

    const entries = buildUserHistoryEntries(items, 0, [])
    expect(entries.map((e) => e.id)).toEqual(['u-remote', 'u-chrome'])
    expect(entries.map((e) => e.ordinal)).toEqual([1, 2])
  })

  it('UHI-IDX-03 已加载压缩段与 compactedIndex 同 id 去重，保留已加载项', () => {
    const items: VisibleItem[] = [
      item(userMsg('u2', 'loaded version of u2')),
      item(userMsg('u3', 'live u3'))
    ]
    const compactedIndex: CompactedUserMessage[] = [
      compactedEntry('u1', 'still unloaded u1', 'c1'),
      compactedEntry('u2', 'stale index u2', 'c2')
    ]

    const entries = buildUserHistoryEntries(items, 1, compactedIndex)
    expect(entries.map((e) => ({ id: e.id, itemIndex: e.itemIndex, text: e.text }))).toEqual([
      { id: 'u1', itemIndex: -1, text: 'still unloaded u1' },
      { id: 'u2', itemIndex: 0, text: 'loaded version of u2' },
      { id: 'u3', itemIndex: 1, text: 'live u3' }
    ])
    expect(entries.map((e) => e.ordinal)).toEqual([1, 2, 3])
  })

  it('UHI-IDX-04 摘要提取（内联 Token displayText、空白折叠）与附图计数', () => {
    const tokens = {
      p1: buildPasteToken({ payload: 'SECRET_BODY', displayText: '[粘贴文本 #1 · 5 行]', seq: 1 }),
      a1: buildAtToken({ kind: 'file', rel: 'src/a.ts', base: 'a.ts' })
    }
    const items: VisibleItem[] = [
      item(
        userMsg('u1', `  看 ${makeTokenMarker('a1')}\n  ${makeTokenMarker('p1')}  `, {
          inlineTokens: tokens,
          images: [
            { id: 'img1', data: 'x', mimeType: 'image/png' },
            { id: 'img2', data: 'y', mimeType: 'image/png' }
          ]
        })
      ),
      item(userMsg('u2', '   ', { images: [{ id: 'img3', data: 'z', mimeType: 'image/png' }] }))
    ]

    const entries = buildUserHistoryEntries(items, 0, [])
    expect(entries[0]!.text).toBe('看 a.ts [粘贴文本 #1 · 5 行]')
    expect(entries[0]!.text).not.toContain('SECRET_BODY')
    expect(entries[0]!.imageCount).toBe(2)
    expect(entries[1]!.text).toBe('')
    expect(entries[1]!.imageCount).toBe(1)
  })
})

describe('activeUserHistoryIndex', () => {
  const entry = (ordinal: number, itemIndex: number): UserHistoryEntry => ({
    id: `u${ordinal}`,
    ordinal,
    text: `msg ${ordinal}`,
    imageCount: 0,
    createdAt: ordinal * 100,
    itemIndex,
    compacted: itemIndex < 0,
    compactionId: itemIndex < 0 ? 'c1' : null
  })

  it('UHI-IDX-05 标准轮次反推：取最后一个 itemIndex <= endIndex 的已加载项（窗口最下面消息所属轮次）', () => {
    const entries = [entry(1, -1), entry(2, 1), entry(3, 4), entry(4, 7)]
    expect(activeUserHistoryIndex(entries, 0, 1)).toBe(1)
    expect(activeUserHistoryIndex(entries, 1, 3)).toBe(1)
    expect(activeUserHistoryIndex(entries, 1, 4)).toBe(2)
    expect(activeUserHistoryIndex(entries, 4, 6)).toBe(2)
    expect(activeUserHistoryIndex(entries, 5, 10)).toBe(3)
  })

  it('UHI-IDX-06 边界：视口内全在第一条用户消息之前、全未加载、或空列表返回 -1', () => {
    const entries = [entry(1, -1), entry(2, 2), entry(3, 5)]
    // 视口 [0, 3] 最下面覆盖到 itemIndex=2
    expect(activeUserHistoryIndex(entries, 0, 3)).toBe(1)
    // 视口 [0, 1] 内还没有任何已加载用户消息
    expect(activeUserHistoryIndex(entries, 0, 1)).toBe(-1)
    // 全未加载
    expect(activeUserHistoryIndex([entry(1, -1), entry(2, -1)], 0, 10)).toBe(-1)
    // 空列表
    expect(activeUserHistoryIndex([], 0, 10)).toBe(-1)
  })
})
