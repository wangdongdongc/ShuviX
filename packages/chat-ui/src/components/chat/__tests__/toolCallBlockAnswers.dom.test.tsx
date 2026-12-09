// @vitest-environment jsdom
/**
 * 工具行上的回答记录（ToolCallBlock × AnswerRecords，jsdom）：
 *
 *   - 人自己拒绝的调用（denied / feedback）不再报一次错：行首红叉没了，下面那行回答带着红叉；`data-tool-status` 照旧；
 *   - 别的失败照旧有红叉（工具批准之后自己失败、策略拒绝、审查拒绝）；挂起的询问盖过一切；
 *   - 记录折叠与展开时都在，且只有一份；与「已审查」标记共存；
 *   - 答完的 ask 不再是一行工具调用，是 AskRecord；带回答记录时两者都在；
 *   - 视图驱动：live 的 details 与块上的 details 走同一条路。
 *
 * 包入口 `@shuvix/chat-ui` 顶掉；i18n 走真 en 资源；不写 JSX。
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import i18n from 'i18next'
import { initReactI18next } from 'react-i18next'
import en from '@shuvix/chat-protocol/i18n/locales/en.json'
import zh from '@shuvix/chat-protocol/i18n/locales/zh.json'
import ja from '@shuvix/chat-protocol/i18n/locales/ja.json'
import type { InputRequest } from '@shuvix/chat-protocol/types/inputRequest'
import type { AssistantToolBlock, ToolResultDetails } from '@shuvix/chat-protocol/types/chatMessage'
import type { ToolPresentation } from '@shuvix/chat-protocol/types/toolPresentation'
import { withToolAnswers, type ToolAnswerNote } from '@shuvix/chat-protocol/types/toolAnswer'
import { withToolReview } from '@shuvix/chat-protocol/types/toolReview'

vi.mock('@shuvix/chat-ui', () => ({ getHostApi: () => null }))

import { useChatStore, type ToolExecution } from '../../../stores/chatStore'
import { resetStore } from '../../../__tests__/support/views'
import { ToolAnswerInline } from '../AnswerRecords'
import { StepGroup } from '../StepGroup'
import { ToolCallBlock } from '../ToolCallBlock'

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true

const SID = 'sess-A'
const PRESENTATION: ToolPresentation = {
  label: 'Read',
  icon: 'Eye',
  detailView: 'generic'
} as never

let container: HTMLDivElement
let root: Root

beforeAll(async () => {
  await i18n.use(initReactI18next).init({
    lng: 'en',
    resources: {
      en: { translation: en },
      zh: { translation: zh },
      ja: { translation: ja }
    },
    showSupportNotice: false
  })
})

beforeEach(() => {
  resetStore(SID)
  useChatStore.setState({ toolPresentations: { read: PRESENTATION } })
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
})

const answers = (...notes: ToolAnswerNote[]): ToolResultDetails =>
  withToolAnswers(undefined as unknown as ToolResultDetails, notes)

type BlockProps = Partial<Parameters<typeof ToolCallBlock>[0]>
function render(props: BlockProps = {}): void {
  act(() => {
    root.render(
      createElement(ToolCallBlock, {
        toolName: 'read',
        toolCallId: 'tc-1',
        args: { path: '/a' },
        status: 'done',
        result: 'contents',
        ...props
      })
    )
  })
}

const row = (name = 'read'): HTMLElement =>
  container.querySelector<HTMLElement>(`[data-tool-name="${name}"]`)!
const rowButton = (): HTMLButtonElement => row().querySelector('button')!
/** 工具行摘要那一行里的红叉（行首状态槽）：回答那一行不算 */
const leadError = (): Element | null => rowButton().querySelector('svg.lucide-x')
const answerLines = (): string[] =>
  [...container.querySelectorAll('[data-tool-answer]')].map(
    (el) => el.getAttribute('data-tool-answer')!
  )

