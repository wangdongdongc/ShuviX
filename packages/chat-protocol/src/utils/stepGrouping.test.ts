/**
 * 折叠规则挪到 chat-protocol（docs/sub-session-design.md §19.9 工作包 4）—— 界面的 StepGroup 与主进程的子会话大纲
 * 共用这一份。规则本身的细目由 chat-ui 原有的 `components/chat/__tests__/stepGrouping.test.ts` 原样钉着（它经 chat-ui
 * 的转出引用跑，挪动之后一字未改）；这里只钉两件挪动本身带来的事：
 *   - chat-ui 的旧路径转出的是**同一份实现**（不是一份拷贝 —— 拷贝会让界面与大纲的折叠悄悄分叉）；
 *   - 新家里的规则与 `clipLine` 的语义（大纲直接从这里引）。
 */
import { describe, expect, it } from 'vitest'
import type { AssistantBlock, AssistantToolBlock, ToolResultDetails } from '../types/chatMessage'
import { LEGACY_TASK_LIST_TOOL_NAME, TASK_LIST_TOOL_NAME } from '../taskList'
import { SUGGEST_TOOL_NAME } from '../suggestions'
import * as protocolSteps from './stepGrouping'
import * as protocolClip from './clipLine'
import * as uiSteps from '../../../chat-ui/src/components/chat/stepGrouping'
import * as uiClip from '../../../chat-ui/src/utils/clipLine'

const ok = (id: string, name = 'read', result = 'ok'): AssistantToolBlock => ({
  type: 'tool',
  toolCallId: id,
  toolName: name,
  args: {},
  result
})

describe('SG —— 挪动之后只有一份', () => {
  it('WP4-102 chat-ui 原路径转出的就是 chat-protocol 的同一批函数（===）', () => {
    expect(uiSteps.groupConsecutiveSteps).toBe(protocolSteps.groupConsecutiveSteps)
    expect(uiSteps.uniformToolName).toBe(protocolSteps.uniformToolName)
    expect(uiSteps.summarizeSteps).toBe(protocolSteps.summarizeSteps)
    expect(uiSteps.formatStepSequence).toBe(protocolSteps.formatStepSequence)
    expect(uiClip.clipLine).toBe(protocolClip.clipLine)
  })

  it('PT-U-02 chat-ui 转出的纯流程性工具契约与 chat-protocol 为同一引用（===）', () => {
    expect(uiSteps.PROCEDURAL_STEP_TOOLS).toBe(protocolSteps.PROCEDURAL_STEP_TOOLS)
    expect(uiSteps.isProceduralStepTool).toBe(protocolSteps.isProceduralStepTool)
    expect(uiSteps.selectVisibleSummarySteps).toBe(protocolSteps.selectVisibleSummarySteps)
  })
})

describe('SG —— clipLine', () => {
  const { clipLine } = protocolClip

  it('WP4-103 长度 ≤ max 原样；超过就切到 max-3 补「...」，总长恰为 max', () => {
    expect(clipLine('', 5)).toBe('')
    expect(clipLine('abcde', 5)).toBe('abcde')
    expect(clipLine('abcdef', 5)).toBe('ab...')
    expect(clipLine('abcdef', 5)).toHaveLength(5)
    const long = 'x'.repeat(1000)
    for (const max of [3, 10, 60, 80, 400]) {
      expect(clipLine(long, max)).toHaveLength(max)
      expect(clipLine(long, max).endsWith('...')).toBe(true)
    }
  })
})

