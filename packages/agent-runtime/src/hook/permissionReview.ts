/**
 * 询问点的自动审查 —— 安全模块 `onPermissionRequest` 接缝的跨端共享实现（设计稿 docs/permission-review-design.md）。
 *
 * 策略判出 ask（不含 force-ask）、弹询问卡片之前，安全模块把那次请求交到这里的 `reviewPermissionRequest`。这里投影出
 * 判定型埋点 `permission.request` 的 payload —— 它就是审查 agent 的**全部输入** —— 交给宿主注入的 `decide`
 * （桌面 `hookTriggers.decide` / iOS `hookRunner.decide`），把最严的结论交回。以下情形交回 null，照旧问人：
 *   - 要权限的正是判定型 hook 派出的 agent（防递归：审查员自己要的东西只问人）；
 *   - 没有 hook 命中，或都没给出结论（超时 / 中止 / 失败 / 结论不合格）。
 *
 * **输入只收人写的意图与操作本身**（reasoning-blind）：人发的消息、人对 agent 提问的回答与在询问卡片上
 * 写的反馈；不收 agent 的正文、工具输出、命令的 description 参数 —— 那些正是注入进来、或能拿来说服
 * 审查者的地方。**「人写的」只认来源，不认文字**：ask 工具是内置工具，结果由宿主照人的回答写成；
 * 卡片反馈取自安全模块收到回答时记下的那份（humanFeedbackOf）—— 会话树里那段反馈文字谁都能用一条
 * echo 打印出来，按开头认就是给注入开门。代价：卡片反馈只活在内存里，重启之后不再出现（少一份输入 =
 * 多问，方向是保守的）。
 *
 * 别的会话经会话权限表发进顶层会话的消息（有来源记录）同样列作 delegatedTasks，不算人的意思（2026-10-20）；触发器
 * 替 bot 发的话（来源 `trigger`，2026-10-24）也一样 —— 它是事先写在 bot 文件里的，不是此刻有人在场。
 *
 * 子会话里的「用户消息」多半是父 agent 写的：人发的消息取顶层会话；子会话自己的用户消息按**来源记录**分
 * （`SourceDoc`，转写摘要 user 项的 `source`，§19.7，2026-10-17 裁决）—— 有记录的是父会话代发的，列作
 * delegatedTasks（只是声明，不是授权）；没有记录、且在这条对话**第一条有记录的消息之后**的，是人在子会话里亲手
 * 打的，算进 userMessages；在它之前的、以及整条都没有记录的（升级之前的子会话、旧格式会话），照旧当成父 agent
 * 写的 —— 升级前父会话发的任务同样没有记录，不确定时往保守的方向偏（多问）。子会话里人对 ask 的回答与卡片反馈
 * 照样算人写的，**父会话代答的 ask 不算**（它也进 delegatedTasks —— 不然父 agent 代答一句就成了用户的同意，§19.5）。
 *
 * 宿主只供给事实与通道（`PermissionReviewDeps`）：桌面读 `readSessionTranscript`（旧格式冻结投影 + durable
 * 摘要）并经 `hookTriggers.decide`；iOS 读 `readTranscriptDigest(sessionHost.peek(id))` 并经 `hookRunner.decide`。
 */
import type { PermissionVerdict } from '@shuvix/chat-protocol/types/permissionReview'
import { getSessionDecisions } from '../security/decisionLog'
import { humanFeedbackOf } from '../security/reviewState'
import type {
  PermissionRequestEvent,
  PermissionReviewAnswer,
  SecurityDecisionRecord
} from '../security/types'
import { authorsOf } from '../durable/inputSource'
import type {
  TranscriptAskItem,
  TranscriptAssistantItem,
  TranscriptUserItem
} from '../durable/transcriptDigest'
import type { HookDecision, HookRegistryEntry } from './hookRunner'
import type { DecideTriggerId, PermissionRequestPayload } from './triggerPoints'

const USER_MESSAGE_MAX_CHARS = 1500
const USER_MESSAGES_TAIL = 8
/** 卡片反馈里引用的那张卡的主文本（命令 / 路径…）的上限 */
const FEEDBACK_TARGET_MAX_CHARS = 200
/** 命令 / 路径 / SQL 原文与 diff 预览的上限 —— 审查员要看的是全貌，但一段超长脚本不该撑爆输入 */
const TARGET_MAX_CHARS = 6000
const DIFF_MAX_CHARS = 3000
/** 近期操作条数 */
const RECENT_OPERATIONS = 10

