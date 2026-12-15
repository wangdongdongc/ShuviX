import {
  clearReviewState,
  clearSessionDecisions,
  readInputSources,
  SessionClosedError,
  type AdmitOptions,
  type AdmitResult,
  type ComposerInput,
  type DrivenRun,
  type DrivenSendOptions,
  type DurableSession,
  type InlineTokensSidecar,
  type InputResponseMeta,
  type InputSource,
  type LastAnswer,
  type NotifyOptions,
  type RequestState,
  type SubmitResult,
  type TaskLiveness,
  type UserSecret,
  type WithdrawResult
} from '@shuvix/agent-runtime'
import type { JsonObject, UserInput } from '@earendil-works/pi-durable'
import type { WithdrawnInput } from '@shuvix/chat-protocol/chatApi'
import type { ChatMessage } from '@shuvix/chat-protocol/types/chatMessage'
import { isDrivingOrigin, type InputOrigin } from '@shuvix/chat-protocol/types/inputOrigin'
import type { InputRequest, InputResponse } from '@shuvix/chat-protocol/types/inputRequest'
import { withDriverAttendance } from './driverAttendance'
import { tokensWithoutSystemTokens, withoutSystemTokens } from '@shuvix/chat-protocol/triggerEvent'
import { resolveTokensForAgent } from '@shuvix/chat-protocol/utils/inlineTokens'
import { cleanUserSecrets } from '@shuvix/chat-protocol/utils/redactionPlaceholders'
import type { SessionView } from '@shuvix/chat-protocol/types/sessionView'
import { chatFrontendRegistry } from '../frontend/core/ChatFrontendRegistry'
import { t } from '../i18n'
import { createLogger } from '../logger'
import type { AgentRuntimeInfo, ThinkingLevel } from '../types'
import { clearSession as clearFileTimeSession } from '../utils/toolUtils/fileTime'
import { hookService, hookTriggers } from './hookService'
import { recordUserEntry } from './sessionDayPromptService'
import { getSessionHost } from './sessionHost'
import { carryRedactions } from './redactionCarry'
import { acceptedCardValues, stashCardValues } from './cardValues'
import { sessionRecords } from './sessionRecords'
import { keepSentImages } from './fileLibrary'
import { isChromeTabSessionSettings } from '@shuvix/chat-protocol/chromeTabSession'
import { sessionRuntimeRouter } from './sessionRuntimeRouter'
import { sessionSignalsReady } from './sessionSignalSeams'
// 仅在方法体内调用：sessionService 也 import 本模块，ESM 活绑定下无初始化环
import { sessionService } from './sessionService'
import { buildTurnCompletedFacts, isDefaultTitle } from './sessionTriggerFacts'

const log = createLogger('AgentSession')

/** 模型被拒（K4）的界面文案：运行时的原因（点名 provider 显示名与模型 id）套一层本地化 */
export function noModelErrorText(reason: string): string {
  return t('chat.agentNoModel', { reason })
}

/**
 * 发送失败要不要报给界面（裁决 PIN-15）：模型被拒、模型请求失败、run 意外失败 / 接不上、未知原因 →
 * 报（投影还没接上，不报用户就什么都看不见）；忙、会话已关 → 不报（调用方自己知道）。
 * 被中止 / 创建被取消本来就是 `{}`，不是错误。返回要广播的文案，undefined = 不报。
 *
 * `queued`（P2-09 PIN-04，P2-10）：重新挂上的那条输入还排在收件箱里，没有 run 会带走它 —— 它没丢，
 * 跟着下一条消息出去。运行时的原文只说 requestId，换成用户读得懂的那句。
 */
export function reportableError(result: SubmitResult): string | undefined {
  if (!result.error) return undefined
  if (result.code === 'busy' || result.code === 'closed') return undefined
  // 模型侧的失败是会话里的一条错误条目（投影成 error_event，经视图上屏）：再发一条 `error` 事件，界面上
  // 就是两行同一个错误（本地错误行 + 视图里那行，P3-08 PIN-02 / F8）。只报没有条目的错误
  if (result.code === 'model_error') return undefined
  if (result.code === 'no_model') return noModelErrorText(result.error)
  if (result.code === 'queued') return t('chat.requestStillQueued')
  return result.error
}

/**
 * 被父会话驱动的发送（子会话，P2-10）：幂等键 `subsession:<父会话>:<任务>` + driven-run 标记。
 * 只有主进程（subSessionRunner）给 —— IPC 的 `agent:prompt` 从不带它。
 */
export interface DriveOptions {
  requestId: string
  driven: DrivenSendOptions
}

/** 为撤回记着的排队输入至多这么多条（撤回与落下都会清，这只是兜底） */
const QUEUED_INPUT_LIMIT = 64

/** 文字 + 图片 → 交给运行时的用户输入（没有图片就是那段文字） */
function inputWithImages(
  text: string,
  images: Array<{ type: 'image'; data: string; mimeType: string }> | undefined
): UserInput {
  return images && images.length > 0 ? [{ type: 'text', text }, ...images] : text
}

/** steer / followUp 被拒时交给调用方的错误文案（模型被拒同样本地化） */
function admissionErrorText(result: AdmitResult): string {
  return result.code === 'no_model' ? noModelErrorText(result.error!) : result.error!
}

