/**
 * ask 表单与 other/choice 补充回答的共享脱敏边界。
 * 使用真 SessionRedaction + 真共享 crypto；只替换 durable 存储与模型等宿主测试环境。
 */
import { describe, expect, it } from 'vitest'
import type { InputRequest, InputResponse } from '@shuvix/chat-protocol/types/inputRequest'
import { createRedactionCrypto } from '../../redaction/crypto'
import type { RedactionHost, SessionRedaction } from '../sessionRedaction'
import { redactComposerResponse, redactFormResponse } from '../redactionForm'
import { makeHost, registerHostCleanup } from './support/host'

registerHostCleanup()

const KEY = Uint8Array.from({ length: 32 }, (_, index) => 0x40 + index)
const SECRET = 'form-secret-\0-🔐'
const PLACEHOLDER = /^\{\{REDACTED_SECRET_[a-z2-7]{8}\}\}$/
let nextSession = 0

function cryptoHost(): RedactionHost {
  return createRedactionCrypto({ key: KEY })
}

async function openRedaction(host: RedactionHost = cryptoHost()): Promise<SessionRedaction> {
  const id = `redaction-form-${nextSession++}`
  const testHost = await makeHost({ ephemeral: [id], redaction: host })
  const session = await testHost.open(id)
  return session.redaction!
}

const formRequest: Extract<InputRequest, { kind: 'form' }> = {
  id: 'request-form',
  kind: 'form',
  toolName: 'test',
  createdAt: 1,
  question: 'Credentials',
  fields: [
    { key: 'username', label: 'Username', type: 'text' },
    { key: 'password', label: 'Password', type: 'secret' },
    { key: 'emptySecret', label: 'Empty secret', type: 'secret', required: false },
    { key: 'missing', label: 'Missing', type: 'text', required: false }
  ]
}

function formResponse(values: Record<string, string>): Extract<InputResponse, { kind: 'form' }> {
  return {
    kind: 'form',
    values,
    extra: { rememberPath: true }
  }
}

describe('redactFormResponse', () => {
  it('秘密字段换占位符，文本与空 secret 保留，未声明的额外字段被过滤', async () => {
    const redaction = await openRedaction()
    const result = await redactFormResponse(
      formRequest,
      formResponse({
        username: 'alice',
        password: SECRET,
        emptySecret: '',
        injected: 'must-not-survive'
      }),
      redaction
    )

    expect('response' in result).toBe(true)
    if (!('response' in result)) return
    expect(result.response.extra).toEqual({ rememberPath: true })
    expect(result.response.values.username).toBe('alice')
    expect(result.response.values.emptySecret).toBe('')
    expect(result.response.values.missing).toBe('')
    expect(result.response.values.password).toMatch(PLACEHOLDER)
    expect(result.response.values).not.toHaveProperty('injected')
    expect(JSON.stringify(result.response)).not.toContain(SECRET)
    expect((await redaction.table()).get(result.response.values.password)?.value).toBe(SECRET)
  })

  it('只有空 secret 时没有 redaction 也能成功；非空 secret 无 redaction 则 fail-closed', async () => {
    const empty = await redactFormResponse(
      formRequest,
      formResponse({ username: 'alice', password: '', emptySecret: '' }),
      undefined
    )
    expect(empty).toEqual({
      response: {
        ...formResponse({ username: 'alice', password: '', emptySecret: '' }),
        values: { username: 'alice', password: '', emptySecret: '', missing: '' }
      }
    })

    const refused = await redactFormResponse(
      formRequest,
      formResponse({ username: 'alice', password: SECRET }),
      undefined
    )
    expect('error' in refused).toBe(true)
    expect(JSON.stringify(refused)).not.toContain(SECRET)
  })

  it('真值加密封装失败时返回错误，绝不降级交回原始表单', async () => {
    const host = cryptoHost()
    host.vault.seal = () => {
      throw new Error('vault seal exploded')
    }
    const redaction = await openRedaction(host)

    const result = await redactFormResponse(
      formRequest,
      formResponse({ username: 'alice', password: SECRET }),
      redaction
    )

    expect(result).toEqual({ error: 'vault seal exploded' })
    expect(JSON.stringify(result)).not.toContain(SECRET)
  })
})

