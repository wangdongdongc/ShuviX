/**
 * SRI v2 (ShuviX Runtime Interface) Conformance Test Suite
 *
 * Covers the four conformance pillars:
 *  - A. `RuntimeDriverRegistry` contract (SRI-REG-01..08)
 *  - B. `sessionExecEnv` & `desktopPromptBlocks` contract (SRI-ENV-01..11)
 *  - C. `LocalExecDriver` live daemon contract via real `shuvix-execd` (SRI-LOC-01..07)
 *  - D. Architecture invariants (SRI-INV-01..04)
 */
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { platform, release as osRelease, tmpdir, type as osType } from 'node:os'
import { join, resolve } from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import i18next from 'i18next'
import type { PromptBlocksCtx } from '@shuvix/agent-runtime'
import { executeTool, resultText } from '@shuvix/agent-runtime/tools/testing/invokeTool'
import {
  DEFAULT_ENVIRONMENT_CAPABILITIES,
  DEFAULT_UNIKERNEL_CONFIG,
  HOST_ENVIRONMENT_ID,
  type RuntimeEnvironment,
  type RuntimeEnvironmentKind,
  type RuntimeEnvironmentStatus
} from '@shuvix/chat-protocol/runtimeEnvironment'
import type { ExecClient, SysInfo } from '@shuvix/exec-client'

const mocks = vi.hoisted(() => ({
  sessionPick: vi.fn(),
  sessionPickSettings: vi.fn(),
  sessionFindById: vi.fn(),
  projectPick: vi.fn(),
  projectFindById: vi.fn(),
  resolveProjectConfig: vi.fn()
}))

vi.mock('electron', () => ({
  app: { getVersion: () => '9.9.9', getPath: () => '/tmp/shuvix-sri-conformance' }
}))
vi.mock('../../dao/sessionDao', () => ({
  sessionDao: {
    pick: mocks.sessionPick,
    pickSettings: mocks.sessionPickSettings,
    findById: mocks.sessionFindById
  }
}))
vi.mock('../../dao/projectDao', () => ({
  projectDao: {
    pick: mocks.projectPick,
    findById: mocks.projectFindById
  }
}))
vi.mock('../../dao/providerDao', () => ({
  providerDao: { findAllEnabledModels: () => [] }
}))
vi.mock('../toolRegistry', () => ({
  getBuiltinToolEntries: () => [],
  getPlatformBuiltinToolEntries: () => [],
  registerBuiltinTool: () => {}
}))
vi.mock('../skillTool', () => ({ SkillTool: class {} }))
vi.mock('../skillService', () => ({
  skillService: { findEnabled: () => [], findModelInvocable: () => [] }
}))
vi.mock('../mcpService', () => ({ mcpService: {} }))
vi.mock('../instruction', () => ({ resolveInstructionContent: vi.fn() }))
vi.mock('../../frontend/core', () => ({ chatFrontendRegistry: {} }))
vi.mock('../wrapToolOutput', () => ({ wrapDurableTool: vi.fn() }))
vi.mock('../userInputBroker', () => ({ requestUserInputFor: vi.fn() }))
vi.mock('../sandbox', () => ({ sandboxGloballyActive: () => false }))
vi.mock('../botService', () => ({ botService: { forSession: () => null } }))
vi.mock('../../utils/toolUtils/fileTime', () => ({ recordRead: vi.fn() }))
vi.mock('../agentRuntimeAdapters', () => ({ electronEventSink: {} }))
vi.mock('../toolContext', () => ({
  getDesktopSecurityContext: vi.fn(),
  resolveProjectConfig: mocks.resolveProjectConfig,
  assertReadAllowed: async () => {},
  TOOL_ABORTED: 'Aborted'
}))
vi.mock('../knowledge', () => ({
  enabledBaseChoices: () => [],
  builtinManualDir: () => null
}))
vi.mock('../../agents/AgentTool', () => ({ createAgentTool: vi.fn() }))
vi.mock('../../i18n', () => ({ t: (k: string) => k }))
vi.mock('../../logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() })
}))

import {
  RuntimeDriverRegistry,
  runtimeDriverRegistry,
  type RuntimeEnvironmentDriver,
  type RuntimeStatusListener
} from '../runtimeEnv/driver'
import { runtimeEnvStore } from '../runtimeEnv'
import {
  expectedRemoteWorkspaceCwd,
  isMissingRuntimeEnv,
  resolveSessionExecEnv,
  sessionRuntimeEnvId
} from '../sessionExecEnv'
import { sessionRecords } from '../sessionRecords'
import { resolveHostExecdPath } from '../../utils/execd/execdBinary'
import {
  getLocalExecClient,
  localExecManager,
  stopLocalExecClient
} from '../../utils/execd/localExecDriver'
import { nodeFileSystemPort } from '../../utils/toolUtils/nodeFileSystemPort'
/* eslint-disable boundaries/dependencies -- SRI v2 契约一致性测试需跨层验证提示词块与工具 */
import { desktopPromptBlocks } from '../../agents/agentHost'
import { GrepTool } from '../../tools/grep'
/* eslint-enable boundaries/dependencies */

// ─── Helpers ────────────────────────────────────────────────────────────────

function makeEnv(
  overrides: Partial<RuntimeEnvironment> & { id: string; kind: RuntimeEnvironmentKind }
): RuntimeEnvironment {
  return {
    name: overrides.id,
    builtin: overrides.kind === 'host',
    capabilities: { ...DEFAULT_ENVIRONMENT_CAPABILITIES },
    ...(overrides.kind === 'unikernel' ? { config: { ...DEFAULT_UNIKERNEL_CONFIG } } : {}),
    createdAt: 1,
    updatedAt: 1,
    ...overrides
  }
}

function makeSysInfo(overrides: Partial<SysInfo> = {}): SysInfo {
  return {
    protocol: 1,
    version: '0.1.0',
    os: 'linux',
    arch: 'arm64',
    shell: '/bin/sh',
    home_dir: '/home/user',
    temp_dir: '/tmp',
    pid: 1234,
    max_frame_bytes: 16 * 1024 * 1024,
    capabilities: ['fs', 'exec', 'pty'],
    ...overrides
  }
}

interface FakeDriverHandle {
  driver: RuntimeEnvironmentDriver
  emitStatus: (status: RuntimeEnvironmentStatus) => void
  listenerCount: () => number
  ensureClient: ReturnType<typeof vi.fn>
  getClient: ReturnType<typeof vi.fn>
  runningEnvIds: ReturnType<typeof vi.fn>
  mountWorkspace: ReturnType<typeof vi.fn>
  unmountWorkspace: ReturnType<typeof vi.fn>
  stop: ReturnType<typeof vi.fn>
  stopAll: ReturnType<typeof vi.fn>
  getStatus: ReturnType<typeof vi.fn>
}

