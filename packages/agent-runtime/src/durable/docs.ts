/**
 * ShuviX 自己的 durable 文档与条目定义（与 pi 的 `pi.*` 文档并列存在会话存储里）。
 *
 * - `SessionStateDoc`（scope session）：整条会话的指针与暂存 —— 当前对话（`currentConversation`，
 *   回退 fork 之后由它指向新分支）、根 agent 的锁（P1-09 写入）、被推迟送达的系统通知、
 *   子会话被父会话驱动的那一轮的标记（P2-09）。
 *   **它是锁与当前分支的权威来源**（裁决 Q7），DB 里的镜像只为了界面便宜地读。
 * - `AgentStateDoc`（每个对话，rewindable + asOf）：这个对话的 agent 是什么（种类、档案名、冻结的
 *   人设、指令文件、根会话 id、上次告知模型的日期；派生 agent 的对话还平铺着它的派生 agent 记录，
 *   P2-01）。P1-08 / P1-09 / P2-01 填写；fork 拿到 fork 点时的值。
 * - `DisplayDoc`（每个对话，rewindable + asOf）：内联 Token 等显示侧车，按 submission 的
 *   requestId 索引（第三阶段再解析到 entry）。回退 fork 保留前缀的显示侧车。
 * - `SourceDoc`（每个对话，rewindable + asOf）：每条用户输入从哪来（`InputOrigin`，宿主按连接盖章：本机窗口、
 *   远程连接、Chrome、Telegram，或驱动它的会话 —— docs/sub-session-design.md §19.7；2026-10-21 之前只记后者），
 *   按 submission 的 requestId 索引，解析方式与显示侧车相同（`inputSource.ts`、投影的 `metadata.origin`）。
 *   **不补种**：第一次写来源时才建（`tx.doc` 不存在就建），读的一侧把「没有这份文档」当成「没有记录」。
 * - `NoticeEntry`（`shuvix.notice`）：系统写给模型的通知（后台任务完成、日期变更……）。
 *   model 是一条 user 角色消息（模型必须看见它），条目种类让投影把它渲染成通知而不是用户发言 ——
 *   **转写不得把系统写的话记成用户说的**。
 *
 * 前三份文档都在每个创建 / fork 对话的提交里补种（`seedConversationDocs`，挂在
 * `HarnessOptions.conversationCreated` 上）：已存在的文档原样保留，绝不重置会话状态。
 */
import { copyJson, type JsonValue } from '@earendil-works/chord/json'
import {
  defineDoc,
  defineEntry,
  type ConversationId,
  type ConversationRecord,
  type EntryDraft,
  type JsonObject,
  type TaskId,
  type Tx
} from '@earendil-works/pi-durable'
import type { ThinkingLevel } from '@shuvix/chat-protocol/types/thinking'

/** 一条被推迟送达的系统通知（会话被中断、或空闲但收件箱里还留着上次失败的输入） */
export type DeferredNotice = {
  /** 幂等键：同一 requestId 只会存一份、只会落一条条目 */
  requestId: string
  text: string
  /** 通知种类（`background` / `date` / …），原样进 `NoticeEntry.data.kind` */
  kind: string
  data?: JsonObject
}

export type SessionState = {
  /** 当前对话；缺省 = 根对话。指向不存在的对话时回退到根（并记警告） */
  currentConversation?: ConversationId
  /**
   * 根 agent 的锁记录（P1-09）：`lock.ts` 的 `LockRecord`，按纯 JSON 存（`lockRecordJson`）、读时校验
   * （`parseLockRecord`；形状不对 = 写坏了，重开时清掉，K12）。缺省 = 这条会话现在没有 agent。
   */
  lock?: JsonObject
  /** 待送达的通知，按到达顺序；送达（进收件箱或落条目）的同一提交里移除 */
  deferredNotices: DeferredNotice[]
  /**
   * 被父会话驱动的那一轮（P2-09，子会话的 driven-run 标记）：受理之后在它自己的提交里写下，那一轮
   * 落定、宿主的 `onDrivenSettled` 回调成功之后清掉。一条会话至多一个，后写的替换先写的。缺省 = 没有；
   * 从不写成 `undefined`（新鲜状态的深相等断言靠它）。
   */
  driven?: DrivenRun
}

/** driven-run 标记（P2-09）：哪条 requestId、谁在驱动、前台还是后台、落在哪个对话 */
export type DrivenRun = {
  requestId: string
  /** 驱动它的父会话 id */
  parentId: string
  background: boolean
  /** 受理时的当前对话（之后指针挪走也不会让标记失主） */
  conversationId: ConversationId
}

export const SessionStateDoc = defineDoc<SessionState>({
  kind: 'shuvix.session-state',
  version: 1,
  scope: 'session',
  initial: () => ({ deferredNotices: [] }),
  checkpointWhen: () => true
})

