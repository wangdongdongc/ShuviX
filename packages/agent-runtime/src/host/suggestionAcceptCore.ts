/**
 * `SuggestionAcceptCore` —— 采纳 `suggest` 提议的跨端编排核心（桌面与移动宿主单一真源）。
 *
 * 负责：
 * - 10 秒防连点 + 流式期间防重复提交（`recentlySent` 双重核对，核对与打标之间无 `await` 让出）
 * - 调用共享 `suggestionToAccept` 从会话消息历史校验提议是否仍可采纳
 * - 流式运行中走 `steer`（失败回滚记号），空闲时后台触发 `prompt`（失败回滚记号并记 warn）
 */
import type { ChatMessage } from '@shuvix/chat-protocol/types/chatMessage'
import type { SuggestionRef } from '@shuvix/chat-protocol/types/inputOrigin'
import {
  suggestionGroupKey,
  suggestionToAccept,
  type AcceptSuggestionResult
} from '@shuvix/chat-protocol/suggestions'

export const DEFAULT_SUGGESTION_SEND_GRACE_MS = 10_000

export interface SuggestionAcceptPorts {
  listMessages: (sessionId: string) => Promise<readonly ChatMessage[]>
  isStreaming: (sessionId: string) => boolean
  /** 流式运行中插入引导；返回 `{ error }` 或抛错均视作失败并回滚去重记号 */
  steer: (
    sessionId: string,
    message: string,
    ref: SuggestionRef
  ) => Promise<{ error?: string } | void>
  /** 空闲时启动一轮对话（调用方不 await 整轮结束）；返回 `{ error }` 或抛错时回滚去重记号 */
  submitPrompt: (
    sessionId: string,
    message: string,
    ref: SuggestionRef
  ) => Promise<{ error?: string } | void>
  graceMs?: number
  now?: () => number
  onWarn?: (message: string) => void
}

export class SuggestionAcceptCore {
  private readonly sent = new Map<string, number>()

  constructor(private readonly ports: SuggestionAcceptPorts) {}

  private currentTime(): number {
    return this.ports.now ? this.ports.now() : Date.now()
  }

  private recentlySent(key: string, sessionId: string): boolean {
    const at = this.sent.get(key)
    if (at === undefined) return false
    const graceMs = this.ports.graceMs ?? DEFAULT_SUGGESTION_SEND_GRACE_MS
    if (this.currentTime() - at < graceMs || this.ports.isStreaming(sessionId)) {
      return true
    }
    this.sent.delete(key)
    return false
  }

  async accept(sessionId: string, ref: SuggestionRef): Promise<AcceptSuggestionResult> {
    const key = `${sessionId}\n${suggestionGroupKey(ref.messageId, ref.toolCallId)}`
    if (this.recentlySent(key, sessionId)) return { success: false, reason: 'closed' }

    const messages = await this.ports.listMessages(sessionId)
    const found = suggestionToAccept(messages, ref)
    if (!found.ok) return { success: false, reason: found.reason }

    // 二次核对与打标之间无 await 让出：并发连点在此拦截
    if (this.recentlySent(key, sessionId)) return { success: false, reason: 'closed' }
    this.sent.set(key, this.currentTime())

    const release = (error: string): AcceptSuggestionResult => {
      this.sent.delete(key)
      return { success: false, reason: 'failed', error }
    }

    if (this.ports.isStreaming(sessionId)) {
      try {
        const res = await this.ports.steer(sessionId, found.message, ref)
        if (res && res.error !== undefined) return release(res.error)
        return { success: true }
      } catch (error) {
        return release(error instanceof Error ? error.message : String(error))
      }
    }

    void Promise.resolve()
      .then(() => this.ports.submitPrompt(sessionId, found.message, ref))
      .then((res) => {
        if (res && res.error !== undefined) {
          release(res.error)
          this.ports.onWarn?.(`accept suggestion failed session=${sessionId}: ${res.error}`)
        }
      })
      .catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error)
        release(message)
        this.ports.onWarn?.(`accept suggestion failed session=${sessionId}: ${message}`)
      })
    return { success: true }
  }
}
