// @vitest-environment jsdom
/**
 * `AssistantBubble` 终答后多行过程自动二次收口（`[data-process-summary]`，jsdom）：
 *
 *  - AB-PC-1 正常触发（精确临界点：3 分组行 + 6 步）；
 *  - AB-PC-2 工具频次摘要与总步数（含思考块，标签按首次出现顺序且不含思考）；
 *  - AB-PC-3 纯思考过程兜底文案（`steps.completedSummary`，验证 en / zh 插值）；
 *  - AB-PC-4 含失败工具不阻断收口 + 点击展开 / 再点击收起交互；
 *  - AB-PC-5 `leadParts` 前导正文视作有效终答；
 *  - AB-PC-6 流式态保护与落定切换时序；
 *  - AB-PC-7 无终答 / 纯空白终答保护；
 *  - AB-PC-8 行数与步数下界保护（2 行 ≥6 步、≥3 行 5 步）；
 *  - AB-PC-9 运行中工具调用（`result === undefined`）保护；
 *  - AB-PC-10 `show_image` 保护与失败反例；
 *  - AB-PC-11 `ask` 与人工审批记录（`details.shuvixAnswers`）保护及反例；
 *  - AB-PC-12 中间文本含富媒体围栏保护及普通代码围栏反例。
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import i18n from 'i18next'
import { initReactI18next } from 'react-i18next'
import en from '@shuvix/chat-protocol/i18n/locales/en.json'
import zh from '@shuvix/chat-protocol/i18n/locales/zh.json'
import type {
  AssistantBlock,
  AssistantMessage,
  AssistantToolBlock
} from '@shuvix/chat-protocol/types/chatMessage'

vi.mock('@shuvix/chat-ui', () => ({ getHostApi: () => null }))
vi.mock('../../../hooks/useTtsPlayback', () => {
  const tts = {
    isPlaying: false,
    isLoading: false,
    playingMessageId: null,
    speak: vi.fn(),
    stop: vi.fn()
  }
  return { useTtsPlayback: () => tts }
})
vi.mock('../../../utils/clipboard', () => ({ copyToClipboard: vi.fn() }))

import { useChatStore, type SessionStreamState } from '../../../stores/chatStore'
import { assistant, resetStore, text, thinking, toolBlock } from '../../../__tests__/support/views'
import { AssistantBubble } from '../AssistantBubble'

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true

const SID = 's1'

let container: HTMLDivElement
let root: Root

function renderBubble(msgs: AssistantMessage[], isStreaming = false): void {
  act(() => {
    root.render(createElement(AssistantBubble, { msgs, isStreaming }))
  })
}

function setStream(partial: Partial<SessionStreamState>): void {
  useChatStore.setState({
    sessionStreams: {
      [SID]: {
        content: '',
        thinking: '',
        isStreaming: true,
        streamingToolCall: null,
        completedStreamingToolCalls: [],
        ...partial
      }
    }
  })
}

const okTool = (id: string, name = 'read'): AssistantToolBlock =>
  toolBlock(id, name, { path: `${id}.ts` }, { result: 'ok' })

const errTool = (id: string, name = 'read'): AssistantToolBlock =>
  toolBlock(id, name, { path: `${id}.ts` }, { result: 'err', isError: true })

/** 构造恰好 3 个分组行 + 6 步的标准长过程（可替换中间文本或插入额外块） */
function baseLongProcessMsgs(
  opts: {
    midText?: string
    answer?: string | null
    extraFirstGroup?: AssistantBlock[]
    extraSecondGroup?: AssistantBlock[]
  } = {}
): AssistantMessage[] {
  const mid = opts.midText ?? 'Intermediate status update.'
  const m1 = assistant(
    'm1',
    [
      okTool('t1', 'read'),
      okTool('t2', 'read'),
      okTool('t3', 'read'),
      ...(opts.extraFirstGroup ?? []),
      text(mid)
    ],
    SID
  )
  const m2 = assistant(
    'm2',
    [
      okTool('t4', 'read'),
      okTool('t5', 'read'),
      okTool('t6', 'read'),
      ...(opts.extraSecondGroup ?? [])
    ],
    SID
  )
  if (opts.answer === null) return [m1, m2]
  const m3 = assistant('m3', [text(opts.answer ?? 'Final answer content.')], SID)
  return [m1, m2, m3]
}

const summaryEl = (): HTMLElement | null => container.querySelector('[data-process-summary]')
const toggleBtn = (): HTMLButtonElement | null =>
  container.querySelector('[data-process-toggle] button')
const summaryLabel = (): HTMLElement | null =>
  container.querySelector('[data-process-toggle] [data-step-label]')
