/**
 * `ask` 结构化表单的秘密字段处理（宿主无关，桌面与 iOS 共用）。
 * 文本字段原样透传；secret 字段经 SessionRedaction.registerSecrets 换成占位符后才可投递。
 * 失败属于 fail-closed：调用方保留卡片并向自己的 UI 报错，绝不能把原始秘密交给 durable / 模型。
 */
import type { InputRequest, InputResponse } from '@shuvix/chat-protocol/types/inputRequest'
import { cleanUserSecrets } from '@shuvix/chat-protocol/utils/redactionPlaceholders'
import { errorMessageOf } from '../tools/toolResult'
import type { SessionRedaction, UserSecret } from './sessionRedaction'

export type RedactedFormResponse =
  | { response: Extract<InputResponse, { kind: 'form' }> }
  | { error: string }

export async function redactFormResponse(
  request: Extract<InputRequest, { kind: 'form' }>,
  response: Extract<InputResponse, { kind: 'form' }>,
  redaction: Pick<SessionRedaction, 'registerSecrets'> | undefined
): Promise<RedactedFormResponse> {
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
    if (!redaction) {
      return { error: 'hiding sensitive values from the model is not available in this session' }
    }
    try {
      const placeholders = await redaction.registerSecrets(secretInputs)
      secretKeys.forEach((key, index) => {
        sanitized[key] = placeholders[index] ?? ''
      })
    } catch (error) {
      return { error: errorMessageOf(error) }
    }
  }

  return { response: { ...response, values: sanitized } }
}

export type RedactedComposerResponse =
  | { response: Extract<InputResponse, { kind: 'other' | 'choice' }> }
  | { error: string }

/** 「其它」/ 勾选补充回答中的显式 secrets：先换成占位符，再从应答载荷中移除真值。 */
export async function redactComposerResponse(
  response: Extract<InputResponse, { kind: 'other' | 'choice' }>,
  redaction: Pick<SessionRedaction, 'maskComposerTexts'> | undefined
): Promise<RedactedComposerResponse> {
  const secrets = cleanUserSecrets(response.secrets) ?? []
  const { secrets: _secrets, ...rest } = response
  if (secrets.length === 0) return { response: rest }
  if (!redaction) {
    return { error: 'hiding values from the model is not available in this session' }
  }
  try {
    const original = rest.kind === 'other' ? rest.text : (rest.note ?? '')
    const [text] = await redaction.maskComposerTexts([original], secrets)
    const answer =
      rest.kind === 'other'
        ? { ...rest, text }
        : { ...rest, ...(rest.note === undefined ? {} : { note: text }) }
    return { response: answer }
  } catch (error) {
    return { error: errorMessageOf(error) }
  }
}
