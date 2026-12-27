/**
 * 结果契约收口工具（`next`）载荷解析与落定判定单测（`nextResult.ts`，NR-01..NR-07）：
 *
 *   NR-01  nextRawPayloadOfBlock：details.result > args 优先级与非法值回退
 *   NR-02  nextRawPayloadOfBlock：同批重复调用（Result already recorded… 且无 details.result）返回 undefined；
 *          有 details.result 时仍优先取 details.result
 *   NR-03  isSettledNextBlock 全状态矩阵（含空串 result: ''、undefined、isError、skipped、重复调用、非 next / 非 tool）
 *   NR-04 & NR-05  parseNextResult 知识库管理员形态（accepted true/false/undefined、entries/taken/folders、
 *                  空数组、脏数据清洗、保留 raw）
 *   NR-06  parseNextResult 权限审查形态（全 decision × risk 枚举、非法降级、同时满足两形状时优先 permission）
 *   NR-07  parseNextResult 通用契约形态（多类型值、过滤 undefined、空对象 {}）与 parsedNextResultOfBlock
 */
import { describe, expect, it } from 'vitest'
import type { AssistantBlock, AssistantToolBlock, ToolResultDetails } from './types/chatMessage'
import { PERMISSION_DECISIONS, PERMISSION_RISKS } from './types/permissionReview'
import {
  NEXT_TOOL_NAME,
  isSettledNextBlock,
  nextRawPayloadOfBlock,
  parseNextResult,
  parsedNextResultOfBlock
} from './nextResult'

const nextDetails = (result: unknown): ToolResultDetails =>
  ({ result }) as unknown as ToolResultDetails

function nextBlock(
  args: Record<string, unknown> = { report: 'done', entries: [] },
  extra: Partial<AssistantToolBlock> = {}
): AssistantToolBlock {
  return {
    type: 'tool',
    toolCallId: 'tc-next',
    toolName: NEXT_TOOL_NAME,
    args,
    result: 'Recorded.',
    ...extra
  }
}

describe('nextRawPayloadOfBlock（NR-01..NR-02）', () => {
  it('NR-01：details.result 优先于 args，非 plain object 回退到 args，非 next 或 args 非法返回 undefined', () => {
    const authPayload = { report: 'authoritative', entries: [] }
    const argPayload = { report: 'from-args', entries: [] }

    // 优先 details.result
    expect(
      nextRawPayloadOfBlock(nextBlock(argPayload, { details: nextDetails(authPayload) }))
    ).toBe(authPayload)

    // details 缺失或 details.result 非 plain object（null / 数组 / 原始值）→ 回退 args
    for (const badDetails of [
      undefined,
      null,
      'str',
      [],
      {},
      { result: null },
      { result: 'primitive' },
      { result: 123 },
      { result: ['a'] }
    ]) {
      expect(nextRawPayloadOfBlock(nextBlock(argPayload, { details: badDetails as never }))).toBe(
        argPayload
      )
    }

    // 非 next 工具 → undefined
    expect(
      nextRawPayloadOfBlock({
        type: 'tool',
        toolCallId: 'tc-other',
        toolName: 'read',
        args: { path: 'a.ts' },
        result: 'ok',
        details: nextDetails(authPayload)
      })
    ).toBeUndefined()

    // args 为非 plain object 且无合法 details.result → undefined
    for (const badArgs of [null, undefined, ['arr'], 'str', 42]) {
      expect(
        nextRawPayloadOfBlock({
          type: 'tool',
          toolCallId: 'tc-bad',
          toolName: NEXT_TOOL_NAME,
          args: badArgs as unknown as Record<string, unknown>,
          result: 'Recorded.'
        })
      ).toBeUndefined()
    }
  })

  it('NR-02：同批重复调用（Result already recorded… 且无 details.result）返回 undefined；有 details.result 时仍优先取 details.result', () => {
    const dupBlock = nextBlock(
      { report: 'second call', entries: [] },
      { result: 'Result already recorded in this turn; duplicate call ignored.' }
    )
    expect(nextRawPayloadOfBlock(dupBlock)).toBeUndefined()

    // 边界：前缀精确匹配
    const exactPrefix = nextBlock(
      { report: 'dup', entries: [] },
      { result: 'Result already recorded' }
    )
    expect(nextRawPayloadOfBlock(exactPrefix)).toBeUndefined()

    // 若 details.result 仍合法，则依然优先返回 details.result
    const recordedPayload = { report: 'canonical', entries: [] }
    const withDetails = nextBlock(
      { report: 'fallback', entries: [] },
      {
        result: 'Result already recorded',
        details: nextDetails(recordedPayload)
      }
    )
    expect(nextRawPayloadOfBlock(withDetails)).toBe(recordedPayload)
  })
})

