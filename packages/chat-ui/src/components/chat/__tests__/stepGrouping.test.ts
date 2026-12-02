/**
 * `stepGrouping` —— 过程区的四段纯逻辑，各自钉住：
 *
 *  - **相邻步骤合并**（`groupConsecutiveSteps`）：思考与「已成功落定」的工具调用（不限同名）
 *    并成一行；运行中 / 出错 / 中间文本都把一段切开；键与顺序是渲染层 key 的依据；
 *  - **同工具判定**（`uniformToolName`）：一段全是同一个工具时合并行保持从前的形态；
 *  - **归纳**（`summarizeSteps`）：按标签聚合计数，首次出现顺序排列；
 *  - **一行文本**（`formatStepSequence`）：`×` 与 ` · ` 两个字符钉死，超长按字符截断；
 *  - **摆给用户看的图**（`show_image`，docs/show-image-design.md §5）：落定的调用不是过程步骤，像中间文本一样切开一段、
 *    永不进步骤组，计数徽章不数它（SG-SI-1…SG-SI-4）；
 *  - **人答过的调用**（`ask` 与 details 带 `shuvixAnswers` 的调用）：记录要留在对话里，并进合并行就看不见了（SG-A 系列）。
 *
 * 标签由调用方给（工具显示名 / i18n 文案），这里用静态字符串，不牵扯 store 与 i18n。
 */
import { describe, it, expect, vi } from 'vitest'
import type { AssistantBlock, AssistantToolBlock } from '@shuvix/chat-protocol/types/chatMessage'
import {
  formatStepSequence,
  groupConsecutiveSteps,
  isLiveThinkingGenerating,
  liveToolMetaOf,
  makeLiveThinkingBlock,
  makeLiveToolBlock,
  summarizeSteps,
  uniformToolName,
  type BlockGroup,
  type StepBlock,
  type StepSequenceItem
} from '../stepGrouping'

/**
 * 工具块：不传 result 即「仍在执行」（契约：未回填 = running）；
 * `result` 有值即已落定，`isError` 标出错。
 */
function tool(
  id: string,
  name: string,
  opts: { result?: string; isError?: boolean } = {}
): AssistantToolBlock {
  return {
    type: 'tool',
    toolCallId: id,
    toolName: name,
    ...(opts.result !== undefined ? { result: opts.result } : {}),
    ...(opts.isError ? { isError: true } : {})
  }
}

function thinking(text: string): Extract<AssistantBlock, { type: 'thinking' }> {
  return { type: 'thinking', text }
}

function text(text: string): AssistantBlock {
  return { type: 'text', text }
}

/** 分组结果摊平回块序列（顺序不丢的判据） */
const flatten = (groups: BlockGroup[]): AssistantBlock[] =>
  groups.flatMap((g) => (g.kind === 'stepGroup' ? g.blocks : [g.block]))