/** 门面缓存：同一个 DurableSession 实例永远拿到同一个门面（会话被关掉重开 = 新实例 = 新门面） */
const facades = new WeakMap<DurableSession, AgentSession>()

/**
 * AgentSession —— 一条会话（pi-durable 存储 + Harness）的桌面门面，公共面与切换前一致。
 *
 * 会话语义都在运行时的 DurableSession 里：锁（「有没有 agent」，没锁时第一次发送先创建，K3）、
 * 通知路由（运行中 steer / 空闲自动续跑 + 500ms 合并窗口 / 显式喊停之后只写不跑 / 被中断推迟）、
 * 中断会话上的发送策略、询问的挂起与中止顺序。这里**不再**有第二份。
 *
 * 门面只留桌面自己的事：
 *  - hook 埋点：`session.prompt-accepted`（输入被受理那一刻，`onAdmitted`）与 `session.turn-completed`
 *    （受理过的发送 / 续上被中断工作的 `continue()` 落定之后；被拒的不发，自动续跑不发，空闲上的
 *    `continue()` 无操作不发 —— PIN-19 / P3-12 PIN-15），payload 是会话事实；
 *  - 用户条目落下即入账活跃时间与日历（P3-07 PIN-15/16）：按 `pi.user` 条目 id（= 界面消息 id）记 ——
 *    当场落下的在 `onAdmitted{entryId}`，排进队列的在 `onPlaced`（被撤回的从不记）；prompt / steer /
 *    followUp 都记；
 *  - 发送失败报给界面（PIN-15；运行时不广播）；
 *  - 销毁 agent / 删除会话时的桌面清理：fileTime、（删除时）决策日志与审查状态、
 *    hook 派发出去的 run。ssh / MCP 等内置能力服务器的寿命归会话，由 sessionService.delete 经
 *    `mcpService.closeSession` 释放（PIN-23）。
 *
 * bot 会话的「正文视同已读」（`recordRead`）不在这里：P1-11 的 `PromptHost.resolveBotContext` 每次
 * 解析出 bot 段落时授予，是唯一的授予点。
 *
 * 只经 `AgentSession.of(durable)` 取得；会话由 SessionHost 打开 / 关闭（sessionService 的
 * getAgentSession / ensureAgentSession）。
 */
export class AgentSession {
  readonly sessionId: string

  /**
   * 最近开跑的那一轮是谁发起的（`prompt` 受理时记下，自动续跑清掉）—— 已读用：别的会话驱动的一轮跑完不算
   * 「新回复」（docs/inbox-read-state-design.md D3）。排在后面的 followUp 起的那一轮沿用上一轮的（近似）
   */
  private runOrigin: InputOrigin | undefined
  /** 输入框发来、还排着的 steer / followUp（submission id → 撤回时交回界面的那一份），见 `trackQueued` */
  private readonly queuedInputs = new Map<number, WithdrawnInput>()
  get lastRunOrigin(): InputOrigin | undefined {
    return this.runOrigin
  }

  private constructor(readonly durable: DurableSession) {
    this.sessionId = durable.sessionId
  }

  /** 某个打开着的 DurableSession 的门面（缓存） */
  static of(durable: DurableSession): AgentSession {
    let facade = facades.get(durable)
    if (!facade) {
      facade = new AgentSession(durable)
      facades.set(durable, facade)
    }
    return facade
  }

  // ─── 发送 ──────────────────────────────────────