function createFakeDriver(
  kind: RuntimeEnvironmentKind,
  overrides: Partial<{
    ensureClient: RuntimeEnvironmentDriver['ensureClient']
    getClient: RuntimeEnvironmentDriver['getClient']
    runningEnvIds: RuntimeEnvironmentDriver['runningEnvIds']
    mountWorkspace: RuntimeEnvironmentDriver['mountWorkspace']
    unmountWorkspace: RuntimeEnvironmentDriver['unmountWorkspace']
    stop: RuntimeEnvironmentDriver['stop']
    stopAll: RuntimeEnvironmentDriver['stopAll']
    getStatus: RuntimeEnvironmentDriver['getStatus']
  }> = {}
): FakeDriverHandle {
  const listeners = new Set<RuntimeStatusListener>()
  const ensureClient = vi.fn(
    overrides.ensureClient ?? (async () => ({ info: makeSysInfo() }) as unknown as ExecClient)
  )
  const getClient = vi.fn(overrides.getClient ?? (() => undefined))
  const runningEnvIds = vi.fn(overrides.runningEnvIds ?? (() => []))
  const mountWorkspace = vi.fn(overrides.mountWorkspace ?? (async () => null))
  const unmountWorkspace = vi.fn(overrides.unmountWorkspace ?? (async () => undefined))
  const stop = vi.fn(overrides.stop ?? (async () => undefined))
  const stopAll = vi.fn(overrides.stopAll ?? (async () => undefined))
  const getStatus = vi.fn(
    overrides.getStatus ??
      ((envId: string): RuntimeEnvironmentStatus => ({
        envId,
        phase: 'stopped',
        readiness: 'ready',
        mountedProjects: []
      }))
  )

  const driver: RuntimeEnvironmentDriver = {
    kind,
    ensureClient,
    getClient,
    runningEnvIds,
    mountWorkspace,
    unmountWorkspace,
    stop,
    stopAll,
    getStatus,
    onStatusChange(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    }
  }

  return {
    driver,
    emitStatus: (status) => {
      for (const fn of [...listeners]) fn(status)
    },
    listenerCount: () => listeners.size,
    ensureClient,
    getClient,
    runningEnvIds,
    mountWorkspace,
    unmountWorkspace,
    stop,
    stopAll,
    getStatus
  }
}

function lineOf(environment: string, label: string): string | undefined {
  const head = `- ${label}: `
  const line = environment.split('\n').find((entry) => entry.startsWith(head))
  return line?.slice(head.length)
}

const HAS_EXECD = (() => {
  try {
    return existsSync(resolveHostExecdPath())
  } catch {
    return false
  }
})()

beforeAll(async () => {
  if (!i18next.isInitialized) {
    await i18next.init({ lng: 'en', resources: {}, showSupportNotice: false })
  }
})

beforeEach(() => {
  mocks.sessionPick.mockReset()
  mocks.sessionPickSettings.mockReset()
  mocks.sessionFindById.mockReset()
  mocks.projectPick.mockReset()
  mocks.projectFindById.mockReset()
  mocks.resolveProjectConfig.mockReset()
  mocks.sessionPickSettings.mockReturnValue({})
})

afterEach(() => {
  vi.restoreAllMocks()
})

// ═════════════════════════════════════════════════════════════════════════════
// Section A: RuntimeDriverRegistry contract
// ═════════════════════════════════════════════════════════════════════════════

