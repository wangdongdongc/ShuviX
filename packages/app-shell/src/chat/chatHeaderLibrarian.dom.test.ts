// @vitest-environment jsdom
/**
 * ChatHeader 标题兜底：管理员临时会话不在 session.list（chatStore.sessions）里时，从共享的
 * librarianCache 读标题；普通会话标题优先；两者都没有不渲染标题；sessionConfig 开启时兜底标题可点。
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import i18n from 'i18next'
import { initReactI18next } from 'react-i18next'
import en from '@shuvix/chat-protocol/i18n/locales/en.json'

const hoisted = vi.hoisted(() => ({
  state: {
    activeSessionId: 'ls1' as string | null,
    sessions: [] as Array<{ id: string; title: string; settings: Record<string, never> }>
  }
}))

vi.mock('@shuvix/chat-ui', async () => {
  const { createElement: h } = await import('react')
  return {
    useChatStore: (selector: (s: typeof hoisted.state) => unknown) => selector(hoisted.state),
    useChatHost: () => ({ appearance: { focusMode: false } }),
    RedactedText: ({ text }: { text: string }) => h('span', null, text)
  }
})

import { ChatHeader } from './ChatHeader'
import { replaceLibrarianSummaries } from '../sidebar/librarianCache'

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
    interpolation: { escapeValue: false }
  })
})

beforeEach(() => {
  hoisted.state = { activeSessionId: 'ls1', sessions: [] }
  act(() =>
    replaceLibrarianSummaries([
      {
        bundle: 'projects/p1',
        sessionId: 'ls1',
        title: '管理员标题',
        busy: false,
        queued: 0,
        updatedAt: 1
      }
    ])
  )
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  act(() => replaceLibrarianSummaries([]))
})

function render(props: Parameters<typeof ChatHeader>[0] = {}): void {
  act(() => root.render(createElement(ChatHeader, props)))
}

const trigger = (): HTMLElement | null => container.querySelector('[data-session-config-trigger]')

describe('UI-06 ChatHeader 管理员标题兜底', () => {
  it('① sessions 无该会话且缓存有 ls1 → 显示管理员标题', () => {
    render()
    expect(container.textContent).toContain('管理员标题')
    expect(trigger()).toBeNull() // caps.sessionConfig 缺省 false 用 span
  })

  it('② sessions 有同 id 普通会话 → 优先普通会话标题', () => {
    hoisted.state.sessions = [{ id: 'ls1', title: '普通会话标题', settings: {} }]
    render()
    expect(container.textContent).toContain('普通会话标题')
    expect(container.textContent).not.toContain('管理员标题')
  })

  it('③ 缓存与 sessions 都没有 → 不渲染标题文本与 trigger', () => {
    hoisted.state.activeSessionId = 'ls-missing'
    render({ caps: { sessionConfig: true } })
    expect(container.textContent?.trim()).toBe('')
    expect(trigger()).toBeNull()
  })

  it('④ caps.sessionConfig=true 时兜底标题带 trigger 且点击回调触发', () => {
    const onOpenSessionConfig = vi.fn()
    render({ caps: { sessionConfig: true }, onOpenSessionConfig })
    const btn = trigger()
    expect(btn).not.toBeNull()
    expect(btn!.textContent).toBe('管理员标题')
    act(() => {
      btn!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    expect(onOpenSessionConfig).toHaveBeenCalledTimes(1)
  })
})