describe('groupConsecutiveSteps —— 相邻步骤合并', () => {
  it('G-1 两次相邻同名成功调用 → 一个 stepGroup：key 取首个 toolCallId，blocks 保序', () => {
    // 回归：合并行的 key 若取末个 id，第二次调用落定那一瞬 key 会变，行被重挂载
    const a = tool('a', 'read', { result: 'A' })
    const b = tool('b', 'read', { result: 'B' })
    expect(groupConsecutiveSteps([a, b])).toEqual([{ kind: 'stepGroup', key: 'a', blocks: [a, b] }])
  })

  it('G-2 键：段首是思考时取 `thinking-${原始下标}`；落定的单个工具取 toolCallId；文本取 `text-${原始下标}`', () => {
    // 回归：非工具块若按分组后的序号编键，前面的合并会让后面所有块的 key 平移
    const blocks = [thinking('t'), tool('a', 'read', { result: 'A' }), text('x')]
    const groups = groupConsecutiveSteps(blocks)
    expect(groups.map((g) => g.kind)).toEqual(['stepGroup', 'single'])
    expect(groups.map((g) => g.key)).toEqual(['thinking-0', 'text-2'])
    expect(
      groupConsecutiveSteps([text('x'), tool('a', 'read', { result: 'A' })]).map((g) => g.key)
    ).toEqual(['text-0', 'a'])
  })

  it('G-3 未落定（result undefined）的调用默认直接并入步骤组（keepRunningSeparate 时切开并保持 single）', () => {
    const blocks = [
      tool('a', 'read', { result: 'A' }),
      tool('b', 'read'),
      tool('c', 'read', { result: 'C' })
    ]
    const merged = groupConsecutiveSteps(blocks)
    expect(merged.map((g) => g.kind)).toEqual(['stepGroup'])
    expect(merged.map((g) => g.key)).toEqual(['a'])

    const separate = groupConsecutiveSteps(blocks, { keepRunningSeparate: true })
    expect(separate.map((g) => g.kind)).toEqual(['single', 'single', 'single'])
    expect(separate.map((g) => g.key)).toEqual(['a', 'b', 'c'])
  })

  it('G-4 已落定的出错调用一律并入合并组（所有工具一视同仁）；异名调用**会**合并（同名不再是条件）', () => {
    // 所有工具出错均不拆组，并入同一 stepGroup（行尾以错误角标提示、展开态标红）
    const withActionError = groupConsecutiveSteps([
      tool('a', 'read', { result: 'A' }),
      tool('b', 'bash', { result: 'exit 1', isError: true }),
      tool('c', 'read', { result: 'C' })
    ])
    expect(withActionError).toHaveLength(1)
    expect(withActionError[0]).toMatchObject({ kind: 'stepGroup', key: 'a' })

    const withReadError = groupConsecutiveSteps([
      tool('a', 'read', { result: 'A' }),
      tool('b', 'read', { result: 'File not found.', isError: true }),
      tool('c', 'read', { result: 'C' })
    ])
    expect(withReadError).toHaveLength(1)
    expect(withReadError[0]).toMatchObject({ kind: 'stepGroup', key: 'a' })

    // 这是从「相邻同名合并」推广出来的地方：read / grep / read 并成一段
    const mixedNames = groupConsecutiveSteps([
      tool('a', 'read', { result: 'A' }),
      tool('b', 'grep', { result: 'B' }),
      tool('c', 'read', { result: 'C' })
    ])
    expect(mixedNames).toHaveLength(1)
    expect(mixedNames[0]).toMatchObject({ kind: 'stepGroup', key: 'a' })
    expect(flatten(mixedNames).map((b) => (b.type === 'tool' ? b.toolCallId : b.type))).toEqual([
      'a',
      'b',
      'c'
    ])
  })

  it('G-5 思考并进段里；中间文本切开一段：文本前后各自成组', () => {
    // 用户的要求本身：文本是模型对人说的话，不是步骤；它前面的思考 + 调用与后面的调用各折一行
    const blocks: AssistantBlock[] = [
      thinking('t'),
      tool('a', 'read', { result: 'A' }),
      tool('b', 'write', { result: 'B' }),
      text('mid'),
      tool('c', 'read', { result: 'C' }),
      tool('d', 'edit', { result: 'D' })
    ]
    const groups = groupConsecutiveSteps(blocks)
    expect(groups.map((g) => g.kind)).toEqual(['stepGroup', 'single', 'stepGroup'])
    expect(groups.map((g) => g.key)).toEqual(['thinking-0', 'text-3', 'c'])
    expect(groups[0].kind === 'stepGroup' && groups[0].blocks.length).toBe(3)
    expect(groups[2].kind === 'stepGroup' && groups[2].blocks.length).toBe(2)
    expect(flatten(groups)).toEqual(blocks)
  })

  it('G-6 单个落定步骤不成组（一行并成一行只多一枚徽章）；空输入回空', () => {
    expect(groupConsecutiveSteps([])).toEqual([])
    expect(groupConsecutiveSteps([thinking('t')]).map((g) => g.kind)).toEqual(['single'])
    expect(groupConsecutiveSteps([tool('a', 'read', { result: 'A' })]).map((g) => g.kind)).toEqual([
      'single'
    ])
    // 被文本隔开的两个单步各自还是单步
    expect(
      groupConsecutiveSteps([thinking('t'), text('x'), tool('a', 'read', { result: 'A' })]).map(
        (g) => g.kind
      )
    ).toEqual(['single', 'single', 'single'])
  })

  it('G-7 result 为空串算已落定、可合并（契约：只有 undefined 才是运行中，不按真值判）', () => {
    // 回归：只交回图片的工具投影出的 result 是空串，按真值判会让它永远「运行中」且永不合并
    const groups = groupConsecutiveSteps([
      tool('a', 'read', { result: '' }),
      tool('b', 'read', { result: 'B' })
    ])
    expect(groups.map((g) => g.kind)).toEqual(['stepGroup'])
  })
})

describe('uniformToolName —— 一段是否全是同一个工具', () => {
  it('U-1 全是同一个工具 → 该工具名（合并行保持从前的图标 + 工具名形态）', () => {
    expect(
      uniformToolName([tool('a', 'read', { result: 'A' }), tool('b', 'read', { result: 'B' })])
    ).toBe('read')
  })

  it('U-2 混着不同工具 → null', () => {
    expect(
      uniformToolName([tool('a', 'read', { result: 'A' }), tool('b', 'grep', { result: 'B' })])
    ).toBeNull()
  })

  it('U-3 混着思考 → null（哪怕工具都同名）', () => {
    const blocks: StepBlock[] = [
      thinking('t'),
      tool('a', 'read', { result: 'A' }),
      tool('b', 'read', { result: 'B' })
    ]
    expect(uniformToolName(blocks)).toBeNull()
  })

  it('U-4 空段 → null', () => {
    expect(uniformToolName([])).toBeNull()
  })
})

describe('summarizeSteps —— 每种步骤各几次', () => {
  const labelOf = (b: StepBlock): string => (b.type === 'tool' ? b.toolName : b.type)

  it('S-1 空输入 → []', () => {
    expect(summarizeSteps([], labelOf)).toEqual([])
  })

  it('S-2 各不相同的标签按出现顺序排列；labelOf 对每块按序恰调一次；不改写输入', () => {
    const blocks: StepBlock[] = [
      thinking('t'),
      tool('a', 'read', { result: 'A' }),
      tool('b', 'grep', { result: 'B' })
    ]
    const snapshot = JSON.parse(JSON.stringify(blocks)) as StepBlock[]
    const spy = vi.fn(labelOf)

    expect(summarizeSteps(blocks, spy)).toEqual([
      { label: 'thinking', count: 1 },
      { label: 'read', count: 1 },
      { label: 'grep', count: 1 }
    ])
    expect(spy).toHaveBeenCalledTimes(3)
    expect(spy.mock.calls.map((c) => c[0])).toEqual(blocks)
    expect(blocks).toEqual(snapshot)
  })

  it('S-3 同标签不论是否相邻都归到一项，位置取首次出现处', () => {
    // 回归：按相邻去重的话，「思考 → 调用 → 思考 → 调用」交替的过程会吐出一串重复标签
    expect(
      summarizeSteps(
        [
          tool('a', 'read', { result: 'A' }),
          tool('b', 'read', { result: 'B' }),
          tool('c', 'read', { result: 'C' }),
          tool('d', 'grep', { result: 'D' }),
          tool('e', 'read', { result: 'E' })
        ],
        labelOf
      )
    ).toEqual([
      { label: 'read', count: 4 },
      { label: 'grep', count: 1 }
    ])
    // 交替的思考与调用：两项而不是五项
    expect(
      summarizeSteps(
        [
          thinking('t1'),
          tool('a', 'bash', { result: 'A' }),
          thinking('t2'),
          tool('b', 'bash', { result: 'B' }),
          thinking('t3')
        ],
        labelOf
      )
    ).toEqual([
      { label: 'thinking', count: 3 },
      { label: 'bash', count: 2 }
    ])
  })

  it('S-4 归并按标签字符串判：两个异名工具映到同一标签就归到一项；两个思考也归到一项', () => {
    // 归纳只认标签 —— 显示名相同的两个工具在摘要里就是同一种步骤
    expect(
      summarizeSteps(
        [tool('a', 'read', { result: 'A' }), tool('b', 'ls', { result: 'B' })],
        () => '文件'
      )
    ).toEqual([{ label: '文件', count: 2 }])
    expect(summarizeSteps([thinking('t1'), thinking('t2')], labelOf)).toEqual([
      { label: 'thinking', count: 2 }
    ])
  })
})