describe('SG —— 新家里的规则（大纲直接引用的那一份）', () => {
  const { groupConsecutiveSteps, uniformToolName, summarizeSteps, formatStepSequence } =
    protocolSteps

  /** 分组 → 每组覆盖的下标段（`single` 是一个下标） */
  const spans = (blocks: AssistantBlock[], options?: protocolSteps.GroupStepsOptions): string[] => {
    let i = 0
    return groupConsecutiveSteps(blocks, options).map((g) => {
      const n = g.kind === 'single' ? 1 : g.blocks.length
      const span = n === 1 ? `${g.kind}:${i}` : `${g.kind}:${i}-${i + n - 1}`
      i += n
      return span
    })
  }

  it('思考与工具调用（含未回填、出错）默认相邻成段，正文 / 空工具名切开；keepRunningSeparate 时未回填拆开', () => {
    const blocks: AssistantBlock[] = [
      { type: 'thinking', text: 't' },
      ok('a'),
      ok('b', 'grep'),
      { type: 'tool', toolCallId: 'c', toolName: 'bash', args: {} },
      ok('d'),
      { type: 'tool', toolCallId: 'e', toolName: 'bash', args: {}, result: 'x', isError: true },
      ok('f'),
      ok('g'),
      { type: 'text', text: 'mid' },
      ok('h', ''),
      ok('i'),
      ok('j', 'read', '')
    ]
    expect(spans(blocks)).toEqual(['stepGroup:0-7', 'single:8', 'single:9', 'stepGroup:10-11'])
    expect(spans(blocks, { keepRunningSeparate: true })).toEqual([
      'stepGroup:0-2',
      'single:3',
      'stepGroup:4-7',
      'single:8',
      'single:9',
      'stepGroup:10-11'
    ])
  })

  it('uniformToolName / summarizeSteps / formatStepSequence 的形状与界面用的一致', () => {
    const steps = [ok('a'), ok('b'), ok('c', 'grep')] as Parameters<typeof uniformToolName>[0]
    expect(uniformToolName(steps)).toBeNull()
    expect(uniformToolName([ok('a'), ok('b')])).toBe('read')
    const seq = summarizeSteps(steps, (b) => (b.type === 'tool' ? b.toolName : 'think'))
    expect(seq).toEqual([
      { label: 'read', count: 2 },
      { label: 'grep', count: 1 }
    ])
    expect(formatStepSequence(seq)).toBe('read ×2 · grep')
    expect(formatStepSequence([{ label: 'x'.repeat(100), count: 1 }])).toHaveLength(60)
    expect(formatStepSequence([{ label: 'x'.repeat(100), count: 1 }], 80)).toHaveLength(80)
  })
})

