import { describe, expect, it, vi } from 'vitest'
import {
  MAX_INSPECT_CHARS,
  MAX_INSPECT_TEXTS,
  MAX_RESOLVE_PLACEHOLDERS
} from '@shuvix/chat-protocol/utils/redactionPlaceholders'
import { RedactionTable } from '../../durable/redactionTable'
import type { SessionRedaction } from '../../durable/sessionRedaction'
import {
  inspectRedactionsCore,
  resolveRedactionsCore,
  type RedactionEgressDecision,
  type RedactionInspectPorts,
  type RedactionResolvePorts
} from '../redactionBridgeCore'

const BASE32_ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567'

function makeBase32Tag(index: number): string {
  let n = index
  let out = ''
  for (let i = 0; i < 8; i++) {
    out = BASE32_ALPHABET[n % 32] + out
    n = Math.floor(n / 32)
  }
  return out
}

function makeFakeSessionRedaction(
  table: RedactionTable,
  isAsWrittenImpl: (value: string) => Promise<boolean> = async () => false
): SessionRedaction {
  return {
    table: vi.fn(async () => table),
    isAsWritten: vi.fn(isAsWrittenImpl)
  } as unknown as SessionRedaction
}

const SAMPLE_API_KEY = 'sk-proj-1234567890abcdefghijklmnop'
const SAMPLE_GH_TOKEN = 'ghp_1234567890abcdefghijklmnopqrstuvwxyz'

