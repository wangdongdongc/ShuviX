// @vitest-environment jsdom
/**
 * `AssistantBubble` 流式思考与流式工具并入过程区（jsdom）：
 *
 *  - DOM-AB-01 无流式正文时，流式思考 + 等待中工具 + 生成中工具与前序步骤合为同一个步骤组；
 *  - DOM-AB-02 无流式正文且整体仅 1 步流式内容时保持单行，第 2 步起合组；
 *  - DOM-AB-03 已有流式正文后，流式思考留在正文前过程区、流式工具留在正文下方；
 *  - DOM-AB-04 待人工确认与审查中工具留在步骤组内不单独露出；
 *  - DOM-AB-05 中间文本与已落定 `show_image` 切段回归；
 *  - DOM-AB-06 流式态退出、空白思考过滤与二次收口保护。
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import i18n from 'i18next'
import { initReactI18next } from 'react-i18next'
import en from '@shuvix/chat-protocol/i18n/locales/en.json'
import type { AssistantMessage } from '@shuvix/chat-protocol/types/chatMessage'
import type { InputRequest } from '@shuvix/chat-protocol/types/inputRequest'
import type { ToolPresentation } from '@shuvix/chat-protocol/types/toolPresentation'

vi.mock('@shuvix/chat-ui', () => ({ getHostApi: () => null }))

import { useChatStore } from '../../../stores/chatStore'
import { emptyStream, type SessionStreamState } from '../../../stores/viewDerivation'
import { MediaUrlProvider } from '../../../host/mediaUrl'
import { AssistantBubble } from '../AssistantBubble'
import { streamingPlaceholder } from '../conversationItems'
import { assistant, resetStore, text, toolBlock } from '../../../__tests__/support/views'

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true

const SID = 's1'
const PRESENTATIONS: Record<string, ToolPresentation> = {
  read: { label: 'Read', icon: 'FileText' },
  write: { label: 'Write', icon: 'FilePen' },
  bash: { label: 'Bash', icon: 'Terminal' },
  show_image: { label: 'Show Image', icon: 'Image' }
}

let container: HTMLDivElement
let root: Root

function setStream(patch: Partial<SessionStreamState>): void {
  act(() => {
    useChatStore.setState((s) => ({
      sessionStreams: {
        ...s.sessionStreams,
        [SID]: { ...(s.sessionStreams[SID] ?? emptyStream(true)), ...patch }
      }
    }))
  })
}

function renderBubble(
  msgs: AssistantMessage[],
  opts: { isStreaming?: boolean; withMediaUrl?: boolean } = {}
): void {
  const el = createElement(AssistantBubble, {
    msgs,
    ...(opts.isStreaming === undefined ? {} : { isStreaming: opts.isStreaming })
  })
  act(() => {
    root.render(
      opts.withMediaUrl
        ? createElement(MediaUrlProvider, { value: ({ path }) => ({ url: `mock://${path}` }) }, el)
        : el
    )
  })
}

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
    resources: { en: { translation: en } },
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

afterEach(() => {
  act(() => root.unmount())
  container.remove()
})

describe('AssistantBubble —— 流式思考与流式工具并入过程区（DOM-AB-01…DOM-AB-06）', () => {
  it('DOM-AB-01 无流式正文时，流式思考 + 等待中工具 + 生成中工具与前序步骤合为同一个步骤组', () => {
    setStream({
      content: '',
      thinking: 'plan...',
      completedStreamingToolCalls: [{ toolName: 'read', args: { path: 'b.ts' } }],
      streamingToolCall: { toolName: 'write', argsText: '{"path":"c.ts"' }
    })

    const msgs = [
      assistant('a1', [toolBlock('t1', 'read', { path: 'a.ts' }, { result: 'ok' })], SID),
      streamingPlaceholder(SID)
    ]
    renderBubble(msgs, { isStreaming: true })

    const rail = container.querySelector('[data-process-rail]')
    expect(rail).not.toBeNull()
    const groups = rail!.querySelectorAll('[data-step-group]')
    expect(groups).toHaveLength(1)
    expect(groups[0].getAttribute('data-group-size')).toBe('4')

    // 过程区外无独立思考块或工具行
    const outsideThinking = [...container.querySelectorAll('[data-thinking-block]')].filter(
      (el) => !rail!.contains(el)
    )
    const outsideTools = [...container.querySelectorAll('[data-tool-name]')].filter(
      (el) => !rail!.contains(el)
    )
    expect(outsideThinking).toHaveLength(0)
    expect(outsideTools).toHaveLength(0)

    // 展开后可见 4 条对应状态的子行，且思考块因已有 completedStreamingToolCalls 不再带生成中脉冲
    const toggleBtn = groups[0].querySelector<HTMLButtonElement>(':scope > button')!
    act(() => toggleBtn.click())

    const thinkingEl = groups[0].querySelector('[data-thinking-block]')
    expect(thinkingEl).not.toBeNull()
    expect(thinkingEl!.querySelector('.animate-pulse')).toBeNull()
    expect(groups[0].querySelectorAll('[data-tool-status="done"]')).toHaveLength(1)
    expect(groups[0].querySelectorAll('[data-tool-status="pending"]')).toHaveLength(1)
    expect(groups[0].querySelectorAll('[data-tool-status="generating"]')).toHaveLength(1)
  })

  it('DOM-AB-02 无流式正文且整体仅 1 步流式内容时保持单行，第 2 步起合组', () => {
    // ① 仅 streamingThinking → 单个 [data-thinking-block]，无 [data-step-group]
    setStream({
      content: '',
      thinking: 'only thinking',
      completedStreamingToolCalls: [],
      streamingToolCall: null
    })
    renderBubble([streamingPlaceholder(SID)], { isStreaming: true })
    expect(container.querySelectorAll('[data-step-group]')).toHaveLength(0)
    expect(container.querySelectorAll('[data-thinking-block]')).toHaveLength(1)
    expect(container.querySelector('[data-thinking-block] .animate-pulse')).not.toBeNull()

    // ② 仅 streamingToolCall → 单个 [data-tool-status="generating"]，无 [data-step-group]
    setStream({
      content: '',
      thinking: '',
      completedStreamingToolCalls: [],
      streamingToolCall: { toolName: 'read', argsText: '{"path":"a.ts"' }
    })
    expect(container.querySelectorAll('[data-step-group]')).toHaveLength(0)
    expect(container.querySelectorAll('[data-tool-status="generating"]')).toHaveLength(1)

    // ③ 1 条 completedStreamingToolCalls + 1 条 streamingToolCall → 1 个 [data-step-group][data-group-size="2"]
    setStream({
      content: '',
      thinking: '',
      completedStreamingToolCalls: [{ toolName: 'read', args: { path: 'a.ts' } }],
      streamingToolCall: { toolName: 'write', argsText: '{"path":"b.ts"' }
    })
    const groups = container.querySelectorAll('[data-step-group]')
    expect(groups).toHaveLength(1)
    expect(groups[0].getAttribute('data-group-size')).toBe('2')
  })

  it('DOM-AB-03 已有流式正文后，流式思考留在正文前过程区、流式工具留在正文下方', () => {
    setStream({
      thinking: 'plan...',
      content: '这是正文',
      completedStreamingToolCalls: [{ toolName: 'read', args: { path: 'b.ts' } }],
      streamingToolCall: { toolName: 'write', argsText: '{"path":"c.ts"' }
    })

    const msgs = [
      assistant('a1', [toolBlock('t1', 'read', { path: 'a.ts' }, { result: 'ok' })], SID),
      streamingPlaceholder(SID)
    ]
    renderBubble(msgs, { isStreaming: true })

    const rail = container.querySelector('[data-process-rail]')
    const body = container.querySelector('.markdown-body')
    expect(rail).not.toBeNull()
    expect(body).not.toBeNull()
    expect(body!.textContent).toContain('这是正文')

    // [data-process-rail] 在 .markdown-body 之前且含 [data-step-group][data-group-size="2"]
    expect(rail!.compareDocumentPosition(body!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    const groups = rail!.querySelectorAll('[data-step-group]')
    expect(groups).toHaveLength(1)
    expect(groups[0].getAttribute('data-group-size')).toBe('2')

    // .markdown-body 之后渲染 pending 与 generating 工具行
    const pendingEl = container.querySelector('[data-tool-status="pending"]')
    const generatingEl = container.querySelector('[data-tool-status="generating"]')
    expect(pendingEl).not.toBeNull()
    expect(generatingEl).not.toBeNull()
    expect(rail!.contains(pendingEl)).toBe(false)
    expect(rail!.contains(generatingEl)).toBe(false)
    expect(
      body!.compareDocumentPosition(pendingEl!) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy()
    expect(
      body!.compareDocumentPosition(generatingEl!) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy()
  })

  it('DOM-AB-04 待人工确认与审查中工具留在步骤组内不单独露出', () => {
    setStream({ content: '' })
    useChatStore.setState({
      sessionPendingInputs: { [SID]: [approvalReq('t-run')] }
    })

    const msgs = [
      assistant(
        'a1',
        [
          toolBlock('t-done', 'read', { path: 'a.ts' }, { result: 'ok' }),
          toolBlock('t-run', 'bash', { description: 'run cmd' })
        ],
        SID
      ),
      streamingPlaceholder(SID)
    ]
    renderBubble(msgs, { isStreaming: true })

    const rail = container.querySelector('[data-process-rail]')!
    const group = rail.querySelector('[data-step-group]')!
    expect(rail.querySelectorAll('[data-step-group]')).toHaveLength(1)
    expect(group.getAttribute('data-group-size')).toBe('2')
    const outsideTools = [...container.querySelectorAll('[data-tool-name]')].filter(
      (el) => !group.contains(el)
    )
    expect(outsideTools).toHaveLength(0)
    expect(group.querySelector('[data-step-pending-input]')).not.toBeNull()

    // 切换为审查中
    act(() => {
      useChatStore.setState({
        sessionPendingInputs: { [SID]: [] },
        sessionToolExecutions: {
          [SID]: [
            {
              toolCallId: 't-run',
              toolName: 'bash',
              args: {},
              status: 'running',
              reviewing: true
            }
          ]
        }
      })
    })
    expect(rail.querySelectorAll('[data-step-group]')).toHaveLength(1)
    expect(group.querySelector('[data-step-pending-input]')).toBeNull()
    expect(group.querySelector('[data-tool-reviewing]')).not.toBeNull()
    const outsideToolsAfter = [...container.querySelectorAll('[data-tool-name]')].filter(
      (el) => !group.contains(el)
    )
    expect(outsideToolsAfter).toHaveLength(0)
  })

  it('DOM-AB-05 中间文本与已落定 show_image 切段回归', async () => {
    setStream({
      content: '',
      streamingToolCall: { toolName: 'write', argsText: '{"path":"out.ts"' }
    })

    // ① [done1, text('中间说明'), done2] + streamingToolCall
    const done1 = toolBlock('t1', 'read', { path: 'a.ts' }, { result: 'A' })
    const done2 = toolBlock('t2', 'read', { path: 'b.ts' }, { result: 'B' })
    renderBubble(
      [assistant('a1', [done1, text('中间说明'), done2], SID), streamingPlaceholder(SID)],
      { isStreaming: true }
    )

    const rail1 = container.querySelector('[data-process-rail]')!
    const groups1 = rail1.querySelectorAll('[data-step-group]')
    expect(groups1).toHaveLength(1)
    expect(groups1[0].getAttribute('data-group-size')).toBe('2')
    const standaloneTools1 = [...rail1.querySelectorAll('[data-tool-name]')].filter(
      (el) => !groups1[0].contains(el)
    )
    expect(standaloneTools1).toHaveLength(1)
    expect(standaloneTools1[0].getAttribute('data-tool-name')).toBe('read')
    expect(rail1.querySelector('.markdown-body')?.textContent).toContain('中间说明')

    // ② [done1, settledShowImage, done2] + streamingToolCall（包 MediaUrlProvider）
    const snapFile = `${'a'.repeat(64)}.png`
    const settledShowImage = toolBlock(
      'si-1',
      'show_image',
      { images: [{ path: '/tmp/a.png', caption: 'preview' }] },
      {
        result: 'Shown 1 image to the user',
        details: {
          type: 'show_image',
          images: [{ file: snapFile, mimeType: 'image/png', source: '/tmp/a.png', bytes: 128 }]
        }
      }
    )
    renderBubble(
      [assistant('a2', [done1, settledShowImage, done2], SID), streamingPlaceholder(SID)],
      { isStreaming: true, withMediaUrl: true }
    )
    await act(async () => {
      await Promise.resolve()
    })

    const rail2 = container.querySelector('[data-process-rail]')!
    const groups2 = rail2.querySelectorAll('[data-step-group]')
    expect(groups2).toHaveLength(1)
    expect(groups2[0].getAttribute('data-group-size')).toBe('2')
    const shownImages = rail2.querySelector('[data-shown-images]')
    expect(shownImages).not.toBeNull()
    expect(groups2[0].contains(shownImages)).toBe(false)
    const standaloneTools2 = [...rail2.querySelectorAll('[data-tool-name]')].filter(
      (el) => !groups2[0].contains(el)
    )
    expect(standaloneTools2).toHaveLength(1)
  })

  it('DOM-AB-06 流式态退出、空白思考过滤与二次收口保护', () => {
    // ① isStreaming 切回 false 后不再渲染残留流式步骤
    setStream({
      content: '',
      thinking: 'live thought',
      streamingToolCall: { toolName: 'read', argsText: '{"path":"a.ts"' }
    })
    renderBubble([streamingPlaceholder(SID)], { isStreaming: true })
    expect(container.querySelector('[data-step-group]')?.getAttribute('data-group-size')).toBe('2')

    renderBubble([assistant('a1', [text('final done')], SID)], { isStreaming: false })
    expect(container.querySelector('[data-process-rail]')).toBeNull()
    expect(container.querySelector('[data-step-group]')).toBeNull()
    expect(container.querySelector('[data-thinking-block]')).toBeNull()
    expect(container.querySelector('[data-tool-status="generating"]')).toBeNull()
    expect(container.querySelector('.markdown-body')?.textContent).toContain('final done')

    // ② streamingThinking 仅含空白字符时被过滤，不与前序工具误合组
    setStream({
      content: '',
      thinking: '   \n  ',
      completedStreamingToolCalls: [],
      streamingToolCall: null
    })
    renderBubble(
      [
        assistant('a2', [toolBlock('t1', 'read', { path: 'a.ts' }, { result: 'ok' })], SID),
        streamingPlaceholder(SID)
      ],
      { isStreaming: true }
    )
    expect(container.querySelector('[data-step-group]')).toBeNull()
    expect(container.querySelector('[data-thinking-block]')).toBeNull()
    expect(
      container.querySelectorAll('[data-tool-name="read"][data-tool-status="done"]')
    ).toHaveLength(1)

    // ③ isStreaming: true 时不触发 [data-process-summary]（即使满足 ≥3 行且 ≥6 步 + 有正文）
    const longProcess = assistant(
      'a3',
      [
        toolBlock('p1', 'read', { path: '1.ts' }, { result: '1' }),
        toolBlock('p2', 'read', { path: '2.ts' }, { result: '2' }),
        text('mid 1'),
        toolBlock('p3', 'read', { path: '3.ts' }, { result: '3' }),
        toolBlock('p4', 'read', { path: '4.ts' }, { result: '4' }),
        text('mid 2'),
        toolBlock('p5', 'read', { path: '5.ts' }, { result: '5' }),
        toolBlock('p6', 'read', { path: '6.ts' }, { result: '6' })
      ],
      SID
    )
    setStream({ content: 'streaming final answer', thinking: '', streamingToolCall: null })
    renderBubble([longProcess, streamingPlaceholder(SID)], { isStreaming: true })
    expect(container.querySelector('[data-process-summary]')).toBeNull()

    // 正对照：切回 isStreaming: false + 终答消息后，二次收口生效
    renderBubble([longProcess, assistant('a4', [text('streaming final answer')], SID)], {
      isStreaming: false
    })
    const summaryEl = container.querySelector('[data-process-summary]')
    expect(summaryEl).not.toBeNull()
    expect(summaryEl!.getAttribute('data-process-state')).toBe('collapsed')
  })
})
