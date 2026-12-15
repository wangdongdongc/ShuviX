/**
 * ShuviX Runtime Interface (SRI) Conformance 合规测试套件。
 *
 * 覆盖：
 *  A. Layer 3：`RuntimeDriverRegistry` 契约与生命周期（SRI-L3-01 .. SRI-L3-07）
 *  B. Layer 2：`SessionRuntimeRouter` + `RemoteRuntimeBridge` 合规不变量（SRI-CT-01a .. SRI-CT-06b）
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentMonitorRow, SyncSession } from '@shuvix/agent-runtime'
import type { AgentRuntimeInfo } from '@shuvix/chat-protocol/chatApi'
import type { ChatEvent } from '@shuvix/chat-protocol/events'
import type { AssistantMessage, UserTextMessage } from '@shuvix/chat-protocol/types/chatMessage'
import {
  HOST_ENVIRONMENT_ID,
  type RuntimeEnvironment,
  type RuntimeEnvironmentKind,
  type RuntimeEnvironmentStatus
} from '@shuvix/chat-protocol/runtimeEnvironment'
import { emptySessionView, type SessionView } from '@shuvix/chat-protocol/types/sessionView'

const stateHolder = vi.hoisted(() => ({
  sessions: new Map<string, { projectId?: string | null; title?: string; runtimeEnvId?: string }>(),
  projects: new Map<string, { path: string }>(),
  envs: new Map<string, RuntimeEnvironment>(),
  builtinToolEntries: [
    { name: 'bash', execution: 'runtime' as const },
    { name: 'read', execution: 'runtime' as const },
    { name: 'knowledge', execution: 'host' as const }
  ] as Array<{ name: string; execution?: 'runtime' | 'host' }>
}))

const mocks = vi.hoisted(() => ({
  sessionHostClose: vi.fn<(sessionId: string) => Promise<void>>(async () => {}),
  sessionHostGet: vi.fn<(sessionId: string) => unknown>(() => undefined),
  notifyRemoteSyncSessionOpened: vi.fn<(session: SyncSession) => void>(),
  notifyRemoteSyncSessionClosed: vi.fn<(sessionId: string) => void>(),
  writeSessionMirror: vi.fn<(sessionId: string, patch: Record<string, unknown>) => void>(),
  broadcastSessionConfigChanged: vi.fn<(sessionId: string) => void>(),
  chatFrontendBroadcast: vi.fn<(event: ChatEvent) => void>(),
  openSessionStorage: vi.fn<(sessionId: string) => Promise<unknown>>(),
  sessionStorageExists: vi.fn<(sessionId: string) => Promise<boolean>>(async () => false),
  deleteSessionStorage: vi.fn<(sessionId: string) => Promise<void>>(async () => {}),
  buildBuiltinTools: vi.fn<() => Promise<unknown[]>>(async () => []),
  resolveAgentTools: vi.fn<() => Promise<{ mcp: unknown[] }>>(async () => ({ mcp: [] })),
  resolveAgentConfig: vi.fn<() => Promise<Record<string, unknown>>>(async () => ({}))
}))

vi.mock('../runtimeEnv/unkernelManager', () => ({}))
vi.mock('../runtimeEnv', () => ({
  runtimeEnvStore: {
    get: (id: string) => stateHolder.envs.get(id)
  }
}))
vi.mock('../sessionRecords', () => ({
  sessionRecords: {
    pickSettings: (sessionId: string, _keys: string[]) => {
      const row = stateHolder.sessions.get(sessionId)
      return row ? { runtimeEnvId: row.runtimeEnvId } : undefined
    },
    pick: (sessionId: string, _keys: string[]) => {
      const row = stateHolder.sessions.get(sessionId)
      if (!row) return undefined
      return { projectId: row.projectId ?? null, title: row.title ?? 'New Chat' }
    }
  }
}))
vi.mock('../../dao/projectDao', () => ({
  projectDao: {
    pick: (projectId: string, _keys: string[]) => stateHolder.projects.get(projectId)
  }
}))
vi.mock('../../dao/mcpDao', () => ({
  mcpDao: {
    findAll: () => []
  }
}))
vi.mock('../mcpService', () => ({
  mcpService: {
    callTool: vi.fn()
  }
}))
vi.mock('../models', () => ({
  getModelRegistry: () => ({
    models: {
      getModels: () => [],
      getModel: () => undefined,
      streamSimple: vi.fn(),
      completeSimple: vi.fn()
    },
    modelRefOf: () => undefined
  }),
  providerCredentialPort: {
    listProviders: () => []
  }
}))
vi.mock('../../frontend/sync/syncWiring', () => ({
  notifyRemoteSyncSessionOpened: mocks.notifyRemoteSyncSessionOpened,
  notifyRemoteSyncSessionClosed: mocks.notifyRemoteSyncSessionClosed
}))
vi.mock('../sessionMirror', () => ({
  writeSessionMirror: mocks.writeSessionMirror
}))
vi.mock('../../utils/sessionConfigBroadcast', () => ({
  broadcastSessionConfigChanged: mocks.broadcastSessionConfigChanged
}))
vi.mock('../../frontend/core/ChatFrontendRegistry', () => ({
  chatFrontendRegistry: {
    broadcast: mocks.chatFrontendBroadcast
  }
}))
vi.mock('../sessionHost', () => ({
  peekSessionHost: () => ({
    close: mocks.sessionHostClose,
    get: mocks.sessionHostGet
  })
}))
vi.mock('../sessionStorage', () => ({
  openSessionStorage: mocks.openSessionStorage,
  sessionStorageExists: mocks.sessionStorageExists,
  deleteSessionStorage: mocks.deleteSessionStorage
}))
vi.mock('../sessionService', () => ({
  sessionService: {
    resolveAgentConfig: mocks.resolveAgentConfig,
    updateTitle: vi.fn()
  }
}))
vi.mock('../sessionTriggerFacts', () => ({
  isDefaultTitle: () => false
}))
vi.mock('../toolRegistry', () => ({
  getPlatformBuiltinToolEntries: () => stateHolder.builtinToolEntries
}))
vi.mock('../../agents/agentHost', () => ({
  createDesktopToolHost: () => ({
    buildBuiltinTools: mocks.buildBuiltinTools,
    resolveAgentTools: mocks.resolveAgentTools
  }),
  desktopPromptBlocks: vi.fn(async () => ({})),
  desktopPromptHost: {}
}))
vi.mock('../../logger', () => ({
  createLogger: () => ({
    info: () => {},
    warn: () => {},
    error: () => {},
    debug: () => {}
  })
}))

import { RpcChannel, type RequestHandler } from '../runtimeEnv/channel'
import {
  RuntimeDriverRegistry,
  runtimeDriverRegistry,
  type HostCapabilityBridge,
  type RuntimeEnvironmentDriver,
  type RuntimeStatusListener
} from '../runtimeEnv/driver'
import {
  boundRemoteEnvOf,
  closeSessionInRemoteEnv,
  isActiveInRemoteEnv
} from '../runtimeEnvHostBridge'
import { sessionRuntimeRouter } from '../sessionRuntimeRouter'

// ─── 可复用测试夹具 ──────────────────────────────────────────────────────────

/** 双端真实 RpcChannel 内存互连（writeLine → peer.feed(line + '\n')），不 stub 通道 */
function createMemoryChannelPair(): { host: RpcChannel; guest: RpcChannel } {
  const host: RpcChannel = new RpcChannel({
    writeLine: (line) => {
      guest.feed(line + '\n')
    }
  })
  const guest: RpcChannel = new RpcChannel({
    writeLine: (line) => {
      host.feed(line + '\n')
    }
  })
  return { host, guest }
}