/**
 * 转写项（旧 → 新）。`systemWritten` 只出现在旧格式会话上：系统写的 user 消息（后台完成通知、指令注入）——
 * 审查不收它；durable 的摘要里根本没有系统写的 user。
 */
export type ReviewTranscriptItem =
  | (TranscriptUserItem & { readonly systemWritten?: true })
  | TranscriptAssistantItem
  | TranscriptAskItem

export interface PermissionReviewDeps {
  /** 当前生效的、绑定在 `permission.request` 上的 hook 派发的 agent 档案名集合（每次现取，不缓存） */
  reviewerAgentNames(): ReadonlySet<string>
  /** 读一条会话当前上下文的转写项（旧 → 新）；只读、不创建会话，失败可抛（由上层兜住回 null） */
  readTranscript(sessionId: string): Promise<readonly ReviewTranscriptItem[]>
  /** 直接父会话 id（顶层会话或查不到时返回 null / undefined） */
  parentSessionIdOf(sessionId: string): string | null | undefined
  /** 触发 `permission.request` 判定；无结论返回 null（`hookRunner.decide` / `hookTriggers.decide` 的子集） */
  decide(
    payload: PermissionRequestPayload,
    opts?: { signal?: AbortSignal; ownerTaskId?: number }
  ): Promise<Pick<HookDecision<PermissionVerdict>, 'result' | 'hook'> | null>
  /** 工具卡上的「审查中」状态变化（可选；抛错不影响审查本身） */
  onReviewingChange?(info: {
    sessionId: string
    toolCallId: string
    taskId?: number
    reviewing: boolean
  }): void
  logger?: { warn(message: string): void }
}

export interface PermissionReviewService {
  isReviewerAgent(
    profileName: string | undefined,
    agentKind: 'root' | 'spawned' | undefined,
    reviewers?: ReadonlySet<string>
  ): boolean
  isReviewerIdentity(agent: { profileName: string; kind: 'root' | 'spawned' }): boolean
  buildPermissionRequestPayload(event: PermissionRequestEvent): Promise<PermissionRequestPayload>
  reviewPermissionRequest(
    event: PermissionRequestEvent,
    signal?: AbortSignal
  ): Promise<PermissionReviewAnswer | null>
}

/** 绑在某个判定型埋点上的生效 hook 派发的 agent 名集合（`hookService.agentsBoundTo` 与 iOS 共用） */
export function agentsBoundToTrigger(
  entries: readonly HookRegistryEntry[],
  trigger: DecideTriggerId
): Set<string> {
  const names = new Set<string>()
  for (const entry of entries) {
    if (entry.file.bindings.some((b) => b.trigger === trigger)) names.add(entry.file.agent)
  }
  return names
}

