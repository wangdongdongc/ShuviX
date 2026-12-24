/**
 * `session` 工具 —— 宿主无关的唯一实现（桌面与 iOS 共用同一份 schema、描述、动作枚举与旧名别名、标题校验、
 * 幂等 memo、replay: 'safe'、安全 PEP 调用点与 `<session>` 排版）。
 *
 * 调用方恒取 `host.sessionId()`（root=自身；spawned/hook=归属会话）。`set-title` 只改调用方自己 ——
 * hook 派发的 agent（如内置 titler）因此天然落在触发它的那个会话上。
 *
 * 工具层只做参数面、准入调用顺序与文案排版；子会话驱动的准入与执行由宿主通过 `SessionToolRunner`
 * 端口提供（桌面：`services/subSessionRunner.ts`；iOS：接 `DurableSession` / `SessionHost` 的薄适配）。
 * 各端**不再各写一个 `session` 工具**（iOS 曾另写一份缩减版 `iosSessionTool.ts`，action 少了 4 个、
 * `prompt` 退化成前台阻塞、replay 与校验全走样、结果还返回了 durable 不读的 `content` 字段）。
 */
import { StringEnum } from '@earendil-works/pi-ai'
import { arr, num, obj, opt, str } from '@earendil-works/pi-schema'
import { v7 as uuidv7 } from 'uuid'
import type { SessionToolDetails } from '@shuvix/chat-protocol/types/chatMessage'
import type { CallOwner, ToolCallScope } from './toolCall'
import { callOwnerOf } from './toolCall'
import { BaseTool } from './baseTool'
import type { ToolResult } from './toolResult'
import { OUTLINE_LIMITS } from '../outline/sessionOutline'
import { blockedOnApproval, renderBackgroundTasks, renderPendingAsks } from './sessionToolText'
import {
  DEFAULT_FOLLOWING_TURN_TIMEOUT_SEC,
  DEFAULT_WAIT_TIMEOUT_SEC,
  type AuthorizeSessionAccess,
  type PromptOutcome,
  type SessionMoveOutcome,
  type SessionMovePlan,
  type SessionToolRunner,
  type SubSessionInfo
} from './sessionToolTypes'

export const SESSION_TOOL_NAME = 'session'

/** 标题长度上限（会话列表一行可辨；超长直接拒绝让模型改短，而不是静默截断） */
const TITLE_MAX_CHARS = 60

const ACTIONS = [
  'set-title',
  'create-sub-session',
  'prompt-session',
  'wait-for-sessions',
  'wait-for-next-turn',
  'list-sessions',
  'read-session',
  'stop-session',
  'answer-session',
  'steer-session',
  'inspect-session',
  'move-session'
] as const

type SessionAction = (typeof ACTIONS)[number]

/**
 * 2026-10-20 之前的动作名（只认子会话的时候）→ 现在的名字。不进 schema：崩溃之前发出、重跑时带回来的调用还是旧名
 */
const LEGACY_ACTIONS: Readonly<Record<string, SessionAction>> = {
  'prompt-sub-session': 'prompt-session',
  'wait-for-sub-sessions': 'wait-for-sessions',
  'list-sub-sessions': 'list-sessions',
  'read-sub-session': 'read-session',
  'stop-sub-session': 'stop-session',
  'answer-sub-session': 'answer-session',
  'steer-sub-session': 'steer-session',
  'inspect-sub-session': 'inspect-session'
}

