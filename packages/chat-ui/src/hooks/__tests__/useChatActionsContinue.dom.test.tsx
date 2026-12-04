// @vitest-environment jsdom
/**
 * 报错/中断后「继续」的 Selector 与 Hook 测试（ACT-01 ~ ACT-05）：
 *  - ACT-01 selectFailedRunContinuable 门控矩阵
 *  - ACT-02 handleContinueFailedRun 正常续跑、防连点、busy 复位后再次失败可重点击
 *  - ACT-03 返回 { success: false } / reject / { success: true } 视图未离失败态均复位且不冒泡异常
 *  - ACT-04 selectIsAgentClosing === true 时禁用且早退
 *  - ACT-05 续跑在途切换会话隔离（A 的结束不误清 B 的续跑状态）
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, createElement, useEffect } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { emptySessionView, type SessionView } from '@shuvix/chat-protocol/types/sessionView'

interface Deferred<T> {
  readonly promise: Promise<T>
  resolve: (value: T) => void
  reject: (reason?: unknown) => void
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const mocks = vi.hoisted(() => ({
  continueFn: vi.fn<(sid: string) => Promise<{ success: boolean }>>(),
  promptFn: vi.fn()
}))

vi.mock('@shuvix/chat-ui', () => ({
  getHostApi: () => null,
  getSessionChannelApi: () => ({
    agent: {
      continue: (sid: string) => mocks.continueFn(sid),
      prompt: (...args: unknown[]) => mocks.promptFn(...args),
      init: vi.fn(),
      respondToInput: vi.fn()
    }
  }),
  useChatHost: () => ({ appearance: { focusMode: false } })
}))

import { applySessionView, useChatStore } from '../../stores/chatStore'
import { V, resetStore } from '../../__tests__/support/views'
import {
  selectFailedRunContinuable,
  useChatActions,
  type UseChatActionsReturn
} from '../useChatActions'

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true

const SID_A = 's-a'
const SID_B = 's-b'

let container: HTMLDivElement
let root: Root
let latest!: UseChatActionsReturn

function Harness({ sessionId }: { sessionId: string | null }): null {
  const actions = useChatActions(sessionId)
  useEffect(() => {
    latest = actions
  })
  return null
}

function mount(sessionId: string | null): void {
  act(() => {
    root.render(createElement(Harness, { sessionId }))
  })
}

function seedView(sessionId: string, overrides: Partial<SessionView> = {}): void {
  act(() => {
    applySessionView(sessionId, V(sessionId, overrides))
  })
}

async function flushMicrotasks(): Promise<void> {
  await act(async () => {
    await Promise.resolve()
    await Promise.resolve()
  })
}

beforeEach(() => {
  resetStore(SID_A)
  mocks.continueFn.mockReset()
  mocks.promptFn.mockReset()
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
})

describe('selectFailedRunContinuable (ACT-01)', () => {
  it('ACT-01: returns true only for durable + capabilities.continue + idle + run.failure', () => {
    const failedRun = { state: 'idle' as const, failure: { reason: 'model_error' as const } }

    // 1. sessionId 为 null → false
    expect(selectFailedRunContinuable(useChatStore.getState(), null)).toBe(false)

    // 2. 视图未加载 → false
    expect(selectFailedRunContinuable(useChatStore.getState(), SID_A)).toBe(false)

    // 3. 全部满足：durable + continue + idle + failure → true
    seedView(SID_A, { run: failedRun })
    expect(selectFailedRunContinuable(useChatStore.getState(), SID_A)).toBe(true)

    // 4. legacy 视图 → false
    seedView(SID_A, {
      source: 'legacy',
      capabilities: { send: false, rollback: false, continue: false },
      conversationId: null,
      run: failedRun
    })
    expect(selectFailedRunContinuable(useChatStore.getState(), SID_A)).toBe(false)

    // 5. none 视图（emptySessionView）→ false
    act(() => {
      applySessionView(SID_A, { ...emptySessionView(SID_A), run: failedRun })
    })
    expect(selectFailedRunContinuable(useChatStore.getState(), SID_A)).toBe(false)

    // 6. durable 但 capabilities.continue === false → false
    seedView(SID_A, {
      capabilities: { send: true, rollback: true, continue: false },
      run: failedRun
    })
    expect(selectFailedRunContinuable(useChatStore.getState(), SID_A)).toBe(false)

    // 7. run.state === 'busy' → false
    seedView(SID_A, { run: { state: 'busy' } })
    expect(selectFailedRunContinuable(useChatStore.getState(), SID_A)).toBe(false)

    // 8. run.state === 'interrupted' → false
    seedView(SID_A, { run: { state: 'interrupted' } })
    expect(selectFailedRunContinuable(useChatStore.getState(), SID_A)).toBe(false)

    // 9. idle 但无 run.failure → false
    seedView(SID_A, { run: { state: 'idle' } })
    expect(selectFailedRunContinuable(useChatStore.getState(), SID_A)).toBe(false)
  })
})

describe('useChatActions.handleContinueFailedRun (ACT-02 ~ ACT-05)', () => {
  it('ACT-02: calls agent.continue (not prompt), prevents double clicks, resets on busy, allows retry on next failure', async () => {
    seedView(SID_A, {
      run: { state: 'idle', failure: { reason: 'model_error', detail: '502' } }
    })
    const firstCall = createDeferred<{ success: boolean }>()
    mocks.continueFn.mockImplementationOnce(() => firstCall.promise)

    mount(SID_A)
    expect(latest.canContinueFailedRun).toBe(true)
    expect(latest.continuingFailedRun).toBe(false)

    // 首次点击 + 连续双击：只发 1 次 continue，不调 prompt
    act(() => {
      void latest.handleContinueFailedRun()
      void latest.handleContinueFailedRun()
    })
    expect(mocks.continueFn).toHaveBeenCalledTimes(1)
    expect(mocks.continueFn).toHaveBeenCalledWith(SID_A)
    expect(mocks.promptFn).not.toHaveBeenCalled()
    expect(latest.continuingFailedRun).toBe(true)

    // 视图切到 busy：按钮状态复位
    seedView(SID_A, { run: { state: 'busy' } })
    expect(latest.canContinueFailedRun).toBe(false)
    expect(latest.continuingFailedRun).toBe(false)

    firstCall.resolve({ success: true })
    await flushMicrotasks()

    // 再次失败：可重新点击
    seedView(SID_A, {
      run: { state: 'idle', failure: { reason: 'model_error', detail: '503' } }
    })
    expect(latest.canContinueFailedRun).toBe(true)
    expect(latest.continuingFailedRun).toBe(false)

    const secondCall = createDeferred<{ success: boolean }>()
    mocks.continueFn.mockImplementationOnce(() => secondCall.promise)
    act(() => {
      void latest.handleContinueFailedRun()
    })
    expect(mocks.continueFn).toHaveBeenCalledTimes(2)
    expect(latest.continuingFailedRun).toBe(true)

    secondCall.resolve({ success: true })
    await flushMicrotasks()
    expect(latest.continuingFailedRun).toBe(false)
  })

  it('ACT-03: resets continuingFailedRun on { success: false }, rejection, and { success: true } without view transition', async () => {
    seedView(SID_A, {
      run: { state: 'idle', failure: { reason: 'model_error' } }
    })
    mount(SID_A)

    // 场景 1：返回 { success: false }
    const d1 = createDeferred<{ success: boolean }>()
    mocks.continueFn.mockImplementationOnce(() => d1.promise)
    act(() => {
      void latest.handleContinueFailedRun()
    })
    expect(latest.continuingFailedRun).toBe(true)
    d1.resolve({ success: false })
    await flushMicrotasks()
    expect(latest.continuingFailedRun).toBe(false)

    // 场景 2：reject 抛错（不冒泡未捕获异常）
    const d2 = createDeferred<{ success: boolean }>()
    mocks.continueFn.mockImplementationOnce(() => d2.promise)
    let threw = false
    let pending!: Promise<void>
    act(() => {
      pending = latest.handleContinueFailedRun().catch(() => {
        threw = true
      })
    })
    expect(latest.continuingFailedRun).toBe(true)
    d2.reject(new Error('ipc disconnected'))
    await act(async () => {
      await pending
    })
    expect(threw).toBe(false)
    expect(latest.continuingFailedRun).toBe(false)

    // 场景 3：返回 { success: true } 但视图未离开失败态（例如幂等/竞态未切 busy）
    const d3 = createDeferred<{ success: boolean }>()
    mocks.continueFn.mockImplementationOnce(() => d3.promise)
    act(() => {
      void latest.handleContinueFailedRun()
    })
    expect(latest.continuingFailedRun).toBe(true)
    d3.resolve({ success: true })
    await flushMicrotasks()
    expect(latest.canContinueFailedRun).toBe(true)
    expect(latest.continuingFailedRun).toBe(false)
  })

  it('ACT-04: disables button and bails out when selectIsAgentClosing is true', async () => {
    seedView(SID_A, {
      run: { state: 'idle', failure: { reason: 'model_error' } }
    })
    act(() => {
      useChatStore.setState({ sessionClosing: { [SID_A]: true } })
    })
    mount(SID_A)
    expect(latest.continuingFailedRun).toBe(true)

    await act(async () => {
      await latest.handleContinueFailedRun()
    })
    expect(mocks.continueFn).not.toHaveBeenCalled()
  })

  it('ACT-05: isolates in-flight continue state across session switches', async () => {
    seedView(SID_A, {
      run: { state: 'idle', failure: { reason: 'model_error', detail: 'A' } }
    })
    seedView(SID_B, {
      run: { state: 'idle', failure: { reason: 'model_error', detail: 'B' } }
    })

    const callA = createDeferred<{ success: boolean }>()
    const callB = createDeferred<{ success: boolean }>()
    mocks.continueFn.mockImplementation((sid) => (sid === SID_A ? callA.promise : callB.promise))

    // 在会话 A 发起续跑（在途）
    mount(SID_A)
    act(() => {
      void latest.handleContinueFailedRun()
    })
    expect(latest.continuingFailedRun).toBe(true)

    // 切换到会话 B：B 的 continuingFailedRun 为 false
    act(() => {
      useChatStore.setState({
        active: { type: 'session', id: SID_B },
        activeSessionId: SID_B
      })
    })
    mount(SID_B)
    expect(latest.continuingFailedRun).toBe(false)

    // 在会话 B 也发起续跑（在途）
    act(() => {
      void latest.handleContinueFailedRun()
    })
    expect(latest.continuingFailedRun).toBe(true)

    // 会话 A 此时结束（先测完成或拒绝）：绝不误清会话 B 的续跑状态
    callA.reject(new Error('A failed late'))
    await flushMicrotasks()
    expect(latest.continuingFailedRun).toBe(true)

    // B 结束后才复位
    callB.resolve({ success: true })
    await flushMicrotasks()
    expect(latest.continuingFailedRun).toBe(false)
  })
})
