/**
 * 自动脱敏的两层策略判定（宿主无关，桌面与 iOS 共用）：
 *  - `send × modelRequest`：allow + detect = 新内容脱敏；allow 无 detect = 原样写；拒绝 = 整请求不发；
 *  - `disclose × sensitive`：allow + redact = 存占位符；allow 无 redact = 存真值；拒绝 = 存占位符。
 * 两层都不弹卡、不送权限审查、不写普通 decision log。真值 value 用不可枚举惰性属性，避免进入日志。
 */
import type { DiscloseAction, EgressDecision } from '../durable/redactionEgress'
import type { GateVerdict, SecurityContext, SecurityObject } from '../security/types'

type Judge = Pick<SecurityContext, 'judgeGate'>

export interface RedactionVerdict {
  action: DiscloseAction
  verdict: GateVerdict
}

export function judgeModelRequest(
  security: Judge,
  provider: string,
  model: string
): RedactionVerdict {
  const verdict = security.judgeGate(
    'send',
    { type: 'modelRequest', provider, model },
    { supportedDispositions: ['detect'] }
  )
  if (!verdict.allowed) return { action: 'block', verdict }
  return { action: verdict.decision.dispositions?.includes('detect') ? 'redact' : 'send', verdict }
}

export function judgeDisclosure(
  security: Judge,
  item: { category: string; rule: string; value: string },
  provider: string,
  model: string
): RedactionVerdict {
  const object: SecurityObject = {
    type: 'sensitive',
    category: item.category,
    rule: item.rule,
    provider,
    model
  }
  Object.defineProperty(object, 'value', { enumerable: false, get: () => item.value })
  const verdict = security.judgeGate('disclose', object, { supportedDispositions: ['redact'] })
  if (!verdict.allowed) return { action: 'block', verdict }
  return { action: verdict.decision.dispositions?.includes('redact') ? 'redact' : 'send', verdict }
}

/** 对一个模型的判定（第二层按需逐处判）。 */
export function egressDecisionOf(security: Judge, provider: string, model: string): EgressDecision {
  const first = judgeModelRequest(security, provider, model)
  if (first.action === 'block') return { blocked: true, applies: false, disclose: () => 'redact' }
  return {
    applies: first.action === 'redact',
    disclose: (item) => judgeDisclosure(security, item, provider, model).action
  }
}