describe('A. RuntimeDriverRegistry contract (SRI-REG-01..08)', () => {
  it('SRI-REG-01 register / get / listKinds / unregister on isolated RuntimeDriverRegistry', () => {
    const reg = new RuntimeDriverRegistry()
    expect(reg.listKinds()).toEqual([])
    expect(reg.get('unikernel')).toBeUndefined()

    const uk = createFakeDriver('unikernel')
    const unreg = reg.register(uk.driver)

    expect(reg.get('unikernel')).toBe(uk.driver)
    expect(reg.listKinds()).toEqual(['unikernel'])
    expect(uk.listenerCount()).toBe(1)

    unreg()
    expect(reg.get('unikernel')).toBeUndefined()
    expect(reg.listKinds()).toEqual([])
    expect(uk.listenerCount()).toBe(0)

    // Calling unregister again is a safe no-op
    expect(() => unreg()).not.toThrow()
    expect(reg.listKinds()).toEqual([])
  })

  it('SRI-REG-02 re-registering same kind replaces driver, detaches old listener, and old unregister does not remove new driver', () => {
    const reg = new RuntimeDriverRegistry()
    const driverA = createFakeDriver('unikernel')
    const driverB = createFakeDriver('unikernel')
    const received: RuntimeEnvironmentStatus[] = []
    reg.onStatusChange((s) => received.push(s))

    const unregisterA = reg.register(driverA.driver)
    expect(driverA.listenerCount()).toBe(1)

    const unregisterB = reg.register(driverB.driver)
    expect(reg.get('unikernel')).toBe(driverB.driver)
    expect(reg.listKinds()).toEqual(['unikernel'])
    expect(driverA.listenerCount()).toBe(0)
    expect(driverB.listenerCount()).toBe(1)

    // Old driver emissions are no longer forwarded
    driverA.emitStatus({ envId: 'env-a', phase: 'running', mountedProjects: [] })
    expect(received).toEqual([])

    // New driver emissions are forwarded
    const statusB1: RuntimeEnvironmentStatus = {
      envId: 'env-b',
      phase: 'booting',
      mountedProjects: []
    }
    driverB.emitStatus(statusB1)
    expect(received).toEqual([statusB1])

    // Calling old unregisterA must NOT remove driverB or detach driverB's listener
    unregisterA()
    expect(reg.get('unikernel')).toBe(driverB.driver)
    expect(driverB.listenerCount()).toBe(1)

    const statusB2: RuntimeEnvironmentStatus = {
      envId: 'env-b',
      phase: 'running',
      mountedProjects: ['proj-1']
    }
    driverB.emitStatus(statusB2)
    expect(received).toEqual([statusB1, statusB2])

    unregisterB()
    expect(reg.get('unikernel')).toBeUndefined()
    expect(driverB.listenerCount()).toBe(0)
  })

  it('SRI-REG-03 unknown/unregistered kind returns undefined from get and structured error status from getStatusForEnv without throwing', () => {
    const reg = new RuntimeDriverRegistry()
    const dockerKind = 'docker' as RuntimeEnvironmentKind
    expect(reg.get(dockerKind)).toBeUndefined()
    expect(reg.get('unikernel')).toBeUndefined()

    const dockerEnv = makeEnv({ id: 'env-docker-1', kind: dockerKind })
    const status = reg.getStatusForEnv(dockerEnv)

    expect(status).toMatchObject({
      envId: 'env-docker-1',
      phase: 'error',
      readiness: 'error',
      mountedProjects: []
    })
    expect(status.error).toBeDefined()
    expect(status.error).toContain('docker')
  })

  it('SRI-REG-04 getStatusForEnv / listStatuses across host, registered driver, unregistered kind, and empty array', () => {
    const reg = new RuntimeDriverRegistry()
    const uk = createFakeDriver('unikernel', {
      getStatus: (envId) => ({
        envId,
        phase: 'running',
        readiness: 'ready',
        mountedProjects: ['proj-a']
      })
    })
    reg.register(uk.driver)

    const hostEnv = makeEnv({ id: HOST_ENVIRONMENT_ID, kind: 'host' })
    const ukEnv = makeEnv({ id: 'uk-1', kind: 'unikernel' })
    const sshEnv = makeEnv({ id: 'ssh-1', kind: 'ssh' as RuntimeEnvironmentKind })

    expect(reg.getStatusForEnv(hostEnv)).toEqual({
      envId: HOST_ENVIRONMENT_ID,
      phase: 'running',
      readiness: 'ready',
      mountedProjects: []
    })
    expect(reg.getStatusForEnv(ukEnv)).toEqual({
      envId: 'uk-1',
      phase: 'running',
      readiness: 'ready',
      mountedProjects: ['proj-a']
    })
    expect(reg.getStatusForEnv(sshEnv)).toMatchObject({
      envId: 'ssh-1',
      phase: 'error',
      readiness: 'error',
      mountedProjects: []
    })
    expect(reg.getStatusForEnv(sshEnv).error).toContain('ssh')

    const map = reg.listStatuses([hostEnv, ukEnv, sshEnv])
    expect(Object.keys(map)).toEqual([HOST_ENVIRONMENT_ID, 'uk-1', 'ssh-1'])
    expect(map[HOST_ENVIRONMENT_ID]).toEqual({
      envId: HOST_ENVIRONMENT_ID,
      phase: 'running',
      readiness: 'ready',
      mountedProjects: []
    })
    expect(map['uk-1']).toEqual({
      envId: 'uk-1',
      phase: 'running',
      readiness: 'ready',
      mountedProjects: ['proj-a']
    })
    expect(map['ssh-1'].phase).toBe('error')
    expect(map['ssh-1'].error).toContain('ssh')

    expect(reg.listStatuses([])).toEqual({})
  })

  it('SRI-REG-05 onStatusChange fans out across multiple drivers & subscribers (before/after register) and supports individual unsubscribe', () => {
    const reg = new RuntimeDriverRegistry()
    const eventsBefore: RuntimeEnvironmentStatus[] = []
    const eventsAfter: RuntimeEnvironmentStatus[] = []

    const unsubBefore = reg.onStatusChange((s) => eventsBefore.push(s))

    const d1 = createFakeDriver('unikernel')
    const d2 = createFakeDriver('docker' as RuntimeEnvironmentKind)
    reg.register(d1.driver)
    reg.register(d2.driver)

    const unsubAfter = reg.onStatusChange((s) => eventsAfter.push(s))

    const s1: RuntimeEnvironmentStatus = { envId: 'uk-1', phase: 'booting', mountedProjects: [] }
    const s2: RuntimeEnvironmentStatus = { envId: 'dk-1', phase: 'running', mountedProjects: ['p'] }
    d1.emitStatus(s1)
    d2.emitStatus(s2)

    expect(eventsBefore).toEqual([s1, s2])
    expect(eventsAfter).toEqual([s1, s2])

    unsubBefore()
    const s3: RuntimeEnvironmentStatus = { envId: 'uk-1', phase: 'running', mountedProjects: [] }
    d1.emitStatus(s3)

    expect(eventsBefore).toEqual([s1, s2])
    expect(eventsAfter).toEqual([s1, s2, s3])

    unsubAfter()
    const s4: RuntimeEnvironmentStatus = { envId: 'dk-1', phase: 'stopped', mountedProjects: [] }
    d2.emitStatus(s4)

    expect(eventsBefore).toEqual([s1, s2])
    expect(eventsAfter).toEqual([s1, s2, s3])
  })

  it('SRI-REG-06 subscriber exception isolation', () => {
    const reg = new RuntimeDriverRegistry()
    const uk = createFakeDriver('unikernel')
    reg.register(uk.driver)

    const receivedA: RuntimeEnvironmentStatus[] = []
    const receivedB: RuntimeEnvironmentStatus[] = []

    reg.onStatusChange(() => {
      throw new Error('subscriber 1 exploded')
    })
    reg.onStatusChange((s) => receivedA.push(s))
    reg.onStatusChange(() => {
      throw 'non-error throw'
    })
    reg.onStatusChange((s) => receivedB.push(s))

    const status: RuntimeEnvironmentStatus = {
      envId: 'uk-1',
      phase: 'running',
      mountedProjects: []
    }
    expect(() => uk.emitStatus(status)).not.toThrow()
    expect(receivedA).toEqual([status])
    expect(receivedB).toEqual([status])
  })

  it('SRI-REG-07 stopAll() calls all drivers and isolates individual driver rejections', async () => {
    const reg = new RuntimeDriverRegistry()
    const d1 = createFakeDriver('unikernel', {
      stopAll: async () => {
        throw new Error('d1 stopAll failed')
      }
    })
    const d2 = createFakeDriver('docker' as RuntimeEnvironmentKind, {
      stopAll: async () => undefined
    })
    reg.register(d1.driver)
    reg.register(d2.driver)

    await expect(reg.stopAll()).resolves.toBeUndefined()
    expect(d1.stopAll).toHaveBeenCalledTimes(1)
    expect(d2.stopAll).toHaveBeenCalledTimes(1)
  })

  it('SRI-REG-08 stop(envId) routes to running driver(s) for that envId and is a safe no-op when not running', async () => {
    const reg = new RuntimeDriverRegistry()
    const d1 = createFakeDriver('unikernel', {
      runningEnvIds: () => ['env-a', 'env-shared'],
      stop: async (id) => {
        if (id === 'env-shared') throw new Error('d1 stop error')
      }
    })
    const d2 = createFakeDriver('docker' as RuntimeEnvironmentKind, {
      runningEnvIds: () => ['env-b', 'env-shared'],
      stop: async () => undefined
    })
    reg.register(d1.driver)
    reg.register(d2.driver)

    await reg.stop('env-a')
    expect(d1.stop).toHaveBeenCalledTimes(1)
    expect(d1.stop).toHaveBeenCalledWith('env-a')
    expect(d2.stop).not.toHaveBeenCalled()

    // Non-running envId is a safe no-op
    await expect(reg.stop('env-not-running')).resolves.toBeUndefined()
    expect(d1.stop).toHaveBeenCalledTimes(1)
    expect(d2.stop).not.toHaveBeenCalled()

    // Error isolation when stopping across matching drivers
    await expect(reg.stop('env-shared')).resolves.toBeUndefined()
    expect(d1.stop).toHaveBeenCalledWith('env-shared')
    expect(d2.stop).toHaveBeenCalledWith('env-shared')
  })
})

// ═════════════════════════════════════════════════════════════════════════════
// Section B: sessionExecEnv contract
// ═════════════════════════════════════════════════════════════════════════════

