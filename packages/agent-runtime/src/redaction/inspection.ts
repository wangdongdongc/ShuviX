/** 输入框的敏感内容提示（宿主无关）：只提示，是否隐藏始终由用户确认。 */
import type { RedactionHint } from '@shuvix/chat-protocol/utils/redactionPlaceholders'
import type { EgressDecision } from '../durable/redactionEgress'
import type { RedactionTable } from '../durable/redactionTable'
import { detectSensitive } from './detect'

export interface InspectRedactionTextsOptions {
  texts: readonly string[]
  decision: EgressDecision
  table?: RedactionTable
  isAsWritten?: (value: string) => Promise<boolean>
}

export async function inspectRedactionTexts({
  texts,
  decision,
  table,
  isAsWritten
}: InspectRedactionTextsOptions): Promise<RedactionHint[][]> {
  if (decision.blocked || !decision.applies) return texts.map(() => [])
  const hints: RedactionHint[][] = []
  for (const text of texts) {
    const out: RedactionHint[] = []
    for (const finding of detectSensitive(text, table?.known)) {
      let action: string
      try {
        action = decision.disclose({
          category: finding.category,
          rule: finding.rule,
          value: finding.value
        })
      } catch {
        action = 'redact'
      }
      if (action === 'send') continue
      if (isAsWritten && (await isAsWritten(finding.value))) continue
      out.push({ start: finding.start, end: finding.end, category: finding.category })
    }
    hints.push(out)
  }
  return hints
}