export const SessionParamsSchema = obj(
  {
    action: StringEnum(ACTIONS, {
      description: 'What to do. See the tool description for what each action does.'
    }),
    title: opt(
      str({
        description: `For "set-title": the new title (at most ${TITLE_MAX_CHARS} characters, in the conversation's language). For "create-sub-session": an optional title.`
      })
    ),
    agent_profile: opt(
      str({
        description:
          'For "create-sub-session": the agent profile it runs as (e.g. "coding"); omit for this session\'s own base profile.'
      })
    ),
    session_id: opt(
      str({
        description:
          'The session to address: one of your sub-sessions, or another session by the exact id the user gave you. May be omitted when you have exactly one sub-session. "wait-for-sessions" without it waits for every running one you started.'
      })
    ),
    session_ids: opt(
      arr(str(), {
        description:
          'For "move-session": the ids of the sessions to move, each exactly as the user gave it.'
      })
    ),
    message: opt(
      str({
        description:
          'For "prompt-session": the message, self-contained, in your own words. If the receiving agent takes the user\'s words, ShuviX attaches them verbatim after your text (the receipt says so) — don\'t copy them in. For "steer-session": what to tell the running turn. For "answer-session": your answer in your own words, instead of `selections`.'
      })
    ),
    ask_id: opt(
      str({
        description:
          'For "answer-session": the question to answer (its `ask_id`); may be omitted when exactly one question is waiting.'
      })
    ),
    selections: opt(
      arr(str(), {
        description:
          'For "answer-session": the options you pick, each exactly as its label reads (one or several).'
      })
    ),
    turns: opt(
      num({
        description: `For "inspect-session": how many recent turns to outline (default ${OUTLINE_LIMITS.defaultTurns}, at most ${OUTLINE_LIMITS.maxTurns}).`
      })
    ),
    item: opt(
      str({
        description:
          'For "inspect-session": expand one line of the outline by its ref (e.g. "#12.3") — full text, or a tool call\'s arguments and result.'
      })
    ),
    match: opt(
      str({
        description:
          'For "inspect-session": find the lines of the whole conversation that contain this text (case-insensitive).'
      })
    ),
    before: opt(
      str({
        description:
          'For "inspect-session": continue an outline that was cut at the size limit — pass the ref it gave you.'
      })
    ),
    timeout_seconds: opt(
      num({
        description: `For "wait-for-sessions" (default ${DEFAULT_WAIT_TIMEOUT_SEC}s) and "wait-for-next-turn" (default ${DEFAULT_FOLLOWING_TURN_TIMEOUT_SEC}s): how long to wait. On timeout everything keeps running.`
      })
    ),
    active_since: opt(
      str({
        description:
          'For "list-sessions": instead of your sub-sessions, list the sessions that had messages on or after this local date (YYYY-MM-DD), as on the calendar.'
      })
    ),
    active_until: opt(
      str({
        description:
          'For "list-sessions" with `active_since`: the last local date to include (YYYY-MM-DD, default today).'
      })
    )
  },
  { open: true }
)

export const SESSION_DESCRIPTION = `Read or change the session this task belongs to, manage its sub-sessions, and work with other sessions.

A sub-session is an ordinary session you own — its own conversation, model, tools and history; the user sees it nested under this one and can read or continue it. Unlike the \`agent\` tool's sub-agent, it outlives a single answer. Sub-sessions cannot create sub-sessions.

Give each sub-session a responsibility — a module, a feature, a recurring kind of work — and name it in the title. It keeps what it has read and learned (and compacts its own history), so later work in the same area goes back to it with "prompt-session" rather than to a new one that has to explore everything again; create another only for a separate area, or for work that has to run while the right one is busy.

Other sessions: when the user mentions a session in a message you see \`[session: id <id> — "<title>"]\`; pass that exact id in \`session_id\` to use it with the same actions as a sub-session (all but "create-sub-session"). Never guess an id. The first time you read or message a session that is not your sub-session, the user is asked to approve — reading ("read-session", "inspect-session", "wait-for-sessions", "wait-for-next-turn") and talking ("prompt-session" and the rest) separately; collecting, answering, steering or stopping a turn you started there needs no further approval. If the user declines, do not look for another way in.

Actions:
- "set-title": rename THIS session (\`title\`, at most ${TITLE_MAX_CHARS} characters).
- "create-sub-session": start an empty sub-session and return its id (optional \`title\` and \`agent_profile\`). It inherits this session's project, model, thinking level, MCP servers and skills.
- "prompt-session": send \`message\` into \`session_id\` as if the user typed it. It returns a receipt at once and the turn runs in the background. This is also how a new sub-session gets its first task.
- "wait-for-sessions": block until the turns you started finish (or one stops to ask something) and return all their answers. It returns at once for a session that is not running a turn.
- "wait-for-next-turn": block until \`session_id\` finishes its NEXT turn, whoever starts it, and return its answer — also when it is idle now. Use it when a turn you started has ended but the work goes on there: it handed work to its own sub-sessions or left something running in the background, and its next turn (when that work comes back) is the one you need. You get no notice for a turn you did not start, so wait for it instead of ending your turn. It also returns when the session stops to ask something, and at once if it is already waiting on a question or was cut off.
- "list-sessions": your sub-sessions and the other sessions you may use, with their status (idle / running / waiting-input / interrupted). With \`active_since\` (and optionally \`active_until\`): the sessions that had messages in that date range, as on the calendar — only those you may read without asking are listed (each with \`last_active\`, the \`bot\` it is bound to, and \`inputs\`: who wrote its messages in that range — \`local\` / \`remote\` / \`chrome\` / \`telegram\` are the user, \`trigger\` a bot trigger, \`session\` / \`parent-session\` another session); the others are only counted. Your own session is marked \`self="true"\`.
- "read-session": the latest answer of \`session_id\`.
- "stop-session": stop what \`session_id\` is doing (in another session, only a turn you started).
- "answer-session": answer a question it asked in a turn you started (\`ask_id\`, then \`selections\` with exact option labels or \`message\` in your own words); like "prompt-session" it returns at once and the turn carries on in the background.
- "steer-session": tell a turn you started something while it is running (\`message\`); it reads it at its next step.
- "inspect-session": look at what happened inside \`session_id\` — an outline of its latest turn, one line per step with a ref (\`turns\` for more, \`before\` to page back), \`item\` to expand one ref, \`match\` to search the whole conversation. Collect answers with "read-session" / "wait-for-sessions"; inspect only when the answer does not explain what happened (a failure, a stall, something unexpected, \`user-intervened="true"\` — the user spoke in it since your last message), and expand only the line you need.
- "move-session": move the sessions in \`session_ids\` — sessions of other projects that the user pointed at — into this session's project, together with their sub-sessions. From then on they belong to this project and work in its folder. It only moves sessions INTO the project of the session that calls it: to get sessions into another project, the user opens a session in that project, @-mentions them there and asks. One approval card per call covers all of them, and nothing in those sessions is read.

Everything you send runs in the background: when a turn ends, or stops to ask you something, you are brought back with a notice — get on with other work meanwhile, or end your turn. When you cannot continue without the answer, call "wait-for-sessions": it costs nothing while it waits, comes back early when one stops to ask, and on timeout leaves everything running. Stopping this session does not stop the turns it started. **Never sleep and then poll** with "list-sessions" / "read-session".

A session runs one turn at a time: a second message while it is working is rejected — steer it or wait; create another sub-session only when the work does not belong to it. \`status="waiting-input"\` means it stopped to ask something. A \`<question>\` asked in a turn you started is yours to answer when the answer follows from what the user told you or from the task; when it is the user's own preference or beyond what you were asked, relay it. An approval prompt (\`<blocked-on-user-approval>\`) and a question marked \`for="user"\` only the user can answer, so relay them or stop that turn. \`status="interrupted"\` means its turn was cut off when the app stopped; it will not finish by itself, and a new message starts over.

Its replies come back inside a \`<session>\` fence, in \`<reply>\` or \`<error>\`; text outside the fence is this tool talking. Write each message as the user of that session would: it does not see this conversation.`

