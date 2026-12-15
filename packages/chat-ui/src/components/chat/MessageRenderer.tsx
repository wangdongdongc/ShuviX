import { AlertCircle, RotateCw, Trash2 } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import type {
  AssistantMessage,
  ChatMessage,
  ErrorEventMessage,
  UserTextMessage
} from '../../stores/chatStore'
import { useChatStore, PENDING_PROMPT_ID } from '../../stores/chatStore'
import { UserBubble } from './UserBubble'
import { QueuedBubble } from './QueuedBubble'
import type { QueuedInputView } from '@shuvix/chat-protocol/types/sessionView'
import { AssistantBubble } from './AssistantBubble'
import { BackgroundNoticeGroup, BackgroundNoticeRow } from './BackgroundNoticeRow'
import { DateNoticeRow } from './DateNoticeRow'
import { EnvChangeNoticeRow } from './EnvChangeNoticeRow'
import { EmptyReplyNoticeRow } from './EmptyReplyNoticeRow'
import { GoalNoticeRow } from './GoalNoticeRow'
import { isGoalNoticeKind } from './goalNotice'
import { InstructionNoticeRow } from './InstructionNoticeRow'
import { CompactionNoticeRow } from './CompactionNoticeRow'
import { useChatDensity } from '../../host/chatHostContext'
import {
  DATE_NOTICE_KIND,
  EMPTY_REPLY_NOTICE_KIND,
  ENV_CHANGE_NOTICE_KIND
} from '@shuvix/chat-protocol/systemNoticeContract'

/** 流式占位卡的固定 id（Conversation 追加，AssistantBubble 据此读流式状态） */
export const STREAMING_PLACEHOLDER_ID = 'streaming-live'

/**
 * 对话流里的一项。
 *
 * 助手项可覆盖**多条**连续 assistant 消息 —— 会话树里一次 agent 循环是若干条
 * entry（每次 LLM 调用一条），呈现上仍收成一张卡（过程在上、终答在下）。
 */
export interface VisibleItem {
  /**
   * 列表项身份（React / Virtuoso 的 key）：助手卡按轮次 `turn:<第几条用户消息>.<这一轮的第几张卡>`，
   * 其余项按自己的消息 id（见 buildVisibleItems）。与 `msg.id` 分开是有意的 —— 一张卡从流式到落定
   * 组内消息会换人，key 不变，展开着的工具卡/思考块不被折回。
   */
  key: string
  /** 代表消息：决定 data-msg-* 与渲染分发（助手组取末条 = 终答） */
  msg: ChatMessage
  /** 助手组的全部消息（msg 是其末条）；非助手项没有，压缩摘要项也没有（它自成一项，不是组） */
  msgs?: AssistantMessage[]
  /** 该组末尾是流式占位卡 */
  isStreamingPlaceholder?: boolean
  /** 排着等边界的一条输入（视图的 `queue`）：`msg` 是为它造的占位用户消息，画成排队气泡 */
  queued?: QueuedInputView
  /** 紧贴在用户消息前的日期变更通知：与用户消息合成同一项，贴在气泡正上方右对齐展示 */
  dateNotice?: UserTextMessage
  /** 紧贴在用户消息前的运行环境变更通知：与用户消息合成同一项，贴在气泡正上方右对齐展示 */
  envChangeNotice?: UserTextMessage
  /** 连续多条孤立的后台任务完成通知（≥2 条合并为同一折叠行；单条时不设） */
  bgNotices?: UserTextMessage[]
}

interface MessageRendererProps {
  item: VisibleItem
  lastAssistantId: string | null
  /** 末尾可继续恢复执行的错误消息 id（非 null 且匹配当前 error_event 时显示「继续」按钮） */
  lastContinuableErrorId?: string | null
  onRollback?: (messageId: string) => void
  onRegenerate?: (assistantMsgId: string) => void
  /** 从末尾错误行点击「继续」恢复执行 */
  onContinueError?: () => void
  /** 点击「继续」后等待后端切入运行态（或关停中），按钮禁用 */
  continuingError?: boolean
  /** 从某张卡分支出新会话（每张定稿的卡都给；不给 = 没有这个按钮） */
  onFork?: (assistantMsgId: string) => void
  /** 历史定位跳转后的短时脉冲高亮 */
  highlighted?: boolean
}