  /**
   * 发送一条用户消息（可附图）并等这一轮落定。结果原样上交（`{}` 或 `{ error, code }`）：调用方要能区分
   * 「没发出去」与「发出去了没回话」—— 子会话的驱动方据此报错而不是假装排队。
   */
  async prompt(
    text: string,
    images?: Array<{ type: 'image'; data: string; mimeType: string }>,
    display?: InlineTokensSidecar,
    drive?: DriveOptions,
    /**
     * 不是被驱动的发送时这条输入从哪来：网关按这次操作的连接盖的章（本机窗口、远程连接……），或回退后原样重发一条
     * 父会话代发的消息时沿用的来源（§19.7）。被驱动的发送不看它，记驱动它的会话
     */
    source?: InputOrigin,
    /** 输入框发来的（docs/auto-redaction-design.md §14）：只把这些换成占位符，其余照原样 */
    secrets?: UserSecret[],
    /** 来源是机器的、却是人此刻亲手重发的（「重新生成」/ 回退后原样重发）：这一轮算有人值守 */
    humanPresent?: boolean
  ): Promise<SubmitResult> {
    // 不记正文：用户可能把密码贴在里面，日志不经脱敏
    log.info(`prompt session=${this.sessionId} chars=${text.length} images=${images?.length || 0}`)

    // SRI 统一路由：绑定了远程运行环境的会话经 sessionRuntimeRouter 转发
    if (sessionRuntimeRouter.isRemoteSession(this.sessionId)) {
      let initialView: SessionView | undefined
      try {
        const proj = await this.durable.projector()
        const lease = proj.acquire()
        initialView = lease.state.value
        lease.release()
      } catch {
        initialView = undefined
      }
      const host = getSessionHost()
      if (host.get(this.sessionId)) {
        await host.close(this.sessionId)
      }
      try {
        const result = await sessionRuntimeRouter.promptRemote(this.sessionId, text, initialView)
        this.reportFailure(result)
        return result
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        chatFrontendRegistry.broadcast({ type: 'error', sessionId: this.sessionId, error: msg })
        return { error: msg }
      }
    }
    const content = inputWithImages(text, images)
    // 会话信号先就绪（PIN-09）：投影句柄挂上之前开跑的一轮没有 agent_start / agent_end
    await sessionSignalsReady(this.sessionId)
    let admitted = false
    // 来源（§19.7）：被驱动的发送记驱动它的会话（父会话或被授权的别的会话）—— 这条「用户消息」不是人打的
    const origin =
      drive === undefined
        ? source
        : withDriverAttendance(
            sessionRecords.drivingSourceOf(this.sessionId, drive.driven.parentId)
          )
    const dayPrompt = this.dayPromptCallbacks(origin)
    // 发送的图片进文件库（docs/file-library-design.md §5），挂在落下的那条用户消息上
    const keepImages = images && images.length > 0 ? this.libraryImageCallback(images) : undefined
    // 别的会话发进来的话里有它的占位符：先把对照表项带过来（自动脱敏 §5.3）
    await carryFromDriver(origin, this.sessionId, text)
    // 受理回调交给 hook 的提示词（起标题的 agent 要发给模型）也得是换过的：输入框交来的值先在这里换一遍，运行时里
    // 再换同一批是幂等的（§14）
    const redaction = this.durable.redaction
    const admittedText =
      secrets !== undefined && secrets.length > 0 && redaction !== undefined
        ? (await redaction.maskComposerTexts([text], secrets))[0]
        : origin !== undefined && isDrivingOrigin(origin) && display !== undefined
          ? // 别的会话发来的（含回退后原样重发）：hook 拿到的是那句话本身，不带系统写的发送方说明（起标题的 agent 会照着它起名）
            resolveTokensForAgent(
              withoutSystemTokens(display.content, display.tokens),
              tokensWithoutSystemTokens(display.tokens)
            )
          : text
    // 重新挂上（已有的 requestId）时运行时不调受理回调（P2-09 PIN-02）：埋点 / 入账都不会重复
    const result = await this.durable.submitUser(content, {
      ...(display === undefined ? {} : { display: display as unknown as JsonObject }),
      ...(secrets === undefined ? {} : { composer: { secrets } }),
      ...(drive === undefined
        ? origin === undefined
          ? {}
          : { source: origin }
        : { requestId: drive.requestId, driven: drive.driven, source: origin }),
      ...(humanPresent === true ? { humanPresent: true } : {}),
      onAdmitted: (info) => {
        admitted = true
        this.runOrigin = origin
        dayPrompt.onAdmitted(info)
        keepImages?.(info.entryId)
        this.onPromptAdmitted(admittedText, origin)
      },
      onPlaced: (info) => {
        dayPrompt.onPlaced(info)
        keepImages?.(info.entryId)
      }
    })
    // 轮结束埋点只给受理过的发送（不 await；payload 组装失败只记日志，绝不影响会话主流程）
    if (admitted) {
      void this.fireTurnCompleted().catch((err) => log.warn(`turn-completed 埋点失败: ${err}`))
    }
    this.reportFailure(result)
    return result
  }

  /**
   * 自动触发的消息写进对话记录之前按策略脱敏（docs/auto-redaction-design.md §16）：按会话锁住的模型判，还没有锁（刚建的
   * 会话）按调用方给的会话设定的模型。调用方拿同一份结果拼模型文本与显示侧车。
   */
  async maskTexts(
    texts: readonly string[],
    configuredModel?: { provider: string; modelId: string }
  ): Promise<string[]> {
    const redaction = this.durable.redaction
    if (redaction === undefined) return [...texts]
    const model = this.durable.lock?.model ?? configuredModel
    return await redaction.maskTexts(texts, model === undefined ? {} : { model })
  }

  /**
   * 输入框发来的几段文本按用户选好的 secrets 脱敏（docs/auto-redaction-design.md §14）：
   * 只把这些值换成占位符，其余照原样并记成「照原样发」。fail-closed：会话没开脱敏但有要藏的值，
   * 或加密/写表失败时抛错，绝不让明文流进对话记录。
   */
  async maskComposerTexts(
    texts: readonly string[],
    secrets: readonly UserSecret[]
  ): Promise<string[]> {
    const redaction = this.durable.redaction
    if (redaction === undefined) {
      if (secrets.length > 0) {
        throw new Error('hiding values from the model is not available in this session')
      }
      return [...texts]
    }
    return await redaction.maskComposerTexts(texts, secrets)
  }

