import type {
  RebuildSystemPromptResult,
  SystemPromptStatus
} from '@shuvix/chat-protocol/systemPromptStatus'
import type {
  SessionContextStatus,
  SystemPromptSectionDiff
} from '@shuvix/chat-protocol/contextStatus'
import type { AgentPreviewChange, ChatGateway } from './ChatGateway'
import type { RuntimeStatus } from '@shuvix/chat-protocol/events'
import { redactionDecision } from '../../services/redactionPolicySeam'
import {
  MAX_INSPECT_CHARS,
  MAX_RESOLVE_PLACEHOLDERS,
  cleanUserSecrets,
  isPlaceholder,
  type RedactionHint,
  type RedactionMarkInfo,
  type UserSecret
} from '@shuvix/chat-protocol/utils/redactionPlaceholders'
import type {
  AgentChangePreview,
  AgentInitResult,
  AgentNewSessionDefaults,
  AgentNewSessionDefaultsParams,
  AgentRuntimeInfo,
  ThinkingLevel,
  WithdrawQueuedResult
} from '../../types'
import type { InputRequest, InputResponse } from '@shuvix/chat-protocol/types/inputRequest'
import type { AgentCompactResult, WithdrawnInput } from '@shuvix/chat-protocol/chatApi'
import { sessionService } from '../../services/sessionService'
import type { AgentSession, DriveOptions } from '../../services/agentSession'
import { withDriverAttendance } from '../../services/driverAttendance'
import { detectSensitive, type InputSource } from '@shuvix/agent-runtime'
import type { JsonObject } from '@earendil-works/pi-durable'
import type { DrivingSessionRef } from '@shuvix/chat-protocol/types/inputRequest'
import {
  currentInputOrigin,
  getOperationContext,
  operationContext
} from '../../utils/operationContext'
import {
  suggestionGroupKey,
  suggestionToAccept,
  type AcceptSuggestionResult
} from '@shuvix/chat-protocol/suggestions'
import type { SuggestionRef } from '@shuvix/chat-protocol/types/inputOrigin'
import '../../tools/allTools'
import { getPlatformBuiltinToolEntries } from '../../services/toolRegistry'
import { messageService } from '../../services/messageService'
import { recordSessionThinkingLevel, storageRefusalOf } from '../../services/sessionStorage'
import { respondToUserInput } from '../../services/userInputBroker'
import { dbManager } from '../../services/builtinMcp/dbConnections'
import { widgetRegistry } from '../../services/widget/widgetRegistry'
import { widgetIdOfServer } from '@shuvix/chat-protocol/widgetServers'
import { sshDisconnectRuntime, sshRuntimeStatuses } from '../../services/builtinMcp/sshServer'
import { mcpService } from '../../services/mcpService'
import { isFixedBuiltinMcpToolEntry } from '../../services/builtinMcp/names'
import type { ChatMessage, InlineToken } from '@shuvix/chat-protocol/types/chatMessage'
import { resolveTokensForAgent } from '@shuvix/chat-protocol/utils/inlineTokens'
import { withSessionSender } from '@shuvix/chat-protocol/sessionSender'
import { withUserWords, type UserWordsQuote } from '@shuvix/chat-protocol/userWords'
import { withoutMidRunNote } from '@shuvix/chat-protocol/midRunNote'
import { withoutSystemTokens } from '@shuvix/chat-protocol/triggerEvent'
import { isDrivingOrigin } from '@shuvix/chat-protocol/types/inputOrigin'
import { sessionRuntimeRouter } from '../../services/sessionRuntimeRouter'
import { sessionRecords } from '../../services/sessionRecords'
import {
  AgentCreationError,
  SessionClosedError,
  WORK_PROFILE_NAME,
  type SubmitErrorCode
} from '@shuvix/agent-runtime'
import { agentService } from '../../services/agentService'
import { chatFrontendRegistry } from './ChatFrontendRegistry'
import { t } from '../../i18n'
import { createLogger } from '../../logger'

const log = createLogger('ChatGateway')

/** 会话打不开时报给界面的文案：旧格式会话只读；其余（会话不存在、退出中）沿用原来的那句 */
function unavailableSessionError(sessionId: string): string {
  return storageRefusalOf(sessionId) === 'legacy'
    ? t('chat.legacySessionReadOnly')
    : 'Agent 未初始化'
}

/**
 * 输入框发来的内联 Token（@ 引用、粘贴芯片、斜杠命令……）：LLM 收展开后的全文（树里的 user 消息即真理源）；
 * 标记态原文 + tokens 作为显示侧车按幂等键记下，投影层据此还原芯片气泡。prompt / steer / followUp 同一口径 ——
 * 运行中发的那条也是芯片，不退化成纯文本
 */