describe('formatStepSequence —— 步骤摘要 → 一行文本', () => {
  const step = (label: string, count = 1): StepSequenceItem => ({ label, count })

  it('F-1 空序列 → 空串', () => {
    expect(formatStepSequence([])).toBe('')
  })

  it('F-2 计数大于 1 才带 ×N，项间用「 · 」连接：思考 · 阅读 ×3 · 搜索内容', () => {
    // 钉死两个字符：`×`（U+00D7，不是字母 x）与 ` · `（空格 U+00B7 空格）
    expect(formatStepSequence([step('思考'), step('阅读', 3), step('搜索内容')])).toBe(
      '思考 · 阅读 ×3 · 搜索内容'
    )
    expect(formatStepSequence([step('阅读', 3)])).toContain('×')
    expect(formatStepSequence([step('a'), step('b')])).toBe('a · b')
  })

  it('F-3 缺省上限 60 的边界：恰 60 字符原样；61 字符切到 57 + 「...」', () => {
    const sixty = 'x'.repeat(60)
    expect(formatStepSequence([step(sixty)])).toBe(sixty)

    const sixtyOne = 'y'.repeat(61)
    const clipped = formatStepSequence([step(sixtyOne)])
    expect(clipped).toBe('y'.repeat(57) + '...')
    expect(clipped).toHaveLength(60)
  })

  it('F-4 上限作用在拼接后的整串上，且 maxLen 参数生效', () => {
    // 'aaaa · bbbb' 共 11 字符，maxLen=10 → 切到 7 字符 'aaaa · ' 再补 '...'
    expect(formatStepSequence([step('aaaa'), step('bbbb')], 10)).toBe('aaaa · ...')
    // 单项没超、整串才超 —— 截的是整串
    expect(formatStepSequence([step('aaaa'), step('bbbb')], 11)).toBe('aaaa · bbbb')
  })
})

describe('摆给用户看的图（show_image）不进步骤组', () => {
  const shown = (id: string, result = 'Shown 1 image to the user'): AssistantToolBlock =>
    tool(id, 'show_image', { result })
  const kinds = (groups: BlockGroup[]): string[] => groups.map((g) => g.kind)

  it('SG-SI-1 [read✓, read✓, show_image✓, read✓, read✓] → stepGroup 0–1、单个 2、stepGroup 3–4', () => {
    const blocks = [
      tool('a', 'read', { result: 'A' }),
      tool('b', 'read', { result: 'B' }),
      shown('s'),
      tool('c', 'read', { result: 'C' }),
      tool('d', 'read', { result: 'D' })
    ]
    const groups = groupConsecutiveSteps(blocks)
    expect(kinds(groups)).toEqual(['stepGroup', 'single', 'stepGroup'])
    expect(groups.map((g) => g.key)).toEqual(['a', 's', 'c'])
    expect(groups[0].kind === 'stepGroup' && groups[0].blocks).toEqual([blocks[0], blocks[1]])
    expect(groups[1]).toEqual({ kind: 'single', key: 's', block: blocks[2] })
    expect(groups[2].kind === 'stepGroup' && groups[2].blocks).toEqual([blocks[3], blocks[4]])
    expect(flatten(groups)).toEqual(blocks)
  })

  it('SG-SI-2 result 为空串的 show_image 照样切开一段、永不在步骤组里', () => {
    // 空串 = 已落定（契约只认 undefined 为运行中）；它也不能因此被当成「普通的已完成调用」并进去
    const groups = groupConsecutiveSteps([
      tool('a', 'read', { result: 'A' }),
      shown('s', ''),
      tool('b', 'grep', { result: 'B' }),
      tool('c', 'read', { result: 'C' })
    ])
    expect(kinds(groups)).toEqual(['single', 'single', 'stepGroup'])
    for (const g of groups) {
      if (g.kind === 'stepGroup') {
        expect(g.blocks.some((b) => b.type === 'tool' && b.toolName === 'show_image')).toBe(false)
      }
    }
    // 两个相邻的 show_image 也不并成一组
    expect(kinds(groupConsecutiveSteps([shown('s1'), shown('s2')]))).toEqual(['single', 'single'])
  })

  it('SG-SI-3 [thinking, show_image✓, thinking] → 三个单个；执行中的 show_image 默认并入组（keepRunningSeparate 时单行），失败的 show_image 照普通失败工具并入步骤组', () => {
    expect(kinds(groupConsecutiveSteps([thinking('t1'), shown('s'), thinking('t2')]))).toEqual([
      'single',
      'single',
      'single'
    ])
    const running = tool('s', 'show_image')
    const runningBlocks = [
      tool('a', 'read', { result: 'A' }),
      running,
      tool('c', 'read', { result: 'C' })
    ]
    expect(kinds(groupConsecutiveSteps(runningBlocks))).toEqual(['stepGroup'])
    const separateGroups = groupConsecutiveSteps(runningBlocks, { keepRunningSeparate: true })
    expect(kinds(separateGroups)).toEqual(['single', 'single', 'single'])
    expect(separateGroups[1]).toEqual({ kind: 'single', key: 's', block: running })

    const failed = tool('s', 'show_image', {
      result: 'images[0].path: no such file',
      isError: true
    })
    const failedGroups = groupConsecutiveSteps([
      tool('a', 'read', { result: 'A' }),
      failed,
      tool('c', 'read', { result: 'C' })
    ])
    expect(kinds(failedGroups)).toEqual(['stepGroup'])
  })

  it('SG-SI-4 按分组归纳的计数（徽章）从不数 show_image', () => {
    const labelOf = (b: StepBlock): string => (b.type === 'tool' ? b.toolName : b.type)
    const groups = groupConsecutiveSteps([
      thinking('t'),
      tool('a', 'read', { result: 'A' }),
      shown('s1'),
      tool('b', 'read', { result: 'B' }),
      tool('c', 'grep', { result: 'C' }),
      shown('s2', ''),
      tool('d', 'read', { result: 'D' })
    ])
    const summaries = groups
      .filter((g): g is Extract<BlockGroup, { kind: 'stepGroup' }> => g.kind === 'stepGroup')
      .map((g) => summarizeSteps(g.blocks, labelOf))
    expect(summaries).toEqual([
      [
        { label: 'thinking', count: 1 },
        { label: 'read', count: 1 }
      ],
      [
        { label: 'read', count: 1 },
        { label: 'grep', count: 1 }
      ]
    ])
    for (const summary of summaries) {
      expect(summary.some((item) => item.label === 'show_image')).toBe(false)
      expect(formatStepSequence(summary)).not.toContain('show_image')
    }
    expect(summaries.map((s) => formatStepSequence(s))).toEqual(['thinking · read', 'read · grep'])
  })
})