const processCountEl = (): HTMLElement | null => container.querySelector('[data-process-count]')
const processErrorsEl = (): HTMLElement | null => container.querySelector('[data-process-errors]')
const stepGroups = (): NodeListOf<HTMLElement> => container.querySelectorAll('[data-step-group]')

beforeAll(async () => {
  await i18n.use(initReactI18next).init({
    lng: 'en',
    resources: {
      en: { translation: en },
      zh: { translation: zh }
    },
    showSupportNotice: false
  })
})

beforeEach(() => {
  resetStore(SID)
  useChatStore.setState({ toolPresentations: {} })
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(async () => {
  act(() => root.unmount())
  container.remove()
  if (i18n.language !== 'en') {
    await act(async () => {
      await i18n.changeLanguage('en')
    })
  }
})

describe('AssistantBubble —— 终答后多行过程自动二次收口（AB-PC-1…AB-PC-12）', () => {
  it('AB-PC-1 正常触发（精确临界点：3 分组行 + 6 步）：默认收起为单行摘要且终答可见', () => {
    renderBubble(baseLongProcessMsgs({ answer: 'Final answer is visible.' }))

    const summary = summaryEl()
    expect(summary).not.toBeNull()
    expect(summary!.getAttribute('data-process-state')).toBe('collapsed')
    expect(processCountEl()?.textContent).toBe('6')
    expect(stepGroups()).toHaveLength(0)
    expect(processErrorsEl()).toBeNull()
    expect(container.textContent).toContain('Final answer is visible.')
  })

  it('AB-PC-2 工具频次摘要与总步数（含思考）：按首次出现顺序展示工具频次、不含思考标签，总步数计入思考', () => {
    const msgs: AssistantMessage[] = [
      assistant(
        'm1',
        [thinking('first thought'), okTool('r1', 'read'), okTool('g1', 'grep'), text('Mid note 1')],
        SID
      ),
      assistant(
        'm2',
        [
          thinking('second thought'),
          okTool('r2', 'read'),
          okTool('r3', 'read'),
          okTool('g2', 'grep')
        ],
        SID
      ),
      assistant('m3', [text('Done analyzing.')], SID)
    ]

    renderBubble(msgs)

    expect(summaryEl()).not.toBeNull()
    expect(summaryEl()!.getAttribute('data-process-state')).toBe('collapsed')
    const labelText = summaryLabel()?.textContent ?? ''
    expect(labelText).toBe('read ×3 · grep ×2')
    expect(labelText).not.toContain(i18n.t('steps.thinking'))
    expect(processCountEl()?.textContent).toBe('7')
  })

  it('AB-PC-3 纯思考过程：无工具调用时所有 thinking 已由一级 StepGroup 合并为单行，不再套娃触发二次收口', () => {
    const msgs: AssistantMessage[] = [
      assistant('m1', [thinking('t1'), thinking('t2'), thinking('t3'), text('Mid break')], SID),
      assistant('m2', [thinking('t4'), thinking('t5'), thinking('t6')], SID),
      assistant('m3', [text('Thoughtful answer.')], SID)
    ]

    renderBubble(msgs)

    expect(summaryEl()).toBeNull()
    expect(stepGroups()).toHaveLength(1)
    expect(stepGroups()[0].querySelector('[data-group-count]')?.textContent).toBe('6')
  })

  it('AB-PC-4 含失败工具不阻断收口 + 展开/收起交互', () => {
    const msgs: AssistantMessage[] = [
      assistant(
        'm1',
        [
          okTool('r1', 'read'),
          errTool('b1', 'bash'),
          errTool('u1', 'update_plan'),
          text('Retrying after failures')
        ],
        SID
      ),
      assistant('m2', [okTool('r2', 'read'), errTool('r3', 'read'), okTool('r4', 'read')], SID),
      assistant('m3', [text('Completed with notes.')], SID)
    ]

    renderBubble(msgs)

    // ① 自动二次收口，显示错误角标 3×
    expect(summaryEl()).not.toBeNull()
    expect(summaryEl()!.getAttribute('data-process-state')).toBe('collapsed')
    const errBadge = processErrorsEl()
    expect(errBadge).not.toBeNull()
    expect(errBadge!.getAttribute('data-process-errors')).toBe('3')
    expect(errBadge!.textContent).toBe('3×')
    expect(processCountEl()?.textContent).toBe('6')
    expect(stepGroups()).toHaveLength(0)

    // ② 点击展开：显示全部原始 stepGroup 与中间文本，隐藏错误角标，保留计数
    act(() => {
      toggleBtn()!.click()
    })
    expect(summaryEl()!.getAttribute('data-process-state')).toBe('expanded')
    expect(stepGroups()).toHaveLength(2)
    expect(container.textContent).toContain('Retrying after failures')
    expect(processErrorsEl()).toBeNull()
    expect(processCountEl()?.textContent).toBe('6')

    // ③ 再次点击收起：恢复 collapsed、stepGroup 消失、错误角标恢复
    act(() => {
      toggleBtn()!.click()
    })
    expect(summaryEl()!.getAttribute('data-process-state')).toBe('collapsed')
    expect(stepGroups()).toHaveLength(0)
    expect(processErrorsEl()?.getAttribute('data-process-errors')).toBe('3')
    expect(processErrorsEl()?.textContent).toBe('3×')
  })

  it('AB-PC-5 leadParts 前导正文视作有效终答：尾部连续仅含 suggest / 无其他工具时仍触发二次收口', () => {
    const msgs: AssistantMessage[] = [
      assistant('m1', [okTool('t1'), okTool('t2'), okTool('t3'), text('Mid progress')], SID),
      assistant('m2', [okTool('t4'), okTool('t5'), okTool('t6')], SID),
      assistant(
        'm3',
        [
          text('Summary before suggestions'),
          toolBlock(
            'sug1',
            'suggest',
            { suggestions: [{ title: 'Next', message: 'Run tests' }] },
            { result: 'ok' }
          )
        ],
        SID
      ),
      assistant('m4', [], SID)
    ]

    renderBubble(msgs)

    expect(summaryEl()).not.toBeNull()
    expect(summaryEl()!.getAttribute('data-process-state')).toBe('collapsed')
    expect(container.textContent).toContain('Summary before suggestions')
  })

  it('AB-PC-6 流式态保护与落定切换时序：isStreaming: true 不收口，切换为 false 后自动收起', () => {
    setStream({ content: 'Streaming final answer...', isStreaming: true })
    const streamingMsgs: AssistantMessage[] = [
      assistant('m1', [okTool('t1'), okTool('t2'), okTool('t3'), text('Mid text')], SID),
      assistant('m2', [okTool('t4'), okTool('t5'), okTool('t6')], SID),
      assistant('live:1', [], SID)
    ]

    renderBubble(streamingMsgs, true)
    expect(summaryEl()).toBeNull()
    expect(stepGroups()).toHaveLength(2)

    // 落定切换：isStreaming -> false 且有终答正文
    renderBubble(baseLongProcessMsgs({ answer: 'Settled final answer.' }), false)
    expect(summaryEl()).not.toBeNull()
    expect(summaryEl()!.getAttribute('data-process-state')).toBe('collapsed')
    expect(stepGroups()).toHaveLength(0)
  })

  it('AB-PC-7 无终答 / 纯空白终答保护：均不触发二次收口', () => {
    // 无终答正文
    renderBubble(baseLongProcessMsgs({ answer: null }))
    expect(summaryEl()).toBeNull()
    expect(stepGroups()).toHaveLength(2)

    // 纯空白终答
    renderBubble(baseLongProcessMsgs({ answer: '   \n\t  ' }))
    expect(summaryEl()).toBeNull()
    expect(stepGroups()).toHaveLength(2)
  })

  it('AB-PC-8 行数与步数下界保护：2 行 ≥6 步、≥3 行 5 步均不触发二次收口', () => {
    // ① 仅 2 个分组行（1 个 stepGroup(6) + 1 个中间文本）但总步数 = 6
    const twoGroupsSixSteps: AssistantMessage[] = [
      assistant(
        'm1',
        [
          okTool('t1'),
          okTool('t2'),
          okTool('t3'),
          okTool('t4'),
          okTool('t5'),
          okTool('t6'),
          text('Trailing intermediate note')
        ],
        SID
      ),
      assistant('m2', [text('Final answer.')], SID)
    ]
    renderBubble(twoGroupsSixSteps)
    expect(summaryEl()).toBeNull()

    // ② 3 个分组行（stepGroup(2) + 中间文本 + stepGroup(3)）但总步数 = 5
    const threeGroupsFiveSteps: AssistantMessage[] = [
      assistant('m1', [okTool('t1'), okTool('t2'), text('Mid note')], SID),
      assistant('m2', [okTool('t3'), okTool('t4'), okTool('t5')], SID),
      assistant('m3', [text('Final answer.')], SID)
    ]
    renderBubble(threeGroupsFiveSteps)
    expect(summaryEl()).toBeNull()
  })

  it('AB-PC-9 运行中工具调用保护：含 result === undefined 工具调用时不触发二次收口', () => {
    const runningTool = toolBlock('run1', 'bash', { command: 'sleep 10' })
    renderBubble(baseLongProcessMsgs({ extraSecondGroup: [runningTool] }))
    expect(summaryEl()).toBeNull()
  })

  it('AB-PC-10 show_image 保护与失败反例：成功落定阻断收口，失败不阻断且计入错误角标', () => {
    // ① 成功落定的 show_image 满足 isSettledShowImageBlock -> 不触发二次收口
    const settledShowImage = toolBlock(
      'si1',
      'show_image',
      { images: [{ path: 'a.png' }] },
      { result: 'Shown 1 image to the user' }
    )
    renderBubble(baseLongProcessMsgs({ extraSecondGroup: [settledShowImage] }))
    expect(summaryEl()).toBeNull()

    // ② 失败的 show_image -> 不阻断二次收口并计入 [data-process-errors="1"]
    const failedShowImage = toolBlock(
      'si2',
      'show_image',
      { images: [{ path: 'missing.png' }] },
      { result: 'err', isError: true }
    )
    renderBubble(baseLongProcessMsgs({ extraSecondGroup: [failedShowImage] }))
    expect(summaryEl()).not.toBeNull()
    expect(summaryEl()!.getAttribute('data-process-state')).toBe('collapsed')
    expect(processErrorsEl()?.getAttribute('data-process-errors')).toBe('1')
    expect(processErrorsEl()?.textContent).toBe('1×')
    expect(processCountEl()?.textContent).toBe('7')
  })

  it('AB-PC-11 ask 与人工审批记录（details.shuvixAnswers）保护及反例', () => {
    // ① 含已落定 ask -> 不触发二次收口
    const settledAsk = toolBlock(
      'a1',
      'ask',
      { question: 'Proceed?' },
      {
        result: 'User selected: Yes',
        details: { type: 'ask', question: 'Proceed?', selections: ['Yes'] }
      }
    )
    renderBubble(baseLongProcessMsgs({ extraSecondGroup: [settledAsk] }))
    expect(summaryEl()).toBeNull()

    // ② 含带有效 details.shuvixAnswers 的工具 -> 不触发二次收口
    const approvedTool = toolBlock(
      'ap1',
      'bash',
      { command: 'rm -rf tmp' },
      {
        result: 'ok',
        details: {
          shuvixAnswers: [{ outcome: 'allowed' }]
        } as unknown as AssistantToolBlock['details']
      }
    )
    renderBubble(baseLongProcessMsgs({ extraSecondGroup: [approvedTool] }))
    expect(summaryEl()).toBeNull()

    // ③ 反例：details.shuvixAnswers 为空数组 -> 正常触发二次收口
    const emptyAnswers = toolBlock(
      'ap2',
      'bash',
      { command: 'ls' },
      {
        result: 'ok',
        details: { shuvixAnswers: [] } as unknown as AssistantToolBlock['details']
      }
    )
    renderBubble(baseLongProcessMsgs({ extraSecondGroup: [emptyAnswers] }))
    expect(summaryEl()).not.toBeNull()
    expect(summaryEl()!.getAttribute('data-process-state')).toBe('collapsed')

    // ③ 反例：details.shuvixAnswers 含未知 outcome -> 正常触发二次收口
    const unknownOutcome = toolBlock(
      'ap3',
      'bash',
      { command: 'ls' },
      {
        result: 'ok',
        details: {
          shuvixAnswers: [{ outcome: 'unknown_outcome' }]
        } as unknown as AssistantToolBlock['details']
      }
    )
    renderBubble(baseLongProcessMsgs({ extraSecondGroup: [unknownOutcome] }))
    expect(summaryEl()).not.toBeNull()
    expect(summaryEl()!.getAttribute('data-process-state')).toBe('collapsed')
  })

  it.each([
    ['artifact 围栏', 'Here is an artifact:\n```artifact\n{"name":"chart.svg"}\n```'],
    ['svg 围栏', 'Here is a diagram:\n```svg\n<svg></svg>\n```'],
    ['大写 SVG 围栏', 'Here is a diagram:\n```SVG\n<svg></svg>\n```'],
    ['interactive 围栏', 'Interactive preview:\n```interactive\n<div>hi</div>\n```']
  ])('AB-PC-12 中间文本含富媒体围栏（%s）时不触发二次收口', (_label, midText) => {
    renderBubble(baseLongProcessMsgs({ midText }))
    expect(summaryEl()).toBeNull()
  })

  it.each([
    ['ts 代码围栏', 'Snippet:\n```ts\nconst x = 1\n```'],
    ['svgx 非富媒体围栏', 'Snippet:\n```svgx\n<foo />\n```']
  ])('AB-PC-12 反例：中间文本仅含普通代码围栏（%s）时正常触发二次收口', (_label, midText) => {
    renderBubble(baseLongProcessMsgs({ midText }))
    expect(summaryEl()).not.toBeNull()
    expect(summaryEl()!.getAttribute('data-process-state')).toBe('collapsed')
  })
})
