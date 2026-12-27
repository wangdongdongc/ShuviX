import {
  createNotificationCenter,
  type DurableSession,
  type NotificationCenter,
  type ProjectorHandle,
  type RunLifecycleSignal,
  type SessionProjector,
  type SyncSessionClosedReason
} from '@shuvix/agent-runtime'
import type { ChatEvent } from '@shuvix/chat-protocol/events'
import type { AgentNotification, AgentNotificationKind } from '@shuvix/chat-protocol/notification'
/** 原生插件 `ShuviXBackground` 的最小接口（由宿主注入，纯 TS 控制器不依赖 Capacitor，方便测试） */
export interface IosBackgroundNativePort {
  setKeepAlive(options: { enabled: boolean }): Promise<unknown>
  setBusySessions(options: { sessionIds: string[] }): Promise<unknown>
  requestNotificationPermission(): Promise<{ granted: boolean }>
  showNotification(options: {
    id: string
    title: string
    body: string
    sessionId: string
    kind: string
  }): Promise<unknown>
  dismissNotification(options: { id: string }): Promise<unknown>
  dismissSessionNotifications(options: { sessionId: string }): Promise<unknown>
  consumePendingOpenSession(): Promise<{ sessionId?: string | null }>
  isAppActive(): Promise<{ active: boolean }>
  consumeRecoveryTargets(): Promise<{ sessionIds: string[] }>
  shouldAutoResume(options: {
    sessionId: string
    maxAttempts: number
    windowSec: number
  }): Promise<{ allowed: boolean }>
  addListener(
    eventName: 'notificationTapped',
    listener: (data: { sessionId?: string; key?: string }) => void
  ): Promise<{ remove: () => Promise<void> }>
  addListener(
    eventName: 'appActiveChanged',
    listener: (data: { active?: boolean }) => void
  ): Promise<{ remove: () => Promise<void> }>
}

export interface IosBackgroundControllerDeps {
  native: IosBackgroundNativePort
  isSessionInFront: (sessionId: string) => boolean
  sessionTitle: (sessionId: string) => string | undefined
  sessionAvailable: (sessionId: string) => boolean
  isKeepAliveEnabled: () => boolean
  notificationEnabled: (kind: AgentNotificationKind) => boolean
  /**
   * 该会话是否允许弹出系统通知（false = 内存会话、知识库管理员临时会话等后台不打扰会话）。
   * 缺省视为 true（兼容旧测试桩）。
   */
  isNotifiable?: (sessionId: string) => boolean
  /** 这一轮正常收尾是否保持安静（如目标模式中间轮、知识库管理员任务）；失败仍照常弹 */
  quietRunEnd?: (sessionId: string) => boolean
  t: (key: string, vars?: Record<string, string | number>) => string
  /** 向 UI 派发跳转；有监听者消费时返回 true，否则返回 false（交由冷启动 consume 兜底） */
  openSessionInUi: (sessionId: string) => boolean
  resumeIfInterrupted: (sessionId: string) => Promise<boolean>
  logger: {
    info(message: string): void
    warn(message: string): void
    error(message: string): void
  }
  /** 空闲后延迟释放后台保活的宽限（毫秒），避免一轮刚结束马上又接下一轮时反复开关音频 */
  stopGraceMs?: number
}

interface HeldSignals {
  closed: boolean
  ready: Promise<void>
  projector?: SessionProjector
  handle?: ProjectorHandle<object>
  stopLifecycle?: () => void
  stopInputs?: () => void
}

const DEFAULT_STOP_GRACE_MS = 5_000
const RECOVERY_MAX_ATTEMPTS = 3
const RECOVERY_WINDOW_SEC = 300

function lastErrorText(projector: SessionProjector | undefined): string | undefined {
  const messages = projector?.value.messages
  if (!messages) return undefined
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index] as { type?: string; content?: unknown }
    if (message.type === 'error_event' && typeof message.content === 'string') {
      return message.content
    }
  }
  return undefined
}

