// @vitest-environment jsdom
/**
 * `Conversation` 对话历史快速定位集成 DOM 测试（jsdom）：
 *   UHI-INT-01 ⌘/Ctrl + J 开关目录（含 < 3 条无效果与 isComposing: true 忽略）
 *   UHI-INT-02 Alt + ↑ / ↓ 逐条步进与边界钳位
 *   UHI-INT-03 Alt + ↑ / ↓ 焦点保护（非空 textarea / input / contentEditable 不拦截；空输入框允许步进）
 *   UHI-INT-04 已加载消息跳转 scrollToIndex 参数（<= 18 smooth，> 18 auto）与 data-jump-highlight 1400ms 自动清除
 *   UHI-INT-05 跳转未加载压缩段自动连续拉取 listCompacted 直至目标落定后滚动并高亮
 *   UHI-INT-06 拉取失败或到头未找到时优雅停止并清除 jumpingToId
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, createElement, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import i18n from 'i18next'
import { initReactI18next } from 'react-i18next'
import zh from '@shuvix/chat-protocol/i18n/locales/zh.json'
import type { ChatApi } from '@shuvix/chat-protocol/chatApi'
import type { ChatMessage, CompactedUserMessage } from '@shuvix/chat-protocol/types/chatMessage'

interface VirtuosoStubProps {
  firstItemIndex?: number
  data: Array<{ key: string; msg: { id: string } }>
  itemContent: (index: number, item: unknown) => ReactNode
  computeItemKey: (index: number, item: unknown) => string
  scrollerRef?: (el: HTMLElement | Window | null) => void
  rangeChanged?: (range: { startIndex: number; endIndex: number }) => void
  components: {
    List: (props: Record<string, unknown>) => ReactNode
    Footer: (props: { context: unknown }) => ReactNode
  }
  context: {
    landed: boolean
    onInputResponse: (requestId: string, response: unknown) => void
  }
}

const virt = vi.hoisted(() => ({
  props: null as VirtuosoStubProps | null,
  scrollToIndex: vi.fn(),
  scroller: null as HTMLElement | null
}))

vi.mock('react-virtuoso', async () => {
  const React = await import('react')
  const Virtuoso = React.forwardRef<unknown, VirtuosoStubProps>(function VirtuosoStub(props, ref) {
    React.useImperativeHandle(ref, () => ({ scrollToIndex: virt.scrollToIndex }), [])
    virt.props = props
    React.useEffect(() => {
      props.scrollerRef?.(virt.scroller)
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [])
    return React.createElement(
      'div',
      { 'data-virtuoso-stub': '' },
      props.data.map((item, i) =>
        React.createElement(
          React.Fragment,
          { key: props.computeItemKey(i, item) },
          props.itemContent((props.firstItemIndex ?? 0) + i, item)
        )
      )
    )
  })
  return { Virtuoso }
})

vi.mock('@shuvix/chat-ui', () => ({
  useChatHost: () => ({ appearance: { focusMode: false } })
}))

vi.mock('../../../host/chatHostContext', () => ({
  useChatDensity: () => 'compact'
}))

vi.mock('../InputArea', async () => {
  const React = await import('react')
  return {
    InputArea: () => React.createElement('div', { 'data-stub-input': '' })
  }
})
vi.mock('../StreamingFooter', () => ({ StreamingFooter: () => null }))
vi.mock('../../common/ConfirmDialog', () => ({ ConfirmDialog: () => null }))
vi.mock('../MessageRenderer', async () => {
  const React = await import('react')
  return {
    STREAMING_PLACEHOLDER_ID: 'streaming-live',
    MessageRenderer: ({
      item,
      highlighted
    }: {
      item: { key: string; msg: { id: string } }
      highlighted?: boolean
    }) =>
      React.createElement('div', {
        'data-stub-item': item.key,
        'data-msg-id': item.msg.id,
        'data-jump-highlight': highlighted ? '' : undefined
      })
  }
})
vi.mock('../../../hooks/useChatActions', () => ({
  useChatActions: () => ({
    handleRollback: () => {},
    pendingRollbackId: null,
    confirmRollback: () => {},
    cancelRollback: () => {},
    handleRegenerate: () => {},
    canRollback: true,
    handleInputResponse: () => {}
  })
}))

import { applySessionView, useChatStore } from '../../../stores/chatStore'
import { Conversation } from '../Conversation'
import { V, assistant, resetStore, text, user } from '../../../__tests__/support/views'
import { setChatApi } from '../../../api/chatApi'

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true

const S1 = 's1'
let container: HTMLDivElement
let root: Root

beforeAll(async () => {
  await i18n.use(initReactI18next).init({
    lng: 'zh',
    resources: { zh: { translation: zh } },
    interpolation: { escapeValue: false }
  })
})

function makeScroller(clientWidth = 1000): HTMLElement {
  const el = document.createElement('div')
  Object.defineProperty(el, 'clientWidth', { configurable: true, get: () => clientWidth })
  Object.defineProperty(el, 'offsetWidth', { configurable: true, get: () => clientWidth })
  Object.defineProperty(el, 'clientHeight', { configurable: true, get: () => 600 })
  Object.defineProperty(el, 'scrollHeight', { configurable: true, get: () => 2000 })
  return el
}

function makeTurns(count: number, sid = S1): ChatMessage[] {
  const msgs: ChatMessage[] = []
  for (let i = 1; i <= count; i++) {
    msgs.push(user(`u${i}`, `user message ${i}`, sid))
    msgs.push(assistant(`a${i}`, [text(`reply ${i}`)], sid))
  }
  return msgs
}

const summaryMsg = (id: string, sid = S1): ChatMessage =>
  assistant(id, [text(`summary ${id}`)], sid, { isCompactionSummary: true })

function reportVisibleRange(startDataIndex: number, endDataIndex: number): void {
  const base = virt.props!.firstItemIndex ?? 0
  act(() => {
    virt.props!.rangeChanged?.({
      startIndex: base + startDataIndex,
      endIndex: base + endDataIndex
    })
  })
}

function mountConversation(messages: ChatMessage[], sid = S1): void {
  act(() => {
    useChatStore.setState({ active: { type: 'session', id: sid }, activeSessionId: sid })
    applySessionView(sid, V(sid, { messages }))
    root.render(createElement(Conversation, { sessionId: sid }))
  })
}

function pressKey(init: KeyboardEventInit): void {
  act(() => {
    window.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init }))
  })
}

beforeEach(() => {
  resetStore()
  virt.props = null
  virt.scrollToIndex.mockReset()
  virt.scroller = makeScroller(1000)
  setChatApi({ session: {}, message: {} } as unknown as ChatApi)
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  Element.prototype.scrollIntoView = vi.fn()
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  setChatApi(null as unknown as ChatApi)
  vi.useRealTimers()
})

describe('Conversation + ConversationMinimap integration', () => {
  it('UHI-INT-01 ⌘/Ctrl + J 开关目录（< 3 条无效果，isComposing: true 忽略）', () => {
    // 只有 2 条用户消息：⌘+J 无效果
    mountConversation(makeTurns(2))
    pressKey({ key: 'j', metaKey: true })
    expect(container.querySelector('[data-user-history-panel]')).toBeNull()

    // 3 条用户消息：⌘+J 打开，Ctrl+J 关闭
    mountConversation(makeTurns(3))
    expect(container.querySelector('[data-user-history-panel]')).toBeNull()

    // 输入法组字中（isComposing: true）忽略
    pressKey({ key: 'j', metaKey: true, isComposing: true })
    expect(container.querySelector('[data-user-history-panel]')).toBeNull()

    pressKey({ key: 'j', metaKey: true })
    expect(container.querySelector('[data-user-history-panel]')).not.toBeNull()

    pressKey({ key: 'J', ctrlKey: true })
    expect(container.querySelector('[data-user-history-panel]')).toBeNull()
  })

  it('UHI-INT-02 Alt + ↑ / ↓ 逐条步进与边界钳位', () => {
    mountConversation(makeTurns(3))
    // 视口当前在第 2 轮（dataIndex 2 = u2）
    reportVisibleRange(2, 3)

    // Alt + ↑ -> 跳到 u1（dataIndex 0）
    pressKey({ key: 'ArrowUp', altKey: true })
    expect(virt.scrollToIndex).toHaveBeenLastCalledWith({
      index: 0,
      align: 'start',
      behavior: 'smooth'
    })

    // 模拟视口到达 u1（dataIndex 0），再按 Alt + ↑ 钳位在 0
    reportVisibleRange(0, 1)
    pressKey({ key: 'ArrowUp', altKey: true })
    expect(virt.scrollToIndex).toHaveBeenLastCalledWith({
      index: 0,
      align: 'start',
      behavior: 'smooth'
    })

    // Alt + ↓ -> u2（dataIndex 2）
    pressKey({ key: 'ArrowDown', altKey: true })
    expect(virt.scrollToIndex).toHaveBeenLastCalledWith({
      index: 2,
      align: 'start',
      behavior: 'smooth'
    })

    // 模拟视口到达 u3（dataIndex 4），再按 Alt + ↓ 钳位在最后一条（dataIndex 4）
    reportVisibleRange(4, 5)
    pressKey({ key: 'ArrowDown', altKey: true })
    expect(virt.scrollToIndex).toHaveBeenLastCalledWith({
      index: 4,
      align: 'start',
      behavior: 'smooth'
    })
  })

  it('UHI-INT-03 Alt + ↑ / ↓ 焦点保护：非空 textarea/input/contentEditable 不拦截，空输入框允许步进', () => {
    mountConversation(makeTurns(3))
    reportVisibleRange(2, 3)

    const textarea = document.createElement('textarea')
    textarea.value = 'draft text'
    document.body.appendChild(textarea)
    textarea.focus()
    pressKey({ key: 'ArrowUp', altKey: true })
    expect(virt.scrollToIndex).not.toHaveBeenCalled()

    // 清空 textarea 后允许步进
    textarea.value = ''
    pressKey({ key: 'ArrowUp', altKey: true })
    expect(virt.scrollToIndex).toHaveBeenCalledTimes(1)
    textarea.remove()

    const input = document.createElement('input')
    input.value = 'hello'
    document.body.appendChild(input)
    input.focus()
    pressKey({ key: 'ArrowDown', altKey: true })
    expect(virt.scrollToIndex).toHaveBeenCalledTimes(1)

    input.value = ''
    pressKey({ key: 'ArrowDown', altKey: true })
    expect(virt.scrollToIndex).toHaveBeenCalledTimes(2)
    input.remove()

    const editable = document.createElement('div')
    editable.tabIndex = 0
    editable.contentEditable = 'true'
    Object.defineProperty(editable, 'isContentEditable', { configurable: true, get: () => true })
    editable.textContent = 'some rich text'
    document.body.appendChild(editable)
    editable.focus()
    expect(document.activeElement).toBe(editable)
    pressKey({ key: 'ArrowUp', altKey: true })
    expect(virt.scrollToIndex).toHaveBeenCalledTimes(2)

    editable.textContent = ''
    pressKey({ key: 'ArrowUp', altKey: true })
    expect(virt.scrollToIndex).toHaveBeenCalledTimes(3)
    editable.remove()
  })

  it('UHI-INT-04 已加载消息跳转：距离 <= 18 用 smooth，> 18 用 auto；data-jump-highlight 1400ms 后自动清除', () => {
    vi.useFakeTimers()
    // 15 轮 = 30 个 visible items（u1 在 0，u10 在 18，u11 在 20）
    mountConversation(makeTurns(15))
    reportVisibleRange(0, 2)

    // 打开目录，点击 u10（dataIndex = 18，dist = 18 <= 18 -> smooth）
    pressKey({ key: 'j', metaKey: true })
    const btn10 = container.querySelector<HTMLButtonElement>('[data-history-entry-id="u10"]')!
    act(() => {
      btn10.click()
    })
    expect(virt.scrollToIndex).toHaveBeenLastCalledWith({
      index: 18,
      align: 'start',
      behavior: 'smooth'
    })
    expect(
      container.querySelector('[data-msg-id="u10"]')?.hasAttribute('data-jump-highlight')
    ).toBe(true)

    // 1399ms 时仍在高亮，1400ms 后自动清除
    act(() => {
      vi.advanceTimersByTime(1399)
    })
    expect(
      container.querySelector('[data-msg-id="u10"]')?.hasAttribute('data-jump-highlight')
    ).toBe(true)
    act(() => {
      vi.advanceTimersByTime(1)
    })
    expect(
      container.querySelector('[data-msg-id="u10"]')?.hasAttribute('data-jump-highlight')
    ).toBe(false)

    // 再次打开目录，点击 u11（dataIndex = 20，dist = 20 > 18 -> auto）
    pressKey({ key: 'j', metaKey: true })
    const btn11 = container.querySelector<HTMLButtonElement>('[data-history-entry-id="u11"]')!
    act(() => {
      btn11.click()
    })
    expect(virt.scrollToIndex).toHaveBeenLastCalledWith({
      index: 20,
      align: 'start',
      behavior: 'auto'
    })
  })

  it('UHI-INT-05 跳转未加载压缩段：自动连续拉取 listCompacted 直至目标落定后滚动并高亮', async () => {
    const compactedIndex: CompactedUserMessage[] = [
      { id: 'u1', compactionId: 'c1', text: 'oldest u1', imageCount: 0, createdAt: 100 },
      { id: 'u2', compactionId: 'c2', text: 'mid u2', imageCount: 0, createdAt: 200 }
    ]
    const listCompactedUserIndex = vi.fn().mockResolvedValue(compactedIndex)
    const listCompacted = vi.fn(async ({ compactionId }: { compactionId: string }) => {
      if (compactionId === 'c2') {
        return [summaryMsg('c1'), user('u2', 'mid u2'), assistant('a2', [text('r2')])]
      }
      if (compactionId === 'c1') {
        return [user('u1', 'oldest u1'), assistant('a1', [text('r1')])]
      }
      return []
    })
    setChatApi({
      session: {},
      message: { listCompacted, listCompactedUserIndex }
    } as unknown as ChatApi)

    // 当前活上下文：summary c2 + u3 + a3
    mountConversation([summaryMsg('c2'), user('u3', 'live u3'), assistant('a3', [text('r3')])])
    // 等 useCompactedUserIndex 落定
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })

    // 打开目录并点击最旧的未加载项 u1（在更早的 c1 段）
    pressKey({ key: 'j', metaKey: true })
    const btnU1 = container.querySelector<HTMLButtonElement>('[data-history-entry-id="u1"]')!
    expect(btnU1).not.toBeNull()
    await act(async () => {
      btnU1.click()
      for (let i = 0; i < 6; i++) await Promise.resolve()
    })

    // 自动连续拉取了 c2 与 c1 两段
    expect(listCompacted.mock.calls.map((c) => c[0].compactionId)).toEqual(['c2', 'c1'])
    // 目标 u1 落在 items[0]，完成滚动并高亮
    expect(virt.scrollToIndex).toHaveBeenCalledWith({
      index: 0,
      align: 'start',
      behavior: 'smooth'
    })
    expect(container.querySelector('[data-msg-id="u1"]')?.hasAttribute('data-jump-highlight')).toBe(
      true
    )
  })

  it('UHI-INT-06 拉取失败或到头未找到时优雅停止并清除 jumpingToId', async () => {
    const compactedIndex: CompactedUserMessage[] = [
      { id: 'u-ghost', compactionId: 'c1', text: 'ghost msg', imageCount: 0, createdAt: 100 },
      { id: 'u2', compactionId: 'c2', text: 'u2', imageCount: 0, createdAt: 200 }
    ]
    const listCompactedUserIndex = vi.fn().mockResolvedValue(compactedIndex)
    const listCompacted = vi.fn().mockRejectedValue(new Error('read failed'))
    setChatApi({
      session: {},
      message: { listCompacted, listCompactedUserIndex }
    } as unknown as ChatApi)

    mountConversation([summaryMsg('c2'), user('u3', 'live u3'), assistant('a3', [text('r3')])])
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })

    pressKey({ key: 'j', metaKey: true })
    const btnGhost = container.querySelector<HTMLButtonElement>(
      '[data-history-entry-id="u-ghost"]'
    )!
    await act(async () => {
      btnGhost.click()
      for (let i = 0; i < 6; i++) await Promise.resolve()
    })

    // 失败后停止拉取、不滚动、jumpingToId 被清除（再次打开目录不再显示加载图标）
    expect(listCompacted).toHaveBeenCalledTimes(1)
    expect(virt.scrollToIndex).not.toHaveBeenCalled()

    pressKey({ key: 'j', metaKey: true })
    const ghostAfter = container.querySelector<HTMLButtonElement>(
      '[data-history-entry-id="u-ghost"]'
    )!
    expect(ghostAfter.querySelector('svg.animate-spin')).toBeNull()

    // 情况 2：拉取到头（返回无摘要头部的末段），但目标仍不在其中 -> 优雅停止并清除 jumpingToId
    const listCompactedEnd = vi
      .fn()
      .mockResolvedValue([user('u2', 'u2'), assistant('a2', [text('r2')])])
    setChatApi({
      session: {},
      message: { listCompacted: listCompactedEnd, listCompactedUserIndex }
    } as unknown as ChatApi)
    mountConversation(
      [summaryMsg('c2', 's2'), user('u3', 'live u3', 's2'), assistant('a3', [text('r3')], 's2')],
      's2'
    )
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })

    pressKey({ key: 'j', metaKey: true })
    const btnGhost2 = container.querySelector<HTMLButtonElement>(
      '[data-history-entry-id="u-ghost"]'
    )!
    await act(async () => {
      btnGhost2.click()
      for (let i = 0; i < 6; i++) await Promise.resolve()
    })
    expect(listCompactedEnd).toHaveBeenCalledTimes(1)
    expect(virt.scrollToIndex).not.toHaveBeenCalled()
    pressKey({ key: 'j', metaKey: true })
    const ghostAfterEnd = container.querySelector<HTMLButtonElement>(
      '[data-history-entry-id="u-ghost"]'
    )!
    expect(ghostAfterEnd.querySelector('svg.animate-spin')).toBeNull()
  })
})
