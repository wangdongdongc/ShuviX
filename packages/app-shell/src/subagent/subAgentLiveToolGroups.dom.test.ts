// @vitest-environment jsdom
/**
 * SubSessionStream（派生 agent 转写视图）底部未落盘实时工具的合并与去重接力（SUB-LG-01…05）：
 *
 *  - SUB-LG-01 三来源（toolExecutions / completedStreamingToolCalls / streamingToolCall）两两跨源合并为一组；
 *  - SUB-LG-02 恰 1 个未落盘工具不凑组（单行的状态分别为 running / pending / generating）；
 *  - SUB-LG-03 有流式正文时 4 个混合来源仍合成 1 组且排在正文之后；
 *  - SUB-LG-04 展开一次后增长 / 参数续推 / 状态更新不重挂载、不收起；
 *  - SUB-LG-05 真实 `applyAgentView` + `useSubSessionStore` 生命周期：实时卡 → 工具进度 → 落盘去重接力。
 *
 * 包入口 `@shuvix/chat-ui` 用真的（不 mock）；文件是 `.ts`（app-shell 只收 `*.test.ts`），一律 createElement。
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { act, createElement, type JSX, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import i18n from 'i18next'
import { initReactI18next } from 'react-i18next'
import en from '@shuvix/chat-protocol/i18n/locales/en.json'
import type { AgentView } from '@shuvix/chat-protocol/types/sessionView'
import type { ToolPresentation } from '@shuvix/chat-protocol/types/toolPresentation'

import {
  ChatHostProvider,
  applyAgentView,
  useChatStore,
  useSubSessionStore,
  type ChatHostValue,
  type SubSessionState,
  type ToolExecution
} from '@shuvix/chat-ui'
import { SubSessionStream } from './SubAgentStream'
import { assistant, liveCard, toolBlock } from '../../../chat-ui/src/__tests__/support/views'

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true

const SUB_ID = 'sub-1'

const HOST: ChatHostValue = {
  appearance: { theme: 'light', darkTheme: 'd', lightTheme: 'l', fontSize: 14, focusMode: false },
  models: {
    activeProvider: '',
    activeModel: '',
    setActiveProvider: () => {},
    setActiveModel: () => {}
  },
  interactiveFigures: true
}

const PRESENTATIONS: Record<string, ToolPresentation> = {
  read: { label: 'Read', icon: 'FileText' },
  write: { label: 'Write', icon: 'FilePen' },
  bash: { label: 'Bash', icon: 'Terminal' },
  grep: { label: 'Grep', icon: 'Search' }
}

/** `extra` 盖在缺省值上；`status` 缺省 `'running'` */
const subOf = (
  streamingContent: string,
  isStreaming: boolean,
  extra: Partial<SubSessionState> = {}
): SubSessionState => ({
  subSessionId: SUB_ID,
  parentSessionId: 'parent-1',
  subAgentName: 'coding',
  displayName: 'Coding',
  description: '',
  systemPrompt: 'system',
  prompt: 'draw it',
  status: 'running',
  startedAt: 1,
  messages: [],
  streamingContent,
  streamingThinking: '',
  isStreaming,
  streamingToolCall: null,
  completedStreamingToolCalls: [],
  toolExecutions: [],
  ...extra
})

const HostProvider = ChatHostProvider as (props: {
  value: ChatHostValue
  children?: ReactNode
}) => JSX.Element

let container: HTMLDivElement
let root: Root

function showSub(sub: SubSessionState): void {
  act(() => {
    root.render(
      createElement(
        HostProvider,
        { value: HOST },
        createElement(SubSessionStream, { sub, focusLast: false })
      )
    )
  })
}

function show(
  streamingContent: string,
  isStreaming: boolean,
  extra: Partial<SubSessionState> = {}
): void {
  showSub(subOf(streamingContent, isStreaming, extra))
}

const exec = (
  toolCallId: string,
  toolName: string,
  args: Record<string, unknown>,
  status: ToolExecution['status'] = 'running',
  extra: Partial<ToolExecution> = {}
): ToolExecution => ({ toolCallId, toolName, args, status, ...extra })

