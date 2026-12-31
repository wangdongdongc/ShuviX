/**
 * 消息列表 → 对话流的项 —— 一段与 React 无关的纯逻辑。
 *
 * 从 `Conversation.tsx` 里抽出来的理由不止「好测」：它是**两个消费方**共用的形状构造器
 * （普通会话的 `Conversation` 与笔记本的 `ThreadDrawer` 都调它），而 `Conversation.tsx`
 * 顶部拉进了 react-virtuoso / useChatHost / 输入区那一整棵渲染树 —— 把这段折叠规则搁在
 * 那里面，就意味着任何人想验证「A、A、B 该怎么分组」都得先起一个浏览器环境。
 * `Conversation.tsx` 仍然按同名再导出，既有 import 路径一个都不用改。
 */
import type { ChatMessage, AssistantMessage, UserTextMessage } from '../../stores/chatStore'
import type { QueuedInputView } from '@shuvix/chat-protocol/types/sessionView'
import {
  DATE_NOTICE_KIND,
  EMPTY_REPLY_NOTICE_KIND,
  ENV_CHANGE_NOTICE_KIND
} from '@shuvix/chat-protocol/systemNoticeContract'
import { isGoalNoticeKind } from './goalNotice'
import { STREAMING_PLACEHOLDER_ID, type VisibleItem } from './MessageRenderer'

/**
 * 后台任务完成通知并入助手过程步骤时使用的前端合成工具名（仅用于呈现层折叠进 StepGroup，不落盘）。
 */
export const BACKGROUND_NOTICE_TOOL_NAME = 'shuvix_background_notice'

function asDateNotice(msg: ChatMessage): UserTextMessage | null {
  return msg.role === 'user' &&
    msg.type === 'text' &&
    msg.metadata?.isSystemNotice === true &&
    msg.metadata.noticeKind === DATE_NOTICE_KIND
    ? msg
    : null
}

/** 是否为日期变更通知（`noticeKind === 'date'`） */
export function isDateNoticeMessage(msg: ChatMessage): boolean {
  return asDateNotice(msg) !== null
}

function asEnvChangeNotice(msg: ChatMessage): UserTextMessage | null {
  return msg.role === 'user' &&
    msg.type === 'text' &&
    msg.metadata?.isSystemNotice === true &&
    msg.metadata.noticeKind === ENV_CHANGE_NOTICE_KIND
    ? msg
    : null
}

/** 是否为运行环境变更通知（`noticeKind === 'env-change'`） */
export function isEnvChangeNoticeMessage(msg: ChatMessage): boolean {
  return asEnvChangeNotice(msg) !== null
}

/** 是否为普通用户消息（非系统通知、非指令注入） */
function isOrdinaryUserMessage(msg: ChatMessage): boolean {
  return (
    msg.role === 'user' && !msg.metadata?.isSystemNotice && !msg.metadata?.isInstructionInjection
  )
}

function asBackgroundNotice(msg: ChatMessage): UserTextMessage | null {
  return msg.role === 'user' &&
    msg.type === 'text' &&
    msg.metadata?.isSystemNotice === true &&
    msg.metadata.noticeKind !== DATE_NOTICE_KIND &&
    msg.metadata.noticeKind !== ENV_CHANGE_NOTICE_KIND &&
    msg.metadata.noticeKind !== EMPTY_REPLY_NOTICE_KIND &&
    !isGoalNoticeKind(msg.metadata.noticeKind)
    ? msg
    : null
}

/** 是否为后台任务完成通知（自动续跑触发消息，区别于日期/空回复/目标通知） */
export function isBackgroundNoticeMessage(msg: ChatMessage): msg is UserTextMessage {
  return asBackgroundNotice(msg) !== null
}

const backgroundStepCache = new WeakMap<UserTextMessage, AssistantMessage>()
const backgroundNoticeOrigin = new WeakMap<object, UserTextMessage>()