export class IosBackgroundController {
  private readonly center: NotificationCenter
  private readonly native: IosBackgroundNativePort
  private readonly deps: IosBackgroundControllerDeps
  private readonly stopGraceMs: number

  private readonly busySessions = new Set<string>()
  private lastSyncedBusyKey = JSON.stringify([])
  private keepAliveRequested = false
  private stopTimer: ReturnType<typeof setTimeout> | null = null
  private appActive = true
  private appActiveEventSeq = 0
  private disposed = false
  private readonly listenerCleanups: Array<() => void> = []
  private readonly held = new Map<string, HeldSignals>()

  constructor(deps: IosBackgroundControllerDeps) {
    this.deps = deps
    this.native = deps.native
    this.stopGraceMs = deps.stopGraceMs ?? DEFAULT_STOP_GRACE_MS
    this.center = createNotificationCenter({
      notifier: {
        show: (notification) => {
          this.deps.logger.info(
            `[notification] deliver kind=${notification.kind} id=${notification.key} session=${notification.sessionId}`
          )
          this.showNativeNotification(notification)
        },
        dismiss: (key) => {
          void this.callNative('dismissNotification', () =>
            this.native.dismissNotification({ id: key })
          )
        }
      },
      isForeground: (sessionId) => this.appActive && this.isSessionActuallyInFront(sessionId),
      sessionTitle: (sessionId) => this.safeSessionTitle(sessionId),
      enabled: (kind) => {
        try {
          return deps.notificationEnabled(kind)
        } catch {
          return true
        }
      },
      t: (key, vars) => deps.t(key, vars),
      runErrorText: (sessionId) => lastErrorText(this.held.get(sessionId)?.projector),
      quietRunEnd: (sessionId) => this.safeQuietRunEnd(sessionId),
      logger: {
        warn: (message) => deps.logger.warn(`[notification] ${message}`)
      }
    })
  }

  async init(): Promise<void> {
    this.trackListener(
      this.native.addListener('notificationTapped', (data) => {
        if (this.disposed) return
        const sessionId = data?.sessionId
        if (!sessionId) return
        void this.handleNotificationTap(sessionId)
      })
    )
    this.trackListener(
      this.native.addListener('appActiveChanged', (data) => {
        if (this.disposed) return
        if (typeof data?.active === 'boolean') {
          this.appActiveEventSeq += 1
          this.appActive = data.active
        }
      })
    )
    const seqAtQueryStart = this.appActiveEventSeq
    try {
      const active = await this.native.isAppActive()
      if (
        !this.disposed &&
        this.appActiveEventSeq === seqAtQueryStart &&
        typeof active?.active === 'boolean'
      ) {
        this.appActive = active.active
      }
    } catch (error) {
      this.deps.logger.warn(`[background] read isAppActive failed: ${String(error)}`)
    }
    void this.callNative('requestNotificationPermission', () =>
      this.native.requestNotificationPermission()
    )
  }

  private trackListener(handlePromise: Promise<{ remove: () => Promise<void> }>): void {
    let cancelled = false
    this.listenerCleanups.push(() => {
      cancelled = true
    })
    void handlePromise
      .then((handle) => {
        if (cancelled || this.disposed) {
          void handle.remove().catch(() => undefined)
          return
        }
        this.listenerCleanups.push(() => void handle.remove().catch(() => undefined))
      })
      .catch(() => undefined)
  }

  private keepAliveSettingEnabled(): boolean {
    try {
      return this.deps.isKeepAliveEnabled()
    } catch {
      return true
    }
  }

  private isSessionActuallyInFront(sessionId: string): boolean {
    try {
      return this.deps.isSessionInFront(sessionId)
    } catch {
      return false
    }
  }