interface MockRuntimeDriverOptions {
  mountWorkspace?: (
    env: RuntimeEnvironment,
    projectId: string,
    hostPath: string
  ) => Promise<string | null>
  stopAllError?: Error
  guestHandlers?: Record<string, RequestHandler>
  onEnsureRunning?: (env: RuntimeEnvironment) => void
}

interface MockRuntimeDriver extends RuntimeEnvironmentDriver {
  readonly spies: {
    setCapabilityBridge: ReturnType<typeof vi.fn<(bridge: HostCapabilityBridge) => void>>
    ensureRunning: ReturnType<typeof vi.fn<(env: RuntimeEnvironment) => Promise<RpcChannel>>>
    mountWorkspace: ReturnType<
      typeof vi.fn<
        (env: RuntimeEnvironment, projectId: string, hostPath: string) => Promise<string | null>
      >
    >
    unmountWorkspace: ReturnType<typeof vi.fn<(envId: string, projectId: string) => Promise<void>>>
    stop: ReturnType<typeof vi.fn<(envId: string) => Promise<void>>>
    stopAll: ReturnType<typeof vi.fn<() => Promise<void>>>
    getStatus: ReturnType<typeof vi.fn<(envId: string) => RuntimeEnvironmentStatus>>
  }
  onGuestRequest(method: string, handler: RequestHandler): void
  getGuestChannel(envId: string): RpcChannel | undefined
  seedRunning(
    envId: string,
    opts?: { hideChannel?: boolean }
  ): {
    host: RpcChannel
    guest: RpcChannel
  }
  disconnectChannel(envId: string): void
  emitStatus(status: RuntimeEnvironmentStatus): void
}