describe('redactComposerResponse', () => {
  it('other 文本中的显式 secret 被替换，secrets 载荷本身不再向下传', async () => {
    const redaction = await openRedaction()
    const result = await redactComposerResponse(
      {
        kind: 'other',
        text: `use ${SECRET} carefully`,
        secrets: [{ value: SECRET, category: 'SECRET' }],
        extra: { source: 'test' }
      },
      redaction
    )

    expect('response' in result).toBe(true)
    if (!('response' in result)) return
    expect(result.response.kind).toBe('other')
    expect(result.response).toMatchObject({ extra: { source: 'test' } })
    expect(result.response).not.toHaveProperty('secrets')
    expect(result.response.kind === 'other' && result.response.text).toMatch(
      /^use \{\{REDACTED_SECRET_[a-z2-7]{8}\}\} carefully$/
    )
    expect(JSON.stringify(result.response)).not.toContain(SECRET)
  })

  it.each([
    ['有 note', 'selected details'],
    ['无 note', undefined]
  ])('choice（%s）不携带原始 secrets，其他回答字段保留', async (_label, note) => {
    const redaction = await openRedaction()
    const result = await redactComposerResponse(
      {
        kind: 'choice',
        selections: ['one'],
        ...(note === undefined ? {} : { note: `${note}: ${SECRET}` }),
        secrets: [{ value: SECRET, category: 'SECRET' }]
      },
      redaction
    )

    expect('response' in result).toBe(true)
    if (!('response' in result)) return
    expect(result.response).not.toHaveProperty('secrets')
    expect(result.response).toMatchObject({ kind: 'choice', selections: ['one'] })
    if (note === undefined) expect(result.response).not.toHaveProperty('note')
    else {
      expect(result.response.kind === 'choice' && result.response.note).toMatch(
        /^selected details: \{\{REDACTED_SECRET_[a-z2-7]{8}\}\}$/
      )
    }
    expect(JSON.stringify(result.response)).not.toContain(SECRET)
  })

  it.each([
    ['secrets 省略', undefined],
    ['显式空数组', []],
    ['空 secret 被清洗', [{ value: '', category: 'SECRET' }]]
  ])('%s 不需要 redaction，原文透传且移除 secrets 字段', async (_label, secrets) => {
    const result = await redactComposerResponse(
      { kind: 'other', text: `ordinary ${SECRET}`, ...(secrets === undefined ? {} : { secrets }) },
      undefined
    )

    expect(result).toEqual({ response: { kind: 'other', text: `ordinary ${SECRET}` } })
  })

  it('other/choice 有显式 secret 但无 redaction 时均 fail-closed', async () => {
    const responses: Array<Parameters<typeof redactComposerResponse>[0]> = [
      {
        kind: 'other',
        text: SECRET,
        secrets: [{ value: SECRET, category: 'SECRET' }]
      },
      {
        kind: 'choice',
        selections: ['one'],
        note: SECRET,
        secrets: [{ value: SECRET, category: 'SECRET' }]
      }
    ]
    for (const response of responses) {
      const result = await redactComposerResponse(response, undefined)
      expect('error' in result).toBe(true)
      expect(JSON.stringify(result)).not.toContain(SECRET)
    }
  })

  it('composer 真值加密封装失败时不返回任何带原文的响应', async () => {
    const host = cryptoHost()
    host.vault.seal = () => {
      throw new Error('composer vault exploded')
    }
    const redaction = await openRedaction(host)

    const result = await redactComposerResponse(
      {
        kind: 'other',
        text: `do not send ${SECRET}`,
        secrets: [{ value: SECRET, category: 'SECRET' }]
      },
      redaction
    )

    expect(result).toEqual({ error: 'composer vault exploded' })
    expect(JSON.stringify(result)).not.toContain(SECRET)
  })
})