function ErrorEventBlock({
  msg,
  onContinue,
  continuing
}: {
  msg: ErrorEventMessage
  onContinue?: () => void
  continuing?: boolean
}): React.JSX.Element {
  const { t } = useTranslation()
  // 触屏密度（手机）没有悬浮：悬浮才显形的按钮常驻
  const touch = useChatDensity() === 'touch'
  const removeMessage = useChatStore((s) => s.removeMessage)
  // 错误块不再是可删除的持久化消息：模型侧错误是 entry 树的一部分（随回退一起消失），
  // 前端侧错误本就只在视图里 —— 关闭按钮统一只做本地移除。
  const handleDelete = async (): Promise<void> => {
    removeMessage(msg.id)
  }
  const retried = msg.metadata?.retried
  return (
    <div className="group relative flex items-center gap-1.5 pl-4 pr-8 mr-4 my-1 text-[11px] text-error/90">
      {onContinue ? (
        <button
          type="button"
          data-error-continue=""
          onClick={onContinue}
          disabled={continuing}
          title={t('run.interruptedContinue')}
          aria-label={t('run.interruptedContinue')}
          className="relative flex-shrink-0 w-4 h-4 -ml-0.5 flex items-center justify-center rounded hover:bg-error/10 text-error/90 hover:text-error disabled:opacity-60 disabled:cursor-default transition-colors cursor-pointer"
        >
          {continuing || touch ? (
            <RotateCw size={12} className={continuing ? 'animate-spin' : undefined} />
          ) : (
            <>
              <AlertCircle size={12} className="group-hover:hidden" />
              <RotateCw size={12} className="hidden group-hover:block" />
            </>
          )}
        </button>
      ) : (
        <AlertCircle size={12} className="flex-shrink-0" />
      )}
      {/* min-w-0：错误原文里常有折不开的长串（请求地址、异常链），不让它把这一行撑出对话列 */}
      <span className="min-w-0 whitespace-pre-wrap break-words">{msg.content}</span>
      {/* 最终失败前折叠掉的重试（Q-P3-06 / PIN-21）：一行错误带上次数 */}
      {retried && retried.count > 0 && (
        <span data-error-retries="" className="shrink-0 text-error/60">
          {t('run.errorAfterRetries', { count: retried.count })}
        </span>
      )}
      <button
        type="button"
        onClick={handleDelete}
        className={`absolute right-0 top-1/2 -translate-y-1/2 h-7 w-7 flex items-center justify-center rounded-md hover:bg-error/10 active:bg-error/20 text-error/70 hover:text-error transition-opacity ${touch ? '' : 'opacity-65 group-hover:opacity-100'}`}
        title={t('common.delete', '删除')}
        aria-label={t('common.delete', '删除')}
      >
        <Trash2 size={14} />
      </button>
    </div>
  )
}

/**
 * 消息渲染器 — 根据代表消息的 role/type 分发渲染。
 *
 * 根节点带 `data-msg-id` / `data-msg-role` / `data-msg-type`：对话流的消息身份
 * （投影契约里的那个 id）在 DOM 上唯一的、与配色/图标无关的锚点，e2e 据此定位条目。
 *
 * 也是**正文限宽**的落点（笔记本正文早就限在 .cm-content 700px，对话流一直没限）。
 * 784 = 输入卡片的 max-w-3xl(768) − 它的 p-2(16) + 本行 px-4(32)：算下来文字列与
 * 输入卡片**左右缘逐像素对齐**，整个对话区读起来是一列而不是两列错开。窗口再宽也
 * 不把行拉长 —— 长行会让眼睛回扫时找不到下一行行首。
 *
 * 限在**每条消息**而不是整个滚动容器上：限容器会把滚动条一起推进来，滚动条就不贴
 * 窗口右缘了。两侧空白由 mx-auto 产生。
 */
const CONTENT_MAX_W = 'max-w-[784px] mx-auto'