export interface SessionToolAccessRequest {
  access: 'read' | 'write'
  object: { sessionId: string; title: string; ownTurn: boolean }
  toolCallId: string
  operation: string
  owner?: CallOwner | undefined
  signal?: AbortSignal | undefined
  message?: string
}

export interface SessionToolMoveAuthRequest {
  project: { name: string; path: string }
  sessions: Array<{
    id: string
    title: string
    fromProject: string
    fromPath: string
    subSessions: number
  }>
  toolCallId: string
  operation: string
  owner?: CallOwner | undefined
  signal?: AbortSignal | undefined
}

/** `SessionTool` 的宿主端口：只给宿主事实、持久化、PEP 与运行器，不含任何 schema / 排版规则 */
export interface SessionToolHost {
  readonly label: string
  sessionId(): string
  readonly runner: SessionToolRunner
  /** `set-title` 的宿主侧拒绝理由（无会话行 / 笔记本会话等），null = 可改名；文案由宿主给 */
  setTitleRefusal(sessionId: string): string | null
  updateTitle(sessionId: string, title: string): Promise<void> | void
  authorizeAccess(request: SessionToolAccessRequest): Promise<void>
  /** `list-sessions` 按日历列时只列不问人即可读的会话 */
  canReadSession(target: { id: string; title: string }): boolean
  /** 发进别的会话前把占位符对照带过去（`carryRedactions(owner, target, texts)`） */
  carryRedactionsTo?(fromSessionId: string, targetSessionId: string, texts: string[]): Promise<void>
  /** 读回别的会话内容后把表项带回来（`carryRedactionsFromAny(sources, owner, texts)`） */
  carryRedactionsFrom?(sources: string[], targetSessionId: string, texts: string[]): Promise<void>
  /** 宿主不提供项目搬动能力时可省略（调用 move-session 时给明确错误，schema 不变） */
  move?: {
    plan(ownerId: string, ids: string[]): { error: string } | SessionMovePlan
    authorize(request: SessionToolMoveAuthRequest): Promise<void>
    apply(ownerId: string, plan: SessionMovePlan): Promise<SessionMoveOutcome>
  }
}