function composerTokens(
  text: string,
  inlineTokens: Record<string, InlineToken> | undefined
): { text: string; display: { content: string; tokens: Record<string, InlineToken> } | undefined } {
  if (inlineTokens === undefined || Object.keys(inlineTokens).length === 0) {
    return { text, display: undefined }
  }
  return {
    text: resolveTokensForAgent(text, inlineTokens),
    display: { content: text, tokens: inlineTokens }
  }
}

/**
 * ChatGateway 默认实现 — 聚合 Service 层，提供统一的会话级操作入口
 */
/** 回退之后原样重发、沿用来源的窗口（§19.7） */
const RESEND_WINDOW_MS = 120_000

/** 刚送出的提议在这段时间里不能再送一次（会话不在跑时；在跑时一直不能，见 sentSuggestions） */
const SUGGESTION_SEND_GRACE_MS = 10_000

export class DefaultChatGateway implements ChatGateway {
  /**
   * 回退掉一条父会话代发的用户消息之后，紧接着原样重发同一句 ——「重新生成」与「回退后原样发送」—— 沿用它的来源
   * （§19.7）：否则父会话写的话经一次重发就成了「人亲手打的」，被自动审查当成用户的意思。只在主进程里记，
   * 只会让重发的那句「更不算人话」，渲染端借不到它做别的。
   */
  private readonly resendSources = new Map<
    string,
    { text: string; ownWords?: string; source: InputSource; at: number }
  >()

  /**
   * 刚送出去的提议（会话 id + 组键 → 送出的时刻）：送出到那条用户消息出现在会话里之间有一段空档（steer 先排队，到下一步
   * 才落下；空闲时起的一轮也要等受理），这段时间里同一组再点一次不能再发一遍。记号只在**会话还在跑、或送出不到
   * `SUGGESTION_SEND_GRACE_MS`** 时算数：之后那句话要么已经在会话里（会话记录自己就把这组判成关闭），要么随回退 /
   * 撤回没了（卡片又开着，就该能再点）。没送出去时立刻撤掉
   */
  private readonly sentSuggestions = new Map<string, number>()

  // ─── Agent 对话 ──────────────────────────────

  startChat(sessionId: string): Promise<AgentInitResult> {
    return sessionService.initAgent(sessionId)
  }

  async prompt(
    sessionId: string,
    text: string,
    images?: Array<{ type: 'image'; data: string; mimeType: string }>,
    inlineTokens?: Record<string, InlineToken>,
    driveWithWords?: DriveOptions & { userWords?: UserWordsQuote },
    secrets?: UserSecret[]
  ): Promise<{ error?: string; code?: SubmitErrorCode }> {
    // 用户原话只属于这次发送的文字，不进运行时的驱动参数（那一份会随条目存下）
    const { userWords, ...driveOnly } = driveWithWords ?? {}
    const drive: DriveOptions | undefined = driveWithWords ? (driveOnly as DriveOptions) : undefined
    // 「重新生成」/ 回退后原样重发一条父会话代发的消息：沿用它的来源（§19.7）。只认紧接着的那一次、原文一字不差、
    // 两分钟之内 —— 改过的文字是人的话；不管用没用上、这次发送成不成都撤掉（在打开会话之前就取走），免得留给以后的某次发送
    // 采纳提议发的话不沿用：它的来源就是这次点击（连接 + 提议引用），哪怕碰巧与那条重发的原文相同
    const resend =
      drive === undefined && getOperationContext()?.suggestion === undefined
        ? this.resendSources.get(sessionId)
        : undefined
    this.resendSources.delete(sessionId)
    const resent =
      resend &&
      (resend.text === text || resend.ownWords === text) &&
      Date.now() - resend.at < RESEND_WINDOW_MS
        ? resend.source
        : undefined
    // 这条输入从哪来：其余的按这次操作的连接盖章（本机窗口、远程连接……，从不取载荷里的）。被驱动的发送由门面记
    // 驱动它的会话
    const source = drive === undefined ? (resent ?? currentInputOrigin()) : undefined

    // SRI 统一路由：远程运行环境会话直接经 sessionRuntimeRouter 转发，不打开宿主机本地 SessionHost
    if (sessionRuntimeRouter.isRemoteSession(sessionId)) {
      if (sessionRuntimeRouter.isMissingRuntimeEnv(sessionId)) {
        const error = t('chat.missingRuntimeEnvReadOnly')
        chatFrontendRegistry.broadcast({ type: 'error', sessionId, error })
        return { error }
      }
      let { text: promptText, display } = composerTokens(text, inlineTokens)
      if (drive !== undefined) {
        if (userWords) {
          ;({ text: promptText, display } = withUserWords(promptText, display, userWords))
        }
        ;({ text: promptText, display } = withSessionSender(
          promptText,
          display,
          this.senderOf(sessionId, drive.driven.parentId),
          { userWords: userWords !== undefined }
        ))
      }
      try {
        const result = await sessionRuntimeRouter.promptRemote(sessionId, promptText)
        if ('error' in result && result.error) {
          chatFrontendRegistry.broadcast({ type: 'error', sessionId, error: result.error })
        }
        return result
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        chatFrontendRegistry.broadcast({ type: 'error', sessionId, error: msg })
        return { error: msg }
      }
    }

    // lastActiveAt 与日历不在这里 bump：门面在用户条目落下时按条目 id 入账（当场落下的在 onAdmitted，
    // 排队之后被放下的在 onPlaced，P3-07）。打不开 / 被拒 / 被撤回的发送不会落进会话，却会误记一天。
    // 这里只打开会话；agent 在第一次发送时由运行时创建（打开会话 / 笔记本不创建）
    const session = await sessionService.ensureAgentSession(sessionId)
    if (!session) {
      const error = unavailableSessionError(sessionId)
      chatFrontendRegistry.broadcast({ type: 'error', sessionId, error })
      return { error }
    }

    let { text: promptText, display } = composerTokens(text, inlineTokens)
    // 别的会话发来的：模型要知道这不是用户说的、是哪条会话说的（sessionSender.ts）；父会话附了用户原话就先接上它
    // （userWords.ts），发送方说明随之只认领它上面那段
    if (drive !== undefined) {
      if (userWords) {
        ;({ text: promptText, display } = withUserWords(promptText, display, userWords))
      }
      ;({ text: promptText, display } = withSessionSender(
        promptText,
        display,
        this.senderOf(sessionId, drive.driven.parentId),
        { userWords: userWords !== undefined }
      ))
    }

    // 会话配置（档案、扩展能力、模型）在第一次发送创建 agent 时才读，所以「发送第一条消息前
    // 调整配置」的语义保持不变。

    // 用户消息不由网关落库：会话运行时把它作为条目追加。发送失败由门面报给界面。
    // 其它前端经会话视图（投影）看到这条用户消息，没有单独的用户消息事件。
    // 发送结果原样上交：子会话的驱动方靠它区分「没发出去」与「发出去了没回话」。
    // `drive` 只有子会话的驱动方（subSessionRunner，主进程内）给：幂等键 + driven-run 标记（P2-10）
    return await session.prompt(
      promptText,
      images,
      display,
      drive,
      source,
      cleanUserSecrets(secrets),
      // 人点的「重新生成」/ 原样重发：来源沿用原来那条（触发器、别的会话），但此刻有人在
      resent !== undefined
    )
  }