function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}… [${text.length - max} more chars]`
}

export function createPermissionReviewService(deps: PermissionReviewDeps): PermissionReviewService {
  /** 往上找到顶层会话（子会话只许一层；循环上限 4 只是防御坏数据） */
  function topLevelSessionOf(sessionId: string): string {
    let id = sessionId
    for (let i = 0; i < 4; i++) {
      const parent = deps.parentSessionIdOf(id)
      if (!parent) return id
      id = parent
    }
    return id
  }

  /** 首条 + 最近若干条，中间注明省略了多少 */
  function firstAndTail(items: string[]): string[] {
    if (items.length <= USER_MESSAGES_TAIL + 1) return items
    const omitted = items.length - USER_MESSAGES_TAIL - 1
    return [items[0], `(${omitted} earlier messages omitted)`, ...items.slice(-USER_MESSAGES_TAIL)]
  }

  interface HumanInput {
    ts: number
    text: string
  }

  /**
   * 子会话里哪些用户消息是人亲手打的（§19.7 的口径）：没有来源记录、且排在这条对话第一条有来源记录的消息之后。
   * 整条都没有来源记录 → 一条都不算（升级之前的子会话、旧格式会话：父会话写的任务同样没有记录，分不出来）。
   */
  function childHumanMessages(items: readonly ReviewTranscriptItem[]): Set<ReviewTranscriptItem> {
    const users = items.filter(
      (item): item is Extract<ReviewTranscriptItem, { kind: 'user' }> =>
        item.kind === 'user' && !item.systemWritten
    )
    const authors = authorsOf(users, (item) => item.kind === 'user' && !!item.source)
    return new Set(users.filter((item) => authors.get(item) === 'human'))
  }

  function transcriptInputsOf(
    items: readonly ReviewTranscriptItem[],
    isHumanMessage: (item: ReviewTranscriptItem) => boolean
  ): HumanInput[] {
    const inputs: HumanInput[] = []
    for (const item of items) {
      if (item.kind === 'user') {
        if (item.systemWritten || !isHumanMessage(item)) continue
        const text = item.text.trim()
        if (!text) continue
        // 采纳的提议（suggest 工具）：人点了头，但这句话是 agent 写的 —— 说清楚，让审查员只把它当作对这句话本身的同意
        const said = item.suggested
          ? `(the user accepted this suggestion, which the agent wrote) ${text}`
          : text
        inputs.push({ ts: item.ts, text: clip(said, USER_MESSAGE_MAX_CHARS) })
      } else if (item.kind === 'ask') {
        // 父会话代答的不是人写的（§19.5）：它进 delegatedTasks（声明，不是授权），这里不收
        if (item.answeredBy) continue
        inputs.push({
          ts: item.ts,
          text: clip(
            `(answering the agent's question "${item.question}") ${item.answer}`,
            USER_MESSAGE_MAX_CHARS
          )
        })
      }
    }
    return inputs
  }

  /** 人在这个会话的审批卡片上写的反馈（安全模块记下的那份） */
  function feedbackInputsOf(sessionId: string): HumanInput[] {
    return humanFeedbackOf(sessionId).map((note) => ({
      ts: note.ts,
      text: clip(
        `(feedback on the approval card for "${clip(note.target, FEEDBACK_TARGET_MAX_CHARS)}") ${note.text}`,
        USER_MESSAGE_MAX_CHARS
      )
    }))
  }

  function humanInputsOf(
    sessionId: string,
    top: string,
    topItems: readonly ReviewTranscriptItem[],
    ownItems: readonly ReviewTranscriptItem[]
  ): string[] {
    // 顶层会话：人发的都算 —— 只有带来源记录的不算（正常流程里顶层不会有，失败闭合，与代答的 ask 同一方向）
    const inputs = [
      ...transcriptInputsOf(topItems, (item) => !(item.kind === 'user' && item.source)),
      ...feedbackInputsOf(top)
    ]
    if (sessionId !== top) {
      const human = childHumanMessages(ownItems)
      inputs.push(
        ...transcriptInputsOf(ownItems, (item) => human.has(item)),
        ...feedbackInputsOf(sessionId)
      )
    }
    // 稳定排序：同一时刻的先后保持来源内的次序
    inputs.sort((a, b) => a.ts - b.ts)
    return firstAndTail(inputs.map((input) => input.text))
  }

  function delegatedTasksOf(items: readonly ReviewTranscriptItem[]): string[] {
    const human = childHumanMessages(items)
    return drivenInputsOf(items, (item) => !human.has(item))
  }

  function drivenInputsOf(
    items: readonly ReviewTranscriptItem[],
    isDelegated: (item: ReviewTranscriptItem) => boolean
  ): string[] {
    const tasks: string[] = []
    for (const item of items) {
      if (item.kind === 'ask' && item.answeredBy) {
        const by = item.answeredBy.kind === 'session' ? 'another session' : 'the parent session'
        tasks.push(
          clip(
            `(${by} answered the agent's question "${item.question}" for the user) ${item.answer}`,
            USER_MESSAGE_MAX_CHARS
          )
        )
        continue
      }
      if (item.kind !== 'user' || item.systemWritten || !isDelegated(item)) continue
      const text = item.text.trim()
      if (!text) continue
      tasks.push(
        clip(
          item.source?.kind === 'trigger'
            ? `(sent by a scheduled trigger on behalf of bot "${item.source.bot}", not typed by the user now) ${text}`
            : text,
          USER_MESSAGE_MAX_CHARS
        )
      )
    }
    return firstAndTail(tasks)
  }

  /** 决策日志里一条记录的结果（给审查员看的一个词组） */
  function outcomeOf(record: SecurityDecisionRecord): string {
    if (record.userResponse === 'unattended') {
      return record.review
        ? `reviewer ${record.review.decision}, then refused: nobody was there to approve`
        : 'refused: nobody was there to approve'
    }
    if (record.review) {
      return record.userResponse
        ? `reviewer ${record.review.decision}, then user ${record.userResponse}`
        : `reviewer ${record.review.decision}`
    }
    if (record.userResponse) return `user ${record.userResponse}`
    return record.effect === 'allow' ? 'allowed' : record.effect
  }

  function isReviewerAgent(
    profileName: string | undefined,
    agentKind: 'root' | 'spawned' | undefined,
    reviewers?: ReadonlySet<string>
  ): boolean {
    // 根 agent 先排除：每次工具调用都会问到这里，不为它去扫 hook 目录
    if (agentKind !== 'spawned' || !profileName) return false
    return (reviewers ?? deps.reviewerAgentNames()).has(profileName)
  }

  function isReviewerIdentity(agent: { profileName: string; kind: 'root' | 'spawned' }): boolean {
    return isReviewerAgent(agent.profileName, agent.kind)
  }

  /** 本会话最近判定过的操作（旧 → 新），不含这一次 */
  function recentOperationsOf(
    sessionId: string,
    toolCallId: string
  ): PermissionRequestPayload['recentOperations'] {
    const reviewers = deps.reviewerAgentNames()
    return getSessionDecisions(sessionId)
      .filter(
        (record) =>
          record.toolCallId !== toolCallId &&
          !isReviewerAgent(record.subject.profileName, record.subject.agentKind, reviewers)
      )
      .slice(0, RECENT_OPERATIONS)
      .reverse()
      .map((record) => ({
        target: `${record.toolName}: ${record.objectSummary}`,
        outcome: outcomeOf(record)
      }))
  }

  /** 客体的其余事实 —— 按类型只取标量；命令客体的解析属性（惰性 getter）不碰 */
  function factsOf(event: PermissionRequestEvent): PermissionRequestPayload['operation']['facts'] {
    const { request } = event
    const object = request.object
    const facts: PermissionRequestPayload['operation']['facts'] = {}
    const put = (key: string, value: unknown): void => {
      if (typeof value === 'string' && value !== '') facts[key] = value
      else if (typeof value === 'number' || typeof value === 'boolean') facts[key] = value
    }
    switch (object.type) {
      case 'command':
        put('channel', object.channel)
        put('host', object.host)
        put('sandboxed', object.sandboxed)
        put('unconfinedReason', object.unconfinedReason)
        put('background', event.background === true)
        break
      case 'path':
        put('path', object.path)
        if (object.requestedPath !== object.path) put('requestedPath', object.requestedPath)
        if (event.preview?.kind === 'diff') {
          put('diff', clip(event.preview.diff, DIFF_MAX_CHARS))
          put('isNewFile', event.preview.isNewFile === true)
        }
        break
      case 'database':
        put('connection', object.credential)
        put('dbType', object.dbType)
        put('readonly', object.readonly)
        break
      case 'url':
        put('scheme', object.scheme)
        put('host', object.host)
        put('browser', object.browser)
        break
      case 'gitTool':
        put('gitAction', object.gitAction)
        put('force', object.force)
        put('delete', object.delete)
        break
      case 'session':
        put('sessionId', object.sessionId)
        put('title', object.title)
        put('ownTurn', object.ownTurn)
        if (event.preview?.kind === 'message')
          put('message', clip(event.preview.text, DIFF_MAX_CHARS))
        break
      case 'widget':
        put('widgetId', object.widgetId)
        put('name', object.name)
        put('operation', object.operation)
        break
      case 'library':
        put('itemId', object.itemId)
        put('name', object.name)
        put('linked', object.linked)
        break
      case 'extension':
        put('server', object.server)
        put('builtin', object.builtin)
        break
      case 'channel':
        put('channel', object.channel)
        put('scope', object.scope)
        put('access', object.access)
        if (event.preview?.kind === 'settings') {
          put('title', event.preview.title)
          put(
            'changes',
            clip(
              event.preview.rows.map((row) => `${row.label}: ${row.value}`).join('\n'),
              DIFF_MAX_CHARS
            )
          )
        }
        break
      case 'invocation':
        put('mcpServer', object.mcpServer)
        put('mcpTool', object.mcpTool)
        put('mcpTrusted', object.mcpTrusted)
        put('readOnly', object.readOnly)
        put('destructive', object.destructive)
        put('openWorld', object.openWorld)
        break
    }
    put('workingDirectory', request.environment.workspaceDir)
    put('platform', request.environment.platform)
    return facts
  }

  function policyNamesOf(decision: PermissionRequestEvent['decision']): string[] {
    const named = decision.prompt?.policies ?? []
    if (named.length > 0) return named
    const hash = decision.winning.lastIndexOf('#')
    const policy = hash > 0 ? decision.winning.slice(0, hash) : ''
    return policy ? [policy] : []
  }

  async function buildPermissionRequestPayload(
    event: PermissionRequestEvent
  ): Promise<PermissionRequestPayload> {
    const { request, decision } = event
    const sessionId = request.subject.sessionId
    const top = topLevelSessionOf(sessionId)
    const topItems = await deps.readTranscript(top)
    const ownItems = top === sessionId ? topItems : await deps.readTranscript(sessionId)
    const tool = request.tool
      ? request.tool.operation
        ? `${request.tool.name}: ${request.tool.operation}`
        : request.tool.name
      : ''
    return {
      sessionId,
      agent: {
        profile: request.subject.profileName ?? '',
        kind: request.subject.agentKind ?? 'root'
      },
      operation: {
        tool,
        action: request.action,
        objectType: request.object.type,
        target: clip(event.command, TARGET_MAX_CHARS),
        facts: factsOf(event)
      },
      policy: {
        names: policyNamesOf(decision),
        prompt: decision.prompt?.text ?? ''
      },
      userMessages: humanInputsOf(sessionId, top, topItems, ownItems),
      delegatedTasks:
        top === sessionId
          ? drivenInputsOf(ownItems, (item) => item.kind === 'user' && !!item.source)
          : delegatedTasksOf(ownItems),
      recentOperations: recentOperationsOf(sessionId, event.toolCallId)
    }
  }

  function notifyReviewing(
    sessionId: string,
    toolCallId: string,
    taskId: number | undefined,
    reviewing: boolean
  ): void {
    if (!deps.onReviewingChange) return
    try {
      deps.onReviewingChange({
        sessionId,
        toolCallId,
        ...(taskId === undefined ? {} : { taskId }),
        reviewing
      })
    } catch {
      // 「审查中」只是界面提示，不能反过来影响审查结论
    }
  }

  async function reviewPermissionRequest(
    event: PermissionRequestEvent,
    signal?: AbortSignal
  ): Promise<PermissionReviewAnswer | null> {
    const subject = event.request.subject
    if (subject.kind !== 'agent') return null
    // 防递归：判定型 hook 派出的 agent 自己要权限，不再交给审查
    if (isReviewerAgent(subject.profileName, subject.agentKind)) return null
    const reviewers = deps.reviewerAgentNames()
    // 没有 hook 绑在这个埋点上就不会有审查：也就不报「审查中」，免得卡片闪一下
    const announce = reviewers.size > 0 && !!event.toolCallId
    if (announce) notifyReviewing(subject.sessionId, event.toolCallId, event.taskId, true)
    try {
      const payload = await buildPermissionRequestPayload(event)
      const decision = await deps.decide(
        payload,
        event.taskId === undefined ? { signal } : { signal, ownerTaskId: event.taskId }
      )
      return decision ? { verdict: decision.result, source: decision.hook } : null
    } catch (err) {
      deps.logger?.warn(
        `permission review failed: ${err instanceof Error ? err.message : String(err)}`
      )
      return null
    } finally {
      if (announce) notifyReviewing(subject.sessionId, event.toolCallId, event.taskId, false)
    }
  }

  return {
    isReviewerAgent,
    isReviewerIdentity,
    buildPermissionRequestPayload,
    reviewPermissionRequest
  }
}
