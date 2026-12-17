// @vitest-environment jsdom
/**
 * AssistantBubble 截断提示（`metadata.truncated`）呈现（jsdom）：
 *
 *  - UI-AB-01 非流式末条 metadata: { stopped: true, truncated: true } → 渲染 [data-truncated-notice]，
 *             文本匹配 t('chat.outputTruncated')
 *  - UI-AB-02 isStreaming={true} 且末条带 truncated: true → 不渲染 [data-truncated-notice]
 *  - UI-AB-03 非流式普通消息与仅 stopped: true（无 truncated）→ 不渲染 [data-truncated-notice]
 *  - UI-AB-04 多条连续消息 [msg1, msg2]：仅 msg1 带 truncated → 不渲染；msg2 带 truncated → 渲染
 *  - UI-AB-05 末条仅含 skipped 工具块（无正文）且带 stopped + truncated → 工具块 skipped 且底部渲染截断提示
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import i18n from 'i18next'
import { initReactI18next } from 'react-i18next'
import en from '@shuvix/chat-protocol/i18n/locales/en.json'
import type { AssistantMessage } from '@shuvix/chat-protocol/types/chatMessage'

vi.mock('@shuvix/chat-ui', () => ({ getHostApi: () => null }))
vi.mock('../../../hooks/useTtsPlayback', () => ({
  useTtsPlayback: () => ({
    isPlaying: false,
    isLoading: false,
    playingMessageId: null,
    speak: () => {},
    stop: () => {}
  })
}))

import { AssistantBubble } from '../AssistantBubble'
import { assistant, resetStore, text, toolBlock } from '../../../__tests__/support/views'

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true

const SID = 's1'

let container: HTMLDivElement
let root: Root

function renderBubble(msgs: AssistantMessage[], isStreaming?: boolean): void {
  act(() => {
    root.render(
      createElement(AssistantBubble, {
        msgs,
        ...(isStreaming === undefined ? {} : { isStreaming })
      })
    )
  })
}

const truncatedNotice = (): HTMLElement | null => container.querySelector('[data-truncated-notice]')

beforeAll(async () => {
  await i18n.use(initReactI18next).init({
    lng: 'en',
    resources: { en: { translation: en } },
    showSupportNotice: false
  })
})

beforeEach(() => {
  resetStore(SID)
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
})

describe('AssistantBubble —— 输出截断提示（UI-AB-01…UI-AB-05）', () => {
  it('UI-AB-01 非流式末条带 stopped + truncated → 渲染 [data-truncated-notice] 且文本匹配 chat.outputTruncated', () => {
    renderBubble([
      assistant('a1', [text('partial response')], SID, { stopped: true, truncated: true })
    ])

    const notice = truncatedNotice()
    expect(notice).not.toBeNull()
    expect(notice?.textContent).toBe(i18n.t('chat.outputTruncated'))
  })

  it('UI-AB-02 isStreaming=true 且末条带 truncated: true → 不渲染 [data-truncated-notice]', () => {
    renderBubble(
      [assistant('a1', [text('still streaming')], SID, { stopped: true, truncated: true })],
      true
    )

    expect(truncatedNotice()).toBeNull()
  })

  it('UI-AB-03 非流式普通消息与仅 stopped: true（无 truncated）→ 均不渲染 [data-truncated-notice]', () => {
    renderBubble([assistant('a1', [text('normal reply')], SID, null)])
    expect(truncatedNotice()).toBeNull()

    renderBubble([assistant('a2', [text('aborted reply')], SID, { stopped: true })])
    expect(truncatedNotice()).toBeNull()
  })

  it('UI-AB-04 多条连续消息 [msg1, msg2]：仅 msg1 带 truncated → 不渲染；msg2 带 truncated → 渲染', () => {
    renderBubble([
      assistant('a1', [toolBlock('c1', 'read', { path: 'a.ts' }, { result: 'ok' })], SID, {
        stopped: true,
        truncated: true
      }),
      assistant('a2', [text('final reply')], SID, null)
    ])
    expect(truncatedNotice()).toBeNull()

    renderBubble([
      assistant('a1', [toolBlock('c1', 'read', { path: 'a.ts' }, { result: 'ok' })], SID, null),
      assistant('a2', [text('cut off reply')], SID, { stopped: true, truncated: true })
    ])
    expect(truncatedNotice()).not.toBeNull()
    expect(truncatedNotice()?.textContent).toBe(i18n.t('chat.outputTruncated'))
  })

  it('UI-AB-05 末条仅含 skipped 工具块（无正文）且带 stopped + truncated → 工具块 skipped 且底部渲染截断提示', () => {
    renderBubble([
      assistant('a1', [toolBlock('c1', 'bash', { command: 'ls' }, { skipped: true })], SID, {
        stopped: true,
        truncated: true
      })
    ])

    expect(container.querySelector('[data-tool-status="skipped"]')).not.toBeNull()
    expect(truncatedNotice()).not.toBeNull()
    expect(truncatedNotice()?.textContent).toBe(i18n.t('chat.outputTruncated'))
  })
})