describe('groupConsecutiveSteps —— 人答过的调用留在对话里', () => {
  const read = (id: string, details?: unknown): AssistantToolBlock => ({
    ...tool(id, 'read', { result: 'ok' }),
    ...(details === undefined ? {} : { details: details as AssistantToolBlock['details'] })
  })
  const askDone = (id: string, over: Partial<AssistantToolBlock> = {}): AssistantToolBlock => ({
    ...tool(id, 'ask', { result: 'User selected: A' }),
    details: { type: 'ask', question: 'q', selections: ['A'] },
    ...over
  })
  const answered = (id: string): AssistantToolBlock =>
    read(id, { shuvixAnswers: [{ outcome: 'allowed' }] })
  const shape = (blocks: AssistantBlock[]): string[] =>
    groupConsecutiveSteps(blocks).map((g) =>
      g.kind === 'single' ? 'single' : `group:${g.blocks.length}`
    )

  it('SG-A1 [read, 答完的 ask, read]：答完的 ask 可随相邻工具折叠成一组（keepAskSeparate 时仍拆三段）', () => {
    expect(shape([read('1'), askDone('2'), read('3')])).toEqual(['group:3'])
    expect(
      groupConsecutiveSteps([read('1'), askDone('2'), read('3')], { keepAskSeparate: true }).map(
        (g) => (g.kind === 'single' ? 'single' : `group:${g.blocks.length}`)
      )
    ).toEqual(['single', 'single', 'single'])
  })

  it('SG-A2 [read, 人批过的 read, read]：默认随相邻工具折叠成一组（keepAnswersSeparate 时仍拆三段）', () => {
    expect(shape([read('1'), answered('2'), read('3')])).toEqual(['group:3'])
    expect(
      groupConsecutiveSteps([read('1'), answered('2'), read('3')], {
        keepAnswersSeparate: true
      }).map((g) => (g.kind === 'single' ? 'single' : `group:${g.blocks.length}`))
    ).toEqual(['single', 'single', 'single'])
  })

  it('SG-A3 [read, read, 人批过的, read, read]：默认合并成整组（keepAnswersSeparate 时为组、单行、组）', () => {
    expect(shape([read('1'), read('2'), answered('3'), read('4'), read('5')])).toEqual(['group:5'])
    expect(
      groupConsecutiveSteps([read('1'), read('2'), answered('3'), read('4'), read('5')], {
        keepAnswersSeparate: true
      }).map((g) => (g.kind === 'single' ? 'single' : `group:${g.blocks.length}`))
    ).toEqual(['group:2', 'single', 'group:2'])
  })

  it.each([
    ['结局名不认识', { shuvixAnswers: [{ outcome: 'x' }] }],
    ['键是字符串', { shuvixAnswers: 'y' }],
    ['空数组', { shuvixAnswers: [] }]
  ])('SG-A4 %s 不算人答过：照样能合并', (_label, details) => {
    expect(shape([read('1', details), read('2')])).toEqual(['group:2'])
  })

  it('SG-A5 只有「已审查」标记、没有回答：照样能合并（审查放行不是人答的）', () => {
    const reviewed = read('1', { shuvixReview: { risk: 'low', summary: 's' } })
    expect(shape([reviewed, read('2')])).toEqual(['group:2'])
  })

  it('SG-A6 [思考, ask, 思考]：答完的 ask 与两侧思考折叠成一组', () => {
    expect(shape([thinking('a'), askDone('2'), thinking('b')])).toEqual(['group:3'])
  })

  it('SG-A7 ask 没选 / 结果为空串：也视为已完成，可折叠进组', () => {
    const none = askDone('2', { details: { type: 'ask', question: 'q', selections: [] } })
    const emptyResult = askDone('3', { result: '' })
    expect(shape([read('1'), none, read('4')])).toEqual(['group:3'])
    expect(shape([read('1'), emptyResult, read('4')])).toEqual(['group:3'])
  })

  it('SG-A8 ask 还在等（result undefined）：默认留在步骤组内，keepRunningSeparate 时单行', () => {
    const waiting = tool('2', 'ask')
    expect(shape([read('1'), waiting, read('3')])).toEqual(['group:3'])
    expect(
      groupConsecutiveSteps([read('1'), waiting, read('3')], { keepRunningSeparate: true }).map(
        (g) => (g.kind === 'single' ? 'single' : `group:${g.blocks.length}`)
      )
    ).toEqual(['single', 'single', 'single'])
  })
})

