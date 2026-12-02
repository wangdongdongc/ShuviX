// @vitest-environment jsdom
/**
 * `StepGroup` 折叠态实时进度与展开态实况（jsdom）：
 *
 *  - DOM-SG-01 折叠态行首图标 4 级优先级与状态降级（pending-input > reviewing > spinner > 无）；
 *  - DOM-SG-02 流式思考 / 流式工具（pending / generating）触发加载态，非生成态思考不触发；
 *  - DOM-SG-03 待确认 / 审查中状态隔离边界（跨 session / 非本组 id / 非 running 状态 / 合成 live key）；
 *  - DOM-SG-04 折叠态实时摘要优先级（最新活动步 / 思考 / 混合组与同名组无参回落）与落定切换；
 *  - DOM-SG-05 展开态逐条实况渲染、行头摘要回落、外部状态更新保持展开、再次点击收起；
 *  - DOM-SG-06 i18n 文案（zh / en / ja）下生成中思考摘要。
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import i18n from 'i18next'
import { initReactI18next } from 'react-i18next'
import en from '@shuvix/chat-protocol/i18n/locales/en.json'
import zh from '@shuvix/chat-protocol/i18n/locales/zh.json'
import ja from '@shuvix/chat-protocol/i18n/locales/ja.json'
import type { ToolPresentation } from '@shuvix/chat-protocol/types/toolPresentation'
import type { InputRequest } from '@shuvix/chat-protocol/types/inputRequest'

vi.mock('@shuvix/chat-ui', () => ({ getHostApi: () => null }))

import { useChatStore } from '../../../stores/chatStore'
import { resetStore, toolBlock } from '../../../__tests__/support/views'
import { StepGroup } from '../StepGroup'
import { makeLiveThinkingBlock, makeLiveToolBlock, type StepBlock } from '../stepGrouping'

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true

const SID = 's1'
const PRESENTATIONS: Record<string, ToolPresentation> = {
  read: { label: 'Read', icon: 'FileText' },
  bash: { label: 'Bash', icon: 'Terminal' },
  grep: { label: 'Grep', icon: 'Search' },
  doc_read: { label: 'Read Doc', icon: 'BookOpen' }
}

let container: HTMLDivElement
let root: Root

function renderGroup(blocks: StepBlock[]): void {
  act(() => {
    root.render(createElement(StepGroup, { blocks }))
  })
}

const groupRoot = (): HTMLElement => {
  const el = container.querySelector<HTMLElement>('[data-step-group]')
  expect(el).not.toBeNull()
  return el!
}
const headerBtn = (): HTMLButtonElement => {
  const btn = groupRoot().querySelector<HTMLButtonElement>(':scope > button')
  expect(btn).not.toBeNull()
  return btn!
}
const headerDetail = (): string => headerBtn().querySelector('.font-mono')?.textContent ?? ''
const pendingIcon = (): Element | null => headerBtn().querySelector('[data-step-pending-input]')
const reviewingIcon = (): Element | null => headerBtn().querySelector('[data-tool-reviewing]')
const spinIcon = (): Element | null => headerBtn().querySelector('.animate-spin')

const approvalReq = (id: string, toolName = 'bash'): InputRequest => ({
  id,
  kind: 'ask',
  toolName,
  createdAt: 0,
  command: 'echo hi'
})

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
  useChatStore.setState({ toolPresentations: PRESENTATIONS })
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(async () => {
  act(() => root.unmount())
  container.remove()
  if (i18n.language !== 'en') {
    await i18n.changeLanguage('en')
  }
})

describe('StepGroup —— 折叠态实时进度与展开态实况（DOM-SG-01…DOM-SG-06）', () => {
  it('DOM-SG-01 折叠态行首图标 4 级优先级与状态降级', () => {
    const done = toolBlock('t-done', 'read', { path: 'a.ts' }, { result: 'ok' })
    const runA = toolBlock('t-run-a', 'bash', { description: 'run A' })
    const runB = toolBlock('t-run-b', 'bash', { description: 'run B' })

    // ① 待确认 + 审查中 + 运行中同时存在 → 仅显示 [data-step-pending-input]
    useChatStore.setState({
      sessionPendingInputs: { [SID]: [approvalReq('t-run-a')] },
      sessionToolExecutions: {
        [SID]: [
          {
            toolCallId: 't-run-b',
            toolName: 'bash',
            args: {},
            status: 'running',
            reviewing: true
          }
        ]
      }
    })
    renderGroup([done, runA, runB])
    expect(pendingIcon()).not.toBeNull()
    expect(reviewingIcon()).toBeNull()
    expect(spinIcon()).toBeNull()

    // ② 清空 sessionPendingInputs → 降级为 [data-tool-reviewing]
    act(() => {
      useChatStore.setState({ sessionPendingInputs: { [SID]: [] } })
    })
    expect(pendingIcon()).toBeNull()
    expect(reviewingIcon()).not.toBeNull()
    expect(spinIcon()).toBeNull()

    // ③ 置 reviewing: false → 降级为 .animate-spin
    act(() => {
      useChatStore.setState({
        sessionToolExecutions: {
          [SID]: [
            {
              toolCallId: 't-run-b',
              toolName: 'bash',
              args: {},
              status: 'running',
              reviewing: false
            }
          ]
        }
      })
    })
    expect(pendingIcon()).toBeNull()
    expect(reviewingIcon()).toBeNull()
    expect(spinIcon()).not.toBeNull()

    // ④ 全部回填 result → 三类实时图标均消失
    renderGroup([
      done,
      toolBlock('t-run-a', 'bash', { description: 'run A' }, { result: 'ok' }),
      toolBlock('t-run-b', 'bash', { description: 'run B' }, { result: 'ok' })
    ])
    expect(pendingIcon()).toBeNull()
    expect(reviewingIcon()).toBeNull()
    expect(spinIcon()).toBeNull()
  })

  it('DOM-SG-02 流式思考 / 流式工具触发加载态；非生成态思考且其余已落定无加载态', () => {
    const done = toolBlock('r1', 'read', { path: 'a.ts' }, { result: 'ok' })

    // 流式思考（generating）
    renderGroup([done, makeLiveThinkingBlock('thinking...', true)])
    expect(spinIcon()).not.toBeNull()

    // 流式工具（generating）
    renderGroup([
      done,
      makeLiveToolBlock('read', {
        key: 'streaming-tc',
        status: 'generating',
        streamingArgsText: '{"path":"b.ts"'
      })
    ])
    expect(spinIcon()).not.toBeNull()

    // 流式工具（pending）
    renderGroup([
      done,
      makeLiveToolBlock('read', {
        key: 'completed-tc-0',
        status: 'pending',
        args: { path: 'b.ts' }
      })
    ])
    expect(spinIcon()).not.toBeNull()

    // 思考块 isGenerating: false 且其余块已落定 → 无加载态
    renderGroup([done, makeLiveThinkingBlock('done thinking', false)])
    expect(spinIcon()).toBeNull()
  })

  it('DOM-SG-03 待确认 / 审查中状态隔离边界', () => {
    const done = toolBlock('r1', 'read', { path: 'a.ts' }, { result: 'ok' })
    const running = toolBlock('run-1', 'bash', { description: 'run' })

    // ① sessionPendingInputs 挂在其他 sessionId → 不显示待确认图标
    useChatStore.setState({
      sessionPendingInputs: { 'other-sid': [approvalReq('run-1')] }
    })
    renderGroup([done, running])
    expect(pendingIcon()).toBeNull()
    expect(spinIcon()).not.toBeNull()

    // ①b sessionPendingInputs 挂在非本组 toolCallId → 不显示待确认图标
    act(() => {
      useChatStore.setState({
        sessionPendingInputs: { [SID]: [approvalReq('other-call-id')] }
      })
    })
    expect(pendingIcon()).toBeNull()
    expect(spinIcon()).not.toBeNull()

    // ② sessionToolExecutions 中 reviewing: true 但 status 为 'done' 或 'error' → 不显示审查中图标
    for (const status of ['done', 'error'] as const) {
      act(() => {
        useChatStore.setState({
          sessionPendingInputs: {},
          sessionToolExecutions: {
            [SID]: [
              {
                toolCallId: 'run-1',
                toolName: 'bash',
                args: {},
                status,
                reviewing: true
              }
            ]
          }
        })
      })
      expect(reviewingIcon(), `status=${status}`).toBeNull()
      expect(spinIcon(), `status=${status}`).not.toBeNull()
    }

    // ③ makeLiveToolBlock 合成 key 即使与 store 中 id 同名也不触发待确认/审查中图标
    const livePending = makeLiveToolBlock('bash', {
      key: 'completed-tc-0',
      status: 'pending',
      args: { description: 'wait' }
    })
    const liveGenerating = makeLiveToolBlock('bash', {
      key: 'streaming-tc',
      status: 'generating',
      streamingArgsText: '{"command":'
    })
    useChatStore.setState({
      sessionPendingInputs: { [SID]: [approvalReq('completed-tc-0')] },
      sessionToolExecutions: {
        [SID]: [
          {
            toolCallId: 'streaming-tc',
            toolName: 'bash',
            args: {},
            status: 'running',
            reviewing: true
          }
        ]
      }
    })
    renderGroup([done, livePending, liveGenerating])
    expect(pendingIcon()).toBeNull()
    expect(reviewingIcon()).toBeNull()
    expect(spinIcon()).not.toBeNull()
  })

  it('DOM-SG-04 折叠态实时摘要优先级与落定切换', () => {
    const doneA = toolBlock('r1', 'read', { path: 'a.ts' }, { result: 'A' })
    const runB = toolBlock('r2', 'read', { path: 'b.ts' })
    const runC = toolBlock('r3', 'read', { path: 'c.ts' })

    // ① [done(a.ts), running(b.ts)] → 摘要显示 b.ts
    renderGroup([doneA, runB])
    expect(headerDetail()).toBe('b.ts')

    // ② 多进行中步骤 → 优先显示最后一个活动步骤 c.ts
    renderGroup([doneA, runB, runC])
    expect(headerDetail()).toBe('c.ts')

    // ③ [done(a.ts), liveThinking(generating)] → 显示 steps.thinking
    renderGroup([doneA, makeLiveThinkingBlock('analyzing...', true)])
    expect(headerDetail()).toBe(en.steps.thinking)

    // ④ 混合组中无参数摘要的运行中工具回落为工具显示名
    renderGroup([doneA, toolBlock('d1', 'doc_read', {})])
    expect(headerDetail()).toBe('Read Doc')

    // ④b 同名工具组中无参数摘要的 generating 工具不重复输出工具名，回落既有摘要
    renderGroup([
      doneA,
      makeLiveToolBlock('read', {
        key: 'streaming-tc',
        status: 'generating',
        streamingArgsText: '{"pa'
      })
    ])
    expect(headerDetail()).toBe('a.ts')
    expect(headerDetail()).not.toContain('Read')

    // ⑤ 全部落定后切回常规去重汇总摘要
    renderGroup([doneA, toolBlock('r2', 'read', { path: 'b.ts' }, { result: 'B' })])
    expect(headerDetail()).toBe('a.ts · b.ts')
  })

  it('DOM-SG-05 展开态逐条实况渲染与折叠态保持', () => {
    const liveThinking = makeLiveThinkingBlock('planning next step', true)
    const doneTool = toolBlock('t-done', 'read', { path: 'a.ts' }, { result: 'ok' })
    const errorTool = toolBlock(
      't-err',
      'grep',
      { pattern: 'missing' },
      { result: 'no match', isError: true }
    )
    const runningTool = toolBlock('t-run', 'bash', { description: 'run tests' })
    const livePendingTool = makeLiveToolBlock('read', {
      key: 'completed-tc-0',
      status: 'pending',
      args: { path: 'b.ts' }
    })
    const liveGeneratingTool = makeLiveToolBlock('bash', {
      key: 'streaming-tc',
      status: 'generating',
      streamingArgsText: '{"command":"ls'
    })

    const initialBlocks: StepBlock[] = [
      liveThinking,
      doneTool,
      errorTool,
      runningTool,
      livePendingTool,
      liveGeneratingTool
    ]
    renderGroup(initialBlocks)
    // 折叠态行头摘要为最后一个活动步骤（无参 bash → 显示名 'Bash'）
    expect(groupRoot().getAttribute('data-group-state')).toBe('collapsed')
    expect(headerDetail()).toBe('Bash')

    // ① 点击展开 → 内部渲染思考块（含脉冲光标）与 5 种工具状态
    act(() => headerBtn().click())
    expect(groupRoot().getAttribute('data-group-state')).toBe('expanded')

    const thinkingEl = groupRoot().querySelector('[data-thinking-block]')
    expect(thinkingEl).not.toBeNull()
    expect(thinkingEl!.querySelector('.animate-pulse')).not.toBeNull()

    expect(groupRoot().querySelectorAll('[data-tool-status="done"]')).toHaveLength(1)
    expect(groupRoot().querySelectorAll('[data-tool-status="error"]')).toHaveLength(1)
    expect(groupRoot().querySelectorAll('[data-tool-status="running"]')).toHaveLength(1)
    expect(groupRoot().querySelectorAll('[data-tool-status="pending"]')).toHaveLength(1)
    expect(groupRoot().querySelectorAll('[data-tool-status="generating"]')).toHaveLength(1)

    // ② 展开后行头摘要回落常规汇总（不再是 liveDetail）
    expect(headerDetail()).toContain('a.ts')
    expect(headerDetail()).not.toBe('Bash')

    // ③ 外部更新 runningTool 为 done 时保持展开不自动折叠
    const updatedBlocks: StepBlock[] = [
      liveThinking,
      doneTool,
      errorTool,
      toolBlock('t-run', 'bash', { description: 'run tests' }, { result: 'passed' }),
      livePendingTool,
      liveGeneratingTool
    ]
    renderGroup(updatedBlocks)
    expect(groupRoot().getAttribute('data-group-state')).toBe('expanded')
    expect(groupRoot().querySelectorAll('[data-tool-status="done"]')).toHaveLength(2)
    expect(groupRoot().querySelectorAll('[data-tool-status="running"]')).toHaveLength(0)

    // ④ 再次点击收起回 collapsed
    act(() => headerBtn().click())
    expect(groupRoot().getAttribute('data-group-state')).toBe('collapsed')
  })

  it('DOM-SG-06 i18n 文案（zh / en / ja）：生成中思考摘要按语言渲染', async () => {
    const blocks: StepBlock[] = [
      toolBlock('r1', 'read', { path: 'a.ts' }, { result: 'ok' }),
      makeLiveThinkingBlock('thinking...', true)
    ]
    renderGroup(blocks)

    const cases: Array<[string, string]> = [
      ['zh', zh.steps.thinking],
      ['en', en.steps.thinking],
      ['ja', ja.steps.thinking]
    ]
    for (const [lng, expected] of cases) {
      await act(async () => {
        await i18n.changeLanguage(lng)
      })
      expect(headerDetail(), `lng=${lng}`).toBe(expected)
    }
  })
})
