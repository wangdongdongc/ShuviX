/**
 * 跨宿主共享的会话核心操作（Desktop / iOS / Headless 单一真源，零 Node.js / Electron 依赖）。
 *
 * 将多模态用户输入构造、消息列表/折叠历史读取、回滚校验与上下文状态读取统一收敛到此处，
 * 避免各宿主在 IPC 桥接层各自手写逻辑而产生语义漂移。
 */
import type { UserInput } from '@earendil-works/pi-durable'
import type { SessionContextStatus } from '@shuvix/chat-protocol/contextStatus'
import type { ChatMessage, CompactedUserMessage } from '@shuvix/chat-protocol/types/chatMessage'
import { SessionClosedError } from '../durable/durableSession'
import type { SessionHost } from '../durable/sessionHost'

export interface MultimodalImageInput {
  data: string
  mimeType: string
}

/** 构造传给 `DurableSession.submitUser` / `steer` / `followUp` 的用户输入（支持纯文本与多模态图文） */
export function buildMultimodalUserInput(
  text: string,
  images?: readonly MultimodalImageInput[]
): UserInput {
  if (!images || images.length === 0) return text
  return [
    ...(text ? [{ type: 'text' as const, text }] : []),
    ...images.map((img) => ({
      type: 'image' as const,
      data: img.data,
      mimeType: img.mimeType
    }))
  ]
}

/** 只读列出某会话当前活跃窗口内的全部消息（`peek`，遇到竞态关闭时自动重试一次） */
export async function listSessionMessages(
  host: SessionHost,
  sessionId: string
): Promise<ChatMessage[]> {
  for (let attempt = 0; ; attempt++) {
    const session = await host.peek(sessionId)
    if (!session) return []
    try {
      return (await session.viewSnapshot()).messages
    } catch (error) {
      if (!(error instanceof SessionClosedError) || attempt > 0) throw error
    }
  }
}

/** 只读回看某次压缩摘要之前被折叠的历史消息 */
export async function listCompactedMessages(
  host: SessionHost,
  sessionId: string,
  compactionId: string
): Promise<ChatMessage[]> {
  for (let attempt = 0; ; attempt++) {
    const session = await host.peek(sessionId)
    if (!session) return []
    try {
      return await session.compactedMessages(compactionId)
    } catch (error) {
      if (!(error instanceof SessionClosedError) || attempt > 0) throw error
    }
  }
}

/** 只读获取某次压缩摘要之前所有用户消息的轻量索引 */
export async function listCompactedUserIndex(
  host: SessionHost,
  sessionId: string,
  compactionId: string
): Promise<CompactedUserMessage[]> {
  for (let attempt = 0; ; attempt++) {
    const session = await host.peek(sessionId)
    if (!session) return []
    try {
      return await session.compactedUserMessages(compactionId)
    } catch (error) {
      if (!(error instanceof SessionClosedError) || attempt > 0) throw error
    }
  }
}

/** 校验消息 ID（严格正整数）并回滚会话至目标条目，如实返回是否成功 */
export async function rollbackSessionMessage(
  host: SessionHost,
  sessionId: string,
  messageId: string
): Promise<{ success: boolean }> {
  if (!/^[1-9]\d*$/.test(messageId)) {
    return { success: false }
  }
  const session = await host.peek(sessionId)
  if (!session) return { success: false }
  const res = await session.rollbackTo(Number(messageId))
  return { success: res.ok }
}

/** 读取会话上下文占用状态；会话尚未持久化时返回结构完整的零值兜底 */
export async function getSessionContextStatus(
  host: SessionHost,
  sessionId: string,
  fallbackToolCount = 0
): Promise<SessionContextStatus> {
  const session = await host.peek(sessionId)
  if (session) {
    try {
      return await session.contextStatus()
    } catch {
      // fall through to default empty status
    }
  }
  return {
    usedTokens: 0,
    measured: false,
    contextWindow: 0,
    autoCompactThreshold: null,
    breakdown: { systemPrompt: 0, tools: 0, messages: 0, toolResults: 0 },
    cache: null,
    compactionCount: 0,
    toolCount: fallbackToolCount,
    promptFrozen: false,
    promptSections: [],
    systemPrompt: { frozen: false, stale: [] }
  }
}
