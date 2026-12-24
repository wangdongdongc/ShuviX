/**
 * `session` 工具与两端运行器共用的纯规则（与 `subSessionRunner.ts` 原私有方法逐字同源）：
 *  - 选择题挑选与答案转 `InputResponse`（`answer` 的准入错误文案与校验）；
 *  - 「不是你能代答」的 blocked 文案（`blockedError`）；
 *  - `pendingInputs()` → `PendingAskInfo[]` 的映射；
 *  - 用户是否在调用方最近一次驱动后插过话（`intervenedIn`）；
 *  - `list-sessions` 的日历日期区间校验（`listActive`）。
 *
 * 两端（桌面 `subSessionRunner` 与 iOS 的 `SessionToolRunner` 适配）直接调用这里，不在各端抄一份文案或校验。
 */
import { isDayKey } from '@shuvix/chat-protocol/dailyNotes'
import type {
  ChoiceInputRequest,
  InputRequest,
  InputResponse
} from '@shuvix/chat-protocol/types/inputRequest'
import { authorsOf } from '../durable/inputSource'
import { approvalSummary, type PendingAskInfo } from './sessionToolText'
import type { SubSessionStatus } from './sessionToolTypes'
import type { SessionRedaction } from '../durable/sessionRedaction'

/** 有人「说」的用户消息（人打的、或别的会话代发的）：系统写的通知与指令注入不算 */
export function spokenSessionMessages<T extends { id: string; role: string; metadata?: unknown }>(
  messages: readonly T[]
): T[] {
  return messages.filter((m) => {
    if (m.role !== 'user') return false
    const meta = m.metadata as
      | { isSystemNotice?: boolean; isInstructionInjection?: boolean }
      | null
      | undefined
    return !(meta?.isSystemNotice || meta?.isInstructionInjection)
  })
}

/** 父会话最近一次发进去的消息之后，用户自己说过话吗（同自动审查、大纲一个判法） */
export function sessionIntervenedIn(
  messages: ReadonlyArray<{ id: string; role: string; metadata?: unknown }>,
  sources: ReadonlyMap<string, unknown>,
  topLevel: boolean
): boolean {
  const users = spokenSessionMessages(messages)
  const authors = authorsOf(users, (m) => sources.has(m.id), { topLevel })
  const last = users[users.length - 1]
  return last !== undefined && authors.get(last) === 'human'
}

/** 挂着的输入请求 → `SubSessionInfo.pendingAsks`（form 用问题原文，其余审批用 approvalSummary） */
export function sessionPendingAsksFromInputs(
  pending: readonly InputRequest[],
  answerable: boolean
): PendingAskInfo[] | undefined {
  if (pending.length === 0) return undefined
  return pending.map(
    (request): PendingAskInfo =>
      request.kind === 'choice'
        ? {
            id: request.id,
            kind: 'question',
            question: request.question,
            options: request.options.map((o) => ({ label: o.label, description: o.description })),
            answerable
          }
        : request.kind === 'form'
          ? { id: request.id, kind: 'approval', summary: request.question }
          : { id: request.id, kind: 'approval', summary: approvalSummary(request) }
  )
}

/** 只有用户能解的 blocked 文案（`pickSessionQuestion` 无 askId 且只有审批卡时，与 preflight 共用） */
export function sessionBlockedErrorText(input: {
  title: string
  asks: readonly PendingAskInfo[] | undefined
  pendingSummaries: readonly string[]
}): string {
  const answerable = (input.asks ?? []).filter(
    (a): a is Extract<PendingAskInfo, { kind: 'question' }> => a.kind === 'question' && a.answerable
  )
  if (answerable.length > 0) {
    return [
      `Session "${input.title}" stopped to ask a question in the turn you started and will NOT proceed until it is answered.`,
      `It is asking: ${answerable.map((a) => `${a.question} (ask_id ${a.id})`).join(' | ')}`,
      `Answer it with "answer-session", relay it to the user, or stop it with "stop-session".`
    ].join(' ')
  }
  return [
    `Session "${input.title}" is blocked on a question for the user and will NOT proceed on its own.`,
    input.pendingSummaries.length ? `It is asking: ${input.pendingSummaries.join(' | ')}` : '',
    `Tell the user to answer it in that session, or stop it with "stop-session".`
  ]
    .filter(Boolean)
    .join(' ')
}

/** `answer-session` 挑要答的问题（ask_id 可选；多条时列出候选） */
export function pickSessionQuestion(
  pending: readonly InputRequest[],
  child: { id: string; title: string },
  askId: string | undefined,
  options?: { blockedMessage?: string | (() => string) }
): { question: ChoiceInputRequest } | { error: string } {
  const questions = pending.filter((r): r is ChoiceInputRequest => r.kind === 'choice')
  const listing = (): string =>
    questions.map((q) => `  ${q.id}  ${q.question.replace(/[\r\n]+/g, ' ')}`).join('\n')
  if (askId) {
    const found = pending.find((r) => r.id === askId)
    if (!found) {
      return {
        error: questions.length
          ? `No question "${askId}" is waiting in session "${child.title}" — nothing was sent. Waiting questions:\n${listing()}`
          : `No question "${askId}" is waiting in session "${child.title}" — nothing was sent.`
      }
    }
    if (found.kind !== 'choice') {
      return {
        error:
          `"${askId}" is an approval prompt — only the user can answer it; tell them, or stop that turn ` +
          `with "stop-session". Nothing was sent.` +
          (questions.length ? ` Questions you may answer:\n${listing()}` : '')
      }
    }
    return { question: found }
  }
  if (questions.length === 1) return { question: questions[0] }
  if (questions.length === 0) {
    return {
      error:
        pending.length > 0
          ? ((typeof options?.blockedMessage === 'function'
              ? options.blockedMessage()
              : options?.blockedMessage) ??
            `Session "${child.title}" is blocked on an approval prompt.`)
          : `Session "${child.title}" is not waiting for an answer. Nothing was sent.`
    }
  }
  return { error: `Which question? Pass its id in \`ask_id\`:\n${listing()}` }
}