describe('groupConsecutiveSteps —— 所有工具失败均不拆组（SG-E1…SG-E4）', () => {
  it.each([
    'read',
    'ls',
    'grep',
    'glob',
    'doc_read',
    'knowledge',
    'web_search',
    'tool_search',
    'bash',
    'powershell',
    'write',
    'edit',
    'delete',
    'move',
    'git',
    'session',
    'update_plan',
    'artifact',
    'widget',
    'agent',
    'mcp__browser__click'
  ])('SG-E1 工具 %s 已落定失败不拆组：[read✓, %s✗, read✓] 合并为单个 stepGroup', (name) => {
    const a = tool('a', 'read', { result: 'A' })
    const b = tool('b', name, { result: 'err', isError: true })
    const c = tool('c', 'read', { result: 'C' })
    const groups = groupConsecutiveSteps([a, b, c])
    expect(groups).toEqual([{ kind: 'stepGroup', key: 'a', blocks: [a, b, c] }])
  })

  it('SG-E3 全失败与混合思考：全失败合并、单条失败保持 single、思考+失败合并、空串结果失败合并', () => {
    const rErr = tool('r', 'read', { result: 'not found', isError: true })
    const gErr = tool('g', 'bash', { result: 'exit 1', isError: true })
    expect(groupConsecutiveSteps([rErr, gErr])).toEqual([
      { kind: 'stepGroup', key: 'r', blocks: [rErr, gErr] }
    ])

    expect(groupConsecutiveSteps([rErr])).toEqual([{ kind: 'single', key: 'r', block: rErr }])

    const t = thinking('checking path')
    expect(groupConsecutiveSteps([t, rErr])).toEqual([
      { kind: 'stepGroup', key: 'thinking-0', blocks: [t, rErr] }
    ])

    const emptyErr = tool('e', 'read', { result: '', isError: true })
    const ok = tool('ok', 'read', { result: 'content' })
    expect(groupConsecutiveSteps([emptyErr, ok])).toEqual([
      { kind: 'stepGroup', key: 'e', blocks: [emptyErr, ok] }
    ])
  })

  it('SG-E4 既有切段规则优先级高于失败合并：运行中、带人工回答、keepAskSeparate 下的 ask 均拆组', () => {
    const before = tool('a', 'read', { result: 'A' })
    const after = tool('c', 'read', { result: 'C' })

    // 运行中（result undefined）默认并入步骤组；keepRunningSeparate: true 时即使标了 isError 也保持 single
    const runningErr = tool('b1', 'read', { isError: true })
    expect(groupConsecutiveSteps([before, runningErr, after]).map((g) => g.kind)).toEqual([
      'stepGroup'
    ])
    expect(
      groupConsecutiveSteps([before, runningErr, after], { keepRunningSeparate: true }).map(
        (g) => g.kind
      )
    ).toEqual(['single', 'single', 'single'])

    // 带人工回答（如审批拒绝）默认合并，keepAnswersSeparate: true 时即使失败也保持 single
    const deniedRead: AssistantToolBlock = {
      ...tool('b2', 'read', { result: 'denied', isError: true }),
      details: {
        shuvixAnswers: [{ outcome: 'denied' }]
      } as unknown as AssistantToolBlock['details']
    }
    expect(groupConsecutiveSteps([before, deniedRead, after]).map((g) => g.kind)).toEqual([
      'stepGroup'
    ])
    expect(
      groupConsecutiveSteps([before, deniedRead, after], { keepAnswersSeparate: true }).map(
        (g) => g.kind
      )
    ).toEqual(['single', 'single', 'single'])

    // keepAskSeparate: true 时 ask 失败仍拆组
    const failedAsk = tool('b3', 'ask', { result: 'err', isError: true })
    expect(
      groupConsecutiveSteps([before, failedAsk, after], { keepAskSeparate: true }).map(
        (g) => g.kind
      )
    ).toEqual(['single', 'single', 'single'])
  })
})