/** 从合成的后台通知步骤块 args 取回原始 UserTextMessage */
export function backgroundNoticeOfArgs(args: unknown): UserTextMessage | undefined {
  return typeof args === 'object' && args !== null ? backgroundNoticeOrigin.get(args) : undefined
}

/** 将一条后台完成通知包装为只读合成助手步骤消息（WeakMap 按原消息身份缓存，不破坏 AssistantBubble memo） */
function wrapBackgroundNoticeStep(msg: UserTextMessage): AssistantMessage {
  const cached = backgroundStepCache.get(msg)
  if (cached) return cached
  const args = { content: msg.content }
  backgroundNoticeOrigin.set(args, msg)
  const wrapped: AssistantMessage = {
    id: msg.id,
    sessionId: msg.sessionId,
    role: 'assistant',
    type: 'message',
    content: '',
    model: '',
    createdAt: msg.createdAt,
    metadata: null,
    blocks: [
      {
        type: 'tool',
        toolCallId: `bg-notice:${msg.id}`,
        toolName: BACKGROUND_NOTICE_TOOL_NAME,
        args,
        result: ''
      }
    ]
  }
  backgroundStepCache.set(msg, wrapped)
  return wrapped
}

/** 助手消息（会话树里一条 assistant entry = 一次 LLM 调用） */
export function isAssistantMessage(msg: ChatMessage): msg is AssistantMessage {
  return msg.role === 'assistant' && msg.type === 'message'
}

/** 不含工具块 = 本轮终答，这张卡到此收口（与投影里 toolCalls.length === 0 同义） */
export function isFinalAnswer(msg: AssistantMessage): boolean {
  return !msg.blocks.some((b) => b.type === 'tool')
}

/**
 * 上一次为同一条消息建出的项 —— 内容没变就交回**同一个对象**（助手项连同同一个 msgs 数组）。
 *
 * 每次 messages 变化（运行中的会话每落盘一步）整张列表都要重建；若每一项都是新对象，助手卡的 memo
 * 全数失效，屏幕上每张卡都会重渲染、重新解析自己的 markdown。按身份缓存之后，只有真变了的那几项是
 * 新的。键是消息对象本身（WeakMap：消息被换掉就跟着回收）；助手项按组首消息记，命中还要 key、
 * 流式标记与组内消息逐个相同。项是只读的数据，在几处列表（多个窗口、ThreadDrawer）之间共用也无妨。
 */
const assistantItemCache = new WeakMap<ChatMessage, VisibleItem>()
const singleItemCache = new WeakMap<ChatMessage, VisibleItem>()
const backgroundGroupCache = new WeakMap<UserTextMessage, VisibleItem>()

function sameMessages<T extends ChatMessage>(
  a: readonly T[] | undefined,
  b: readonly T[]
): boolean {
  return a !== undefined && a.length === b.length && a.every((m, i) => m === b[i])
}

/** 连续多条孤立后台完成通知的合并项：key 取首条 id，追加新通知时不重挂已展开的组 */
function backgroundGroupItem(bgNotices: UserTextMessage[]): VisibleItem {
  const first = bgNotices[0]
  const cached = backgroundGroupCache.get(first)
  if (cached && cached.key === first.id && sameMessages(cached.bgNotices, bgNotices)) {
    return cached
  }
  const item: VisibleItem = {
    key: first.id,
    msg: bgNotices[bgNotices.length - 1],
    bgNotices
  }
  backgroundGroupCache.set(first, item)
  return item
}

/** 单条项（用户消息、压缩摘要、错误行 …）：key 就是消息 id，同一条消息与附着标注未变时交回同一个项 */
function singleItem(
  msg: ChatMessage,
  dateNotice?: UserTextMessage,
  envChangeNotice?: UserTextMessage
): VisibleItem {
  const cached = singleItemCache.get(msg)
  if (
    cached &&
    cached.key === msg.id &&
    cached.dateNotice === dateNotice &&
    cached.envChangeNotice === envChangeNotice
  ) {
    return cached
  }
  const item: VisibleItem = {
    key: msg.id,
    msg,
    ...(dateNotice ? { dateNotice } : {}),
    ...(envChangeNotice ? { envChangeNotice } : {})
  }
  singleItemCache.set(msg, item)
  return item
}