describe('B. sessionExecEnv contract (SRI-ENV-01..11)', () => {
  it('SRI-ENV-01 sessionRuntimeEnvId defaults & trimming across missing, empty, whitespace, nonexistent, throwing, and valid trimmed ids', () => {
    // Missing field
    mocks.sessionPickSettings.mockReturnValueOnce({})
    expect(sessionRuntimeEnvId('s-missing')).toBe(HOST_ENVIRONMENT_ID)

    // Empty string
    mocks.sessionPickSettings.mockReturnValueOnce({ runtimeEnvId: '' })
    expect(sessionRuntimeEnvId('s-empty')).toBe(HOST_ENVIRONMENT_ID)

    // Whitespace only
    mocks.sessionPickSettings.mockReturnValueOnce({ runtimeEnvId: '   \t\n ' })
    expect(sessionRuntimeEnvId('s-ws')).toBe(HOST_ENVIRONMENT_ID)

    // Nonexistent session
    mocks.sessionPickSettings.mockReturnValueOnce(undefined)
    expect(sessionRuntimeEnvId('s-none')).toBe(HOST_ENVIRONMENT_ID)

    // Throwing pickSettings
    vi.spyOn(sessionRecords, 'pickSettings').mockImplementationOnce(() => {
      throw new Error('sqlite unavailable')
    })
    expect(sessionRuntimeEnvId('s-throw')).toBe(HOST_ENVIRONMENT_ID)

    // Valid trimmed id
    mocks.sessionPickSettings.mockReturnValueOnce({ runtimeEnvId: '  uk-env-42  ' })
    expect(sessionRuntimeEnvId('s-valid')).toBe('uk-env-42')
  })

  it('SRI-ENV-02 isMissingRuntimeEnv(sessionId) for host, existing remote env, and deleted remote env', () => {
    const ukEnv = makeEnv({ id: 'uk-existing', kind: 'unikernel' })
    const storeSpy = vi
      .spyOn(runtimeEnvStore, 'get')
      .mockImplementation((id) => (id === 'uk-existing' ? ukEnv : undefined))

    // Host session -> false (never queries store)
    mocks.sessionPickSettings.mockReturnValueOnce({})
    expect(isMissingRuntimeEnv('s-host')).toBe(false)
    expect(storeSpy).not.toHaveBeenCalled()

    // Existing remote env -> false
    mocks.sessionPickSettings.mockReturnValueOnce({ runtimeEnvId: 'uk-existing' })
    expect(isMissingRuntimeEnv('s-existing')).toBe(false)
    expect(storeSpy).toHaveBeenCalledWith('uk-existing')

    // Deleted remote env -> true
    mocks.sessionPickSettings.mockReturnValueOnce({ runtimeEnvId: 'uk-deleted' })
    expect(isMissingRuntimeEnv('s-deleted')).toBe(true)
    expect(storeSpy).toHaveBeenCalledWith('uk-deleted')
  })

  it('SRI-ENV-03 resolveSessionExecEnv for host session uses getLocalExecClient, returns isRemote: false, remoteCwd: undefined, identity mapHostPath, never calls remote drivers', async () => {
    const hostInfo = makeSysInfo({ os: 'darwin', arch: 'arm64', shell: '/bin/zsh' })
    const fakeLocalClient = { info: hostInfo } as unknown as ExecClient
    const localSpy = vi.spyOn(localExecManager, 'getClient').mockResolvedValue(fakeLocalClient)
    const registryGetSpy = vi.spyOn(runtimeDriverRegistry, 'get')

    mocks.sessionPickSettings.mockReturnValue({ runtimeEnvId: HOST_ENVIRONMENT_ID })

    const resolved = await resolveSessionExecEnv('sess-host')

    expect(resolved.envId).toBe(HOST_ENVIRONMENT_ID)
    expect(resolved.isRemote).toBe(false)
    expect(resolved.remoteCwd).toBeUndefined()
    expect(resolved.client).toBe(fakeLocalClient)
    expect(resolved.sysInfo).toBe(hostInfo)
    expect(resolved.mapHostPath('/Users/me/proj/file.ts')).toBe('/Users/me/proj/file.ts')
    expect(localSpy).toHaveBeenCalledTimes(1)
    expect(registryGetSpy).not.toHaveBeenCalled()
  })

  it('SRI-ENV-04 resolveSessionExecEnv for remote session with project calls ensureClient + mountWorkspace and returns remote workspace & sysInfo', async () => {
    const ukEnv = makeEnv({ id: 'uk-1', kind: 'unikernel' })
    const remoteInfo = makeSysInfo({
      os: 'linux',
      arch: 'arm64',
      shell: '/bin/sh',
      home_dir: '/home/alpine'
    })
    const fakeRemoteClient = { info: remoteInfo } as unknown as ExecClient
    const fakeDriver = createFakeDriver('unikernel', {
      ensureClient: async () => fakeRemoteClient,
      mountWorkspace: async (_env, projectId) => `/workspace/${projectId}`
    })

    const localSpy = vi.spyOn(localExecManager, 'getClient')
    vi.spyOn(runtimeEnvStore, 'get').mockReturnValue(ukEnv)
    vi.spyOn(runtimeDriverRegistry, 'get').mockReturnValue(fakeDriver.driver)

    mocks.sessionPickSettings.mockReturnValue({ runtimeEnvId: 'uk-1' })
    mocks.sessionFindById.mockReturnValue({
      id: 'sess-remote',
      projectId: 'proj-42',
      settings: { runtimeEnvId: 'uk-1' }
    })
    mocks.projectFindById.mockReturnValue({
      id: 'proj-42',
      path: '/Users/me/proj-42'
    })

    const resolved = await resolveSessionExecEnv('sess-remote')

    expect(fakeDriver.ensureClient).toHaveBeenCalledWith(ukEnv)
    expect(fakeDriver.mountWorkspace).toHaveBeenCalledWith(ukEnv, 'proj-42', '/Users/me/proj-42')
    expect(localSpy).not.toHaveBeenCalled()
    expect(resolved.envId).toBe('uk-1')
    expect(resolved.isRemote).toBe(true)
    expect(resolved.remoteCwd).toBe('/workspace/proj-42')
    expect(resolved.client).toBe(fakeRemoteClient)
    expect(resolved.sysInfo).toBe(remoteInfo)
    expect(expectedRemoteWorkspaceCwd('sess-remote')).toBe('/workspace/proj-42')
  })

  it('SRI-ENV-05 resolveSessionExecEnv for remote session without project or when mountWorkspace returns null falls back to client.info.home_dir or /home/user', async () => {
    const ukEnv = makeEnv({ id: 'uk-home', kind: 'unikernel' })
    vi.spyOn(runtimeEnvStore, 'get').mockReturnValue(ukEnv)
    mocks.sessionPickSettings.mockReturnValue({ runtimeEnvId: 'uk-home' })

    // 1) No project -> falls back to client.info.home_dir
    const clientWithHome = {
      info: makeSysInfo({ home_dir: '/root' })
    } as unknown as ExecClient
    const driver1 = createFakeDriver('unikernel', {
      ensureClient: async () => clientWithHome,
      mountWorkspace: async () => '/workspace/should-not-be-called'
    })
    vi.spyOn(runtimeDriverRegistry, 'get').mockReturnValue(driver1.driver)
    mocks.sessionFindById.mockReturnValue({
      id: 'sess-no-proj',
      projectId: null,
      settings: { runtimeEnvId: 'uk-home' }
    })

    const r1 = await resolveSessionExecEnv('sess-no-proj')
    expect(r1.isRemote).toBe(true)
    expect(r1.remoteCwd).toBe('/root')
    expect(driver1.mountWorkspace).not.toHaveBeenCalled()
    expect(expectedRemoteWorkspaceCwd('sess-no-proj')).toBe('/home/user')

    // 2) Project exists but mountWorkspace returns null -> falls back to client.info.home_dir
    const clientAlpine = {
      info: makeSysInfo({ home_dir: '/home/alpine' })
    } as unknown as ExecClient
    const driver2 = createFakeDriver('unikernel', {
      ensureClient: async () => clientAlpine,
      mountWorkspace: async () => null
    })
    vi.spyOn(runtimeDriverRegistry, 'get').mockReturnValue(driver2.driver)
    mocks.sessionFindById.mockReturnValue({
      id: 'sess-null-mount',
      projectId: 'proj-1',
      settings: { runtimeEnvId: 'uk-home' }
    })
    mocks.projectFindById.mockReturnValue({ id: 'proj-1', path: '/Users/me/proj-1' })

    const r2 = await resolveSessionExecEnv('sess-null-mount')
    expect(driver2.mountWorkspace).toHaveBeenCalledWith(ukEnv, 'proj-1', '/Users/me/proj-1')
    expect(r2.remoteCwd).toBe('/home/alpine')

    // 3) No project AND client.info is null -> falls back to '/home/user'
    const clientNullInfo = { info: null } as unknown as ExecClient
    const driver3 = createFakeDriver('unikernel', {
      ensureClient: async () => clientNullInfo
    })
    vi.spyOn(runtimeDriverRegistry, 'get').mockReturnValue(driver3.driver)
    mocks.sessionFindById.mockReturnValue({
      id: 'sess-no-info',
      projectId: null,
      settings: { runtimeEnvId: 'uk-home' }
    })

    const r3 = await resolveSessionExecEnv('sess-no-info')
    expect(r3.remoteCwd).toBe('/home/user')
    expect(r3.sysInfo).toBeNull()
  })

  it('SRI-ENV-06 fail-closed when bound environment was deleted (rejects mentioning envId, never calls getLocalExecClient)', async () => {
    const localSpy = vi.spyOn(localExecManager, 'getClient')
    vi.spyOn(runtimeEnvStore, 'get').mockReturnValue(undefined)
    mocks.sessionPickSettings.mockReturnValue({ runtimeEnvId: 'uk-deleted-99' })

    await expect(resolveSessionExecEnv('sess-deleted')).rejects.toThrow(/uk-deleted-99/)
    expect(localSpy).not.toHaveBeenCalled()
  })

  it('SRI-ENV-07 fail-closed when bound environment kind has no registered driver (rejects mentioning env.kind, never calls getLocalExecClient)', async () => {
    const localSpy = vi.spyOn(localExecManager, 'getClient')
    const unknownKind = 'docker' as RuntimeEnvironmentKind
    vi.spyOn(runtimeEnvStore, 'get').mockReturnValue(makeEnv({ id: 'env-dk-1', kind: unknownKind }))
    vi.spyOn(runtimeDriverRegistry, 'get').mockReturnValue(undefined)
    mocks.sessionPickSettings.mockReturnValue({ runtimeEnvId: 'env-dk-1' })

    await expect(resolveSessionExecEnv('sess-no-driver')).rejects.toThrow(/docker/)
    expect(localSpy).not.toHaveBeenCalled()
  })

  it('SRI-ENV-08 propagates driver.ensureClient rejection without falling back to getLocalExecClient', async () => {
    const localSpy = vi.spyOn(localExecManager, 'getClient')
    const ukEnv = makeEnv({ id: 'uk-boom', kind: 'unikernel' })
    const driver = createFakeDriver('unikernel', {
      ensureClient: async () => {
        throw new Error('unikernel boot failed: OOM')
      }
    })
    vi.spyOn(runtimeEnvStore, 'get').mockReturnValue(ukEnv)
    vi.spyOn(runtimeDriverRegistry, 'get').mockReturnValue(driver.driver)
    mocks.sessionPickSettings.mockReturnValue({ runtimeEnvId: 'uk-boom' })

    await expect(resolveSessionExecEnv('sess-boom')).rejects.toThrow('unikernel boot failed: OOM')
    expect(localSpy).not.toHaveBeenCalled()
  })

  it('SRI-ENV-09 mapHostPath boundary mapping across host, mounted workspace, Windows separators, prefix collision, .. traversal, and unmounted remote', async () => {
    // 1) Host session: identity
    const hostClient = { info: makeSysInfo({ os: 'darwin' }) } as unknown as ExecClient
    vi.spyOn(localExecManager, 'getClient').mockResolvedValue(hostClient)
    mocks.sessionPickSettings.mockReturnValue({ runtimeEnvId: HOST_ENVIRONMENT_ID })
    const hostEnv = await resolveSessionExecEnv('sess-map-host')
    expect(hostEnv.mapHostPath('/Users/me/proj')).toBe('/Users/me/proj')
    expect(hostEnv.mapHostPath('/Users/me/proj/a/b.ts')).toBe('/Users/me/proj/a/b.ts')

    // 2) Mounted remote workspace
    const ukEnv = makeEnv({ id: 'uk-map', kind: 'unikernel' })
    const remoteClient = { info: makeSysInfo() } as unknown as ExecClient
    const mountedDriver = createFakeDriver('unikernel', {
      ensureClient: async () => remoteClient,
      mountWorkspace: async () => '/workspace/proj-1'
    })
    vi.spyOn(runtimeEnvStore, 'get').mockReturnValue(ukEnv)
    vi.spyOn(runtimeDriverRegistry, 'get').mockReturnValue(mountedDriver.driver)
    mocks.sessionPickSettings.mockReturnValue({ runtimeEnvId: 'uk-map' })
    mocks.sessionFindById.mockReturnValue({
      id: 'sess-map-mounted',
      projectId: 'proj-1',
      settings: { runtimeEnvId: 'uk-map' }
    })
    mocks.projectFindById.mockReturnValue({ id: 'proj-1', path: '/Users/me/proj' })

    const mountedEnv = await resolveSessionExecEnv('sess-map-mounted')
    // Exact root
    expect(mountedEnv.mapHostPath('/Users/me/proj')).toBe('/workspace/proj-1')
    // Nested POSIX path
    expect(mountedEnv.mapHostPath('/Users/me/proj/src/index.ts')).toBe(
      '/workspace/proj-1/src/index.ts'
    )
    // Windows backslashes inside mounted root normalized to POSIX '/'
    expect(mountedEnv.mapHostPath('/Users/me/proj/src\\nested\\file.ts')).toBe(
      '/workspace/proj-1/src/nested/file.ts'
    )
    // Prefix collision blocked (returned unchanged)
    expect(mountedEnv.mapHostPath('/Users/me/proj-other/secret.txt')).toBe(
      '/Users/me/proj-other/secret.txt'
    )
    // '..' traversal blocked (returned unchanged)
    expect(mountedEnv.mapHostPath('/Users/me/proj/../outside.txt')).toBe(
      '/Users/me/proj/../outside.txt'
    )
    // Parent directory itself blocked
    expect(mountedEnv.mapHostPath('/Users/me')).toBe('/Users/me')

    // 3) Unmounted remote workspace -> identity
    const unmountedDriver = createFakeDriver('unikernel', {
      ensureClient: async () => remoteClient,
      mountWorkspace: async () => null
    })
    vi.spyOn(runtimeDriverRegistry, 'get').mockReturnValue(unmountedDriver.driver)

    const unmountedEnv = await resolveSessionExecEnv('sess-map-mounted')
    expect(unmountedEnv.mapHostPath('/Users/me/proj/src/index.ts')).toBe(
      '/Users/me/proj/src/index.ts'
    )
  })

  it('SRI-ENV-10 desktopPromptBlocks renders remote remoteCwd / sysInfo for remote sessions and host metadata for local sessions', async () => {
    const ukEnv = makeEnv({ id: 'uk-prompt', kind: 'unikernel' })
    const remoteInfo = makeSysInfo({
      os: 'linux',
      arch: 'arm64',
      shell: '/bin/ash',
      home_dir: '/root'
    })
    const remoteClient = { info: remoteInfo } as unknown as ExecClient
    const fakeDriver = createFakeDriver('unikernel', {
      ensureClient: async () => remoteClient,
      mountWorkspace: async () => '/workspace/proj-prompt'
    })
    vi.spyOn(runtimeEnvStore, 'get').mockReturnValue(ukEnv)
    vi.spyOn(runtimeDriverRegistry, 'get').mockReturnValue(fakeDriver.driver)

    // Remote session
    mocks.sessionPickSettings.mockImplementation((id: string) =>
      id === 'sess-prompt-remote' ? { runtimeEnvId: 'uk-prompt' } : {}
    )
    mocks.sessionFindById.mockReturnValue({
      id: 'sess-prompt-remote',
      projectId: 'proj-prompt',
      settings: { runtimeEnvId: 'uk-prompt' }
    })
    mocks.projectFindById.mockReturnValue({
      id: 'proj-prompt',
      path: '/Users/me/host-project'
    })
    mocks.resolveProjectConfig.mockReturnValue({
      workingDirectory: '/Users/me/host-project',
      referenceDirs: []
    })

    const remoteCtx: PromptBlocksCtx = {
      kind: 'root',
      sessionId: 'sess-prompt-remote',
      cwd: '/Users/me/host-project',
      toolNames: ['read', 'bash']
    }
    const remoteBlocks = await desktopPromptBlocks(remoteCtx)
    const remoteEnvText = remoteBlocks.environment ?? ''

    expect(lineOf(remoteEnvText, 'Working directory')).toBe('/workspace/proj-prompt')
    expect(lineOf(remoteEnvText, 'Platform')).toBe('linux')
    expect(lineOf(remoteEnvText, 'Shell')).toBe('/bin/ash')
    expect(lineOf(remoteEnvText, 'OS')).toBe('linux (arm64)')
    expect(lineOf(remoteEnvText, 'Git repository')).toBeUndefined()

    // Local (host) session
    const hostCtx: PromptBlocksCtx = {
      kind: 'root',
      sessionId: 'sess-prompt-host',
      cwd: '/Users/me/local-project',
      toolNames: ['read', 'bash']
    }
    const hostBlocks = await desktopPromptBlocks(hostCtx)
    const hostEnvText = hostBlocks.environment ?? ''

    expect(lineOf(hostEnvText, 'Working directory')).toBe('/Users/me/local-project')
    expect(lineOf(hostEnvText, 'Platform')).toBe(platform())
    expect(lineOf(hostEnvText, 'OS')).toBe(`${osType()} ${osRelease()}`)
  })

  it('SRI-ENV-11 bot session with projectId: null and settings.workProject still mounts the project workspace remotely', async () => {
    const ukEnv = makeEnv({ id: 'uk-bot', kind: 'unikernel' })
    const remoteClient = { info: makeSysInfo() } as unknown as ExecClient
    const fakeDriver = createFakeDriver('unikernel', {
      ensureClient: async () => remoteClient,
      mountWorkspace: async (_env, projectId) => `/workspace/${projectId}`
    })

    vi.spyOn(runtimeEnvStore, 'get').mockReturnValue(ukEnv)
    vi.spyOn(runtimeDriverRegistry, 'get').mockReturnValue(fakeDriver.driver)

    mocks.sessionPickSettings.mockReturnValue({ runtimeEnvId: 'uk-bot' })
    mocks.sessionFindById.mockReturnValue({
      id: 'sess-bot-1',
      projectId: null,
      settings: {
        runtimeEnvId: 'uk-bot',
        bot: 'assistant-bot',
        workProject: 'proj-bot-work'
      }
    })
    mocks.projectFindById.mockReturnValue({
      id: 'proj-bot-work',
      path: '/Users/me/bot-workspace'
    })

    const resolved = await resolveSessionExecEnv('sess-bot-1')

    expect(fakeDriver.mountWorkspace).toHaveBeenCalledWith(
      ukEnv,
      'proj-bot-work',
      '/Users/me/bot-workspace'
    )
    expect(resolved.isRemote).toBe(true)
    expect(resolved.remoteCwd).toBe('/workspace/proj-bot-work')
    expect(resolved.mapHostPath('/Users/me/bot-workspace/README.md')).toBe(
      '/workspace/proj-bot-work/README.md'
    )
    expect(expectedRemoteWorkspaceCwd('sess-bot-1')).toBe('/workspace/proj-bot-work')
  })
})