/** 顶层步骤项：只数 [data-step-group] 与 [data-tool-name]，排除被组包住的子行 */
function topLevelToolItems(): HTMLElement[] {
  return [...container.querySelectorAll<HTMLElement>('[data-step-group], [data-tool-name]')].filter(
    (el) => !el.parentElement?.closest('[data-step-group]')
  )
}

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

function childSignature(g: Element): Array<[string | null, string | null]> {
  return [...g.querySelectorAll('[data-tool-name]')].map((el) => [
    el.getAttribute('data-tool-name'),
    el.getAttribute('data-tool-status')
  ])
}

const groups = (): HTMLElement[] => [
  ...container.querySelectorAll<HTMLElement>('[data-step-group]')
]

/** 真实 store 探针：订阅 useSubSessionStore 中派生出来的 SubSessionState 渲染 SubSessionStream */
function StoreSubProbe(): JSX.Element | null {
  const sub = useSubSessionStore((s) => s.subSessions[SUB_ID])
  return sub ? createElement(SubSessionStream, { sub, focusLast: false }) : null
}

function showStoreSub(): void {
  act(() => {
    useSubSessionStore.getState().register({
      subSessionId: SUB_ID,
      parentSessionId: 'parent-1',
      subAgentName: 'coding',
      displayName: 'Coding',
      description: '',
      systemPrompt: 'system',
      prompt: 'draw it'
    })
    root.render(createElement(HostProvider, { value: HOST }, createElement(StoreSubProbe)))
  })
}

function pushAgentView(patch: Partial<AgentView>): void {
  const view: AgentView = {
    v: 1,
    agentId: SUB_ID,
    sessionId: 'parent-1',
    conversationId: 1,
    messages: [],
    live: null,
    toolRuns: {},
    run: { state: 'busy' },
    context: { usedTokens: null },
    ...patch
  }
  act(() => applyAgentView(SUB_ID, view))
}

beforeAll(async () => {
  await i18n.use(initReactI18next).init({
    lng: 'en',
    resources: { en: { translation: en } },
    showSupportNotice: false
  })
})

beforeEach(() => {
  useSubSessionStore.setState({ subSessions: {} })
  useChatStore.setState({ toolPresentations: PRESENTATIONS, activeSessionId: null })
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  useChatStore.setState({ toolPresentations: {}, activeSessionId: null })
  useSubSessionStore.setState({ subSessions: {} })
})