describe('groupConsecutiveSteps —— keepErrorsSeparate 选项（SG-KE-1…SG-KE-4）', () => {
  it.each(['read', 'bash', 'update_plan', 'mcp__browser__click', 'show_image'])(
    'SG-KE-1 keepErrorsSeparate: true 时，%s 已落定失败切开前后分组并保持 single',
    (name) => {
      const a = tool('a', 'read', { result: 'A' })
      const b = tool('b', 'read', { result: 'B' })
      const err = tool('err', name, { result: 'failed', isError: true })
      const c = tool('c', 'read', { result: 'C' })
      const d = tool('d', 'read', { result: 'D' })
      const groups = groupConsecutiveSteps([a, b, err, c, d], { keepErrorsSeparate: true })
      expect(groups).toEqual([
        { kind: 'stepGroup', key: 'a', blocks: [a, b] },
        { kind: 'single', key: 'err', block: err },
        { kind: 'stepGroup', key: 'c', blocks: [c, d] }
      ])
    }
  )

  it('SG-KE-2 keepErrorsSeparate: false 显式传参与缺省行为一致：失败工具并入相邻 stepGroup', () => {
    const a = tool('a', 'read', { result: 'A' })
    const bashErr = tool('b', 'bash', { result: 'exit 1', isError: true })
    const readErr = tool('c', 'read', { result: 'not found', isError: true })
    const d = tool('d', 'read', { result: 'D' })

    const explicitFalse = groupConsecutiveSteps([a, bashErr, readErr, d], {
      keepErrorsSeparate: false
    })
    const defaultGroups = groupConsecutiveSteps([a, bashErr, readErr, d])

    expect(explicitFalse).toEqual([
      { kind: 'stepGroup', key: 'a', blocks: [a, bashErr, readErr, d] }
    ])
    expect(explicitFalse).toEqual(defaultGroups)
  })

  it('SG-KE-3 keepErrorsSeparate: true 边界：连续失败各自 single、思考夹失败拆三段、空串结果失败仍 single', () => {
    const readErr = tool('r', 'read', { result: 'enoent', isError: true })
    const bashErr = tool('b', 'bash', { result: 'exit 1', isError: true })
    expect(groupConsecutiveSteps([readErr, bashErr], { keepErrorsSeparate: true })).toEqual([
      { kind: 'single', key: 'r', block: readErr },
      { kind: 'single', key: 'b', block: bashErr }
    ])

    const t1 = thinking('t1')
    const t2 = thinking('t2')
    expect(groupConsecutiveSteps([t1, readErr, t2], { keepErrorsSeparate: true })).toEqual([
      { kind: 'single', key: 'thinking-0', block: t1 },
      { kind: 'single', key: 'r', block: readErr },
      { kind: 'single', key: 'thinking-2', block: t2 }
    ])

    const emptyErr = tool('e', 'read', { result: '', isError: true })
    const ok1 = tool('ok1', 'read', { result: '1' })
    const ok2 = tool('ok2', 'read', { result: '2' })
    expect(groupConsecutiveSteps([ok1, emptyErr, ok2], { keepErrorsSeparate: true })).toEqual([
      { kind: 'single', key: 'ok1', block: ok1 },
      { kind: 'single', key: 'e', block: emptyErr },
      { kind: 'single', key: 'ok2', block: ok2 }
    ])
  })

  it('SG-KE-4 keepErrorsSeparate: true 不误伤成功步骤，且与 keepAskSeparate: true 组合生效', () => {
    const t = thinking('plan')
    const ok1 = tool('ok1', 'read', { result: 'A' })
    const askDone: AssistantToolBlock = {
      ...tool('ask1', 'ask', { result: 'User selected: yes' }),
      details: { type: 'ask', question: 'proceed?', selections: ['yes'] }
    }
    const ok2 = tool('ok2', 'read', { result: 'B' })
    const failed = tool('err1', 'bash', { result: 'exit 1', isError: true })
    const ok3 = tool('ok3', 'read', { result: 'C' })

    // 仅 keepErrorsSeparate: true：思考 + 成功 read + ask✓ + 成功 read 成组，失败工具单独拆开
    const onlyKeepErrors = groupConsecutiveSteps([t, ok1, askDone, ok2, failed, ok3], {
      keepErrorsSeparate: true
    })
    expect(onlyKeepErrors).toEqual([
      { kind: 'stepGroup', key: 'thinking-0', blocks: [t, ok1, askDone, ok2] },
      { kind: 'single', key: 'err1', block: failed },
      { kind: 'single', key: 'ok3', block: ok3 }
    ])

    // keepErrorsSeparate: true + keepAskSeparate: true：成功思考+read 成组，ask✓ 与失败工具各自拆开
    const both = groupConsecutiveSteps([t, ok1, askDone, ok2, failed, ok3], {
      keepErrorsSeparate: true,
      keepAskSeparate: true
    })
    expect(both).toEqual([
      { kind: 'stepGroup', key: 'thinking-0', blocks: [t, ok1] },
      { kind: 'single', key: 'ask1', block: askDone },
      { kind: 'single', key: 'ok2', block: ok2 },
      { kind: 'single', key: 'err1', block: failed },
      { kind: 'single', key: 'ok3', block: ok3 }
    ])
  })
})

