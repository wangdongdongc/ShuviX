// @vitest-environment jsdom
/**
 * `AssistantBubble` 过程区引导轨（`[data-process-rail]`）与终答降噪（jsdom）：
 *
 *  - DOM-AB-1 已落定且有终答正文：`border-l-2`、`opacity-70`、`hover:opacity-100`、`mb-3.5`；
 *  - DOM-AB-2 流式运行中（即使已有 `streamingContent`）不降噪：有 `border-l-2`，无 `opacity-70`；
 *  - DOM-AB-3 已落定但无终答正文（含纯空白终答 `'   \n'`）不降噪：无 `opacity-70`，有 `mb-1`；
 *  - DOM-AB-4 仅有终答正文、无过程块且无流式思考：`[data-process-rail]` 不存在；
 *  - DOM-AB-5 `leadParts`（`suggest` 前导正文）触发终答降噪；
 *  - DOM-AB-6 流式仅含 `liveThinking`：`[data-process-rail]` 存在、无 `opacity-70`、有 `mb-1`。
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import i18n from 'i18next'
import { initReactI18next } from 'react-i18next'
import en from '@shuvix/chat-protocol/i18n/locales/en.json'
import type { AssistantMessage } from '@shuvix/chat-protocol/types/chatMessage'

vi.mock('@shuvix/chat-ui', () => ({ getHostApi: () => null }))
vi.mock('../../../hooks/useTtsPlayback', () => {
  const tts = {
    isPlaying: false,
    isLoading: false,
    playingMessageId: null,
    speak: vi.fn(),
    stop: vi.fn()
  }
  return { useTtsPlayback: () => tts }
})
vi.mock('../../../utils/clipboard', () => ({ copyToClipboard: vi.fn() }))

import { useChatStore, type SessionStreamState } from '../../../stores/chatStore'
import { assistant, resetStore, text, toolBlock } from '../../../__tests__/support/views'
import { AssistantBubble } from '../AssistantBubble'

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true

const SID = 's1'

let container: HTMLDivElement
let root: Root

function renderBubble(msgs: AssistantMessage[], isStreaming = false): void {
  act(() => {
    root.render(createElement(AssistantBubble, { msgs, isStreaming }))
  })
}

function setStream(partial: Partial<SessionStreamState>): void {
  useChatStore.setState({
    sessionStreams: {
      [SID]: {
        content: '',
        thinking: '',
        isStreaming: true,
        streamingToolCall: null,
        completedStreamingToolCalls: [],
        ...partial
      }
    }
  })
}

const processRail = (): HTMLElement | null => container.querySelector('[data-process-rail]')
const classesOf = (el: HTMLElement): string[] => el.className.split(/\s+/).filter(Boolean)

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

describe('AssistantBubble —— 过程区引导轨与终答降噪（DOM-AB-1…DOM-AB-6）', () => {
  it('DOM-AB-1 已落定且有终答正文：显示引导轨并应用终答降噪与底部间距', () => {
    renderBubble([
      assistant('m1', [toolBlock('t1', 'read', { path: 'a.ts' }, { result: 'ok' })], SID),
      assistant('m2', [text('Here is the answer.')], SID)
    ])
    const rail = processRail()
    expect(rail).not.toBeNull()
    const cls = classesOf(rail!)
    expect(cls).not.toContain('border-l-2')
    expect(cls).toContain('opacity-70')
    expect(cls).toContain('hover:opacity-100')
    expect(cls).toContain('mb-3.5')
    expect(cls).not.toContain('mb-1')
  })

  it('DOM-AB-2 流式运行中（即使已有 streamingContent）不降噪', () => {
    setStream({ content: 'Streaming final answer...', isStreaming: true })
    renderBubble(
      [
        assistant('m1', [toolBlock('t1', 'read', { path: 'a.ts' }, { result: 'ok' })], SID),
        assistant('live:1', [], SID)
      ],
      true
    )
    const rail = processRail()
    expect(rail).not.toBeNull()
    const cls = classesOf(rail!)
    expect(cls).not.toContain('border-l-2')
    expect(cls).not.toContain('opacity-70')
    expect(cls).not.toContain('hover:opacity-100')
  })

  it('DOM-AB-3 已落定但无终答正文（含纯空白终答）不降噪且底部间距为 mb-1', () => {
    // 无终答正文
    renderBubble([
      assistant('m1', [toolBlock('t1', 'read', { path: 'a.ts' }, { result: 'ok' })], SID)
    ])
    const railNoAnswer = processRail()
    expect(railNoAnswer).not.toBeNull()
    expect(classesOf(railNoAnswer!)).toContain('mb-1')
    expect(classesOf(railNoAnswer!)).not.toContain('opacity-70')
    expect(classesOf(railNoAnswer!)).not.toContain('mb-3.5')

    // 纯空白终答文本 '   \n' 不误触发降噪
    renderBubble([
      assistant('m1', [toolBlock('t1', 'read', { path: 'a.ts' }, { result: 'ok' })], SID),
      assistant('m2', [text('   \n')], SID)
    ])
    const railWhitespace = processRail()
    expect(railWhitespace).not.toBeNull()
    expect(classesOf(railWhitespace!)).toContain('mb-1')
    expect(classesOf(railWhitespace!)).not.toContain('opacity-70')
    expect(classesOf(railWhitespace!)).not.toContain('mb-3.5')
  })

  it('DOM-AB-4 仅有终答正文、无过程块且无流式思考：不渲染引导轨', () => {
    renderBubble([assistant('m1', [text('Plain reply only.')], SID)])
    expect(processRail()).toBeNull()
  })

  it('DOM-AB-5 leadParts（suggest 前导正文）在已落定态下触发终答降噪', () => {
    renderBubble([
      assistant(
        'm1',
        [
          text('Summary before suggestions'),
          toolBlock(
            's1',
            'suggest',
            { suggestions: [{ title: 'Next step', message: 'Run tests' }] },
            { result: 'ok' }
          )
        ],
        SID
      ),
      assistant('m2', [], SID)
    ])
    const rail = processRail()
    expect(rail).not.toBeNull()
    const cls = classesOf(rail!)
    expect(cls).not.toContain('border-l-2')
    expect(cls).toContain('opacity-70')
    expect(cls).toContain('hover:opacity-100')
    expect(cls).toContain('mb-3.5')
  })

  it('DOM-AB-6 流式仅含 liveThinking：渲染引导轨、不降噪且底部间距为 mb-1', () => {
    setStream({ thinking: 'Analyzing the codebase...', content: '', isStreaming: true })
    renderBubble([assistant('live:1', [], SID)], true)
    const rail = processRail()
    expect(rail).not.toBeNull()
    const cls = classesOf(rail!)
    expect(cls).not.toContain('border-l-2')
    expect(cls).toContain('mb-1')
    expect(cls).not.toContain('opacity-70')
  })
})