// ═════════════════════════════════════════════════════════════════════════════
// Section C: LocalExecDriver contract (real shuvix-execd binary)
// ═════════════════════════════════════════════════════════════════════════════

describe.skipIf(!HAS_EXECD)('C. LocalExecDriver contract (SRI-LOC-01..07)', () => {
  const tempDirs: string[] = []

  function makeTempDir(): string {
    const dir = mkdtempSync(join(tmpdir(), 'shuvix-sri-loc-'))
    tempDirs.push(dir)
    return dir
  }

  beforeAll(async () => {
    await stopLocalExecClient()
  })

  beforeEach(async () => {
    await stopLocalExecClient()
  })

  afterEach(async () => {
    await stopLocalExecClient()
    for (const dir of tempDirs.splice(0, tempDirs.length)) {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  afterAll(async () => {
    await stopLocalExecClient()
  })

  it('SRI-LOC-01 lazy startup: peekSysInfo() is null before first getLocalExecClient(), then connected with pid > 0 and protocol === 1', async () => {
    expect(localExecManager.peekSysInfo()).toBeNull()

    const client = await getLocalExecClient()
    expect(client.isClosed).toBe(false)
    expect(client.info).not.toBeNull()
    expect(client.info!.pid).toBeGreaterThan(0)
    expect(client.info!.protocol).toBe(1)
    expect(localExecManager.peekSysInfo()).toEqual(client.info)
  })

  it('SRI-LOC-02 singleton reuse (c1 === c2) and concurrent Promise.all coalescing to a single daemon', async () => {
    const [a, b, c] = await Promise.all([
      getLocalExecClient(),
      getLocalExecClient(),
      getLocalExecClient()
    ])

    expect(a).toBe(b)
    expect(b).toBe(c)
    expect(a.info!.pid).toBeGreaterThan(0)

    const d = await getLocalExecClient()
    expect(d).toBe(a)
    expect(d.info!.pid).toBe(a.info!.pid)
  })

  it('SRI-LOC-03 graceful stopLocalExecClient() is idempotent, resets peekSysInfo(), and restarts with a new PID on next call', async () => {
    const c1 = await getLocalExecClient()
    const pid1 = c1.info!.pid
    expect(pid1).toBeGreaterThan(0)

    await stopLocalExecClient()
    expect(c1.isClosed).toBe(true)
    expect(localExecManager.peekSysInfo()).toBeNull()

    // Idempotent second stop
    await expect(stopLocalExecClient()).resolves.toBeUndefined()
    expect(localExecManager.peekSysInfo()).toBeNull()

    // Automatic restart on next call with new PID
    const c2 = await getLocalExecClient()
    expect(c2).not.toBe(c1)
    expect(c2.isClosed).toBe(false)
    expect(c2.info!.pid).toBeGreaterThan(0)
    expect(c2.info!.pid).not.toBe(pid1)
  })

  it('SRI-LOC-04 transparent self-heal restart after unexpected c1.close()', async () => {
    const dir = makeTempDir()
    const c1 = await getLocalExecClient()
    const pid1 = c1.info!.pid

    await c1.close()
    expect(c1.isClosed).toBe(true)
    expect(localExecManager.peekSysInfo()).toBeNull()

    const c2 = await getLocalExecClient()
    expect(c2).not.toBe(c1)
    expect(c2.isClosed).toBe(false)
    expect(c2.info!.pid).toBeGreaterThan(0)
    expect(c2.info!.pid).not.toBe(pid1)

    const st = await c2.stat(dir)
    expect(st.exists).toBe(true)
    expect(st.is_dir).toBe(true)
  })

  it('SRI-LOC-05 real fs.* smoke via getLocalExecClient() + nodeFileSystemPort (UTF-8 + Chinese write/stat/read/readdir/grep/listFiles/remove + ENOENT)', async () => {
    const dir = makeTempDir()
    const filePath = join(dir, 'sample.txt')
    const content = 'hello 世界\n第二行 needle_token\n'

    // writeFile
    await nodeFileSystemPort.writeFile(filePath, content)

    // stat
    const st = await nodeFileSystemPort.stat(filePath)
    expect(st).not.toBeNull()
    expect(st!.isFile).toBe(true)
    expect(st!.isDirectory).toBe(false)
    expect(st!.size).toBe(Buffer.byteLength(content, 'utf8'))

    // readFile + readTextLines
    expect(await nodeFileSystemPort.readFile(filePath)).toBe(content)
    const lines: string[] = []
    for await (const line of nodeFileSystemPort.readTextLines(filePath)) {
      lines.push(line)
    }
    expect(lines).toEqual(['hello 世界', '第二行 needle_token'])

    // readdir
    const entries = await nodeFileSystemPort.readdir(dir)
    expect(entries).toEqual(
      expect.arrayContaining([expect.objectContaining({ name: 'sample.txt', isDirectory: false })])
    )

    // grep & listFiles via ExecClient
    const client = await getLocalExecClient()
    const grepRes = await client.grep({ cwd: dir, pattern: 'needle_token' })
    expect(grepRes.matches).toHaveLength(1)
    expect(grepRes.matches[0]).toMatchObject({
      line: 2,
      text: '第二行 needle_token'
    })
    expect(grepRes.matches[0].file).toMatch(/sample\.txt$/)

    const listRes = await client.listFiles({ cwd: dir })
    expect(listRes.files.map((f) => f.path)).toEqual(
      expect.arrayContaining([expect.stringMatching(/sample\.txt$/)])
    )

    // remove
    await nodeFileSystemPort.remove!(filePath)
    expect(await nodeFileSystemPort.stat(filePath)).toBeNull()

    // ENOENT on missing file
    await expect(client.readBytes(join(dir, 'missing-file.txt'), 0, 64)).rejects.toMatchObject({
      code: 'ENOENT'
    })
  })

  it('SRI-LOC-06 real exec.* smoke via execSpawn (stream_output exit 0, non-zero exit 7, and log_path zero-copy mode)', async () => {
    const dir = makeTempDir()
    const client = await getLocalExecClient()

    // 1) stream_output: true, exit 0
    const h1 = await client.execSpawn({
      argv: [process.execPath, '-e', 'process.stdout.write("hello-execd-stream\\n")'],
      cwd: dir,
      stream_output: true,
      merge_stderr: true
    })
    expect(h1.pid).toBeGreaterThan(0)
    expect(h1.output).toBeDefined()
    const chunks: Buffer[] = []
    for await (const chunk of h1.output!) {
      chunks.push(Buffer.from(chunk))
    }
    const exit1 = await h1.waitExit()
    expect(exit1.exit_code).toBe(0)
    expect(Buffer.concat(chunks).toString('utf8')).toContain('hello-execd-stream')

    // 2) non-zero exit code 7
    const h2 = await client.execSpawn({
      argv: [process.execPath, '-e', 'process.exit(7)'],
      cwd: dir,
      stream_output: true
    })
    const exit2 = await h2.waitExit()
    expect(exit2.exit_code).toBe(7)

    // 3) log_path zero-copy mode
    const logPath = join(dir, 'exec-zero-copy.log')
    const h3 = await client.execSpawn({
      argv: [process.execPath, '-e', 'process.stdout.write("zero-copy-log-line\\n")'],
      cwd: dir,
      log_path: logPath,
      stream_output: false,
      merge_stderr: true
    })
    expect(h3.output).toBeUndefined()
    const exit3 = await h3.waitExit()
    expect(exit3.exit_code).toBe(0)
    expect(readFileSync(logPath, 'utf8')).toContain('zero-copy-log-line')
  })

  it('SRI-LOC-07 concurrent getLocalExecClient() + stopLocalExecClient() race leaves no lingering client', async () => {
    for (let i = 0; i < 3; i++) {
      await stopLocalExecClient()
      expect(localExecManager.peekSysInfo()).toBeNull()

      const connectPromise = getLocalExecClient()
      const stopPromise = stopLocalExecClient()
      const [connectOutcome] = await Promise.allSettled([connectPromise, stopPromise])

      expect(localExecManager.peekSysInfo()).toBeNull()
      if (connectOutcome.status === 'fulfilled') {
        expect(connectOutcome.value.isClosed).toBe(true)
      }
    }

    // Subsequent clean start still succeeds
    const recovered = await getLocalExecClient()
    expect(recovered.isClosed).toBe(false)
    expect(recovered.info!.pid).toBeGreaterThan(0)
  })
})

// ═════════════════════════════════════════════════════════════════════════════
// Section D: Architecture invariants
// ═════════════════════════════════════════════════════════════════════════════

describe('D. Architecture invariants (SRI-INV-01..04)', () => {
  const desktopRoot = resolve(__dirname, '../../../../')

  function collectSourceFiles(targetPath: string): string[] {
    const results: string[] = []
    const walk = (p: string): void => {
      const entries = readdirSync(p, { withFileTypes: true })
      for (const entry of entries) {
        if (entry.name === '__tests__' || entry.name === 'node_modules') continue
        const full = join(p, entry.name)
        if (entry.isDirectory()) {
          walk(full)
        } else if (/\.(?:ts|tsx|js|mjs|cjs)$/.test(entry.name)) {
          results.push(full)
        }
      }
    }
    walk(targetPath)
    return results
  }

  it('SRI-INV-01 apps/desktop/package.json contains neither node-pty nor @vscode/ripgrep', () => {
    const pkgPath = join(desktopRoot, 'package.json')
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as {
      dependencies?: Record<string, string>
      devDependencies?: Record<string, string>
      optionalDependencies?: Record<string, string>
      peerDependencies?: Record<string, string>
    }

    const allDeps = {
      ...pkg.dependencies,
      ...pkg.devDependencies,
      ...pkg.optionalDependencies,
      ...pkg.peerDependencies
    }
    expect(allDeps['node-pty']).toBeUndefined()
    expect(allDeps['@vscode/ripgrep']).toBeUndefined()
  })

  it('SRI-INV-02 static scan of desktop tools, toolUtils, terminalService, and bgTaskService confirms zero import/require of node-pty or @vscode/ripgrep', () => {
    const files = [
      ...collectSourceFiles(join(desktopRoot, 'src/main/tools')),
      ...collectSourceFiles(join(desktopRoot, 'src/main/utils/toolUtils')),
      join(desktopRoot, 'src/main/services/terminalService.ts'),
      join(desktopRoot, 'src/main/services/bgTaskService.ts')
    ]
    expect(files.length).toBeGreaterThan(10)

    const forbiddenPatterns = [
      /(?:^|\n)\s*(?:import|export)\b[^;\n]*?\bfrom\s*['"](?:node-pty|@vscode\/ripgrep)(?:\/[^'"]*)?['"]/m,
      /(?:^|\n)\s*import\s*['"](?:node-pty|@vscode\/ripgrep)(?:\/[^'"]*)?['"]/m,
      /\b(?:import|require)\s*\(\s*['"](?:node-pty|@vscode\/ripgrep)(?:\/[^'"]*)?['"]\s*\)/
    ]

    const violations: string[] = []
    for (const file of files) {
      const src = readFileSync(file, 'utf8')
      for (const re of forbiddenPatterns) {
        if (re.test(src)) {
          violations.push(`${file} matched ${re.source}`)
        }
      }
    }
    expect(violations).toEqual([])
  })

  it('SRI-INV-03 importing sessionExecEnv ensures runtimeDriverRegistry.get("unikernel") is registered with all required driver methods', () => {
    const driver = runtimeDriverRegistry.get('unikernel')
    expect(driver).toBeDefined()
    expect(driver!.kind).toBe('unikernel')

    const requiredMethods: Array<keyof RuntimeEnvironmentDriver> = [
      'ensureClient',
      'getClient',
      'runningEnvIds',
      'mountWorkspace',
      'unmountWorkspace',
      'stop',
      'stopAll',
      'getStatus',
      'onStatusChange'
    ]
    for (const method of requiredMethods) {
      expect(typeof driver![method]).toBe('function')
    }
  })

  it('SRI-INV-04 GrepTool on a remote session relativizes matched paths against POSIX remoteCwd rather than host config.workingDirectory', async () => {
    const ukEnv = makeEnv({ id: 'uk-grep', kind: 'unikernel' })
    const remoteStat = vi.fn(async () => ({ exists: true, is_dir: true, is_file: false }))
    const remoteGrep = vi.fn(async (params: { cwd: string }) => {
      if (params.cwd === '/workspace/proj-grep/src/nested') {
        return {
          matches: [{ file: 'app.ts', line: 12, text: 'export const hello = 1' }],
          truncated: false
        }
      }
      return {
        matches: [
          { file: 'src/nested/app.ts', line: 12, text: 'export const hello = 1' },
          { file: '/workspace/proj-grep/lib/util.ts', line: 3, text: 'hello()' }
        ],
        truncated: false
      }
    })
    const fakeRemoteClient = {
      info: makeSysInfo(),
      stat: remoteStat,
      grep: remoteGrep
    } as unknown as ExecClient

    const fakeDriver = createFakeDriver('unikernel', {
      ensureClient: async () => fakeRemoteClient,
      mountWorkspace: async () => '/workspace/proj-grep'
    })

    const localSpy = vi.spyOn(localExecManager, 'getClient')
    vi.spyOn(runtimeEnvStore, 'get').mockReturnValue(ukEnv)
    vi.spyOn(runtimeDriverRegistry, 'get').mockReturnValue(fakeDriver.driver)

    mocks.sessionPickSettings.mockReturnValue({ runtimeEnvId: 'uk-grep' })
    mocks.sessionFindById.mockReturnValue({
      id: 'sess-remote-grep',
      projectId: 'proj-grep',
      settings: { runtimeEnvId: 'uk-grep' }
    })
    mocks.projectFindById.mockReturnValue({
      id: 'proj-grep',
      path: '/Users/dev/host-project'
    })
    mocks.resolveProjectConfig.mockReturnValue({
      workingDirectory: '/Users/dev/host-project',
      referenceDirs: []
    })

    const tool = new GrepTool({ sessionId: 'sess-remote-grep' })

    // 1) Root search in remote workspace
    const rootRes = await executeTool(tool, 'grep-remote-1', { pattern: 'hello' })
    expect(rootRes.isError).not.toBe(true)
    expect((rootRes as { structuredOutput?: unknown }).structuredOutput).toEqual({
      matches: [
        { file: 'src/nested/app.ts', line: 12, text: 'export const hello = 1' },
        { file: 'lib/util.ts', line: 3, text: 'hello()' }
      ],
      truncated: false
    })
    const rootText = resultText(rootRes)
    expect(rootText).toContain('src/nested/app.ts:')
    expect(rootText).toContain('lib/util.ts:')
    expect(rootText).not.toContain('/Users/dev/host-project')
    expect(rootText).not.toContain('..')

    // 2) Subdirectory search still relativizes against remoteCwd (/workspace/proj-grep)
    const subRes = await executeTool(tool, 'grep-remote-2', {
      pattern: 'hello',
      path: 'src/nested'
    })
    expect(subRes.isError).not.toBe(true)
    expect((subRes as { structuredOutput?: unknown }).structuredOutput).toEqual({
      matches: [{ file: 'src/nested/app.ts', line: 12, text: 'export const hello = 1' }],
      truncated: false
    })
    expect(remoteStat).toHaveBeenCalledWith('/workspace/proj-grep/src/nested')
    expect(localSpy).not.toHaveBeenCalled()
  })
})
