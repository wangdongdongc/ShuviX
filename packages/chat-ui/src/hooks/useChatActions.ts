import { getSessionChannelApi, getHostApi } from '@shuvix/chat-ui'
import { useCallback, useEffect, useRef, useState } from 'react'
import {
  useChatStore,
  pendingPromptMessage,
  selectIsAgentClosing,
  selectSessionViewOf,
  type PendingImage
} from '../stores/chatStore'
import type { InputResponse } from '@shuvix/chat-protocol/types/inputRequest'
import type { ImageMeta, InlineToken } from '@shuvix/chat-protocol/types/chatMessage'
import { tokensWithoutMidRunNote, withoutMidRunNote } from '@shuvix/chat-protocol/midRunNote'
import { tokensWithoutSystemTokens, withoutSystemTokens } from '@shuvix/chat-protocol/triggerEvent'

/**
 * 一条用户消息带的图片 → 能再发一次的形状（回退放回输入框、重新生成重发）。只取带着数据的：只剩预览的（旧消息）
 * 发不出去，不算。
 */
export function sendableImages(images: readonly ImageMeta[] | undefined): PendingImage[] {
  const out: PendingImage[] = []
  for (const image of images ?? []) {
    if (!image.data || !image.mimeType) continue
    out.push({
      data: image.data,
      mimeType: image.mimeType,
      preview: `data:${image.mimeType};base64,${image.data}`
    })
  }
  return out
}

type ChatStoreState = ReturnType<typeof useChatStore.getState>

/**
 * 这条会话能不能回退 / 重新生成（P3-10b PIN-07）：读它视图的 `capabilities.rollback`（P3-08 接缝）。
 * 旧格式（只读）与「还没有存储」的 none 视图都是 false；还没收到视图 → 与 none 视图同口径，不给入口。
 */
export function selectRollbackCapable(state: ChatStoreState, sessionId: string | null): boolean {
  if (!sessionId) return false
  return selectSessionViewOf(sessionId)(state)?.capabilities.rollback === true
}

/**
 * 这条会话能否在报错/中断后直接点击「继续」恢复执行：
 * 仅在 durable 视图、具备 continue 能力、且当前 idle 并带有可续跑的 `run.failure` 时为 true。
 */
export function selectFailedRunContinuable(
  state: ChatStoreState,
  sessionId: string | null
): boolean {
  if (!sessionId) return false
  const view = selectSessionViewOf(sessionId)(state)
  if (!view || view.source !== 'durable' || !view.capabilities.continue) return false
  return view.run.state === 'idle' && view.run.failure !== undefined
}

/** useChatActions 返回值类型 */
export interface UseChatActionsReturn {
  /** 请求回退（弹出确认弹窗） */
  handleRollback: (messageId: string) => void
  /** 待确认回退的消息 ID（非 null 时渲染确认弹窗） */
  pendingRollbackId: string | null
  /** 确认执行回退 */
  confirmRollback: () => Promise<void>
  /** 取消回退 */
  cancelRollback: () => void
  /** 重新生成最近一次助手回复 */
  handleRegenerate: (assistantMsgId: string) => Promise<void>
  /**
   * 这条会话能不能回退 / 重新生成（PIN-07：视图能力 `rollback` 为 false —— 旧格式 / 没有存储 —— 时不给
   * 这两个入口）。调用方据此决定传不传 onRollback / onRegenerate。
   */
  canRollback: boolean
  /** 报错/中断后一键继续恢复执行（不写假用户消息，后端自动隐藏旧错误行） */
  handleContinueFailedRun: () => Promise<void>
  /** 当前会话是否允许从末尾错误行点击「继续」 */
  canContinueFailedRun: boolean
  /** 点击「继续」后等待后端切入运行态（或关停中），按钮置灰防连点 */
  continuingFailedRun: boolean
  /**
   * 统一的"用户输入响应"入口。
   * 命令询问 / 选择题 / SSH 凭证 / 其它反馈都通过该方法路由。
   * 副作用(如记进会话权限表)由后端工具响应回调根据 response.extra 处理。
   */
  handleInputResponse: (requestId: string, response: InputResponse) => Promise<void>
  /** 创建新会话 */
  handleNewChat: () => Promise<void>
}

/**
 * 聊天操作 Hook — 封装消息回退、重新生成、工具询问、用户输入等业务逻辑
 * @param activeSessionId 当前活动会话ID
 */