  /** 运行中插话（空闲时起一轮）；`source` = 这条输入从哪来（网关盖的章）。被拒 → reject（调用方把文案报给界面） */
  /** `secrets`：输入框发来的（docs/auto-redaction-design.md §14）—— 只把这些换成占位符，其余照原样 */
  /** `display`：输入框的内联 Token（标记态原文 + tokens），同 `prompt` */
  /** `images`：随这句话发的图片，同 `prompt`（落下时进文件库） */
  async steer(
    text: string,
    source?: InputOrigin,
    secrets?: UserSecret[],
    display?: InlineTokensSidecar,
    images?: Array<{ type: 'image'; data: string; mimeType: string }>
  ): Promise<void> {
    const queued = await this.trackQueued(text, secrets, display, images)
    const result = await this.admitSteer(
      text,
      {
        ...(source === undefined ? {} : { source }),
        ...(secrets === undefined ? {} : { composer: { secrets } }),
        ...(display === undefined ? {} : { display: display as unknown as JsonObject })
      },
      images,
      queued.onLanded
    )
    if (result.error) throw new Error(admissionErrorText(result))
    queued.admitted(result)
  }

  /**
   * 插话并交回受理结果（不抛）：父会话往子会话里发引导（§19.6）要知道送没送到，而且要带上幂等键与来源。
   * 被拒时 `error` 已是给人读的文案（模型被拒同样本地化）。
   */
  async admitSteer(
    text: string,
    options: {
      requestId?: string
      source?: InputOrigin
      composer?: ComposerInput
      display?: JsonObject
    } = {},
    images?: Array<{ type: 'image'; data: string; mimeType: string }>,
    /** 这条输入落进了会话（当场落下或排队之后被放下）：`steer` 用它忘掉为撤回记下的那一份 */
    onLanded?: () => void
  ): Promise<AdmitResult> {
    await carryFromDriver(options.source, this.sessionId, text)
    const result = await this.durable.steer(inputWithImages(text, images), {
      ...this.queuedInputCallbacks(options.source, images, onLanded),
      ...options
    })
    return result.error ? { ...result, error: admissionErrorText(result) } : result
  }

  /** 本轮结束后接着说（空闲时起一轮）；`source` / `secrets` / `display` / `images` 同 `steer`。被拒 → reject */
  async followUp(
    text: string,
    source?: InputOrigin,
    secrets?: UserSecret[],
    display?: InlineTokensSidecar,
    images?: Array<{ type: 'image'; data: string; mimeType: string }>
  ): Promise<void> {
    await carryFromDriver(source, this.sessionId, text)
    const queued = await this.trackQueued(text, secrets, display, images)
    const result = await this.durable.followUp(inputWithImages(text, images), {
      ...this.queuedInputCallbacks(source, images, queued.onLanded),
      ...(source === undefined ? {} : { source }),
      ...(secrets === undefined ? {} : { composer: { secrets } }),
      ...(display === undefined ? {} : { display: display as unknown as JsonObject })
    })
    if (result.error) throw new Error(admissionErrorText(result))
    queued.admitted(result)
  }

  /** 撤回一条排着的用户输入（P3-11）：结果原样上交（含 `closed`，由网关收成 `not_found`） */
  withdrawQueued(submissionId: number): Promise<WithdrawResult> {
    return this.durable.withdrawQueued(submissionId)
  }

  /**
   * 取走为撤回记下的那条排队输入（取一次就没了；没记着 → undefined）。撤回成功之后网关来取，随结果交给界面放回
   * 输入框 —— 视图里那一行只有显示文本和图片张数，粘贴的全文、@ 引用、图片本身都不在里面。
   */
  takeQueuedInput(submissionId: number): WithdrawnInput | undefined {
    const input = this.queuedInputs.get(submissionId)
    this.queuedInputs.delete(submissionId)
    return input
  }

  /**
   * 为一条输入框发来的 steer / followUp 准备「撤回时交回」的那一份：受理之后还排着（没当场落下）才记，落下就忘。
   * 记的是脱敏之后的样子（要藏的值已是占位符，同运行时存下的；这里换一遍与运行时再换是幂等的，§14）—— 撤回的可以是
   * 另一台设备，真值不该随它出去；界面按占位符把胶囊换回来（同回退）。只在内存里：重启之后撤回的那条没有这一份。
   */
  private async trackQueued(
    text: string,
    secrets: UserSecret[] | undefined,
    display: InlineTokensSidecar | undefined,
    images: Array<{ type: 'image'; data: string; mimeType: string }> | undefined
  ): Promise<{ onLanded: () => void; admitted: (result: AdmitResult) => void }> {
    let shownText = text
    let shownDisplay = display
    const redaction = this.durable.redaction
    if (secrets !== undefined && secrets.length > 0 && redaction !== undefined) {
      const masked = await redaction.maskComposerInput(text, secrets, display)
      if (typeof masked.content === 'string') shownText = masked.content
      shownDisplay = masked.display
    }
    const input: WithdrawnInput = {
      text: shownDisplay?.content ?? shownText,
      ...(shownDisplay === undefined ? {} : { inlineTokens: shownDisplay.tokens }),
      ...(images && images.length > 0 ? { images } : {})
    }
    let landed = false
    let id: number | undefined
    return {
      onLanded: () => {
        landed = true
        if (id !== undefined) this.queuedInputs.delete(id)
      },
      admitted: (result) => {
        if (landed || result.submissionId === undefined) return
        id = result.submissionId
        this.queuedInputs.set(id, input)
        // 有界：撤回与落下都会清；万一漏了（撤回走了别的路），最旧的先丢
        if (this.queuedInputs.size > QUEUED_INPUT_LIMIT) {
          const oldest = this.queuedInputs.keys().next().value
          if (oldest !== undefined) this.queuedInputs.delete(oldest)
        }
      }
    }
  }

