// @vitest-environment jsdom
/**
 * `StepGroup` 纯流程性工具在折叠态隐藏与回退的渲染（jsdom）：
 *
 *  - PT-D-01 混合段折叠态标签、摘要与计数徽章；
 *  - PT-D-02 实质性工具无摘要时不漏出纯流程性工具摘要；
 *  - PT-D-03 混合段展开后全量按序可见，再次点击收起；
 *  - PT-D-04 回退（全纯流程性工具 / 纯流程性工具 + 思考混排）；
 *  - PT-D-05 回退（全为同一个纯流程性工具，同名工具组形态）；
 *  - PT-D-06 回退（全为思考块）；
 *  - PT-D-07 纯流程性工具出错时的错误角标与摘要优先级；
 *  - PT-D-08 纯流程性工具被安全审查员放行时的审查标记；
 *  - PT-D-09 纯流程性工具运行中的加载态、实时进度与待审批/审查中图标；
 *  - PT-D-10 新旧任务列表名混排回退边界。
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import i18n from 'i18next'
import { initReactI18next } from 'react-i18next'
import en from '@shuvix/chat-protocol/i18n/locales/en.json'
import type { ToolPresentation } from '@shuvix/chat-protocol/types/toolPresentation'
import type { InputRequest } from '@shuvix/chat-protocol/types/inputRequest'
import { withToolReview } from '@shuvix/chat-protocol/types/toolReview'

vi.mock('@shuvix/chat-ui', () => ({ getHostApi: () => null }))

import { useChatStore } from '../../../stores/chatStore'
import { resetStore, toolBlock } from '../../../__tests__/support/views'
import { StepGroup } from '../StepGroup'
import type { StepBlock } from '../stepGrouping'

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true

const SID = 's1'
const TASK_LIST_LABEL = en.tool.taskListLabel
const PRESENTATIONS: Record<string, ToolPresentation> = {
  read: { label: 'Read', icon: 'FileText' },
  edit: { label: 'Edit', icon: 'FilePen' },
  doc_read: { label: 'Read Doc', icon: 'BookOpen' },
  tool_search: { label: 'Tool Search', icon: 'Puzzle' },
  skill: { label: 'Skill', icon: 'BookOpen' },
  update_plan: { label: TASK_LIST_LABEL, icon: 'ListChecks' },
  suggest: { label: 'Suggest', icon: 'Lightbulb' }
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
const stepLabel = (): string => headerBtn().querySelector('[data-step-label]')?.textContent ?? ''
const headerDetailEl = (): Element | null => headerBtn().querySelector('.font-mono')
const headerDetail = (): string => headerDetailEl()?.textContent ?? ''
const countBadge = (): HTMLElement | null => headerBtn().querySelector('[data-group-count]')
const errorBadge = (): HTMLElement | null => headerBtn().querySelector('[data-group-errors]')
const reviewedMark = (): HTMLElement | null => headerBtn().querySelector('[data-tool-reviewed]')
const pendingIcon = (): Element | null => headerBtn().querySelector('[data-step-pending-input]')
const reviewingIcon = (): Element | null => headerBtn().querySelector('[data-tool-reviewing]')
const spinIcon = (): Element | null => headerBtn().querySelector('.animate-spin')

const approvalReq = (id: string, toolName = 'skill'): InputRequest => ({
  id,
  kind: 'ask',
  toolName,
  createdAt: 0,
  command: 'load skill'
})

const thinking = (text: string): StepBlock => ({ type: 'thinking', text })

const planArgs = (content: string): Record<string, unknown> => ({
  items: [{ content, status: 'in_progress' }]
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

describe('StepGroup —— 纯流程性工具在折叠态隐藏与回退（PT-D-01…PT-D-10）', () => {
  const makeMixedBlocks = (): StepBlock[] => [
    thinking('plan work'),
    toolBlock('ts1', 'tool_search', { query: 'browser' }, { result: 'ok' }),
    toolBlock('sk1', 'skill', { name: 'drawing' }, { result: 'ok' }),
    toolBlock('r1', 'read', { path: 'a.ts' }, { result: 'ok' }),
    toolBlock('up1', 'update_plan', planArgs('Step 1'), { result: 'ok' }),
    toolBlock('e1', 'edit', { path: 'b.ts' }, { result: 'ok' }),
    toolBlock(
      'sg1',
      'suggest',
      { suggestions: [{ title: 'Next', message: 'go' }] },
      { result: 'ok' }
    ),
    toolBlock('lp1', 'mcp__plan__update', planArgs('Old'), { result: 'ok' })
  ]

  it('PT-D-01 混合段折叠态仅显示实质性工具标签与摘要，计数徽章仍计入全部步骤', () => {
    renderGroup(makeMixedBlocks())

    expect(groupRoot().getAttribute('data-group-state')).toBe('collapsed')
    expect(groupRoot().getAttribute('data-group-size')).toBe('8')
    expect(stepLabel()).toBe('Read · Edit')
    expect(headerDetail()).toBe('a.ts · b.ts')
    for (const hidden of ['browser', 'drawing', 'Step 1', 'Next', 'Old']) {
      expect(headerDetail()).not.toContain(hidden)
    }
    expect(countBadge()?.textContent).toBe('8')
  })

  it('PT-D-02 实质性工具无摘要时不漏出纯流程性工具摘要', () => {
    renderGroup([
      toolBlock('d1', 'doc_read', {}, { result: 'doc body' }),
      toolBlock('up1', 'update_plan', planArgs('Step 1'), { result: 'ok' }),
      toolBlock('ts1', 'tool_search', { query: 'ssh' }, { result: 'ok' }),
      toolBlock('sk1', 'skill', { name: 'widget' }, { result: 'ok' }),
      toolBlock(
        'sg1',
        'suggest',
        { suggestions: [{ title: 'Next', message: 'go' }] },
        { result: 'ok' }
      )
    ])

    expect(stepLabel()).toBe('Read Doc')
    expect(headerDetailEl()).toBeNull()
    expect(headerBtn().textContent).not.toContain('Step 1')
    expect(headerBtn().textContent).not.toContain('ssh')
    expect(headerBtn().textContent).not.toContain('widget')
    expect(headerBtn().textContent).not.toContain('Next')
    expect(countBadge()?.textContent).toBe('5')
  })

  it('PT-D-03 混合段展开后全量按序可见，再次点击收起', () => {
    renderGroup(makeMixedBlocks())
    expect(groupRoot().getAttribute('data-group-state')).toBe('collapsed')

    act(() => headerBtn().click())
    expect(groupRoot().getAttribute('data-group-state')).toBe('expanded')

    const renderedOrder = Array.from(
      groupRoot().querySelectorAll('[data-thinking-block], [data-tool-name]')
    ).map((el) =>
      el.hasAttribute('data-thinking-block') ? 'thinking' : el.getAttribute('data-tool-name')
    )
    expect(renderedOrder).toEqual([
      'thinking',
      'tool_search',
      'skill',
      'read',
      'update_plan',
      'edit',
      'suggest',
      'mcp__plan__update'
    ])

    act(() => headerBtn().click())
    expect(groupRoot().getAttribute('data-group-state')).toBe('collapsed')
    expect(groupRoot().querySelectorAll('[data-thinking-block], [data-tool-name]')).toHaveLength(0)
  })

  it('PT-D-04 回退：全纯流程性工具与纯流程性工具+思考混排均显示全部纯流程性工具', () => {
    // ① 全纯流程性工具
    renderGroup([
      toolBlock('ts1', 'tool_search', { query: 'browser' }, { result: 'ok' }),
      toolBlock('sk1', 'skill', { name: 'drawing' }, { result: 'ok' }),
      toolBlock('up1', 'update_plan', planArgs('Step 1'), { result: 'ok' })
    ])
    expect(stepLabel()).toBe(`Tool Search · Skill · ${TASK_LIST_LABEL}`)
    expect(headerDetail()).toBe('browser · drawing · Step 1')
    expect(countBadge()?.textContent).toBe('3')

    // ② 纯流程性工具 + 思考混排（隐藏思考）
    renderGroup([
      thinking('first'),
      toolBlock('up1', 'update_plan', planArgs('Step 1'), { result: 'ok' }),
      thinking('second'),
      toolBlock('sk1', 'skill', { name: 'drawing' }, { result: 'ok' })
    ])
    expect(stepLabel()).toBe(`${TASK_LIST_LABEL} · Skill`)
    expect(stepLabel()).not.toContain(en.steps.thinking)
    expect(headerDetail()).toBe('Step 1 · drawing')
    expect(countBadge()?.textContent).toBe('4')
  })

  it('PT-D-05 回退：全为同一个纯流程性工具时呈同名工具组形态（带图标、不带 ×2）', () => {
    renderGroup([
      toolBlock('up1', 'update_plan', planArgs('Step A'), { result: 'ok' }),
      toolBlock('up2', 'update_plan', planArgs('Step B'), { result: 'ok' })
    ])

    expect(headerBtn().querySelector('svg')).not.toBeNull()
    expect(stepLabel()).toBe(TASK_LIST_LABEL)
    expect(stepLabel()).not.toContain('×2')
    expect(headerDetail()).toBe('Step A · Step B')
    expect(countBadge()?.textContent).toBe('2')
  })

  it('PT-D-06 回退：全为思考块时标签显示思考计数且无摘要', () => {
    renderGroup([thinking('first'), thinking('second')])

    expect(stepLabel()).toBe(`${en.steps.thinking} ×2`)
    expect(headerDetailEl()).toBeNull()
    expect(countBadge()?.textContent).toBe('2')
  })

  it('PT-D-07 纯流程性工具出错时的错误角标与摘要优先级', () => {
    // ① 实质性工具成功 + 纯流程性工具出错 → 显示错误角标，标签与摘要仍只显示实质性工具，展开后角标消失
    renderGroup([
      toolBlock('r1', 'read', { path: 'a.ts' }, { result: 'ok' }),
      toolBlock('sk1', 'skill', { name: 'drawing' }, { result: 'not found', isError: true })
    ])
    expect(errorBadge()?.getAttribute('data-group-errors')).toBe('1')
    expect(stepLabel()).toBe('Read')
    expect(headerDetail()).toBe('a.ts')
    expect(headerDetail()).not.toContain('drawing')

    act(() => headerBtn().click())
    expect(errorBadge()).toBeNull()

    // 收起后验证 ② 实质性工具出错 + 纯流程性工具成功 → 摘要回退到出错实质性工具，不漏出纯流程性工具
    act(() => headerBtn().click())
    renderGroup([
      toolBlock('r1', 'read', { path: 'fail.ts' }, { result: 'ENOENT', isError: true }),
      toolBlock('sk1', 'skill', { name: 'drawing' }, { result: 'ok' })
    ])
    expect(errorBadge()?.getAttribute('data-group-errors')).toBe('1')
    expect(stepLabel()).toBe('Read')
    expect(headerDetail()).toBe('fail.ts')
    expect(headerDetail()).not.toContain('drawing')
  })

  it('PT-D-08 纯流程性工具被安全审查员放行时，折叠态显示最高风险审查标记，展开后收起', () => {
    // ① 实质性工具无标记 + 纯流程性工具 medium → 显示 medium
    renderGroup([
      toolBlock('r1', 'read', { path: 'a.ts' }, { result: 'ok' }),
      toolBlock(
        'sk1',
        'skill',
        { name: 'drawing' },
        {
          result: 'ok',
          details: withToolReview({}, { risk: 'medium', summary: 'loaded skill' }) as never
        }
      )
    ])
    expect(reviewedMark()?.getAttribute('data-tool-reviewed')).toBe('medium')

    // ② 实质性工具 low + 纯流程性工具 high → 取最高风险 high
    renderGroup([
      toolBlock(
        'r1',
        'read',
        { path: 'a.ts' },
        {
          result: 'ok',
          details: withToolReview({}, { risk: 'low', summary: 'read file' }) as never
        }
      ),
      toolBlock(
        'sk1',
        'skill',
        { name: 'drawing' },
        {
          result: 'ok',
          details: withToolReview({}, { risk: 'high', summary: 'loaded external skill' }) as never
        }
      )
    ])
    expect(reviewedMark()?.getAttribute('data-tool-reviewed')).toBe('high')

    // 展开后组级标记收起
    act(() => headerBtn().click())
    expect(reviewedMark()).toBeNull()
  })

  it('PT-D-09 纯流程性工具运行中的加载态、实时进度与待审批/审查中状态', () => {
    // ① [read(a.ts, done), skill(drawing, running)] → 标签只显示 Read，行首转圈，右侧实时摘要显示 drawing
    renderGroup([
      toolBlock('r1', 'read', { path: 'a.ts' }, { result: 'ok' }),
      toolBlock('sk1', 'skill', { name: 'drawing' })
    ])
    expect(stepLabel()).toBe('Read')
    expect(spinIcon()).not.toBeNull()
    expect(headerDetail()).toBe('drawing')

    // ② 运行中纯流程性工具无摘要（update_plan({ advance: true })）→ 右侧实时摘要回退显示工具标签
    renderGroup([
      toolBlock('r1', 'read', { path: 'a.ts' }, { result: 'ok' }),
      toolBlock('up1', 'update_plan', { advance: true })
    ])
    expect(stepLabel()).toBe('Read')
    expect(spinIcon()).not.toBeNull()
    expect(headerDetail()).toBe(TASK_LIST_LABEL)

    // ③ 待审批（sessionPendingInputs）与审查中（sessionToolExecutions）行首状态图标
    const runningSkill = toolBlock('sk-live', 'skill', { name: 'drawing' })
    useChatStore.setState({
      sessionPendingInputs: { [SID]: [approvalReq('sk-live', 'skill')] }
    })
    renderGroup([toolBlock('r1', 'read', { path: 'a.ts' }, { result: 'ok' }), runningSkill])
    expect(pendingIcon()).not.toBeNull()
    expect(reviewingIcon()).toBeNull()

    act(() => {
      useChatStore.setState({
        sessionPendingInputs: { [SID]: [] },
        sessionToolExecutions: {
          [SID]: [
            {
              toolCallId: 'sk-live',
              toolName: 'skill',
              args: { name: 'drawing' },
              status: 'running',
              reviewing: true
            }
          ]
        }
      })
    })
    expect(pendingIcon()).toBeNull()
    expect(reviewingIcon()).not.toBeNull()
  })

  it('PT-D-10 新旧任务列表名混排回退：按本地化标签归并显示 ×2，摘要保留两项，展开后均可见', () => {
    renderGroup([
      toolBlock('up1', 'update_plan', planArgs('New'), { result: 'ok' }),
      toolBlock('lp1', 'mcp__plan__update', planArgs('Legacy'), { result: 'ok' })
    ])

    expect(stepLabel()).toBe(`${TASK_LIST_LABEL} ×2`)
    expect(headerDetail()).toBe('New · Legacy')
    expect(countBadge()?.textContent).toBe('2')

    act(() => headerBtn().click())
    expect(groupRoot().querySelector('[data-tool-name="update_plan"]')).not.toBeNull()
    expect(groupRoot().querySelector('[data-tool-name="mcp__plan__update"]')).not.toBeNull()
  })
})