export function useChatActions(activeSessionId: string | null): UseChatActionsReturn {
  /** 待确认回退的消息 ID */
  const [pendingRollbackId, setPendingRollbackId] = useState<string | null>(null)

  /** 请求回退（设置待确认状态） */
  const handleRollback = useCallback((messageId: string) => {
    setPendingRollbackId(messageId)
  }, [])

  /** 确认执行回退 */
  const confirmRollback = useCallback(async () => {
    if (!activeSessionId || !pendingRollbackId) return
    setPendingRollbackId(null)
    const store = useChatStore.getState()
    const target = store.messages.find((m) => m.id === pendingRollbackId)
    // 只允许回退到用户输入的文本消息
    if (!target || target.role !== 'user' || target.type !== 'text') return

    const host = getHostApi()
    if (!host) return // 渠道端只读：不可回退历史
    // 系统写的 Token（运行中插话的说明、发送方……）不是用户打的字：不放回输入框，否则它们的文字会混进草稿
    const rollbackContent = withoutSystemTokens(target.content, target.metadata?.inlineTokens)
    const rollbackTokens = tokensWithoutSystemTokens(target.metadata?.inlineTokens)
    // 那条消息带的图片跟着回到输入框（否则回退之后图片就没了，只能重新找来再加一遍）
    const rollbackImages = sendableImages(target.metadata?.images)
    // 当前对话换成该用户消息之前的 fork（旧分支留在存储里）。列表不重拉：回退后的消息经视图同步推过来
    const { success } = await host.message.rollback({
      sessionId: activeSessionId,
      messageId: pendingRollbackId
    })
    // 什么都没回退（目标已不在当前对话里 / 旧格式会话）：不回填草稿（PIN-02）
    if (!success) return
    // 回退销毁了 agent：init 只读地刷新 created，扩展能力选择器据此解锁（PIN-06）
    await getSessionChannelApi().agent.init({ sessionId: activeSessionId })
    // 将用户消息重建为输入框草稿（含内联 Token 恢复），便于编辑后重新发送。
    // 直接回填裸 content 会让 {{shuvixInlineToken}} 标记失去 metadata → token 失效丢信息，
    // 故经 draftRestoreRequest 信号交由 InputArea 重建明文并重新登记粘贴芯片/@ 引用。
    store.requestDraftRestore(rollbackContent, rollbackTokens, rollbackImages)
  }, [activeSessionId, pendingRollbackId])

  /** 取消回退 */
  const cancelRollback = useCallback(() => {
    setPendingRollbackId(null)
  }, [])

  /** 重新生成在途（回退 + 重发整段）：连点两下只做一次（PIN-07） */
  const regeneratingRef = useRef(false)

  /** 重新生成最近一次助手回复（回退到用户消息前 + 重发） */
  const handleRegenerate = useCallback(
    async (assistantMsgId: string) => {
      if (!activeSessionId || regeneratingRef.current) return
      const store = useChatStore.getState()
      const idx = store.messages.findIndex((m) => m.id === assistantMsgId)
      // 向前查找最近的、用户自己说的 user/text 消息 —— 系统写的通知（后台完成 / 日期 / 空回复追问）
      // 不是用户的话，回退到它再把信封当输入重发就错了
      let lastUserText = ''
      let lastUserTokens: Record<string, InlineToken> | undefined
      let lastUserImages: PendingImage[] = []
      let userMsgId = ''
      for (let j = idx - 1; j >= 0; j--) {
        const m = store.messages[j]
        if (
          m.role === 'user' &&
          m.type === 'text' &&
          !m.metadata?.isSystemNotice &&
          !m.metadata?.isInstructionInjection
        ) {
          // 插话说明不跟着重发：重发的是一条普通消息（运行时按那时的情形重新判断，见 midRunNote.ts）
          lastUserText = withoutMidRunNote(m.content, m.metadata?.inlineTokens)
          lastUserTokens = tokensWithoutMidRunNote(m.metadata?.inlineTokens)
          lastUserImages = sendableImages(m.metadata?.images)
          userMsgId = m.id
          break
        }
      }
      if (!userMsgId) return
      const host = getHostApi()
      if (!host) return // 渠道端只读：不可重新生成（会删历史）
      regeneratingRef.current = true
      try {
        // 当前对话换成该用户消息之前的 fork；列表不重拉，回退后的消息经视图同步推过来
        const { success } = await host.message.rollback({
          sessionId: activeSessionId,
          messageId: userMsgId
        })
        // 什么都没回退：不重发（PIN-02）—— 否则一次过期的点击会把那句话再发一遍
        if (!success) return
        // 回退销毁了 agent：init 只读地刷新 created（PIN-06）
        await getSessionChannelApi().agent.init({ sessionId: activeSessionId })
        // 重新发送（后端统一持久化用户消息）；透传原消息的内联 Token，
        // 否则含 {{shuvixInlineToken}} 标记的消息会以裸标记发给 LLM 且新落库消息丢失 metadata
        // 回退把那条用户消息从列表里拿掉了，重发又要等后端落库才回来 —— 先用乐观占位顶上
        store.touchSessionActive(activeSessionId)
        store.setPendingPrompt(
          activeSessionId,
          pendingPromptMessage(activeSessionId, lastUserText, {
            inlineTokens: lastUserTokens,
            images: lastUserImages.map(({ data, mimeType }) => ({ data, mimeType }))
          })
        )
        try {
          await getSessionChannelApi().agent.prompt({
            sessionId: activeSessionId,
            text: lastUserText,
            // 原消息带的图片一起重发：不带的话重新生成的那一轮模型就看不到图了
            images:
              lastUserImages.length > 0
                ? lastUserImages.map(({ data, mimeType }) => ({
                    type: 'image' as const,
                    data,
                    mimeType
                  }))
                : undefined,
            inlineTokens: lastUserTokens
          })
        } finally {
          // 与 InputArea 同一条纪律：占位只在这里收尾，不由 error 事件撤
          useChatStore.getState().setPendingPrompt(activeSessionId, null)
        }
      } finally {
        regeneratingRef.current = false
      }
    },
    [activeSessionId]
  )

  /**
   * 统一的"用户输入响应"入口。
   * 后端按 response.kind 路由到对应工具的挂起 Promise。
   * 副作用(如 rememberPath → 会话权限表)走 response.extra,由工具响应回调处理。
   */
  const handleInputResponse = useCallback(
    async (requestId: string, response: InputResponse) => {
      if (!activeSessionId) return
      await getSessionChannelApi().agent.respondToInput({
        sessionId: activeSessionId,
        requestId,
        response
      })
      // 询问落定后视图里就没有它了 → store 自动移除该 pending,无需本地手动清理
    },
    [activeSessionId]
  )

  /** 创建新会话（宿主能力；渠道端无此入口） */
  const handleNewChat = useCallback(async () => {
    const host = getHostApi()
    if (!host) return
    const session = await host.session.create()
    const sessions = await host.session.list()
    useChatStore.getState().setSessions(sessions)
    useChatStore.getState().setActiveSessionId(session.id)
  }, [])

  const canRollback = useChatStore((s) => selectRollbackCapable(s, activeSessionId))
  const canContinueFailedRun = useChatStore((s) => selectFailedRunContinuable(s, activeSessionId))
  const isAgentClosing = useChatStore(selectIsAgentClosing)

  const [continuingFor, setContinuingFor] = useState<string | null>(null)
  const continuingRef = useRef<number>(0)
  const nextContinueTokenRef = useRef<number>(0)
  useEffect(() => {
    if (continuingFor !== null && (continuingFor !== activeSessionId || !canContinueFailedRun)) {
      continuingRef.current = 0
      setContinuingFor(null)
    }
  }, [continuingFor, activeSessionId, canContinueFailedRun])

  const handleContinueFailedRun = useCallback(async () => {
    const sid = activeSessionId
    if (!sid || continuingRef.current !== 0 || selectIsAgentClosing(useChatStore.getState())) return
    const token = ++nextContinueTokenRef.current
    continuingRef.current = token
    setContinuingFor(sid)
    try {
      await getSessionChannelApi().agent.continue(sid)
    } catch {
      // 静默兜底：由 finally 恢复按钮可点（真实错误会经视图或发送错误呈现）
    } finally {
      if (continuingRef.current === token) {
        continuingRef.current = 0
        setContinuingFor((prev) => (prev === sid ? null : prev))
      }
    }
  }, [activeSessionId])

  const continuingFailedRun =
    (activeSessionId !== null && continuingFor === activeSessionId) || isAgentClosing

  return {
    handleRollback,
    pendingRollbackId,
    confirmRollback,
    cancelRollback,
    handleRegenerate,
    canRollback,
    handleContinueFailedRun,
    canContinueFailedRun,
    continuingFailedRun,
    handleInputResponse,
    handleNewChat
  } satisfies UseChatActionsReturn
}