  /**
   * 继续被中断的工作（上个进程中途退出留下的 run）；空闲且没被中断时立刻返回 `{}`。
   * 轮结束埋点只在**调用前确实被中断**时发（P3-12 PIN-15）：空闲上的无操作不是一轮，不该替它发
   * `session.turn-completed`。
   */
  async continue(): Promise<SubmitResult> {
    await sessionSignalsReady(this.sessionId)
    const wasInterrupted = this.durable.isInterrupted()
    const result = await this.durable.continue()
    if (wasInterrupted && !result.error) {
      void this.fireTurnCompleted().catch((err) => log.warn(`turn-completed 埋点失败: ${err}`))
    }
    this.reportFailure(result)
    return result
  }

  /**
   * 送达系统侧通知（后台任务 / 子会话跑完）。路由全在运行时：运行中 steer、空闲且允许自动续跑 →
   * 合并窗口内攒起来起一轮、显式喊停之后 / 开关关掉 → 写成通知条目、被中断 → 推迟到继续 / 下一次发送。
   */
  async notify(text: string, options?: NotifyOptions): Promise<void> {
    // 空闲时它可能自己起一轮（自动续跑）：那一轮不是谁发来的；在跑时它只是插话，不改这一轮的发起者
    if (!this.isStreaming) this.runOrigin = undefined
    // 不带选项时原样只传正文（bash 的后台通知走这条，契约不变）
    if (options === undefined) await this.durable.notify(text)
    else await this.durable.notify(text, options)
  }

  /** 不等空闲的「继续」：被中断就续上（子会话的 wait 重跑，P2-10）；没被中断 = 无操作 */
  resumeInterrupted(): Promise<SubmitResult> {
    return this.durable.resumeInterrupted()
  }

  /** 某个 requestId 在当前对话里的状态（子会话 prompt 的重新挂上判定，P2-10） */
  requestState(requestId: string): Promise<RequestState> {
    return this.durable.requestState(requestId)
  }

  /** 当前对话这一轮的回答（子会话的答复，P2-10；这一轮还没回答 → undefined） */
  lastAnswer(): Promise<LastAnswer | undefined> {
    return this.durable.lastAnswer()
  }

  /** 此刻的 driven-run 标记（被父会话驱动、还没报过落定的那一轮） */
  get drivenRun(): DrivenRun | undefined {
    return this.durable.drivenRun
  }

  /** 某个任务的存活情况（父会话中止的级联与完成通知的抑制，P2-10） */
  taskLiveness(taskId: number): Promise<TaskLiveness | undefined> {
    return this.durable.taskLiveness(taskId)
  }

  /** 中止当前 run（显式喊停：到下一条用户消息之前不自动续跑） */
  async abort(): Promise<void> {
    if (sessionRuntimeRouter.isRemoteSession(this.sessionId)) {
      await sessionRuntimeRouter.abortRemote(this.sessionId)
      return
    }
    await this.durable.abort()
  }

  /** 设置思考深度（下一次请求生效；锁住期间照样可改） */
  async setThinkingLevel(level: ThinkingLevel): Promise<void> {
    await this.durable.setThinkingLevel(level)
  }

  /** 当前上下文对应的 UI 消息列表：界面投影的 `messages`（P3-07，与 `messageService.listBySession` 同一份） */
  async listChatMessages(): Promise<ChatMessage[]> {
    return (await this.durable.viewSnapshot()).messages
  }

  /**
   * 创建 agent（上锁）而不发任何请求 —— `agent.getInfo(…, {ensure})` 用（P3-06）。已锁 = 无操作；
   * 模型被拒 / 被取消 → `AgentCreationError`，其余失败原样上抛。
   */
  async createAgent(): Promise<void> {
    if (sessionRuntimeRouter.isRemoteSession(this.sessionId)) {
      await sessionRuntimeRouter.createAgentRemote(this.sessionId)
      return
    }
    await this.durable.createAgent()
  }

  /**
   * 根 agent 的运行时快照（P3-06；设置页「监视器 → 智能体」、`agent.getInfo`）：锁所在对话的
   * `agentInfo`（PIN-09：锁的对话，不重读当前对话）—— 系统提示词与下一次请求逐字节相同。没锁 → null；
   * 会话在读的途中被关掉（LRU）→ null。纯读：不创建 agent、不开启调度器。
   */
  async getRuntimeInfo(): Promise<AgentRuntimeInfo | null> {
    if (sessionRuntimeRouter.isRemoteSession(this.sessionId)) {
      return await sessionRuntimeRouter.getRemoteRuntimeInfo(this.sessionId)
    }
    const lock = this.durable.lock
    if (lock === undefined) return null
    try {
      return (await this.durable.agentInfo(lock.conversationId)) ?? null
    } catch (err) {
      if (err instanceof SessionClosedError) return null
      throw err
    }
  }

