// @vitest-environment jsdom
/**
 * `StepGroup` 含只读探索类失败调用时的呈现（jsdom）：
 *
 *  - DOM-SG-1 无错误折叠组不显示 `[data-group-errors]`，计数 `[data-group-count]` 正常；
 *  - DOM-SG-2 含失败调用的折叠态错误角标（`[data-group-errors="N"]`，文本 `N×`）与总计数共存；
 *  - DOM-SG-3 折叠态摘要优先成功项，全失败或成功项无摘要时退回失败项；
 *  - DOM-SG-4 展开态隐藏 `[data-group-errors]` 并按真实状态还原工具行（error / done），收起后恢复；
 *  - DOM-SG-5 异名工具混合组含失败项：混合序列标签 + 错误角标 + 成功项优先摘要 + 展开状态正确。
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import i18n from 'i18next'
import { initReactI18next } from 'react-i18next'
import en from '@shuvix/chat-protocol/i18n/locales/en.json'
import type { ToolPresentation } from '@shuvix/chat-protocol/types/toolPresentation'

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
const PRESENTATIONS: Record<string, ToolPresentation> = {
  read: { label: 'Read', icon: 'FileText' },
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
const countBadge = (): HTMLElement | null => container.querySelector('[data-group-count]')
const errorBadge = (): HTMLElement | null => container.querySelector('[data-group-errors]')
const summaryDetail = (): string => container.querySelector('.font-mono')?.textContent ?? ''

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

describe('StepGroup —— 探索类失败调用的错误角标与摘要（DOM-SG-1…DOM-SG-5）', () => {
  it('DOM-SG-1 无错误折叠组不显示错误角标', () => {
    renderGroup([
      toolBlock('r1', 'read', { path: 'a.ts' }, { result: 'A' }),
      toolBlock('r2', 'read', { path: 'b.ts' }, { result: 'B' })
    ])
    expect(groupRoot().getAttribute('data-group-state')).toBe('collapsed')
    expect(countBadge()?.textContent).toBe('2')
    expect(errorBadge()).toBeNull()
  })

  it('DOM-SG-2 含失败调用的折叠态错误角标与总计数共存', () => {
    // 混合组：[read✓, read✗] → 1× 与 2
    renderGroup([
      toolBlock('r1', 'read', { path: 'a.ts' }, { result: 'A' }),
      toolBlock('r2', 'read', { path: 'b.ts' }, { result: 'ENOENT', isError: true })
    ])
    expect(errorBadge()?.getAttribute('data-group-errors')).toBe('1')
    expect(errorBadge()?.textContent).toBe('1×')
    expect(countBadge()?.textContent).toBe('2')

    // 多错组：2 错 + 1 成功 + 1 thinking → 2× 与 4
    renderGroup([
      toolBlock('r1', 'read', { path: 'x.ts' }, { result: 'ENOENT', isError: true }),
      toolBlock('r2', 'read', { path: 'y.ts' }, { result: 'ENOENT', isError: true }),
      toolBlock('r3', 'read', { path: 'z.ts' }, { result: 'ok' }),
      { type: 'thinking', text: 'checking files' }
    ])
    expect(errorBadge()?.getAttribute('data-group-errors')).toBe('2')
    expect(errorBadge()?.textContent).toBe('2×')
    expect(countBadge()?.textContent).toBe('4')
  })

  it('DOM-SG-3 折叠态摘要优先成功项，全失败或成功项无摘要时退回失败项', () => {
    // 混合组：优先成功项
    renderGroup([
      toolBlock('r1', 'read', { path: 'wrong/a.ts' }, { result: 'ENOENT', isError: true }),
      toolBlock('r2', 'read', { path: 'right/b.ts' }, { result: 'ok' })
    ])
    expect(summaryDetail()).toContain('right/b.ts')
    expect(summaryDetail()).not.toContain('wrong/a.ts')

    // 全失败组：退回展示失败项
    renderGroup([
      toolBlock('r1', 'read', { path: 'miss1.ts' }, { result: 'ENOENT', isError: true }),
      toolBlock('r2', 'read', { path: 'miss2.ts' }, { result: 'ENOENT', isError: true })
    ])
    expect(summaryDetail()).toContain('miss1.ts')
    expect(summaryDetail()).toContain('miss2.ts')

    // 成功项无摘要（doc_read 没有 buildSummary）→ 退回展示失败项
    renderGroup([
      toolBlock('d1', 'doc_read', {}, { result: 'doc body' }),
      toolBlock('r1', 'read', { path: 'miss.ts' }, { result: 'ENOENT', isError: true })
    ])
    expect(summaryDetail()).toContain('miss.ts')
  })

  it('DOM-SG-4 展开态隐藏错误角标并按真实状态还原工具行，收起后恢复', () => {
    renderGroup([
      toolBlock('r1', 'read', { path: 'ok.ts' }, { result: 'ok' }),
      toolBlock('r2', 'read', { path: 'bad.ts' }, { result: 'ENOENT', isError: true })
    ])
    expect(errorBadge()?.getAttribute('data-group-errors')).toBe('1')

    // 点击展开
    const toggleBtn = (): HTMLButtonElement =>
      groupRoot().querySelector<HTMLButtonElement>('button')!
    act(() => toggleBtn().click())
    expect(groupRoot().getAttribute('data-group-state')).toBe('expanded')
    expect(errorBadge()).toBeNull()
    expect(countBadge()?.textContent).toBe('2')
    expect(container.querySelectorAll('[data-tool-status="done"]')).toHaveLength(1)
    expect(container.querySelectorAll('[data-tool-status="error"]')).toHaveLength(1)

    // 再次点击收起
    act(() => toggleBtn().click())
    expect(groupRoot().getAttribute('data-group-state')).toBe('collapsed')
    expect(errorBadge()?.getAttribute('data-group-errors')).toBe('1')
  })

  it('DOM-SG-5 异名工具混合组含失败项：混合序列标签、错误角标、成功项优先摘要与展开状态', () => {
    renderGroup([
      toolBlock('r1', 'read', { path: 'a.ts' }, { result: 'ok' }),
      toolBlock('g1', 'grep', { pattern: 'foo' }, { result: 'no match', isError: true })
    ])
    expect(groupRoot().textContent).toContain('Read · Grep')
    expect(errorBadge()?.getAttribute('data-group-errors')).toBe('1')
    expect(summaryDetail()).toContain('a.ts')
    expect(summaryDetail()).not.toContain('foo')

    act(() => groupRoot().querySelector<HTMLButtonElement>('button')!.click())
    expect(
      container.querySelector('[data-tool-name="read"][data-tool-status="done"]')
    ).not.toBeNull()
    expect(
      container.querySelector('[data-tool-name="grep"][data-tool-status="error"]')
    ).not.toBeNull()
  })
})
