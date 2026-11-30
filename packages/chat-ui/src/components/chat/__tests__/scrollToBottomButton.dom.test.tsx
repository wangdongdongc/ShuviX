// @vitest-environment jsdom
/**
 * ScrollToBottomButton（jsdom）：waiting="form" 时渲染 [data-pending-jump="form"]、等待文案并响应点击。
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import i18n from 'i18next'
import { initReactI18next } from 'react-i18next'
import en from '@shuvix/chat-protocol/i18n/locales/en.json'
import { ScrollToBottomButton } from '../ScrollToBottomButton'

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true

let container: HTMLDivElement
let root: Root

beforeAll(async () => {
  await i18n.use(initReactI18next).init({
    lng: 'en',
    resources: { en: { translation: en } },
    interpolation: { escapeValue: false },
    showSupportNotice: false
  })
})

beforeEach(() => {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
})

describe('ScrollToBottomButton', () => {
  it('AF-20 waiting="form" 时渲染 [data-pending-jump="form"] 及等待文案并响应点击', () => {
    const onClick = vi.fn()
    act(() => {
      root.render(
        createElement(ScrollToBottomButton, {
          visible: true,
          running: true,
          waiting: 'form',
          onClick
        })
      )
    })
    const btn = container.querySelector<HTMLButtonElement>('[data-pending-jump="form"]')
    expect(btn).not.toBeNull()
    expect(btn!.textContent).toContain(en.pendingInputs.jumpChoice)
    expect(btn!.classList.contains('border-accent/45')).toBe(true)
    act(() => btn!.click())
    expect(onClick).toHaveBeenCalledTimes(1)
  })

  it('newContent="up" / "down" 时渲染 [data-new-content-jump] 及新内容文案并响应点击', () => {
    const onClick = vi.fn()
    act(() => {
      root.render(
        createElement(ScrollToBottomButton, {
          visible: true,
          running: false,
          newContent: 'up',
          onClick
        })
      )
    })
    const upBtn = container.querySelector<HTMLButtonElement>('[data-new-content-jump="up"]')
    expect(upBtn).not.toBeNull()
    expect(upBtn!.textContent).toContain(en.chat.newContent)
    expect(upBtn!.querySelector('svg.lucide-arrow-up')).not.toBeNull()
    act(() => upBtn!.click())
    expect(onClick).toHaveBeenCalledTimes(1)

    act(() => {
      root.render(
        createElement(ScrollToBottomButton, {
          visible: true,
          running: false,
          newContent: 'down',
          onClick
        })
      )
    })
    const downBtn = container.querySelector<HTMLButtonElement>('[data-new-content-jump="down"]')
    expect(downBtn).not.toBeNull()
    expect(downBtn!.querySelector('svg.lucide-arrow-down')).not.toBeNull()
  })

  it('waiting 优先级高于 newContent', () => {
    act(() => {
      root.render(
        createElement(ScrollToBottomButton, {
          visible: true,
          running: true,
          waiting: 'ask',
          newContent: 'up',
          onClick: vi.fn()
        })
      )
    })
    expect(container.querySelector('[data-pending-jump="ask"]')).not.toBeNull()
    expect(container.querySelector('[data-new-content-jump]')).toBeNull()
  })
})