/** 父会话的答案 → 应答：选项（逐字等于 label，可多选、去重）或自己的话，二选一 */
export function sessionAnswerResponse(
  question: ChoiceInputRequest,
  rawSelections: readonly string[] | undefined,
  rawMessage: string | undefined
): { response: InputResponse } | { error: string } {
  const selections = [...new Set((rawSelections ?? []).map((s) => s.trim()).filter(Boolean))]
  const message = rawMessage?.trim() ?? ''
  const labels = question.options.map((o) => o.label)
  const optionList = labels.map((l) => `  - ${l}`).join('\n')
  if (selections.length > 0 && message) {
    return { error: 'Pass either `selections` or `message`, not both. Nothing was sent.' }
  }
  if (selections.length === 0 && !message) {
    return {
      error:
        'Pass the answer: `selections` with the exact option labels, or `message` in your own words. ' +
        `Options:\n${optionList}`
    }
  }
  if (selections.length > 0) {
    const known = new Set(labels.map((l) => l.trim()))
    const unknown = selections.filter((s) => !known.has(s))
    if (unknown.length > 0) {
      return {
        error:
          `Not an option: ${unknown.map((u) => `"${u}"`).join(', ')}. Use the exact labels — or answer in ` +
          `your own words with \`message\`. Nothing was sent. Options:\n${optionList}`
      }
    }
    const byTrimmed = new Map(labels.map((l) => [l.trim(), l]))
    return {
      response: { kind: 'choice', selections: selections.map((s) => byTrimmed.get(s) ?? s) }
    }
  }
  return { response: { kind: 'other', text: message } }
}

/** `list-sessions` 的 `active_since` / `active_until` 区间校验与归一（`todayKey` 为本机今天 `YYYY-MM-DD`） */
export function validateActiveSessionRange(
  since: string,
  until: string | undefined,
  todayKey: string
): { start: string; end: string } | { error: string } {
  const start = since.trim()
  const end = until?.trim() || todayKey
  if (!isDayKey(start) || !isDayKey(end)) {
    return {
      error: `"active_since" / "active_until" must be local dates like 2026-10-24 (got "${start}" / "${end}").`
    }
  }
  if (start > end) return { error: `"active_since" (${start}) is after "active_until" (${end}).` }
  return { start, end }
}

/** 派活后台回执的确认窗时长（与桌面 runner 同值） */
export const SESSION_SEND_CONFIRM_MS = 50

const SESSION_NOT_DELIVERED_CODES: ReadonlySet<string> = new Set([
  'busy',
  'no_model',
  'closed',
  'queued'
])

/** 发送在确认窗内就失败且属于「没发出去」（忙 / 无模型 / 已关 / 只排队），区别于发出后一轮跑成错误 */
export function isSessionSendUndelivered(result: { error?: string; code?: string }): boolean {
  return Boolean(result.error && result.code && SESSION_NOT_DELIVERED_CODES.has(result.code))
}

/** 会话状态映射（开着的问运行时计数与标记；没开着的读持久化 runState 镜像） */
export function subSessionStatusOf(
  live: { pendingInputCount: number; busy: boolean; interrupted: boolean } | undefined,
  mirroredRunState?: string
): SubSessionStatus {
  if (live) {
    if (live.pendingInputCount > 0) return 'waiting-input'
    if (live.busy) return 'running'
    return live.interrupted ? 'interrupted' : 'idle'
  }
  return mirroredRunState === 'interrupted' || mirroredRunState === 'busy' ? 'interrupted' : 'idle'
}

/** `wait` 期间还算「在等跑完」：在跑，或只卡在用户审批卡上；卡在可代答选择题上则提前交回 */
export function sessionActiveForWait(
  status: SubSessionStatus,
  hasAnswerableQuestion: boolean
): boolean {
  return status === 'running' || (status === 'waiting-input' && !hasAnswerableQuestion)
}

/**
 * 跨会话流动时复制引用的脱敏对照表项（docs/auto-redaction-design.md §5.3）：
 * 同一来源只试一次，跳过自身与空下划线无关文本；任何一步失败只吞掉不拦消息主流程。
 */
export async function carrySessionRedactions(
  fromSessionIds: readonly string[],
  toSessionId: string,
  texts: readonly string[],
  redactionOf: (sessionId: string) => Promise<SessionRedaction | undefined>
): Promise<void> {
  if (fromSessionIds.length === 0 || !texts.some((t) => t.includes('_'))) return
  for (const fromId of new Set(fromSessionIds)) {
    if (fromId === toSessionId) continue
    try {
      const [targetRed, sourceRed] = await Promise.all([
        redactionOf(toSessionId),
        redactionOf(fromId)
      ])
      if (targetRed && sourceRed) await targetRed.importFrom(sourceRed, texts)
    } catch {
      /* 对照表复制失败只导致对方那几个占位符无法还原，不该让消息本身发不出去 */
    }
  }
}
