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
 *   UHI-DOM-10 同天去重与跨天插入顺序（桌面浮窗）
 *   UHI-DOM-11 触屏抽屉（TouchSheet）日期锚点展示
 *   UHI-DOM-12 无效时间戳降级且不破坏后续分组
 *   UHI-DOM-13 日期锚点与压缩边界分隔线并存（同天跨压缩 / 跨天压缩）
 *   UHI-DOM-14 回归：键盘导航与点击交互不受日期锚点干扰
 *   UHI-DOM-15 i18n 本地化（zh/en/ja）组件接线
 *   UHI-DOM-16 时序：跨午夜后重新展开面板刷新「今天/昨天」基准
 *   UHI-DOM-17 刻度轨上限 15 与进度高亮接线
 *   UHI-DOM-18 压缩分桶视觉区分（全压缩 7px、混合/常规 10px）
 *   UHI-DOM-19 回归：刻度压缩不影响完整目录卡片与交互
 *   UHI-DOM-20 时序：条目数跨 15 边界动态增减（10 → 30 → 8）
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, createElement, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import i18n from 'i18next'
import { initReactI18next } from 'react-i18next'
import zh from '@shuvix/chat-protocol/i18n/locales/zh.json'
import en from '@shuvix/chat-protocol/i18n/locales/en.json'
import ja from '@shuvix/chat-protocol/i18n/locales/ja.json'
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
    resources: {
      zh: { translation: zh },
      en: { translation: en },
      ja: { translation: ja }
    },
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

  it('UHI-DOM-10 同天去重与跨天插入顺序（桌面浮窗）', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date(2026, 5, 15, 14, 0, 0))

    const entries: UserHistoryEntry[] = [
      makeEntry(1, '2025 msg 1', { createdAt: new Date(2025, 10, 20, 9, 0, 0).getTime() }),
      makeEntry(2, '2025 msg 2', { createdAt: new Date(2025, 10, 20, 18, 0, 0).getTime() }),
      makeEntry(3, 'yesterday msg 1', { createdAt: new Date(2026, 5, 14, 8, 0, 0).getTime() }),
      makeEntry(4, 'yesterday msg 2', { createdAt: new Date(2026, 5, 14, 20, 0, 0).getTime() }),
      makeEntry(5, 'today msg 1', { createdAt: new Date(2026, 5, 15, 9, 0, 0).getTime() }),
      makeEntry(6, 'today msg 2', { createdAt: new Date(2026, 5, 15, 13, 0, 0).getTime() })
    ]

    renderMinimap({ entries, open: true })

    const panel = container.querySelector('[data-user-history-panel]')!
    const anchors = [...panel.querySelectorAll<HTMLElement>('[data-history-day-anchor]')]
    expect(anchors).toHaveLength(3)

    // 同天仅首条上方出现，位置紧邻首条 [data-history-entry-id] 之前
    expect(anchors[0]!.nextElementSibling?.getAttribute('data-history-entry-id')).toBe('u1')
    expect(anchors[1]!.nextElementSibling?.getAttribute('data-history-entry-id')).toBe('u3')
    expect(anchors[2]!.nextElementSibling?.getAttribute('data-history-entry-id')).toBe('u5')

    // 非首条无前导锚点
    for (const id of ['u2', 'u4', 'u6']) {
      const btn = panel.querySelector(`[data-history-entry-id="${id}"]`)!
      expect(btn.previousElementSibling).toBeNull()
    }

    // 文案依次为带年份日期、昨天、今天
    expect(anchors[0]!.textContent).toContain('2025')
    expect(anchors[1]!.textContent).toBe(zh.library.yesterday)
    expect(anchors[2]!.textContent).toBe(zh.library.today)
  })

  it('UHI-DOM-11 触屏抽屉（TouchSheet）日期锚点展示', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date(2026, 5, 15, 14, 0, 0))
    hostState.density = 'touch'

    const entries: UserHistoryEntry[] = [
      makeEntry(1, '2025 msg', { createdAt: new Date(2025, 10, 20, 9, 0, 0).getTime() }),
      makeEntry(2, 'yesterday msg', { createdAt: new Date(2026, 5, 14, 10, 0, 0).getTime() }),
      makeEntry(3, 'today msg', { createdAt: new Date(2026, 5, 15, 11, 0, 0).getTime() })
    ]

    function ControlledTouch(): React.JSX.Element {
      const [open, setOpen] = useState(false)
      return createElement(
        ConversationMinimap,
        defaultProps({ entries, wide: true, open, onOpenChange: setOpen })
      )
    }

    act(() => {
      root.render(createElement(ControlledTouch))
    })

    const trigger = container.querySelector<HTMLButtonElement>('[data-user-history-trigger]')!
    act(() => {
      trigger.click()
    })

    const sheet = document.body.querySelector('[data-touch-sheet="user-history"]')!
    expect(sheet).not.toBeNull()
    const anchors = [...sheet.querySelectorAll<HTMLElement>('[data-history-day-anchor]')]
    expect(anchors).toHaveLength(3)
    expect(anchors[0]!.textContent).toContain('2025')
    expect(anchors[1]!.textContent).toBe(zh.library.yesterday)
    expect(anchors[2]!.textContent).toBe(zh.library.today)
  })

  it('UHI-DOM-12 无效时间戳降级且不破坏后续分组', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date(2026, 5, 15, 14, 0, 0))

    const dayA1 = new Date(2026, 5, 14, 9, 0, 0).getTime()
    const dayA2 = new Date(2026, 5, 14, 18, 0, 0).getTime()
    const dayB1 = new Date(2026, 5, 15, 10, 0, 0).getTime()

    const mixedEntries: UserHistoryEntry[] = [
      makeEntry(1, 'invalid zero', { createdAt: 0 }),
      makeEntry(2, 'dayA #1', { createdAt: dayA1 }),
      makeEntry(3, 'invalid negative', { createdAt: -1 }),
      makeEntry(4, 'dayA #2', { createdAt: dayA2 }),
      makeEntry(5, 'invalid NaN', { createdAt: Number.NaN }),
      makeEntry(6, 'dayB #1', { createdAt: dayB1 })
    ]

    renderMinimap({ entries: mixedEntries, open: true })

    const panel = container.querySelector('[data-user-history-panel]')!
    expect(panel.textContent).not.toContain('1970')

    const anchors = [...panel.querySelectorAll<HTMLElement>('[data-history-day-anchor]')]
    expect(anchors).toHaveLength(2)
    expect(anchors[0]!.nextElementSibling?.getAttribute('data-history-entry-id')).toBe('u2')
    expect(anchors[0]!.textContent).toBe(zh.library.yesterday)
    expect(anchors[1]!.nextElementSibling?.getAttribute('data-history-entry-id')).toBe('u6')
    expect(anchors[1]!.textContent).toBe(zh.library.today)
    // 夹在中间的 invalid(-1) 不应导致 dayA #2 重复渲染锚点
    expect(panel.querySelector('[data-history-entry-id="u4"]')!.previousElementSibling).toBeNull()

    // 全员无效时间戳：锚点为 0 且消息按钮可正常点击跳转
    const onJump = vi.fn()
    const onOpenChange = vi.fn()
    const allInvalid: UserHistoryEntry[] = [
      makeEntry(1, 'bad 0', { createdAt: 0 }),
      makeEntry(2, 'bad -1', { createdAt: -1 }),
      makeEntry(3, 'bad NaN', { createdAt: Number.NaN })
    ]
    renderMinimap({ entries: allInvalid, open: true, onJump, onOpenChange })

    const invalidPanel = container.querySelector('[data-user-history-panel]')!
    expect(invalidPanel.querySelectorAll('[data-history-day-anchor]')).toHaveLength(0)
    expect(invalidPanel.textContent).not.toContain('1970')

    const btn2 = invalidPanel.querySelector<HTMLButtonElement>('[data-history-entry-id="u2"]')!
    act(() => {
      btn2.click()
    })
    expect(onJump).toHaveBeenCalledTimes(1)
    expect(onJump.mock.calls[0]![0].id).toBe('u2')
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })

  it('UHI-DOM-13 与压缩边界分隔线并存：同天跨压缩不重复、跨天压缩节点顺序精确', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date(2026, 5, 15, 14, 0, 0))

    // ① 同天（非今天）跨压缩：仅首条有 1 个日期锚点，分隔线下方不重复
    const sameDayEntries: UserHistoryEntry[] = [
      makeEntry(1, 'compacted yesterday', {
        createdAt: new Date(2026, 5, 14, 9, 0, 0).getTime(),
        compacted: true,
        itemIndex: -1,
        compactionId: 'c1'
      }),
      makeEntry(2, 'live yesterday 1', { createdAt: new Date(2026, 5, 14, 10, 0, 0).getTime() }),
      makeEntry(3, 'live yesterday 2', { createdAt: new Date(2026, 5, 14, 11, 0, 0).getTime() })
    ]
    renderMinimap({ entries: sameDayEntries, open: true })

    const sameDayList = container.querySelector('[data-user-history-list]')!
    const sameDayNodes = [
      ...sameDayList.querySelectorAll<HTMLElement>(
        '[data-history-day-anchor], [data-history-entry-id], [data-history-compaction-divider]'
      )
    ]
    expect(sameDayList.querySelectorAll('[data-history-day-anchor]')).toHaveLength(1)
    expect(sameDayList.querySelectorAll('[data-history-compaction-divider]')).toHaveLength(1)
    expect(
      sameDayNodes.map((el) =>
        el.hasAttribute('data-history-day-anchor')
          ? `anchor:${el.textContent}`
          : el.hasAttribute('data-history-compaction-divider')
            ? 'divider'
            : `entry:${el.getAttribute('data-history-entry-id')}`
      )
    ).toEqual([`anchor:${zh.library.yesterday}`, 'entry:u1', 'divider', 'entry:u2', 'entry:u3'])

    // ①b 全为今天的消息（即使跨压缩）：不插入日期锚点，压缩边界分隔线照常显示
    const todayOnlyEntries: UserHistoryEntry[] = [
      makeEntry(1, 'compacted today', {
        createdAt: new Date(2026, 5, 15, 9, 0, 0).getTime(),
        compacted: true,
        itemIndex: -1,
        compactionId: 'c1'
      }),
      makeEntry(2, 'live today 1', { createdAt: new Date(2026, 5, 15, 10, 0, 0).getTime() }),
      makeEntry(3, 'live today 2', { createdAt: new Date(2026, 5, 15, 11, 0, 0).getTime() })
    ]
    renderMinimap({ entries: todayOnlyEntries, open: true })
    const todayOnlyList = container.querySelector('[data-user-history-list]')!
    expect(todayOnlyList.querySelectorAll('[data-history-day-anchor]')).toHaveLength(0)
    expect(todayOnlyList.querySelectorAll('[data-history-compaction-divider]')).toHaveLength(1)

    // ② 跨天压缩：昨天锚点 → 压缩条目 → 压缩边界分隔线 → 今天锚点 → 活上下文条目
    const crossDayEntries: UserHistoryEntry[] = [
      makeEntry(1, 'compacted yesterday 1', {
        createdAt: new Date(2026, 5, 14, 9, 0, 0).getTime(),
        compacted: true,
        itemIndex: -1,
        compactionId: 'c1'
      }),
      makeEntry(2, 'compacted yesterday 2', {
        createdAt: new Date(2026, 5, 14, 18, 0, 0).getTime(),
        compacted: true,
        itemIndex: -1,
        compactionId: 'c1'
      }),
      makeEntry(3, 'live today', { createdAt: new Date(2026, 5, 15, 10, 0, 0).getTime() })
    ]
    renderMinimap({ entries: crossDayEntries, open: true })

    const crossDayList = container.querySelector('[data-user-history-list]')!
    const crossDayNodes = [
      ...crossDayList.querySelectorAll<HTMLElement>(
        '[data-history-day-anchor], [data-history-entry-id], [data-history-compaction-divider]'
      )
    ]
    expect(
      crossDayNodes.map((el) =>
        el.hasAttribute('data-history-day-anchor')
          ? `anchor:${el.textContent}`
          : el.hasAttribute('data-history-compaction-divider')
            ? 'divider'
            : `entry:${el.getAttribute('data-history-entry-id')}`
      )
    ).toEqual([
      `anchor:${zh.library.yesterday}`,
      'entry:u1',
      'entry:u2',
      'divider',
      `anchor:${zh.library.today}`,
      'entry:u3'
    ])
  })

  it('UHI-DOM-14 回归：键盘导航与点击交互不受日期锚点干扰', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date(2026, 5, 15, 14, 0, 0))

    const entries: UserHistoryEntry[] = [
      makeEntry(1, '2025 msg', { createdAt: new Date(2025, 10, 20, 9, 0, 0).getTime() }),
      makeEntry(2, 'yesterday msg', { createdAt: new Date(2026, 5, 14, 10, 0, 0).getTime() }),
      makeEntry(3, 'today msg 1', { createdAt: new Date(2026, 5, 15, 9, 0, 0).getTime() }),
      makeEntry(4, 'today msg 2', { createdAt: new Date(2026, 5, 15, 12, 0, 0).getTime() })
    ]
    const onJump = vi.fn()
    const onOpenChange = vi.fn()
    renderMinimap({ entries, open: true, onJump, onOpenChange })

    // ArrowDown 仅在消息条目间移动：-1 -> 0 -> 1 -> 2 -> ArrowUp -> 1 -> Enter 选中 u2
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))
    })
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
    expect(onJump.mock.calls[0]![0].id).toBe('u2')
    expect(onOpenChange).toHaveBeenCalledWith(false)

    // 点击日期锚点本身不触发 onJump 与 onOpenChange
    onJump.mockClear()
    onOpenChange.mockClear()
    renderMinimap({ entries, open: true, onJump, onOpenChange })

    const anchors = [...container.querySelectorAll<HTMLElement>('[data-history-day-anchor]')]
    expect(anchors).toHaveLength(3)
    for (const anchor of anchors) {
      act(() => {
        anchor.click()
      })
    }
    expect(onJump).not.toHaveBeenCalled()
    expect(onOpenChange).not.toHaveBeenCalled()

    // 点击任意分组下消息条目正常跳转并关闭
    const btn4 = container.querySelector<HTMLButtonElement>('[data-history-entry-id="u4"]')!
    act(() => {
      btn4.click()
    })
    expect(onJump).toHaveBeenCalledTimes(1)
    expect(onJump.mock.calls[0]![0].id).toBe('u4')
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })

  it('UHI-DOM-15 i18n 本地化（zh/en/ja）组件接线', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date(2026, 5, 15, 14, 0, 0))

    const entries: UserHistoryEntry[] = [
      makeEntry(1, 'yesterday msg 1', { createdAt: new Date(2026, 5, 14, 10, 0, 0).getTime() }),
      makeEntry(2, 'yesterday msg 2', { createdAt: new Date(2026, 5, 14, 18, 0, 0).getTime() }),
      makeEntry(3, 'today msg', { createdAt: new Date(2026, 5, 15, 11, 0, 0).getTime() })
    ]

    try {
      renderMinimap({ entries, open: true })
      const readAnchors = (): string[] =>
        [...container.querySelectorAll<HTMLElement>('[data-history-day-anchor]')].map(
          (el) => el.textContent ?? ''
        )

      expect(readAnchors()).toEqual([zh.library.yesterday, zh.library.today])

      await act(async () => {
        await i18n.changeLanguage('en')
      })
      expect(readAnchors()).toEqual([en.library.yesterday, en.library.today])
      expect(readAnchors()).toEqual(['Yesterday', 'Today'])

      await act(async () => {
        await i18n.changeLanguage('ja')
      })
      expect(readAnchors()).toEqual([ja.library.yesterday, ja.library.today])
      expect(readAnchors()).toEqual(['昨日', '今日'])
    } finally {
      await act(async () => {
        await i18n.changeLanguage('zh')
      })
    }
  })

  it('UHI-DOM-16 时序：跨午夜后重新展开面板刷新「今天/昨天」基准', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date(2026, 5, 15, 23, 59, 50))

    const entries: UserHistoryEntry[] = [
      makeEntry(1, 'morning 1', { createdAt: new Date(2026, 5, 15, 10, 0, 0).getTime() }),
      makeEntry(2, 'morning 2', { createdAt: new Date(2026, 5, 15, 10, 5, 0).getTime() }),
      makeEntry(3, 'morning 3', { createdAt: new Date(2026, 5, 15, 10, 10, 0).getTime() })
    ]

    // 23:59:50 挂载并打开：全部是今天的消息，不渲染日期锚点；随后关闭面板
    renderMinimap({ entries, open: true })
    expect(container.querySelector('[data-history-day-anchor]')).toBeNull()
    renderMinimap({ entries, open: false })
    expect(container.querySelector('[data-user-history-panel]')).toBeNull()

    // 推进 20 秒跨过午夜至 2026-06-16 00:00:10
    vi.advanceTimersByTime(20_000)

    // 重新展开面板并 flush requestAnimationFrame
    renderMinimap({ entries, open: true })
    act(() => {
      vi.advanceTimersToNextFrame()
    })

    expect(container.querySelector('[data-history-day-anchor]')!.textContent).toBe(
      zh.library.yesterday
    )
  })

  const makeEntries = (
    count: number,
    isCompacted: (index: number) => boolean = () => false
  ): UserHistoryEntry[] =>
    Array.from({ length: count }, (_, i) => {
      const compacted = isCompacted(i)
      return makeEntry(i + 1, `Message ${i + 1}`, {
        compacted,
        itemIndex: compacted ? -1 : i,
        compactionId: compacted ? 'c1' : null
      })
    })

  it('UHI-DOM-17 刻度轨上限 15 与进度高亮接线', () => {
    // 15 条渲染 15 根
    renderMinimap({ entries: makeEntries(15), activeIndex: 0, wide: true })
    const dashes15 = [...container.querySelectorAll<HTMLSpanElement>('[data-history-dash]')]
    expect(dashes15).toHaveLength(15)

    // 30 条仍渲染 15 根；activeIndex = 0 / 15 / 29 / -1 对应第 0 / 7 / 14 根 / 不存在
    const entries30 = makeEntries(30)
    const cases: Array<{ activeIndex: number; expectedDashIndex: number | null }> = [
      { activeIndex: 0, expectedDashIndex: 0 },
      { activeIndex: 15, expectedDashIndex: 7 },
      { activeIndex: 29, expectedDashIndex: 14 },
      { activeIndex: -1, expectedDashIndex: null }
    ]

    for (const { activeIndex, expectedDashIndex } of cases) {
      renderMinimap({ entries: entries30, activeIndex, wide: true })
      const dashes = [...container.querySelectorAll<HTMLSpanElement>('[data-history-dash]')]
      expect(dashes, `activeIndex=${activeIndex}`).toHaveLength(15)

      const activeIndices = dashes
        .map((d, idx) => (d.hasAttribute('data-history-dash-active') ? idx : -1))
        .filter((idx) => idx >= 0)

      if (expectedDashIndex === null) {
        expect(activeIndices, `activeIndex=${activeIndex}`).toEqual([])
      } else {
        expect(activeIndices, `activeIndex=${activeIndex}`).toEqual([expectedDashIndex])
        expect(dashes[expectedDashIndex]!.style.width).toBe('16px')
      }
    }
  })

  it('UHI-DOM-18 压缩分桶视觉区分：全压缩桶 7px，混合桶及常规桶 10px', () => {
    // 30 条中前 5 条为压缩前历史：桶 0(0,1) 与桶 1(2,3) 全压缩，桶 2(4,5) 混合，其余常规
    const entries30 = makeEntries(30, (i) => i < 5)
    renderMinimap({ entries: entries30, activeIndex: -1, wide: true })

    const dashes = [...container.querySelectorAll<HTMLSpanElement>('[data-history-dash]')]
    expect(dashes).toHaveLength(15)
    expect(dashes[0]!.style.width).toBe('7px')
    expect(dashes[1]!.style.width).toBe('7px')
    for (let b = 2; b < dashes.length; b++) {
      expect(dashes[b]!.style.width, `bucket=${b}`).toBe('10px')
    }
  })

  it('UHI-DOM-19 回归：刻度压缩不影响完整目录卡片与交互', () => {
    const entries30 = makeEntries(30)
    const onJump = vi.fn()
    const onOpenChange = vi.fn()
    renderMinimap({
      entries: entries30,
      activeIndex: 20,
      open: true,
      wide: true,
      onJump,
      onOpenChange
    })

    const dashes = [...container.querySelectorAll<HTMLSpanElement>('[data-history-dash]')]
    expect(dashes).toHaveLength(15)

    const panel = container.querySelector('[data-user-history-panel]')!
    expect(panel).not.toBeNull()
    const entryBtns = [...panel.querySelectorAll<HTMLButtonElement>('[data-history-entry-id]')]
    expect(entryBtns).toHaveLength(30)

    const currentBtns = entryBtns.filter((b) => b.getAttribute('aria-current') === 'location')
    expect(currentBtns.map((b) => b.getAttribute('data-history-entry-id'))).toEqual(['u21'])

    const lastBtn = panel.querySelector<HTMLButtonElement>('[data-history-entry-id="u30"]')!
    act(() => {
      lastBtn.click()
    })
    expect(onJump).toHaveBeenCalledTimes(1)
    expect(onJump.mock.calls[0]![0].id).toBe('u30')
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })

  it('UHI-DOM-20 时序：条目数跨 15 边界动态增减（10 → 30 → 8）无残留激活状态', () => {
    const readDashState = (): { count: number; activeIndices: number[] } => {
      const dashes = [...container.querySelectorAll<HTMLSpanElement>('[data-history-dash]')]
      const activeIndices = dashes
        .map((d, idx) => (d.hasAttribute('data-history-dash-active') ? idx : -1))
        .filter((idx) => idx >= 0)
      return { count: dashes.length, activeIndices }
    }

    renderMinimap({ entries: makeEntries(10), activeIndex: 9, wide: true })
    expect(readDashState()).toEqual({ count: 10, activeIndices: [9] })

    renderMinimap({ entries: makeEntries(30), activeIndex: 15, wide: true })
    expect(readDashState()).toEqual({ count: 15, activeIndices: [7] })

    renderMinimap({ entries: makeEntries(8), activeIndex: 2, wide: true })
    expect(readDashState()).toEqual({ count: 8, activeIndices: [2] })

    renderMinimap({ entries: makeEntries(8), activeIndex: -1, wide: true })
    expect(readDashState()).toEqual({ count: 8, activeIndices: [] })
  })
})