  private safeSessionTitle(sessionId: string): string | undefined {
    try {
      return this.deps.sessionTitle(sessionId)
    } catch {
      return undefined
    }
  }

  private isSessionNotifiable(sessionId: string): boolean {
    if (!this.deps.isNotifiable) return true
    try {
      return this.deps.isNotifiable(sessionId)
    } catch {
      return true
    }
  }

  private safeQuietRunEnd(sessionId: string): boolean {
    if (!this.deps.quietRunEnd) return false
    try {
      return this.deps.quietRunEnd(sessionId) === true
    } catch {
      return false
    }
  }

  private showNativeNotification(notification: AgentNotification): void {
    void this.callNative('showNotification', () =>
      this.native.showNotification({
        id: notification.key,
        title: notification.title,
        body: notification.body,
        sessionId: notification.sessionId,
        kind: notification.kind
      })
    )
  }

  private async callNative(label: string, fn: () => Promise<unknown>): Promise<boolean> {
    try {
      await fn()
      return true
    } catch (error) {
      this.deps.logger.warn(`[background] native ${label} failed: ${String(error)}`)
      return false
    }
  }

  noteRunState(sessionId: string, state: string): void {
    if (this.disposed) return
    if (state === 'busy') this.busySessions.add(sessionId)
    else this.busySessions.delete(sessionId)
    this.reconcileKeepAlive()
  }

  private reconcileKeepAlive(): void {
    if (this.disposed) return
    const enabled = this.keepAliveSettingEnabled()
    const shouldRun = enabled && this.busySessions.size > 0

    // Sync busy session IDs to native UserDefaults so native can target auto-resume after a WebContent crash.
    const sortedIds = [...this.busySessions].sort()
    const key = JSON.stringify(sortedIds)
    if (key !== this.lastSyncedBusyKey) {
      this.lastSyncedBusyKey = key
      void this.callNative('setBusySessions', () =>
        this.native.setBusySessions({ sessionIds: sortedIds })
      )
    }

    if (shouldRun) {
      if (this.stopTimer) {
        clearTimeout(this.stopTimer)
        this.stopTimer = null
      }
      if (!this.keepAliveRequested) {
        this.keepAliveRequested = true
        void this.callNative('setKeepAlive', () =>
          this.native.setKeepAlive({ enabled: true })
        ).then((ok) => {
          if (ok) this.deps.logger.info('background keepalive enabled')
        })
      }
      return
    }

    if (!this.keepAliveRequested || this.stopTimer) return
    this.stopTimer = setTimeout(() => {
      this.stopTimer = null
      if (this.disposed) return
      if (this.busySessions.size > 0 && this.keepAliveSettingEnabled()) {
        this.keepAliveRequested = true
        void this.callNative('setKeepAlive', () => this.native.setKeepAlive({ enabled: true }))
        return
      }
      this.keepAliveRequested = false
      void this.callNative('setKeepAlive', () => this.native.setKeepAlive({ enabled: false }))
      this.deps.logger.info('background keepalive released')
    }, this.stopGraceMs)
  }

  noteChatEvent(event: ChatEvent): void {
    if (this.disposed || !event || typeof event.type !== 'string') return
    if (typeof event.sessionId === 'string' && !this.isSessionNotifiable(event.sessionId)) return
    try {
      this.center.handleEvent(event)
    } catch (error) {
      this.deps.logger.warn(`[notification] handleEvent failed: ${String(error)}`)
    }
  }

  noteActiveSessionReported(sessionId: string | null): void {
    if (this.disposed || !sessionId) return
    this.center.sessionOpened(sessionId)
    void this.callNative('dismissSessionNotifications', () =>
      this.native.dismissSessionNotifications({ sessionId })
    )
  }

