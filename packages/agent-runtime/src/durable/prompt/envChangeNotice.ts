/**
 * 运行环境变更通知 —— 「两通道规则」里时间线那一条通道（与 `dateNotice.ts` 同构）。
 *
 * 会话中途切换运行环境后，系统提示词里的 `<environment>` 块属于冻结的人设（不改写系统提示词以保留提示词缓存），
 * 而是在切换后的第一次用户输入之前，往对话里追加一条 `shuvix.notice`（kind `env-change`）——
 *
 *   <environment-change>
 *   The runtime environment for this conversation has switched to: Alpine Dev.
 *   Previous shell commands, file paths, and local state from the prior environment may no longer apply.
 *   Current environment:
 *   - Working directory: /workspace
 *   ...
 *   </environment-change>
 *
 * 「上次告知模型的运行环境 ID」记在对话文档 `AgentStateDoc.lastAnnouncedEnvId`（rewindable + asOf）：
 *  - 新对话（尚无条目）：只记下初始环境 ID，不写通知（冻结人设里已是当前环境）；
 *  - 升级前的既有对话（`lastAnnouncedEnvId === undefined` 且已有条目）：仅当宿主明确标记
 *    `switched: true` 时发通知，否则静默补记当前环境 ID，避免老会话无故冒出一条变更通知；
 *  - 切换后（A → B）：下一次用户输入前写通知并记下 B；若发消息前又切回 A（A → B → A），
 *    `lastAnnouncedEnvId === A` 无需重发；
 *  - 回退 / fork：asOf 自动回到 fork 点的 `lastAnnouncedEnvId`，若 fork 在变更前则重新告知，
 *    若 fork 点本身就是该通知条目则尾部扫描识别并只补记 ID，不重复写。
 */
import type { Conversation, EntryRecord } from '@earendil-works/pi-durable'
import { ENV_CHANGE_NOTICE_KIND } from '@shuvix/chat-protocol/systemNoticeContract'
import { backgroundContext as BG } from '../context'
import { AgentStateDoc, NoticeEntry } from '../docs'
import type { DurableSession, NoticeResult } from '../durableSession'

/** 通知条目的 `data.kind`（定义在 chat-protocol：渲染侧按它贴在用户气泡正上方） */
export { ENV_CHANGE_NOTICE_KIND }

/** 扫描尾部是否已存在本次环境变更通知时最多回看的条目数 */
const TAIL_SCAN_LIMIT = 16

/** 宿主 / Guest 注入的当前运行环境快照 */
export interface RuntimeEnvSnapshot {
  /** 唯一标识（`'host'` 或自定义环境 ID），变化时触发环境变更通知 */
  id: string
  /** 给模型与 UI 看的环境名称（如 `'Local Host'` 或自定义环境名） */
  name: string
  /** 新环境的完整清单（复用 `renderEnvironment(...)` 生成的多行文本） */
  details: string
  /**
   * 该会话是否曾显式切换过运行环境（来自 `SessionSettings.runtimeEnvSwitchedAt`）。
   * 仅当 `AgentStateDoc.lastAnnouncedEnvId` 尚为空（升级前的既有会话）时用来区分
   * 「从未切过环境的老会话」与「升级后刚切过环境的老会话」。
   */
  switched?: boolean
}

/**
 * 运行环境变更通知的正文（模型可见的英文 + 新环境清单）：
 * `<environment-change>\n...\n</environment-change>`
 */
export function renderEnvChangeNotice(name: string, details: string): string {
  const trimmed = details.trim()
  const lines = [
    `The runtime environment for this conversation has switched to: ${name}.`,
    'Previous shell commands, file paths, and local state from the prior environment may no longer apply.'
  ]
  if (trimmed.length > 0) {
    lines.push('Current environment:', trimmed)
  }
  return `<environment-change>\n${lines.join('\n')}\n</environment-change>`
}

/**
 * 幂等请求键：带入 `conversationId` 与前一条条目 ID（`afterEntryId`），既保证同一次切换崩溃重试不重复，
 * 又允许同一会话多次在 A ↔ B 之间来回切换而不会与历史切换冲突。
 */
export function envChangeNoticeRequestId(
  conversationId: number,
  afterEntryId: number,
  envId: string
): string {
  return `shuvix:env:${conversationId}:${afterEntryId}:${envId}`
}