describe('工具行的状态图标', () => {
  it.each([
    ['denied', { outcome: 'denied' }],
    ['feedback', { outcome: 'feedback', text: 'no' }]
  ] as const)(
    'TB-1/2 error + [%s]：行首没有红叉，工具图标在，status 仍是 error，回答那行在',
    (outcome, note) => {
      render({ status: 'error', details: answers(note) })
      expect(leadError()).toBeNull()
      expect(rowButton().querySelector('svg')).not.toBeNull()
      expect(row().getAttribute('data-tool-status')).toBe('error')
      expect(answerLines()).toEqual([outcome])
    }
  )

  it('TB-3 error + [allowed]（批准之后工具自己失败）：红叉还在', () => {
    render({ status: 'error', details: answers({ outcome: 'allowed' }) })
    expect(leadError()).not.toBeNull()
    expect(answerLines()).toEqual(['allowed'])
  })

  it('TB-4 error、没有回答（策略拒绝、审查拒绝）：红叉还在', () => {
    render({ status: 'error' })
    expect(leadError()).not.toBeNull()
    expect(answerLines()).toEqual([])
  })

  it('TB-5 error + [allowed, denied]：没有行首红叉，两行', () => {
    render({ status: 'error', details: answers({ outcome: 'allowed' }, { outcome: 'denied' }) })
    expect(leadError()).toBeNull()
    expect(answerLines()).toEqual(['allowed', 'denied'])
  })

  it('TB-6 done + [feedback]（L1 交回反馈那条路）：没有红叉，回答那行在', () => {
    render({ status: 'done', details: answers({ outcome: 'feedback', text: 'no' }) })
    expect(leadError()).toBeNull()
    expect(answerLines()).toEqual(['feedback'])
  })

  it('TB-7 这条调用还挂着询问：盾牌盖过 denied 的记录', () => {
    useChatStore.setState({
      sessionPendingInputs: {
        [SID]: [
          { id: 'tc-1', kind: 'ask', toolName: 'read', command: 'c', createdAt: 0 } as InputRequest
        ]
      }
    })
    render({ status: 'error', details: answers({ outcome: 'denied' }) })
    expect(rowButton().querySelector('svg.lucide-shield-alert')).not.toBeNull()
    expect(leadError()).toBeNull()
  })
})

describe('记录的位置', () => {
  it('TB-8 折叠与展开：回答那行都在，且只有一份', () => {
    render({ details: answers({ outcome: 'allowed' }) })
    expect(answerLines()).toEqual(['allowed'])

    act(() => rowButton().click())
    // 展开的详情（参数 / 结果）确实出来了
    expect(row().querySelector('[data-tool-detail]')).not.toBeNull()
    expect(answerLines()).toEqual(['allowed'])
  })

  it('TB-9 done + 已审查 + [allowed]：盾牌与回答那行都在', () => {
    const details = withToolReview(answers({ outcome: 'allowed' }), {
      risk: 'low',
      summary: 's'
    })
    render({ details })
    expect(container.querySelector('[data-tool-reviewed]')).not.toBeNull()
    expect(answerLines()).toEqual(['allowed'])
  })
})

describe('答完的 ask', () => {
  const ASK: ToolResultDetails = {
    type: 'ask',
    question: 'Which?',
    selections: ['A']
  } as ToolResultDetails
  const ASK_PROPS: BlockProps = {
    toolName: 'ask',
    args: { question: 'Which?', options: [{ label: 'A' }] },
    result: 'User selected: A',
    details: ASK
  }

  it('TB-10 done：[data-tool-name=ask] 里是记录，没有工具行（唯一的按钮是记录自己那一行）', () => {
    render({ ...ASK_PROPS, args: undefined })
    const el = row('ask')
    expect(el.querySelector('[data-ask-record]')).not.toBeNull()
    expect(
      [...el.querySelectorAll('button')].map((b) => b.hasAttribute('data-ask-record-toggle'))
    ).toEqual([true])
  })

  it.each(['running', 'error'] as const)('TB-11 %s：普通工具行，没有记录', (status) => {
    render({ ...ASK_PROPS, status, ...(status === 'running' ? { result: undefined } : {}) })
    expect(row('ask').querySelector('[data-ask-record]')).toBeNull()
    expect(row('ask').querySelector('button')).not.toBeNull()
  })

  it('TB-12 同一个组件从 running 变成 done：记录出来，不崩（hooks 次序）', () => {
    render({ ...ASK_PROPS, status: 'running', result: undefined, details: undefined })
    expect(row('ask').querySelector('[data-ask-record]')).toBeNull()

    render({ ...ASK_PROPS, status: 'done' })
    expect(row('ask').querySelector('[data-ask-record]')).not.toBeNull()

    render({ ...ASK_PROPS, status: 'running', result: undefined, details: undefined })
    expect(row('ask').querySelector('[data-ask-record]')).toBeNull()
  })

  it('TB-13 done 且带回答记录（策略在 ask 上设了 L1 门）：记录与回答那行都在', () => {
    render({ ...ASK_PROPS, details: withToolAnswers(ASK, [{ outcome: 'allowed' }]) })
    expect(row('ask').querySelector('[data-ask-record]')).not.toBeNull()
    expect(answerLines()).toEqual(['allowed'])
  })
})