  /** 供 `window.api.notification.consumePendingOpenSession` 调用（冷启动通知点击跳转） */
  async consumePendingOpenSession(): Promise<string | null> {
    try {
      const res = await this.native.consumePendingOpenSession()
      const sessionId = res?.sessionId ?? null
      if (sessionId) {
        this.center.sessionOpened(sessionId)
        void this.callNative('dismissSessionNotifications', () =>
          this.native.dismissSessionNotifications({ sessionId })
        )
      }
      return sessionId
    } catch (error) {
      this.deps.logger.warn(`[notification] consumePendingOpenSession failed: ${String(error)}`)
      return null
    }
  }

  private async handleNotificationTap(sessionId: string): Promise<void> {
    this.center.sessionOpened(sessionId)
    void this.callNative('dismissSessionNotifications', () =>
      this.native.dismissSessionNotifications({ sessionId })
    )
    // 若 UI 尚未挂载监听，保留原生 pendingOpenSessionId 交给挂载时的 consumePendingOpenSession；
    // 若已派发给 UI，则清掉原生 pending，避免后续重挂载时重复跳转（并发 consume 幂等无害）。
    let delivered = false
    try {
      delivered = this.deps.openSessionInUi(sessionId)
    } catch (error) {
      this.deps.logger.warn(`[notification] openSessionInUi failed: ${String(error)}`)
    }
    if (delivered) {
      void this.callNative('consumePendingOpenSession', () =>
        this.native.consumePendingOpenSession()
      )
    }
  }

  sessionOpened(session: DurableSession): void {
    if (this.disposed) return
    const sessionId = session.sessionId
    const previous = this.held.get(sessionId)
    if (previous) this.releaseHeld(sessionId, previous)
    const entry: HeldSignals = { closed: false, ready: Promise.resolve() }
    this.held.set(sessionId, entry)

    try {
      entry.stopInputs = session.subscribeInputs({
        onRequest: (request) => {
          if (!entry.closed && this.isSessionNotifiable(sessionId)) {
            this.center.askRaised(sessionId, request)
          }
        },
        onResolved: (requestId) => {
          if (!entry.closed && this.isSessionNotifiable(sessionId)) {
            this.center.askResolved(sessionId, requestId)
          }
        }
      })
    } catch (error) {
      this.deps.logger.warn(
        `[notification] subscribeInputs failed for ${sessionId}: ${String(error)}`
      )
    }

    entry.ready = session
      .projector()
      .then((projector) => {
        if (entry.closed || projector.disposed || this.disposed) return
        entry.projector = projector
        entry.handle = projector.acquire() as ProjectorHandle<object>
        entry.stopLifecycle = projector.onRunLifecycle((signal: RunLifecycleSignal) => {
          if (entry.closed || this.disposed) return
          // 派生 agent（agentId 存在）的轮次不弹完成/失败；其询问已由会话输入订阅接管
          if (signal.agentId !== undefined) return
          if (!this.isSessionNotifiable(sessionId)) return
          if (signal.kind === 'started') {
            this.center.handleEvent({ type: 'agent_start', sessionId } as ChatEvent)
          } else {
            this.deps.logger.info(
              `[notification] lifecycle ended session=${sessionId} reason=${signal.reason}`
            )
            this.center.handleEvent({
              type: 'agent_end',
              sessionId,
              reason: signal.reason
            } as ChatEvent)
          }
        })
      })
      .catch((error) => {
        this.deps.logger.warn(
          `[notification] projector hook failed for ${sessionId}: ${String(error)}`
        )
      })
  }

  /**
   * 该会话的通知运行生命周期信号是否已挂好（对齐桌面 sessionSignals 的 PIN-09 就绪契约）：
   * 调用方在 submitUser / continue 前 await 它，避免运行在投影挂载前开跑而漏掉 agent_end。
   */
  signalsReady(sessionId: string): Promise<void> {
    if (this.disposed) return Promise.resolve()
    return this.held.get(sessionId)?.ready ?? Promise.resolve()
  }