describe('host/redactionBridgeCore', () => {
  it('RDC-01 resolveRedactionsCore 过滤非法入参（非数组/空数组/全非法项）并短路，不调 getSessionRedaction', async () => {
    const getSessionRedaction = vi.fn<RedactionResolvePorts['getSessionRedaction']>(async () => {
      throw new Error('should not be called')
    })

    const badInputs: unknown[] = [
      null,
      undefined,
      123,
      '{{REDACTED_API_KEY_aaaaaaaa}}',
      {},
      [],
      [
        123,
        null,
        undefined,
        '',
        'plain-text',
        '{{REDACTED_API_KEY_short}}',
        '{{REDACTED_API_KEY_1890abcd}}', // 含非法 base32 字符 1/8/9/0
        '{{lowercase_aaaaaaaa}}',
        'prefix {{REDACTED_API_KEY_aaaaaaaa}}'
      ]
    ]

    for (const input of badInputs) {
      await expect(
        resolveRedactionsCore('sess-1', input, { getSessionRedaction }),
        String(input)
      ).resolves.toEqual({})
    }
    expect(getSessionRedaction).not.toHaveBeenCalled()
  })

  it('RDC-02 resolveRedactionsCore 先过滤再按 MAX_RESOLVE_PLACEHOLDERS (200) 截断，支持新旧格式并跳过缺失项', async () => {
    const table = new RedactionTable()
    const validPlaceholders: string[] = []
    const missingPlaceholder = `{{REDACTED_SECRET_${makeBase32Tag(1)}}}`

    for (let i = 0; i < MAX_RESOLVE_PLACEHOLDERS + 5; i++) {
      const tag = makeBase32Tag(i)
      // 交替使用新格式 {{REDACTED_...}} 与旧格式 {{API_KEY_...}}
      const p = i % 2 === 0 ? `{{REDACTED_API_KEY_${tag}}}` : `{{API_KEY_${tag}}}`
      if (i === 1) {
        validPlaceholders.push(missingPlaceholder)
        continue
      }
      validPlaceholders.push(p)
      table.put(p, { category: 'API_KEY', rule: 'sk-key', value: `val-${i}` })
    }

    // 头部塞入 5 个非法项：必须先过滤再截断，确保前 200 个合法占位符全部保留、第 201..205 个被裁掉
    const input: unknown[] = [
      null,
      42,
      'not-a-placeholder',
      '{{bad}}',
      '{{REDACTED_API_KEY_00000000}}',
      ...validPlaceholders
    ]

    const fakeRedaction = makeFakeSessionRedaction(table)
    const getSessionRedaction = vi.fn(async () => fakeRedaction)

    const resolved = await resolveRedactionsCore('sess-2', input, { getSessionRedaction })
    expect(getSessionRedaction).toHaveBeenCalledTimes(1)
    expect(getSessionRedaction).toHaveBeenCalledWith('sess-2')

    // 200 个合法项中 1 个不在表里 -> 共 199 条结果
    expect(Object.keys(resolved)).toHaveLength(MAX_RESOLVE_PLACEHOLDERS - 1)
    expect(resolved[validPlaceholders[0]]).toEqual({ category: 'API_KEY', value: 'val-0' })
    expect(resolved[missingPlaceholder]).toBeUndefined()
    // 校验旧格式占位符（奇数下标如 index 3）被正常解析
    expect(resolved[validPlaceholders[3]]).toEqual({ category: 'API_KEY', value: 'val-3' })
    // 第 200 个（下标 199）在截断边界内
    expect(resolved[validPlaceholders[MAX_RESOLVE_PLACEHOLDERS - 1]]).toEqual({
      category: 'API_KEY',
      value: `val-${MAX_RESOLVE_PLACEHOLDERS - 1}`
    })
    // 第 201..205 个被截断
    for (let i = MAX_RESOLVE_PLACEHOLDERS; i < validPlaceholders.length; i++) {
      expect(resolved[validPlaceholders[i]]).toBeUndefined()
    }
  })

  it('RDC-03 resolveRedactionsCore 会话无 redaction 返回 {}；无 value 表项不含 value 键；value: "" 保留空串', async () => {
    const pNoVal = `{{REDACTED_API_KEY_${makeBase32Tag(10)}}}`
    const pEmpty = `{{REDACTED_SECRET_${makeBase32Tag(11)}}}`
    const pNormal = `{{REDACTED_PASSWORD_${makeBase32Tag(12)}}}`

    // 会话无 redaction
    await expect(
      resolveRedactionsCore('sess-none', [pNoVal, pEmpty, pNormal], {
        getSessionRedaction: async () => undefined
      })
    ).resolves.toEqual({})

    // 表项区分 undefined 与 ''
    const table = new RedactionTable()
    table.put(pNoVal, { category: 'API_KEY', rule: 'sk-key' })
    table.put(pEmpty, { category: 'SECRET', rule: 'user', value: '' })
    table.put(pNormal, { category: 'PASSWORD', rule: 'user', value: 's3cr3t' })

    const resolved = await resolveRedactionsCore('sess-3', [pNoVal, pEmpty, pNormal], {
      getSessionRedaction: async () => makeFakeSessionRedaction(table)
    })

    expect(resolved[pNoVal]).toEqual({ category: 'API_KEY' })
    expect('value' in resolved[pNoVal]).toBe(false)

    expect(resolved[pEmpty]).toEqual({ category: 'SECRET', value: '' })
    expect('value' in resolved[pEmpty]).toBe(true)

    expect(resolved[pNormal]).toEqual({ category: 'PASSWORD', value: 's3cr3t' })
  })

  it('RDC-04 inspectRedactionsCore < 3 字符短路与非字符串/空数组归一零调用端口；混合短/长文本保持槽位对应', async () => {
    const resolveModel = vi.fn<RedactionInspectPorts['resolveModel']>(async () => ({
      provider: 'openai',
      modelId: 'gpt-4o'
    }))
    const evaluateEgress = vi.fn<RedactionInspectPorts['evaluateEgress']>(() => ({
      blocked: false,
      applies: true,
      disclose: () => 'redact'
    }))
    const getSessionRedaction = vi.fn<RedactionInspectPorts['getSessionRedaction']>(
      async () => undefined
    )
    const ports: RedactionInspectPorts = { resolveModel, evaluateEgress, getSessionRedaction }

    // 空数组、非数组、全 < 3 字符、非字符串元素 -> 短路零调用
    await expect(inspectRedactionsCore({ texts: [] }, ports)).resolves.toEqual([])
    await expect(
      inspectRedactionsCore({ texts: null as unknown as string[] }, ports)
    ).resolves.toEqual([])
    await expect(inspectRedactionsCore({ texts: ['', 'a', 'ab'] }, ports)).resolves.toEqual([
      [],
      [],
      []
    ])
    await expect(
      inspectRedactionsCore({ texts: [123, null, undefined, 'ok'] as unknown as string[] }, ports)
    ).resolves.toEqual([[], [], [], []])

    expect(resolveModel).not.toHaveBeenCalled()
    expect(evaluateEgress).not.toHaveBeenCalled()
    expect(getSessionRedaction).not.toHaveBeenCalled()

    // 混合短/长文本保持槽位一一对应
    const line = `token=${SAMPLE_API_KEY}`
    const hints = await inspectRedactionsCore(
      {
        sessionId: 'sess-mix',
        texts: ['ab', line, '', 999 as unknown as string]
      },
      ports
    )
    expect(hints).toHaveLength(4)
    expect(hints[0]).toEqual([])
    expect(hints[1]).toEqual([
      {
        start: 'token='.length,
        end: line.length,
        category: 'API_KEY'
      }
    ])
    expect(hints[2]).toEqual([])
    expect(hints[3]).toEqual([])
  })

  it('RDC-05 inspectRedactionsCore 校验 MAX_INSPECT_TEXTS (20) 与 MAX_INSPECT_CHARS (20,000) 裁剪', async () => {
    const ports: RedactionInspectPorts = {
      resolveModel: async () => ({ provider: 'openai', modelId: 'gpt-4o' }),
      evaluateEgress: () => ({ blocked: false, applies: true, disclose: () => 'redact' }),
      getSessionRedaction: async () => undefined
    }

    // 超过 MAX_INSPECT_TEXTS 截断为 20 段
    const manyTexts = Array.from({ length: MAX_INSPECT_TEXTS + 5 }, () => SAMPLE_API_KEY)
    const manyHints = await inspectRedactionsCore({ texts: manyTexts }, ports)
    expect(manyHints).toHaveLength(MAX_INSPECT_TEXTS)
    expect(manyHints.every((slot) => slot.length === 1)).toBe(true)

    // 超过 MAX_INSPECT_CHARS：边界之后的密钥被截掉不检测，边界之前的正常检测
    const overLimit = `${'x'.repeat(MAX_INSPECT_CHARS)} ${SAMPLE_API_KEY}`
    const insideLimit = `${'x'.repeat(MAX_INSPECT_CHARS - SAMPLE_API_KEY.length - 1)} ${SAMPLE_API_KEY}`
    const charHints = await inspectRedactionsCore({ texts: [overLimit, insideLimit] }, ports)
    expect(charHints[0]).toEqual([])
    expect(charHints[1]).toEqual([
      {
        start: MAX_INSPECT_CHARS - SAMPLE_API_KEY.length,
        end: MAX_INSPECT_CHARS,
        category: 'API_KEY'
      }
    ])
  })

  it('RDC-06 inspectRedactionsCore 无模型 / resolveModel 抛错 / evaluateEgress 抛错 / !applies / blocked 均 fail-safe 返回空二维数组', async () => {
    const texts = [SAMPLE_API_KEY, SAMPLE_GH_TOKEN]

    // 1. resolveModel 返回 undefined
    const eval1 = vi.fn<RedactionInspectPorts['evaluateEgress']>()
    const red1 = vi.fn<RedactionInspectPorts['getSessionRedaction']>()
    await expect(
      inspectRedactionsCore(
        { sessionId: 's1', texts },
        { resolveModel: async () => undefined, evaluateEgress: eval1, getSessionRedaction: red1 }
      )
    ).resolves.toEqual([[], []])
    expect(eval1).not.toHaveBeenCalled()
    expect(red1).not.toHaveBeenCalled()

    // 2. resolveModel 抛错（缺陷 #5 修复验证）
    const eval2 = vi.fn<RedactionInspectPorts['evaluateEgress']>()
    await expect(
      inspectRedactionsCore(
        { sessionId: 's1', texts },
        {
          resolveModel: async () => {
            throw new Error('model lookup failed')
          },
          evaluateEgress: eval2,
          getSessionRedaction: vi.fn(async () => undefined)
        }
      )
    ).resolves.toEqual([[], []])
    expect(eval2).not.toHaveBeenCalled()

    // 3. evaluateEgress 抛错
    const red3 = vi.fn<RedactionInspectPorts['getSessionRedaction']>()
    await expect(
      inspectRedactionsCore(
        { sessionId: 's1', texts },
        {
          resolveModel: async () => ({ provider: 'openai', modelId: 'gpt-4o' }),
          evaluateEgress: () => {
            throw new Error('policy engine error')
          },
          getSessionRedaction: red3
        }
      )
    ).resolves.toEqual([[], []])
    expect(red3).not.toHaveBeenCalled()

    // 4. !applies
    await expect(
      inspectRedactionsCore(
        { sessionId: 's1', texts },
        {
          resolveModel: async () => ({ provider: 'local', modelId: 'llama' }),
          evaluateEgress: (): RedactionEgressDecision => ({
            blocked: false,
            applies: false,
            disclose: () => 'redact'
          }),
          getSessionRedaction: async () => undefined
        }
      )
    ).resolves.toEqual([[], []])

    // 5. blocked: true
    await expect(
      inspectRedactionsCore(
        { sessionId: 's1', texts },
        {
          resolveModel: async () => ({ provider: 'blocked', modelId: 'm1' }),
          evaluateEgress: (): RedactionEgressDecision => ({
            blocked: true,
            applies: true,
            disclose: () => 'redact'
          }),
          getSessionRedaction: async () => undefined
        }
      )
    ).resolves.toEqual([[], []])
  })

  it('RDC-07 inspectRedactionsCore 正常命中规则与已知值、disclose="send" 放行、isAsWritten 放行、无 sessionId 不调 getSessionRedaction', async () => {
    const knownValue = 'MyCustomSecretValue_98765'
    const asWrittenKey = 'sk-proj-zzzzzzzzzzzzzzzzzzzzzzzzzzzz'

    const table = new RedactionTable()
    table.put(`{{REDACTED_SECRET_${makeBase32Tag(20)}}}`, {
      category: 'SECRET',
      rule: 'user',
      value: knownValue
    })

    const fakeRedaction = makeFakeSessionRedaction(table, async (v) => v === asWrittenKey)
    const getSessionRedaction = vi.fn(async () => fakeRedaction)

    // 1. 有 sessionId：同时命中规则（sk-key）与已知值；git-host-token 被 disclose='send' 放行；asWrittenKey 被 isAsWritten 放行
    const text = `a=${SAMPLE_API_KEY} b=${knownValue} c=${SAMPLE_GH_TOKEN} d=${asWrittenKey}`
    const hints = await inspectRedactionsCore(
      { sessionId: 'sess-ok', provider: 'openai', model: 'gpt-4o', texts: [text] },
      {
        resolveModel: async (_sid, fallback) => ({
          provider: fallback.provider ?? 'openai',
          modelId: fallback.model ?? 'gpt-4o'
        }),
        evaluateEgress: () => ({
          blocked: false,
          applies: true,
          disclose: (f) => (f.rule === 'git-host-token' ? 'send' : 'redact')
        }),
        getSessionRedaction
      }
    )

    expect(getSessionRedaction).toHaveBeenCalledTimes(1)
    expect(getSessionRedaction).toHaveBeenCalledWith('sess-ok')
    expect(hints).toEqual([
      [
        {
          start: text.indexOf(SAMPLE_API_KEY),
          end: text.indexOf(SAMPLE_API_KEY) + SAMPLE_API_KEY.length,
          category: 'API_KEY'
        },
        {
          start: text.indexOf(knownValue),
          end: text.indexOf(knownValue) + knownValue.length,
          category: 'SECRET'
        }
      ]
    ])

    // 2. 无 sessionId（缺失或空串）：不调用 getSessionRedaction，仍能检测规则命中的敏感值
    getSessionRedaction.mockClear()
    const noSessionHints = await inspectRedactionsCore(
      { sessionId: '', texts: [`key ${SAMPLE_API_KEY}`] },
      {
        resolveModel: async () => ({ provider: 'openai', modelId: 'gpt-4o' }),
        evaluateEgress: () => ({ blocked: false, applies: true, disclose: () => 'redact' }),
        getSessionRedaction
      }
    )
    expect(getSessionRedaction).not.toHaveBeenCalled()
    expect(noSessionHints).toEqual([
      [
        {
          start: 4,
          end: 4 + SAMPLE_API_KEY.length,
          category: 'API_KEY'
        }
      ]
    ])
  })
})
