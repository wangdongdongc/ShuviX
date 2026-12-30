// @vitest-environment jsdom
/**
 * 首轮多工具调用步骤折叠回归（jsdom）—— `AssistantBubble` 底部实时工具与过程区合并行不扇出：
 *
 *  - LTG-01 底部流式工具 1→2→1 全程只占 1 个顶层步骤位；
 *  - LTG-02 正文出现 / held 帧 / 落盘切换时工具行不扇出；
 *  - LTG-03 四状态（done / running / pending / generating）混合入过程区同一组；
 *  - LTG-04 过程区组增长不重挂载，展开态与子行详情保持；
 *  - LTG-05 真实 `applySessionView` 七帧生命周期（经 `TurnCardProbe` 模拟 MessageRenderer 接线）不扇出。
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, useMemo } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import i18n from 'i18next'
import { initReactI18next } from 'react-i18next'
import en from '@shuvix/chat-protocol/i18n/locales/en.json'
import type { AssistantMessage } from '@shuvix/chat-protocol/types/chatMessage'
import type { ToolPresentation } from '@shuvix/chat-protocol/types/toolPresentation'

vi.mock('@shuvix/chat-ui', () => ({ getHostApi: () => null }))

import { applySessionView, selectIsStreaming, useChatStore } from '../../../stores/chatStore'
import { emptyStream, type SessionStreamState } from '../../../stores/viewDerivation'
import { AssistantBubble } from '../AssistantBubble'
import { buildVisibleItems, streamingPlaceholder } from '../conversationItems'
import {
  assistant,
  liveCard,
  resetStore,
  text,
  toolBlock,
  user,
  V
} from '../../../__tests__/support/views'

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true

const SID = 's1'
const CARD_KEY = 'turn:1.0'

const PRESENTATIONS: Record<string, ToolPresentation> = {
  read: { label: 'Read', icon: 'FileText' },
  write: { label: 'Write', icon: 'FilePen' },
  bash: { label: 'Bash', icon: 'Terminal' },
  grep: { label: 'Grep', icon: 'Search' }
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

function renderBubble(msgs: AssistantMessage[], isStreaming = true): void {
  act(() => {
    root.render(<AssistantBubble msgs={msgs} isStreaming={isStreaming} />)
  })
}

/** 与 MessageRenderer 对助手卡段的接线一致：msgs + isStreamingPlaceholder */
function TurnCardProbe(): React.JSX.Element | null {
  const messages = useChatStore((s) => s.messages)
  const isStreaming = useChatStore(selectIsStreaming)
  const items = useMemo(() => buildVisibleItems(messages, isStreaming), [messages, isStreaming])
  const item = items.find((it) => it.key === CARD_KEY && it.msgs)
  if (!item || !item.msgs) return null
  return <AssistantBubble msgs={item.msgs} isStreaming={item.isStreamingPlaceholder} />
}

/** 顶层步骤项：未被祖先 [data-step-group] 包住的组根或工具行 */
function topLevelToolItems(): HTMLElement[] {
  return [...container.querySelectorAll<HTMLElement>('[data-step-group], [data-tool-name]')].filter(
    (el) => !el.parentElement?.closest('[data-step-group]')
  )
}

/** 组外独立工具行 */
function standaloneToolRows(): HTMLElement[] {
  return topLevelToolItems().filter((el) => el.hasAttribute('data-tool-name'))
}

function expandGroup(g: Element): void {
  if (g.getAttribute('data-group-state') !== 'expanded') {
    act(() => {
      g.querySelector<HTMLButtonElement>(':scope > button')!.click()
    })
  }
}

function collapseGroup(g: Element): void {
  if (g.getAttribute('data-group-state') !== 'collapsed') {
    act(() => {
      g.querySelector<HTMLButtonElement>(':scope > button')!.click()
    })
  }
}

function childSignature(g: Element): Array<[string | null, string | null]> {
  return [...g.querySelectorAll('[data-tool-name]')].map((el) => [
    el.getAttribute('data-tool-name'),
    el.getAttribute('data-tool-status')
  ])
}

function childStatuses(g: Element): Array<string | null> {
  return [...g.querySelectorAll('[data-tool-name]')].map((el) =>
    el.getAttribute('data-tool-status')
  )
}

