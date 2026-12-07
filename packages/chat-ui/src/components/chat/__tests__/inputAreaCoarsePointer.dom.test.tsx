// @vitest-environment jsdom
/**
 * 输入框粗指针（iPad / 触屏）回车换行与快捷键发送（InputArea.tsx，jsdom）。
 *
 *   IA-1 粗指针设备（matchMedia('(pointer: coarse)') 为 true，density: 'compact'）：普通 Enter 换行不发送
 *   IA-2 粗指针设备 Cmd+Enter 与 Ctrl+Enter 仍可发送，Shift+Cmd+Enter 不发送
 *   IA-3 细指针回归与缺失 matchMedia 降级（普通 Enter 发送、Shift+Enter 不发送）
 *   IA-4 粗指针边界（流式 steer、IME 组字、纯空白草稿、density: 'touch'）
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import i18n from 'i18next'
import { initReactI18next } from 'react-i18next'
import en from '@shuvix/chat-protocol/i18n/locales/en.json'
import type { AvailableModel, ProviderInfo } from '@shuvix/chat-protocol/types/provider'

const mocks = vi.hoisted(() => ({
  models: { activeProvider: 'prov-1', activeModel: 'model-m' }
}))

vi.mock('@shuvix/chat-ui', () => {
  const api = (): unknown => (globalThis as unknown as { window: { api: unknown } }).window.api
  return {
    getHostApi: api,
    getSessionChannelApi: api,
    useChatHost: () => ({
      models: {
        activeProvider: mocks.models.activeProvider,
        activeModel: mocks.models.activeModel,
        setActiveProvider: vi.fn(),
        setActiveModel: vi.fn()
      }
    })
  }
})

vi.mock('../../../utils/imageProcessing', () => ({
  fileToImageData: async (f: File) => ({
    data: f.name,
    mimeType: f.type,
    preview: 'data:' + f.type
  })
}))

import { applySessionView, useChatStore } from '../../../stores/chatStore'
import { useModelCatalogStore } from '../../../stores/modelCatalogStore'
import { InputArea, type InputAreaProps } from '../InputArea'
import { V, resetStore, store } from '../../../__tests__/support/views'
import {
  ChatHostContext,
  type ChatDensity,
  type ChatHostValue
} from '../../../host/chatHostContext'

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true

const P = 'prov-1'
const M = 'model-m'

interface FakeAgent {
  init: () => Promise<unknown>
  prompt: ReturnType<typeof vi.fn>
  steer: ReturnType<typeof vi.fn>
  followUp: ReturnType<typeof vi.fn>
  abort: ReturnType<typeof vi.fn>
  respondToInput: ReturnType<typeof vi.fn>
}

let agent: FakeAgent

function buildApi(): Record<string, unknown> {
  agent = {
    init: async () => ({
      success: true,
      created: true,
      provider: P,
      model: M,
      capabilities: {},
      modelMetadata: {},
      workingDirectory: '/w',
      enabledTools: []
    }),
    prompt: vi.fn(async () => ({ success: true })),
    steer: vi.fn(async () => ({ success: true })),
    followUp: vi.fn(async () => ({ success: true })),
    abort: vi.fn(async () => ({ success: true })),
    respondToInput: vi.fn(async () => ({ success: true }))
  }
  return {
    session: { list: async () => [], updateEnabledTools: vi.fn(async () => ({ success: true })) },
    agent,
    tools: { list: async () => [] },
    files: { scan: async () => ({ root: null, paths: [] }) },
    mentions: { listKnowledgeEntries: async () => [] },
    events: { subscribe: () => () => {} },
    app: { openSettings: () => {} }
  }
}

const PROVIDER: ProviderInfo = {
  id: P,
  name: 'openai',
  displayName: 'Prov One',
  apiKey: '',
  baseUrl: '',
  apiProtocol: 'openai-completions' as ProviderInfo['apiProtocol'],
  metadata: '',
  isBuiltin: 0,
  isEnabled: 1,
  sortOrder: 0,
  createdAt: 0,
  updatedAt: 0
}

const MODEL: AvailableModel = {
  id: 'row-m',
  providerId: P,
  modelId: M,
  isEnabled: 1,
  sortOrder: 0,
  capabilities: '{}',
  providerName: 'openai'
}

let container: HTMLDivElement
let root: Root

function setCoarsePointer(matches: boolean | 'undefined'): void {
  if (matches === 'undefined') {
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      writable: true,
      value: undefined
    })
    return
  }
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    writable: true,
    value: vi.fn((query: string) => ({
      matches: query === '(pointer: coarse)' ? matches : false,
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {}
    }))
  })
}

async function flush(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
}

async function mountInput(density: ChatDensity = 'compact'): Promise<void> {
  await act(async () => {
    const Area = InputArea as (props: InputAreaProps) => React.JSX.Element
    const area = createElement(Area, { inline: true })
    root.render(
      createElement(ChatHostContext.Provider, { value: { density } as ChatHostValue }, area)
    )
  })
  await flush()
}

const textarea = (): HTMLTextAreaElement =>
  container.querySelector<HTMLTextAreaElement>('textarea:not([data-other-input])')!

async function type(value: string): Promise<void> {
  const el = textarea()
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!
  await act(async () => {
    setter.call(el, value)
    el.selectionStart = el.selectionEnd = value.length
    el.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await flush()
}

async function pressEnter(
  opts: {
    shiftKey?: boolean
    ctrlKey?: boolean
    metaKey?: boolean
    isComposing?: boolean
    keyCode?: number
  } = {}
): Promise<boolean> {
  const event = new KeyboardEvent('keydown', {
    key: 'Enter',
    bubbles: true,
    cancelable: true,
    shiftKey: opts.shiftKey,
    ctrlKey: opts.ctrlKey,
    metaKey: opts.metaKey,
    isComposing: opts.isComposing
  })
  if (opts.keyCode !== undefined) {
    Object.defineProperty(event, 'keyCode', { value: opts.keyCode })
  }
  let notCancelled = true
  await act(async () => {
    notCancelled = textarea().dispatchEvent(event)
  })
  await flush()
  return notCancelled
}

function busy(): void {
  act(() => applySessionView('s1', V('s1', { run: { state: 'busy' } })))
}

function idle(): void {
  act(() => applySessionView('s1', V('s1', { run: { state: 'idle' } })))
}

beforeAll(async () => {
  await i18n.use(initReactI18next).init({
    lng: 'en',
    resources: { en: { translation: en } },
    showSupportNotice: false
  })
  Element.prototype.scrollIntoView = vi.fn()
})

beforeEach(() => {
  ;(window as unknown as { api: unknown }).api = buildApi()
  useModelCatalogStore.setState({ loaded: true, providers: [PROVIDER], availableModels: [MODEL] })
  resetStore('s1')
  useChatStore.setState({
    sessions: [
      {
        id: 's1',
        title: 's1',
        projectId: null,
        parentId: null,
        settings: {},
        createdAt: 0,
        updatedAt: 0,
        lastActiveAt: 0
      }
    ],
    slashCommands: [],
    modelSupportsVision: false,
    maxContextTokens: 0
  })
  idle()
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  delete (window as { matchMedia?: unknown }).matchMedia
  vi.restoreAllMocks()
})

describe('InputArea coarse pointer Enter handling', () => {
  it('IA-1 coarse pointer with compact density treats plain Enter as newline without sending', async () => {
    setCoarsePointer(true)
    await mountInput('compact')
    await type('hello coarse')

    // Plain Enter is not prevented (allows newline) and does not send
    expect(await pressEnter()).toBe(true)
    expect(agent.prompt).not.toHaveBeenCalled()
    expect(store().inputText).toBe('hello coarse')

    // Shift+Enter also does not send
    expect(await pressEnter({ shiftKey: true })).toBe(true)
    expect(agent.prompt).not.toHaveBeenCalled()
    expect(store().inputText).toBe('hello coarse')
  })

  it('IA-2 coarse pointer sends on Cmd+Enter and Ctrl+Enter, but does not send on Shift+Cmd+Enter', async () => {
    setCoarsePointer(true)
    await mountInput('compact')

    // Shift+Cmd+Enter does not send
    await type('keep draft')
    expect(await pressEnter({ shiftKey: true, metaKey: true })).toBe(true)
    expect(agent.prompt).not.toHaveBeenCalled()
    expect(store().inputText).toBe('keep draft')

    // Cmd+Enter sends
    expect(await pressEnter({ metaKey: true })).toBe(false)
    expect(agent.prompt).toHaveBeenCalledTimes(1)
    expect(agent.prompt.mock.calls[0]![0]).toMatchObject({ sessionId: 's1', text: 'keep draft' })
    expect(store().inputText).toBe('')

    // Ctrl+Enter sends
    await type('send via ctrl')
    expect(await pressEnter({ ctrlKey: true })).toBe(false)
    expect(agent.prompt).toHaveBeenCalledTimes(2)
    expect(agent.prompt.mock.calls[1]![0]).toMatchObject({
      sessionId: 's1',
      text: 'send via ctrl'
    })
    expect(store().inputText).toBe('')
  })

  it('IA-3 fine pointer and missing matchMedia preserve plain Enter send and Shift+Enter newline', async () => {
    // Fine pointer
    setCoarsePointer(false)
    await mountInput('compact')
    await type('fine desktop')
    expect(await pressEnter({ shiftKey: true })).toBe(true)
    expect(agent.prompt).not.toHaveBeenCalled()

    expect(await pressEnter()).toBe(false)
    expect(agent.prompt).toHaveBeenCalledTimes(1)
    expect(agent.prompt.mock.calls[0]![0]).toMatchObject({ sessionId: 's1', text: 'fine desktop' })

    // Missing matchMedia degrades safely to fine pointer behavior
    setCoarsePointer('undefined')
    await type('no matchMedia')
    expect(await pressEnter({ shiftKey: true })).toBe(true)
    expect(agent.prompt).toHaveBeenCalledTimes(1)

    expect(await pressEnter()).toBe(false)
    expect(agent.prompt).toHaveBeenCalledTimes(2)
    expect(agent.prompt.mock.calls[1]![0]).toMatchObject({
      sessionId: 's1',
      text: 'no matchMedia'
    })
  })

  it('IA-4 coarse pointer edge cases: streaming steer, IME composing, whitespace-only draft, and touch density', async () => {
    setCoarsePointer(true)
    await mountInput('compact')

    // ① Streaming: plain Enter does not steer; Cmd+Enter / Ctrl+Enter steer
    busy()
    await flush()
    await type('steer message')
    expect(await pressEnter()).toBe(true)
    expect(agent.steer).not.toHaveBeenCalled()
    expect(agent.prompt).not.toHaveBeenCalled()

    expect(await pressEnter({ metaKey: true })).toBe(false)
    expect(agent.steer).toHaveBeenCalledTimes(1)
    expect(agent.steer.mock.calls[0]![0]).toMatchObject({ sessionId: 's1', text: 'steer message' })

    await type('steer via ctrl')
    expect(await pressEnter({ ctrlKey: true })).toBe(false)
    expect(agent.steer).toHaveBeenCalledTimes(2)
    expect(agent.steer.mock.calls[1]![0]).toMatchObject({
      sessionId: 's1',
      text: 'steer via ctrl'
    })

    // ② IME composing: neither isComposing nor keyCode 229 sends even with Cmd/Ctrl+Enter
    idle()
    await flush()
    await type('zhongwen')
    expect(await pressEnter({ metaKey: true, isComposing: true })).toBe(true)
    expect(await pressEnter({ ctrlKey: true, keyCode: 229 })).toBe(true)
    expect(agent.prompt).not.toHaveBeenCalled()

    // ③ Whitespace-only draft: Cmd+Enter / Ctrl+Enter does not call prompt or steer
    await type('   \n  ')
    await pressEnter({ metaKey: true })
    await pressEnter({ ctrlKey: true })
    expect(agent.prompt).not.toHaveBeenCalled()

    busy()
    await flush()
    await pressEnter({ metaKey: true })
    expect(agent.steer).toHaveBeenCalledTimes(2)

    // ④ density: 'touch' forces coarse behavior even when matchMedia('(pointer: coarse)') is false
    idle()
    await flush()
    setCoarsePointer(false)
    await mountInput('touch')
    await type('touch density')
    expect(await pressEnter()).toBe(true)
    expect(agent.prompt).not.toHaveBeenCalled()

    expect(await pressEnter({ metaKey: true })).toBe(false)
    expect(agent.prompt).toHaveBeenCalledTimes(1)
    expect(agent.prompt.mock.calls[0]![0]).toMatchObject({
      sessionId: 's1',
      text: 'touch density'
    })
  })
})