  /** 当前对话有 run 在跑（被中断的会话不算：什么都没在跑） */
  get isStreaming(): boolean {
    return this.durable.isBusy()
  }

  /** 存储里有 run 但调度器停着（上个进程中途退出留下的） */
  get isInterrupted(): boolean {
    return this.durable.isInterrupted()
  }

  /** 挂起中的用户询问数（>0 = 卡在 ask 上等人回答） */
  get pendingInputCount(): number {
    return this.durable.pendingInputCount
  }

  /** 待答询问的人读摘要（父会话据此把问题转告用户） */
  get pendingInputSummaries(): string[] {
    return this.durable.pendingInputSummaries
  }

  /** 此刻挂着的询问（按出现次序）—— 父会话代答时要看完整的问题与选项（§19.4） */
  pendingInputs(): InputRequest[] {
    return this.durable.pendingInputs()
  }

  /** 界面投影此刻的视图（父会话的大纲读它，§19.7）—— 投影由会话信号接线挂着，这里只读 */
  async sessionView(): Promise<SessionView> {
    return (await this.durable.projector()).value
  }

  /** 当前活上下文里不是人亲手打的那些用户消息：消息 id → 来源（父会话代发的消息与引导，§19.7） */
  inputSources(): Promise<Map<string, InputSource>> {
    return readInputSources(this.durable)
  }

  /** 订阅这条会话的询问挂起 / 落定（父会话的绑定任务据此进出「等待输入」，§19.3）；返回退订函数 */
  subscribeInputs(hooks: Parameters<DurableSession['subscribeInputs']>[0]): () => void {
    return this.durable.subscribeInputs(hooks)
  }

  requestUserInput(request: InputRequest): Promise<InputResponse> {
    return this.durable.requestUserInput(request)
  }

  /** 这一轮此刻是不是无人值守（docs/unattended-run-design.md）：询问不挂起、当场告诉模型 */
  get unattended(): boolean {
    return this.durable.unattended
  }

  /** 用户说「我在这儿」：这一轮从此有人值守 */
  attend(): void {
    this.durable.attend()
  }

  /** 应答一条挂起的询问（先到者胜）；`meta.clientId` = 答题方，交给运行时供审计（P3-08 PIN-20） */
  respondToInput(requestId: string, response: InputResponse, meta?: InputResponseMeta): boolean {
    // 卡上填的值（AskResponse.values）取下来交给发起询问的工具，剩下的应答才往下交 —— 这些值从不进会话记录（见 cardValues.ts）
    if (response.kind === 'ask' && 'values' in response) {
      const { values, ...rest } = response
      const request = this.durable.pendingInputs().find((pending) => pending.id === requestId)
      if (!request) return false
      const accepted = rest.allowed
        ? acceptedCardValues(request.kind === 'ask' ? request : undefined, values)
        : undefined
      const claimed =
        meta === undefined
          ? this.durable.respondToInput(requestId, rest)
          : this.durable.respondToInput(requestId, rest, meta)
      // 应答落定之后才收下：没被认领（别处先答了）就什么也不留。工具在下一个微任务才醒，这里同步收下来得及
      if (claimed && accepted) stashCardValues(this.sessionId, requestId, accepted)
      return claimed
    }
    if (response.kind === 'form') {
      const request = this.durable.pendingInputs().find((pending) => pending.id === requestId)
      if (!request || request.kind !== 'form') return false
      void this.respondToForm(requestId, request, response, meta)
      return true
    }
    if (
      (response.kind === 'other' || response.kind === 'choice') &&
      response.secrets !== undefined
    ) {
      if (!this.durable.pendingInputs().some((request) => request.id === requestId)) return false
      void this.respondFromComposer(
        requestId,
        response,
        cleanUserSecrets(response.secrets) ?? [],
        meta
      )
      return true
    }
    return meta === undefined
      ? this.durable.respondToInput(requestId, response)
      : this.durable.respondToInput(requestId, response, meta)
  }

  /**
   * 卡片上写的话（「其它」或勾选之外的补充，docs/auto-redaction-design.md §14）：先把用户交来的值换成占位符，再交给工具 —— secrets
   * 从不往下传。没配脱敏却交来了要藏的值：不答（卡片留着），记 error；换的时候出错同样不答。
   */
  private async respondFromComposer(
    requestId: string,
    response: Extract<InputResponse, { kind: 'other' | 'choice' }>,
    secrets: UserSecret[],
    meta?: InputResponseMeta
  ): Promise<void> {
    const { secrets: _secrets, ...rest } = response
    const redaction = this.durable.redaction
    let text = rest.kind === 'other' ? rest.text : (rest.note ?? '')
    const notDelivered = (reason: string): void => {
      log.error(
        `session ${this.sessionId}: an answer with hidden values was not delivered: ${reason}`
      )
      chatFrontendRegistry.broadcast({
        type: 'error',
        sessionId: this.sessionId,
        error: `The answer was not sent: ${reason}`
      })
    }
    try {
      if (redaction !== undefined) {
        text = (await redaction.maskComposerTexts([text], secrets))[0]
      } else if (secrets.length > 0) {
        notDelivered('hiding values from the model is not available in this session')
        return
      }
    } catch (error) {
      notDelivered(error instanceof Error ? error.message : String(error))
      return
    }
    const answer: InputResponse =
      rest.kind === 'other'
        ? { ...rest, text }
        : { ...rest, ...(rest.note === undefined ? {} : { note: text }) }
    if (meta === undefined) this.durable.respondToInput(requestId, answer)
    else this.durable.respondToInput(requestId, answer, meta)
  }