/** 一条条目若是环境变更通知，取它告知的环境 ID */
function announcedEnvIdOf(entry: EntryRecord): string | undefined {
  if (!NoticeEntry.is(entry) || entry.data.kind !== ENV_CHANGE_NOTICE_KIND) return undefined
  const envId = entry.data.envId
  return typeof envId === 'string' ? envId : undefined
}

interface TailScan {
  hasEntries: boolean
  lastEntryId: number
  /** 尾部（最近一条非通知消息之后）最新一条环境变更通知告知的 envId */
  tailLatestEnvId?: string
}

async function scanTail(conversation: Conversation): Promise<TailScan> {
  const page = await conversation.entries({}, TAIL_SCAN_LIMIT, undefined, BG)
  let tailLatestEnvId: string | undefined
  for (const entry of page.items) {
    if (NoticeEntry.is(entry)) {
      if (tailLatestEnvId === undefined) {
        const envId = announcedEnvIdOf(entry)
        if (envId !== undefined) tailLatestEnvId = envId
      }
      continue
    }
    // 遇到非通知条目（user / assistant / tool-result / compaction 等）即停止尾部扫描
    break
  }
  return {
    hasEntries: page.items.length > 0,
    lastEntryId: page.items[0]?.id ?? 0,
    ...(tailLatestEnvId === undefined ? {} : { tailLatestEnvId })
  }
}

export type EnvChangeAnnouncement =
  /** 当前环境与上次告知的一致 */
  | { status: 'current' }
  /** 只记下环境 ID、不写通知（新对话、未切换的既有老对话、或尾部已有同环境通知） */
  | { status: 'recorded' }
  /** 写了通知（当场落条目 / 排进收件箱），或存进推迟队列，并记下了环境 ID */
  | { status: 'announced' | 'deferred'; requestId: string; text: string }
  /** 写通知失败（会话关了 / 提交失败）：环境 ID 没记下，下一次输入再试 */
  | { status: 'closed' | 'failed'; requestId: string; error?: string }

/**
 * 一次用户输入之前调用：对话已有条目且当前运行环境与上次告知的不同 → 写环境变更通知，再记下 `lastAnnouncedEnvId`。
 */
export async function maybeAnnounceEnvChange(
  session: Pick<DurableSession, 'writeNotice' | 'harness' | 'currentConversation'>,
  conversation: Conversation,
  env: RuntimeEnvSnapshot
): Promise<EnvChangeAnnouncement> {
  const current = await session.currentConversation()
  if (current.id !== conversation.id) {
    throw new Error(
      `maybeAnnounceEnvChange: conversation ${conversation.id} is not the current conversation (${current.id})`
    )
  }
  const state = await session.harness.snapshot(AgentStateDoc, conversation.id, BG)
  if (state?.lastAnnouncedEnvId === env.id) return { status: 'current' }

  const tail = await scanTail(conversation)
  // 1) 新对话（无条目）：人设冻结的就是当前环境，只记 ID
  // 2) 尾部已有当前环境的变更通知（崩溃重试 / fork 在通知条目上）：只补记 ID
  // 3) 升级前老对话（lastAnnouncedEnvId 为空）且从未切换过环境：静默补记 ID
  if (
    !tail.hasEntries ||
    tail.tailLatestEnvId === env.id ||
    (state?.lastAnnouncedEnvId === undefined && !env.switched)
  ) {
    await recordAnnouncedEnv(conversation, env.id)
    return { status: 'recorded' }
  }

  const requestId = envChangeNoticeRequestId(conversation.id, tail.lastEntryId, env.id)
  const text = renderEnvChangeNotice(env.name, env.details)
  const result: NoticeResult = await session.writeNotice({
    text,
    kind: ENV_CHANGE_NOTICE_KIND,
    requestId,
    data: { envId: env.id, envName: env.name }
  })
  if (result.status === 'closed' || result.status === 'failed') {
    return {
      status: result.status,
      requestId,
      ...(result.error === undefined ? {} : { error: result.error })
    }
  }
  await recordAnnouncedEnv(conversation, env.id)
  return { status: result.status === 'deferred' ? 'deferred' : 'announced', requestId, text }
}

async function recordAnnouncedEnv(conversation: Conversation, envId: string): Promise<void> {
  await conversation.commit(async (tx) => {
    const state = await tx.doc(AgentStateDoc, conversation.id)
    if (state.lastAnnouncedEnvId !== envId) state.lastAnnouncedEnvId = envId
  }, BG)
}