describe('SubSessionStream —— 底部实时工具合并与去重接力（SUB-LG-01…05）', () => {
  const crossSourceCases: Array<[string, Partial<SubSessionState>, Array<[string, string]>]> = [
    [
      'toolExecutions + completedStreamingToolCalls',
      {
        toolExecutions: [exec('t1', 'read', { path: 't1.txt' })],
        completedStreamingToolCalls: [{ toolName: 'write', args: { path: 't2.txt' } }]
      },
      [
        ['read', 'running'],
        ['write', 'pending']
      ]
    ],
    [
      'toolExecutions + streamingToolCall',
      {
        toolExecutions: [exec('t1', 'bash', { command: 'ls' })],
        streamingToolCall: { toolName: 'grep', argsText: '{"pattern":"x"' }
      },
      [
        ['bash', 'running'],
        ['grep', 'generating']
      ]
    ],
    [
      '2 个 toolExecutions',
      {
        toolExecutions: [
          exec('t1', 'read', { path: 't1.txt' }),
          exec('t2', 'read', { path: 't2.txt' })
        ]
      },
      [
        ['read', 'running'],
        ['read', 'running']
      ]
    ]
  ]

  it.each(crossSourceCases)(
    'SUB-LG-01 三来源两两跨源合并（%s）：1 组 size 2、默认折叠、组外无独立工具行',
    (_name, extra, expected) => {
      show('', true, { ...extra, messages: [] })
      expect(groups()).toHaveLength(1)
      const group = groups()[0]!
      expect(group.getAttribute('data-group-size')).toBe('2')
      expect(group.getAttribute('data-group-state')).toBe('collapsed')
      expect(group.querySelectorAll('[data-tool-name]')).toHaveLength(0)
      expect(standaloneToolRows()).toHaveLength(0)
      expect(topLevelToolItems()).toHaveLength(1)

      expandGroup(group)
      expect(childSignature(group)).toEqual(expected)
    }
  )

  const singleSourceCases: Array<[string, Partial<SubSessionState>, string]> = [
    [
      '仅 1 个 toolExecutions running',
      { toolExecutions: [exec('t1', 'read', { path: 't1.txt' })] },
      'running'
    ],
    [
      '仅 1 个 completedStreamingToolCalls',
      { completedStreamingToolCalls: [{ toolName: 'read', args: { path: 't1.txt' } }] },
      'pending'
    ],
    [
      '仅 streamingToolCall',
      { streamingToolCall: { toolName: 'write', argsText: '{"path":"t1.txt"' } },
      'generating'
    ]
  ]

  it.each(singleSourceCases)(
    'SUB-LG-02 恰 1 个未落盘工具不凑组（%s）：0 组、1 个独立 %s 行',
    (_name, extra, expectedStatus) => {
      show('', true, { ...extra, messages: [] })
      expect(groups()).toHaveLength(0)
      const rows = container.querySelectorAll('[data-tool-name]')
      expect(rows).toHaveLength(1)
      expect(rows[0]!.getAttribute('data-tool-status')).toBe(expectedStatus)
      expect(standaloneToolRows()).toHaveLength(1)
      expect(topLevelToolItems()).toHaveLength(1)
    }
  )

  it('SUB-LG-03 有流式正文时 4 个混合来源仍 1 组，排在正文之后', () => {
    show('先并行处理', true, {
      toolExecutions: [
        exec('t1', 'read', { path: 't1.txt' }),
        exec('t2', 'bash', { command: 'ls' })
      ],
      completedStreamingToolCalls: [{ toolName: 'write', args: { path: 't4.txt' } }],
      streamingToolCall: { toolName: 'grep', argsText: '{"pattern":"x"' }
    })

    expect(groups()).toHaveLength(1)
    const group = groups()[0]!
    expect(group.getAttribute('data-group-size')).toBe('4')
    expect(group.getAttribute('data-group-state')).toBe('collapsed')
    expect(standaloneToolRows()).toHaveLength(0)

    const body = [...container.querySelectorAll<HTMLElement>('.markdown-body')].find((el) =>
      el.textContent?.includes('先并行处理')
    )
    expect(body).toBeTruthy()
    expect(body!.compareDocumentPosition(group) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()

    expandGroup(group)
    expect(childSignature(group)).toEqual([
      ['read', 'running'],
      ['bash', 'running'],
      ['write', 'pending'],
      ['grep', 'generating']
    ])
  })

  it('SUB-LG-04 展开一次后增长 / 推流 / 状态更新不重挂不收起', () => {
    const e1 = exec('t1', 'read', { path: 't1.txt' })
    const e2 = exec('t2', 'read', { path: 't2.txt' })
    const e3 = exec('t3', 'read', { path: 't3.txt' })

    // F1：两个 run → size 2，展开组并展开第 1 个子行详情
    show('', true, { toolExecutions: [e1, e2] })
    expect(groups()).toHaveLength(1)
    const node1 = groups()[0]!
    expandGroup(node1)
    const firstRow = node1.querySelectorAll('[data-tool-name]')[0]!
    act(() => {
      firstRow.querySelector<HTMLButtonElement>(':scope > button')!.click()
    })
    expect(firstRow.querySelector('[data-tool-detail]')).not.toBeNull()

    // F2：toolExecutions 加 1 个（前两个同引用）→ size 3，同节点、仍展开
    show('', true, { toolExecutions: [e1, e2, e3] })
    expect(groups()[0]!).toBe(node1)
    expect(node1.getAttribute('data-group-size')).toBe('3')
    expect(node1.getAttribute('data-group-state')).toBe('expanded')

    // F3：加 streamingToolCall grep → size 4，同节点、仍展开
    show('', true, {
      toolExecutions: [e1, e2, e3],
      streamingToolCall: { toolName: 'grep', argsText: '{"pattern":"a"' }
    })
    expect(groups()[0]!).toBe(node1)
    expect(node1.getAttribute('data-group-size')).toBe('4')
    expect(node1.getAttribute('data-group-state')).toBe('expanded')

    // F4：argsText 续推且 e1 完成 → 同节点、仍展开、首行 status 变 done
    const e1Done: ToolExecution = { ...e1, status: 'done', result: 'R' }
    show('', true, {
      toolExecutions: [e1Done, e2, e3],
      streamingToolCall: { toolName: 'grep', argsText: '{"pattern":"ab"' }
    })
    expect(groups()[0]!).toBe(node1)
    expect(node1.getAttribute('data-group-size')).toBe('4')
    expect(node1.getAttribute('data-group-state')).toBe('expanded')
    expect(node1.querySelectorAll('[data-tool-name]')[0]!.getAttribute('data-tool-status')).toBe(
      'done'
    )
  })

  it('SUB-LG-05 真实 applyAgentView 生命周期：实时卡 → 工具进度 → 落盘去重接力', () => {
    showStoreSub()

    const tb1 = toolBlock('t1', 'read', { path: 't1.txt' })
    const tb2 = toolBlock('t2', 'write', { path: 't2.txt' })
    const tb3 = toolBlock('t3', 'grep', { pattern: 'x' })
    const argsText = {
      t1: '{"path":"t1.txt"}',
      t2: '{"path":"t2.txt"}',
      t3: '{"pattern":"x"}'
    }

    // F1：live [t1, t2]、无 toolRuns → 底部 1 组 size 2（pending + generating）
    pushAgentView({
      messages: [],
      live: liveCard(1, [tb1, tb2], argsText, SUB_ID),
      toolRuns: {},
      run: { state: 'busy' }
    })
    expect(groups()).toHaveLength(1)
    expect(groups()[0]!.getAttribute('data-group-size')).toBe('2')
    expandGroup(groups()[0]!)
    expect(childSignature(groups()[0]!).map(([, s]) => s)).toEqual(['pending', 'generating'])

    // F2：live 加 t3(grep) → 仍 1 组 size 3
    pushAgentView({
      messages: [],
      live: liveCard(1, [tb1, tb2, tb3], argsText, SUB_ID),
      toolRuns: {},
      run: { state: 'busy' }
    })
    expect(groups()).toHaveLength(1)
    expect(groups()[0]!.getAttribute('data-group-size')).toBe('3')

    // F3：toolRuns 加 t1、t2 running（toolExecutions 同步派生出 t1、t2，live 仍含 t1、t2、t3）
    // → t1/t2 已由 toolExecutions 承担、底部只剩它们 + t3 generating，仍 1 组 size 3、组外无独立工具行
    const runs12 = { t1: { status: 'running' as const }, t2: { status: 'running' as const } }
    pushAgentView({
      messages: [],
      live: liveCard(1, [tb1, tb2, tb3], argsText, SUB_ID),
      toolRuns: runs12,
      run: { state: 'busy' }
    })
    expect(groups()).toHaveLength(1)
    expect(groups()[0]!.getAttribute('data-group-size')).toBe('3')
    expect(standaloneToolRows()).toHaveLength(0)
    expect(topLevelToolItems()).toHaveLength(1)

    // F4（设计师清单 F5）：a1(t1,t2,t3) 落盘但 toolRuns 仍保留 t1、t2 running →
    // 派生的 toolExecutions 仍有 t1、t2，而 SubSessionStream 的 liveRuns 按已落盘 toolCallId 过滤，
    // 底部不重复画 t1/t2；全转写只剩 SubAssistantRun 的 1 个 size 3 组。
    const committed = assistant('a1', [tb1, tb2, tb3], SUB_ID)
    pushAgentView({
      messages: [committed],
      live: null,
      toolRuns: runs12,
      run: { state: 'busy' }
    })
    const storeSub = useSubSessionStore.getState().subSessions[SUB_ID]!
    expect(storeSub.toolExecutions.map((te) => te.toolCallId)).toEqual(['t1', 't2'])
    expect(groups()).toHaveLength(1)
    expect(groups()[0]!.getAttribute('data-group-size')).toBe('3')
    expect(standaloneToolRows()).toHaveLength(0)
    expect(topLevelToolItems()).toHaveLength(1)
    expect(groups()[0]!.querySelectorAll('[data-tool-name]')).toHaveLength(0)
    expandGroup(groups()[0]!)
    expect(childSignature(groups()[0]!)).toEqual([
      ['read', 'running'],
      ['write', 'running'],
      ['grep', 'running']
    ])
  })
})