  sessionClosed(sessionId: string, _reason?: SyncSessionClosedReason): void {
    const entry = this.held.get(sessionId)
    if (entry) this.releaseHeld(sessionId, entry)
    // 忙碌被关时也不会补 agent_end，从忙集合移除以免保活悬挂
    this.busySessions.delete(sessionId)
    this.reconcileKeepAlive()
  }

  private releaseHeld(sessionId: string, entry: HeldSignals): void {
    entry.closed = true
    try {
      entry.stopLifecycle?.()
    } catch {
      /* ignore */
    }
    try {
      entry.handle?.release()
    } catch {
      /* ignore */
    }
    try {
      entry.stopInputs?.()
    } catch {
      /* ignore */
    }
    if (this.held.get(sessionId) === entry) this.held.delete(sessionId)
  }

  /**
   * WebContent 崩溃被原生重载后，恢复原生记录的目标会话。
   * 原生侧按会话维护次数窗口熔断（默认 5 分钟最多 3 次），只在 durable `interrupted` 时续跑。
   */
  async recoverInterruptedAfterReload(): Promise<number> {
    if (this.disposed) return 0
    let targets: string[] = []
    try {
      const res = await this.native.consumeRecoveryTargets()
      targets = Array.isArray(res?.sessionIds) ? res.sessionIds : []
    } catch (error) {
      this.deps.logger.warn(`[background] consumeRecoveryTargets failed: ${String(error)}`)
      return 0
    }
    const unique = [...new Set(targets)]
    let resumed = 0
    for (const sessionId of unique) {
      if (this.disposed) break
      try {
        if (!this.deps.sessionAvailable(sessionId)) continue
        const gate = await this.native.shouldAutoResume({
          sessionId,
          maxAttempts: RECOVERY_MAX_ATTEMPTS,
          windowSec: RECOVERY_WINDOW_SEC
        })
        if (!gate?.allowed) {
          this.deps.logger.warn(`[background] auto-resume circuit breaker tripped for ${sessionId}`)
          continue
        }
        if (await this.deps.resumeIfInterrupted(sessionId)) {
          this.deps.logger.info(`[background] auto-resume triggered for session ${sessionId}`)
          resumed += 1
        }
      } catch (error) {
        this.deps.logger.warn(
          `[background] auto-resume failed for ${sessionId}: ${error instanceof Error ? error.message : String(error)}`
        )
      }
    }
    return resumed
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    if (this.stopTimer) {
      clearTimeout(this.stopTimer)
      this.stopTimer = null
    }
    for (const entry of [...this.held.entries()]) {
      this.releaseHeld(entry[0], entry[1])
    }
    this.held.clear()
    this.busySessions.clear()
    for (const cleanup of this.listenerCleanups.splice(0)) {
      try {
        cleanup()
      } catch {
        /* ignore */
      }
    }
    if (this.keepAliveRequested) {
      this.keepAliveRequested = false
      void this.callNative('setKeepAlive', () => this.native.setKeepAlive({ enabled: false }))
    }
  }
}

/** 预览与单测环境使用的空原生端口（不碰原生桥，也不阻塞宿主启动） */
export function createNoopBackgroundNativePort(): IosBackgroundNativePort {
  return {
    setKeepAlive: () => Promise.resolve({}),
    setBusySessions: () => Promise.resolve({}),
    requestNotificationPermission: () => Promise.resolve({ granted: false }),
    showNotification: () => Promise.resolve({}),
    dismissNotification: () => Promise.resolve({}),
    dismissSessionNotifications: () => Promise.resolve({}),
    consumePendingOpenSession: () => Promise.resolve({ sessionId: null }),
    isAppActive: () => Promise.resolve({ active: true }),
    consumeRecoveryTargets: () => Promise.resolve({ sessionIds: [] }),
    shouldAutoResume: () => Promise.resolve({ allowed: false }),
    addListener: () => Promise.resolve({ remove: () => Promise.resolve() })
  }
}
