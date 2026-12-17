// @vitest-environment jsdom
/**
 * 跳过状态（`skipped`）的工具调用块与步骤组呈现（jsdom）：
 *
 *  - UI-TC-01 独立 ToolCallBlock status="skipped" → data-tool-status="skipped"、无 .animate-spin、
 *             渲染 [data-tool-skipped] 与 [data-tool-skipped-label]（等于 t('toolCall.skipped')），
 *             且不被 store 同 toolCallId 的 sessionPendingInputs / sessionToolExecutions 覆盖
 *  - UI-TC-02 StepGroupView 分发单个工具块：skipped: true + 无 result → skipped 无转圈；
 *             对照 skipped 缺省 + 无 result → running 有 .animate-spin
 *  - UI-TC-03 ToolCallBlock status="skipped" 带 args 可点击展开 [data-tool-detail]
 *  - UI-SG-01 StepGroup 全部 skipped: true（同名多块 + 不同工具混合）→ 折叠态无转圈/等待输入/错误角标；
 *             展开后子项均 data-tool-status="skipped"、[data-tool-skipped]、[data-tool-skipped-label]
 *  - UI-SG-02 StepGroup 屏蔽 skipped 块的 pendingInput 与 reviewing 态 → 折叠头无等待输入/审查/转圈
 *  - UI-SG-03 StepGroup 混合 [doneTool, skippedTool] → 折叠头非运行态，展开后分别 done 与 skipped
 *  - UI-SG-04 StepGroup 混合 [skippedTool, runningTool] → 折叠头保持运行中态（有 .animate-spin）
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import i18n from 'i18next'
import { initReactI18next } from 'react-i18next'
import en from '@shuvix/chat-protocol/i18n/locales/en.json'
import type { InputRequest } from '@shuvix/chat-protocol/types/inputRequest'
import type { ToolPresentation } from '@shuvix/chat-protocol/types/toolPresentation'

vi.mock('@shuvix/chat-ui', () => ({ getHostApi: () => null }))

import { useChatStore } from '../../../stores/chatStore'
import { resetStore, toolBlock } from '../../../__tests__/support/views'
import { ToolCallBlock } from '../ToolCallBlock'
import { StepGroup } from '../StepGroup'
import { StepGroupView } from '../StepGroupView'
import type { StepBlock } from '../stepGrouping'

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true

const SID = 's1'
const PRESENTATIONS: Record<string, ToolPresentation> = {
  read: { label: 'Read', icon: 'FileText' },
  grep: { label: 'Grep', icon: 'Search' },
  bash: { label: 'Terminal', icon: 'Terminal' }
}

let container: HTMLDivElement
let root: Root

function pendingConfirm(id: string): InputRequest {
  return {
    id,
    kind: 'ask',
    toolName: 'bash',
    command: 'echo hi',
    createdAt: 0
  }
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

describe('ToolCallBlock 与 StepGroupView —— skipped 工具块（UI-TC-01…UI-TC-03）', () => {
  it('UI-TC-01 独立 ToolCallBlock status=skipped 渲染 skipped 锚点与文案，且不被同 toolCallId 的 store 实时态覆盖', () => {
    useChatStore.setState({
      sessionPendingInputs: { [SID]: [pendingConfirm('c1')] },
      sessionToolExecutions: {
        [SID]: [
          { toolCallId: 'c1', toolName: 'bash', args: {}, status: 'running', reviewing: true }
        ]
      }
    })

    act(() => {
      root.render(
        createElement(ToolCallBlock, {
          toolName: 'bash',
          toolCallId: 'c1',
          args: { command: 'echo hi' },
          status: 'skipped'
        })
      )
    })

    const el = container.querySelector<HTMLElement>('[data-tool-status]')
    expect(el?.getAttribute('data-tool-status')).toBe('skipped')
    expect(container.querySelector('.animate-spin')).toBeNull()
    expect(container.querySelector('[data-tool-reviewing]')).toBeNull()
    expect(container.querySelector('[data-tool-skipped]')).not.toBeNull()
    expect(container.querySelector('[data-tool-skipped-label]')?.textContent).toBe(
      i18n.t('toolCall.skipped')
    )
  })

  it('UI-TC-02 StepGroupView 分发单个工具块：skipped: true → skipped 无转圈；缺省 → running 有转圈', () => {
    const skippedBlock = toolBlock('c-skip', 'read', { path: 'a.ts' }, { skipped: true })
    act(() => {
      root.render(
        createElement(StepGroupView, {
          group: { kind: 'single', key: 'single:c-skip', block: skippedBlock }
        })
      )
    })
    expect(
      container.querySelector<HTMLElement>('[data-tool-status]')?.getAttribute('data-tool-status')
    ).toBe('skipped')
    expect(container.querySelector('.animate-spin')).toBeNull()

    const runningBlock = toolBlock('c-run', 'read', { path: 'b.ts' })
    act(() => {
      root.render(
        createElement(StepGroupView, {
          group: { kind: 'single', key: 'single:c-run', block: runningBlock }
        })
      )
    })
    expect(
      container.querySelector<HTMLElement>('[data-tool-status]')?.getAttribute('data-tool-status')
    ).toBe('running')
    expect(container.querySelector('.animate-spin')).not.toBeNull()
  })

  it('UI-TC-03 ToolCallBlock status=skipped 带 args 可点击展开 [data-tool-detail]', () => {
    act(() => {
      root.render(
        createElement(ToolCallBlock, {
          toolName: 'read',
          toolCallId: 'c1',
          args: { path: 'src/index.ts' },
          status: 'skipped'
        })
      )
    })

    expect(container.querySelector('[data-tool-detail]')).toBeNull()
    const toggle = container.querySelector<HTMLButtonElement>('button')
    expect(toggle).not.toBeNull()
    act(() => toggle!.click())

    const detail = container.querySelector('[data-tool-detail]')
    expect(detail).not.toBeNull()
    expect(detail?.textContent).toContain('src/index.ts')
  })
})

describe('StepGroup —— skipped 工具组（UI-SG-01…UI-SG-04）', () => {
  function renderGroup(blocks: StepBlock[]): void {
    act(() => {
      root.render(createElement(StepGroup, { blocks }))
    })
  }

  function clickHeader(): void {
    const btn = container.querySelector<HTMLButtonElement>('[data-step-group] button')
    expect(btn).not.toBeNull()
    act(() => btn!.click())
  }

  it.each([
    [
      '同名多块',
      [
        toolBlock('r1', 'read', { path: 'a.ts' }, { skipped: true }),
        toolBlock('r2', 'read', { path: 'b.ts' }, { skipped: true })
      ]
    ],
    [
      '不同工具混合',
      [
        toolBlock('r1', 'read', { path: 'a.ts' }, { skipped: true }),
        toolBlock('g1', 'grep', { pattern: 'foo' }, { skipped: true })
      ]
    ]
  ] as const)(
    'UI-SG-01 全部 skipped: true（%s）→ 折叠态无转圈/等待输入/错误角标；展开后子项均为 skipped',
    (_label, blocks) => {
      renderGroup([...blocks])

      expect(container.querySelector('[data-step-group]')?.getAttribute('data-group-state')).toBe(
        'collapsed'
      )
      expect(container.querySelector('.animate-spin')).toBeNull()
      expect(container.querySelector('[data-step-pending-input]')).toBeNull()
      expect(container.querySelector('[data-group-errors]')).toBeNull()

      clickHeader()
      expect(container.querySelector('[data-step-group]')?.getAttribute('data-group-state')).toBe(
        'expanded'
      )
      expect(container.querySelectorAll('[data-tool-status="skipped"]')).toHaveLength(2)
      expect(container.querySelectorAll('[data-tool-skipped]')).toHaveLength(2)
      const labels = [...container.querySelectorAll('[data-tool-skipped-label]')].map(
        (n) => n.textContent
      )
      expect(labels).toEqual([i18n.t('toolCall.skipped'), i18n.t('toolCall.skipped')])
    }
  )

  it('UI-SG-02 StepGroup 屏蔽 skipped 块的 pendingInput 与 reviewing 态 → 折叠头不出现等待输入/审查/转圈', () => {
    useChatStore.setState({
      sessionPendingInputs: { [SID]: [pendingConfirm('r1')] },
      sessionToolExecutions: {
        [SID]: [
          { toolCallId: 'r2', toolName: 'read', args: {}, status: 'running', reviewing: true }
        ]
      }
    })

    renderGroup([
      toolBlock('r1', 'read', { path: 'a.ts' }, { skipped: true }),
      toolBlock('r2', 'read', { path: 'b.ts' }, { skipped: true })
    ])

    expect(container.querySelector('[data-step-pending-input]')).toBeNull()
    expect(container.querySelector('[data-tool-reviewing]')).toBeNull()
    expect(container.querySelector('.animate-spin')).toBeNull()
  })

  it('UI-SG-03 StepGroup 混合 [doneTool, skippedTool] → 折叠头非运行态，展开后分别 done 与 skipped', () => {
    renderGroup([
      toolBlock('r1', 'read', { path: 'a.ts' }, { result: 'ok' }),
      toolBlock('r2', 'read', { path: 'b.ts' }, { skipped: true })
    ])

    expect(container.querySelector('.animate-spin')).toBeNull()
    expect(container.querySelector('[data-step-pending-input]')).toBeNull()

    clickHeader()
    expect(container.querySelectorAll('[data-tool-status="done"]')).toHaveLength(1)
    expect(container.querySelectorAll('[data-tool-status="skipped"]')).toHaveLength(1)
  })

  it('UI-SG-04 StepGroup 混合 [skippedTool, runningTool] → 折叠头保持运行中态（有 .animate-spin）', () => {
    renderGroup([
      toolBlock('r1', 'read', { path: 'a.ts' }, { skipped: true }),
      toolBlock('r2', 'read', { path: 'b.ts' })
    ])

    expect(container.querySelector('.animate-spin')).not.toBeNull()
  })
})