  steer(
    sessionId: string,
    text: string,
    secrets?: UserSecret[],
    inlineTokens?: Record<string, InlineToken>,
    images?: Array<{ type: 'image'; data: string; mimeType: string }>
  ): void {
    const origin = currentInputOrigin()
    const sent = composerTokens(text, inlineTokens)
    this.enqueue(sessionId, (session) =>
      // 没带图片就不递这一格（调用形状与从前一样）
      images && images.length > 0
        ? session.steer(sent.text, origin, cleanUserSecrets(secrets), sent.display, images)
        : session.steer(sent.text, origin, cleanUserSecrets(secrets), sent.display)
    )
  }

  async steerDriven(
    sessionId: string,
    text: string,
    drive: { requestId: string; parentId: string; userWords?: UserWordsQuote }
  ): Promise<{ error?: string; code?: SubmitErrorCode }> {
    const session = sessionService.getAgentSession(sessionId)
    if (!session) return { error: 'The session is not open', code: 'closed' }
    try {
      const quoted = drive.userWords ? withUserWords(text, undefined, drive.userWords) : undefined
      const sent = withSessionSender(
        quoted?.text ?? text,
        quoted?.display,
        this.senderOf(sessionId, drive.parentId),
        { userWords: quoted !== undefined }
      )
      const result = await session.admitSteer(sent.text, {
        requestId: drive.requestId,
        source: withDriverAttendance(sessionRecords.drivingSourceOf(sessionId, drive.parentId)),
        display: sent.display as unknown as JsonObject
      })
      return result.error ? { error: result.error, code: result.code } : {}
    } catch (error) {
      return { error: error instanceof Error ? error.message : String(error) }
    }
  }

  /** 发进 `sessionId` 的这条消息的发送方：`parentId` 那条会话，带它此刻的标题（只为显示） */
  private senderOf(sessionId: string, parentId: string): DrivingSessionRef {
    const title = sessionRecords.pick(parentId, ['title'])?.title
    return sessionRecords.drivingSourceOf(sessionId, parentId, title)
  }