function createMockRuntimeDriver(
  kind: RuntimeEnvironmentKind,
  opts: MockRuntimeDriverOptions = {}
): MockRuntimeDriver {
  let bridge: HostCapabilityBridge | null = null
  const listeners = new Set<RuntimeStatusListener>()
  const pairs = new Map<string, { host: RpcChannel; guest: RpcChannel }>()
  const hiddenChannelEnvIds = new Set<string>()
  const statuses = new Map<string, RuntimeEnvironmentStatus>()
  const guestHandlers = new Map<string, RequestHandler>([
    ['guest.syncCatalog', () => ({ ok: true })],
    ['guest.session.prompt', () => ({})],
    ['guest.session.createAgent', () => null],
    ['guest.session.abort', () => ({ ok: true })],
    ['guest.session.destroyAgent', () => ({ ok: true })],
    ['guest.session.close', () => ({ ok: true })],
    ['guest.session.rollbackTo', () => ({ ok: true })],
    ['guest.session.getRuntimeInfo', () => null],
    ['guest.session.monitorSnapshots', () => []],
    ...Object.entries(opts.guestHandlers ?? {})
  ])

  const wirePair = (envId: string): { host: RpcChannel; guest: RpcChannel } => {
    const pair = createMemoryChannelPair()
    pair.host.onFallbackRequest((method, params) => {
      if (!bridge) {
        return Promise.reject(new Error(`Host capability bridge not ready (${method})`))
      }
      return bridge.handleRequest(envId, method, params)
    })
    pair.host.onFallbackStreamRequest((method, params, emit) => {
      if (!bridge) {
        return Promise.reject(new Error(`Host capability bridge not ready (${method})`))
      }
      return bridge.handleStream(envId, method, params, emit)
    })
    pair.host.onFallbackNotify((method, params) => {
      bridge?.handleNotify?.(envId, method, params)
    })
    for (const [method, handler] of guestHandlers) {
      pair.guest.onRequest(method, handler)
    }
    pairs.set(envId, pair)
    return pair
  }

  const setCapabilityBridgeSpy = vi.fn<(b: HostCapabilityBridge) => void>((b) => {
    bridge = b
  })

  const ensureRunningSpy = vi.fn<(env: RuntimeEnvironment) => Promise<RpcChannel>>(async (env) => {
    opts.onEnsureRunning?.(env)
    const existing = pairs.get(env.id)
    if (existing && !existing.host.isClosed && !hiddenChannelEnvIds.has(env.id)) {
      return existing.host
    }
    hiddenChannelEnvIds.delete(env.id)
    const pair = wirePair(env.id)
    const st: RuntimeEnvironmentStatus = {
      envId: env.id,
      phase: 'running',
      startedAt: Date.now(),
      mountedProjects: []
    }
    statuses.set(env.id, st)
    return pair.host
  })

  const mountWorkspaceSpy = vi.fn<
    (env: RuntimeEnvironment, projectId: string, hostPath: string) => Promise<string | null>
  >(async (env, projectId, hostPath) => {
    if (opts.mountWorkspace) {
      return await opts.mountWorkspace(env, projectId, hostPath)
    }
    return `/workspace/${projectId}`
  })

  const unmountWorkspaceSpy = vi.fn<(envId: string, projectId: string) => Promise<void>>(
    async () => {}
  )

  const stopSpy = vi.fn<(envId: string) => Promise<void>>(async (envId) => {
    const pair = pairs.get(envId)
    if (pair) {
      pair.host.close('stopped')
      pair.guest.close('stopped')
      pairs.delete(envId)
    }
    hiddenChannelEnvIds.delete(envId)
    statuses.set(envId, { envId, phase: 'stopped', mountedProjects: [] })
  })

  const stopAllSpy = vi.fn<() => Promise<void>>(async () => {
    if (opts.stopAllError) throw opts.stopAllError
    for (const envId of [...pairs.keys()]) {
      await stopSpy(envId)
    }
  })

  const getStatusSpy = vi.fn<(envId: string) => RuntimeEnvironmentStatus>((envId) => {
    return statuses.get(envId) ?? { envId, phase: 'stopped', mountedProjects: [] }
  })

  return {
    kind,
    spies: {
      setCapabilityBridge: setCapabilityBridgeSpy,
      ensureRunning: ensureRunningSpy,
      mountWorkspace: mountWorkspaceSpy,
      unmountWorkspace: unmountWorkspaceSpy,
      stop: stopSpy,
      stopAll: stopAllSpy,
      getStatus: getStatusSpy
    },
    setCapabilityBridge: setCapabilityBridgeSpy,
    ensureRunning: ensureRunningSpy,
    getChannel(envId: string): RpcChannel | undefined {
      if (hiddenChannelEnvIds.has(envId)) return undefined
      const pair = pairs.get(envId)
      if (!pair || pair.host.isClosed) return undefined
      return pair.host
    },
    runningEnvIds(): string[] {
      const ids: string[] = []
      for (const [envId, st] of statuses) {
        if (st.phase === 'running') ids.push(envId)
      }
      return ids
    },
    mountWorkspace: mountWorkspaceSpy,
    unmountWorkspace: unmountWorkspaceSpy,
    stop: stopSpy,
    stopAll: stopAllSpy,
    getStatus: getStatusSpy,
    onStatusChange(listener: RuntimeStatusListener): () => void {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    onGuestRequest(method: string, handler: RequestHandler): void {
      guestHandlers.set(method, handler)
      for (const pair of pairs.values()) {
        pair.guest.onRequest(method, handler)
      }
    },
    getGuestChannel(envId: string): RpcChannel | undefined {
      return pairs.get(envId)?.guest
    },
    seedRunning(envId: string, seedOpts?: { hideChannel?: boolean }) {
      const pair = wirePair(envId)
      if (seedOpts?.hideChannel) hiddenChannelEnvIds.add(envId)
      else hiddenChannelEnvIds.delete(envId)
      statuses.set(envId, { envId, phase: 'running', mountedProjects: [] })
      return pair
    },
    disconnectChannel(envId: string): void {
      hiddenChannelEnvIds.add(envId)
      const pair = pairs.get(envId)
      if (pair) {
        pair.host.close('disconnected')
        pair.guest.close('disconnected')
      }
    },
    emitStatus(status: RuntimeEnvironmentStatus): void {
      statuses.set(status.envId, status)
      for (const listener of listeners) {
        listener(status)
      }
    }
  }
}

function makeEnv(id: string, kind: RuntimeEnvironmentKind, name = `Env ${id}`): RuntimeEnvironment {
  return {
    id,
    name,
    kind,
    builtin: id === HOST_ENVIRONMENT_ID || kind === 'host',
    capabilities: { mcpViaHost: true },
    createdAt: 1,
    updatedAt: 1
  }
}

function makeUserMessage(
  sessionId: string,
  id: string,
  content: string,
  createdAt = 100
): UserTextMessage {
  return {
    id,
    sessionId,
    role: 'user',
    type: 'text',
    content,
    model: '',
    metadata: null,
    createdAt
  }
}

function makeAssistantMessage(
  sessionId: string,
  id: string,
  text: string,
  createdAt = 101
): AssistantMessage {
  return {
    id,
    sessionId,
    role: 'assistant',
    type: 'message',
    content: text,
    blocks: [{ type: 'text', text }],
    model: 'gpt-4.1',
    provider: 'openai',
    metadata: null,
    createdAt
  }
}

function makeView(
  sessionId: string,
  messages: SessionView['messages'],
  runState: SessionView['run']['state'] = 'idle'
): SessionView {
  return {
    ...emptySessionView(sessionId),
    source: 'durable',
    conversationId: 1,
    messages,
    run: { state: runState }
  }
}

// ─── A. Layer 3：RuntimeDriverRegistry 契约与生命周期 ─────────────────────────

describe('SRI Layer 3: RuntimeDriverRegistry 契约与生命周期', () => {
  const KIND_DOCKER = 'docker' as RuntimeEnvironmentKind
  const KIND_SSH = 'ssh' as RuntimeEnvironmentKind

  it('SRI-L3-01 驱动注册、按 kind 查询、all() 列举与注销 disposer 清理', () => {
    const registry = new RuntimeDriverRegistry()
    const d1 = createMockRuntimeDriver('unikernel')
    const d2 = createMockRuntimeDriver(KIND_DOCKER)

    const dispose1 = registry.register(d1)
    const dispose2 = registry.register(d2)

    expect(registry.get('unikernel')).toBe(d1)
    expect(registry.get(KIND_DOCKER)).toBe(d2)
    expect(registry.get(KIND_SSH)).toBeUndefined()
    expect(registry.all()).toEqual([d1, d2])

    dispose1()
    expect(registry.get('unikernel')).toBeUndefined()
    expect(registry.all()).toEqual([d2])

    dispose2()
    expect(registry.get(KIND_DOCKER)).toBeUndefined()
    expect(registry.all()).toEqual([])
  })

  it('SRI-L3-02 同 kind 重复注册替换旧驱动：取消旧驱动状态监听，且调用旧 disposer 不误删新驱动', () => {
    const registry = new RuntimeDriverRegistry()
    const oldDriver = createMockRuntimeDriver('unikernel')
    const newDriver = createMockRuntimeDriver('unikernel')

    const disposeOld = registry.register(oldDriver)
    const disposeNew = registry.register(newDriver)

    expect(registry.get('unikernel')).toBe(newDriver)
    expect(registry.all()).toEqual([newDriver])

    const received: RuntimeEnvironmentStatus[] = []
    registry.onStatusChange((s) => received.push(s))

    oldDriver.emitStatus({ envId: 'env-old', phase: 'running', mountedProjects: [] })
    expect(received).toEqual([])

    newDriver.emitStatus({ envId: 'env-new', phase: 'booting', mountedProjects: [] })
    expect(received).toEqual([{ envId: 'env-new', phase: 'booting', mountedProjects: [] }])

    // 旧 disposer 不应误删新驱动
    disposeOld()
    expect(registry.get('unikernel')).toBe(newDriver)
    expect(registry.all()).toEqual([newDriver])

    // 新 disposer 正常注销
    disposeNew()
    expect(registry.get('unikernel')).toBeUndefined()
  })

  it('SRI-L3-03 setCapabilityBridge 双向时序传播（先注册后设、先设后注册、替换 bridge）', () => {
    const registry = new RuntimeDriverRegistry()
    const bridge1: HostCapabilityBridge = {
      handleRequest: vi.fn(),
      handleStream: vi.fn()
    }
    const bridge2: HostCapabilityBridge = {
      handleRequest: vi.fn(),
      handleStream: vi.fn()
    }

    const d1 = createMockRuntimeDriver('unikernel')
    registry.register(d1)
    expect(d1.spies.setCapabilityBridge).not.toHaveBeenCalled()

    // 先注册后设 bridge
    registry.setCapabilityBridge(bridge1)
    expect(d1.spies.setCapabilityBridge).toHaveBeenCalledTimes(1)
    expect(d1.spies.setCapabilityBridge).toHaveBeenLastCalledWith(bridge1)

    // 先设 bridge 后注册新驱动
    const d2 = createMockRuntimeDriver(KIND_DOCKER)
    registry.register(d2)
    expect(d2.spies.setCapabilityBridge).toHaveBeenCalledTimes(1)
    expect(d2.spies.setCapabilityBridge).toHaveBeenLastCalledWith(bridge1)

    // 替换 bridge → 广播至全部已注册驱动
    registry.setCapabilityBridge(bridge2)
    expect(d1.spies.setCapabilityBridge).toHaveBeenLastCalledWith(bridge2)
    expect(d2.spies.setCapabilityBridge).toHaveBeenLastCalledWith(bridge2)
  })

  it('SRI-L3-04 onStatusChange 多驱动状态扇出、取消订阅与单个 listener 抛错隔离', () => {
    const registry = new RuntimeDriverRegistry()
    const d1 = createMockRuntimeDriver('unikernel')
    const d2 = createMockRuntimeDriver(KIND_DOCKER)
    registry.register(d1)
    registry.register(d2)

    const throwingListener = vi.fn(() => {
      throw new Error('boom')
    })
    const activeListener = vi.fn<(s: RuntimeEnvironmentStatus) => void>()
    const unsubListener = vi.fn<(s: RuntimeEnvironmentStatus) => void>()

    registry.onStatusChange(throwingListener)
    registry.onStatusChange(activeListener)
    const unsub = registry.onStatusChange(unsubListener)

    const s1: RuntimeEnvironmentStatus = { envId: 'env-1', phase: 'booting', mountedProjects: [] }
    d1.emitStatus(s1)
    expect(throwingListener).toHaveBeenCalledWith(s1)
    expect(activeListener).toHaveBeenCalledWith(s1)
    expect(unsubListener).toHaveBeenCalledWith(s1)

    unsub()

    const s2: RuntimeEnvironmentStatus = { envId: 'env-2', phase: 'running', mountedProjects: [] }
    d2.emitStatus(s2)
    expect(activeListener).toHaveBeenCalledTimes(2)
    expect(activeListener).toHaveBeenLastCalledWith(s2)
    expect(unsubListener).toHaveBeenCalledTimes(1)
  })

  it('SRI-L3-05 getStatusForEnv / listStatuses：内置 host 恒 running、已注册驱动委托 getStatus、未注册 kind 降级 stopped', () => {
    const registry = new RuntimeDriverRegistry()
    const d1 = createMockRuntimeDriver('unikernel')
    d1.emitStatus({
      envId: 'env-uk',
      phase: 'booting',
      detail: 'starting vm',
      mountedProjects: ['proj-1']
    })
    registry.register(d1)

    const hostEnv = makeEnv(HOST_ENVIRONMENT_ID, 'host', 'Host')
    const ukEnv = makeEnv('env-uk', 'unikernel', 'Alpine')
    const missingKindEnv = makeEnv('env-docker', KIND_DOCKER, 'Docker')

    expect(registry.getStatusForEnv(hostEnv)).toEqual({
      envId: HOST_ENVIRONMENT_ID,
      phase: 'running',
      readiness: 'ready',
      mountedProjects: []
    })
    expect(registry.getStatusForEnv(ukEnv)).toEqual({
      envId: 'env-uk',
      phase: 'booting',
      detail: 'starting vm',
      mountedProjects: ['proj-1']
    })
    expect(d1.spies.getStatus).toHaveBeenCalledWith('env-uk')
    expect(registry.getStatusForEnv(missingKindEnv)).toEqual({
      envId: 'env-docker',
      phase: 'stopped',
      readiness: 'unprepared',
      mountedProjects: []
    })

    const map = registry.listStatuses([hostEnv, ukEnv, missingKindEnv])
    expect(map).toEqual({
      [HOST_ENVIRONMENT_ID]: {
        envId: HOST_ENVIRONMENT_ID,
        phase: 'running',
        readiness: 'ready',
        mountedProjects: []
      },
      'env-uk': {
        envId: 'env-uk',
        phase: 'booting',
        detail: 'starting vm',
        mountedProjects: ['proj-1']
      },
      'env-docker': {
        envId: 'env-docker',
        phase: 'stopped',
        readiness: 'unprepared',
        mountedProjects: []
      }
    })
  })

  it('SRI-L3-06 runningEntries() 聚合多驱动运行实例，并过滤 getChannel(envId) 返回 undefined 的条目', () => {
    const registry = new RuntimeDriverRegistry()
    const d1 = createMockRuntimeDriver('unikernel')
    const d2 = createMockRuntimeDriver(KIND_DOCKER)
    registry.register(d1)
    registry.register(d2)

    const pair1 = d1.seedRunning('env-1')
    d1.seedRunning('env-ghost', { hideChannel: true })
    const pair2 = d2.seedRunning('env-2')

    const entries = registry.runningEntries()
    expect(entries).toHaveLength(2)
    expect(entries).toEqual([
      { kind: 'unikernel', envId: 'env-1', channel: pair1.host },
      { kind: KIND_DOCKER, envId: 'env-2', channel: pair2.host }
    ])
  })

  it('SRI-L3-07 stopAll() 覆盖全部已注册驱动，且单驱动 stopAll() reject 时其余驱动仍被停止', async () => {
    const registry = new RuntimeDriverRegistry()
    const d1 = createMockRuntimeDriver('unikernel', { stopAllError: new Error('stop failed') })
    const d2 = createMockRuntimeDriver(KIND_DOCKER)
    const d3 = createMockRuntimeDriver(KIND_SSH)
    registry.register(d1)
    registry.register(d2)
    registry.register(d3)

    await expect(registry.stopAll()).resolves.toBeUndefined()
    expect(d1.spies.stopAll).toHaveBeenCalledTimes(1)
    expect(d2.spies.stopAll).toHaveBeenCalledTimes(1)
    expect(d3.spies.stopAll).toHaveBeenCalledTimes(1)
  })
})

// ─── B. Layer 2：SessionRuntimeRouter + RemoteRuntimeBridge 合规不变量 ───────

describe('SRI Layer 2: SessionRuntimeRouter + RemoteRuntimeBridge 合规不变量', () => {
  const KIND_CUSTOM = 'mock-sandbox' as RuntimeEnvironmentKind
  const KIND_OTHER = 'mock-container' as RuntimeEnvironmentKind

  const disposers: Array<() => void> = []
  const usedSessionIds = new Set<string>()

  function registerTestDriver(driver: MockRuntimeDriver): MockRuntimeDriver {
    disposers.push(runtimeDriverRegistry.register(driver))
    return driver
  }

  function trackSession(
    sessionId: string,
    opts: { runtimeEnvId?: string; projectId?: string | null; title?: string } = {}
  ): string {
    usedSessionIds.add(sessionId)
    stateHolder.sessions.set(sessionId, opts)
    return sessionId
  }

  beforeEach(() => {
    stateHolder.sessions.clear()
    stateHolder.projects.clear()
    stateHolder.envs.clear()
    stateHolder.builtinToolEntries = [
      { name: 'bash', execution: 'runtime' },
      { name: 'read', execution: 'runtime' },
      { name: 'knowledge', execution: 'host' }
    ]
    mocks.sessionHostClose.mockReset().mockResolvedValue(undefined)
    mocks.sessionHostGet.mockReset().mockReturnValue(undefined)
    mocks.notifyRemoteSyncSessionOpened.mockReset()
    mocks.notifyRemoteSyncSessionClosed.mockReset()
    mocks.writeSessionMirror.mockReset()
    mocks.broadcastSessionConfigChanged.mockReset()
    mocks.chatFrontendBroadcast.mockReset()
    mocks.openSessionStorage.mockReset()
    mocks.sessionStorageExists.mockReset().mockResolvedValue(false)
    mocks.deleteSessionStorage.mockReset().mockResolvedValue(undefined)
    mocks.buildBuiltinTools.mockReset().mockResolvedValue([])
    mocks.resolveAgentConfig.mockReset().mockResolvedValue({})
  })

  afterEach(async () => {
    for (const sid of usedSessionIds) {
      await closeSessionInRemoteEnv(sid)
    }
    usedSessionIds.clear()
    while (disposers.length > 0) {
      disposers.pop()?.()
    }
  })

  it('SRI-CT-01a 路由分发（正常路径）：host/未绑定不触碰驱动；自定义驱动路由至对应 driver.kind', async () => {
    const customDriver = registerTestDriver(createMockRuntimeDriver(KIND_CUSTOM))
    const otherDriver = registerTestDriver(createMockRuntimeDriver(KIND_OTHER))

    const envCustom = makeEnv('env-custom', KIND_CUSTOM, 'Custom Sandbox')
    stateHolder.envs.set(envCustom.id, envCustom)

    const sUnbound = trackSession('s-unbound')
    const sHost = trackSession('s-host', { runtimeEnvId: HOST_ENVIRONMENT_ID })
    const sCustom = trackSession('s-custom', { runtimeEnvId: envCustom.id })

    // host / 未绑定：isRemoteSession === false, boundRemoteEnvOf === undefined，不触发任何驱动
    for (const sid of [sUnbound, sHost]) {
      expect(sessionRuntimeRouter.isRemoteSession(sid)).toBe(false)
      expect(boundRemoteEnvOf(sid)).toBeUndefined()
      await sessionRuntimeRouter.abortRemote(sid)
      await sessionRuntimeRouter.destroyAgentRemote(sid)
      expect(await sessionRuntimeRouter.getRemoteRuntimeInfo(sid)).toBeNull()
      expect(await sessionRuntimeRouter.getMessagesIfRemoteActive(sid)).toBeUndefined()
      expect(await sessionRuntimeRouter.rollbackIfRemoteActive(sid, 1, true)).toBeUndefined()
      await sessionRuntimeRouter.closeIfRemote(sid)
    }
    expect(customDriver.spies.ensureRunning).not.toHaveBeenCalled()
    expect(otherDriver.spies.ensureRunning).not.toHaveBeenCalled()

    // 绑定自定义驱动环境 → 路由至对应 driver.kind，不触碰其他驱动
    const promptSpy = vi.fn(() => ({ submissionId: 7 }))
    customDriver.onGuestRequest('guest.session.prompt', promptSpy)

    expect(sessionRuntimeRouter.isRemoteSession(sCustom)).toBe(true)
    expect(boundRemoteEnvOf(sCustom)).toEqual(envCustom)

    const res = await sessionRuntimeRouter.promptRemote(sCustom, 'hello sandbox')
    expect(res).toEqual({ submissionId: 7 })
    expect(customDriver.spies.ensureRunning).toHaveBeenCalledTimes(1)
    expect(customDriver.spies.ensureRunning).toHaveBeenCalledWith(envCustom)
    expect(promptSpy).toHaveBeenCalledWith({
      sessionId: sCustom,
      text: 'hello sandbox',
      cwd: '/home/user'
    })
    expect(otherDriver.spies.ensureRunning).not.toHaveBeenCalled()
  })

  it('SRI-CT-01b 缺失环境 / 未注册驱动安全降级：fail-closed 抛明确错误且不触碰驱动，查询安全降级', async () => {
    const customDriver = registerTestDriver(createMockRuntimeDriver(KIND_CUSTOM))

    const unregisteredEnv = makeEnv('env-unreg', 'unregistered-kind' as RuntimeEnvironmentKind)
    stateHolder.envs.set(unregisteredEnv.id, unregisteredEnv)

    const sMissingEnv = trackSession('s-missing-env', { runtimeEnvId: 'env-does-not-exist' })
    const sUnregDriver = trackSession('s-unreg-driver', { runtimeEnvId: unregisteredEnv.id })

    for (const sid of [sMissingEnv, sUnregDriver]) {
      expect(boundRemoteEnvOf(sid)).toBeUndefined()
      await expect(sessionRuntimeRouter.promptRemote(sid, 'hi')).rejects.toThrow(
        new RegExp(`Session ${sid} is not bound to a remote runtime environment`)
      )
      await expect(sessionRuntimeRouter.abortRemote(sid)).resolves.toBeUndefined()
      await expect(sessionRuntimeRouter.getRemoteRuntimeInfo(sid)).resolves.toBeNull()
    }
    expect(customDriver.spies.ensureRunning).not.toHaveBeenCalled()
  })

  it('SRI-CT-02a 首消息与多轮流式视图同步（INV-2）：真实 RpcChannel 连续推送 session.view 实时 reconcile', async () => {
    const driver = registerTestDriver(createMockRuntimeDriver(KIND_CUSTOM))
    const env = makeEnv('env-stream', KIND_CUSTOM)
    stateHolder.envs.set(env.id, env)
    const sid = trackSession('s-stream', { runtimeEnvId: env.id })

    await sessionRuntimeRouter.promptRemote(sid, 'hello')
    expect(mocks.notifyRemoteSyncSessionOpened).toHaveBeenCalledTimes(1)

    const syncSession = mocks.notifyRemoteSyncSessionOpened.mock.calls[0]![0]
    expect(syncSession.sessionId).toBe(sid)
    const projector = await syncSession.projector()
    const { state } = projector.acquire()

    const guest = driver.getGuestChannel(env.id)!
    expect(guest).toBeDefined()

    // 帧 1：用户消息落盘，运行态 busy
    const msgUser = makeUserMessage(sid, '1', 'hello', 100)
    guest.notify('session.view', {
      sessionId: sid,
      view: makeView(sid, [msgUser], 'busy')
    })
    expect(state.value.run.state).toBe('busy')
    expect(state.value.messages).toHaveLength(1)
    expect(await sessionRuntimeRouter.getMessagesIfRemoteActive(sid)).toEqual([msgUser])

    // 帧 2：助手消息增量更新
    const msgAssistantPartial = makeAssistantMessage(sid, '2', 'Hel', 101)
    guest.notify('session.view', {
      sessionId: sid,
      view: makeView(sid, [msgUser, msgAssistantPartial], 'busy')
    })
    expect(state.value.messages).toHaveLength(2)
    expect(await sessionRuntimeRouter.getMessagesIfRemoteActive(sid)).toEqual([
      msgUser,
      msgAssistantPartial
    ])

    // 帧 3：助手消息完成，回到 idle
    const msgAssistantFinal = makeAssistantMessage(sid, '2', 'Hello from guest!', 102)
    guest.notify('session.view', {
      sessionId: sid,
      view: makeView(sid, [msgUser, msgAssistantFinal], 'idle')
    })
    expect(state.value.run.state).toBe('idle')
    expect(await sessionRuntimeRouter.getMessagesIfRemoteActive(sid)).toEqual([
      msgUser,
      msgAssistantFinal
    ])
  })

  it('SRI-CT-02b 幂等重通知 SyncHub（INV-2）：第二轮 promptRemote 与后续 session.view 复用同一 SyncSession 并重通知', async () => {
    const driver = registerTestDriver(createMockRuntimeDriver(KIND_CUSTOM))
    const env = makeEnv('env-idem', KIND_CUSTOM)
    stateHolder.envs.set(env.id, env)
    const sid = trackSession('s-idem', { runtimeEnvId: env.id })

    await sessionRuntimeRouter.promptRemote(sid, 'turn 1')
    expect(mocks.notifyRemoteSyncSessionOpened).toHaveBeenCalledTimes(1)
    const firstSync = mocks.notifyRemoteSyncSessionOpened.mock.calls[0]![0]

    // 第二轮 promptRemote：复用同一 SyncSession 并再次通知
    await sessionRuntimeRouter.promptRemote(sid, 'turn 2')
    expect(mocks.notifyRemoteSyncSessionOpened).toHaveBeenCalledTimes(2)
    expect(mocks.notifyRemoteSyncSessionOpened.mock.calls[1]![0]).toBe(firstSync)

    // 后续 Guest 推送 session.view：仍复用同一 SyncSession 并再次通知
    const guest = driver.getGuestChannel(env.id)!
    guest.notify('session.view', {
      sessionId: sid,
      view: makeView(sid, [makeUserMessage(sid, '1', 'turn 2', 200)], 'idle')
    })
    expect(mocks.notifyRemoteSyncSessionOpened).toHaveBeenCalledTimes(3)
    expect(mocks.notifyRemoteSyncSessionOpened.mock.calls[2]![0]).toBe(firstSync)
  })

  it('SRI-CT-02c 观测通知分发：session.lockChanged / session.runStateChanged / session.runtimeEvent', async () => {
    const driver = registerTestDriver(createMockRuntimeDriver(KIND_CUSTOM))
    const env = makeEnv('env-obs', KIND_CUSTOM)
    stateHolder.envs.set(env.id, env)
    const sid = trackSession('s-obs', { runtimeEnvId: env.id })

    await sessionRuntimeRouter.promptRemote(sid, 'init')
    const guest = driver.getGuestChannel(env.id)!

    guest.notify('session.lockChanged', { sessionId: sid, locked: true })
    expect(mocks.writeSessionMirror).toHaveBeenCalledWith(sid, { agentLocked: true })
    expect(mocks.broadcastSessionConfigChanged).toHaveBeenCalledWith(sid)

    guest.notify('session.runStateChanged', { sessionId: sid, state: 'busy' })
    expect(mocks.writeSessionMirror).toHaveBeenCalledWith(sid, { runState: 'busy' })

    const runtimeEvent: ChatEvent = {
      type: 'error',
      sessionId: sid,
      error: 'guest warning'
    }
    guest.notify('session.runtimeEvent', { event: runtimeEvent })
    expect(mocks.chatFrontendBroadcast).toHaveBeenCalledWith(runtimeEvent)
  })

  it('SRI-CT-03a 回退/截断路由到 Guest：发 guest.session.rollbackTo 不碰本地回退，成功后继续 promptRemote 正常完成', async () => {
    const driver = registerTestDriver(createMockRuntimeDriver(KIND_CUSTOM))
    const env = makeEnv('env-rb', KIND_CUSTOM)
    stateHolder.envs.set(env.id, env)
    const sid = trackSession('s-rb', { runtimeEnvId: env.id })

    const rollbackSpy = vi.fn(() => ({ ok: true }))
    const promptSpy = vi.fn(() => ({ submissionId: 99 }))
    driver.onGuestRequest('guest.session.rollbackTo', rollbackSpy)
    driver.onGuestRequest('guest.session.prompt', promptSpy)

    await sessionRuntimeRouter.promptRemote(sid, 'first')
    mocks.sessionHostGet.mockClear()

    const rolledBack = await sessionRuntimeRouter.rollbackIfRemoteActive(sid, 42, true)
    expect(rolledBack).toBe(true)
    expect(rollbackSpy).toHaveBeenCalledWith({ sessionId: sid, entryId: 42, keep: true })
    expect(mocks.sessionHostGet).not.toHaveBeenCalled()

    const next = await sessionRuntimeRouter.promptRemote(sid, 'after rollback')
    expect(next).toEqual({ submissionId: 99 })
    expect(promptSpy).toHaveBeenLastCalledWith({
      sessionId: sid,
      text: 'after rollback',
      cwd: '/home/user'
    })
  })

  it('SRI-CT-03b 回退边界：未激活 → undefined；通道断开 → false；Guest 返回 { ok: false } → false', async () => {
    const driver = registerTestDriver(createMockRuntimeDriver(KIND_CUSTOM))
    const env = makeEnv('env-rb-edge', KIND_CUSTOM)
    stateHolder.envs.set(env.id, env)
    const sid = trackSession('s-rb-edge', { runtimeEnvId: env.id })

    // 未激活 → undefined
    expect(await sessionRuntimeRouter.rollbackIfRemoteActive(sid, 10, false)).toBeUndefined()

    // 激活后，Guest 返回 { ok: false } → false
    driver.onGuestRequest('guest.session.rollbackTo', () => ({ ok: false, reason: 'not_found' }))
    await sessionRuntimeRouter.promptRemote(sid, 'activate')
    expect(await sessionRuntimeRouter.rollbackIfRemoteActive(sid, 10, false)).toBe(false)

    // 通道断开 → false
    driver.disconnectChannel(env.id)
    expect(await sessionRuntimeRouter.rollbackIfRemoteActive(sid, 10, false)).toBe(false)
  })

  it('SRI-CT-04a SQLite 单主权互斥（INV-1）：promptRemote 与 createAgentRemote 严格按 close → ensureRunning → syncCatalog → guest RPC 顺序执行', async () => {
    const order: string[] = []
    const driver = registerTestDriver(
      createMockRuntimeDriver(KIND_CUSTOM, {
        onEnsureRunning: () => order.push('driver.ensureRunning')
      })
    )
    const env = makeEnv('env-inv1', KIND_CUSTOM)
    stateHolder.envs.set(env.id, env)

    driver.onGuestRequest('guest.syncCatalog', () => {
      order.push('guest.syncCatalog')
      return { ok: true }
    })
    driver.onGuestRequest('guest.session.prompt', () => {
      order.push('guest.session.prompt')
      return {}
    })
    driver.onGuestRequest('guest.session.createAgent', () => {
      order.push('guest.session.createAgent')
      return null
    })

    // 让 host.close 异步挂起一拍，验证确实被 await 后才调用 ensureRunning
    mocks.sessionHostClose.mockImplementation(async (id) => {
      order.push(`host.close:start:${id}`)
      await new Promise((r) => setTimeout(r, 5))
      order.push(`host.close:done:${id}`)
    })

    const s1 = trackSession('s-inv1-prompt', { runtimeEnvId: env.id })
    await sessionRuntimeRouter.promptRemote(s1, 'hello')
    expect(order).toEqual([
      'host.close:start:s-inv1-prompt',
      'host.close:done:s-inv1-prompt',
      'driver.ensureRunning',
      'guest.syncCatalog',
      'guest.session.prompt'
    ])

    order.length = 0
    const s2 = trackSession('s-inv1-create', { runtimeEnvId: env.id })
    await sessionRuntimeRouter.createAgentRemote(s2)
    expect(order).toEqual([
      'host.close:start:s-inv1-create',
      'host.close:done:s-inv1-create',
      'driver.ensureRunning',
      'guest.syncCatalog',
      'guest.session.createAgent'
    ])
  })

  it('SRI-CT-04b 清空/删除会话清理（INV-1）：storage.mintId 打开代管存储后 closeIfRemote 依次关闭 Guest、Sync 与 storage', async () => {
    const driver = registerTestDriver(createMockRuntimeDriver(KIND_CUSTOM))
    const env = makeEnv('env-close', KIND_CUSTOM)
    stateHolder.envs.set(env.id, env)
    const sid = trackSession('s-close', { runtimeEnvId: env.id })

    const cleanupOrder: string[] = []
    const fakeStorage = {
      mintId: vi.fn(async () => 123),
      close: vi.fn(async () => {
        cleanupOrder.push('storage.close')
      })
    }
    mocks.openSessionStorage.mockResolvedValue(fakeStorage)
    driver.onGuestRequest('guest.session.close', () => {
      cleanupOrder.push('guest.session.close')
      return { ok: true }
    })
    mocks.notifyRemoteSyncSessionClosed.mockImplementation(() => {
      cleanupOrder.push('notifyRemoteSyncSessionClosed')
    })

    await sessionRuntimeRouter.promptRemote(sid, 'open')
    const guest = driver.getGuestChannel(env.id)!

    // Guest 经真实通道调 storage.mintId 触发宿主机打开代管 storage
    const minted = await guest.call<number>('storage.mintId', { sessionId: sid })
    expect(minted).toBe(123)
    expect(mocks.openSessionStorage).toHaveBeenCalledWith(sid)
    expect(isActiveInRemoteEnv(sid)).toBe(true)

    await sessionRuntimeRouter.closeIfRemote(sid)

    expect(cleanupOrder).toEqual([
      'guest.session.close',
      'notifyRemoteSyncSessionClosed',
      'storage.close'
    ])
    expect(fakeStorage.close).toHaveBeenCalledTimes(1)
    expect(isActiveInRemoteEnv(sid)).toBe(false)
    expect(await sessionRuntimeRouter.getMessagesIfRemoteActive(sid)).toBeUndefined()
  })

  it('SRI-CT-04c 关闭容错与 Guest 主动 session.closed 通知：RPC 失败仍清理；Guest 主动推送同样释放 Sync 与 storage', async () => {
    const driver = registerTestDriver(createMockRuntimeDriver(KIND_CUSTOM))
    const env = makeEnv('env-close-fault', KIND_CUSTOM)
    stateHolder.envs.set(env.id, env)

    // 场景 1：guest.session.close RPC 失败时仍完成宿主机清理
    const s1 = trackSession('s-close-fail', { runtimeEnvId: env.id })
    const storage1 = { mintId: vi.fn(async () => 1), close: vi.fn(async () => {}) }
    mocks.openSessionStorage.mockResolvedValueOnce(storage1)
    driver.onGuestRequest('guest.session.close', () => {
      throw new Error('guest unreachable')
    })

    await sessionRuntimeRouter.promptRemote(s1, 'hi')
    const guest = driver.getGuestChannel(env.id)!
    await guest.call('storage.mintId', { sessionId: s1 })

    await expect(sessionRuntimeRouter.closeIfRemote(s1)).resolves.toBeUndefined()
    expect(mocks.notifyRemoteSyncSessionClosed).toHaveBeenCalledWith(s1)
    expect(storage1.close).toHaveBeenCalledTimes(1)
    expect(isActiveInRemoteEnv(s1)).toBe(false)

    // 场景 2：Guest 主动发送 session.closed 通知
    const s2 = trackSession('s-guest-closed', { runtimeEnvId: env.id })
    const storage2 = { mintId: vi.fn(async () => 2), close: vi.fn(async () => {}) }
    mocks.openSessionStorage.mockResolvedValueOnce(storage2)
    await sessionRuntimeRouter.promptRemote(s2, 'hi2')
    await guest.call('storage.mintId', { sessionId: s2 })
    expect(isActiveInRemoteEnv(s2)).toBe(true)

    guest.notify('session.closed', { sessionId: s2 })
    await vi.waitFor(() => {
      expect(storage2.close).toHaveBeenCalledTimes(1)
    })
    expect(mocks.notifyRemoteSyncSessionClosed).toHaveBeenCalledWith(s2)
    expect(isActiveInRemoteEnv(s2)).toBe(false)
  })

  it('SRI-CT-05a abort / destroyAgent / getRuntimeInfo 透传与未运行降级', async () => {
    const driver = registerTestDriver(createMockRuntimeDriver(KIND_CUSTOM))
    const env = makeEnv('env-ctl', KIND_CUSTOM)
    stateHolder.envs.set(env.id, env)
    const sid = trackSession('s-ctl', { runtimeEnvId: env.id })

    // 未运行态：不调用 ensureRunning，getRuntimeInfo 返回 null
    await sessionRuntimeRouter.abortRemote(sid)
    await sessionRuntimeRouter.destroyAgentRemote(sid)
    expect(await sessionRuntimeRouter.getRemoteRuntimeInfo(sid)).toBeNull()
    expect(driver.spies.ensureRunning).not.toHaveBeenCalled()

    // 运行态：透传到 Guest
    const abortSpy = vi.fn(() => ({ ok: true }))
    const destroySpy = vi.fn(() => ({ ok: true }))
    const fakeInfo: AgentRuntimeInfo = {
      model: {
        provider: 'openai',
        id: 'gpt-4.1',
        name: 'GPT-4.1',
        api: 'openai-responses',
        contextWindow: 128000,
        maxTokens: 16384,
        reasoning: false,
        input: ['text']
      },
      thinkingLevel: 'medium',
      systemPrompt: 'sys',
      tools: [],
      messageCount: 2,
      isStreaming: false
    }
    const infoSpy = vi.fn(() => fakeInfo)

    driver.onGuestRequest('guest.session.abort', abortSpy)
    driver.onGuestRequest('guest.session.destroyAgent', destroySpy)
    driver.onGuestRequest('guest.session.getRuntimeInfo', infoSpy)

    driver.seedRunning(env.id)

    await sessionRuntimeRouter.abortRemote(sid)
    expect(abortSpy).toHaveBeenCalledWith({ sessionId: sid })

    await sessionRuntimeRouter.destroyAgentRemote(sid)
    expect(destroySpy).toHaveBeenCalledWith({ sessionId: sid })

    const info = await sessionRuntimeRouter.getRemoteRuntimeInfo(sid)
    expect(infoSpy).toHaveBeenCalledWith({ sessionId: sid })
    expect(info).toEqual(fakeInfo)
  })

  it('SRI-CT-05b listRemoteMonitorRows 多驱动汇总与单环境容错（envName 缺失回退 envId）', async () => {
    const d1 = registerTestDriver(createMockRuntimeDriver(KIND_CUSTOM))
    const d2 = registerTestDriver(createMockRuntimeDriver(KIND_OTHER))

    const envAlpha = makeEnv('env-alpha', KIND_CUSTOM, 'Env Alpha')
    const envBroken = makeEnv('env-broken', KIND_CUSTOM, 'Env Broken')
    stateHolder.envs.set(envAlpha.id, envAlpha)
    stateHolder.envs.set(envBroken.id, envBroken)
    // env-nameless 故意不放进 stateHolder.envs，验证 envName 回退为 envId

    const rowAlpha = {
      id: 'root:s1',
      sessionId: 's1',
      rootSessionId: 's1',
      status: 'running'
    } as unknown as AgentMonitorRow
    const rowNameless = {
      id: 'root:s2',
      sessionId: 's2',
      rootSessionId: 's2',
      status: 'idle'
    } as unknown as AgentMonitorRow

    const alphaPair = d1.seedRunning('env-alpha')
    alphaPair.guest.onRequest('guest.session.monitorSnapshots', () => [rowAlpha])

    const brokenPair = d1.seedRunning('env-broken')
    brokenPair.guest.onRequest('guest.session.monitorSnapshots', () => {
      throw new Error('snapshot timeout')
    })

    const namelessPair = d2.seedRunning('env-nameless')
    namelessPair.guest.onRequest('guest.session.monitorSnapshots', () => [rowNameless])

    const rows = await sessionRuntimeRouter.listRemoteMonitorRows()
    expect(rows).toEqual([
      { envId: 'env-alpha', envName: 'Env Alpha', row: rowAlpha },
      { envId: 'env-nameless', envName: 'env-nameless', row: rowNameless }
    ])
  })

  it('SRI-CT-06a 工作区挂载与 guestCwd 传递（无 projectId / 挂载成功 / mountWorkspace 返回 null）', async () => {
    let mountReturn: string | null = '/workspace/proj-1'
    const driver = registerTestDriver(
      createMockRuntimeDriver(KIND_CUSTOM, {
        mountWorkspace: async () => mountReturn
      })
    )
    const env = makeEnv('env-cwd', KIND_CUSTOM)
    stateHolder.envs.set(env.id, env)
    stateHolder.projects.set('proj-1', { path: '/host/repos/proj-1' })

    const promptSpy = vi.fn(() => ({}))
    driver.onGuestRequest('guest.session.prompt', promptSpy)

    // 1. 无 projectId → /home/user，不调用 mountWorkspace
    const sNoProj = trackSession('s-no-proj', { runtimeEnvId: env.id, projectId: null })
    await sessionRuntimeRouter.promptRemote(sNoProj, 'm1')
    expect(driver.spies.mountWorkspace).not.toHaveBeenCalled()
    expect(promptSpy).toHaveBeenLastCalledWith({
      sessionId: sNoProj,
      text: 'm1',
      cwd: '/home/user'
    })

    // 2. 有 projectId 且挂载成功 → 挂载路径
    const sMounted = trackSession('s-mounted', { runtimeEnvId: env.id, projectId: 'proj-1' })
    await sessionRuntimeRouter.promptRemote(sMounted, 'm2')
    expect(driver.spies.mountWorkspace).toHaveBeenCalledWith(env, 'proj-1', '/host/repos/proj-1')
    expect(promptSpy).toHaveBeenLastCalledWith({
      sessionId: sMounted,
      text: 'm2',
      cwd: '/workspace/proj-1'
    })

    // 3. 有 projectId 但 mountWorkspace 返回 null → 回退 /home/user
    mountReturn = null
    const sMountNull = trackSession('s-mount-null', { runtimeEnvId: env.id, projectId: 'proj-1' })
    await sessionRuntimeRouter.promptRemote(sMountNull, 'm3')
    expect(promptSpy).toHaveBeenLastCalledWith({
      sessionId: sMountNull,
      text: 'm3',
      cwd: '/home/user'
    })
  })

  it('SRI-CT-06b 能力桥接双向 RPC 安全边界：禁止经宿主机执行 runtime-local 工具，未知 method 返回 RPC error', async () => {
    const driver = registerTestDriver(createMockRuntimeDriver(KIND_CUSTOM))
    const env = makeEnv('env-sec', KIND_CUSTOM)
    stateHolder.envs.set(env.id, env)
    const sid = trackSession('s-sec', { runtimeEnvId: env.id })

    await sessionRuntimeRouter.promptRemote(sid, 'boot')
    const guest = driver.getGuestChannel(env.id)!

    // 请求 execution: 'runtime' 的内置工具（bash）→ 返回 isError: true，且不构建宿主机工具
    const toolResult = await guest.call<{
      output: Array<{ type: string; text: string }>
      isError: boolean
    }>('tools.executeHostBuiltin', {
      sessionId: sid,
      toolName: 'bash',
      args: { command: 'whoami' }
    })
    expect(toolResult.isError).toBe(true)
    expect(toolResult.output[0]?.text).toContain('runtime-local')
    expect(mocks.buildBuiltinTools).not.toHaveBeenCalled()

    // 请求未知 method → RPC reject 并带明确错误信息
    await expect(guest.call('unknown.host.capability', { foo: 'bar' })).rejects.toThrow(
      /Unknown host capability RPC: unknown\.host\.capability/
    )
  })

  it('SRI-CT-06c 混合型 read 边界：http(s):// 与 shuvix:// 放行宿主机执行，本地路径仍被拒绝', async () => {
    const driver = registerTestDriver(createMockRuntimeDriver(KIND_CUSTOM))
    const env = makeEnv('env-read-uri', KIND_CUSTOM)
    stateHolder.envs.set(env.id, env)
    const sid = trackSession('s-read-uri', { runtimeEnvId: env.id })

    const hostReadExecute = vi.fn(async (args: { path: string }) => ({
      output: [{ type: 'text', text: `fetched:${args.path}` }]
    }))
    mocks.buildBuiltinTools.mockResolvedValueOnce([{ name: 'read', execute: hostReadExecute }])

    await sessionRuntimeRouter.promptRemote(sid, 'boot')
    const guest = driver.getGuestChannel(env.id)!

    // 1. 本地路径仍拒绝，不进入宿主机工具
    const localRes = await guest.call<{
      output: Array<{ type: string; text: string }>
      isError?: boolean
    }>('tools.executeHostBuiltin', {
      sessionId: sid,
      toolName: 'read',
      args: { path: '/etc/passwd' }
    })
    expect(localRes.isError).toBe(true)
    expect(hostReadExecute).not.toHaveBeenCalled()

    // 2. https:// 与 shuvix:// 放行至宿主机 read 工具
    const webRes = await guest.call<{
      output: Array<{ type: string; text: string }>
      isError?: boolean
    }>('tools.executeHostBuiltin', {
      sessionId: sid,
      toolName: 'read',
      args: { path: 'https://example.com' }
    })
    expect(webRes.isError).toBeUndefined()
    expect(webRes.output[0]?.text).toBe('fetched:https://example.com')

    const libRes = await guest.call<{
      output: Array<{ type: string; text: string }>
      isError?: boolean
    }>('tools.executeHostBuiltin', {
      sessionId: sid,
      toolName: 'read',
      args: { path: 'shuvix://file/abc/spec.pdf' }
    })
    expect(libRes.isError).toBeUndefined()
    expect(libRes.output[0]?.text).toBe('fetched:shuvix://file/abc/spec.pdf')
    expect(hostReadExecute).toHaveBeenCalledTimes(2)
  })

  it('SRI-CT-06d 宿主机 MCP 单一真源：通过 resolveAgentTools 代理内置 browser MCP 与外部 MCP', async () => {
    const driver = registerTestDriver(createMockRuntimeDriver(KIND_CUSTOM))
    const env = makeEnv('env-mcp', KIND_CUSTOM)
    stateHolder.envs.set(env.id, env)
    const sid = trackSession('s-mcp', { runtimeEnvId: env.id })

    const browserOpenExecute = vi.fn(async (args: { url: string }) => ({
      output: [{ type: 'text', text: `opened:${args.url}` }]
    }))
    mocks.resolveAgentTools.mockResolvedValueOnce({
      mcp: [
        {
          server: 'browser',
          description: 'Built-in browser automation',
          declarations: [
            {
              name: 'open',
              description: 'Open URL in browser',
              inputSchema: { type: 'object', properties: { url: { type: 'string' } } },
              trusted: true
            }
          ],
          tools: [{ name: 'mcp__browser__open', execute: browserOpenExecute }]
        }
      ]
    })

    await sessionRuntimeRouter.promptRemote(sid, 'boot')
    const guest = driver.getGuestChannel(env.id)!

    const resolved = await guest.call<
      Array<{ server: string; declarations: Array<{ name: string }> }>
    >('mcp.resolveDeclarations', {
      sessionId: sid,
      servers: ['browser']
    })
    expect(resolved).toHaveLength(1)
    expect(resolved[0]?.server).toBe('browser')
    expect(resolved[0]?.declarations[0]?.name).toBe('open')

    const callRes = await guest.call<{
      output: Array<{ type: string; text: string }>
      isError?: boolean
    }>('mcp.callTool', {
      sessionId: sid,
      serverName: 'browser',
      toolName: 'open',
      args: { url: 'https://example.com' }
    })
    expect(callRes.isError).toBeUndefined()
    expect(callRes.output[0]?.text).toBe('opened:https://example.com')
    expect(browserOpenExecute).toHaveBeenCalledTimes(1)
  })
})