  /**
   * 结构化表单应答（`ask` 工具 `fields` 模式）：按请求里声明的 `fields` 逐项收值，
   * 所有 `type === 'secret'` 的非空项固定按 `'SECRET'` 类别加密写入会话脱敏表并替换为占位符（fail-closed：
   * 未启用脱敏或加密失败时不投递、保留卡片）；`type === 'text'` 原样透传。原始敏感值从不进 durable 或模型。
   */
  private async respondToForm(
    requestId: string,
    request: Extract<InputRequest, { kind: 'form' }>,
    response: Extract<InputResponse, { kind: 'form' }>,
    meta?: InputResponseMeta
  ): Promise<void> {
    const rawValues = response.values && typeof response.values === 'object' ? response.values : {}
    const sanitized: Record<string, string> = {}
    const secretKeys: string[] = []
    const secretInputs: UserSecret[] = []
    for (const field of request.fields) {
      const raw = rawValues[field.key]
      const value = typeof raw === 'string' ? raw : ''
      if (field.type === 'secret' && value.length > 0) {
        secretKeys.push(field.key)
        secretInputs.push({ value, category: 'SECRET' })
      } else {
        sanitized[field.key] = value
      }
    }

    if (secretInputs.length > 0) {
      const notDelivered = (reason: string): void => {
        log.error(
          `session ${this.sessionId}: a form answer with sensitive values was not delivered: ${reason}`
        )
        chatFrontendRegistry.broadcast({
          type: 'error',
          sessionId: this.sessionId,
          error: `The answer was not sent: ${reason}`
        })
      }
      const redaction = this.durable.redaction
      if (redaction === undefined) {
        notDelivered('hiding sensitive values from the model is not available in this session')
        return
      }
      try {
        const placeholders = await redaction.registerSecrets(secretInputs)
        secretKeys.forEach((key, index) => {
          sanitized[key] = placeholders[index] ?? ''
        })
      } catch (error) {
        notDelivered(error instanceof Error ? error.message : String(error))
        return
      }
    }

    const answer: InputResponse = { ...response, values: sanitized }
    if (meta === undefined) this.durable.respondToInput(requestId, answer)
    else this.durable.respondToInput(requestId, answer, meta)
  }

  // ─── 生命周期 ──────────────────────────────────

  /**
   * 销毁 agent（agent 芯片上的 X、钉档案、清空之前）：运行时解锁（忙 / 被中断先中止，广播
   * agent_closing 一对），会话照常开着，下一次发送按那时的配置重建。之后清掉桌面侧随 agent 的东西：
   * fileTime 的「已读」记录（命令沙箱的钉子在锁记录里，随解锁一起没了）。销毁失败只记日志，清理照做。
   * 决策日志 / 审查状态 / 存储都不碰 —— 它们随会话而不随 agent。
   */
  async invalidate(): Promise<void> {
    if (sessionRuntimeRouter.isRemoteSession(this.sessionId)) {
      try {
        await sessionRuntimeRouter.destroyAgentRemote(this.sessionId)
      } catch (err) {
        log.warn(`销毁远程 agent 失败 session=${this.sessionId}: ${err}`)
      }
      clearAgentScopedState(this.sessionId)
      log.info(`invalidate (remote) session=${this.sessionId}`)
      return
    }
    try {
      await this.durable.destroyAgent()
    } catch (err) {
      log.warn(`销毁 agent 失败 session=${this.sessionId}: ${err}`)
    }
    clearAgentScopedState(this.sessionId)
    log.info(`invalidate session=${this.sessionId}`)
  }

  /** 删除会话时的整套关停（见 `destroySessionRuntime`） */
  destroy(): Promise<void> {
    return destroySessionRuntime(this.sessionId)
  }

  // ─── 业务埋点（hook 触发；payload = 会话此刻的事实，与任何具体 hook 无关） ───

  /**
   * 一次发送的日历入账回调（P3-07 PIN-15/16）：用户条目当场落下（`onAdmitted{entryId}`）或排队之后被放下
   * （`onPlaced`）时按条目 id 入账一次；没落下（排着队、被撤回）不记。同一次发送至多一行。
   */
  private dayPromptCallbacks(
    origin?: InputOrigin
  ): Required<Pick<AdmitOptions, 'onAdmitted' | 'onPlaced'>> {
    let recorded = false
    const record = (entryId: number | undefined): void => {
      if (entryId === undefined || recorded) return
      recorded = true
      try {
        if (origin) recordUserEntry(this.sessionId, entryId, Date.now(), origin.kind)
        else recordUserEntry(this.sessionId, entryId)
      } catch (err) {
        log.warn(`活跃时间入账失败 session=${this.sessionId}: ${err}`)
      }
    }
    return {
      onAdmitted: (info) => record(info.entryId),
      onPlaced: (info) => record(info.entryId)
    }
  }