export function MessageRenderer(props: MessageRendererProps): React.JSX.Element {
  const { msg, queued } = props.item
  // 排队气泡不是会话里的条目：不带 data-msg-*（数条目的地方不该数到它），带的是队列自己的锚点
  if (queued) {
    return (
      <div
        className={CONTENT_MAX_W}
        data-queue-row={queued.submissionId}
        data-queue-mode={queued.mode}
      >
        <QueuedBubble msg={msg as UserTextMessage} entry={queued} />
      </div>
    )
  }
  return (
    <div
      className={CONTENT_MAX_W}
      data-msg-id={msg.id}
      data-msg-role={msg.role}
      data-msg-type={msg.type}
    >
      <MessageBody {...props} />
    </div>
  )
}

function MessageBody({
  item,
  lastAssistantId,
  lastContinuableErrorId,
  onRollback,
  onRegenerate,
  onContinueError,
  continuingError,
  onFork,
  highlighted
}: MessageRendererProps): React.JSX.Element | null {
  const { msg } = item

  if (msg.type === 'error_event') {
    return (
      <ErrorEventBlock
        msg={msg}
        onContinue={
          lastContinuableErrorId && msg.id === lastContinuableErrorId ? onContinueError : undefined
        }
        continuing={continuingError}
      />
    )
  }

  // 压缩摘要：边界标记，自成一项（见 buildVisibleItems），不是任何一张助手卡的终答
  if (msg.role === 'assistant' && msg.type === 'message' && msg.metadata?.isCompactionSummary) {
    return <CompactionNoticeRow msg={msg} />
  }

  if (msg.role === 'user') {
    // 项目指令注入消息（历史会话）走系统通知行
    if (msg.metadata?.isInstructionInjection) {
      return <InstructionNoticeRow msg={msg} />
    }
    // 自动续跑那一轮的「用户消息」其实是系统写的通知 —— 用户没说过这句话，不能画成用户气泡。
    // 日期通知、空回复追问、目标通知（续跑 / 检查 / 预算 / 改了 / 结局）各有一行：它们不是「后台任务已完成」（种类由投影带来）
    if (msg.metadata?.isSystemNotice) {
      if (msg.metadata.noticeKind === DATE_NOTICE_KIND) return <DateNoticeRow msg={msg} />
      if (msg.metadata.noticeKind === ENV_CHANGE_NOTICE_KIND) {
        return <EnvChangeNoticeRow msg={msg} />
      }
      if (msg.metadata.noticeKind === EMPTY_REPLY_NOTICE_KIND) {
        return <EmptyReplyNoticeRow msg={msg} />
      }
      if (isGoalNoticeKind(msg.metadata.noticeKind)) return <GoalNoticeRow msg={msg} />
      if (item.bgNotices && item.bgNotices.length > 1) {
        return <BackgroundNoticeGroup msgs={item.bgNotices} />
      }
      return <BackgroundNoticeRow msg={msg} />
    }
    // 乐观占位（还没落库）：按用户气泡画但压淡，不给回退 —— 树上还没有它
    if (msg.id === PENDING_PROMPT_ID)
      return (
        <UserBubble
          msg={msg}
          pending
          highlighted={highlighted}
          dateNotice={item.dateNotice}
          envChangeNotice={item.envChangeNotice}
        />
      )
    return (
      <UserBubble
        msg={msg}
        highlighted={highlighted}
        dateNotice={item.dateNotice}
        envChangeNotice={item.envChangeNotice}
        onRollback={onRollback ? () => onRollback(msg.id) : undefined}
      />
    )
  }

  if (msg.role !== 'assistant' || !item.msgs) return null

  return (
    <AssistantBubble
      msgs={item.msgs}
      isStreaming={item.isStreamingPlaceholder}
      // 直接把调用方给的（稳定的）回调交下去，卡以自己的代表消息 id 调用 —— 每次渲染新建一个闭包会让
      // 最后一张卡的 memo 永远失效
      onRegenerate={msg.id === lastAssistantId ? onRegenerate : undefined}
      onFork={onFork}
    />
  )
}