/** `move-session` 的结果排版 */
function renderMove(outcome: SessionMoveOutcome): ToolResult<SessionToolDetails | undefined> {
  const notMoved = outcome.refused.map(
    (r) => `- ${r.title === undefined ? '' : `"${attr(r.title)}" `}(${attr(r.id)}): ${r.reason}`
  )
  if (outcome.moved.length === 0 && outcome.already.length === 0) {
    throw new Error(['Nothing was moved.', ...notMoved].join('\n'))
  }
  const lines: string[] = []
  if (outcome.moved.length > 0) {
    lines.push(
      [
        `Moved into project "${attr(outcome.project.name)}":`,
        ...outcome.moved.map(
          (m) =>
            `<session id="${attr(m.id)}" title="${attr(m.title)}" from-project="${attr(m.fromProject)}" sub-sessions="${m.subSessions}"/>`
        )
      ].join('\n')
    )
    const relocated = outcome.moved.filter((m) => m.directoryChanged)
    if (relocated.length > 0) {
      const stale = relocated.reduce((n, m) => n + m.promptNotRebuilt, 0)
      lines.push(
        (relocated.length === outcome.moved.length
          ? `Moved from a project in another folder: the working folder is now ${outcome.project.path}.`
          : `${relocated.length} of them came from a project in another folder: for those the working folder is now ${outcome.project.path}.`) +
          ' ' +
          (stale === 0
            ? 'System prompts were rebuilt for this project.'
            : `The system prompt of ${stale} session${stale === 1 ? '' : 's'} could not be rebuilt just now; the user can rebuild it from that session's system-prompt notice.`)
      )
    }
  }
  if (outcome.already.length > 0) {
    lines.push(
      `Already in this project: ${outcome.already.map((a) => `"${attr(a.title)}" (${attr(a.id)})`).join(', ')}.`
    )
  }
  if (notMoved.length > 0) lines.push(['Not moved:', ...notMoved].join('\n'))
  return text(...lines)
}

interface SessionToolParams {
  action: SessionAction
  title?: string
  agent_profile?: string
  session_id?: string
  session_ids?: string[]
  /** 2026-10-20 之前的参数名（重跑时带回来的旧调用）；不进 schema */
  sub_session_id?: string
  message?: string
  ask_id?: string
  selections?: string[]
  turns?: number
  item?: string
  match?: string
  before?: string
  timeout_seconds?: number
  active_since?: string
  active_until?: string
}

const COLLECT_HINT =
  'You do not have to wait here: when the turn ends, or stops to ask you something, you are brought back with a notice (at the latest, when the user next speaks). Get on with other work, or tell the user what you started. If you need the answer inside this same turn, collect it with action "wait-for-sessions" — one call that blocks until it is done and hands back the answer. Do NOT sleep and poll.'

function userWordsLine(n: number | undefined): string {
  if (!n) return ''
  return `ShuviX attached ${n} of the user's own ${n === 1 ? 'message' : 'messages'} from this session to it, verbatim, after your text — you need not restate what the user said.`
}

const PLACEHOLDER_LIKE = /[A-Za-z][A-Za-z0-9_]*_[A-Za-z2-7]{8}/

const CARRY_BACK_ACTIONS: ReadonlySet<string> = new Set([
  'prompt-session',
  'wait-for-sessions',
  'wait-for-next-turn',
  'read-session',
  'answer-session',
  'steer-session',
  'inspect-session'
])

function text(...lines: string[]): ToolResult<SessionToolDetails | undefined> {
  return {
    content: [{ type: 'text' as const, text: lines.filter(Boolean).join('\n\n') }],
    details: undefined
  }
}

function backgroundText(...lines: string[]): ToolResult<SessionToolDetails> {
  return {
    content: [{ type: 'text' as const, text: lines.filter(Boolean).join('\n\n') }],
    details: { type: 'session', background: true }
  }
}