describe('groupConsecutiveSteps —— 带人工审批决定工具折叠与 keepAnswersSeparate（TA-G-01…TA-G-02）', () => {
  const answeredTool = (
    id: string,
    opts: { result?: string; isError?: boolean; outcome?: 'allowed' | 'denied' } = {}
  ): AssistantToolBlock => ({
    ...tool(id, 'bash', {
      result: 'result' in opts ? opts.result : 'ok',
      isError: opts.isError
    }),
    details: {
      shuvixAnswers: [{ outcome: opts.outcome ?? 'allowed' }]
    } as unknown as AssistantToolBlock['details']
  })

  it('TA-G-01 [thinking, answeredTool, thinking] 与 [thinking, answeredTool, read] 默认合组，keepAnswersSeparate 时拆分', () => {
    const t1 = thinking('plan')
    const ans1 = answeredTool('ans-1')
    const t2 = thinking('reflect')
    const r1 = tool('r-1', 'read', { result: 'content' })

    expect(groupConsecutiveSteps([t1, ans1, t2])).toEqual([
      { kind: 'stepGroup', key: 'thinking-0', blocks: [t1, ans1, t2] }
    ])
    expect(groupConsecutiveSteps([t1, ans1, t2], { keepAnswersSeparate: true })).toEqual([
      { kind: 'single', key: 'thinking-0', block: t1 },
      { kind: 'single', key: 'ans-1', block: ans1 },
      { kind: 'single', key: 'thinking-2', block: t2 }
    ])

    expect(groupConsecutiveSteps([t1, ans1, r1])).toEqual([
      { kind: 'stepGroup', key: 'thinking-0', blocks: [t1, ans1, r1] }
    ])
    expect(groupConsecutiveSteps([t1, ans1, r1], { keepAnswersSeparate: true })).toEqual([
      { kind: 'single', key: 'thinking-0', block: t1 },
      { kind: 'single', key: 'ans-1', block: ans1 },
      { kind: 'single', key: 'r-1', block: r1 }
    ])
  })

  it('TA-G-02 keepAnswersSeparate 选项边界、畸形 details 不误拆、多选项组合互不串扰及运行中工具保持 single', () => {
    const r1 = tool('r1', 'read', { result: 'A' })
    const ans = answeredTool('ans-2')
    const r2 = tool('r2', 'read', { result: 'B' })

    // keepAnswersSeparate: false 与缺省等价
    expect(groupConsecutiveSteps([r1, ans, r2], { keepAnswersSeparate: false })).toEqual(
      groupConsecutiveSteps([r1, ans, r2])
    )

    // keepAnswersSeparate: true 时，空数组 / 畸形 shuvixAnswers 不误拆
    for (const malformed of [
      { shuvixAnswers: [] },
      { shuvixAnswers: 'allowed' },
      { shuvixAnswers: [{ outcome: 'unknown' }] }
    ]) {
      const badTool: AssistantToolBlock = {
        ...tool('bad', 'read', { result: 'ok' }),
        details: malformed as unknown as AssistantToolBlock['details']
      }
      expect(groupConsecutiveSteps([r1, badTool, r2], { keepAnswersSeparate: true })).toEqual([
        { kind: 'stepGroup', key: 'r1', blocks: [r1, badTool, r2] }
      ])
    }

    // 与 keepAskSeparate / keepErrorsSeparate 组合互不串扰
    const askDone: AssistantToolBlock = {
      ...tool('ask-2', 'ask', { result: 'User selected: A' }),
      details: { type: 'ask', question: 'q', selections: ['A'] }
    }
    const errTool = tool('err-2', 'bash', { result: 'exit 1', isError: true })
    const r3 = tool('r3', 'read', { result: 'C' })
    const seq: AssistantBlock[] = [r1, ans, askDone, errTool, r2, r3]

    // 仅 keepAnswersSeparate：仅 ans 拆开，askDone 与 errTool 随 r2/r3 合并
    expect(groupConsecutiveSteps(seq, { keepAnswersSeparate: true })).toEqual([
      { kind: 'single', key: 'r1', block: r1 },
      { kind: 'single', key: 'ans-2', block: ans },
      { kind: 'stepGroup', key: 'ask-2', blocks: [askDone, errTool, r2, r3] }
    ])

    // 三项全开：ans、askDone、errTool 各自拆开，[r2, r3] 仍合并
    expect(
      groupConsecutiveSteps(seq, {
        keepAnswersSeparate: true,
        keepAskSeparate: true,
        keepErrorsSeparate: true
      })
    ).toEqual([
      { kind: 'single', key: 'r1', block: r1 },
      { kind: 'single', key: 'ans-2', block: ans },
      { kind: 'single', key: 'ask-2', block: askDone },
      { kind: 'single', key: 'err-2', block: errTool },
      { kind: 'stepGroup', key: 'r2', blocks: [r2, r3] }
    ])

    // result === undefined 的运行中工具默认并入组，keepRunningSeparate 时保持 single
    const runningAnswered = answeredTool('run-ans', { result: undefined })
    expect(groupConsecutiveSteps([r1, runningAnswered, r2])).toEqual([
      { kind: 'stepGroup', key: 'r1', blocks: [r1, runningAnswered, r2] }
    ])
    expect(groupConsecutiveSteps([r1, runningAnswered, r2], { keepRunningSeparate: true })).toEqual(
      [
        { kind: 'single', key: 'r1', block: r1 },
        { kind: 'single', key: 'run-ans', block: runningAnswered },
        { kind: 'single', key: 'r2', block: r2 }
      ]
    )
  })
})