describe('SG —— 纯流程性工具隐藏规则（PT-U-01 / PT-U-03…PT-U-06）', () => {
  const { PROCEDURAL_STEP_TOOLS, isProceduralStepTool, selectVisibleSummarySteps } = protocolSteps
  const th = (text = 't'): protocolSteps.StepBlock => ({ type: 'thinking', text })

  it('PT-U-01 PROCEDURAL_STEP_TOOLS 精确包含 5 项且与常量对齐，isProceduralStepTool 精确判定', () => {
    const expected = [
      TASK_LIST_TOOL_NAME,
      LEGACY_TASK_LIST_TOOL_NAME,
      'tool_search',
      'skill',
      SUGGEST_TOOL_NAME
    ]
    expect(expected).toEqual([
      'update_plan',
      'mcp__plan__update',
      'tool_search',
      'skill',
      'suggest'
    ])
    expect(PROCEDURAL_STEP_TOOLS.size).toBe(5)
    expect([...PROCEDURAL_STEP_TOOLS].sort()).toEqual([...expected].sort())

    for (const name of expected) {
      expect(isProceduralStepTool(name), name).toBe(true)
    }

    const nonProcedural = [
      'read',
      'write',
      'edit',
      'bash',
      'ask',
      'agent',
      'session',
      'knowledge',
      'widget',
      'mcp__browser__navigate',
      'shuvix_background_notice',
      'Skill',
      'UPDATE_PLAN',
      '',
      'mcp__plan__update_v2'
    ]
    for (const name of nonProcedural) {
      expect(isProceduralStepTool(name), `non-procedural: ${name}`).toBe(false)
    }
  })

  it('PT-U-03 混合思考、全部 5 种纯流程性工具与实质性工具时仅返回实质性工具，保持顺序且不修改原数组', () => {
    const readBlock = ok('r1', 'read')
    const editBlock = ok('e1', 'edit')
    const input: protocolSteps.StepBlock[] = [
      th('plan'),
      ok('p1', 'update_plan'),
      readBlock,
      ok('ts1', 'tool_search'),
      ok('sk1', 'skill'),
      editBlock,
      ok('sg1', 'suggest'),
      ok('lp1', 'mcp__plan__update')
    ]
    const snapshot = [...input]

    const result = selectVisibleSummarySteps(input)
    expect(result).toEqual([readBlock, editBlock])
    expect(input).toEqual(snapshot)
    expect(input).toHaveLength(8)
  })

  it('PT-U-04 回退级别 1（无实质性工具 → 全部工具）', () => {
    // ① 全是不同纯流程性工具 → 原样返回全部 5 个工具
    const allProcedural: protocolSteps.StepBlock[] = [
      ok('p1', 'tool_search'),
      ok('p2', 'skill'),
      ok('p3', 'update_plan'),
      ok('p4', 'suggest'),
      ok('p5', 'mcp__plan__update')
    ]
    expect(selectVisibleSummarySteps(allProcedural)).toEqual(allProcedural)

    // ② 纯流程性工具 + 思考块混排 → 仅返回工具
    const p1 = ok('u1', 'update_plan')
    const p2 = ok('s1', 'skill')
    expect(selectVisibleSummarySteps([th('a'), p1, th('b'), p2])).toEqual([p1, p2])

    // ③ 全是同一个纯流程性工具 → 返回两个 update_plan
    const samePlan = [ok('u1', 'update_plan'), ok('u2', 'update_plan')]
    expect(selectVisibleSummarySteps(samePlan)).toEqual(samePlan)
  })

  it('PT-U-05 回退级别 2（无任何工具 → 全部思考 / 空数组）', () => {
    const onlyThinking: protocolSteps.StepBlock[] = [th('a'), th('b')]
    expect(selectVisibleSummarySteps(onlyThinking)).toEqual(onlyThinking)
    expect(selectVisibleSummarySteps([])).toEqual([])
  })

  it('PT-U-06 含错误或运行中纯流程性工具时仍优先实质性工具，无实质性工具时回退到含错误/运行中的纯流程性工具', () => {
    const errPlan: AssistantToolBlock = {
      type: 'tool',
      toolCallId: 'ep1',
      toolName: 'update_plan',
      args: {},
      result: 'bad args',
      isError: true
    }
    const runningSkill: AssistantToolBlock = {
      type: 'tool',
      toolCallId: 'rs1',
      toolName: 'skill',
      args: { name: 'drawing' }
    }
    const errRead: AssistantToolBlock = {
      type: 'tool',
      toolCallId: 'er1',
      toolName: 'read',
      args: { path: 'a.ts' },
      result: 'ENOENT',
      isError: true
    }
    const runningEdit: AssistantToolBlock = {
      type: 'tool',
      toolCallId: 're1',
      toolName: 'edit',
      args: { path: 'b.ts' }
    }

    // 混合段（实质性工具出错/运行中）仍只保留实质性工具
    expect(selectVisibleSummarySteps([errPlan, errRead, runningSkill, runningEdit])).toEqual([
      errRead,
      runningEdit
    ])

    // 无实质性工具时回退到含错误/运行中的纯流程性工具
    expect(selectVisibleSummarySteps([th('t'), errPlan, runningSkill])).toEqual([
      errPlan,
      runningSkill
    ])
  })
})