/**
 * 一个对话的 agent 状态。前六项是冻结的人设与 agent 身份（P1-08 / P1-09）；其后是**派生 agent 记录**
 * 的平铺字段（P2-01，`agentRecord.ts` 的 `SpawnedAgentRecord`：锁字段 + 派生字段，`kind` /
 * `profileName` 与人设共用）—— 只有派生 agent 的对话才有，经 `writeSpawnedAgentRecord` 写、
 * `parseSpawnedAgentRecord` 读（形状不对 = 写坏了）。根对话的锁不在这里（在 `SessionStateDoc.lock`）。
 */
export type AgentStateRecord = {
  kind?: 'root' | 'spawned'
  profileName?: string
  /**
   * 创建 agent 时冻结的人设正文（P1-08，`prompt/persona.ts` 的 `freezePersona`）：档案正文经
   * 加上它点名的提示词块的那份。`undefined` = 还没冻结（agent 没创建）；`''` = 冻结了但正文为空。
   */
  persona?: string
  /**
   * 冻结那一刻人设是照什么渲染的（根 agent 才写，`prompt/persona.ts` 的 `personaKeyOf`）：档案、正文、工具名单、
   * 工作目录、提示词块清单。**只用来提醒**：系统提示词冻结之后从不自己重新渲染（2026-11-06，用户裁决
   * 「历史状态不变」），此刻的输入算出的摘要与它不同，就告诉用户「档案改过了」，由用户点重建。
   */
  personaKey?: string
  /**
   * 冻结的其余段落（根 agent 才写，`prompt/sections.ts`）：段落 key → 第一次上锁时渲染出的文本（`null` = 当时缺席）。
   * 有这一项的对话，段落只读它、不再现解析 —— 改了 CLAUDE.md、项目提示词、知识库勾选、bot 记忆，这个对话的系统
   * 提示词照旧，用户点重建才换（`DurableSession.rebuildSystemPrompt`）。没有这一项（旧对话、派生 agent）→ 照旧现解析。
   */
  sections?: { [key: string]: string | null }
  /**
   * 冻结时选中了、却没渲染成的段落（宿主 seam 抛错）：它们照旧选中、现解析，下一次上锁再试着冻结（2026-11-06）。
   * 不记的话，下一次上锁只选冻结了的那几段，这一段就从提示词里没了。
   */
  unfrozenSections?: string[]
  /** 档案的提示词块清单，与人设一起冻结；两个指令文件段落按它判断另一个在不在（内容相同只留一份） */
  promptBlocks?: string[]
  /**
   * 活段落（指令文件 / 项目提示词 / 知识库 / bot）解析所对着的根会话 id，与人设一起冻结
   * （派生 agent 按根会话的项目上下文解析）。
   */
  rootSessionId?: string
  /** 上次以日期通知告知模型的日期（YYYY-MM-DD，裁决 Q14） */
  lastAnnouncedDate?: string
  /** 上次以环境变更通知告知模型的运行环境 ID（`'host'` 或自定义环境 ID） */
  lastAnnouncedEnvId?: string

  // ── 派生 agent 记录：锁字段（P2-01；`LockRecord` 同名字段的 JSON 形状） ──
  /** 记录所属的对话（= 这份文档所在的对话） */
  conversationId?: ConversationId
  model?: { provider: string; modelId: string }
  thinkingLevel?: ThinkingLevel
  toolNames?: string[]
  extensions?: string[]
  sandboxed?: boolean
  /** MCP 服务器 → 工具声明快照（`McpToolDeclaration` 的 JSON） */
  mcp?: { [server: string]: JsonObject[] }
  skills?: string[]
  createdAt?: number

  // ── 派生 agent 记录：派生字段（P2-01） ──
  agentId?: string
  depth?: number
  canSpawn?: boolean
  dispatch?: 'tool' | 'hook'
  parentConversationId?: ConversationId
  ownerTaskId?: TaskId
  /** 派发它的那次 tool_call id（只有 `dispatch: 'tool'` 的记录有） */
  ownerCallId?: string
  displayName?: string
  description?: string
  hook?: string
  /** 结果契约（`ResultContract` 的 JSON） */
  resultContract?: { schema: JsonObject; nudges?: number; sourceLabel?: string }
}

export const AgentStateDoc = defineDoc<AgentStateRecord>({
  kind: 'shuvix.agent-state',
  version: 1,
  scope: 'conversation',
  history: 'rewindable',
  fork: 'asOf',
  initial: () => ({}),
  checkpointWhen: () => true
})

export type DisplayState = {
  /** requestId → 显示侧车（形状由宿主决定，JSON） */
  items: { [requestId: string]: JsonObject }
  /**
   * 已被用户点击「继续」后自动隐藏的错误条目 id（`String(entry.id)` → true）。
   * 仅作用于投影展示，不改模型上下文（`pi-durable` 本身就跳过 error assistant 条目）。
   */
  dismissedErrors?: { [entryId: string]: true }
}