describe('groupConsecutiveSteps —— 运行中步骤合组与 keepRunningSeparate（SG-RUN-01…SG-RUN-02）', () => {
  it('SG-RUN-01 单步运行中保持 single，第 2 步起自动合为 stepGroup', () => {
    const run1 = tool('running1', 'bash')
    const run2 = tool('running2', 'read')
    const t = thinking('plan')
    const done = tool('done1', 'read', { result: 'ok' })

    expect(groupConsecutiveSteps([run1])).toEqual([
      { kind: 'single', key: 'running1', block: run1 }
    ])

    const twoRunning = groupConsecutiveSteps([run1, run2])
    expect(twoRunning.map((g) => g.kind)).toEqual(['stepGroup'])
    expect(twoRunning).toEqual([{ kind: 'stepGroup', key: 'running1', blocks: [run1, run2] }])

    const thinkingThenRunning = groupConsecutiveSteps([t, run1])
    expect(thinkingThenRunning.map((g) => g.kind)).toEqual(['stepGroup'])
    expect(thinkingThenRunning).toEqual([
      { kind: 'stepGroup', key: 'thinking-0', blocks: [t, run1] }
    ])

    const doneThenRunning = groupConsecutiveSteps([done, run1])
    expect(doneThenRunning.map((g) => g.kind)).toEqual(['stepGroup'])
    expect(doneThenRunning).toEqual([{ kind: 'stepGroup', key: 'done1', blocks: [done, run1] }])
  })

  it('SG-RUN-02 keepRunningSeparate 边界与多选项组合互不串扰', () => {
    const r1 = tool('r1', 'read', { result: 'A' })
    const running = tool('run1', 'bash')
    const r2 = tool('r2', 'read', { result: 'B' })

    // ① keepRunningSeparate: false 与缺省一致
    expect(groupConsecutiveSteps([r1, running, r2], { keepRunningSeparate: false })).toEqual(
      groupConsecutiveSteps([r1, running, r2])
    )

    // ② keepRunningSeparate: true 下 result: '' 算已落定、仍合并
    const emptyDone = tool('empty1', 'read', { result: '' })
    expect(groupConsecutiveSteps([r1, emptyDone], { keepRunningSeparate: true })).toEqual([
      { kind: 'stepGroup', key: 'r1', blocks: [r1, emptyDone] }
    ])

    // ③ keepRunningSeparate: true 与 keepErrorsSeparate / keepAskSeparate / keepAnswersSeparate 组合互不串扰
    const errTool = tool('err1', 'bash', { result: 'exit 1', isError: true })
    const askDone: AssistantToolBlock = {
      ...tool('ask1', 'ask', { result: 'User selected: A' }),
      details: { type: 'ask', question: 'q', selections: ['A'] }
    }
    const answered: AssistantToolBlock = {
      ...tool('ans1', 'bash', { result: 'ok' }),
      details: {
        shuvixAnswers: [{ outcome: 'allowed' }]
      } as unknown as AssistantToolBlock['details']
    }
    const r3 = tool('r3', 'read', { result: 'C' })
    const seq: AssistantBlock[] = [r1, running, errTool, askDone, answered, r2, r3]

    // 仅 keepRunningSeparate: true → 仅 running 拆开，errTool / askDone / answered 与 r2 / r3 合并
    expect(groupConsecutiveSteps(seq, { keepRunningSeparate: true })).toEqual([
      { kind: 'single', key: 'r1', block: r1 },
      { kind: 'single', key: 'run1', block: running },
      { kind: 'stepGroup', key: 'err1', blocks: [errTool, askDone, answered, r2, r3] }
    ])

    // 四项全开 → running / errTool / askDone / answered 各自 single，末尾 [r2, r3] 合并
    expect(
      groupConsecutiveSteps(seq, {
        keepRunningSeparate: true,
        keepErrorsSeparate: true,
        keepAskSeparate: true,
        keepAnswersSeparate: true
      })
    ).toEqual([
      { kind: 'single', key: 'r1', block: r1 },
      { kind: 'single', key: 'run1', block: running },
      { kind: 'single', key: 'err1', block: errTool },
      { kind: 'single', key: 'ask1', block: askDone },
      { kind: 'single', key: 'ans1', block: answered },
      { kind: 'stepGroup', key: 'r2', blocks: [r2, r3] }
    ])
  })
})

describe('WeakMap 流式元信息契约（SG-META-01）', () => {
  it('SG-META-01 makeLiveThinkingBlock / makeLiveToolBlock 精确读回元信息且不向块对象注入私有键', () => {
    const liveThinkingGen = makeLiveThinkingBlock('planning...', true)
    const liveThinkingDone = makeLiveThinkingBlock('planned', false)
    const plainThinking = thinking('plain')

    expect(liveThinkingGen).toEqual({ type: 'thinking', text: 'planning...' })
    expect(isLiveThinkingGenerating(liveThinkingGen)).toBe(true)
    expect(isLiveThinkingGenerating(liveThinkingDone)).toBe(false)
    expect(isLiveThinkingGenerating(plainThinking)).toBe(false)
    expect(Object.keys(liveThinkingGen).sort()).toEqual(['text', 'type'])
    expect(Object.keys(liveThinkingDone).sort()).toEqual(['text', 'type'])

    const livePending = makeLiveToolBlock('read', {
      key: 'completed-tc-0',
      status: 'pending',
      args: { path: 'a.ts' }
    })
    const liveGenerating = makeLiveToolBlock('write', {
      key: 'streaming-tc',
      status: 'generating',
      streamingArgsText: '{"path":"b.ts"'
    })
    const plainTool = tool('t1', 'read', { result: 'ok' })

    expect(livePending).toEqual({
      type: 'tool',
      toolCallId: 'completed-tc-0',
      toolName: 'read',
      args: { path: 'a.ts' }
    })
    expect(liveToolMetaOf(livePending)).toEqual({ status: 'pending', streamingArgsText: undefined })
    expect(Object.keys(livePending).sort()).toEqual(['args', 'toolCallId', 'toolName', 'type'])

    expect(liveGenerating).toEqual({
      type: 'tool',
      toolCallId: 'streaming-tc',
      toolName: 'write',
      args: {}
    })
    expect(liveToolMetaOf(liveGenerating)).toEqual({
      status: 'generating',
      streamingArgsText: '{"path":"b.ts"'
    })
    expect(Object.keys(liveGenerating).sort()).toEqual(['args', 'toolCallId', 'toolName', 'type'])

    expect(liveToolMetaOf(plainTool)).toBeUndefined()
  })
})
