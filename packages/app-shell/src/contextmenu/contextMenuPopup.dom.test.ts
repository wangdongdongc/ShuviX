// @vitest-environment jsdom
/**
 * ContextMenuPopup —— 触摸/无悬停点击展开子菜单与防闪关（contextmenu/ContextMenuPopup.tsx，jsdom）。
 *
 *   CM-1 点击展开与再次点击收起子菜单（推进 >250ms 后再次点击收起）
 *   CM-2 切换不同子菜单项与点击子菜单叶子项回调 onClose(id)
 *   CM-3 桌面 hover 回归、禁用项与外部 pointerdown / Escape 关闭（子菜单内 pointerdown 不误关）
 *   CM-4 触屏单次轻点（mouseenter 紧随 click，间隔 ≤ 250ms）：子菜单保持展开而不是闪开闪关
 */
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { ContextMenuItem } from '@shuvix/chat-protocol/types/contextMenu'
import { ContextMenuPopup } from './ContextMenuPopup'

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true

let container: HTMLDivElement
let root: Root
let onClose: Mock<(actionId: string | null) => void>

const ITEMS: ContextMenuItem[] = [
  { id: 'rename', label: 'Rename' },
  { id: 'disabled-item', label: 'Locked', enabled: false },
  { type: 'separator' },
  {
    label: 'Move to',
    submenu: [
      { id: 'move-a', label: 'Folder A' },
      { id: 'move-b', label: 'Folder B' }
    ]
  },
  {
    label: 'Export as',
    submenu: [
      { id: 'export-md', label: 'Markdown' },
      { id: 'export-pdf', label: 'PDF' }
    ]
  }
]

function renderMenu(items: ContextMenuItem[] = ITEMS): void {
  act(() => {
    root.render(
      createElement(ContextMenuPopup, {
        items,
        position: { x: 100, y: 100 },
        onClose
      })
    )
  })
}

const menus = (): HTMLElement[] => [
  ...document.body.querySelectorAll<HTMLElement>('[data-context-menu]')
]

function menuItem(label: string): HTMLButtonElement | null {
  const buttons = [...document.body.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')]
  return buttons.find((b) => b.textContent?.includes(label)) ?? null
}

function hover(el: HTMLElement): void {
  act(() => {
    // React maps onMouseEnter to native mouseover
    el.dispatchEvent(new MouseEvent('mouseover', { bubbles: true, cancelable: true }))
  })
}

function click(el: HTMLElement): void {
  act(() => {
    el.click()
  })
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2026-12-07T00:00:00.000Z'))
  onClose = vi.fn<(actionId: string | null) => void>()
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  document.body.innerHTML = ''
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('ContextMenuPopup', () => {
  it('CM-1 click opens a submenu and clicking again after >250ms collapses it', () => {
    renderMenu()
    expect(menus()).toHaveLength(1)
    expect(menuItem('Folder A')).toBeNull()

    const moveRow = menuItem('Move to')!
    click(moveRow)
    expect(menus()).toHaveLength(2)
    expect(menuItem('Folder A')).not.toBeNull()
    expect(onClose).not.toHaveBeenCalled()

    // Exactly 250ms: still within guard window (requires > 250ms)
    vi.advanceTimersByTime(250)
    click(moveRow)
    expect(menus()).toHaveLength(2)
    expect(menuItem('Folder A')).not.toBeNull()

    // >250ms since open: clicking again collapses the submenu
    vi.advanceTimersByTime(10)
    click(moveRow)
    expect(menus()).toHaveLength(1)
    expect(menuItem('Folder A')).toBeNull()
    expect(onClose).not.toHaveBeenCalled()
  })

  it('CM-2 switches between different submenus and invokes onClose(id) on leaf click', () => {
    renderMenu()

    // Give the two parent rows distinct rects so submenu mount keys also differ as in real layout
    const moveRow = menuItem('Move to')!
    const exportRow = menuItem('Export as')!
    vi.spyOn(moveRow, 'getBoundingClientRect').mockReturnValue({
      top: 160,
      bottom: 196,
      left: 100,
      right: 280,
      width: 180,
      height: 36,
      x: 100,
      y: 160,
      toJSON: () => ({})
    })
    vi.spyOn(exportRow, 'getBoundingClientRect').mockReturnValue({
      top: 196,
      bottom: 232,
      left: 100,
      right: 280,
      width: 180,
      height: 36,
      x: 100,
      y: 196,
      toJSON: () => ({})
    })

    click(moveRow)
    expect(menus()).toHaveLength(2)
    expect(menuItem('Folder A')).not.toBeNull()
    expect(menuItem('Markdown')).toBeNull()

    // Immediately click another submenu row
    click(exportRow)
    expect(menus()).toHaveLength(2)
    expect(menuItem('Folder A')).toBeNull()
    expect(menuItem('Markdown')).not.toBeNull()

    // Click leaf item in submenu
    click(menuItem('PDF')!)
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(onClose).toHaveBeenCalledWith('export-pdf')
  })

  it('CM-3 desktop hover regression, disabled items, and outside pointerdown / Escape close', () => {
    renderMenu()

    // Hovering a submenu row opens the submenu
    hover(menuItem('Move to')!)
    expect(menus()).toHaveLength(2)
    expect(menuItem('Folder A')).not.toBeNull()

    // pointerdown inside the submenu does NOT close the popup
    act(() => {
      menuItem('Folder A')!.dispatchEvent(
        new Event('pointerdown', { bubbles: true, cancelable: true })
      )
    })
    expect(onClose).not.toHaveBeenCalled()

    // Hovering a regular row collapses the submenu
    hover(menuItem('Rename')!)
    expect(menus()).toHaveLength(1)
    expect(menuItem('Folder A')).toBeNull()

    // Disabled item does not fire onClose
    const disabledBtn = menuItem('Locked')!
    expect(disabledBtn.disabled).toBe(true)
    click(disabledBtn)
    expect(onClose).not.toHaveBeenCalled()

    // Outside pointerdown closes with null
    const outside = document.createElement('div')
    document.body.appendChild(outside)
    act(() => {
      outside.dispatchEvent(new Event('pointerdown', { bubbles: true, cancelable: true }))
    })
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(onClose).toHaveBeenCalledWith(null)

    // Non-Escape key does not close; Escape closes with null
    onClose.mockClear()
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    })
    expect(onClose).not.toHaveBeenCalled()

    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    })
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(onClose).toHaveBeenCalledWith(null)
  })

  it('CM-4 touch tap (mouseenter immediately followed by click within <=250ms) keeps submenu open', () => {
    renderMenu()
    const moveRow = menuItem('Move to')!

    // Touch browsers commonly dispatch mouseenter -> click in quick succession on tap
    hover(moveRow)
    expect(menus()).toHaveLength(2)
    expect(menuItem('Folder A')).not.toBeNull()

    vi.advanceTimersByTime(50)
    click(moveRow)
    expect(menus()).toHaveLength(2)
    expect(menuItem('Folder A')).not.toBeNull()
    expect(onClose).not.toHaveBeenCalled()

    // Even right at the 250ms boundary from mouseenter, click must not flash-close
    vi.advanceTimersByTime(200)
    click(moveRow)
    expect(menus()).toHaveLength(2)
    expect(menuItem('Folder A')).not.toBeNull()
    expect(onClose).not.toHaveBeenCalled()
  })
})