function attr(value: string): string {
  return value
    .replace(/[\r\n]+/g, ' ')
    .replace(/"/g, "'")
    .trim()
}

function openTag(info: SubSessionInfo, extra = ''): string {
  const intervened = info.userIntervened ? ' user-intervened="true"' : ''
  return `<session id="${attr(info.id)}" title="${attr(info.title)}" status="${info.status}"${intervened}${extra}>`
}

const INTERRUPTED_NOTE =
  '<note>Interrupted when the app stopped — it is not running and will not finish on its own. A new message starts over (discarding that unfinished turn), or the user can continue it in that session.</note>'

function renderChild(info: SubSessionInfo & { answer?: string; isError?: boolean }): string {
  const backgroundTasks = renderBackgroundTasks(info.backgroundTasks)
  if (info.status === 'waiting-input') {
    return [
      openTag(info),
      ...(info.pendingAsks?.length
        ? renderPendingAsks(info.pendingAsks)
        : [blockedOnApproval(info.blockedOn)]),
      ...(info.answer ? [`<earlier-reply>\n${info.answer}\n</earlier-reply>`] : []),
      ...backgroundTasks,
      '</session>'
    ].join('\n')
  }
  if (info.status === 'interrupted') {
    return [openTag(info), INTERRUPTED_NOTE, ...backgroundTasks, '</session>'].join('\n')
  }
  const body = info.answer
    ? info.isError
      ? `<error>\n${info.answer}\n</error>`
      : `<reply>\n${info.answer}\n</reply>`
    : info.status === 'running'
      ? '<note>Still running. It was NOT cancelled.</note>'
      : '<note>No reply yet.</note>'
  return [openTag(info), body, ...backgroundTasks, '</session>'].join('\n')
}

function renderTurn(
  res: PromptOutcome,
  startedLine: string
): ToolResult<SessionToolDetails | undefined> {
  const attached = userWordsLine(res.userWords)
  if (res.kind === 'started') {
    return backgroundText(
      `<session id="${attr(res.id)}" status="running"/>`,
      startedLine,
      attached,
      COLLECT_HINT
    )
  }
  if (res.kind === 'finished') {
    return text(
      `<session id="${attr(res.id)}" status="idle"/>`,
      'That turn already finished before the app restarted — nothing was sent again. Read its answer with "read-session".'
    )
  }
  if (!res.info) {
    return backgroundText(
      `<session id="${attr(res.id)}" status="waiting-input"/>`,
      attached,
      'It stopped to ask something in the turn you started. See the question with "read-session".'
    )
  }
  return backgroundText(
    renderChild(res.info),
    attached,
    'The turn is still open: once it is answered it carries on, and you are brought back when it ends.'
  )
}

const SPOKEN_ACTIONS: ReadonlySet<SessionAction> = new Set([
  'prompt-session',
  'steer-session',
  'answer-session'
])

function spokenOf(params: SessionToolParams): { message?: string } {
  if (params.message?.trim()) return { message: params.message }
  const picked = (params.selections ?? []).filter((s) => typeof s === 'string' && s.trim())
  return picked.length ? { message: picked.join(', ') } : {}
}

const MEMO_CREATE_ID = 'session.create-sub-session.id'
const MEMO_WAIT_TARGETS = 'session.wait-for-sub-sessions.targets'

export class SessionTool extends BaseTool<typeof SessionParamsSchema> {
  readonly name = SESSION_TOOL_NAME
  readonly label: string
  readonly description = SESSION_DESCRIPTION
  readonly parameters = SessionParamsSchema
  readonly replay = 'safe' as const

  constructor(private readonly host: SessionToolHost) {
    super()
    this.label = host.label
  }

  async preExecute(): Promise<void> {
    /* no-op */
  }

  protected async securityCheck(): Promise<void> {
    /* no-op —— 客体（要交互的那条会话）由运行器落定之后才知道：门在 authorizeFor 里 */
  }

  protected async executeInternal(
    toolCallId: string,
    rawParams: SessionToolParams,
    signal: AbortSignal | undefined,
    call: ToolCallScope
  ): Promise<ToolResult<SessionToolDetails | undefined>> {
    const action = LEGACY_ACTIONS[rawParams.action] ?? rawParams.action
    const params: SessionToolParams = {
      ...rawParams,
      action,
      session_id: rawParams.session_id ?? rawParams.sub_session_id
    }
    if (action === 'move-session') return this.moveSessions(params, toolCallId, call, signal)
    const authorize = this.authorizeFor(action, params, toolCallId, call, signal)
    const target = params.session_id?.trim()
    if (action === 'answer-session' && target && this.host.carryRedactionsTo) {
      await this.host.carryRedactionsTo(this.host.sessionId(), target, [
        params.message ?? '',
        ...(params.selections ?? []).map(String)
      ])
    }
    const result = await this.dispatch(action, params, rawParams, call, authorize, signal)
    if (CARRY_BACK_ACTIONS.has(action) && this.host.carryRedactionsFrom) {
      const texts = result.content.flatMap((block) => (block.type === 'text' ? [block.text] : []))
      if (texts.some((t) => PLACEHOLDER_LIKE.test(t))) {
        const listed = target ? undefined : this.host.runner.list(this.host.sessionId())
        const sources = target
          ? [target]
          : listed && !('error' in listed)
            ? listed.subSessions.map((s) => s.id)
            : []
        await this.host.carryRedactionsFrom(sources, this.host.sessionId(), texts)
      }
    }
    return result
  }

  private async dispatch(
    action: SessionAction,
    params: SessionToolParams,
    rawParams: SessionToolParams,
    call: ToolCallScope,
    authorize: AuthorizeSessionAccess,
    signal: AbortSignal | undefined
  ): Promise<ToolResult<SessionToolDetails | undefined>> {
    switch (action) {
      case 'set-title':
        return this.setTitle(params.title)
      case 'create-sub-session':
        return this.createSubSession(params, call)
      case 'prompt-session':
        return this.promptSubSession(params, call, authorize)
      case 'wait-for-sessions':
        return this.waitForSubSessions(params, call, authorize, signal)
      case 'wait-for-next-turn':
        return this.waitForFollowingTurn(params, authorize, signal)
      case 'list-sessions':
        if (params.active_until !== undefined && params.active_since === undefined) {
          throw new Error(
            '"active_until" needs "active_since": give the first date of the range as well.'
          )
        }
        return params.active_since !== undefined
          ? this.listActiveSessions(params)
          : this.listSubSessions()
      case 'read-session':
        return this.readSubSession(params, authorize)
      case 'stop-session':
        return this.stopSubSession(params, authorize)
      case 'answer-session':
        return this.answerSubSession(params, authorize)
      case 'steer-session':
        return this.steerSubSession(params, call, authorize)
      case 'inspect-session':
        return this.inspectSubSession(params, authorize)
      default:
        throw new Error(
          `Unknown action "${String(rawParams.action)}". Valid actions: ${ACTIONS.join(', ')}`
        )
    }
  }

  private authorizeFor(
    action: SessionAction,
    params: SessionToolParams,
    toolCallId: string,
    call: ToolCallScope,
    signal: AbortSignal | undefined
  ): AuthorizeSessionAccess {
    return (target, access, ownTurn) => {
      const spoken = SPOKEN_ACTIONS.has(action) ? spokenOf(params) : {}
      return this.host.authorizeAccess({
        access,
        object: { sessionId: target.id, title: target.title, ownTurn },
        toolCallId,
        operation: action,
        owner: callOwnerOf(call),
        signal,
        ...spoken
      })
    }
  }

  private async moveSessions(
    params: SessionToolParams,
    toolCallId: string,
    call: ToolCallScope,
    signal: AbortSignal | undefined
  ): Promise<ToolResult<SessionToolDetails | undefined>> {
    if (!this.host.move) {
      throw new Error('Moving sessions is not supported on this host.')
    }
    const move = this.host.move
    const ownerId = this.host.sessionId()
    const ids = [
      ...(Array.isArray(params.session_ids) ? params.session_ids : []),
      ...(params.session_id ? [params.session_id] : [])
    ].filter((id): id is string => typeof id === 'string')
    const plan = move.plan(ownerId, ids)
    if ('error' in plan) throw new Error(plan.error)
    if (plan.candidates.length > 0) {
      await move.authorize({
        project: { name: plan.project.name, path: plan.project.path },
        sessions: plan.candidates.map((c) => ({
          id: c.id,
          title: c.title,
          fromProject: c.fromProject.name,
          fromPath: c.fromProject.path,
          subSessions: c.children.length
        })),
        toolCallId,
        operation: 'move-session',
        owner: callOwnerOf(call),
        signal
      })
    }
    return renderMove(await move.apply(ownerId, plan))
  }

  private async createSubSession(
    params: SessionToolParams,
    call: ToolCallScope
  ): Promise<ToolResult<SessionToolDetails | undefined>> {
    const id = await call.api.memo<string>(MEMO_CREATE_ID, uuidv7(), call.context)
    const res = await this.host.runner.create(this.host.sessionId(), {
      title: params.title,
      agentProfile: params.agent_profile,
      id
    })
    if ('error' in res) throw new Error(res.error)
    return text(
      `<session id="${attr(res.id)}" title="${attr(res.title)}" status="created"/>`,
      params.message?.trim()
        ? 'Nothing was sent to it: "create-sub-session" does not take `message`.'
        : '',
      'Send it its task with action "prompt-session" — it runs in the background, and you are brought back when it is done.'
    )
  }

  private async promptSubSession(
    params: SessionToolParams,
    call: ToolCallScope,
    authorize: AuthorizeSessionAccess
  ): Promise<ToolResult<SessionToolDetails | undefined>> {
    const res = await this.host.runner.prompt({
      parentId: this.host.sessionId(),
      childId: (params.session_id ?? '').trim(),
      message: params.message ?? '',
      authorize,
      requestId: `subsession:${this.host.sessionId()}:${call.taskId}`
    })
    if ('error' in res) throw new Error(res.error)
    return renderTurn(res, 'Started in the background.')
  }

  private async answerSubSession(
    params: SessionToolParams,
    authorize: AuthorizeSessionAccess
  ): Promise<ToolResult<SessionToolDetails | undefined>> {
    const res = await this.host.runner.answer({
      parentId: this.host.sessionId(),
      childId: (params.session_id ?? '').trim(),
      authorize,
      ...(params.ask_id ? { askId: params.ask_id } : {}),
      ...(params.selections ? { selections: params.selections } : {}),
      ...(params.message !== undefined ? { message: params.message } : {})
    })
    if ('error' in res) throw new Error(res.error)
    return renderTurn(res, 'Answered; it carries on in the background.')
  }

  private async inspectSubSession(
    params: SessionToolParams,
    authorize: AuthorizeSessionAccess
  ): Promise<ToolResult<SessionToolDetails | undefined>> {
    const res = await this.host.runner.inspect({
      parentId: this.host.sessionId(),
      childId: (params.session_id ?? '').trim(),
      authorize,
      query: {
        ...(params.turns !== undefined ? { turns: params.turns } : {}),
        ...(params.item !== undefined ? { item: params.item } : {}),
        ...(params.match !== undefined ? { match: params.match } : {}),
        ...(params.before !== undefined ? { before: params.before } : {})
      }
    })
    if ('error' in res) throw new Error(res.error)
    const { info, result } = res
    const open = openTag(info)
    if (result.kind === 'item') {
      return text(
        `${open}\n<transcript item="${attr(result.ref)}">\n${result.lines.join('\n')}\n</transcript>\n</session>`
      )
    }
    if (result.kind === 'match') {
      if (result.hits === 0) {
        return text(`${open}\n<transcript match="${attr(result.query)}" hits="0"/>\n</session>`)
      }
      return text(
        `${open}\n<transcript match="${attr(result.query)}" hits="${result.hits}" shown="${result.shown}">\n${result.lines.join('\n')}\n</transcript>\n</session>`,
        result.shown < result.hits
          ? `Showing the latest ${result.shown} of ${result.hits} matches; narrow \`match\` to see others.`
          : '',
        'Expand a line with `item`.'
      )
    }
    if (result.kind === 'outline' && result.shown === 0) {
      return text(
        `${open}\n<transcript turns="0"/>\n</session>`,
        params.before?.trim()
          ? 'Nothing comes before that line.'
          : 'Nothing has happened in it yet.'
      )
    }
    if (result.kind !== 'outline') throw new Error('Unexpected inspect result')
    const turns =
      result.turnFrom === result.turnTo
        ? `${result.turnTo} of ${result.turnCount}`
        : `${result.turnFrom}-${result.turnTo} of ${result.turnCount}`
    return text(
      `${open}\n<transcript turns="${turns}" shown="${result.shown}/${result.total}">\n${result.lines.join('\n')}\n</transcript>\n</session>`,
      result.before
        ? `Cut at the size limit — pass \`before: "${result.before}"\` to see the earlier lines.`
        : '',
      result.earlierTurns ? 'Earlier turns: pass `turns`.' : '',
      'Expand one line with `item: "<ref>"`; search the whole conversation with `match`.'
    )
  }

  private async steerSubSession(
    params: SessionToolParams,
    call: ToolCallScope,
    authorize: AuthorizeSessionAccess
  ): Promise<ToolResult<SessionToolDetails | undefined>> {
    const res = await this.host.runner.steer({
      parentId: this.host.sessionId(),
      childId: (params.session_id ?? '').trim(),
      authorize,
      message: params.message ?? '',
      requestId: `subsession-steer:${this.host.sessionId()}:${call.taskId}`
    })
    if ('error' in res) throw new Error(res.error)
    return text(
      `<session id="${attr(res.id)}" title="${attr(res.title)}" status="running"/>`,
      res.earlier
        ? 'This steer was already delivered earlier — nothing was sent again.'
        : 'Steer delivered — it reads it at its next step.',
      userWordsLine(res.userWords),
      'Its reply comes back the way every turn does: as a notice when the turn ends, or to "wait-for-sessions" if you are waiting.'
    )
  }

  private async waitForSubSessions(
    params: SessionToolParams,
    call: ToolCallScope,
    authorize: AuthorizeSessionAccess,
    signal?: AbortSignal | undefined
  ): Promise<ToolResult<SessionToolDetails | undefined>> {
    const id = params.session_id?.trim()
    const rerunTargets = await call.api.memo<string[]>(MEMO_WAIT_TARGETS, call.context)
    const res = await this.host.runner.wait({
      parentId: this.host.sessionId(),
      ...(id ? { childId: id } : {}),
      timeoutSeconds: params.timeout_seconds ?? DEFAULT_WAIT_TIMEOUT_SEC,
      signal,
      authorize,
      ...(rerunTargets !== undefined
        ? { rerunTargets }
        : {
            onTargets: async (targets: string[]) => {
              await call.api.memo(MEMO_WAIT_TARGETS, targets, call.context)
            }
          })
    })
    if ('error' in res) throw new Error(res.error)

    if (res.results.length === 0) {
      return text(
        'Nothing to wait for: no sub-sessions and no turns you started in other sessions. Create a sub-session with action "create-sub-session".'
      )
    }
    const body = res.results.map(renderChild).join('\n')
    const trailer =
      res.kind === 'timeout'
        ? 'Timed out waiting. Nothing was cancelled — wait again, or carry on and collect later.'
        : res.kind === 'aborted'
          ? 'The wait was interrupted; the sessions above keep running.'
          : res.kind === 'asking'
            ? 'Not finished: a session stopped to ask a question in the turn you started. Waiting again will not help — answer it with "answer-session", or relay it to the user.'
            : res.kind === 'blocked'
              ? 'Nothing finished: a session is waiting for something only the user can answer. Waiting again will not help — relay it to the user.'
              : ''
    return text(`<sessions status="${res.kind}">\n${body}\n</sessions>`, trailer)
  }

  private async waitForFollowingTurn(
    params: SessionToolParams,
    authorize: AuthorizeSessionAccess,
    signal?: AbortSignal | undefined
  ): Promise<ToolResult<SessionToolDetails | undefined>> {
    const id = params.session_id?.trim()
    if (!id)
      throw new Error(
        '"wait-for-next-turn" needs `session_id`: the session whose next turn to wait for.'
      )
    const res = await this.host.runner.waitForFollowingTurn({
      parentId: this.host.sessionId(),
      childId: id,
      timeoutSeconds: params.timeout_seconds ?? DEFAULT_FOLLOWING_TURN_TIMEOUT_SEC,
      signal,
      authorize
    })
    if ('error' in res) throw new Error(res.error)
    const body = res.results.map(renderChild).join('\n')
    const trailer =
      res.kind === 'timeout'
        ? 'No turn ended there before the timeout. Nothing was cancelled — wait again, or carry on.'
        : res.kind === 'aborted'
          ? 'The wait was interrupted; that session carries on.'
          : res.kind === 'asking'
            ? 'It stopped to ask a question. If the turn is yours, answer it with "answer-session"; otherwise relay it to the user.'
            : res.kind === 'blocked'
              ? 'It is waiting for something only the user can answer — relay it to the user.'
              : 'Its turn ended. If the work is still going on there (handed off again, or still running in the background), wait for its next turn again.'
    return text(`<sessions status="${res.kind}">\n${body}\n</sessions>`, trailer)
  }

  private listSubSessions(): ToolResult<SessionToolDetails | undefined> {
    const res = this.host.runner.list(this.host.sessionId())
    if ('error' in res) throw new Error(res.error)
    if (res.subSessions.length === 0) {
      return text(
        'No sub-sessions yet, and no other sessions you may use. Create a sub-session with action "create-sub-session"; another session becomes reachable when the user mentions it.'
      )
    }
    const rows = res.subSessions
      .map((s) => {
        const access = s.access ? ` access="${s.access}"` : ''
        const tasks = s.backgroundTasks?.length
          ? ` background_tasks="${s.backgroundTasks.length}"`
          : ''
        return openTag(s, ` relation="${s.relation}"${access}${tasks}/`)
      })
      .join('\n')
    return text(`<sessions>\n${rows}\n</sessions>`)
  }

  private listActiveSessions(
    params: SessionToolParams
  ): ToolResult<SessionToolDetails | undefined> {
    const res = this.host.runner.listActive(
      this.host.sessionId(),
      params.active_since ?? '',
      params.active_until,
      (target) => this.host.canReadSession(target)
    )
    if ('error' in res) throw new Error(res.error)
    const rows = res.rows.map(
      (r) =>
        `<session id="${attr(r.id)}" title="${attr(r.title)}" last_active="${r.lastActiveAt}"` +
        (r.bot ? ` bot="${attr(r.bot)}"` : '') +
        (r.inputs.length ? ` inputs="${attr(r.inputs.join(','))}"` : '') +
        (r.relation ? ` relation="${r.relation}"` : '') +
        (r.self ? ' self="true"' : '') +
        '/>'
    )
    const head = `<sessions active_since="${attr(res.since)}" active_until="${attr(res.until)}">`
    return text(
      rows.length ? `${head}\n${rows.join('\n')}\n</sessions>` : `${head}</sessions>`,
      res.truncated
        ? `${res.truncated} more sessions you may read were active in that range — narrow the dates to see them.`
        : '',
      res.hidden
        ? `${res.hidden} other sessions were active in that range but need the user's approval to read; they are not listed.`
        : ''
    )
  }

  private async readSubSession(
    params: SessionToolParams,
    authorize: AuthorizeSessionAccess
  ): Promise<ToolResult<SessionToolDetails | undefined>> {
    const res = await this.host.runner.read(
      this.host.sessionId(),
      (params.session_id ?? '').trim(),
      authorize
    )
    if ('error' in res) throw new Error(res.error)
    return text(renderChild({ ...res.info, answer: res.answer, isError: res.isError }))
  }

  private async stopSubSession(
    params: SessionToolParams,
    authorize: AuthorizeSessionAccess
  ): Promise<ToolResult<SessionToolDetails | undefined>> {
    const res = await this.host.runner.stop(
      this.host.sessionId(),
      (params.session_id ?? '').trim(),
      authorize
    )
    if ('error' in res) throw new Error(res.error)
    return text(res.stopped ? `Stopped session ${res.id}.` : `Session ${res.id} was not running.`)
  }

  private async setTitle(
    rawTitle: string | undefined
  ): Promise<ToolResult<SessionToolDetails | undefined>> {
    const sessionId = this.host.sessionId()
    const refusal = this.host.setTitleRefusal(sessionId)
    if (refusal) throw new Error(refusal)

    const title = (rawTitle ?? '').trim()
    if (!title) {
      throw new Error('Pass the new title in `title` (a non-empty string).')
    }
    if (title.length > TITLE_MAX_CHARS) {
      throw new Error(
        `Title is ${title.length} characters — keep it at most ${TITLE_MAX_CHARS}. Shorten it and call again.`
      )
    }

    await this.host.updateTitle(sessionId, title)
    return text(`Session title set to "${title}".`)
  }
}
