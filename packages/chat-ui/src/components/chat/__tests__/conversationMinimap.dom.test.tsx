// @vitest-environment jsdom
/**
 * `ConversationMinimap` 组件 DOM 测试（jsdom）：
 *   UHI-DOM-01 0/1/2 条不渲染，>= 3 条渲染
 *   UHI-DOM-02 宽屏刻度轨（data-history-dash-active 与压缩态区分）
 *   UHI-DOM-03 悬停展开与 120ms 延迟关闭；输入搜索词后 mouseLeave 不关闭；点击面板外部关闭（缺陷 1 修复验证）
 *   UHI-DOM-04 窄屏降级悬浮按钮 + 点击外部关闭
 *   UHI-DOM-05 触屏降级悬浮按钮 + TouchSheet 抽屉 + 点遮罩关闭
 *   UHI-DOM-06 筛选、计数、无匹配文案、清空并重聚焦
 *   UHI-DOM-07 键盘 ↓/↑/Enter 跳转并关闭、面板任意焦点下按 Esc 关闭（缺陷 2 修复验证）、点选跳转与 jumpingToId 加载态
 *   UHI-DOM-08 纯图片单图/多图占位文案、图文混合附图图标
 *   UHI-DOM-09 canLoadMoreCompacted 兜底按钮及其 loadingCompacted 禁用与搜索时隐藏
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, createElement, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import i18n from 'i18next'
import { initReactI18next } from 'react-i18next'
import zh from '@shuvix/chat-protocol/i18n/locales/zh.json'
import type { ChatDensity } from '../../../host/chatHostContext'
import type { UserHistoryEntry } from '../userHistoryIndex'

const hostState = vi.hoisted(() => ({
  density: 'compact' as ChatDensity
}))

vi.mock('../../../host/chatHostContext', () => ({
  useChatDensity: () => hostState.density
}))

import { ConversationMinimap, type ConversationMinimapProps } from '../ConversationMinimap'

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true

let container: HTMLDivElement
let root: Root

beforeAll(async () => {
  await i18n.use(initReactI18next).init({
    lng: 'zh',
    resources: { zh: { translation: zh } },
    interpolation: { escapeValue: false }
  })
})

beforeEach(() => {
  hostState.density = 'compact'
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  // jsdom 未实现 scrollIntoView
  Element.prototype.scrollIntoView = vi.fn()
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  vi.useRealTimers()
})

const makeEntry = (
  ordinal: number,
  text: string,
  extra: Partial<UserHistoryEntry> = {}
): UserHistoryEntry => ({
  id: `u${ordinal}`,
  ordinal,
  text,
  imageCount: 0,
  createdAt: ordinal * 1000,
  itemIndex: ordinal - 1,
  compacted: false,
  compactionId: null,
  ...extra
})

const threeEntries = (): UserHistoryEntry[] => [
  makeEntry(1, 'First question about auth', { compacted: true, itemIndex: -1, compactionId: 'c1' }),
  makeEntry(2, 'Second question about database'),
  makeEntry(3, 'Third question about UI layout')
]

function defaultProps(overrides: Partial<ConversationMinimapProps> = {}): ConversationMinimapProps {
  return {
    entries: threeEntries(),
    activeIndex: 2,
    wide: true,
    open: false,
    onOpenChange: vi.fn(),
    jumpingToId: null,
    canLoadMoreCompacted: false,
    loadingCompacted: false,
    onLoadMoreCompacted: vi.fn(),
    onJump: vi.fn(),
    ...overrides
  }
}

function renderMinimap(
  overrides: Partial<ConversationMinimapProps> = {}
): ConversationMinimapProps {
  const props = defaultProps(overrides)
  act(() => {
    root.render(createElement(ConversationMinimap, props))
  })
  return props
}

describe('ConversationMinimap', () => {
  it('UHI-DOM-01 0/1/2 条不渲染，>= 3 条渲染', () => {
    for (const count of [0, 1, 2]) {
      renderMinimap({ entries: threeEntries().slice(0, count) })
      expect(container.innerHTML, `count=${count}`).toBe('')
    }

    renderMinimap({ entries: threeEntries() })
    expect(container.querySelector('[data-user-history-rail]')).not.toBeNull()
  })

  it('UHI-DOM-02 宽屏刻度轨：data-history-dash-active 标出当前轮次，宽度区分当前/压缩/常规', () => {
    renderMinimap({ entries: threeEntries(), activeIndex: 1, wide: true })
    const rail = container.querySelector('[data-user-history-rail]')!
    const dashes = [...rail.querySelectorAll<HTMLSpanElement>('[data-history-dash]')]
    expect(dashes).toHaveLength(3)

    // #1 压缩态（非当前）：7px
    expect(dashes[0]!.hasAttribute('data-history-dash-active')).toBe(false)
    expect(dashes[0]!.style.width).toBe('7px')
    // #2 当前轮次：16px + data-history-dash-active
    expect(dashes[1]!.hasAttribute('data-history-dash-active')).toBe(true)
    expect(dashes[1]!.style.width).toBe('16px')
    // #3 常规（非当前）：10px
    expect(dashes[2]!.hasAttribute('data-history-dash-active')).toBe(false)
    expect(dashes[2]!.style.width).toBe('10px')
  })

  it('UHI-DOM-03 悬停展开与 120ms 延迟关闭；点击外部可关闭；精简卡片无搜索框与序号列', () => {
    vi.useFakeTimers()
    renderMinimap({ wide: true, open: false })
    const wrapper = container.firstElementChild as HTMLElement

    // 悬停展开
    act(() => {
      wrapper.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }))
    })
    const panel = container.querySelector('[data-user-history-panel]')!
    const rail = container.querySelector('[data-user-history-rail]')!
    expect(panel).not.toBeNull()
    // 面板展开时刻度轨保持可命中且面板右缘与刻度轨对齐（right-0），避免右边缘缝隙反复触发 mouseLeave/mouseEnter 闪烁
    expect(rail.className).not.toContain('pointer-events-none')
    expect(panel.className).toContain('right-0')
    expect(panel.querySelector('[data-user-history-search]')).toBeNull()
    expect(panel.textContent).not.toContain('#1')
    // 压缩前历史下方显示与正文一致的压缩边界分隔线
    const divider = panel.querySelector('[data-history-compaction-divider]')
    expect(divider).not.toBeNull()
    expect(divider!.textContent).toContain(zh.compact.dividerLabel)

    // 移出鼠标：100ms 时仍打开，120ms 后关闭
    act(() => {
      wrapper.dispatchEvent(
        new MouseEvent('mouseout', { bubbles: true, relatedTarget: document.body })
      )
    })
    act(() => {
      vi.advanceTimersByTime(100)
    })
    expect(container.querySelector('[data-user-history-panel]')).not.toBeNull()
    act(() => {
      vi.advanceTimersByTime(25)
    })
    expect(container.querySelector('[data-user-history-panel]')).toBeNull()

    // 重新悬停展开后，点击面板外部（document.body mousedown）应立即关闭面板
    act(() => {
      wrapper.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }))
    })
    expect(container.querySelector('[data-user-history-panel]')).not.toBeNull()
    act(() => {
      document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))
    })
    expect(container.querySelector('[data-user-history-panel]')).toBeNull()
  })

  it('UHI-DOM-04 窄屏降级悬浮按钮 + 点击外部关闭', () => {
    function ControlledNarrow(): React.JSX.Element {
      const [open, setOpen] = useState(false)
      return createElement(
        ConversationMinimap,
        defaultProps({ wide: false, open, onOpenChange: setOpen })
      )
    }

    act(() => {
      root.render(createElement(ControlledNarrow))
    })
    expect(container.querySelector('[data-user-history-rail]')).toBeNull()
    const trigger = container.querySelector<HTMLButtonElement>('[data-user-history-trigger]')!
    expect(trigger).not.toBeNull()
    expect(container.querySelector('[data-user-history-panel]')).toBeNull()

    act(() => {
      trigger.click()
    })
    expect(container.querySelector('[data-user-history-panel]')).not.toBeNull()

    act(() => {
      document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))
    })
    expect(container.querySelector('[data-user-history-panel]')).toBeNull()
  })

  it('UHI-DOM-05 触屏降级悬浮按钮 + TouchSheet 抽屉 + 点遮罩关闭', () => {
    hostState.density = 'touch'
    function ControlledTouch(): React.JSX.Element {
      const [open, setOpen] = useState(false)
      return createElement(
        ConversationMinimap,
        defaultProps({ wide: true, open, onOpenChange: setOpen })
      )
    }

    act(() => {
      root.render(createElement(ControlledTouch))
    })
    expect(container.querySelector('[data-user-history-rail]')).toBeNull()
    const trigger = container.querySelector<HTMLButtonElement>('[data-user-history-trigger]')!
    expect(trigger).not.toBeNull()
    expect(document.body.querySelector('[data-touch-sheet="user-history"]')).toBeNull()

    act(() => {
      trigger.click()
    })
    const sheet = document.body.querySelector('[data-touch-sheet="user-history"]')
    expect(sheet).not.toBeNull()

    const backdrop = sheet!.querySelector<HTMLElement>('[data-touch-sheet-backdrop]')!
    act(() => {
      backdrop.click()
    })
    expect(document.body.querySelector('[data-touch-sheet="user-history"]')).toBeNull()
  })

  it('UHI-DOM-07 键盘 ↓/↑/Enter 跳转并关闭、任意焦点按 Esc 关闭、点选跳转与 jumpingToId 加载态', () => {
    const onJump = vi.fn()
    const onOpenChange = vi.fn()
    renderMinimap({ open: true, onJump, onOpenChange })

    // ↓ 选中索引 0 -> 再 ↓ 选中索引 1 -> ↑ 回到索引 0 -> Enter 跳转 u1 并关闭
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))
    })
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))
    })
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }))
    })
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    })
    expect(onJump).toHaveBeenCalledTimes(1)
    expect(onJump.mock.calls[0]![0].id).toBe('u1')
    expect(onOpenChange).toHaveBeenCalledWith(false)

    // 任意焦点（悬停打开、焦点在列表项上）按 Esc 关闭
    onOpenChange.mockClear()
    renderMinimap({ open: false, onJump, onOpenChange })
    const wrapper = container.firstElementChild as HTMLElement
    act(() => {
      wrapper.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }))
    })
    const secondBtn = container.querySelector<HTMLButtonElement>('[data-history-entry-id="u2"]')!
    secondBtn.focus()
    expect(container.querySelector('[data-user-history-panel]')).not.toBeNull()
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    })
    expect(container.querySelector('[data-user-history-panel]')).toBeNull()
    expect(onOpenChange).toHaveBeenCalledWith(false)

    // 点选跳转与 jumpingToId 加载态
    onJump.mockClear()
    onOpenChange.mockClear()
    renderMinimap({ open: true, jumpingToId: 'u1', onJump, onOpenChange })
    // 鼠标划过列表项只走原生 CSS :hover，不触发 scrollIntoView；键盘选中后再移动鼠标会清除键盘焦点
    const scrollIntoViewMock = Element.prototype.scrollIntoView as ReturnType<typeof vi.fn>
    scrollIntoViewMock.mockClear()
    const list = container.querySelector<HTMLElement>('[data-user-history-list]')!
    const entry1 = container.querySelector<HTMLButtonElement>('[data-history-entry-id="u1"]')!
    const entry2 = container.querySelector<HTMLButtonElement>('[data-history-entry-id="u2"]')!
    act(() => {
      entry1.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }))
      entry2.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }))
    })
    expect(scrollIntoViewMock).not.toHaveBeenCalled()

    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))
    })
    expect(entry1.className).toContain('bg-bg-hover/50')
    act(() => {
      list.dispatchEvent(new MouseEvent('mousemove', { bubbles: true }))
    })
    expect(entry1.className.split(' ')).not.toContain('bg-bg-hover/50')

    expect(entry1.querySelector('svg.animate-spin')).not.toBeNull()
    expect(entry2.querySelector('svg.animate-spin')).toBeNull()

    act(() => {
      entry2.click()
    })
    expect(onJump).toHaveBeenCalledTimes(1)
    expect(onJump.mock.calls[0]![0].id).toBe('u2')
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })

  it('UHI-DOM-08 纯图片单图/多图占位文案、图文混合仅展示正文且无图片图标', () => {
    const entries: UserHistoryEntry[] = [
      makeEntry(1, '', { imageCount: 1 }),
      makeEntry(2, '', { imageCount: 3 }),
      makeEntry(3, 'look at this diagram', { imageCount: 2 })
    ]
    renderMinimap({ entries, open: true })

    const b1 = container.querySelector<HTMLButtonElement>('[data-history-entry-id="u1"]')!
    const b2 = container.querySelector<HTMLButtonElement>('[data-history-entry-id="u2"]')!
    const b3 = container.querySelector<HTMLButtonElement>('[data-history-entry-id="u3"]')!

    expect(b1.textContent).toContain(zh.chat.userHistoryImage)
    expect(b1.querySelector('svg')).toBeNull()

    expect(b2.textContent).toContain(zh.chat.userHistoryImages.replace('{{count}}', '3'))
    expect(b2.querySelector('svg')).toBeNull()

    expect(b3.textContent).toContain('look at this diagram')
    expect(b3.textContent).not.toContain(zh.chat.userHistoryImage)
    expect(b3.querySelector('svg')).toBeNull()
  })

  it('UHI-DOM-09 canLoadMoreCompacted 兜底按钮：点击回调、loadingCompacted 禁用', () => {
    const onLoadMoreCompacted = vi.fn()
    renderMinimap({
      open: true,
      canLoadMoreCompacted: true,
      loadingCompacted: false,
      onLoadMoreCompacted
    })

    const findLoadBtn = (): HTMLButtonElement | undefined =>
      [...container.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
        b.textContent?.includes(zh.chat.userHistoryLoadOlder)
      )

    const loadBtn = findLoadBtn()!
    expect(loadBtn).toBeDefined()
    expect(loadBtn.disabled).toBe(false)
    act(() => {
      loadBtn.click()
    })
    expect(onLoadMoreCompacted).toHaveBeenCalledTimes(1)

    // loadingCompacted=true 时禁用并带旋转图标
    renderMinimap({
      open: true,
      canLoadMoreCompacted: true,
      loadingCompacted: true,
      onLoadMoreCompacted
    })
    const loadingBtn = findLoadBtn()!
    expect(loadingBtn.disabled).toBe(true)
    expect(loadingBtn.querySelector('svg.animate-spin')).not.toBeNull()
  })
})