describe('isSettledNextBlock（NR-03）', () => {
  it('NR-03：全状态矩阵（空串 result 为落定，undefined / isError / skipped / 重复调用 / 非 next / 非 tool 均为 false）', () => {
    const settled = nextBlock({ report: 'ok', entries: [] }, { result: 'ok' })
    const settledEmptyResult = nextBlock({ report: 'ok', entries: [] }, { result: '' })
    const settledViaDetails = nextBlock({} as Record<string, unknown>, {
      result: '',
      details: nextDetails({ ok: true })
    })

    expect(isSettledNextBlock(settled)).toBe(true)
    expect(isSettledNextBlock(settledEmptyResult)).toBe(true)
    expect(isSettledNextBlock(settledViaDetails)).toBe(true)

    const running: AssistantBlock = nextBlock({ report: 'ok', entries: [] }, { result: undefined })
    const errored: AssistantBlock = nextBlock(
      { report: 'ok', entries: [] },
      { result: 'validation failed', isError: true }
    )
    const skipped: AssistantBlock = nextBlock(
      { report: 'ok', entries: [] },
      { result: '', skipped: true }
    )
    const skippedUnsettled: AssistantBlock = nextBlock(
      { report: 'ok', entries: [] },
      { result: undefined, skipped: true }
    )
    const duplicate: AssistantBlock = nextBlock(
      { report: 'dup', entries: [] },
      { result: 'Result already recorded.' }
    )
    const nonNext: AssistantBlock = {
      type: 'tool',
      toolCallId: 'tc-r',
      toolName: 'read',
      args: { path: 'a.ts' },
      result: 'content'
    }
    const thinking: AssistantBlock = { type: 'thinking', text: 'hmm' }
    const text: AssistantBlock = { type: 'text', text: 'hello' }
    const invalidPayload: AssistantBlock = nextBlock(null as unknown as Record<string, unknown>, {
      result: 'ok'
    })

    for (const block of [
      running,
      errored,
      skipped,
      skippedUnsettled,
      duplicate,
      nonNext,
      thinking,
      text,
      invalidPayload
    ]) {
      expect(isSettledNextBlock(block)).toBe(false)
    }
  })
})