/** 排队气泡的项 key / 消息 id 前缀：`queued:<submissionId>`（这个 id 不会进 messages） */
export const QUEUED_ITEM_PREFIX = 'queued:'

/**
 * 排着的一条输入 → 对话流末尾的一条占位气泡。视图每一帧都可能换一批对象，所以按内容比：同一条
 * （submissionId、档位、文字、图片数都没变）交回同一个项，气泡不重渲染。
 */
const queuedItemCache = new Map<number, VisibleItem>()

export function queuedItem(sessionId: string, entry: QueuedInputView): VisibleItem {
  const cached = queuedItemCache.get(entry.submissionId)
  const q = cached?.queued
  if (
    cached &&
    q &&
    q.mode === entry.mode &&
    q.text === entry.text &&
    q.imageCount === entry.imageCount &&
    cached.msg.sessionId === sessionId
  ) {
    return cached
  }
  const id = `${QUEUED_ITEM_PREFIX}${entry.submissionId}`
  const item: VisibleItem = {
    key: id,
    // createdAt 取 0：它还没发生，「新内容」分隔线不该画在它前面
    msg: {
      id,
      sessionId,
      role: 'user',
      type: 'text',
      content: entry.text,
      model: '',
      createdAt: 0,
      metadata: {}
    },
    queued: entry
  }
  // 只留最近的一小批：队列里的条目放下 / 撤回后不会再来
  if (queuedItemCache.size > 200) queuedItemCache.clear()
  queuedItemCache.set(entry.submissionId, item)
  return item
}

/** 流式占位卡：正文/思考/工具调用由 AssistantBubble 自己从 store 读 */
export function streamingPlaceholder(sessionId: string): AssistantMessage {
  return {
    id: STREAMING_PLACEHOLDER_ID,
    sessionId,
    role: 'assistant',
    type: 'message',
    blocks: [],
    content: '',
    metadata: null,
    model: '',
    createdAt: 0
  }
}

/**
 * 消息列表 → 对话流的项。
 *
 * 数据侧一条 entry 一条消息；呈现侧把**连续的 assistant 消息**收成一张卡
 * （过程在上、终答在下），遇到终答、用户消息或列表结束即收口。所以轮中 steer /
 * 中途 abort 都只是「这张卡没有终答」，不需要造合成消息去承载它们。
 * 压缩摘要虽然也是 assistant 消息，但它是边界标记而不是哪一轮的终答：自成一项。
 *
 * **助手卡的 key 按轮次起，不取任何一条消息的 id**：`turn:<第几条用户消息>.<这一轮的第几张卡>`。
 * 一张卡从流式到落定要经过三次换人，每一次换的都是它里面的消息 id：
 *  1. 乐观占位的用户消息换成落库的那条（`pending` → 真实 id）—— 两者都算作「一条用户消息」，轮次不变；
 *  2. 第一条落库的助手消息并进流式占位卡 —— 组首从占位换成它；
 *  3. 本轮结束，流式占位换成真实终答 —— **纯文字的一轮里占位本身就是组首**。
 * 从前 key 取组首消息 id，只挡得住第 2 条里「占位并入已有组」的那一半：纯文字回复收尾那一刻整张卡
 * 重挂载，里面的交互图（```interactive）被整块重载、加载时的动作再跑一遍、用户已经拖过的滑块归零
 * （chat-interactive e2e 的 E-4b 抓到的）。按轮次起 key，三次换人都不动 key，展开着的工具卡 / 思考块
 * 也照旧不会被折回去。用户消息、压缩摘要、错误行仍按自己的 id —— 它们从出现起 id 就不变。
 *
 * `pending` 是正在发送、后端还没落库的那条用户消息（乐观占位）：排在列表末尾、流式占位卡
 * 之前；它落库后会话视图带来真实 entry，占位随即撤下，同一句话换成真的那条。
 *
 * `queue` 是运行中发出、还排着等边界的输入（视图的 `queue`）：每条画成一条占位气泡，排在**最末尾**
 * （流式占位卡之后 —— 它们要等正在跑的这一步），立即（steer）在前、追加（followUp）在后，档内按收件箱
 * 次序。它们不算轮次：放下之后视图带来真实的用户消息，那时才起新的一轮。
 */