describe('live 的 details', () => {
  const exec = (over: Partial<ToolExecution>): ToolExecution => ({
    toolCallId: 'tc-1',
    toolName: 'read',
    args: { path: '/a' },
    status: 'running',
    ...over
  })
  const setExecs = (execs: ToolExecution[]): void => {
    act(() =>
      useChatStore.setState((s) => ({
        sessionToolExecutions: { ...s.sessionToolExecutions, [SID]: execs }
      }))
    )
  }

  it('TB-14 执行记录带着 details：回答那行出来；记录撤了之后块上的 details 接着显示', () => {
    render({ status: 'running', result: undefined })
    expect(answerLines()).toEqual([])

    setExecs([exec({ status: 'done', details: answers({ outcome: 'allowed' }) })])
    expect(answerLines()).toEqual(['allowed'])

    setExecs([])
    render({ status: 'done', details: answers({ outcome: 'allowed' }) })
    expect(answerLines()).toEqual(['allowed'])
  })
})

describe('审批决定单行内联展示与步骤组集成（TA-UI-01…TA-UI-06）', () => {
  it('TA-UI-01 四种审批结局在 ToolAnswerInline / ToolCallBlock 中均单行内联呈现、语义色正确且无 <svg>', () => {
    const cases: Array<{
      note: ToolAnswerNote
      expectedText: string
      expectedClass: string
    }> = [
      {
        note: { outcome: 'allowed' },
        expectedText: en.pendingInputs.answerAllowed,
        expectedClass: 'text-text-primary'
      },
      {
        note: { outcome: 'remembered', target: 'git status' },
        expectedText: `${en.pendingInputs.answerRemembered}git status`,
        expectedClass: 'text-text-primary'
      },
      {
        note: { outcome: 'remembered' },
        expectedText: en.pendingInputs.answerRemembered,
        expectedClass: 'text-text-primary'
      },
      {
        note: { outcome: 'denied' },
        expectedText: en.pendingInputs.answerDenied,
        expectedClass: 'text-error'
      },
      {
        note: { outcome: 'feedback', text: 'use --dry-run' },
        expectedText: `${en.pendingInputs.answerFeedback}use --dry-run`,
        expectedClass: 'text-error'
      },
      {
        note: { outcome: 'feedback' },
        expectedText: en.pendingInputs.answerFeedback,
        expectedClass: 'text-error'
      }
    ]

    for (const { note, expectedText, expectedClass } of cases) {
      // 直接测 ToolAnswerInline
      act(() => {
        root.render(createElement(ToolAnswerInline, { notes: [note] }))
      })
      expect(container.textContent).toContain('→')
      const inlineNode = container.querySelector<HTMLElement>(
        `[data-tool-answer="${note.outcome}"]`
      )
      expect(inlineNode).not.toBeNull()
      expect(inlineNode!.textContent).toBe(expectedText)
      expect(inlineNode!.className).toContain(expectedClass)
      expect(container.querySelector('svg')).toBeNull()

      // 经 ToolCallBlock 渲染同样单行内联，且内联决定节点内无 <svg>
      render({
        status: note.outcome === 'denied' || note.outcome === 'feedback' ? 'error' : 'done',
        details: answers(note)
      })
      const inRow = rowButton().querySelector<HTMLElement>(`[data-tool-answer="${note.outcome}"]`)
      expect(inRow).not.toBeNull()
      expect(rowButton().textContent).toContain('→')
      expect(inRow!.textContent).toBe(expectedText)
      expect(inRow!.className).toContain(expectedClass)
      expect(inRow!.querySelector('svg')).toBeNull()
    }
  })

  it('TA-UI-02 多道门审批决定以 ` · ` 串联，各自保留 data-tool-answer 与语义色', () => {
    act(() => {
      root.render(
        createElement(ToolAnswerInline, {
          notes: [{ outcome: 'allowed' }, { outcome: 'remembered', target: 'npm test' }]
        })
      )
    })
    const firstPair = [...container.querySelectorAll<HTMLElement>('[data-tool-answer]')]
    expect(firstPair.map((el) => el.getAttribute('data-tool-answer'))).toEqual([
      'allowed',
      'remembered'
    ])
    expect(firstPair[0]!.className).toContain('text-text-primary')
    expect(firstPair[1]!.className).toContain('text-text-primary')
    expect(container.textContent).toContain(' · ')
    expect(container.textContent).toContain('npm test')
    expect(container.querySelector('svg')).toBeNull()

    render({
      status: 'error',
      details: answers({ outcome: 'allowed' }, { outcome: 'denied' })
    })
    const secondPair = [...rowButton().querySelectorAll<HTMLElement>('[data-tool-answer]')]
    expect(secondPair.map((el) => el.getAttribute('data-tool-answer'))).toEqual([
      'allowed',
      'denied'
    ])
    expect(secondPair[0]!.className).toContain('text-text-primary')
    expect(secondPair[1]!.className).toContain('text-error')
    expect(rowButton().textContent).toContain(' · ')
  })

  it('TA-UI-03 人拒绝/附言的 error 不渲染行首红叉；仅允许/记住后失败的 error 仍渲染行首红叉', () => {
    const leadErrorIcon = (): Element | null => rowButton().querySelector('svg.text-error')

    for (const note of [
      { outcome: 'denied' } as const,
      { outcome: 'feedback', text: 'stop' } as const
    ]) {
      render({ status: 'error', details: answers(note) })
      expect(leadErrorIcon()).toBeNull()
    }

    for (const note of [
      { outcome: 'allowed' } as const,
      { outcome: 'remembered', target: 'ls' } as const
    ]) {
      render({ status: 'error', details: answers(note) })
      expect(leadErrorIcon()).not.toBeNull()
    }
  })

  it('TA-UI-04 工具行折叠与展开态下 [data-tool-answer] 始终可见且严格只出现 1 份', () => {
    render({ details: answers({ outcome: 'remembered', target: 'echo hi' }) })
    expect(container.querySelectorAll('[data-tool-answer]')).toHaveLength(1)
    expect(rowButton().querySelectorAll('[data-tool-answer="remembered"]')).toHaveLength(1)

    act(() => rowButton().click())
    expect(row().querySelector('[data-tool-detail]')).not.toBeNull()
    expect(container.querySelectorAll('[data-tool-answer]')).toHaveLength(1)
    expect(rowButton().querySelectorAll('[data-tool-answer="remembered"]')).toHaveLength(1)
  })

  it('TA-UI-05 步骤组默认折叠为单行，展开后对应工具行内联展示 [data-tool-answer] 且无多余 <svg>', () => {
    const blocks: AssistantToolBlock[] = [
      {
        type: 'tool',
        toolCallId: 'sg-1',
        toolName: 'read',
        args: { path: '/a' },
        result: 'ok'
      },
      {
        type: 'tool',
        toolCallId: 'sg-2',
        toolName: 'read',
        args: { path: '/b' },
        result: 'denied',
        isError: true,
        details: answers({ outcome: 'denied' })
      }
    ]
    act(() => {
      root.render(createElement(StepGroup, { blocks }))
    })

    const group = container.querySelector<HTMLElement>('[data-step-group]')!
    expect(group.getAttribute('data-group-state')).toBe('collapsed')
    expect(group.querySelector('[data-tool-answer]')).toBeNull()

    act(() => group.querySelector<HTMLButtonElement>('button')!.click())
    expect(group.getAttribute('data-group-state')).toBe('expanded')

    const rows = [...group.querySelectorAll<HTMLElement>('[data-tool-name="read"]')]
    expect(rows).toHaveLength(2)
    const answerEl = rows[1]!.querySelector<HTMLElement>('[data-tool-answer="denied"]')
    expect(answerEl).not.toBeNull()
    expect(answerEl!.className).toContain('text-error')
    expect(answerEl!.querySelector('svg')).toBeNull()
    expect(rows[1]!.querySelector('button')?.textContent).toContain('→')
  })

  it('TA-UI-06 zh / en / ja 语言下四种审批结局均输出对应 locale 文案，结束后恢复默认语言', async () => {
    const locales = [
      ['zh', zh.pendingInputs],
      ['en', en.pendingInputs],
      ['ja', ja.pendingInputs]
    ] as const
    const notes: ToolAnswerNote[] = [
      { outcome: 'allowed' },
      { outcome: 'remembered' },
      { outcome: 'denied' },
      { outcome: 'feedback', text: 'note' }
    ]

    try {
      for (const [lng, dict] of locales) {
        await act(async () => {
          await i18n.changeLanguage(lng)
        })
        act(() => {
          root.render(createElement(ToolAnswerInline, { notes }))
        })
        expect(container.querySelector('[data-tool-answer="allowed"]')?.textContent).toBe(
          dict.answerAllowed
        )
        expect(container.querySelector('[data-tool-answer="remembered"]')?.textContent).toBe(
          dict.answerRemembered
        )
        expect(container.querySelector('[data-tool-answer="denied"]')?.textContent).toBe(
          dict.answerDenied
        )
        expect(container.querySelector('[data-tool-answer="feedback"]')?.textContent).toBe(
          `${dict.answerFeedback}note`
        )
      }
    } finally {
      await act(async () => {
        await i18n.changeLanguage('en')
      })
    }
  })
})