export const DisplayDoc = defineDoc<DisplayState>({
  kind: 'shuvix.display',
  version: 1,
  scope: 'conversation',
  history: 'rewindable',
  fork: 'asOf',
  initial: () => ({ items: {} }),
  checkpointWhen: (_value, _ops, { deltasSinceBase }) => deltasSinceBase >= 32
})

export type SourceState = {
  /** requestId → 这条输入的来源（`InputOrigin`，JSON） */
  items: { [requestId: string]: JsonObject }
}

export const SourceDoc = defineDoc<SourceState>({
  kind: 'shuvix.source',
  version: 1,
  scope: 'conversation',
  history: 'rewindable',
  fork: 'asOf',
  initial: () => ({ items: {} }),
  checkpointWhen: (_value, _ops, { deltasSinceBase }) => deltasSinceBase >= 32
})

export type ArtifactPinsState = {
  /** 助手条目 id → 它引用的产物名 → 钉下的版本（`ArtifactPin`，JSON；见 `artifactPins.ts`） */
  items: { [entryId: string]: { [name: string]: JsonObject } }
}

/**
 * 回复里的 ```artifact 引用钉下的版本 —— 一条回复写完、它的工具开始执行之前（或一轮的终答落定时），宿主把
 * 它引用的每件产物此刻的内容存成一份（按内容寻址），记在这里；之后再看这条回复，显示的就是当时那一版。
 *
 * 记在**条目自己的对话**里、按条目 id 查（`artifactPins.ts`），所以回退出来的新分支不必继承：`fork: 'initial'`，
 * 新对话只记自己的回复。只留最新值（钉一次就不再改，没有可回看的历史）。**不补种**：第一次钉时才建，
 * 读的一侧把「没有这份文档」当成「没钉过」。
 */
export const ArtifactPinsDoc = defineDoc<ArtifactPinsState>({
  kind: 'shuvix.artifact-pins',
  version: 1,
  scope: 'conversation',
  history: 'latest',
  fork: 'initial',
  initial: () => ({ items: {} }),
  checkpointWhen: (_value, _ops, { deltasSinceBase }) => deltasSinceBase >= 32
})

export type RedactionTableState = {
  /**
   * 占位符 → 它代表的那一处：类别、认出它的规则、**加密过的**真值（宿主的 RedactionVault 加密；见
   * `redactionTable.ts`）。
   */
  items: { [placeholder: string]: { category: string; rule: string; value: string } }
  /**
   * 用户在输入框里照原样发的值（没藏、没确认提示的）：`asWrittenKey` → true，不存真值。检测（写入、出口兜底）跳过它们
   * （§14.2）。v0.2.34 之前的文档没有这一项。
   */
  asWritten?: { [key: string]: true }
}

/**
 * 会话的占位符对照表（docs/auto-redaction-design.md §5）：对话记录里存的是占位符，真值只在这里，加密存放。
 * 整条会话一份（scope session）—— 同一会话里的派生 agent、hook agent 共用；会话 fork 时随存储整拷，删会话时随
 * 存储删掉，回退不动。只增不改：同一个占位符永远对应同一个值。**不补种**：第一次记时才建。
 */
export const RedactionTableDoc = defineDoc<RedactionTableState>({
  kind: 'shuvix.redaction-table',
  version: 1,
  scope: 'session',
  initial: () => ({ items: {} }),
  checkpointWhen: (_value, _ops, { deltasSinceBase }) => deltasSinceBase >= 32
})

export type NoticeData = { kind: string; [key: string]: JsonValue }

export const NoticeEntry = defineEntry<NoticeData>('shuvix.notice')

/** 通知条目的草稿：一条 user 消息 + `data.kind` */
export function noticeEntryDraft(
  notice: { readonly text: string; readonly kind: string; readonly data?: JsonObject },
  timestamp: number
): EntryDraft {
  const data = copyJson({ ...notice.data, kind: notice.kind }, { omitUndefinedProperties: true })
  return {
    kind: NoticeEntry.kind,
    model: [{ role: 'user', content: notice.text, timestamp }],
    data
  }
}

/**
 * 每个创建 / fork 对话的提交里补种 ShuviX 文档（`HarnessOptions.conversationCreated`）。
 * `tx.doc()` 对已存在的文档返回原值 —— fork 拿到的 asOf 副本、会话级状态都不会被重置。
 */
export async function seedConversationDocs(tx: Tx, record: ConversationRecord): Promise<void> {
  await tx.doc(SessionStateDoc)
  await tx.doc(AgentStateDoc, record.id)
  await tx.doc(DisplayDoc, record.id)
}
