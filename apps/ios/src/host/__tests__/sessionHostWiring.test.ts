/**
 * iOS 运行时内核接线单测（`sessionHostWiring.ts` / `createMobileRuntimeStack`）：
 *
 *   IOS-W01  `isNotifiable` 接线：拦截 `ephemeralSessions`（活跃 + 已退役）与
 *            `sessionCatalog` 中带 `settings.knowledgeLibrarian` 的会话；普通会话正常弹通知
 *   IOS-W02  `quietRunEnd` 接线：接入 `goalCore.quietRunEnd`，目标管理员有运行中子会话任务时
 *            `agent_end(ok)` 静默而 `agent_end(error)` 照常弹失败通知；子会话结束后恢复正常
 *   IOS-W03  `sessionAvailable` 接线：`recoverInterruptedAfterReload()` 过滤临时会话、
 *            `knowledgeLibrarian` 会话、已封存会话及不存在会话，普通可用会话正常通过过滤
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { EphemeralSessionStore, type Session } from '@shuvix/app-storage'
import type { KnowledgeLibrarianBinding } from '@shuvix/chat-protocol/knowledge'
import type { IosBackgroundNativePort } from '../iosBackground'
import type { MobileRuntimeWiringDeps, MobileRuntimeStack } from '../kernel/sessionHostWiring'

const nativeMock = vi.hoisted(() => {
  const showNotification = vi.fn<IosBackgroundNativePort['showNotification']>(async () => ({}))
  const dismissNotification = vi.fn<IosBackgroundNativePort['dismissNotification']>(
    async () => ({})
  )
  const consumeRecoveryTargets = vi.fn<IosBackgroundNativePort['consumeRecoveryTargets']>(
    async () => ({ sessionIds: [] })
  )
  const shouldAutoResume = vi.fn<IosBackgroundNativePort['shouldAutoResume']>(async () => ({
    allowed: true
  }))

  const port: IosBackgroundNativePort = {
    setKeepAlive: vi.fn(async () => ({})),
    setBusySessions: vi.fn(async () => ({})),
    requestNotificationPermission: vi.fn(async () => ({ granted: true })),
    showNotification,
    dismissNotification,
    dismissSessionNotifications: vi.fn(async () => ({})),
    consumePendingOpenSession: vi.fn(async () => ({ sessionId: null })),
    isAppActive: vi.fn(async () => ({ active: true })),
    consumeRecoveryTargets,
    shouldAutoResume,
    addListener: vi.fn(async () => ({
      remove: vi.fn(async () => undefined)
    })) as unknown as IosBackgroundNativePort['addListener']
  }

  return {
    port,
    showNotification,
    dismissNotification,
    consumeRecoveryTargets,
    shouldAutoResume,
    reset() {
      showNotification.mockClear()
      dismissNotification.mockClear()
      consumeRecoveryTargets.mockReset().mockResolvedValue({ sessionIds: [] })
      shouldAutoResume.mockReset().mockResolvedValue({ allowed: true })
    }
  }
})

vi.mock('@capacitor/core', () => ({
  Capacitor: { isNativePlatform: () => false },
  registerPlugin: () => ({})
}))

vi.mock('../iosBackground', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../iosBackground')>()
  return {
    ...actual,
    createNoopBackgroundNativePort: () => nativeMock.port
  }
})

import { createMobileRuntimeStack } from '../kernel/sessionHostWiring'

const LIBRARIAN_BINDING: KnowledgeLibrarianBinding = {
  bundle: 'kb-notes',
  baseAlias: 'notes',
  label: 'Notes',
  folderDescriptions: true
}

function makeSession(id: string, overrides: Partial<Session> = {}): Session {
  return {
    id,
    title: `Title-${id}`,
    projectId: null,
    parentId: null,
    storageKind: 'durable-sqlite-1',
    settings: {},
    createdAt: 1000,
    updatedAt: 1000,
    lastActiveAt: 1000,
    ...overrides
  }
}

function buildStack(initialSessions: Session[] = []) {
  const catalogMap = new Map<string, Session>(initialSessions.map((s) => [s.id, s]))
  const sealed = new Set<string>()
  const ephemeralSessions = new EphemeralSessionStore<Session>()
  let stackRef: MobileRuntimeStack | null = null

  const deps = {
    settings: {
      get: vi.fn(() => undefined)
    },
    registry: {
      models: {}
    },
    modelCatalog: {},
    redaction: {},
    sessionCatalog: {
      has: (id: string) => catalogMap.has(id),
      getById: (id: string) => catalogMap.get(id),
      list: () => [...catalogMap.values()],
      isSealed: (id: string) => sealed.has(id),
      updateSettings: vi.fn(async () => undefined),
      rename: vi.fn(async () => undefined)
    },
    projectService: { getById: vi.fn(() => undefined) },
    providerService: {
      listAll: vi.fn(() => []),
      listEnabled: vi.fn(() => []),
      listEnabledModels: vi.fn(() => []),
      importProviderConfigs: vi.fn()
    },
    aclService: { grantSession: vi.fn(async () => undefined) },
    mdMeta: {},
    userRegistries: {
      resolveBotContext: vi.fn(() => null),
      listHooksForEngine: vi.fn(() => []),
      resolveAgentProfile: vi.fn(() => null)
    },
    mcpRuntime: {
      listInfo: vi.fn(() => []),
      findById: vi.fn(() => undefined),
      findByName: vi.fn(() => undefined),
      findEnabled: vi.fn(() => []),
      insert: vi.fn(),
      update: vi.fn(),
      deleteById: vi.fn(),
      disconnect: vi.fn(async () => undefined),
      closeSession: vi.fn(async () => undefined),
      manager: {
        getStatus: vi.fn(() => 'disconnected'),
        getError: vi.fn(() => undefined)
      }
    },
    auxiliaryStores: {
      webSearchKeys: {
        find: vi.fn(),
        set: vi.fn(),
        delete: vi.fn()
      }
    },
    unreadAndCalendar: {
      unread: { observe: vi.fn() }
    },
    ephemeralSessions,
    sessionStorage: {
      openStorage: vi.fn(),
      storageExists: vi.fn(() => false),
      deleteStorage: vi.fn(async () => undefined)
    },
    workspace: {
      workspaceDirForSession: vi.fn(() => '/workspace'),
      executionWorkspaceDirForSession: vi.fn(() => '/workspace')
    },
    toolsAndSecurity: {
      createToolHost: vi.fn(() => ({})),
      securityFor: vi.fn(),
      iosLibrarianRemotePorts: vi.fn(() => ({
        syncFromRemote: vi.fn(async () => undefined),
        syncToRemote: vi.fn(async () => undefined)
      })),
      ensureKnowledgeRuntime: vi.fn(),
      getKnowledgeRuntime: vi.fn(() => null)
    },
    lifecycle: {
      sessionEntryCallbacks: vi.fn(() => ({})),
      pendingInputsForSession: vi.fn(() => 0),
      forkSession: vi.fn(),
      deleteSession: vi.fn()
    },
    modelResolver: {
      resolveDefaultModel: vi.fn(() => ({ provider: '', model: '' })),
      capabilitiesOf: vi.fn(() => ({})),
      policyProviderName: vi.fn((id: string) => id),
      listAvailableModels: vi.fn(() => []),
      resolveAgentConfigFor: vi.fn()
    },
    runningSessions: new Set<string>(),
    openedListeners: new Set(),
    closedListeners: new Set(),
    eventListeners: new Map(),
    isSessionInFront: vi.fn(() => false),
    getBackgroundController: () => stackRef?.backgroundController ?? null,
    emit: vi.fn(),
    emitAppEvent: vi.fn()
  } as unknown as MobileRuntimeWiringDeps

  stackRef = createMobileRuntimeStack(deps)
  return { stack: stackRef, catalogMap, sealed, ephemeralSessions }
}

const activeStacks: MobileRuntimeStack[] = []

beforeEach(() => {
  nativeMock.reset()
})

afterEach(() => {
  for (const s of activeStacks.splice(0)) {
    s.backgroundController.dispose()
  }
})

describe('sessionHostWiring —— 后台控制器与内核接线（IOS-W01..IOS-W03）', () => {
  it('IOS-W01：isNotifiable 拦截活跃/退役 ephemeralSessions 及 knowledgeLibrarian 会话；普通会话正常通知', () => {
    const libPersisted = makeSession('lib-persisted', {
      settings: { knowledgeLibrarian: LIBRARIAN_BINDING }
    })
    const normal = makeSession('normal-1')
    const { stack, ephemeralSessions } = buildStack([libPersisted, normal])
    activeStacks.push(stack)

    const ephActive = makeSession('eph-active', {
      settings: { knowledgeLibrarian: LIBRARIAN_BINDING }
    })
    ephemeralSessions.rows.set(ephActive.id, ephActive)
    ephemeralSessions.retired.add('eph-retired')

    // 活跃临时会话 → 静默
    stack.backgroundController.noteChatEvent({
      type: 'agent_end',
      sessionId: ephActive.id,
      reason: 'ok'
    })
    // 已退役临时会话 → 静默
    stack.backgroundController.noteChatEvent({
      type: 'agent_end',
      sessionId: 'eph-retired',
      reason: 'error'
    })
    // 非临时但带 settings.knowledgeLibrarian 的会话 → 静默
    stack.backgroundController.noteChatEvent({
      type: 'agent_end',
      sessionId: libPersisted.id,
      reason: 'ok'
    })
    expect(nativeMock.showNotification).not.toHaveBeenCalled()

    // 对照：普通会话正常弹出完成通知
    stack.backgroundController.noteChatEvent({
      type: 'agent_end',
      sessionId: normal.id,
      reason: 'ok'
    })
    expect(nativeMock.showNotification).toHaveBeenCalledTimes(1)
    expect(nativeMock.showNotification).toHaveBeenCalledWith(
      expect.objectContaining({
        id: `run:${normal.id}`,
        kind: 'done',
        sessionId: normal.id,
        title: normal.title
      })
    )
  })

  it('IOS-W02：quietRunEnd 接 goalCore.quietRunEnd——目标管理员有运行中子会话时 ok 静默、error 照常，任务结束后恢复', () => {
    const manager = makeSession('goal-mgr', {
      settings: { goalManagerOf: 'worker-1' }
    })
    const worker = makeSession('worker-1')
    const normal = makeSession('normal-1')
    const { stack } = buildStack([manager, worker, normal])
    activeStacks.push(stack)

    // 注册一条运行中的 sub-session 任务，使 goalCore.quietRunEnd('goal-mgr') === true
    const subTaskId = stack.taskRegistry.create({
      kind: 'sub-session',
      sessionId: manager.id,
      title: 'Drive worker',
      subject: { kind: 'sub-session', childSessionId: worker.id }
    })
    expect(stack.goalCore.quietRunEnd(manager.id)).toBe(true)

    // agent_end(ok) 保持安静
    stack.backgroundController.noteChatEvent({
      type: 'agent_end',
      sessionId: manager.id,
      reason: 'ok'
    })
    expect(nativeMock.showNotification).not.toHaveBeenCalled()

    // agent_end(error) 照常弹失败通知
    stack.backgroundController.noteChatEvent({
      type: 'agent_end',
      sessionId: manager.id,
      reason: 'error'
    })
    expect(nativeMock.showNotification).toHaveBeenCalledTimes(1)
    expect(nativeMock.showNotification).toHaveBeenLastCalledWith(
      expect.objectContaining({ id: `run:${manager.id}`, kind: 'failed', sessionId: manager.id })
    )

    // 普通会话不受影响
    stack.backgroundController.noteChatEvent({
      type: 'agent_end',
      sessionId: normal.id,
      reason: 'ok'
    })
    expect(nativeMock.showNotification).toHaveBeenCalledTimes(2)
    expect(nativeMock.showNotification).toHaveBeenLastCalledWith(
      expect.objectContaining({ id: `run:${normal.id}`, kind: 'done', sessionId: normal.id })
    )

    // 子会话任务落定后 goalCore.quietRunEnd('goal-mgr') === false → agent_end(ok) 恢复弹完成通知
    stack.taskRegistry.settle(subTaskId, { status: 'done' })
    expect(stack.goalCore.quietRunEnd(manager.id)).toBe(false)
    stack.backgroundController.noteChatEvent({
      type: 'agent_end',
      sessionId: manager.id,
      reason: 'ok'
    })
    expect(nativeMock.showNotification).toHaveBeenCalledTimes(3)
    expect(nativeMock.showNotification).toHaveBeenLastCalledWith(
      expect.objectContaining({ id: `run:${manager.id}`, kind: 'done', sessionId: manager.id })
    )
  })

  it('IOS-W03：sessionAvailable 拦截 ephemeralSessions、knowledgeLibrarian、sealed 与不存在会话，放行普通会话', async () => {
    const ephShadow = makeSession('eph-1')
    const libSession = makeSession('lib-1', {
      settings: { knowledgeLibrarian: LIBRARIAN_BINDING }
    })
    const sealedSession = makeSession('sealed-1')
    const normal = makeSession('normal-1')

    const { stack, sealed, ephemeralSessions } = buildStack([
      ephShadow,
      libSession,
      sealedSession,
      normal
    ])
    activeStacks.push(stack)

    ephemeralSessions.rows.set(ephShadow.id, ephShadow)
    sealed.add(sealedSession.id)

    nativeMock.consumeRecoveryTargets.mockResolvedValueOnce({
      sessionIds: [ephShadow.id, libSession.id, sealedSession.id, 'missing-1', normal.id]
    })
    // 在 shouldAutoResume 关卡阻断实际 openStorage，只验证 sessionAvailable 过滤结果
    nativeMock.shouldAutoResume.mockResolvedValue({ allowed: false })

    await stack.backgroundController.recoverInterruptedAfterReload()

    expect(nativeMock.shouldAutoResume).toHaveBeenCalledTimes(1)
    expect(nativeMock.shouldAutoResume).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: normal.id })
    )
  })
})
