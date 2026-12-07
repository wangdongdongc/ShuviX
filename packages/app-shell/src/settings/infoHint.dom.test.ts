// @vitest-environment jsdom
/**
 * InfoHint —— 触摸点击开关、防闪关、外部 pointerdown 与键盘/悬停回归（settings/SettingsPrimitives.tsx，jsdom）。
 *
 *   IH-1 点击打开且阻断冒泡（aria-describedby 指向气泡，parentClick 未触发）
 *   IH-2 触摸 focus -> click / mouseenter -> click（≤ 250ms）防闪开闪关；推进时间 > 250ms 后再次点击收起
 *   IH-3 外部 pointerdown 关闭与触发器内部（含子图标）pointerdown 不提前关闭
 *   IH-4 键盘 Tab/Esc 与鼠标悬停回归（聚焦态 mouseleave 不关；非聚焦态 mouseenter/mouseleave 正常开关）
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi, type Mock } from 'vitest'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import i18n from 'i18next'
import { initReactI18next } from 'react-i18next'
import en from '@shuvix/chat-protocol/i18n/locales/en.json'
import { InfoHint } from './SettingsPrimitives'

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true

let container: HTMLDivElement
let root: Root
let parentClick: Mock<() => void>

function renderHint(hint = 'Helpful explanation'): void {
  act(() => {
    root.render(
      createElement(
        'div',
        { 'data-parent': '', onClick: parentClick },
        createElement(InfoHint, { hint })
      )
    )
  })
}

const trigger = (): HTMLButtonElement =>
  container.querySelector<HTMLButtonElement>('button[data-info-hint]')!
const tip = (): HTMLElement | null => document.body.querySelector<HTMLElement>('[data-info-tip]')

function click(el: HTMLElement): void {
  act(() => {
    el.click()
  })
}

function mouseEnter(el: HTMLElement): void {
  act(() => {
    el.dispatchEvent(new MouseEvent('mouseover', { bubbles: true, cancelable: true }))
  })
}

function mouseLeave(el: HTMLElement): void {
  act(() => {
    el.dispatchEvent(new MouseEvent('mouseout', { bubbles: true, cancelable: true }))
  })
}

function pointerDown(el: Element): void {
  act(() => {
    el.dispatchEvent(new Event('pointerdown', { bubbles: true, cancelable: true }))
  })
}

beforeAll(async () => {
  await i18n.use(initReactI18next).init({
    lng: 'en',
    resources: { en: { translation: en } },
    showSupportNotice: false
  })
})

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2026-12-07T00:00:00.000Z'))
  parentClick = vi.fn<() => void>()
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

describe('InfoHint', () => {
  it('IH-1 click opens tooltip, links aria-describedby, and stops propagation to parent', () => {
    renderHint('Controls auto sync')
    expect(tip()).toBeNull()
    expect(trigger().getAttribute('aria-describedby')).toBeNull()

    click(trigger())

    const tooltip = tip()
    expect(tooltip).not.toBeNull()
    expect(tooltip!.getAttribute('role')).toBe('tooltip')
    expect(tooltip!.textContent).toBe('Controls auto sync')
    expect(tooltip!.id).toBeTruthy()
    expect(trigger().getAttribute('aria-describedby')).toBe(tooltip!.id)
    expect(parentClick).not.toHaveBeenCalled()
  })

  it('IH-2 guards touch focus->click and mouseenter->click within 250ms and toggles closed after >250ms', () => {
    renderHint('Touch hint')

    // Sequence 1: focus -> click within <=250ms stays open
    act(() => {
      trigger().focus()
    })
    expect(tip()).not.toBeNull()

    vi.advanceTimersByTime(50)
    click(trigger())
    expect(tip()).not.toBeNull()

    // Still at 250ms boundary -> stays open
    vi.advanceTimersByTime(200)
    click(trigger())
    expect(tip()).not.toBeNull()

    // >250ms -> second click closes
    vi.advanceTimersByTime(10)
    click(trigger())
    expect(tip()).toBeNull()

    // Reset focus before Sequence 2
    act(() => {
      trigger().blur()
    })

    // Sequence 2: mouseenter -> click within <=250ms stays open
    mouseEnter(trigger())
    expect(tip()).not.toBeNull()

    vi.advanceTimersByTime(100)
    click(trigger())
    expect(tip()).not.toBeNull()

    // >250ms since mouseenter opened it -> click closes
    vi.advanceTimersByTime(160)
    click(trigger())
    expect(tip()).toBeNull()
  })

  it('IH-3 outside pointerdown closes tooltip while pointerdown inside trigger (including child icon) keeps it open', () => {
    renderHint('Dismiss test')
    click(trigger())
    expect(tip()).not.toBeNull()

    // pointerdown on trigger button itself
    pointerDown(trigger())
    expect(tip()).not.toBeNull()

    // pointerdown on child SVG icon inside trigger
    const icon = trigger().querySelector('svg')!
    expect(icon).not.toBeNull()
    pointerDown(icon)
    expect(tip()).not.toBeNull()

    // pointerdown outside closes tooltip
    const outside = document.createElement('div')
    document.body.appendChild(outside)
    pointerDown(outside)
    expect(tip()).toBeNull()
    expect(trigger().getAttribute('aria-describedby')).toBeNull()
  })

  it('IH-4 keyboard focus/Escape/blur and desktop hover regressions behave accurately', () => {
    renderHint('Keyboard and hover')

    // Focus (Tab) opens tooltip; mouseleave while focused must NOT close it
    act(() => {
      trigger().focus()
    })
    expect(document.activeElement).toBe(trigger())
    expect(tip()).not.toBeNull()

    mouseEnter(trigger())
    mouseLeave(trigger())
    expect(tip()).not.toBeNull()

    // Non-Escape key does not close
    act(() => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    })
    expect(tip()).not.toBeNull()

    // Escape closes tooltip
    act(() => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    })
    expect(tip()).toBeNull()

    // Re-focus then blur closes tooltip
    act(() => {
      trigger().blur()
      trigger().focus()
    })
    expect(tip()).not.toBeNull()
    act(() => {
      trigger().blur()
    })
    expect(tip()).toBeNull()

    // Unfocused hover: mouseenter opens, mouseleave closes
    expect(document.activeElement).not.toBe(trigger())
    mouseEnter(trigger())
    expect(tip()).not.toBeNull()
    mouseLeave(trigger())
    expect(tip()).toBeNull()
  })
})