describe('parseNextResult（NR-04..NR-07）', () => {
  it('NR-04 & NR-05：知识库管理员形态（accepted true/false/undefined、entries/taken/folders、空数组、脏数据清洗与 raw 保留）', () => {
    // accepted: true 全量字段
    const rawAccepted = {
      accepted: true,
      report: '已收录 3 条变更',
      entries: [
        { entry: 'guides/testing.md', change: 'created' },
        { entry: 'guides/deploy.md', change: 'updated' },
        { entry: 'guides/old.md', change: 'deleted' }
      ],
      taken: ['inbox/note-1.md', 'inbox/note-2.md'],
      folders: [{ folder: 'guides', description: '工程实践指南' }]
    }
    const parsedAccepted = parseNextResult(rawAccepted)
    expect(parsedAccepted).toEqual({
      kind: 'knowledge',
      accepted: true,
      report: '已收录 3 条变更',
      entries: [
        { entry: 'guides/testing.md', change: 'created' },
        { entry: 'guides/deploy.md', change: 'updated' },
        { entry: 'guides/old.md', change: 'deleted' }
      ],
      taken: ['inbox/note-1.md', 'inbox/note-2.md'],
      folders: [{ folder: 'guides', description: '工程实践指南' }],
      raw: rawAccepted
    })
    expect(parsedAccepted.raw).toBe(rawAccepted)

    // accepted: false + 空数组
    const rawDeclined = {
      accepted: false,
      report: '重复内容，未收录',
      entries: [],
      taken: [],
      folders: []
    }
    expect(parseNextResult(rawDeclined)).toEqual({
      kind: 'knowledge',
      accepted: false,
      report: '重复内容，未收录',
      entries: [],
      taken: [],
      folders: [],
      raw: rawDeclined
    })

    // accepted 缺省（整理任务）→ 结果对象不含 accepted 键
    const rawOrganized = {
      report: '已整理目录结构',
      entries: []
    }
    const parsedOrganized = parseNextResult(rawOrganized)
    expect(parsedOrganized).toEqual({
      kind: 'knowledge',
      report: '已整理目录结构',
      entries: [],
      taken: [],
      folders: [],
      raw: rawOrganized
    })
    expect(Object.prototype.hasOwnProperty.call(parsedOrganized, 'accepted')).toBe(false)

    // 脏数据清洗：非法 accepted / entries / taken / folders 项被过滤，合法项保留
    const rawDirty = {
      accepted: 'yes',
      report: '清洗测试',
      entries: [
        null,
        'not-an-object',
        [],
        { entry: 123, change: 'created' },
        { entry: 'a.md', change: 'renamed' },
        { entry: 'valid.md', change: 'updated' }
      ],
      taken: ['', '   ', 42, null, 'kept.md'],
      folders: [
        null,
        'bad',
        { folder: 'f1', description: 99 },
        { folder: 1, description: 'desc' },
        { folder: 'docs', description: '说明' }
      ]
    }
    const parsedDirty = parseNextResult(rawDirty)
    expect(parsedDirty).toEqual({
      kind: 'knowledge',
      report: '清洗测试',
      entries: [{ entry: 'valid.md', change: 'updated' }],
      taken: ['kept.md'],
      folders: [{ folder: 'docs', description: '说明' }],
      raw: rawDirty
    })
    expect(Object.prototype.hasOwnProperty.call(parsedDirty, 'accepted')).toBe(false)

    // taken / folders 非数组时安全退回空数组
    const rawNonArrayAux = {
      report: 'ok',
      entries: [],
      taken: 'not-array',
      folders: { folder: 'a', description: 'b' }
    }
    expect(parseNextResult(rawNonArrayAux)).toEqual({
      kind: 'knowledge',
      report: 'ok',
      entries: [],
      taken: [],
      folders: [],
      raw: rawNonArrayAux
    })

    // 缺少 report 或 entries 非数组时降级为 generic
    expect(parseNextResult({ report: 'only report' }).kind).toBe('generic')
    expect(parseNextResult({ entries: [] }).kind).toBe('generic')
    expect(parseNextResult({ report: 123, entries: [] }).kind).toBe('generic')
  })

  it('NR-06：权限审查形态（全 decision × risk 枚举、非法值降级、同时满足两形状时优先 permission）', () => {
    for (const decision of PERMISSION_DECISIONS) {
      for (const risk of PERMISSION_RISKS) {
        const raw = {
          decision,
          risk,
          summary: `summary-${decision}-${risk}`,
          reason: `reason-${decision}-${risk}`
        }
        const parsed = parseNextResult(raw)
        expect(parsed).toEqual({
          kind: 'permission',
          verdict: raw,
          raw
        })
        expect(parsed.raw).toBe(raw)
      }
    }

    // 非法枚举或字段类型降级为 generic
    for (const invalid of [
      { decision: 'approve', risk: 'low', summary: 's', reason: 'r' },
      { decision: 'allow', risk: 'extreme', summary: 's', reason: 'r' },
      { decision: 'allow', risk: 'low', summary: 123, reason: 'r' },
      { decision: 'allow', risk: 'low', summary: 's', reason: null },
      { decision: 'allow', risk: 'low', summary: 's' }
    ]) {
      expect(parseNextResult(invalid as Record<string, unknown>).kind).toBe('generic')
    }

    // 同时满足 permission 与 knowledge 形状时优先识别为 permission
    const dual = {
      decision: 'deny',
      risk: 'critical',
      summary: '危险删除',
      reason: '会清空工作区',
      report: '报告文本',
      entries: [{ entry: 'a.md', change: 'deleted' }]
    }
    const parsedDual = parseNextResult(dual)
    expect(parsedDual.kind).toBe('permission')
    if (parsedDual.kind === 'permission') {
      expect(parsedDual.verdict.decision).toBe('deny')
      expect(parsedDual.verdict.risk).toBe('critical')
    }
  })

  it('NR-07：通用契约形态（多类型值、过滤 undefined、空对象 {}）与 parsedNextResultOfBlock', () => {
    const raw = {
      ok: true,
      count: 42,
      note: 'completed',
      empty: null,
      items: ['a', 'b'],
      meta: { nested: 1 },
      omitted: undefined
    }
    const parsed = parseNextResult(raw)
    expect(parsed).toEqual({
      kind: 'generic',
      fields: [
        { key: 'ok', value: true },
        { key: 'count', value: 42 },
        { key: 'note', value: 'completed' },
        { key: 'empty', value: null },
        { key: 'items', value: ['a', 'b'] },
        { key: 'meta', value: { nested: 1 } }
      ],
      raw
    })
    expect(parsed.raw).toBe(raw)

    const emptyRaw = {}
    expect(parseNextResult(emptyRaw)).toEqual({
      kind: 'generic',
      fields: [],
      raw: emptyRaw
    })

    // parsedNextResultOfBlock
    const kbBlock = nextBlock(
      { report: 'arg', entries: [] },
      {
        details: nextDetails({
          decision: 'allow',
          risk: 'low',
          summary: '读文件',
          reason: '只读操作'
        })
      }
    )
    expect(parsedNextResultOfBlock(kbBlock)).toEqual({
      kind: 'permission',
      verdict: { decision: 'allow', risk: 'low', summary: '读文件', reason: '只读操作' },
      raw: { decision: 'allow', risk: 'low', summary: '读文件', reason: '只读操作' }
    })

    expect(
      parsedNextResultOfBlock(
        nextBlock({ ok: true }, { result: 'Result already recorded in this turn' })
      )
    ).toBeUndefined()

    expect(
      parsedNextResultOfBlock({
        type: 'tool',
        toolCallId: 'tc-r',
        toolName: 'read',
        args: { path: 'a.ts' },
        result: 'ok'
      })
    ).toBeUndefined()
  })
})
