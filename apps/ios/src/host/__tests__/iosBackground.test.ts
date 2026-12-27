/**
 * iOS 后台保活与本地通知控制器单测（IosBackgroundController / createNoopBackgroundNativePort）：
 *
 *   - A（KA-01..KA-16）：保活策略、busy 集合同步、宽限计时与释放幂等
 *   - B（IN-01..IN-06）：init 权限/活跃态初始化、appActiveChanged 与查询竞态
 *   - C（SS-01..SS-14）：DurableSession 输入与生命周期信号挂接、替换、迟到 projector 与清理容错
 *   - D（ND-01..ND-09）：共享 NotificationCenter 决策输入（前台抑制、开关、标题、子会话归一、撤回）
 *   - E（NP-01..NP-08）：通知点击、冷启动 pendingOpenSession 消费与异常容错
 *   - F（RC-01..RC-08）：WebContent 重载后的中断恢复、熔断与 dispose 中断
 *   - G（DS-01..DS-06）：dispose 与原生 listener 迟到 resolve / remove 异常清理
 *   - H（NO-01..NO-02）：空原生端口的返回值与真实控制器组合
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { DurableSession, RunLifecycleSignal, SessionProjector } from '@shuvix/agent-runtime'
import type { ChatEvent } from '@shuvix/chat-protocol/events'
import type { AgentNotificationKind } from '@shuvix/chat-protocol/notification'
import type { InputRequest } from '@shuvix/chat-protocol/types/inputRequest'
import {
  IosBackgroundController,
  createNoopBackgroundNativePort,
  type IosBackgroundControllerDeps,
  type IosBackgroundNativePort
} from '../iosBackground'

interface Deferred<T> {
  promise: Promise<T>
  resolve(value: T): void
  reject(error: unknown): void
}

function deferred<T>(): Deferred<T> {
  let resolvePromise!: (value: T) => void
  let rejectPromise!: (error: unknown) => void
  const promise = new Promise<T>((resolve, reject) => {
    resolvePromise = resolve
    rejectPromise = reject
  })
  return { promise, resolve: resolvePromise, reject: rejectPromise }
}

async function flushMicrotasks(rounds = 10): Promise<void> {
  for (let i = 0; i < rounds; i++) await Promise.resolve()
}

type NativeListener = (data: unknown) => void
type RemoveFn = () => Promise<void>
type InputHooks = Parameters<DurableSession['subscribeInputs']>[0]

const TEMPLATES: Record<string, string> = {
  'notification.untitledSession': '未命名会话',
  'notification.askBody': '等待确认：{{detail}}',
  'notification.doneBody': '已完成',
  'notification.failedBody': '运行出错：{{error}}'
}

function translate(key: string, vars?: Record<string, string | number>): string {
  const template = TEMPLATES[key] ?? key
  return template.replace(/\{\{(\w+)\}\}/g, (_match, name: string) => String(vars?.[name] ?? ''))
}

function createNativeMock() {
  const listeners = new Set<NativeListener>()
  const rawListeners: Array<{ eventName: string; callback: NativeListener }> = []
  const addListenerCalls: Array<{
    eventName: string
    callback: NativeListener
    remove: ReturnType<typeof vi.fn<RemoveFn>>
  }> = []
  const listenerResultQueue: Array<Promise<{ remove: RemoveFn }>> = []
  let pendingStash: string | null = null

  const setKeepAlive = vi.fn<IosBackgroundNativePort['setKeepAlive']>(async () => ({}))
  const setBusySessions = vi.fn<IosBackgroundNativePort['setBusySessions']>(async () => ({}))
  const requestNotificationPermission = vi.fn<
    IosBackgroundNativePort['requestNotificationPermission']
  >(async () => ({ granted: true }))
  const showNotification = vi.fn<IosBackgroundNativePort['showNotification']>(async () => ({}))
  const dismissNotification = vi.fn<IosBackgroundNativePort['dismissNotification']>(
    async () => ({})
  )
  const dismissSessionNotifications = vi.fn<IosBackgroundNativePort['dismissSessionNotifications']>(
    async () => ({})
  )
  const consumePendingOpenSession = vi.fn<IosBackgroundNativePort['consumePendingOpenSession']>(
    async () => {
      const current = pendingStash
      pendingStash = null
      return { sessionId: current }
    }
  )
  const isAppActive = vi.fn<IosBackgroundNativePort['isAppActive']>(async () => ({ active: true }))
  const consumeRecoveryTargets = vi.fn<IosBackgroundNativePort['consumeRecoveryTargets']>(
    async () => ({ sessionIds: [] as string[] })
  )
  const shouldAutoResume = vi.fn<IosBackgroundNativePort['shouldAutoResume']>(async () => ({
    allowed: true
  }))
  const addListener = vi.fn((eventName: string, callback: NativeListener) => {
    const remove = vi.fn<RemoveFn>(async () => {
      listeners.delete(callback)
    })
    addListenerCalls.push({ eventName, callback, remove })
    rawListeners.push({ eventName, callback })
    const queued = listenerResultQueue.shift()
    if (queued) return queued
    listeners.add(callback)
    return Promise.resolve({ remove })
  })

  const port: IosBackgroundNativePort = {
    setKeepAlive,
    setBusySessions,
    requestNotificationPermission,
    showNotification,
    dismissNotification,
    dismissSessionNotifications,
    consumePendingOpenSession,
    isAppActive,
    consumeRecoveryTargets,
    shouldAutoResume,
    addListener: addListener as unknown as IosBackgroundNativePort['addListener']
  }

  return {
    port,
    setKeepAlive,
    setBusySessions,
    requestNotificationPermission,
    showNotification,
    dismissNotification,
    dismissSessionNotifications,
    consumePendingOpenSession,
    isAppActive,
    consumeRecoveryTargets,
    shouldAutoResume,
    addListener,
    addListenerCalls,
    rawListeners,
    listenerResultQueue,
    setPendingStash(value: string | null) {
      pendingStash = value
    },
    getPendingStash: () => pendingStash,
    emitNative(name: string, data: unknown) {
      for (const entry of [...addListenerCalls]) {
        if (entry.eventName === name && listeners.has(entry.callback)) {
          entry.callback(data)
        }
      }
    }
  }
}

function createSessionMock(sessionId = 's1') {
  const inputHooks: InputHooks[] = []
  const inputStops: Array<ReturnType<typeof vi.fn<() => void>>> = []
  const lifecycleSubs: Array<{
    listener: (signal: RunLifecycleSignal) => void
    stop: ReturnType<typeof vi.fn<() => void>>
  }> = []
  const handle = { state: {}, release: vi.fn() }

  const proj = {
    sessionId,
    value: { messages: [] as Array<{ type: string; content?: unknown }> | undefined },
    disposed: false,
    acquire: vi.fn(() => handle),
    onRunLifecycle: vi.fn((listener: (signal: RunLifecycleSignal) => void) => {
      const stop = vi.fn<() => void>(() => {})
      lifecycleSubs.push({ listener, stop })
      return stop
    })
  }

  const subscribeInputs = vi.fn((hooks: InputHooks) => {
    inputHooks.push(hooks)
    const stop = vi.fn<() => void>(() => {})
    inputStops.push(stop)
    return stop
  })
  const projectorMock = vi.fn(() => Promise.resolve(proj as unknown as SessionProjector))
  const session = {
    sessionId,
    subscribeInputs,
    projector: projectorMock
  } as unknown as DurableSession

  return {
    session,
    proj,
    handle,
    inputHooks,
    inputStops,
    lifecycleSubs,
    subscribeInputs,
    projectorMock,
    emitLifecycle(signal: RunLifecycleSignal) {
      for (const sub of [...lifecycleSubs]) {
        if (sub.stop.mock.calls.length === 0) sub.listener(signal)
      }
    }
  }
}

function startedSignal(sessionId = 's1', agentId?: string): RunLifecycleSignal {
  return {
    kind: 'started',
    sessionId,
    conversationId: 1,
    taskId: 1,
    ...(agentId !== undefined ? { agentId } : {})
  }
}

function endedSignal(
  reason: 'ok' | 'aborted' | 'error',
  sessionId = 's1',
  agentId?: string
): RunLifecycleSignal {
  return {
    kind: 'ended',
    sessionId,
    conversationId: 1,
    taskId: 1,
    reason,
    ...(agentId !== undefined ? { agentId } : {})
  }
}

function makeAskRequest(id = 'r1', command = 'npm test'): InputRequest {
  return { id, kind: 'ask', toolName: 'bash', createdAt: 1, command }
}

function makeSubRegister(
  subSessionId: string,
  parentSessionId: string,
  rootSessionId?: string
): ChatEvent {
  return {
    type: 'sub_session_register',
    sessionId: subSessionId,
    parentSessionId,
    ...(rootSessionId !== undefined ? { rootSessionId } : {}),
    subAgentName: 'explore',
    displayName: 'Explore',
    description: '调查代码',
    systemPrompt: 'sys',
    prompt: '调查一下'
  }
}

function warnMessages(logger: { warn: ReturnType<typeof vi.fn> }): string[] {
  return logger.warn.mock.calls.map(([msg]) => String(msg))
}

function infoMessages(logger: { info: ReturnType<typeof vi.fn> }): string[] {
  return logger.info.mock.calls.map(([msg]) => String(msg))
}

function falseKeepAliveCalls(native: ReturnType<typeof createNativeMock>): number {
  return native.setKeepAlive.mock.calls.filter(([opts]) => opts.enabled === false).length
}

const controllers: IosBackgroundController[] = []

function createHarness(
  overrides: Partial<IosBackgroundControllerDeps> = {},
  options: { omitStopGraceMs?: boolean } = {}
) {
  const native = createNativeMock()
  const deps = {
    native: native.port,
    isSessionInFront: vi.fn((_sessionId: string) => false),
    sessionTitle: vi.fn((_sessionId: string): string | undefined => '会话标题'),
    sessionAvailable: vi.fn((_sessionId: string) => true),
    isKeepAliveEnabled: vi.fn(() => true),
    notificationEnabled: vi.fn((_kind: AgentNotificationKind) => true),
    t: vi.fn(translate),
    openSessionInUi: vi.fn((_sessionId: string) => true),
    resumeIfInterrupted: vi.fn(async (_sessionId: string) => true),
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    stopGraceMs: 1000
  }
  Object.assign(deps, overrides)
  if (options.omitStopGraceMs) Reflect.deleteProperty(deps, 'stopGraceMs')
  const controller = new IosBackgroundController(deps)
  controllers.push(controller)
  return { controller, deps, native }
}

beforeEach(() => {
  vi.useFakeTimers()
})

afterEach(() => {
  for (const controller of controllers.splice(0)) controller.dispose()
  vi.clearAllTimers()
  vi.useRealTimers()
})

describe('A. 保活策略与 busy 同步（KA）', () => {
  it('KA-01：初始无 busy 或只收 idle/interrupted 时推进 10s 不触发任何原生同步', async () => {
    const { controller, native } = createHarness()
    controller.noteRunState('s1', 'idle')
    controller.noteRunState('s2', 'interrupted')
    await vi.advanceTimersByTimeAsync(10_000)
    expect(native.setKeepAlive).not.toHaveBeenCalled()
    expect(native.setBusySessions).not.toHaveBeenCalled()
  })

  it('KA-02：首次 busy 开启保活并同步 busy 列表', async () => {
    const { controller, deps, native } = createHarness()
    controller.noteRunState('s1', 'busy')
    await flushMicrotasks()
    expect(native.setBusySessions).toHaveBeenCalledTimes(1)
    expect(native.setBusySessions).toHaveBeenCalledWith({ sessionIds: ['s1'] })
    expect(native.setKeepAlive).toHaveBeenCalledTimes(1)
    expect(native.setKeepAlive).toHaveBeenCalledWith({ enabled: true })
    expect(infoMessages(deps.logger).some((m) => m.includes('enabled'))).toBe(true)
    expect(deps.logger.warn).not.toHaveBeenCalled()
  })

  it('KA-03：重复 busy 不重复开启保活，busy 列表正常增量同步', async () => {
    const { controller, native } = createHarness()
    controller.noteRunState('s1', 'busy')
    controller.noteRunState('s1', 'busy')
    controller.noteRunState('s2', 'busy')
    expect(native.setKeepAlive.mock.calls.filter(([o]) => o.enabled)).toHaveLength(1)
    expect(native.setBusySessions).toHaveBeenCalledTimes(2)
    expect(native.setBusySessions).toHaveBeenNthCalledWith(1, { sessionIds: ['s1'] })
    expect(native.setBusySessions).toHaveBeenNthCalledWith(2, { sessionIds: ['s1', 's2'] })
  })

  it('KA-04：busy 列表按字母排序同步，仍有 busy 时不释放保活', async () => {
    const { controller, native } = createHarness()
    controller.noteRunState('s-b', 'busy')
    controller.noteRunState('s-a', 'busy')
    expect(native.setBusySessions).toHaveBeenLastCalledWith({ sessionIds: ['s-a', 's-b'] })
    controller.noteRunState('s-b', 'idle')
    expect(native.setBusySessions).toHaveBeenLastCalledWith({ sessionIds: ['s-a'] })
    expect(native.setBusySessions).toHaveBeenCalledTimes(3)
    expect(native.setKeepAlive).toHaveBeenCalledTimes(1)
    expect(native.setKeepAlive).toHaveBeenCalledWith({ enabled: true })
  })

  it.each(['idle', 'interrupted', 'other'])(
    'KA-05：非 busy 状态（%s）移出会话并在宽限后释放保活',
    async (state) => {
      const { controller, native } = createHarness()
      controller.noteRunState('s1', 'busy')
      controller.noteRunState('s1', state)
      expect(native.setBusySessions).toHaveBeenLastCalledWith({ sessionIds: [] })
      await vi.advanceTimersByTimeAsync(1000)
      expect(native.setKeepAlive.mock.calls.filter(([o]) => !o.enabled)).toHaveLength(1)
    }
  )

  it('KA-06：宽限 1000ms 精确计时且只释放一次', async () => {
    const { controller, deps, native } = createHarness()
    controller.noteRunState('s1', 'busy')
    controller.noteRunState('s1', 'idle')
    await vi.advanceTimersByTimeAsync(999)
    expect(falseKeepAliveCalls(native)).toBe(0)
    await vi.advanceTimersByTimeAsync(1)
    expect(falseKeepAliveCalls(native)).toBe(1)
    expect(infoMessages(deps.logger)).toContain('background keepalive released')
    await vi.advanceTimersByTimeAsync(5000)
    expect(falseKeepAliveCalls(native)).toBe(1)
  })

  it('KA-07：两个 busy 会话只空闲一个时不释放，全部非 busy 宽限后才释放', async () => {
    const { controller, native } = createHarness()
    controller.noteRunState('s1', 'busy')
    controller.noteRunState('s2', 'busy')
    controller.noteRunState('s1', 'idle')
    await vi.advanceTimersByTimeAsync(10_000)
    expect(falseKeepAliveCalls(native)).toBe(0)
    controller.noteRunState('s2', 'interrupted')
    await vi.advanceTimersByTimeAsync(999)
    expect(falseKeepAliveCalls(native)).toBe(0)
    await vi.advanceTimersByTimeAsync(1)
    expect(falseKeepAliveCalls(native)).toBe(1)
  })

  it('KA-08：宽限中重新 busy 取消释放定时器且不重复开启保活', async () => {
    const { controller, native } = createHarness()
    controller.noteRunState('s1', 'busy')
    controller.noteRunState('s1', 'idle')
    await vi.advanceTimersByTimeAsync(400)
    controller.noteRunState('s1', 'busy')
    await vi.advanceTimersByTimeAsync(2000)
    expect(falseKeepAliveCalls(native)).toBe(0)
    expect(native.setKeepAlive).toHaveBeenCalledTimes(1)
    controller.noteRunState('s1', 'idle')
    await vi.advanceTimersByTimeAsync(999)
    expect(falseKeepAliveCalls(native)).toBe(0)
    await vi.advanceTimersByTimeAsync(1)
    expect(falseKeepAliveCalls(native)).toBe(1)
  })

  it('KA-09：宽限中重复 idle 不重置宽限起点', async () => {
    const { controller, native } = createHarness()
    controller.noteRunState('s1', 'busy')
    controller.noteRunState('s1', 'idle')
    await vi.advanceTimersByTimeAsync(400)
    controller.noteRunState('s1', 'idle')
    await vi.advanceTimersByTimeAsync(599)
    expect(falseKeepAliveCalls(native)).toBe(0)
    await vi.advanceTimersByTimeAsync(1)
    expect(falseKeepAliveCalls(native)).toBe(1)
  })

  it('KA-10：不传 stopGraceMs 时默认 5000ms', async () => {
    const { controller, native } = createHarness({}, { omitStopGraceMs: true })
    controller.noteRunState('s1', 'busy')
    controller.noteRunState('s1', 'idle')
    await vi.advanceTimersByTimeAsync(4999)
    expect(falseKeepAliveCalls(native)).toBe(0)
    await vi.advanceTimersByTimeAsync(1)
    expect(falseKeepAliveCalls(native)).toBe(1)
  })

  it('KA-11：stopGraceMs: 0 不被默认值吞掉，推进 0ms 即释放', async () => {
    const { controller, native } = createHarness({ stopGraceMs: 0 })
    controller.noteRunState('s1', 'busy')
    controller.noteRunState('s1', 'idle')
    await vi.advanceTimersByTimeAsync(0)
    expect(falseKeepAliveCalls(native)).toBe(1)
  })

  it('KA-12：设置关闭保活时 busy 也不开启，但 busy 列表仍同步', async () => {
    const { controller, native } = createHarness({ isKeepAliveEnabled: () => false })
    controller.noteRunState('s1', 'busy')
    expect(native.setKeepAlive).not.toHaveBeenCalled()
    expect(native.setBusySessions).toHaveBeenCalledWith({ sessionIds: ['s1'] })
    controller.noteRunState('s1', 'idle')
    expect(native.setBusySessions).toHaveBeenLastCalledWith({ sessionIds: [] })
    await vi.advanceTimersByTimeAsync(10_000)
    expect(native.setKeepAlive).not.toHaveBeenCalled()
  })

  it('KA-13：保活开启后关闭开关并重新触发 busy，宽限后释放且不重开', async () => {
    const isKeepAliveEnabled = vi.fn(() => true)
    const { controller, native } = createHarness({ isKeepAliveEnabled })
    controller.noteRunState('s1', 'busy')
    expect(native.setKeepAlive).toHaveBeenCalledWith({ enabled: true })
    isKeepAliveEnabled.mockReturnValue(false)
    controller.noteRunState('s1', 'busy')
    await vi.advanceTimersByTimeAsync(1000)
    expect(native.setKeepAlive).toHaveBeenCalledWith({ enabled: false })
    expect(falseKeepAliveCalls(native)).toBe(1)
    expect(native.setKeepAlive.mock.calls.filter(([o]) => o.enabled)).toHaveLength(1)
  })

  it('KA-14：isKeepAliveEnabled 抛错时 fail-open 开启保活', async () => {
    const { controller, native } = createHarness({
      isKeepAliveEnabled: () => {
        throw new Error('pref read failed')
      }
    })
    controller.noteRunState('s1', 'busy')
    expect(native.setKeepAlive).toHaveBeenCalledWith({ enabled: true })
  })

  it('KA-15：setKeepAlive / setBusySessions reject 不外抛且记录 warn', async () => {
    const { controller, deps, native } = createHarness()
    native.setKeepAlive.mockRejectedValueOnce(new Error('ka-native-fail'))
    controller.noteRunState('s1', 'busy')
    await flushMicrotasks()
    expect(warnMessages(deps.logger).some((m) => m.includes('native setKeepAlive failed'))).toBe(
      true
    )

    native.setBusySessions.mockRejectedValueOnce(new Error('busy-native-fail'))
    controller.noteRunState('s2', 'busy')
    await flushMicrotasks()
    expect(warnMessages(deps.logger).some((m) => m.includes('native setBusySessions failed'))).toBe(
      true
    )
  })

  it('KA-15：setKeepAlive 原生调用失败时不应打 background keepalive enabled info 日志', async () => {
    const { controller, deps, native } = createHarness()
    native.setKeepAlive.mockRejectedValueOnce(new Error('ka-native-fail'))
    controller.noteRunState('s1', 'busy')
    await flushMicrotasks()
    expect(warnMessages(deps.logger).some((m) => m.includes('native setKeepAlive failed'))).toBe(
      true
    )
    expect(infoMessages(deps.logger).some((m) => m.includes('background keepalive enabled'))).toBe(
      false
    )
  })

  it('KA-16：dispose 关闭活跃保活的各分支幂等', async () => {
    // a) 保活开启中 dispose → false 恰好 1 次，二次 dispose 不增加
    const a = createHarness()
    a.controller.noteRunState('s1', 'busy')
    a.controller.dispose()
    a.controller.dispose()
    expect(falseKeepAliveCalls(a.native)).toBe(1)

    // b) idle 宽限未到时 dispose → 取消定时器且 false 总共 1 次
    const b = createHarness()
    b.controller.noteRunState('s1', 'busy')
    b.controller.noteRunState('s1', 'idle')
    b.controller.dispose()
    await vi.advanceTimersByTimeAsync(5000)
    b.controller.dispose()
    expect(falseKeepAliveCalls(b.native)).toBe(1)

    // c) 从未开启 → 0 次
    const c = createHarness()
    c.controller.dispose()
    expect(c.native.setKeepAlive).not.toHaveBeenCalled()

    // d) 已自然释放后 dispose → false 仍只有原来的 1 次
    const d = createHarness()
    d.controller.noteRunState('s1', 'busy')
    d.controller.noteRunState('s1', 'idle')
    await vi.advanceTimersByTimeAsync(1000)
    expect(falseKeepAliveCalls(d.native)).toBe(1)
    d.controller.dispose()
    expect(falseKeepAliveCalls(d.native)).toBe(1)
  })
})

describe('B. init 与 appActive（IN）', () => {
  it('IN-01：init 注册两个监听、请求权限、查询活跃态，前台看会话时抑制完成通知', async () => {
    const { controller, deps, native } = createHarness({
      isSessionInFront: vi.fn(() => true)
    })
    await controller.init()
    await flushMicrotasks()
    expect(native.addListener).toHaveBeenCalledTimes(2)
    expect(native.addListenerCalls.map((c) => c.eventName)).toEqual([
      'notificationTapped',
      'appActiveChanged'
    ])
    expect(native.requestNotificationPermission).toHaveBeenCalledTimes(1)
    expect(native.isAppActive).toHaveBeenCalledTimes(1)

    controller.noteChatEvent({ type: 'agent_end', sessionId: 's1', reason: 'ok' })
    expect(native.showNotification).not.toHaveBeenCalled()
    expect(deps.isSessionInFront).toHaveBeenCalledWith('s1')
  })

  it('IN-02：appActiveChanged 切换前台抑制，非 boolean 载荷忽略', async () => {
    const { controller, native } = createHarness({
      isSessionInFront: vi.fn(() => true)
    })
    await controller.init()

    native.emitNative('appActiveChanged', { active: false })
    controller.noteChatEvent({ type: 'agent_end', sessionId: 's1', reason: 'ok' })
    expect(native.showNotification).toHaveBeenCalledTimes(1)

    native.emitNative('appActiveChanged', { active: true })
    controller.noteChatEvent({ type: 'agent_end', sessionId: 's2', reason: 'ok' })
    expect(native.showNotification).toHaveBeenCalledTimes(1)

    native.emitNative('appActiveChanged', { active: undefined })
    native.emitNative('appActiveChanged', {})
    controller.noteChatEvent({ type: 'agent_end', sessionId: 's3', reason: 'ok' })
    expect(native.showNotification).toHaveBeenCalledTimes(1)

    native.emitNative('appActiveChanged', { active: false })
    native.emitNative('appActiveChanged', { active: undefined })
    native.emitNative('appActiveChanged', {})
    controller.noteChatEvent({ type: 'agent_end', sessionId: 's4', reason: 'ok' })
    expect(native.showNotification).toHaveBeenCalledTimes(2)
  })

  it('IN-03：isAppActive 初始 resolve false 时即使用户在看会话也弹通知', async () => {
    const { controller, native } = createHarness({
      isSessionInFront: vi.fn(() => true)
    })
    native.isAppActive.mockResolvedValueOnce({ active: false })
    await controller.init()
    controller.noteChatEvent({ type: 'agent_end', sessionId: 's1', reason: 'ok' })
    expect(native.showNotification).toHaveBeenCalledTimes(1)
  })

  it('IN-04：isAppActive reject 时记 warn 并保持默认前台态，仍请求权限', async () => {
    const { controller, deps, native } = createHarness({
      isSessionInFront: vi.fn(() => true)
    })
    native.isAppActive.mockRejectedValueOnce(new Error('active-query-fail'))
    await expect(controller.init()).resolves.toBeUndefined()
    await flushMicrotasks()
    expect(warnMessages(deps.logger).some((m) => m.includes('read isAppActive failed'))).toBe(true)
    expect(native.requestNotificationPermission).toHaveBeenCalledTimes(1)
    controller.noteChatEvent({ type: 'agent_end', sessionId: 's1', reason: 'ok' })
    expect(native.showNotification).not.toHaveBeenCalled()
  })

  it('IN-05：requestNotificationPermission reject 被吞掉并记 warn', async () => {
    const { controller, deps, native } = createHarness()
    native.requestNotificationPermission.mockRejectedValueOnce(new Error('perm-denied-err'))
    await controller.init()
    await flushMicrotasks()
    expect(
      warnMessages(deps.logger).some((m) =>
        m.includes('native requestNotificationPermission failed')
      )
    ).toBe(true)
  })

  it('IN-06：查询 isAppActive 期间收到 appActiveChanged 事件时旧查询结果不覆盖新状态', async () => {
    // 竞态组：事件先到，迟到的 {active:true} 不覆盖 appActive=false
    const raceDeferred = deferred<{ active: boolean }>()
    const race = createHarness({ isSessionInFront: vi.fn(() => true) })
    race.native.isAppActive.mockReturnValueOnce(raceDeferred.promise)
    const raceInit = race.controller.init()
    race.native.emitNative('appActiveChanged', { active: false })
    raceDeferred.resolve({ active: true })
    await raceInit
    await flushMicrotasks()
    race.controller.noteChatEvent({ type: 'agent_end', sessionId: 's1', reason: 'ok' })
    expect(race.native.showNotification).toHaveBeenCalledTimes(1)

    // 对照组：无事件期间查询结果正常生效（active:true 保持前台抑制）
    const controlDeferred = deferred<{ active: boolean }>()
    const control = createHarness({ isSessionInFront: vi.fn(() => true) })
    control.native.isAppActive.mockReturnValueOnce(controlDeferred.promise)
    const controlInit = control.controller.init()
    controlDeferred.resolve({ active: true })
    await controlInit
    await flushMicrotasks()
    control.controller.noteChatEvent({ type: 'agent_end', sessionId: 's1', reason: 'ok' })
    expect(control.native.showNotification).not.toHaveBeenCalled()
  })
})

describe('C. 会话信号挂接（SS）', () => {
  it('SS-01：ask / choice / settings preview 询问正文映射与 resolved 撤回', async () => {
    const { controller, native } = createHarness()
    const s = createSessionMock('s1')
    controller.sessionOpened(s.session)
    await flushMicrotasks()
    const hooks = s.inputHooks[0]

    hooks.onRequest?.(makeAskRequest('r1', 'npm test'))
    expect(native.showNotification).toHaveBeenLastCalledWith({
      id: 'ask:r1',
      kind: 'ask',
      sessionId: 's1',
      title: '会话标题',
      body: '等待确认：npm test'
    })

    const choice: InputRequest = {
      id: 'r2',
      kind: 'choice',
      toolName: 'ask',
      createdAt: 2,
      question: '选哪个方案？',
      options: [{ label: '方案 A', description: '第一个方案' }]
    }
    hooks.onRequest?.(choice)
    expect(native.showNotification).toHaveBeenLastCalledWith({
      id: 'ask:r2',
      kind: 'ask',
      sessionId: 's1',
      title: '会话标题',
      body: '等待确认：选哪个方案？'
    })

    const settingsPreview: InputRequest = {
      id: 'r3',
      kind: 'ask',
      toolName: 'shuvix',
      createdAt: 3,
      command: 'mcp add github',
      preview: {
        kind: 'settings',
        channel: 'mcp:add',
        title: '添加 MCP 服务器 github',
        rows: []
      }
    }
    hooks.onRequest?.(settingsPreview)
    expect(native.showNotification).toHaveBeenLastCalledWith({
      id: 'ask:r3',
      kind: 'ask',
      sessionId: 's1',
      title: '会话标题',
      body: '等待确认：添加 MCP 服务器 github'
    })

    hooks.onResolved?.('r1', { kind: 'cancel', reason: 'closed' })
    expect(native.dismissNotification).toHaveBeenCalledWith({ id: 'ask:r1' })
  })

  it('SS-02：运行中的 error 事件合并到 ended 时只弹一条 failed', async () => {
    const { controller, native } = createHarness()
    const s = createSessionMock('s1')
    controller.sessionOpened(s.session)
    await flushMicrotasks()

    s.emitLifecycle(startedSignal('s1'))
    controller.noteChatEvent({ type: 'error', sessionId: 's1', error: '模型超时' })
    expect(native.showNotification).not.toHaveBeenCalled()

    s.emitLifecycle(endedSignal('ok', 's1'))
    expect(native.showNotification).toHaveBeenCalledTimes(1)
    expect(native.showNotification).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'run:s1', kind: 'failed', body: '运行出错：模型超时' })
    )
  })

  it('SS-03：根会话 ended(ok) 弹一条完成通知且字段精确', async () => {
    const { controller, native } = createHarness()
    const s = createSessionMock('s1')
    controller.sessionOpened(s.session)
    await flushMicrotasks()
    s.emitLifecycle(endedSignal('ok', 's1'))
    expect(native.showNotification).toHaveBeenCalledTimes(1)
    expect(native.showNotification).toHaveBeenCalledWith({
      id: 'run:s1',
      kind: 'done',
      sessionId: 's1',
      title: '会话标题',
      body: '已完成'
    })
  })

  it('SS-04：ended(aborted) 不弹也不撤回通知', async () => {
    const { controller, native } = createHarness()
    const s = createSessionMock('s1')
    controller.sessionOpened(s.session)
    await flushMicrotasks()
    s.emitLifecycle(endedSignal('aborted', 's1'))
    expect(native.showNotification).not.toHaveBeenCalled()
    expect(native.dismissNotification).not.toHaveBeenCalled()
  })

  it('SS-05：ended(error) 正文取最后一条 string error_event、压平单行，缺失时为空', async () => {
    const { controller, native } = createHarness()
    const s = createSessionMock('s1')
    controller.sessionOpened(s.session)
    await flushMicrotasks()

    s.proj.value.messages = [
      { type: 'error_event', content: '较早的错误' },
      { type: 'assistant', content: '中间回复' },
      { type: 'error_event', content: { message: '非字符串载荷' } },
      { type: 'error_event', content: '  第一行\n   最终错误  ' }
    ]
    s.emitLifecycle(endedSignal('error', 's1'))
    expect(native.showNotification).toHaveBeenLastCalledWith(
      expect.objectContaining({ kind: 'failed', body: '运行出错：第一行 最终错误' })
    )

    // 仅非 string 的 error_event → 视为无错误文本
    native.showNotification.mockClear()
    s.proj.value.messages = [
      { type: 'error_event', content: { message: '非字符串' } },
      { type: 'assistant', content: '普通回复' }
    ]
    s.emitLifecycle(endedSignal('error', 's1'))
    expect(native.showNotification).toHaveBeenLastCalledWith(
      expect.objectContaining({ kind: 'failed', body: '运行出错：' })
    )

    // messages 为 undefined → body '运行出错：'
    native.showNotification.mockClear()
    s.proj.value.messages = undefined
    s.emitLifecycle(endedSignal('error', 's1'))
    expect(native.showNotification).toHaveBeenLastCalledWith(
      expect.objectContaining({ kind: 'failed', body: '运行出错：' })
    )
  })

  it('SS-06：带 agentId（含空串）的生命周期信号全部过滤，无 agentId 正常弹', async () => {
    const { controller, native } = createHarness()
    const s = createSessionMock('s1')
    controller.sessionOpened(s.session)
    await flushMicrotasks()

    s.emitLifecycle(startedSignal('s1', 'agent-7'))
    s.emitLifecycle(endedSignal('ok', 's1', 'agent-7'))
    s.emitLifecycle(endedSignal('error', 's1', 'agent-7'))
    s.emitLifecycle(startedSignal('s1', ''))
    s.emitLifecycle(endedSignal('ok', 's1', ''))
    expect(native.showNotification).not.toHaveBeenCalled()

    s.emitLifecycle(endedSignal('ok', 's1'))
    expect(native.showNotification).toHaveBeenCalledTimes(1)
  })

  it('SS-07：同 sessionId 重复 sessionOpened 释放旧订阅，旧回调闭包失效而新回调生效', async () => {
    const { controller, native } = createHarness()
    const m1 = createSessionMock('s1')
    const m2 = createSessionMock('s1')
    controller.sessionOpened(m1.session)
    await flushMicrotasks()
    controller.sessionOpened(m2.session)
    await flushMicrotasks()

    expect(m1.inputStops[0]).toHaveBeenCalledTimes(1)
    expect(m1.handle.release).toHaveBeenCalledTimes(1)
    expect(m1.lifecycleSubs[0].stop).toHaveBeenCalledTimes(1)

    // 手动重放旧 hooks 与旧 lifecycle（绕过 unsubscribe）
    m1.inputHooks[0].onRequest?.(makeAskRequest('old-ask'))
    m1.lifecycleSubs[0].listener(endedSignal('ok', 's1'))
    expect(native.showNotification).not.toHaveBeenCalled()

    m2.inputHooks[0].onRequest?.(makeAskRequest('new-ask'))
    expect(native.showNotification).toHaveBeenCalledTimes(1)
    expect(native.showNotification).toHaveBeenLastCalledWith(
      expect.objectContaining({ id: 'ask:new-ask' })
    )
    m2.emitLifecycle(endedSignal('ok', 's1'))
    expect(native.showNotification).toHaveBeenCalledTimes(2)
    expect(native.showNotification).toHaveBeenLastCalledWith(
      expect.objectContaining({ id: 'run:s1', kind: 'done' })
    )
  })

  it('SS-08：同会话连续两次 sessionOpened，先到会话迟到的 projector 被忽略', async () => {
    const { controller, native } = createHarness()
    const d1 = deferred<SessionProjector>()
    const d2 = deferred<SessionProjector>()
    const m1 = createSessionMock('s1')
    const m2 = createSessionMock('s1')
    m1.projectorMock.mockReturnValueOnce(d1.promise)
    m2.projectorMock.mockReturnValueOnce(d2.promise)

    controller.sessionOpened(m1.session)
    controller.sessionOpened(m2.session)
    d1.resolve(m1.proj as unknown as SessionProjector)
    d2.resolve(m2.proj as unknown as SessionProjector)
    await flushMicrotasks()

    expect(m1.proj.acquire).not.toHaveBeenCalled()
    expect(m1.proj.onRunLifecycle).not.toHaveBeenCalled()
    expect(m2.proj.acquire).toHaveBeenCalledTimes(1)
    expect(m2.lifecycleSubs).toHaveLength(1)
    m2.emitLifecycle(endedSignal('ok', 's1'))
    expect(native.showNotification).toHaveBeenCalledTimes(1)
  })

  it('SS-09：sessionClosed 释放订阅并移除 busy，重复 close 与旧回调均无副作用', async () => {
    const { controller, native } = createHarness()
    const m = createSessionMock('s1')
    controller.sessionOpened(m.session)
    await flushMicrotasks()
    controller.noteRunState('s1', 'busy')

    controller.sessionClosed('s1')
    expect(m.inputStops[0]).toHaveBeenCalledTimes(1)
    expect(m.handle.release).toHaveBeenCalledTimes(1)
    expect(m.lifecycleSubs[0].stop).toHaveBeenCalledTimes(1)
    expect(native.setBusySessions).toHaveBeenLastCalledWith({ sessionIds: [] })
    await vi.advanceTimersByTimeAsync(1000)
    expect(falseKeepAliveCalls(native)).toBe(1)

    expect(() => {
      controller.sessionClosed('s1')
      controller.sessionClosed('never-opened')
    }).not.toThrow()
    expect(m.inputStops[0]).toHaveBeenCalledTimes(1)
    expect(m.handle.release).toHaveBeenCalledTimes(1)
    expect(m.lifecycleSubs[0].stop).toHaveBeenCalledTimes(1)

    m.inputHooks[0].onRequest?.(makeAskRequest())
    m.lifecycleSubs[0].listener(endedSignal('ok', 's1'))
    expect(native.showNotification).not.toHaveBeenCalled()
  })

  it('SS-10：projector() reject 记 warn，subscribeInputs 仍然有效', async () => {
    const { controller, deps, native } = createHarness()
    const s = createSessionMock('s1')
    s.projectorMock.mockRejectedValueOnce(new Error('proj-load-fail'))
    controller.sessionOpened(s.session)
    await flushMicrotasks()
    expect(warnMessages(deps.logger).some((m) => m.includes('projector hook failed for s1'))).toBe(
      true
    )
    s.inputHooks[0].onRequest?.(makeAskRequest())
    expect(native.showNotification).toHaveBeenCalledTimes(1)
    expect(native.showNotification).toHaveBeenLastCalledWith(
      expect.objectContaining({ id: 'ask:r1', kind: 'ask' })
    )
  })

  it('SS-11：projector.disposed 为 true 时不 acquire 也不订阅生命周期', async () => {
    const { controller } = createHarness()
    const s = createSessionMock('s1')
    s.proj.disposed = true
    controller.sessionOpened(s.session)
    await flushMicrotasks()
    expect(s.proj.acquire).not.toHaveBeenCalled()
    expect(s.proj.onRunLifecycle).not.toHaveBeenCalled()
  })

  it('SS-12：projector resolve 前先 sessionClosed 或 dispose 均不 acquire 迟到投影', async () => {
    // 先 sessionClosed
    const closedCase = createHarness()
    const d1 = deferred<SessionProjector>()
    const m1 = createSessionMock('s1')
    m1.projectorMock.mockReturnValueOnce(d1.promise)
    closedCase.controller.sessionOpened(m1.session)
    closedCase.controller.sessionClosed('s1')
    d1.resolve(m1.proj as unknown as SessionProjector)
    await flushMicrotasks()
    expect(m1.proj.acquire).not.toHaveBeenCalled()

    // 先 dispose
    const disposedCase = createHarness()
    const d2 = deferred<SessionProjector>()
    const m2 = createSessionMock('s1')
    m2.projectorMock.mockReturnValueOnce(d2.promise)
    disposedCase.controller.sessionOpened(m2.session)
    disposedCase.controller.dispose()
    d2.resolve(m2.proj as unknown as SessionProjector)
    await flushMicrotasks()
    expect(m2.proj.acquire).not.toHaveBeenCalled()
  })

  it('SS-13：subscribeInputs 同步抛错记 warn，projector 生命周期挂接仍继续', async () => {
    const { controller, deps, native } = createHarness()
    const s = createSessionMock('s1')
    s.subscribeInputs.mockImplementation(() => {
      throw new Error('sub-sync-fail')
    })
    expect(() => controller.sessionOpened(s.session)).not.toThrow()
    expect(warnMessages(deps.logger).some((m) => m.includes('subscribeInputs failed for s1'))).toBe(
      true
    )
    await flushMicrotasks()
    s.emitLifecycle(endedSignal('ok', 's1'))
    expect(native.showNotification).toHaveBeenCalledTimes(1)
    expect(native.showNotification).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'run:s1', kind: 'done' })
    )
  })

  it('SS-14：stopLifecycle 抛错不影响后续 handle.release 与 inputStops 清理', async () => {
    const { controller } = createHarness()
    const s = createSessionMock('s1')
    controller.sessionOpened(s.session)
    await flushMicrotasks()
    s.lifecycleSubs[0].stop.mockImplementation(() => {
      throw new Error('stop-lifecycle-fail')
    })
    expect(() => controller.sessionClosed('s1')).not.toThrow()
    expect(s.lifecycleSubs[0].stop).toHaveBeenCalledTimes(1)
    expect(s.handle.release).toHaveBeenCalledTimes(1)
    expect(s.inputStops[0]).toHaveBeenCalledTimes(1)
  })
})

describe('D. 决策输入（ND）', () => {
  it('ND-01：前台抑制要求 appActive 且 isSessionInFront 同时成立', async () => {
    const { controller, native } = createHarness({
      isSessionInFront: vi.fn((id: string) => id === 's-front' || id === 's-bg')
    })
    await controller.init()

    // 前台且在看 s-front → 不弹
    controller.noteChatEvent({ type: 'agent_end', sessionId: 's-front', reason: 'ok' })
    expect(native.showNotification).not.toHaveBeenCalled()

    // 前台但在看别的会话（isSessionInFront('s-other') 为 false）→ 弹
    controller.noteChatEvent({ type: 'agent_end', sessionId: 's-other', reason: 'ok' })
    expect(native.showNotification).toHaveBeenCalledTimes(1)

    // 后台（appActive false）即使 isSessionInFront('s-bg') 为 true → 弹
    native.emitNative('appActiveChanged', { active: false })
    controller.noteChatEvent({ type: 'agent_end', sessionId: 's-bg', reason: 'ok' })
    expect(native.showNotification).toHaveBeenCalledTimes(2)
    expect(native.showNotification.mock.calls.map(([n]) => n.sessionId)).toEqual([
      's-other',
      's-bg'
    ])
  })

  it('ND-02：isSessionInFront 抛错回退 false，不静默丢通知', async () => {
    const { controller, native } = createHarness({
      isSessionInFront: () => {
        throw new Error('ui-focus-broken')
      }
    })
    await controller.init()
    controller.noteChatEvent({ type: 'agent_end', sessionId: 's1', reason: 'ok' })
    expect(native.showNotification).toHaveBeenCalledTimes(1)
  })

  it('ND-03：notificationEnabled 按 kind 实时读取，开关改动立即生效', async () => {
    let disabled: AgentNotificationKind | null = 'done'
    const { controller, native } = createHarness({
      notificationEnabled: (kind) => kind !== disabled
    })

    controller.noteChatEvent({ type: 'agent_end', sessionId: 's1', reason: 'ok' })
    expect(native.showNotification).not.toHaveBeenCalled()

    controller.noteChatEvent({ type: 'error', sessionId: 's1', error: '失败 A' })
    expect(native.showNotification).toHaveBeenCalledTimes(1)
    expect(native.showNotification).toHaveBeenLastCalledWith(
      expect.objectContaining({ kind: 'failed' })
    )

    const s = createSessionMock('s1')
    controller.sessionOpened(s.session)
    s.inputHooks[0].onRequest?.(makeAskRequest('ask-enabled', 'ls'))
    expect(native.showNotification).toHaveBeenCalledTimes(2)
    expect(native.showNotification).toHaveBeenLastCalledWith(
      expect.objectContaining({ kind: 'ask' })
    )

    // 修改开关：打开 done，关闭 ask，不重建控制器
    disabled = 'ask'
    controller.noteChatEvent({ type: 'agent_end', sessionId: 's2', reason: 'ok' })
    expect(native.showNotification).toHaveBeenCalledTimes(3)
    expect(native.showNotification).toHaveBeenLastCalledWith(
      expect.objectContaining({ kind: 'done' })
    )

    s.inputHooks[0].onRequest?.(makeAskRequest('ask-disabled', 'pwd'))
    expect(native.showNotification).toHaveBeenCalledTimes(3)
  })

  it('ND-04：notificationEnabled 抛错回退 true 照常弹通知', async () => {
    const { controller, native } = createHarness({
      notificationEnabled: () => {
        throw new Error('notif-pref-fail')
      }
    })
    controller.noteChatEvent({ type: 'agent_end', sessionId: 's1', reason: 'ok' })
    expect(native.showNotification).toHaveBeenCalledTimes(1)
  })

  it('ND-05：sessionTitle 去空白，空/纯空格/undefined/抛错回退未命名会话', async () => {
    const { controller, deps, native } = createHarness()
    const titleOfLast = () => native.showNotification.mock.lastCall?.[0].title

    deps.sessionTitle.mockReturnValueOnce('  项目进度  ')
    controller.noteChatEvent({ type: 'agent_end', sessionId: 's1', reason: 'ok' })
    expect(titleOfLast()).toBe('项目进度')

    for (const bad of ['', '   ', undefined] as Array<string | undefined>) {
      deps.sessionTitle.mockReturnValueOnce(bad)
      controller.noteChatEvent({ type: 'agent_end', sessionId: 's1', reason: 'ok' })
      expect(titleOfLast()).toBe('未命名会话')
    }

    deps.sessionTitle.mockImplementationOnce(() => {
      throw new Error('title-db-fail')
    })
    controller.noteChatEvent({ type: 'agent_end', sessionId: 's1', reason: 'ok' })
    expect(titleOfLast()).toBe('未命名会话')
  })

  it('ND-06：sub_session_register / sub_session_end 归一与收尾不弹子会话结束通知', async () => {
    const { controller, native } = createHarness()
    controller.noteChatEvent(makeSubRegister('sub-1', 'root-1'))

    controller.noteChatEvent({ type: 'agent_end', sessionId: 'sub-1', reason: 'ok' })
    expect(native.showNotification).not.toHaveBeenCalled()

    controller.noteChatEvent({
      type: 'sub_session_end',
      sessionId: 'sub-1',
      parentSessionId: 'root-1',
      result: '子任务已完成'
    })
    expect(native.showNotification).not.toHaveBeenCalled()

    controller.noteChatEvent({ type: 'agent_end', sessionId: 'root-1', reason: 'ok' })
    expect(native.showNotification).toHaveBeenCalledTimes(1)
    expect(native.showNotification).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'run:root-1', sessionId: 'root-1' })
    )
  })

  it('ND-07：子会话 ask 归一到根会话（parentSessionId 回退）、按根会话前台抑制并可撤回', async () => {
    const { controller, deps, native } = createHarness({
      isSessionInFront: vi.fn((id: string) => id === 'root-1')
    })
    // 只传 parentSessionId、不传 rootSessionId → 走 parentSessionId 回退归一
    controller.noteChatEvent(makeSubRegister('sub-1', 'root-1'))
    deps.sessionTitle.mockImplementation((id: string) =>
      id === 'root-1' ? '根会话标题' : '子会话标题'
    )

    const sub = createSessionMock('sub-1')
    controller.sessionOpened(sub.session)

    // 1) isSessionInFront('root-1') 为 true → 前台抑制
    sub.inputHooks[0].onRequest?.(makeAskRequest('r-front'))
    expect(native.showNotification).not.toHaveBeenCalled()
    expect(deps.isSessionInFront).toHaveBeenCalledWith('root-1')
    expect(deps.isSessionInFront).not.toHaveBeenCalledWith('sub-1')

    // 2) 不在看根会话 → 弹出的 sessionId 与 title 取自根会话
    deps.isSessionInFront.mockReturnValue(false)
    sub.inputHooks[0].onRequest?.(makeAskRequest('r-sub'))
    expect(native.showNotification).toHaveBeenCalledTimes(1)
    expect(native.showNotification).toHaveBeenCalledWith({
      id: 'ask:r-sub',
      kind: 'ask',
      sessionId: 'root-1',
      title: '根会话标题',
      body: '等待确认：npm test'
    })

    // 3) onResolved 撤回 ask:<requestId>
    sub.inputHooks[0].onResolved?.('r-sub', { kind: 'cancel', reason: 'closed' })
    expect(native.dismissNotification).toHaveBeenCalledWith({ id: 'ask:r-sub' })
  })

  it('ND-08：noteActiveSessionReported 撤回已弹通知并同步原生会话清理', async () => {
    const { controller, native } = createHarness()
    const s = createSessionMock('s1')
    controller.sessionOpened(s.session)
    s.inputHooks[0].onRequest?.(makeAskRequest('r1'))
    controller.noteChatEvent({ type: 'agent_end', sessionId: 's1', reason: 'ok' })
    expect(native.showNotification).toHaveBeenCalledTimes(2)

    controller.noteActiveSessionReported('s1')
    expect(native.dismissNotification).toHaveBeenCalledTimes(2)
    expect(native.dismissNotification).toHaveBeenCalledWith({ id: 'ask:r1' })
    expect(native.dismissNotification).toHaveBeenCalledWith({ id: 'run:s1' })
    expect(native.dismissSessionNotifications).toHaveBeenCalledTimes(1)
    expect(native.dismissSessionNotifications).toHaveBeenCalledWith({ sessionId: 's1' })

    controller.noteActiveSessionReported('s1')
    expect(native.dismissNotification).toHaveBeenCalledTimes(2)
    expect(native.dismissSessionNotifications).toHaveBeenCalledTimes(2)

    controller.noteActiveSessionReported(null)
    controller.noteActiveSessionReported('')
    expect(native.dismissNotification).toHaveBeenCalledTimes(2)
    expect(native.dismissSessionNotifications).toHaveBeenCalledTimes(2)
  })

  it('ND-09：noteChatEvent 忽略未消费类型、null 与非字符串 type，不抛错', async () => {
    const { controller, deps, native } = createHarness()
    expect(() => {
      controller.noteChatEvent({ type: 'agent_start', sessionId: 's1' } as ChatEvent)
      controller.noteChatEvent({ type: 'text_delta', sessionId: 's1' } as unknown as ChatEvent)
      controller.noteChatEvent(null as unknown as ChatEvent)
      controller.noteChatEvent({ type: 123 } as unknown as ChatEvent)
      controller.noteChatEvent(undefined as unknown as ChatEvent)
    }).not.toThrow()
    expect(native.showNotification).not.toHaveBeenCalled()
    expect(deps.logger.warn).not.toHaveBeenCalled()
  })
})

describe('E. 通知点击与冷启动竞态（NP）', () => {
  it('NP-01：openSessionInUi 成功时清理会话通知并消费原生 stash', async () => {
    const { controller, deps, native } = createHarness()
    await controller.init()
    await flushMicrotasks()

    const s = createSessionMock('s1')
    controller.sessionOpened(s.session)
    s.inputHooks[0].onRequest?.(makeAskRequest('r1'))

    native.setPendingStash('s1')
    native.emitNative('notificationTapped', { sessionId: 's1' })
    await flushMicrotasks()

    expect(deps.openSessionInUi).toHaveBeenCalledWith('s1')
    expect(native.dismissSessionNotifications).toHaveBeenCalledWith({ sessionId: 's1' })
    expect(native.dismissNotification).toHaveBeenCalledWith({ id: 'ask:r1' })
    expect(native.consumePendingOpenSession).toHaveBeenCalled()
    expect(native.getPendingStash()).toBeNull()

    // 原生 dismissSessionNotifications 早于 openSessionInUi 调用
    const dismissOrder = native.dismissSessionNotifications.mock.invocationCallOrder[0]
    const openOrder = deps.openSessionInUi.mock.invocationCallOrder[0]
    expect(dismissOrder).toBeLessThan(openOrder)
  })

  it('NP-02：openSessionInUi 返回 false 时保留 stash 交由 consumePendingOpenSession 兜底', async () => {
    const { controller, deps, native } = createHarness({
      openSessionInUi: vi.fn(() => false)
    })
    await controller.init()
    await flushMicrotasks()

    const s = createSessionMock('s1')
    controller.sessionOpened(s.session)
    s.inputHooks[0].onRequest?.(makeAskRequest('r1'))

    native.setPendingStash('s1')
    native.emitNative('notificationTapped', { sessionId: 's1' })
    await flushMicrotasks()

    expect(deps.openSessionInUi).toHaveBeenCalledTimes(1)
    expect(native.dismissSessionNotifications).toHaveBeenCalledTimes(1)
    expect(native.consumePendingOpenSession).not.toHaveBeenCalled()
    expect(native.getPendingStash()).toBe('s1')

    await expect(controller.consumePendingOpenSession()).resolves.toBe('s1')
    expect(native.getPendingStash()).toBeNull()
    expect(native.dismissSessionNotifications).toHaveBeenCalledTimes(2)

    await expect(controller.consumePendingOpenSession()).resolves.toBeNull()
  })

  it('NP-03：空 sessionId 事件忽略；dispose 后旧原生回调不触发任何副作用', async () => {
    const { controller, deps, native } = createHarness()
    await controller.init()
    await flushMicrotasks()
    native.setPendingStash('keep-me')

    native.emitNative('notificationTapped', {})
    native.emitNative('notificationTapped', { sessionId: '' })
    native.emitNative('notificationTapped', undefined)
    await flushMicrotasks()

    expect(deps.openSessionInUi).not.toHaveBeenCalled()
    expect(native.dismissSessionNotifications).not.toHaveBeenCalled()
    expect(native.consumePendingOpenSession).not.toHaveBeenCalled()
    expect(native.getPendingStash()).toBe('keep-me')

    controller.dispose()
    native.setKeepAlive.mockClear()
    for (const raw of native.rawListeners) {
      if (raw.eventName === 'notificationTapped') raw.callback({ sessionId: 's1' })
    }
    await flushMicrotasks()

    expect(deps.openSessionInUi).not.toHaveBeenCalled()
    expect(native.dismissSessionNotifications).not.toHaveBeenCalled()
    expect(native.consumePendingOpenSession).not.toHaveBeenCalled()
    expect(native.getPendingStash()).toBe('keep-me')
  })

  it('NP-04：同一会话连续两次点击不重复 dismiss 已清 key，原生清理与打开照常', async () => {
    const { controller, deps, native } = createHarness()
    await controller.init()
    await flushMicrotasks()

    const s = createSessionMock('s1')
    controller.sessionOpened(s.session)
    s.inputHooks[0].onRequest?.(makeAskRequest('r1'))

    native.setPendingStash('s1')
    native.emitNative('notificationTapped', { sessionId: 's1' })
    await flushMicrotasks()
    expect(native.dismissNotification).toHaveBeenCalledTimes(1)
    expect(native.dismissSessionNotifications).toHaveBeenCalledTimes(1)
    expect(deps.openSessionInUi).toHaveBeenCalledTimes(1)

    native.setPendingStash('s1')
    native.emitNative('notificationTapped', { sessionId: 's1' })
    await flushMicrotasks()
    expect(native.dismissNotification).toHaveBeenCalledTimes(1)
    expect(native.dismissSessionNotifications).toHaveBeenCalledTimes(2)
    expect(deps.openSessionInUi).toHaveBeenCalledTimes(2)
  })

  it('NP-05：consumePendingOpenSession 原生返回空 sessionId 时归一为 null 且不 dismiss', async () => {
    const { controller, native } = createHarness()
    for (const res of [{}, { sessionId: null }, { sessionId: undefined }]) {
      native.consumePendingOpenSession.mockResolvedValueOnce(res)
      await expect(controller.consumePendingOpenSession()).resolves.toBeNull()
    }
    expect(native.dismissNotification).not.toHaveBeenCalled()
    expect(native.dismissSessionNotifications).not.toHaveBeenCalled()
  })

  it('NP-06：consumePendingOpenSession 返回 s2 时撤回 run:s2 并调会话通知清理', async () => {
    const { controller, native } = createHarness()
    controller.noteChatEvent({ type: 'agent_end', sessionId: 's2', reason: 'ok' })
    expect(native.showNotification).toHaveBeenCalledTimes(1)

    native.setPendingStash('s2')
    await expect(controller.consumePendingOpenSession()).resolves.toBe('s2')
    expect(native.dismissNotification).toHaveBeenCalledWith({ id: 'run:s2' })
    expect(native.dismissSessionNotifications).toHaveBeenCalledWith({ sessionId: 's2' })
  })

  it('NP-07：consumePendingOpenSession reject 时返回 null、记 warn 且不 dismiss', async () => {
    const { controller, deps, native } = createHarness()
    native.consumePendingOpenSession.mockRejectedValueOnce(new Error('native-stash-fail'))
    await expect(controller.consumePendingOpenSession()).resolves.toBeNull()
    expect(
      warnMessages(deps.logger).some((m) => m.includes('consumePendingOpenSession failed'))
    ).toBe(true)
    expect(native.dismissNotification).not.toHaveBeenCalled()
    expect(native.dismissSessionNotifications).not.toHaveBeenCalled()
  })

  it('NP-08：openSessionInUi 同步抛错被捕获记 warn，先前会话通知清理已执行', async () => {
    const { controller, deps, native } = createHarness({
      openSessionInUi: () => {
        throw new Error('ui-nav-fail')
      }
    })
    await controller.init()
    await flushMicrotasks()

    native.setPendingStash('s1')
    native.emitNative('notificationTapped', { sessionId: 's1' })
    await flushMicrotasks()

    expect(warnMessages(deps.logger).some((m) => m.includes('openSessionInUi failed'))).toBe(true)
    expect(native.dismissSessionNotifications).toHaveBeenCalledTimes(1)
    expect(native.dismissSessionNotifications).toHaveBeenCalledWith({ sessionId: 's1' })
    // delivered 为 false（异常回退），stash 保留不消费
    expect(native.consumePendingOpenSession).not.toHaveBeenCalled()
    expect(native.getPendingStash()).toBe('s1')
  })
})

describe('F. 崩溃恢复（RC）', () => {
  it('RC-01：去重、sessionAvailable 过滤、熔断跳过与成功计数正确', async () => {
    const { controller, deps, native } = createHarness({
      sessionAvailable: vi.fn((id: string) => id !== 's2')
    })
    native.shouldAutoResume.mockImplementation(async (opts) => ({
      allowed: opts.sessionId !== 's3'
    }))
    deps.resumeIfInterrupted.mockImplementation(async (id) => id === 's1')
    native.consumeRecoveryTargets.mockResolvedValueOnce({
      sessionIds: ['s1', 's2', 's1', 's3', 's4']
    })

    await expect(controller.recoverInterruptedAfterReload()).resolves.toBe(1)
    expect(native.shouldAutoResume).toHaveBeenCalledTimes(3)
    expect(native.shouldAutoResume).toHaveBeenNthCalledWith(1, {
      sessionId: 's1',
      maxAttempts: 3,
      windowSec: 300
    })
    expect(native.shouldAutoResume).toHaveBeenNthCalledWith(2, {
      sessionId: 's3',
      maxAttempts: 3,
      windowSec: 300
    })
    expect(native.shouldAutoResume).toHaveBeenNthCalledWith(3, {
      sessionId: 's4',
      maxAttempts: 3,
      windowSec: 300
    })
    expect(native.shouldAutoResume.mock.calls.some(([o]) => o.sessionId === 's2')).toBe(false)
    expect(deps.sessionAvailable).toHaveBeenCalledTimes(4)
    expect(warnMessages(deps.logger)).toContain(
      '[background] auto-resume circuit breaker tripped for s3'
    )
  })

  it('RC-02：consumeRecoveryTargets 返回空或异常结构时返回 0 且不触发 gate/resume', async () => {
    const { controller, deps, native } = createHarness()
    const payloads = [{ sessionIds: [] }, {}, { sessionIds: null }, null] as Array<{
      sessionIds: string[]
    }>
    for (const payload of payloads) {
      native.consumeRecoveryTargets.mockResolvedValueOnce(payload)
      await expect(controller.recoverInterruptedAfterReload()).resolves.toBe(0)
    }
    expect(native.shouldAutoResume).not.toHaveBeenCalled()
    expect(deps.resumeIfInterrupted).not.toHaveBeenCalled()
  })

  it('RC-03：所有目标 sessionAvailable 均为 false 时返回 0 且无 warn', async () => {
    const { controller, deps, native } = createHarness({
      sessionAvailable: () => false
    })
    native.consumeRecoveryTargets.mockResolvedValueOnce({ sessionIds: ['s1', 's2'] })
    await expect(controller.recoverInterruptedAfterReload()).resolves.toBe(0)
    expect(native.shouldAutoResume).not.toHaveBeenCalled()
    expect(deps.resumeIfInterrupted).not.toHaveBeenCalled()
    expect(deps.logger.warn).not.toHaveBeenCalled()
  })

  it('RC-04：consumeRecoveryTargets reject 返回 0、记 warn、不调 gate/resume', async () => {
    const { controller, deps, native } = createHarness()
    native.consumeRecoveryTargets.mockRejectedValueOnce(new Error('targets-read-fail'))
    await expect(controller.recoverInterruptedAfterReload()).resolves.toBe(0)
    expect(warnMessages(deps.logger).some((m) => m.includes('consumeRecoveryTargets failed'))).toBe(
      true
    )
    expect(native.shouldAutoResume).not.toHaveBeenCalled()
    expect(deps.resumeIfInterrupted).not.toHaveBeenCalled()
  })

  it('RC-05：单个目标 gate/resume 失败或非 Error reject 不中断后续目标，warn 文案齐全', async () => {
    const { controller, deps, native } = createHarness()
    native.consumeRecoveryTargets.mockResolvedValueOnce({
      sessionIds: ['a', 'b', 'c', 'd', 'f']
    })
    native.shouldAutoResume.mockImplementation(async ({ sessionId }) => {
      if (sessionId === 'a') throw new Error('gate-boom')
      if (sessionId === 'd') return Promise.reject('plain-fail')
      if (sessionId === 'c') return { allowed: undefined as unknown as boolean }
      return { allowed: true }
    })
    deps.resumeIfInterrupted.mockImplementation(async (id) => {
      if (id === 'b') throw new Error('resume-boom')
      return id === 'f'
    })

    await expect(controller.recoverInterruptedAfterReload()).resolves.toBe(1)
    const warnings = warnMessages(deps.logger).join('\n')
    expect(warnings).toContain('auto-resume failed for a: gate-boom')
    expect(warnings).toContain('auto-resume failed for b: resume-boom')
    expect(warnings).toContain('auto-resume circuit breaker tripped for c')
    expect(warnings).toContain('plain-fail')
    expect(deps.resumeIfInterrupted.mock.calls.map(([id]) => id)).toEqual(['b', 'f'])
  })

  it('RC-06：dispose 后 recoverInterruptedAfterReload 立即返回 0 且不读原生目标', async () => {
    const { controller, native } = createHarness()
    controller.dispose()
    await expect(controller.recoverInterruptedAfterReload()).resolves.toBe(0)
    expect(native.consumeRecoveryTargets).not.toHaveBeenCalled()
  })

  it('RC-07：恢复期间 dispose 的两种中断时机（等目标列表时 / 在途 resume 时）', async () => {
    // 场景一：consumeRecoveryTargets 未 resolve 前 dispose → 返回 0 不调 gate
    const a = createHarness()
    const targetsDeferred = deferred<{ sessionIds: string[] }>()
    a.native.consumeRecoveryTargets.mockReturnValueOnce(targetsDeferred.promise)
    const pa = a.controller.recoverInterruptedAfterReload()
    a.controller.dispose()
    targetsDeferred.resolve({ sessionIds: ['s1'] })
    await expect(pa).resolves.toBe(0)
    expect(a.native.shouldAutoResume).not.toHaveBeenCalled()

    // 场景二：首项 resumeIfInterrupted 在途时 dispose → 在途项计入 1，下一项不再处理
    const b = createHarness()
    b.native.consumeRecoveryTargets.mockResolvedValueOnce({ sessionIds: ['s1', 's2'] })
    const resumeDeferred = deferred<boolean>()
    b.deps.resumeIfInterrupted
      .mockImplementationOnce(async () => resumeDeferred.promise)
      .mockImplementationOnce(async () => true)
    const pb = b.controller.recoverInterruptedAfterReload()
    await flushMicrotasks()
    expect(b.deps.resumeIfInterrupted).toHaveBeenCalledTimes(1)
    b.controller.dispose()
    resumeDeferred.resolve(true)
    await expect(pb).resolves.toBe(1)
    expect(b.deps.resumeIfInterrupted).toHaveBeenCalledTimes(1)
    expect(b.native.shouldAutoResume).toHaveBeenCalledTimes(1)
  })

  it('RC-08：单个 sessionAvailable 抛错只影响当条，后续目标继续恢复', async () => {
    const { controller, deps, native } = createHarness({
      sessionAvailable: (id: string) => {
        if (id === 's1') throw new Error('available-check-fail')
        return true
      }
    })
    native.consumeRecoveryTargets.mockResolvedValueOnce({ sessionIds: ['s1', 's2'] })
    await expect(controller.recoverInterruptedAfterReload()).resolves.toBe(1)
    expect(warnMessages(deps.logger).some((m) => m.includes('available-check-fail'))).toBe(true)
    expect(native.shouldAutoResume).toHaveBeenCalledTimes(1)
    expect(native.shouldAutoResume).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: 's2' })
    )
  })
})

describe('G. dispose 与 listener 清理（DS）', () => {
  it('DS-01：dispose 释放全部会话订阅并阻断后续一切操作，二次 dispose 幂等', async () => {
    const { controller, native } = createHarness()
    const s1 = createSessionMock('s1')
    const s2 = createSessionMock('s2')
    controller.sessionOpened(s1.session)
    controller.sessionOpened(s2.session)
    await flushMicrotasks()

    controller.noteChatEvent({ type: 'agent_end', sessionId: 's1', reason: 'ok' })
    expect(native.showNotification).toHaveBeenCalledTimes(1)
    controller.noteRunState('s1', 'busy')
    controller.noteRunState('s1', 'idle')

    controller.dispose()
    controller.dispose()

    for (const s of [s1, s2]) {
      expect(s.lifecycleSubs[0].stop).toHaveBeenCalledTimes(1)
      expect(s.handle.release).toHaveBeenCalledTimes(1)
      expect(s.inputStops[0]).toHaveBeenCalledTimes(1)
    }

    controller.sessionClosed('s1')
    s1.inputHooks[0].onRequest?.(makeAskRequest('after-dispose'))
    s1.lifecycleSubs[0].listener(endedSignal('ok', 's1'))
    s2.lifecycleSubs[0].listener(endedSignal('ok', 's2'))

    const m3 = createSessionMock('m3')
    controller.sessionOpened(m3.session)
    controller.sessionClosed('s2')
    controller.noteRunState('s1', 'busy')
    await vi.advanceTimersByTimeAsync(10_000)

    expect(m3.subscribeInputs).not.toHaveBeenCalled()
    expect(m3.projectorMock).not.toHaveBeenCalled()
    expect(native.showNotification).toHaveBeenCalledTimes(1)
    for (const s of [s1, s2]) {
      expect(s.lifecycleSubs[0].stop).toHaveBeenCalledTimes(1)
      expect(s.handle.release).toHaveBeenCalledTimes(1)
      expect(s.inputStops[0]).toHaveBeenCalledTimes(1)
    }
  })

  it('DS-02：addListener 立即 resolve 后 dispose 两次，两个 remove 各恰好 1 次', async () => {
    const { controller, native } = createHarness()
    await controller.init()
    await flushMicrotasks()
    const removes = native.addListenerCalls.map((c) => c.remove)
    expect(removes).toHaveLength(2)
    controller.dispose()
    controller.dispose()
    for (const remove of removes) expect(remove).toHaveBeenCalledTimes(1)
  })

  it('DS-03：addListener 迟到 resolve 在 dispose 后，立即对迟到 handle 各 remove 1 次', async () => {
    const { controller, native } = createHarness()
    const d1 = deferred<{ remove: RemoveFn }>()
    const d2 = deferred<{ remove: RemoveFn }>()
    native.listenerResultQueue.push(d1.promise, d2.promise)

    await controller.init()
    controller.dispose()
    const r1 = vi.fn<RemoveFn>(async () => {})
    const r2 = vi.fn<RemoveFn>(async () => {})
    d1.resolve({ remove: r1 })
    d2.resolve({ remove: r2 })
    await flushMicrotasks()

    expect(r1).toHaveBeenCalledTimes(1)
    expect(r2).toHaveBeenCalledTimes(1)
  })

  it('DS-04：混合 resolve 时序与单次 addListener reject 均正确清理且不抛错', async () => {
    // A 先 resolve（dispose 前已挂接），B dispose 后才 resolve
    const mixed = createHarness()
    const d1 = deferred<{ remove: RemoveFn }>()
    const d2 = deferred<{ remove: RemoveFn }>()
    mixed.native.listenerResultQueue.push(d1.promise, d2.promise)
    await mixed.controller.init()
    const r1 = vi.fn<RemoveFn>(async () => {})
    d1.resolve({ remove: r1 })
    await flushMicrotasks()
    expect(r1).not.toHaveBeenCalled()

    mixed.controller.dispose()
    expect(r1).toHaveBeenCalledTimes(1)
    const r2 = vi.fn<RemoveFn>(async () => {})
    d2.resolve({ remove: r2 })
    await flushMicrotasks()
    expect(r2).toHaveBeenCalledTimes(1)

    // 一个 addListener reject、一个正常 resolve
    const rejected = createHarness()
    const rejectDeferred = deferred<{ remove: RemoveFn }>()
    rejected.native.listenerResultQueue.push(rejectDeferred.promise)
    await rejected.controller.init()
    rejectDeferred.reject(new Error('add-listener-fail'))
    await flushMicrotasks()
    const normalRemove = rejected.native.addListenerCalls[1].remove
    expect(() => rejected.controller.dispose()).not.toThrow()
    await flushMicrotasks()
    expect(normalRemove).toHaveBeenCalledTimes(1)
  })

  it('DS-05：remove 返回 rejected Promise 时 dispose 不抛错且两个 remove 均尝试调用', async () => {
    const { controller, native } = createHarness()
    await controller.init()
    await flushMicrotasks()
    const removes = native.addListenerCalls.map((c) => c.remove)
    for (const remove of removes) {
      remove.mockImplementation(() => Promise.reject(new Error('remove-rejected')))
    }
    expect(() => controller.dispose()).not.toThrow()
    await flushMicrotasks()
    for (const remove of removes) expect(remove).toHaveBeenCalledTimes(1)
  })

  it('DS-06：isAppActive deferred 未返回时 dispose，迟到 resolve 不报错正常完成 init', async () => {
    const { controller, native } = createHarness()
    const activeDeferred = deferred<{ active: boolean }>()
    native.isAppActive.mockReturnValueOnce(activeDeferred.promise)
    const initPromise = controller.init()
    controller.dispose()
    activeDeferred.resolve({ active: false })
    await expect(initPromise).resolves.toBeUndefined()
    await flushMicrotasks()
    expect(native.requestNotificationPermission).toHaveBeenCalledTimes(1)
  })
})

describe('H. createNoopBackgroundNativePort（NO）', () => {
  it('NO-01：空端口全部方法返回契约规定的精确默认值', async () => {
    const port = createNoopBackgroundNativePort()
    await expect(port.setKeepAlive({ enabled: true })).resolves.toBeDefined()
    await expect(port.setBusySessions({ sessionIds: ['s1'] })).resolves.toBeDefined()
    await expect(port.requestNotificationPermission()).resolves.toEqual({ granted: false })
    await expect(
      port.showNotification({
        id: 'k',
        title: 't',
        body: 'b',
        sessionId: 's1',
        kind: 'done'
      })
    ).resolves.toBeDefined()
    await expect(port.dismissNotification({ id: 'k' })).resolves.toBeDefined()
    await expect(port.dismissSessionNotifications({ sessionId: 's1' })).resolves.toBeDefined()
    await expect(port.consumePendingOpenSession()).resolves.toEqual({ sessionId: null })
    await expect(port.isAppActive()).resolves.toEqual({ active: true })
    await expect(port.consumeRecoveryTargets()).resolves.toEqual({ sessionIds: [] })
    await expect(
      port.shouldAutoResume({ sessionId: 's1', maxAttempts: 3, windowSec: 300 })
    ).resolves.toEqual({ allowed: false })

    const handle = await port.addListener('notificationTapped', () => {})
    await expect(handle.remove()).resolves.toBeUndefined()
    const handle2 = await port.addListener('appActiveChanged', () => {})
    await expect(handle2.remove()).resolves.toBeUndefined()
  })

  it('NO-02：空端口与真实控制器组合全流程不抛错', async () => {
    const noop = createNoopBackgroundNativePort()
    const { controller } = createHarness({ native: noop })
    await expect(controller.init()).resolves.toBeUndefined()

    expect(() => {
      controller.noteRunState('s1', 'busy')
      controller.noteRunState('s1', 'idle')
      controller.noteChatEvent({ type: 'agent_end', sessionId: 's1', reason: 'ok' })
      controller.noteActiveSessionReported('s1')
      controller.dispose()
    }).not.toThrow()

    await vi.advanceTimersByTimeAsync(10_000)
    await expect(controller.consumePendingOpenSession()).resolves.toBeNull()
    await expect(controller.recoverInterruptedAfterReload()).resolves.toBe(0)
  })
})

describe('I. signalsReady 就绪契约（SR-01..SR-05）', () => {
  it('SR-01：未知会话与 sessionClosed 移除后的会话 signalsReady 立即 resolve', async () => {
    const { controller } = createHarness()
    await expect(controller.signalsReady('unknown')).resolves.toBeUndefined()

    const d1 = deferred<SessionProjector>()
    const m = createSessionMock('s1')
    m.projectorMock.mockReturnValueOnce(d1.promise)
    controller.sessionOpened(m.session)
    controller.sessionClosed('s1')

    // projector 仍处于 pending，signalsReady 不应等它
    let done = false
    const ready = controller.signalsReady('s1').then(() => {
      done = true
    })
    await flushMicrotasks()
    expect(done).toBe(true)
    await expect(ready).resolves.toBeUndefined()
    expect(m.proj.acquire).not.toHaveBeenCalled()
  })

  it('SR-02：控制器 dispose() 后 signalsReady 立即 resolve', async () => {
    const { controller } = createHarness()
    const d1 = deferred<SessionProjector>()
    const m = createSessionMock('s1')
    m.projectorMock.mockReturnValueOnce(d1.promise)
    controller.sessionOpened(m.session)
    controller.dispose()

    let done = false
    const ready = controller.signalsReady('s1').then(() => {
      done = true
    })
    await flushMicrotasks()
    expect(done).toBe(true)
    await expect(ready).resolves.toBeUndefined()
  })

  it('SR-03：projector 未 resolve 时 signalsReady 不提前完成，挂载 acquire/onRunLifecycle 后才放行', async () => {
    const { controller } = createHarness()
    const d1 = deferred<SessionProjector>()
    const m = createSessionMock('s1')
    m.projectorMock.mockReturnValueOnce(d1.promise)
    controller.sessionOpened(m.session)

    let resolved = false
    const ready = controller.signalsReady('s1').then(() => {
      resolved = true
    })
    await flushMicrotasks()
    expect(resolved).toBe(false)
    expect(m.proj.acquire).not.toHaveBeenCalled()
    expect(m.proj.onRunLifecycle).not.toHaveBeenCalled()

    d1.resolve(m.proj as unknown as SessionProjector)
    await ready
    expect(resolved).toBe(true)
    expect(m.proj.acquire).toHaveBeenCalledTimes(1)
    expect(m.proj.onRunLifecycle).toHaveBeenCalledTimes(1)
  })

  it('SR-04：session.projector() reject 时 signalsReady 正常 resolve（不抛错）并记 warn', async () => {
    const { controller, deps } = createHarness()
    const m = createSessionMock('s1')
    m.projectorMock.mockRejectedValueOnce(new Error('sr-proj-fail'))
    controller.sessionOpened(m.session)

    await expect(controller.signalsReady('s1')).resolves.toBeUndefined()
    expect(
      warnMessages(deps.logger).some((msg) => msg.includes('projector hook failed for s1'))
    ).toBe(true)
    expect(m.proj.acquire).not.toHaveBeenCalled()
  })

  it('SR-05：重复 sessionOpened 后 signalsReady 返回新挂载项的 Promise，不被旧慢 projector 误导', async () => {
    const { controller } = createHarness()
    const d1 = deferred<SessionProjector>()
    const d2 = deferred<SessionProjector>()
    const m1 = createSessionMock('s1')
    const m2 = createSessionMock('s1')
    m1.projectorMock.mockReturnValueOnce(d1.promise)
    m2.projectorMock.mockReturnValueOnce(d2.promise)

    controller.sessionOpened(m1.session)
    const firstReady = controller.signalsReady('s1')
    controller.sessionOpened(m2.session)
    const secondReady = controller.signalsReady('s1')
    expect(secondReady).not.toBe(firstReady)

    let secondResolved = false
    void secondReady.then(() => {
      secondResolved = true
    })

    // 先 resolve 旧的慢 projector：新会话的就绪 Promise 不受影响
    d1.resolve(m1.proj as unknown as SessionProjector)
    await flushMicrotasks()
    expect(secondResolved).toBe(false)
    expect(m2.proj.acquire).not.toHaveBeenCalled()
    // 旧 entry 已 closed，其迟到 projector 不会 acquire
    expect(m1.proj.acquire).not.toHaveBeenCalled()

    d2.resolve(m2.proj as unknown as SessionProjector)
    await secondReady
    expect(secondResolved).toBe(true)
    expect(m2.proj.acquire).toHaveBeenCalledTimes(1)
    expect(m2.proj.onRunLifecycle).toHaveBeenCalledTimes(1)
  })
})

describe('J. 管理员静默、安静收尾与自动恢复过滤（IOS-B01..IOS-B06）', () => {
  it('IOS-B01：isNotifiable(sid) === false 时，noteChatEvent 投递 agent_start/agent_end(ok/error)/error 均不弹通知', () => {
    const { controller, native } = createHarness({
      isNotifiable: (sid) => sid !== 'lib-1'
    })

    controller.noteChatEvent({ type: 'agent_start', sessionId: 'lib-1' })
    controller.noteChatEvent({ type: 'agent_end', sessionId: 'lib-1', reason: 'ok' })
    controller.noteChatEvent({ type: 'agent_start', sessionId: 'lib-1' })
    controller.noteChatEvent({ type: 'error', sessionId: 'lib-1', error: 'in-run err' })
    controller.noteChatEvent({ type: 'agent_end', sessionId: 'lib-1', reason: 'error' })
    controller.noteChatEvent({ type: 'error', sessionId: 'lib-1', error: 'standalone err' })

    expect(native.showNotification).not.toHaveBeenCalled()
  })

  it('IOS-B02：isNotifiable(sid) === false 时，sessionOpened 挂接的 subscribeInputs 与 projector.onRunLifecycle 均不弹/不撤通知', async () => {
    const { controller, native } = createHarness({
      isNotifiable: (sid) => sid !== 'lib-1'
    })
    const lib = createSessionMock('lib-1')
    controller.sessionOpened(lib.session)
    await flushMicrotasks()

    const hooks = lib.inputHooks[0]
    hooks.onRequest?.(makeAskRequest('r-ask', 'edit doc.md'))
    hooks.onRequest?.({
      id: 'r-choice',
      kind: 'choice',
      toolName: 'ask',
      createdAt: 2,
      question: 'Choose folder',
      options: [{ label: 'A', description: 'Folder A' }]
    })
    hooks.onRequest?.({
      id: 'r-form',
      kind: 'form',
      toolName: 'ask',
      createdAt: 3,
      question: 'Enter details',
      fields: [{ key: 'k', label: 'K', type: 'text' }]
    })
    hooks.onResolved?.('r-ask', { kind: 'cancel', reason: 'closed' })

    lib.emitLifecycle(startedSignal('lib-1'))
    lib.emitLifecycle(endedSignal('ok', 'lib-1'))
    lib.emitLifecycle(startedSignal('lib-1'))
    lib.proj.value.messages = [{ type: 'error_event', content: 'boom' }]
    lib.emitLifecycle(endedSignal('error', 'lib-1'))

    expect(native.showNotification).not.toHaveBeenCalled()
    expect(native.dismissNotification).not.toHaveBeenCalled()
  })

  it('IOS-B03：同一控制器上 lib-1 返回 false、s1 返回 true：lib-1 全量静默，s1 的 ask/done/failed 正常弹出与撤回', async () => {
    const { controller, native } = createHarness({
      isNotifiable: (sid) => sid !== 'lib-1'
    })
    const lib = createSessionMock('lib-1')
    const normal = createSessionMock('s1')
    controller.sessionOpened(lib.session)
    controller.sessionOpened(normal.session)
    await flushMicrotasks()

    // lib-1 静默
    lib.inputHooks[0].onRequest?.(makeAskRequest('r-lib'))
    lib.emitLifecycle(endedSignal('ok', 'lib-1'))
    lib.emitLifecycle(endedSignal('error', 'lib-1'))
    controller.noteChatEvent({ type: 'error', sessionId: 'lib-1', error: 'err' })
    expect(native.showNotification).not.toHaveBeenCalled()
    expect(native.dismissNotification).not.toHaveBeenCalled()

    // s1 正常弹出与撤回
    normal.inputHooks[0].onRequest?.(makeAskRequest('r-s1', 'ls'))
    expect(native.showNotification).toHaveBeenLastCalledWith(
      expect.objectContaining({ id: 'ask:r-s1', kind: 'ask', sessionId: 's1' })
    )
    normal.inputHooks[0].onResolved?.('r-s1', { kind: 'cancel', reason: 'closed' })
    expect(native.dismissNotification).toHaveBeenCalledWith({ id: 'ask:r-s1' })

    normal.emitLifecycle(endedSignal('ok', 's1'))
    expect(native.showNotification).toHaveBeenLastCalledWith(
      expect.objectContaining({ id: 'run:s1', kind: 'done', sessionId: 's1' })
    )

    normal.proj.value.messages = [{ type: 'error_event', content: 'disk full' }]
    normal.emitLifecycle(endedSignal('error', 's1'))
    expect(native.showNotification).toHaveBeenLastCalledWith(
      expect.objectContaining({
        id: 'run:s1',
        kind: 'failed',
        sessionId: 's1',
        body: '运行出错：disk full'
      })
    )
    expect(native.showNotification).toHaveBeenCalledTimes(3)
  })

  it('IOS-B04：quietRunEnd(sid) === true 时 ended(ok) 静默，但 ended(error)、运行中 error+ended(ok) 与 ask 照常弹出；抛错降级为 false', async () => {
    let shouldThrow = false
    const quietSet = new Set<string>(['q1'])
    const { controller, native } = createHarness({
      quietRunEnd: (sid) => {
        if (shouldThrow) throw new Error('quiet-check-failed')
        return quietSet.has(sid)
      }
    })
    const q1 = createSessionMock('q1')
    controller.sessionOpened(q1.session)
    await flushMicrotasks()

    // ended(ok) 经 sessionOpened 与 noteChatEvent 均不弹 done
    q1.emitLifecycle(endedSignal('ok', 'q1'))
    controller.noteChatEvent({ type: 'agent_end', sessionId: 'q1', reason: 'ok' })
    expect(native.showNotification).not.toHaveBeenCalled()

    // ended(error) 照常弹 failed
    q1.proj.value.messages = [{ type: 'error_event', content: 'tool crash' }]
    q1.emitLifecycle(endedSignal('error', 'q1'))
    expect(native.showNotification).toHaveBeenCalledTimes(1)
    expect(native.showNotification).toHaveBeenLastCalledWith(
      expect.objectContaining({ id: 'run:q1', kind: 'failed', body: '运行出错：tool crash' })
    )

    // 运行中 error + ended(ok) 照常弹 failed
    q1.emitLifecycle(startedSignal('q1'))
    controller.noteChatEvent({ type: 'error', sessionId: 'q1', error: 'stream aborted' })
    q1.emitLifecycle(endedSignal('ok', 'q1'))
    expect(native.showNotification).toHaveBeenCalledTimes(2)
    expect(native.showNotification).toHaveBeenLastCalledWith(
      expect.objectContaining({ id: 'run:q1', kind: 'failed', body: '运行出错：stream aborted' })
    )

    // ask 照常弹出
    q1.inputHooks[0].onRequest?.(makeAskRequest('r-q1', 'rm -rf tmp'))
    expect(native.showNotification).toHaveBeenCalledTimes(3)
    expect(native.showNotification).toHaveBeenLastCalledWith(
      expect.objectContaining({ id: 'ask:r-q1', kind: 'ask', sessionId: 'q1' })
    )

    // quietRunEnd 抛错安全降级为 false → 正常弹 done
    shouldThrow = true
    expect(() => q1.emitLifecycle(endedSignal('ok', 'q1'))).not.toThrow()
    expect(native.showNotification).toHaveBeenCalledTimes(4)
    expect(native.showNotification).toHaveBeenLastCalledWith(
      expect.objectContaining({ id: 'run:q1', kind: 'done', sessionId: 'q1' })
    )
  })

  it('IOS-B05：isNotifiable 缺省兼容旧行为；isNotifiable 抛错时不崩溃并 fail-open 照常弹通知', async () => {
    // 缺省 isNotifiable
    const legacy = createHarness()
    legacy.controller.noteChatEvent({ type: 'agent_end', sessionId: 's1', reason: 'ok' })
    expect(legacy.native.showNotification).toHaveBeenCalledTimes(1)
    expect(legacy.native.showNotification).toHaveBeenLastCalledWith(
      expect.objectContaining({ id: 'run:s1', kind: 'done', sessionId: 's1' })
    )

    // isNotifiable 抛错 → fail-open（不崩溃且照常弹通知）
    const throwing = createHarness({
      isNotifiable: () => {
        throw new Error('notifiable-boom')
      }
    })
    const s = createSessionMock('s2')
    throwing.controller.sessionOpened(s.session)
    await flushMicrotasks()

    expect(() =>
      throwing.controller.noteChatEvent({ type: 'agent_end', sessionId: 's2', reason: 'ok' })
    ).not.toThrow()
    expect(throwing.native.showNotification).toHaveBeenCalledTimes(1)

    expect(() => s.inputHooks[0].onRequest?.(makeAskRequest('r-throw', 'echo ok'))).not.toThrow()
    expect(throwing.native.showNotification).toHaveBeenCalledTimes(2)
    expect(throwing.native.showNotification).toHaveBeenLastCalledWith(
      expect.objectContaining({ id: 'ask:r-throw', kind: 'ask', sessionId: 's2' })
    )

    expect(() => s.emitLifecycle(endedSignal('ok', 's2'))).not.toThrow()
    expect(throwing.native.showNotification).toHaveBeenCalledTimes(3)
  })

  it('IOS-B06：recoverInterruptedAfterReload 跳过 sessionAvailable === false 的目标，同批普通可用会话正常恢复', async () => {
    const { controller, deps, native } = createHarness({
      sessionAvailable: (sid) => sid === 'ok-1' || sid === 'ok-2'
    })
    native.consumeRecoveryTargets.mockResolvedValueOnce({
      sessionIds: ['lib-1', 'ok-1', 'eph-1', 'ok-2', 'ok-1']
    })

    const resumed = await controller.recoverInterruptedAfterReload()

    expect(resumed).toBe(2)
    expect(native.shouldAutoResume.mock.calls.map(([arg]) => arg.sessionId)).toEqual([
      'ok-1',
      'ok-2'
    ])
    expect(deps.resumeIfInterrupted.mock.calls.map(([sid]) => sid)).toEqual(['ok-1', 'ok-2'])
  })
})