function railGroups(): HTMLElement[] {
  return [...container.querySelectorAll<HTMLElement>('[data-process-rail] [data-step-group]')]
}

function bottomGroups(): HTMLElement[] {
  return [...container.querySelectorAll<HTMLElement>('[data-live-tool-groups] [data-step-group]')]
}

function bottomBox(): HTMLElement | null {
  return container.querySelector<HTMLElement>('[data-live-tool-groups]')
}

function bodyWith(textPart: string): HTMLElement {
  const el = [...container.querySelectorAll<HTMLElement>('.markdown-body')].find((node) =>
    node.textContent?.includes(textPart)
  )
  expect(el, `.markdown-body 应包含 ${textPart}`).toBeTruthy()
  return el!
}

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

describe('AssistantBubble —— 多工具折叠不扇出回归（LTG-01…LTG-05）', () => {
  it('LTG-01 底部流式工具 1→2→1 全程只占 1 个顶层步骤位', () => {
    renderBubble([streamingPlaceholder(SID)], true)

    // F1：仅 1 个生成中的 grep，底部不成组，单占 1 个顶层步骤位
    setStream({
      content: '先查一下',
      completedStreamingToolCalls: [],
      streamingToolCall: { toolName: 'grep', argsText: '{"pattern":"foo"' }
    })
    const bottom = bottomBox()
    expect(bottom).not.toBeNull()
    expect(bottom!.querySelectorAll('[data-step-group]')).toHaveLength(0)
    expect(
      container.querySelectorAll('[data-tool-name="grep"][data-tool-status="generating"]')
    ).toHaveLength(1)
    expect(topLevelToolItems()).toHaveLength(1)
    expect(standaloneToolRows()).toHaveLength(1)
    const body = bodyWith('先查一下')
    expect(
      body.compareDocumentPosition(standaloneToolRows()[0]!) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy()
    expect(standaloneToolRows()[0]!.closest('[data-process-rail]')).toBeNull()

    // F2：底部 1 pending + 1 generating → 折成 1 个 size 2 的组
    setStream({ completedStreamingToolCalls: [{ toolName: 'read', args: { path: 'a.ts' } }] })
    expect(bottomGroups()).toHaveLength(1)
    const group = bottomGroups()[0]!
    expect(group.getAttribute('data-group-size')).toBe('2')
    expect(group.getAttribute('data-group-state')).toBe('collapsed')
    expect(group.querySelectorAll('[data-tool-name]')).toHaveLength(0)
    expect(topLevelToolItems()).toHaveLength(1)
    expect(standaloneToolRows()).toHaveLength(0)
    expandGroup(group)
    expect(childSignature(group)).toEqual([
      ['read', 'pending'],
      ['grep', 'generating']
    ])

    // F3：generating 消失后只剩 1 个 pending → 回到单行、仍只占 1 个顶层步骤位
    setStream({
      completedStreamingToolCalls: [{ toolName: 'read', args: { path: 'a.ts' } }],
      streamingToolCall: null
    })
    expect(bottomGroups()).toHaveLength(0)
    expect(bottomBox()!.querySelectorAll('[data-tool-status="pending"]')).toHaveLength(1)
    expect(bottomBox()!.querySelectorAll('[data-tool-status="generating"]')).toHaveLength(0)
    expect(topLevelToolItems()).toHaveLength(1)
  })

  it('LTG-02 正文出现 / held 帧 / 落盘切换时工具行不扇出', () => {
    const liveMsgs = [streamingPlaceholder(SID)]

    // F1：无正文 → 实时工具进过程区组
    setStream({
      content: '',
      completedStreamingToolCalls: [{ toolName: 'read', args: { path: 'a.ts' } }],
      streamingToolCall: { toolName: 'write', argsText: '{"path":"b.ts"' }
    })
    renderBubble(liveMsgs, true)
    expect(bottomBox()).toBeNull()
    expect(railGroups()).toHaveLength(1)
    expect(railGroups()[0]!.getAttribute('data-group-size')).toBe('2')
    expect(topLevelToolItems()).toHaveLength(1)

    // F2：正文出现 → 底部 1 个 size 2 折叠组，过程区组撤下
    setStream({ content: '先看这两个文件' })
    expect(bottomGroups()).toHaveLength(1)
    expect(bottomGroups()[0]!.getAttribute('data-group-size')).toBe('2')
    expect(bottomGroups()[0]!.getAttribute('data-group-state')).toBe('collapsed')
    expect(railGroups()).toHaveLength(0)
    expect(topLevelToolItems()).toHaveLength(1)
    expect(standaloneToolRows()).toHaveLength(0)
    expect(
      bodyWith('先看这两个文件').compareDocumentPosition(bottomGroups()[0]!) &
        Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy()

    // F3：store 正文清空但 msgs 引用不变 → held 留住正文与底部组
    setStream({ content: '' })
    expect(bodyWith('先看这两个文件')).toBeTruthy()
    expect(bottomGroups()).toHaveLength(1)
    expect(bottomGroups()[0]!.getAttribute('data-group-size')).toBe('2')
    expect(railGroups()).toHaveLength(0)
    expect(topLevelToolItems()).toHaveLength(1)

    // F4：工具块落盘执行 → 回到 rail 内 1 个 size 2 组，子状态 running
    setStream({
      content: '',
      completedStreamingToolCalls: [],
      streamingToolCall: null
    })
    renderBubble(
      [
        assistant(
          'a1',
          [toolBlock('t1', 'read', { path: 'a.ts' }), toolBlock('t2', 'write', { path: 'b.ts' })],
          SID
        ),
        streamingPlaceholder(SID)
      ],
      true
    )
    expect(railGroups()).toHaveLength(1)
    expect(railGroups()[0]!.getAttribute('data-group-size')).toBe('2')
    expect(bottomBox()).toBeNull()
    expect(topLevelToolItems()).toHaveLength(1)
    expandGroup(railGroups()[0]!)
    expect(childStatuses(railGroups()[0]!)).toEqual(['running', 'running'])
  })

  it('LTG-03 done / running / pending / generating 四状态混合入过程区同一组', () => {
    setStream({
      content: '',
      thinking: '',
      completedStreamingToolCalls: [{ toolName: 'bash', args: { command: 'echo hi' } }],
      streamingToolCall: { toolName: 'write', argsText: '{"path":"c.ts"' }
    })
    const msgs = [
      assistant(
        'a1',
        [
          toolBlock('t1', 'read', { path: 'a.ts' }, { result: 'ok' }),
          toolBlock('t2', 'grep', { pattern: 'x' })
        ],
        SID
      ),
      streamingPlaceholder(SID)
    ]
    renderBubble(msgs, true)

    const groups = container.querySelectorAll('[data-step-group]')
    expect(groups).toHaveLength(1)
    const group = groups[0] as HTMLElement
    expect(group.closest('[data-process-rail]')).not.toBeNull()
    expect(group.getAttribute('data-group-size')).toBe('4')
    expect(group.querySelector('[data-group-count]')?.textContent).toBe('4')
    expect(group.getAttribute('data-group-state')).toBe('collapsed')
    expect(group.querySelectorAll('[data-tool-name]')).toHaveLength(0)
    expect(standaloneToolRows()).toHaveLength(0)

    expandGroup(group)
    expect(childSignature(group)).toEqual([
      ['read', 'done'],
      ['grep', 'running'],
      ['bash', 'pending'],
      ['write', 'generating']
    ])
  })

  it('LTG-04 过程区组增长不重挂载，展开态与子行详情保持', () => {
    const b1 = toolBlock('t1', 'read', { path: 'a.ts' }, { result: 'ok' })
    const b2 = toolBlock('t2', 'read', { path: 'b.ts' })
    setStream({ content: '' })
    renderBubble([assistant('a1', [b1, b2], SID), streamingPlaceholder(SID)], true)

    // F1：展开组并展开第 2 个子工具行的详情
    expect(railGroups()).toHaveLength(1)
    const node1 = railGroups()[0]!
    expect(node1.getAttribute('data-group-size')).toBe('2')
    expandGroup(node1)
    const secondRow = node1.querySelectorAll('[data-tool-name]')[1]!
    act(() => {
      secondRow.querySelector<HTMLButtonElement>(':scope > button')!.click()
    })
    expect(secondRow.querySelector('[data-tool-detail]')).not.toBeNull()
    expect(node1.getAttribute('data-group-state')).toBe('expanded')

    // F2：落盘块加 1 个、再加 1 个 generating 流式工具 → size 4，组与子行详情不重挂
    const b3 = toolBlock('t3', 'read', { path: 'c.ts' })
    const a1b = assistant('a1b', [b1, b2, b3], SID)
    setStream({ streamingToolCall: { toolName: 'grep', argsText: '{"pattern":"x"' } })
    renderBubble([a1b, streamingPlaceholder(SID)], true)
    expect(railGroups()[0]!).toBe(node1)
    expect(node1.getAttribute('data-group-size')).toBe('4')
    expect(node1.getAttribute('data-group-state')).toBe('expanded')
    expect(node1.querySelectorAll('[data-tool-name]')).toHaveLength(4)
    expect(
      node1.querySelectorAll('[data-tool-name]')[1]!.querySelector('[data-tool-detail]')
    ).not.toBeNull()

    // F3：仅流式参数续推 → 组节点不变、仍展开、仍 4 行
    setStream({ streamingToolCall: { toolName: 'grep', argsText: '{"pattern":"xyz"' } })
    expect(railGroups()[0]!).toBe(node1)
    expect(node1.getAttribute('data-group-state')).toBe('expanded')
    expect(node1.querySelectorAll('[data-tool-name]')).toHaveLength(4)
  })

  it('LTG-05 真实 applySessionView 七帧生命周期不扇出', () => {
    resetStore(SID)
    act(() => {
      root.render(<TurnCardProbe />)
    })

    const u1 = user('u1', 'go')
    const tb1 = toolBlock('t1', 'read', { path: 'a.ts' })
    const tb2 = toolBlock('t2', 'write', { path: 'b.ts' })
    const tb3 = toolBlock('t3', 'bash', { command: 'ls' })
    const a1 = assistant('a1', [tb1, tb2], SID)
    const runs12 = { t1: { status: 'running' as const }, t2: { status: 'running' as const } }
    const push = (view: Parameters<typeof V>[1]): void => {
      act(() => applySessionView(SID, V(SID, view)))
    }

    // F1：实时卡两个工具块、toolRuns 为空 → 1 completed + 1 generating，并入 rail 1 组
    push({
      messages: [u1],
      live: liveCard(1, [tb1, tb2], {
        t1: '{"path":"a.ts"}',
        t2: '{"path":"b.ts"}'
      }),
      toolRuns: {},
      run: { state: 'busy' }
    })
    const stream1 = useChatStore.getState().sessionStreams[SID]
    expect(stream1?.completedStreamingToolCalls).toHaveLength(1)
    expect(stream1?.streamingToolCall).not.toBeNull()
    expect(railGroups()).toHaveLength(1)
    expect(railGroups()[0]!.getAttribute('data-group-size')).toBe('2')
    expect(standaloneToolRows()).toHaveLength(0)
    expect(topLevelToolItems()).toHaveLength(1)

    // F2：t2 参数原文半截帧 → 仍 1 组 size 2、只占 1 个顶层步骤位
    push({
      messages: [u1],
      live: liveCard(1, [tb1, tb2], {
        t1: '{"path":"a.ts"}',
        t2: '{"path":"b.ts",'
      }),
      toolRuns: {},
      run: { state: 'busy' }
    })
    expect(railGroups()).toHaveLength(1)
    expect(railGroups()[0]!.getAttribute('data-group-size')).toBe('2')
    expect(topLevelToolItems()).toHaveLength(1)

    // F3：实时卡出现正文 → 底部 1 组 size 2 在正文之后，rail 内无组
    push({
      messages: [u1],
      live: liveCard(1, [text('并行处理'), tb1, tb2], {
        t1: '{"path":"a.ts"}',
        t2: '{"path":"b.ts"}'
      }),
      toolRuns: {},
      run: { state: 'busy' }
    })
    expect(bottomGroups()).toHaveLength(1)
    expect(bottomGroups()[0]!.getAttribute('data-group-size')).toBe('2')
    expect(
      bodyWith('并行处理').compareDocumentPosition(bottomGroups()[0]!) &
        Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy()
    expect(railGroups()).toHaveLength(0)
    expect(topLevelToolItems()).toHaveLength(1)

    // F4：t1/t2 落盘且 toolRuns 标 running、live 清空 → 回 rail 1 组 size 2
    push({
      messages: [u1, a1],
      live: null,
      toolRuns: runs12,
      run: { state: 'busy' }
    })
    expect(railGroups()).toHaveLength(1)
    expect(railGroups()[0]!.getAttribute('data-group-size')).toBe('2')
    expect(bottomBox()).toBeNull()
    expect(topLevelToolItems()).toHaveLength(1)
    const nodeCommitted = railGroups()[0]!
    expandGroup(nodeCommitted)
    expect(childStatuses(nodeCommitted)).toEqual(['running', 'running'])

    // F5：新一轮实时卡 t3 生成中 → 并入同一 rail 组（首块仍 t1、key 不变），节点与展开态保持
    push({
      messages: [u1, a1],
      live: liveCard(2, [tb3], { t3: '{"command":"ls"}' }),
      toolRuns: runs12,
      run: { state: 'busy' }
    })
    expect(railGroups()).toHaveLength(1)
    expect(railGroups()[0]!.getAttribute('data-group-size')).toBe('3')
    expect(railGroups()[0]!).toBe(nodeCommitted)
    expect(nodeCommitted.getAttribute('data-group-state')).toBe('expanded')
    expect(childSignature(nodeCommitted)).toEqual([
      ['read', 'running'],
      ['write', 'running'],
      ['bash', 'generating']
    ])
    expect(topLevelToolItems()).toHaveLength(1)

    // F6：t3 落盘 + 终答实时正文「全部完成」→ 底部实时组为 null，rail 仍 1 组 size 3
    const a2 = assistant('a2', [tb3], SID)
    push({
      messages: [u1, a1, a2],
      live: liveCard(3, [text('全部完成')]),
      toolRuns: runs12,
      run: { state: 'busy' }
    })
    expect(bottomBox()).toBeNull()
    expect(railGroups()).toHaveLength(1)
    expect(railGroups()[0]!.getAttribute('data-group-size')).toBe('3')
    expect(bodyWith('全部完成')).toBeTruthy()
    expect(topLevelToolItems()).toHaveLength(1)

    // F7：工具全部回填结果、run idle → 操作行出现，组可折叠、展开后 3 行全 done
    const a1done = assistant(
      'a1done',
      [
        toolBlock('t1', 'read', { path: 'a.ts' }, { result: 'ok' }),
        toolBlock('t2', 'write', { path: 'b.ts' }, { result: 'ok' })
      ],
      SID
    )
    const a2done = assistant(
      'a2done',
      [toolBlock('t3', 'bash', { command: 'ls' }, { result: 'ok' })],
      SID
    )
    const a3 = assistant('a3', [text('全部完成')], SID)
    push({
      messages: [u1, a1done, a2done, a3],
      live: null,
      toolRuns: {},
      run: { state: 'idle' }
    })
    expect(container.querySelector('[data-message-actions]')).not.toBeNull()
    expect(railGroups()).toHaveLength(1)
    const finalGroup = railGroups()[0]!
    expect(finalGroup.getAttribute('data-group-size')).toBe('3')
    // 组自 F4 起保持展开，这里按用户操作折回收起态再验证默认折叠外观与展开结果
    collapseGroup(finalGroup)
    expect(finalGroup.getAttribute('data-group-state')).toBe('collapsed')
    expect(topLevelToolItems()).toHaveLength(1)
    expect(container.querySelectorAll('[data-tool-status="pending"]')).toHaveLength(0)
    expect(container.querySelectorAll('[data-tool-status="generating"]')).toHaveLength(0)
    expandGroup(finalGroup)
    expect(childStatuses(finalGroup)).toEqual(['done', 'done', 'done'])
    expect(container.querySelectorAll('[data-tool-status="pending"]')).toHaveLength(0)
    expect(container.querySelectorAll('[data-tool-status="generating"]')).toHaveLength(0)
    expect(topLevelToolItems()).toHaveLength(1)
  })
})
