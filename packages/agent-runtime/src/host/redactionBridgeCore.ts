/**
 * `redactionBridgeCore` —— 前端 `redaction:resolve` 与 `redaction:inspect` 编排核心（桌面与移动宿主单一真源）。
 *
 * 负责入参裁剪（占位符/文本数与单段长度上限）、安全读取会话脱敏表、按锁/配置/入参解析模型、
 * 策略出站判定容错回落以及委托 `inspectRedactionTexts`。
 */
import {
  isPlaceholder,
  MAX_INSPECT_CHARS,
  MAX_INSPECT_TEXTS,
  MAX_RESOLVE_PLACEHOLDERS,
  type RedactionHint,
  type RedactionMarkInfo
} from '@shuvix/chat-protocol/utils/redactionPlaceholders'
import type { SessionRedaction } from '../durable/sessionRedaction'
import { inspectRedactionTexts, type InspectRedactionTextsOptions } from '../redaction/inspection'

export type RedactionEgressDecision = InspectRedactionTextsOptions['decision']

export interface RedactionResolvePorts {
  getSessionRedaction: (sessionId: string) => Promise<SessionRedaction | undefined>
}

export interface RedactionInspectParams {
  sessionId?: string
  provider?: string
  model?: string
  texts: string[]
}

export interface RedactionInspectPorts {
  getSessionRedaction: (sessionId: string) => Promise<SessionRedaction | undefined>
  resolveModel: (
    sessionId: string | undefined,
    fallback: { provider?: string; model?: string }
  ) => Promise<{ provider: string; modelId: string } | undefined>
  evaluateEgress: (
    sessionId: string | undefined,
    provider: string,
    modelId: string
  ) => RedactionEgressDecision
}

/** 批量解析占位符类别与真值（用于界面标记渲染） */
export async function resolveRedactionsCore(
  sessionId: string,
  placeholders: unknown,
  ports: RedactionResolvePorts
): Promise<Record<string, RedactionMarkInfo>> {
  const wanted = (Array.isArray(placeholders) ? placeholders : [])
    .filter((p): p is string => typeof p === 'string' && isPlaceholder(p))
    .slice(0, MAX_RESOLVE_PLACEHOLDERS)
  const result: Record<string, RedactionMarkInfo> = {}
  if (wanted.length === 0) return result

  const redaction = await ports.getSessionRedaction(sessionId)
  if (!redaction) return result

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

/** 预检输入框文本：给出会被出站脱敏策略隐藏的敏感片段提示 */
export async function inspectRedactionsCore(
  params: RedactionInspectParams,
  ports: RedactionInspectPorts
): Promise<RedactionHint[][]> {
  const texts = (Array.isArray(params?.texts) ? params.texts : [])
    .slice(0, MAX_INSPECT_TEXTS)
    .map((text) => (typeof text === 'string' ? text.slice(0, MAX_INSPECT_CHARS) : ''))
  const none = (): RedactionHint[][] => texts.map(() => [])
  if (texts.every((text) => text.length < 3)) return none()

  const sessionId =
    typeof params?.sessionId === 'string' && params.sessionId ? params.sessionId : undefined
  let model: { provider: string; modelId: string } | undefined
  try {
    model = await ports.resolveModel(sessionId, {
      provider: typeof params?.provider === 'string' ? params.provider : undefined,
      model: typeof params?.model === 'string' ? params.model : undefined
    })
  } catch {
    return none()
  }
  if (!model) return none()

  let decision: RedactionEgressDecision
  try {
    decision = ports.evaluateEgress(sessionId, model.provider, model.modelId)
  } catch {
    return none()
  }

  const redaction = sessionId ? await ports.getSessionRedaction(sessionId) : undefined
  const table = redaction ? await redaction.table() : undefined
  return await inspectRedactionTexts({
    texts,
    decision,
    table,
    ...(redaction ? { isAsWritten: (value) => redaction.isAsWritten(value) } : {})
  })
}