  /** steer / followUp 的受理回调：活跃时间入账 + 带的图片进文件库（都按落下的那条用户条目的 id，各记一次） */
  private queuedInputCallbacks(
    origin: InputOrigin | undefined,
    images: Array<{ type: 'image'; data: string; mimeType: string }> | undefined,
    /** 条目落下时（当场或排队之后）叫一声 */
    onLanded?: () => void
  ): Required<Pick<AdmitOptions, 'onAdmitted' | 'onPlaced'>> {
    const dayPrompt = this.dayPromptCallbacks(origin)
    const keepImages = images && images.length > 0 ? this.libraryImageCallback(images) : undefined
    if (keepImages === undefined && onLanded === undefined) return dayPrompt
    return {
      onAdmitted: (info) => {
        dayPrompt.onAdmitted(info)
        keepImages?.(info.entryId)
        if (info.entryId !== undefined) onLanded?.()
      },
      onPlaced: (info) => {
        dayPrompt.onPlaced(info)
        keepImages?.(info.entryId)
        onLanded?.()
      }
    }
  }

  /**
   * 发送的图片进文件库（docs/file-library-design.md §5）：用户条目落下时（`onAdmitted{entryId}` 或排队后
   * `onPlaced`）按条目 id 存一次，关联 `sent`。内存会话与 Chrome 标签页会话不进库（§10，同 ChatGPT 的临时对话）。
   * 不 await：存库失败只记日志，绝不影响发送。
   */
  private libraryImageCallback(
    images: Array<{ type: 'image'; data: string; mimeType: string }>
  ): ((entryId: number | undefined) => void) | undefined {
    const id = this.sessionId
    if (sessionRecords.isEphemeral(id) || sessionRecords.wasEphemeral(id)) return undefined
    if (isChromeTabSessionSettings(sessionRecords.pickSettings(id, ['chromeTab']))) return undefined
    let kept = false
    return (entryId) => {
      if (entryId === undefined || kept) return
      kept = true
      void keepSentImages(id, entryId, images).catch((err) =>
        log.warn(`发送的图片进库失败 session=${id}: ${err}`)
      )
    }
  }

  /** 受理那一刻：fire prompt-accepted（fire 绝不抛出） */
  private onPromptAdmitted(promptText: string, origin: InputOrigin | undefined): void {
    const title = sessionRecords.pick(this.sessionId, ['title'])?.title ?? ''
    hookTriggers.fire('session.prompt-accepted', {
      sessionId: this.sessionId,
      profileName: this.profileName(),
      title,
      isDefaultTitle: isDefaultTitle(title),
      promptText,
      origin: origin?.kind ?? ''
    })
  }

  /** 轮结束埋点：事实由共用的构造器现算 */
  private async fireTurnCompleted(): Promise<void> {
    const facts = await buildTurnCompletedFacts(this.sessionId)
    if (!facts) return
    hookTriggers.fire('session.turn-completed', {
      sessionId: this.sessionId,
      profileName: this.profileName(),
      ...facts
    })
  }

  /** 这条会话 agent 的档案名：锁里记的那个（受理时必然已锁），否则按会话形态推导 */
  private profileName(): string {
    return this.durable.lock?.profileName ?? sessionService.resolveAgentProfileName(this.sessionId)
  }

  private reportFailure(result: SubmitResult): void {
    const error = reportableError(result)
    if (error === undefined) return
    chatFrontendRegistry.broadcast({ type: 'error', sessionId: this.sessionId, error })
  }
}

/** 随 agent 一起作废的桌面侧状态（销毁 agent / 清空 / 删除会话共用） */
export function clearAgentScopedState(sessionId: string): void {
  // 命令沙箱的钉子在锁记录里：下一个 agent 上锁时按那时的开关重新决定，这里没有要收尾的登记
  clearFileTimeSession(sessionId)
}

/**
 * 删除会话时的整套关停（会话打开与否都走一遍）：先中止 hook 派发出去的 run（titler 之类不该再往一条
 * 正在删的会话上写）→ SessionHost 关掉并删除存储（忙就中止，等它彻底停下）→ 清掉桌面侧的会话状态
 * （fileTime、决策日志、审查计数与卡片反馈）。删存储失败只记日志，清理照做。
 */
export async function destroySessionRuntime(sessionId: string): Promise<void> {
  hookService.abortSessionRuns(sessionId)
  try {
    await getSessionHost().delete(sessionId)
  } catch (err) {
    log.warn(`关停并删除会话存储失败 session=${sessionId}: ${err}`)
  }
  clearFileTimeSession(sessionId)
  clearSessionDecisions(sessionId)
  clearReviewState(sessionId)
  log.info(`destroy session=${sessionId}`)
}

/** 别的会话发进来的话：把它引用到的对照表项从那条会话带过来（人打的话、触发器的话没有可带的） */
async function carryFromDriver(
  origin: InputOrigin | undefined,
  sessionId: string,
  text: string
): Promise<void> {
  if (origin !== undefined && isDrivingOrigin(origin)) {
    await carryRedactions(origin.sessionId, sessionId, [text])
  }
}