describe('SG —— 结果契约收口工具 next 独立拆行规则（SG-01..SG-04）', () => {
  const { groupConsecutiveSteps } = protocolSteps

  const settledNext = (
    id: string,
    extra: Partial<AssistantToolBlock> = {}
  ): AssistantToolBlock => ({
    type: 'tool',
    toolCallId: id,
    toolName: 'next',
    args: { report: 'done', entries: [] },
    result: 'Recorded.',
    details: { result: { report: 'done', entries: [] } } as unknown as ToolResultDetails,
    ...extra
  })

  const spans = (blocks: AssistantBlock[], options?: protocolSteps.GroupStepsOptions): string[] => {
    let i = 0
    return groupConsecutiveSteps(blocks, options).map((g) => {
      const n = g.kind === 'single' ? 1 : g.blocks.length
      const span = n === 1 ? `${g.kind}:${i}` : `${g.kind}:${i}-${i + n - 1}`
      i += n
      return span
    })
  }

  it('SG-01：落定的 next 独立成 single；夹在步骤中间时将前后切分为独立步骤组', () => {
    const blocks: AssistantBlock[] = [
      { type: 'thinking', text: 'plan' },
      ok('r1', 'read'),
      ok('e1', 'edit'),
      settledNext('n1'),
      ok('r2', 'read'),
      ok('g2', 'grep')
    ]
    const groups = groupConsecutiveSteps(blocks)
    expect(spans(blocks)).toEqual(['stepGroup:0-2', 'single:3', 'stepGroup:4-5'])
    expect(groups[1]).toEqual({ kind: 'single', key: 'n1', block: blocks[3] })
  })

  it('SG-02：连续两个落定的 next（含空串 result: ""）各自独立成 single，不互相合并', () => {
    const blocks: AssistantBlock[] = [
      settledNext('n1'),
      settledNext('n2', { result: '', details: undefined })
    ]
    const groups = groupConsecutiveSteps(blocks)
    expect(spans(blocks)).toEqual(['single:0', 'single:1'])
    expect(groups.map((g) => g.key)).toEqual(['n1', 'n2'])
  })

  it('SG-03：任意 GroupStepsOptions 组合下，落定的 next 始终独立成 single', () => {
    const blocks: AssistantBlock[] = [ok('r1'), settledNext('n1'), ok('r2')]
    const optionMatrix: protocolSteps.GroupStepsOptions[] = [
      {},
      { keepRunningSeparate: true },
      { keepErrorsSeparate: true },
      { keepAskSeparate: true },
      { keepAnswersSeparate: true },
      {
        keepRunningSeparate: true,
        keepErrorsSeparate: true,
        keepAskSeparate: true,
        keepAnswersSeparate: true
      }
    ]
    for (const opts of optionMatrix) {
      expect(spans(blocks, opts)).toEqual(['single:0', 'single:1', 'single:2'])
    }
  })

  it('SG-04：未落定 / 出错 / 跳过 / 同批重复的 next 照常归入步骤组，并遵守 keepRunningSeparate / keepErrorsSeparate', () => {
    const runningNext: AssistantToolBlock = {
      type: 'tool',
      toolCallId: 'n-run',
      toolName: 'next',
      args: { report: 'in progress', entries: [] }
    }
    const errorNext: AssistantToolBlock = {
      type: 'tool',
      toolCallId: 'n-err',
      toolName: 'next',
      args: { report: 'bad' },
      result: 'schema error',
      isError: true
    }
    const skippedNext: AssistantToolBlock = {
      type: 'tool',
      toolCallId: 'n-skip',
      toolName: 'next',
      args: { report: 'skip', entries: [] },
      skipped: true
    }
    const dupNext: AssistantToolBlock = {
      type: 'tool',
      toolCallId: 'n-dup',
      toolName: 'next',
      args: { report: 'dup', entries: [] },
      result: 'Result already recorded in this turn.'
    }

    const blocks: AssistantBlock[] = [
      ok('r1'),
      runningNext,
      errorNext,
      skippedNext,
      dupNext,
      ok('r2')
    ]
    // 默认全部折叠成一个步骤组
    expect(spans(blocks)).toEqual(['stepGroup:0-5'])

    // keepRunningSeparate=true：仅 runningNext（result === undefined && !skipped）独立拆出
    expect(spans(blocks, { keepRunningSeparate: true })).toEqual([
      'single:0',
      'single:1',
      'stepGroup:2-5'
    ])

    // keepErrorsSeparate=true：仅 errorNext（isError === true）独立拆出
    expect(spans(blocks, { keepErrorsSeparate: true })).toEqual([
      'stepGroup:0-1',
      'single:2',
      'stepGroup:3-5'
    ])

    // skippedNext 与 dupNext 在两个选项同时开启时仍并入步骤组
    expect(
      spans([ok('r1'), skippedNext, dupNext], {
        keepRunningSeparate: true,
        keepErrorsSeparate: true
      })
    ).toEqual(['stepGroup:0-2'])
  })
})
