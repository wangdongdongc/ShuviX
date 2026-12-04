// @vitest-environment jsdom
/**
 * 末尾错误行内联「继续」按钮的组件渲染与交互测试（UI-01 ~ UI-05）：
 *  - UI-01 MessageRenderer 渲染 [data-error-continue]、文案、点击回调与 continuingError 禁用态
 *  - UI-02 MessageRenderer 隐藏边界、与 retried 计数并存及删除按钮可用性
 *  - UI-03 Conversation 末尾错误判定与完整门控（durable/legacy、idle/busy/interrupted、run.failure、末条类型）
 *  - UI-04 Conversation 压缩前只读历史（compactedItem === true）中的 error_event 不显示继续按钮
 *  - UI-05 i18n 三语契约（en / zh / ja 的 run.interruptedContinue）
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, createElement, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import i18n from 'i18next'
import { initReactI18next } from 'react-i18next'
import en from '@shuvix/chat-protocol/i18n/locales/en.json'
import zh from '@shuvix/chat-protocol/i18n/locales/zh.json'
import ja from '@shuvix/chat-protocol/i18n/locales/ja.json'
import type { ChatApi } from '@shuvix/chat-protocol/chatApi'
import type { ChatMessage, ErrorEventMessage } from '@shuvix/chat-protocol/types/chatMessage'
import type { SessionView } from '@shuvix/chat-protocol/types/sessionView'

interface VirtuosoStubProps {
  firstItemIndex?: number
  data: Array<{ key: string }>
  itemContent: (index: number, item: unknown) => ReactNode
  computeItemKey: (index: number, item: unknown) => string
  atTopStateChange?: (atTop: boolean) => void
  atBottomStateChange?: (atBottom: boolean) => void
}

const stub = vi.hoisted(() => ({
  virt: null as VirtuosoStubProps | null,
  continueFn: vi.fn<(sid: string) => Promise<{ success: boolean }>>(async () => ({ success: true }))
}))

vi.mock('@shuvix/chat-ui', () => ({
  getHostApi: () => null,
  getSessionChannelApi: () => ({
    agent: {
      continue: (sid: string) => stub.continueFn(sid),
      prompt: vi.fn(),
      init: vi.fn(),
      respondToInput: vi.fn()
    }
  }),
  useChatHost: () => ({ appearance: { focusMode: false } })
}))
vi.mock('../../../hooks/useTtsPlayback', () => ({
  useTtsPlayback: () => ({
    isPlaying: false,
    isLoading: false,
    playingMessageId: null,
    speak: () => {},
    stop: () => {}
  })
}))
vi.mock('react-virtuoso', async () => {
  const React = await import('react')
  const Virtuoso = React.forwardRef<unknown, VirtuosoStubProps>(function VirtuosoStub(props, ref) {
    React.useImperativeHandle(ref, () => ({ scrollToIndex: () => {} }), [])
    React.useEffect(() => {
      stub.virt = props
    })
    return React.createElement(
      'div',
      { 'data-virtuoso-stub': '' },
      props.data.map((item, i) => {
        const key = props.computeItemKey(i, item)
        return React.createElement(
          React.Fragment,
          { key },
          props.itemContent((props.firstItemIndex ?? 0) + i, item)
        )
      })
    )
  })
  return { Virtuoso }
})
vi.mock('../InputArea', () => ({ InputArea: () => null }))
vi.mock('../PendingInputsPanel', () => ({ PendingInputsPanel: () => null }))
vi.mock('../StreamingFooter', () => ({ StreamingFooter: () => null }))

import { setChatApi } from '../../../api/chatApi'
import { applySessionView, useChatStore } from '../../../stores/chatStore'
import { V, assistant, errorRow, resetStore, text, user } from '../../../__tests__/support/views'
import { Conversation } from '../Conversation'
import { MessageRenderer, type VisibleItem } from '../MessageRenderer'
import { buildVisibleItems } from '../conversationItems'

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true

const SID = 's1'

let container: HTMLDivElement
let root: Root

const rowOf = (msgId: string): HTMLElement =>
  container.querySelector<HTMLElement>(`[data-msg-id="${msgId}"]`)!
const continueButtons = (scope: ParentNode = container): HTMLButtonElement[] => [
  ...scope.querySelectorAll<HTMLButtonElement>('button[data-error-continue]')
]

function compactionSummary(id: string): ChatMessage {
  return assistant(id, [text('earlier summary')], SID, { isCompactionSummary: true })
}

function seedView(messages: ChatMessage[], overrides: Partial<SessionView> = {}): void {
  act(() => {
    applySessionView(SID, V(SID, { messages, ...overrides }))
  })
}

async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve()
    await Promise.resolve()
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
  resetStore(SID)
  stub.virt = null
  stub.continueFn.mockReset()
  stub.continueFn.mockResolvedValue({ success: true })
  setChatApi(null as unknown as ChatApi)
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
})

describe('MessageRenderer inline continue button (UI-01 ~ UI-02)', () => {
  it('UI-01: renders [data-error-continue] with i18n label, triggers callback, disables when continuingError', () => {
    const err = errorRow('e1', 'model failed', SID)
    const item: VisibleItem = { key: 'e1', msg: err }
    const onContinue = vi.fn()

    act(() => {
      root.render(
        createElement(MessageRenderer, {
          item,
          lastAssistantId: null,
          lastContinuableErrorId: 'e1',
          onContinueError: onContinue,
          continuingError: false
        })
      )
    })

    const btn = container.querySelector<HTMLButtonElement>('[data-error-continue]')
    expect(btn).not.toBeNull()
    expect(btn!.getAttribute('aria-label')).toBe(en.run.interruptedContinue)
    expect(btn!.title).toBe(en.run.interruptedContinue)
    expect(btn!.disabled).toBe(false)

    act(() => btn!.click())
    expect(onContinue).toHaveBeenCalledTimes(1)

    // continuingError={true} 时按钮禁用
    act(() => {
      root.render(
        createElement(MessageRenderer, {
          item,
          lastAssistantId: null,
          lastContinuableErrorId: 'e1',
          onContinueError: onContinue,
          continuingError: true
        })
      )
    })
    const disabledBtn = container.querySelector<HTMLButtonElement>('[data-error-continue]')!
    expect(disabledBtn.disabled).toBe(true)
    act(() => disabledBtn.click())
    expect(onContinue).toHaveBeenCalledTimes(1)
  })

  it('UI-02: hides button on boundary cases; coexists with retried badge and delete button', () => {
    const eOld = errorRow('e-old', 'old error', SID)
    const eLast: ErrorEventMessage = {
      ...errorRow('e-last', 'latest error', SID),
      metadata: { retried: { count: 2, lastError: 'rate limit' } }
    }
    const u1 = user('u1', 'hello', SID)
    const a1 = assistant('a1', [text('reply')], SID)
    const items = buildVisibleItems([u1, eOld, a1, eLast], false)
    const onContinue = vi.fn()

    // 1. 仅 eLast 匹配 lastContinuableErrorId：旧错误行、user、assistant 均不渲染
    act(() => {
      root.render(
        createElement(
          'div',
          null,
          items.map((item) =>
            createElement(MessageRenderer, {
              key: item.key,
              item,
              lastAssistantId: 'a1',
              lastContinuableErrorId: 'e-last',
              onContinueError: onContinue
            })
          )
        )
      )
    })
    expect(continueButtons(rowOf('u1'))).toHaveLength(0)
    expect(continueButtons(rowOf('a1'))).toHaveLength(0)
    expect(continueButtons(rowOf('e-old'))).toHaveLength(0)
    expect(continueButtons(rowOf('e-last'))).toHaveLength(1)

    // retried 计数与继续按钮并存，且删除按钮仍可用
    const lastRow = rowOf('e-last')
    expect(lastRow.querySelector('[data-error-retries]')).not.toBeNull()
    seedView([u1, eOld, a1, eLast])
    const deleteBtn = lastRow.querySelector<HTMLButtonElement>(
      `button[aria-label="${en.common.delete}"]`
    )
    expect(deleteBtn).not.toBeNull()
    act(() => deleteBtn!.click())
    expect(useChatStore.getState().messages.some((m) => m.id === 'e-last')).toBe(false)

    // 2. lastContinuableErrorId 为 null / undefined 或未传 onContinueError 时均不渲染
    for (const props of [
      { lastContinuableErrorId: null, onContinueError: onContinue },
      { lastContinuableErrorId: undefined, onContinueError: onContinue },
      { lastContinuableErrorId: 'e-last', onContinueError: undefined }
    ]) {
      act(() => {
        root.render(
          createElement(MessageRenderer, {
            item: { key: 'e-last', msg: eLast },
            lastAssistantId: null,
            ...props
          })
        )
      })
      expect(continueButtons()).toHaveLength(0)
    }
  })
})

describe('Conversation gating and compacted history isolation (UI-03 ~ UI-04)', () => {
  it('UI-03: shows [data-error-continue] only on trailing error_event under durable + idle + run.failure', () => {
    const failedRun = { state: 'idle' as const, failure: { reason: 'model_error' as const } }
    const renderConv = (): void => {
      act(() => {
        root.render(createElement(Conversation, { sessionId: SID }))
      })
    }

    // 1. durable + idle + run.failure + 末尾 error_event（含更早的旧错误行）：仅末条显示
    seedView(
      [
        user('u1', 'first', SID),
        errorRow('e1', 'older error', SID),
        user('u2', 'second', SID),
        errorRow('e2', 'trailing error', SID)
      ],
      { run: failedRun }
    )
    renderConv()
    expect(continueButtons(rowOf('e1'))).toHaveLength(0)
    expect(continueButtons(rowOf('e2'))).toHaveLength(1)
    expect(continueButtons()).toHaveLength(1)

    // 点击按钮触发 agent.continue(SID)
    act(() => continueButtons(rowOf('e2'))[0].click())
    expect(stub.continueFn).toHaveBeenCalledTimes(1)
    expect(stub.continueFn).toHaveBeenCalledWith(SID)

    // 2. 末尾为 assistant → 不显示
    seedView(
      [user('u1', 'q', SID), errorRow('e1', 'err', SID), assistant('a1', [text('ok')], SID)],
      {
        run: failedRun
      }
    )
    expect(continueButtons()).toHaveLength(0)

    // 3. 末尾为 user → 不显示
    seedView([errorRow('e1', 'err', SID), user('u2', 'next', SID)], { run: failedRun })
    expect(continueButtons()).toHaveLength(0)

    // 4. legacy 视图 → 不显示
    seedView([user('u1', 'q', SID), errorRow('e1', 'err', SID)], {
      source: 'legacy',
      capabilities: { send: false, rollback: false, continue: false },
      conversationId: null,
      run: failedRun
    })
    expect(continueButtons()).toHaveLength(0)

    // 5. busy → 不显示
    seedView([user('u1', 'q', SID), errorRow('e1', 'err', SID)], { run: { state: 'busy' } })
    expect(continueButtons()).toHaveLength(0)

    // 6. interrupted → 不显示
    seedView([user('u1', 'q', SID), errorRow('e1', 'err', SID)], { run: { state: 'interrupted' } })
    expect(continueButtons()).toHaveLength(0)

    // 7. idle 但无 run.failure → 不显示
    seedView([user('u1', 'q', SID), errorRow('e1', 'err', SID)], { run: { state: 'idle' } })
    expect(continueButtons()).toHaveLength(0)
  })

  it('UI-04: compactedItem === true error_event never shows [data-error-continue]', async () => {
    const listCompacted = vi.fn(async () => [
      user('u-old', 'before compact', SID),
      errorRow('e-compacted', 'compacted error', SID)
    ])
    setChatApi({
      session: {},
      message: { listCompacted }
    } as unknown as ChatApi)

    seedView(
      [
        compactionSummary('c0'),
        user('u1', 'after compact', SID),
        errorRow('e-live', 'live err', SID)
      ],
      { run: { state: 'idle', failure: { reason: 'model_error' } } }
    )
    act(() => {
      root.render(createElement(Conversation, { sessionId: SID }))
    })

    act(() => stub.virt!.atBottomStateChange!(true))
    act(() => stub.virt!.atTopStateChange!(true))
    await flush()

    expect(listCompacted).toHaveBeenCalledWith({ sessionId: SID, compactionId: 'c0' })
    expect(container.querySelector('[data-msg-id="e-compacted"]')).not.toBeNull()
    expect(continueButtons(rowOf('e-compacted'))).toHaveLength(0)
    expect(continueButtons(rowOf('e-live'))).toHaveLength(1)
  })
})

describe('i18n contract for run.interruptedContinue (UI-05)', () => {
  it('UI-05: en, zh, and ja locales all define non-empty run.interruptedContinue', () => {
    for (const [lang, locale] of [
      ['en', en],
      ['zh', zh],
      ['ja', ja]
    ] as const) {
      const value = locale.run?.interruptedContinue
      expect(typeof value, lang).toBe('string')
      expect(value.trim().length, lang).toBeGreaterThan(0)
    }
  })
})