export function buildVisibleItems(
  messages: readonly ChatMessage[],
  isStreaming: boolean,
  pending?: UserTextMessage | null,
  queue?: readonly QueuedInputView[],
  /**
   * 助手卡 key 的前缀：压缩前的历史一段一段单独建（`compacted:<压缩摘要 id>:`），它们的轮次从这一段自己数起，
   * 不能与当前上下文的 `turn:…` 撞上；当前上下文不给前缀，key 与从前一样
   */
  keyPrefix = ''
): VisibleItem[] {
  const items: VisibleItem[] = []
  let group: AssistantMessage[] = []
  /** 到目前为止的用户消息条数（乐观占位也算一条）—— 助手卡 key 的轮次 */
  let turn = 0
  /** 这一轮里已经收口了几张助手卡 */
  let card = 0

  const flush = (streamingTail = false): void => {
    if (group.length === 0) return
    const key = `${keyPrefix}turn:${turn}.${card}`
    const cached = assistantItemCache.get(group[0])
    if (
      cached &&
      cached.key === key &&
      (cached.isStreamingPlaceholder === true) === streamingTail &&
      sameMessages(cached.msgs, group)
    ) {
      items.push(cached)
    } else {
      const item: VisibleItem = {
        key,
        msg: group[group.length - 1],
        msgs: group,
        ...(streamingTail ? { isStreamingPlaceholder: true } : {})
      }
      assistantItemCache.set(group[0], item)
      items.push(item)
    }
    card++
    group = []
  }
  const userTurn = (): void => {
    turn++
    card = 0
  }

  let pendingDateNotice: UserTextMessage | undefined
  let pendingEnvNotice: UserTextMessage | undefined
  const flushInlineNotices = (): void => {
    if (!pendingDateNotice && !pendingEnvNotice) return
    flush()
    if (pendingDateNotice) {
      userTurn()
      items.push(singleItem(pendingDateNotice))
      pendingDateNotice = undefined
    }
    if (pendingEnvNotice) {
      userTurn()
      items.push(singleItem(pendingEnvNotice))
      pendingEnvNotice = undefined
    }
  }

  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i]
    // 跳过 system_notify（但保留 error_event）
    if (msg.role === 'system_notify' && msg.type !== 'error_event') continue

    // 日期变更通知：先收掉前面的助手卡并暂存，若紧跟其后是普通用户消息则挂到该用户气泡正上方合并为同一项；
    // 若后面不是普通用户消息（孤立在末尾或紧跟其他通知/助手消息），再落回独立 DateNoticeRow。
    const dateNotice = asDateNotice(msg)
    if (dateNotice) {
      flush()
      if (pendingDateNotice) flushInlineNotices()
      pendingDateNotice = dateNotice
      continue
    }

    // 运行环境变更通知：与日期变更通知同形，可与日期通知共同挂在紧跟其后的用户气泡正上方。
    const envNotice = asEnvChangeNotice(msg)
    if (envNotice) {
      flush()
      if (pendingEnvNotice) flushInlineNotices()
      pendingEnvNotice = envNotice
      continue
    }

    if (isOrdinaryUserMessage(msg)) {
      flush()
      userTurn()
      items.push(singleItem(msg, pendingDateNotice, pendingEnvNotice))
      pendingDateNotice = undefined
      pendingEnvNotice = undefined
      continue
    }

    flushInlineNotices()

    if (isAssistantMessage(msg)) {
      // 压缩摘要是边界标记，不是某一轮的终答：自成一项，不并入前后任何一张卡 ——
      // 并进去的话，一段没有终答的过程（中止 / steer）会把摘要当成自己的「结论」
      if (msg.metadata?.isCompactionSummary) {
        flush()
        items.push(singleItem(msg))
        continue
      }
      group.push(msg)
      if (isFinalAnswer(msg)) flush()
      continue
    }

    // 后台任务完成通知：若其后（跳过连续的后台通知与被忽略的 system_notify）紧跟真实助手回复或正在流式续跑，
    // 则不劈开助手卡，而是作为合成步骤并入过程区随相邻工具调用一起折叠进 StepGroup；
    // 否则（末尾或后跟用户消息/错误/压缩摘要等）连续 ≥2 条合并为同一折叠项，单条保持独立项。
    const bgNotice = asBackgroundNotice(msg)
    if (bgNotice) {
      let followedByAssistant = isStreaming && !pending
      for (let k = i + 1; k < messages.length; k++) {
        const next = messages[k]
        if (next.role === 'system_notify' && next.type !== 'error_event') continue
        if (asBackgroundNotice(next)) continue
        followedByAssistant = isAssistantMessage(next) && !next.metadata?.isCompactionSummary
        break
      }
      if (followedByAssistant) {
        group.push(wrapBackgroundNoticeStep(bgNotice))
        continue
      }
      flush()
      userTurn()
      const bgRun: UserTextMessage[] = [bgNotice]
      let j = i + 1
      while (j < messages.length) {
        const next = messages[j]
        if (next.role === 'system_notify' && next.type !== 'error_event') {
          j++
          continue
        }
        const nextBg = asBackgroundNotice(next)
        if (nextBg) {
          bgRun.push(nextBg)
          j++
          continue
        }
        break
      }
      i = j - 1
      items.push(bgRun.length === 1 ? singleItem(bgRun[0]) : backgroundGroupItem(bgRun))
      continue
    }

    flush()
    if (msg.role === 'user') userTurn()
    items.push(singleItem(msg))
  }

  // 乐观占位的用户消息：先把没收口的助手卡收掉 —— 它是上一轮的，新一轮的占位卡不该并进去
  if (pending) {
    flush()
    userTurn()
    items.push(singleItem(pending, pendingDateNotice, pendingEnvNotice))
    pendingDateNotice = undefined
    pendingEnvNotice = undefined
  }

  flushInlineNotices()

  if (isStreaming) {
    const sessionId =
      group[0]?.sessionId || pending?.sessionId || messages[messages.length - 1]?.sessionId || ''
    group.push(streamingPlaceholder(sessionId))
    flush(true)
  } else {
    flush()
  }

  if (queue && queue.length > 0) {
    const sessionId = pending?.sessionId || messages[messages.length - 1]?.sessionId || ''
    for (const mode of ['steer', 'followUp'] as const) {
      for (const entry of queue) {
        if (entry.mode === mode) items.push(queuedItem(sessionId, entry))
      }
    }
  }

  return items
}

/**
 * 「新内容」分隔线画在哪一项之前（docs/inbox-read-state-design.md §7）：第一项不早于 `at`（那一轮开跑的时刻）的。
 * 没有锚点、没有这样一项、或者它就是第一项（整条会话都是新的，画了也没有「之前」）→ -1
 */
export function newContentIndex(
  items: Array<{
    msg: { createdAt: number }
    msgs?: Array<{ createdAt: number }>
    bgNotices?: Array<{ createdAt: number }>
  }>,
  at: number | null
): number {
  if (at === null) return -1
  // 助手卡的代表消息是末条（终答），一张卡从哪一刻开始要看它的第一条
  const index = items.findIndex(
    (item) => (item.msgs?.[0] ?? item.bgNotices?.[0] ?? item.msg).createdAt >= at
  )
  return index > 0 ? index : -1
}