  followUp(
    sessionId: string,
    text: string,
    secrets?: UserSecret[],
    inlineTokens?: Record<string, InlineToken>,
    images?: Array<{ type: 'image'; data: string; mimeType: string }>
  ): void {
    const origin = currentInputOrigin()
    const sent = composerTokens(text, inlineTokens)
    this.enqueue(sessionId, (session) =>
      // 没带图片就不递这一格（调用形状与从前一样）
      images && images.length > 0
        ? session.followUp(sent.text, origin, cleanUserSecrets(secrets), sent.display, images)
        : session.followUp(sent.text, origin, cleanUserSecrets(secrets), sent.display)
    )
  }

  async acceptSuggestion(sessionId: string, ref: SuggestionRef): Promise<AcceptSuggestionResult> {
    const key = `${sessionId}\n${suggestionGroupKey(ref.messageId, ref.toolCallId)}`
    if (this.recentlySent(key, sessionId)) return { success: false, reason: 'closed' }
    const found = suggestionToAccept(await messageService.listBySession(sessionId), ref)
    if (!found.ok) return { success: false, reason: found.reason }
    // 二次核对与送出之间没有 await 让出：同一组的第二次点击在这里就会撞上
    if (this.recentlySent(key, sessionId)) return { success: false, reason: 'closed' }
    this.sentSuggestions.set(key, Date.now())
    const release = (error: string): AcceptSuggestionResult => {
      this.sentSuggestions.delete(key)
      return { success: false, reason: 'failed', error }
    }
    // 来源 = 这次操作的连接 + 提议引用：在派生的操作上下文里发，网关的 prompt / steer 照常按它盖章
    const ctx = getOperationContext()
    const stamped = <T>(work: () => T): T =>
      ctx === undefined ? work() : operationContext.run({ ...ctx, suggestion: { ...ref } }, work)
    const live = sessionService.getAgentSession(sessionId)
    if (live?.isStreaming) {
      try {
        await stamped(() => live.steer(found.message, currentInputOrigin()))
        return { success: true }
      } catch (error) {
        return release(error instanceof Error ? error.message : String(error))
      }
    }
    // 空闲：起一轮。prompt 要等整轮结束才交回，所以不等它；出错由门面报给界面。出错就撤掉记号 —— 那句话若其实已经
    // 落进会话（运行中途才失败），会话里的记录照样把这组提议判成关闭，撤掉记号不会让它被发第二遍
    void stamped(() => this.prompt(sessionId, found.message))
      .then((result) => {
        if (result.error !== undefined) release(result.error)
      })
      .catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error)
        release(message)
        log.warn(`accept suggestion failed session=${sessionId}: ${message}`)
      })
    return { success: true }
  }

  /** 这组提议刚送出过、记号还算数（见 sentSuggestions）；不算数的顺手清掉 */
  private recentlySent(key: string, sessionId: string): boolean {
    const at = this.sentSuggestions.get(key)
    if (at === undefined) return false
    if (
      Date.now() - at < SUGGESTION_SEND_GRACE_MS ||
      sessionService.getAgentSession(sessionId)?.isStreaming
    ) {
      return true
    }
    this.sentSuggestions.delete(key)
    return false
  }

  async withdrawQueued(sessionId: string, submissionId: number): Promise<WithdrawQueuedResult> {
    // 不规范的 id 不碰运行时（IPC 载荷不可信：'3'、1.5、NaN、0、负数）
    if (!Number.isSafeInteger(submissionId) || submissionId <= 0) return 'not_found'
    // 只对打开着的会话：撤回只对一条正在用的会话有意义，网关不为它打开 / peek 会话
    const session = sessionService.getAgentSession(sessionId)
    if (!session) return 'not_found'
    const result = await session.withdrawQueued(submissionId)
    return result === 'closed' ? 'not_found' : result
  }

  takeWithdrawnInput(sessionId: string, submissionId: number): WithdrawnInput | undefined {
    return sessionService.getAgentSession(sessionId)?.takeQueuedInput(submissionId)
  }

  /**
   * 两条队列（steer / followUp）共用的入队骨架。
   *
   * 只交给打开着的会话：插话 / 追加只对一条正在用的会话有意义，网关不为它打开会话。
   * 被拒（模型被拒、会话已关……）的文案报给界面。
   */
  private enqueue(sessionId: string, push: (session: AgentSession) => Promise<void>): void {
    const session = sessionService.getAgentSession(sessionId)
    if (!session) {
      chatFrontendRegistry.broadcast({ type: 'error', sessionId, error: 'Agent 未初始化' })
      return
    }
    void push(session).catch((error: unknown) => {
      chatFrontendRegistry.broadcast({
        type: 'error',
        sessionId,
        error: error instanceof Error ? error.message : String(error)
      })
    })
  }

  async abort(sessionId: string): Promise<{ success: boolean }> {
    // harness 会把带 stopReason='aborted' 的部分消息正常落成 entry，
    // 不再需要网关回传「抢救出来的半条消息」。
    await sessionService.getAgentSession(sessionId)?.abort()
    return { success: true }
  }

  async continue(sessionId: string): Promise<{ error?: string; code?: SubmitErrorCode }> {
    // 只 get / peek（PIN-16）：「继续」作用在一条已经存在的存储上，绝不为它建存储
    const session =
      sessionService.getAgentSession(sessionId) ??
      (await sessionService.peekAgentSession(sessionId))
    if (!session) return {}
    return await session.continue()
  }

  // ─── 交互响应 ─────────────────────────────────

  respondToInput(
    _sessionId: string,
    requestId: string,
    response: InputResponse,
    meta?: { clientId?: string }
  ): boolean {
    // broker 按 requestId 找归属（各参与方各自认领）。**不拿 sessionId 去选参与方** —— 那等于
    // 把前端以为的归属当成真相。
    //
    // 无人认领 = 请求早已被取消（会话停了、run 超时了）或别的前端先答了：不再补发「已落定」
    // （P3-08）—— 待答卡片来自视图的 `asks`，询问一落定视图就不再有它，每个前端的卡片自己消失。
    // broker 记一行「没人认领」的日志
    const answer =
      (response?.kind === 'other' || response?.kind === 'choice') && response.secrets !== undefined
        ? { ...response, secrets: cleanUserSecrets(response.secrets) ?? [] }
        : response
    return respondToUserInput(requestId, answer, meta)
  }

  pendingAskCounts(): Record<string, number> {
    return sessionService.pendingAskCounts()
  }

  pendingInputs(): Record<string, InputRequest[]> {
    return sessionService.pendingInputs()
  }

  /** 此刻这一轮无人值守的会话（只看开着的）：新来的前端补头部图标的状态 */
  unattendedSessions(): string[] {
    return sessionService.unattendedSessions()
  }

  /** 用户说「我在这儿」：这条会话的这一轮从此有人值守（没开着 = 无事可做） */
  attend(sessionId: string): { success: boolean } {
    const session = sessionService.getAgentSession(sessionId)
    session?.attend()
    return { success: session !== undefined }
  }

  // ─── 运行时调整 ────────────────────────────────

  /**
   * 以下两个 setter 是模型类运行配置的**唯一写入口**（会话设置 `settings.model` / `.thinkingLevel`）。
   *
   * 有 agent 的时候当场重配它（2026-10-26：从下一次请求起用新模型，运行中也是）；那个 agent 用不了这个
   * 模型 → 拒绝、什么也不写（sessionService.setModel）。会不会打穿提示词缓存由界面先经 previewChange 问。
   *
   * 思考档位不在此列：设置恒写；有 agent 时再现场交给它（下一次请求生效）—— 会话开着直接给，
   * 没开着但锁着就 peek 打开再给（PIN-07），没锁就等下一次创建时读设置。
   */
  async setModel(sessionId: string, provider: string, model: string): Promise<boolean> {
    return sessionService.setModel(sessionId, provider, model)
  }

  async previewAgentChange(
    sessionId: string,
    change: AgentPreviewChange
  ): Promise<AgentChangePreview> {
    return sessionService.previewAgentChange(sessionId, change)
  }

  newSessionDefaults(params: AgentNewSessionDefaultsParams): AgentNewSessionDefaults {
    return sessionService.newSessionDefaults(params)
  }

  async systemPromptStatus(sessionId: string): Promise<SystemPromptStatus> {
    return sessionService.systemPromptStatus(sessionId)
  }

  async contextStatus(sessionId: string): Promise<SessionContextStatus> {
    return sessionService.contextStatus(sessionId)
  }

  async systemPromptDiff(
    sessionId: string,
    key: import('@shuvix/chat-protocol/systemPromptStatus').SystemPromptSectionKey
  ): Promise<SystemPromptSectionDiff | null> {
    return sessionService.systemPromptDiff(sessionId, key)
  }

  async rebuildSystemPrompt(sessionId: string): Promise<RebuildSystemPromptResult> {
    return sessionService.rebuildSystemPrompt(sessionId)
  }

  async compact(sessionId: string, instructions?: string): Promise<AgentCompactResult> {
    return sessionService.compactSession(sessionId, instructions)
  }

  async destroyAgent(sessionId: string): Promise<void> {
    // invalidate 而非 destroy：会话还在，下一条消息照常重建。会话级资源（内置能力服务器、
    // 决策日志、审查计数、hook 派发）随会话而不随运行时，这里一样都不碰。冻结的系统提示词也不碰：
    // 历史状态不变，换它是「重建系统提示词」的事（2026-11-06）
    await sessionService.invalidateAgent(sessionId)
  }

  async setThinkingLevel(sessionId: string, level: ThinkingLevel): Promise<void> {
    await recordSessionThinkingLevel(sessionId, level)
    const agent =
      sessionService.getAgentSession(sessionId) ??
      (sessionService.hasAgentRuntime(sessionId)
        ? await sessionService.peekAgentSession(sessionId)
        : undefined)
    if (agent) await agent.setThinkingLevel(level)
  }

  /**
   * 根 agent 的运行时快照（P3-06）：系统提示词与下一次请求逐字节相同、工具按请求次序、模型、活的思考档位。
   *
   *  - 不带 `ensure`：只读已有的 agent —— 会话开着读门面；没开着但锁着（LRU 关掉了）就 peek 打开再读
   *    （PIN-03，与 setThinkingLevel 同一口径；从不新建存储、从不续跑）；没锁 → null。
   *  - 带 `ensure`：打开会话（必要时建存储）→ 创建 agent（上锁，**不请求 LLM**、不续跑被中断的 run）→ 读。
   *    没有可用模型 / 创建被取消 → null 并记警告（PIN-01：这不是一次发送，不报 error 事件）；会话不存在 /
   *    旧格式 / 退出中 → null；其余创建失败原样上抛（IPC 拒绝）。
   */
  async getAgentInfo(
    sessionId: string,
    options?: { ensure?: boolean }
  ): Promise<AgentRuntimeInfo | null> {
    if (sessionRuntimeRouter.isRemoteSession(sessionId)) {
      const existing = await sessionRuntimeRouter.getRemoteRuntimeInfo(sessionId)
      if (existing || !options?.ensure) return existing
      try {
        return await sessionRuntimeRouter.createAgentRemote(sessionId)
      } catch (error) {
        log.warn(`getInfo ensure (remote): agent not created session=${sessionId}: ${error}`)
        return null
      }
    }
    if (options?.ensure) {
      const session = await sessionService.ensureAgentSession(sessionId)
      if (!session) return null
      try {
        await session.createAgent()
      } catch (error) {
        if (error instanceof AgentCreationError && error.code !== 'extra_tools') {
          log.warn(`getInfo ensure: agent not created session=${sessionId}: ${error.message}`)
          return null
        }
        if (error instanceof SessionClosedError) return null
        throw error
      }
      return await session.getRuntimeInfo()
    }
    const session =
      sessionService.getAgentSession(sessionId) ??
      (sessionService.hasAgentRuntime(sessionId)
        ? await sessionService.peekAgentSession(sessionId)
        : undefined)
    return (await session?.getRuntimeInfo()) ?? null
  }

  // ─── 消息操作 ─────────────────────────────────

  async listMessages(sessionId: string): Promise<ChatMessage[]> {
    return await messageService.listBySession(sessionId)
  }

  async listCompactedMessages(sessionId: string, compactionId: string): Promise<ChatMessage[]> {
    return await messageService.listCompacted(sessionId, compactionId)
  }

  async listCompactedUserIndex(
    sessionId: string,
    compactionId: string
  ): Promise<import('@shuvix/chat-protocol/types/chatMessage').CompactedUserMessage[]> {
    return await messageService.listCompactedUserIndex(sessionId, compactionId)
  }

  async clearMessages(sessionId: string): Promise<void> {
    // PIN-08：先销毁 agent（中止还在跑的 run、广播 agent_closing 一对），再关掉并删掉存储、镜像归位
    await sessionService.invalidateAgent(sessionId)
    await messageService.clear(sessionId)
  }

  /**
   * 回退到某条消息之前（P3-10b）：交给运行时的 `rollbackTo` —— 它先只读地校验目标，合格才停下在跑的 run、
   * 销毁 agent（`agent_closing` 一对）、建 fork；不合格什么都不动。所以这里**不**预先 invalidate（PIN-03）：
   * 那样一个无效目标也会把在跑的 run 停掉。真回退了再清桌面侧随 agent 的状态（fileTime 的「已读」记录），
   * 运行时的销毁不管这一份。旧格式会话只读、id 不是条目 id、目标不在 → false，什么都不动。
   */
  async rollbackMessage(sessionId: string, messageId: string): Promise<boolean> {
    // 每次回退都换掉上一次留下的记录：沿用只属于「紧接着这次回退」的那一次发送
    this.resendSources.delete(sessionId)
    const resend = await this.sourceOfMessage(sessionId, messageId)
    const rolledBack = await messageService.rollbackToMessage(sessionId, messageId)
    if (rolledBack) sessionService.clearAgentScopedState(sessionId)
    if (rolledBack && resend) this.resendSources.set(sessionId, { ...resend, at: Date.now() })
    return rolledBack
  }

  /**
   * 回退掉的那条用户消息若是别的会话代发的（父会话、或被授权的别的会话，有来源记录），交回它的原文与来源 ——
   * 紧接着原样重发时沿用（见 `resendSources`）。读不了就当没有（重发照旧当作人发的 —— 与改动之前一样）。
   */
  private async sourceOfMessage(
    sessionId: string,
    messageId: string
  ): Promise<{ text: string; ownWords?: string; source: InputSource } | undefined> {
    try {
      // 远程运行环境会话由 Guest 独占 .sqlite 句柄，不经宿主机 peekAgentSession 并发打开
      if (sessionRuntimeRouter.isRemoteSession(sessionId)) return undefined
      const agent =
        sessionService.getAgentSession(sessionId) ??
        (await sessionService.peekAgentSession(sessionId))
      if (!agent) return undefined
      const sources = await agent.inputSources()
      const source = sources.get(messageId)
      if (!source) return undefined
      const message = (await agent.sessionView()).messages.find((m) => m.id === messageId)
      if (message?.role !== 'user') return undefined
      const tokens = message.metadata?.inlineTokens
      return {
        // 重新生成发回来的不带插话说明（useChatActions）：比对的原文也不带，否则运行中发来的那条对不上、丢了来源
        text: withoutMidRunNote(message.content, tokens),
        // 别的会话发来的那条，回填草稿再发时只剩原文（发送方 Token 不进草稿）：同样沿用，否则它经一次重发就成了人的话。
        // 触发消息不算（RS-15：那段话写在 bot 文件里，回填再发是人发的）
        ...(isDrivingOrigin(source)
          ? { ownWords: withoutSystemTokens(message.content, tokens) }
          : {}),
        source
      }
    } catch {
      return undefined
    }
  }

  // ─── 自动脱敏 ──────────────────────────────────

  async resolveRedactions(
    sessionId: string,
    placeholders: string[]
  ): Promise<Record<string, RedactionMarkInfo>> {
    const wanted = (Array.isArray(placeholders) ? placeholders : [])
      .filter((p): p is string => typeof p === 'string' && isPlaceholder(p))
      .slice(0, MAX_RESOLVE_PLACEHOLDERS)
    const result: Record<string, RedactionMarkInfo> = {}
    if (wanted.length === 0) return result
    const agent =
      sessionService.getAgentSession(sessionId) ??
      (await sessionService.peekAgentSession(sessionId))
    const redaction = agent?.durable.redaction
    if (!agent || !redaction) return result
    const table = await redaction.table()
    for (const placeholder of wanted) {
      const item = table.get(placeholder)
      if (!item) continue
      result[placeholder] =
        item.value === undefined
          ? { category: item.category }
          : { category: item.category, value: item.value }
    }
    return result
  }

  async inspectRedactions(params: {
    sessionId?: string
    provider?: string
    model?: string
    texts: string[]
  }): Promise<RedactionHint[][]> {
    const texts = (Array.isArray(params?.texts) ? params.texts : [])
      .slice(0, MAX_INSPECT_TEXTS)
      .map((text) => (typeof text === 'string' ? text.slice(0, MAX_INSPECT_CHARS) : ''))
    const none = (): RedactionHint[][] => texts.map(() => [])
    if (texts.every((text) => text.length < 3)) return none()
    const sessionId =
      typeof params.sessionId === 'string' && params.sessionId ? params.sessionId : undefined
    const agent = sessionId
      ? (sessionService.getAgentSession(sessionId) ??
        (await sessionService.peekAgentSession(sessionId)))
      : undefined
    const redaction = agent?.durable.redaction
    // 按哪个模型判：会话锁住的、会话设定的（同 resolveRedactions），还没有会话就是输入框选着的
    const model =
      agent?.durable.lock?.model ??
      (sessionId
        ? await sessionService
            .resolveRunConfig(sessionId)
            .then((config) =>
              config?.model
                ? { provider: config.model.provider, modelId: config.model.model }
                : undefined
            )
            .catch(() => undefined)
        : undefined) ??
      (typeof params.provider === 'string' && typeof params.model === 'string'
        ? { provider: params.provider, modelId: params.model }
        : undefined)
    if (!model) return none()
    let decision: ReturnType<typeof redactionDecision>
    try {
      decision = redactionDecision({
        sessionId: sessionId ?? '',
        provider: model.provider,
        model: model.modelId
      })
    } catch {
      return none()
    }
    // 整个请求都拒发、或这个模型不脱敏：提示没有意义
    if (decision.blocked || !decision.applies) return none()
    const table = redaction ? await redaction.table() : undefined
    const hints: RedactionHint[][] = []
    for (const text of texts) {
      const out: RedactionHint[] = []
      for (const f of detectSensitive(text, table?.known)) {
        let action: string
        try {
          action = decision.disclose({ category: f.category, rule: f.rule, value: f.value })
        } catch {
          action = 'redact'
        }
        if (action === 'send') continue
        if (redaction && (await redaction.isAsWritten(f.value))) continue
        out.push({ start: f.start, end: f.end, category: f.category })
      }
      hints.push(out)
    }
    return hints
  }

  // ─── 运行时资源 ──────────────────────────────────

  async getRuntimeStatuses(sessionId: string): Promise<Record<string, RuntimeStatus>> {
    const result: Record<string, RuntimeStatus> = {}

    const db = dbManager.runtimeStatus(sessionId)
    if (db) result['db'] = db

    // 每台连着的 ssh 主机一枚（`ssh:<alias>`）—— 没有这一份，切走再切回 / 刷新窗口后胶囊就没了。
    // 异步：会话名下有 socket 时要读 ~/.ssh/config，那次读不能挂住主进程（会话没有 socket 则根本不读）
    Object.assign(result, await sshRuntimeStatuses(sessionId))

    return result
  }

  async destroyRuntime(sessionId: string, runtimeId: string): Promise<{ success: boolean }> {
    const broadcastDestroy = (): void => {
      chatFrontendRegistry.broadcast({
        type: 'runtime_event',
        sessionId,
        runtimeId,
        status: null
      })
    }

    // ssh 胶囊（`ssh:<alias>`）：真的断开那一台。本来就没连着（master 空闲到点已自己退出）
    // 也照样收掉胶囊 —— 它亮着本身就是过时的
    const sshClosed = sshDisconnectRuntime(sessionId, runtimeId)
    if (sshClosed) {
      await sshClosed
      broadcastDestroy()
      return { success: true }
    }
    if (runtimeId === 'db') {
      if (!dbManager.getConnectionInfo(sessionId)) return { success: false }
      await dbManager.disconnect(sessionId)
      broadcastDestroy()
      return { success: true }
    }
    return { success: false }
  }

  // ─── 工具发现 ──────────────────────────────────

  async listTools(
    sessionId?: string,
    options?: { profile?: string }
  ): Promise<
    Array<{
      name: string
      label: string
      hint?: string
      group?: string
      defaultEnabled?: boolean
      serverStatus?: string
      isBuiltin?: boolean
      isWidget?: boolean
      declaredBy?: string
    }>
  > {
    // 已上锁优先使用档案快照：原文件被删除或修改也不能改变这条会话的默认声明。
    const locked = sessionId ? await sessionService.lockedAgentToolDefaults(sessionId) : undefined
    const profileName = locked
      ? undefined
      : sessionId
        ? sessionService.resolveAgentProfileName(sessionId)
        : options?.profile || WORK_PROFILE_NAME
    const profile = locked ?? (profileName ? agentService.getProfile(profileName) : undefined)
    const declared = new Set(profile?.tools)
    const declaredBy = (name: string): string | undefined =>
      declared.has(name) ? profile?.displayName || profileName : undefined
    /** 内置工具（从注册表读取，system 分组不在 UI 中展示；另一个平台的版本不在这台机器上） */
    const builtinTools = getPlatformBuiltinToolEntries()
      .filter((e) => e.group !== 'system' && !e.hidden)
      .map((e) => ({
        name: e.name,
        label: e.getLabel(),
        hint: e.getHint(),
        group: e.group,
        // wire 契约保留：defaultEnabled 由会话档案清单派生（注册表字段已退役）
        defaultEnabled: declared.has(e.name)
      }))
    // 过去的 "plugin 工具" (postgres / python) 已合并进 builtinTools，无需再单独拼接
    const merged = builtinTools

    /**
     * MCP 工具。固定内置能力服务器（browser / ssh / database / chrome）由基座档案默认挂载并收拢进
     * codemode，不再出现在项目与会话的配置选择器里；这里只列用户添加的第三方 MCP 与小组件（widget-*）。
     */
    const mcpTools = mcpService
      .getAllToolInfos()
      .filter((info) => !isFixedBuiltinMcpToolEntry(info.name))
      .map((info) => {
        // 组件也是一台服务器：显示它的名字和说明，不算内置（内置的记号和排序是给随产品发布的那几台的）
        const widgetId = widgetIdOfServer(info.name.slice('mcp:'.length))
        const widget = widgetId === undefined ? undefined : widgetRegistry.findById(widgetId)
        return {
          name: info.name,
          label: widget?.name || info.label,
          ...(widget?.description ? { hint: widget.description } : {}),
          group: info.group,
          serverStatus: info.serverStatus,
          isBuiltin: widgetId === undefined ? info.isBuiltin : false,
          ...(widgetId === undefined ? {} : { isWidget: true }),
          declaredBy: declaredBy(info.name)
        }
      })
    // 技能不在这里：启用着的全部上带 `skill` 工具的 agent 的货架，没有按会话的勾选（2026-10-28）
    return [...merged, ...mcpTools]
  }
}

/** 全局单例 */
export const chatGateway = new DefaultChatGateway()

/** 一次 inspect 最多看几段文本（正文与几块粘贴芯片） */
const MAX_INSPECT_TEXTS = 20
