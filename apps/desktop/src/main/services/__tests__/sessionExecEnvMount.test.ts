/**
 * 桌面端会话执行环境工作区挂载与卸载单测（DESK-01 / DESK-02 / DESK-03）：
 *
 *   - DESK-01：fork / 子会话共享临时工作区时，挂载键复用 `session-<ownerId>`；无项目自定义目录挂载 `session-<sessionId>`
 *   - DESK-02：`expectedRemoteWorkspaceCwd` 纯计算、不落盘创建临时工作区目录
 *   - DESK-03：`unmountTempWorkspaceFromRuntimeEnvs` 对多驱动/多运行实例尽力卸载且单失败不阻断
 */
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_ENVIRONMENT_CAPABILITIES,
  DEFAULT_UNKERNEL_CONFIG,
  HOST_ENVIRONMENT_ID,
  type RuntimeEnvironment,
  type RuntimeEnvironmentKind
} from '@shuvix/chat-protocol/runtimeEnvironment'
import type { ExecClient, SysInfo } from '@shuvix/exec-client'
import type { RuntimeEnvironmentDriver } from '../runtimeEnv/driver'

const mocks = vi.hoisted(() => ({
  userDataDir: '',
  sessionPickSettings: vi.fn(),
  sessionFindById: vi.fn(),
  projectFindById: vi.fn(),
  externalDefaultExecd: false,
  getDefaultExecClient: vi.fn()
}))

vi.mock('../../utils/execd/defaultExecClient', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../utils/execd/defaultExecClient')>()
  return {
    ...actual,
    isExternalDefaultExecd: () => mocks.externalDefaultExecd,
    getDefaultExecClient: (...args: unknown[]) => mocks.getDefaultExecClient(...args)
  }
})

vi.mock('electron', () => ({
  app: {
    getVersion: () => '9.9.9',
    getPath: () => mocks.userDataDir
  }
}))
vi.mock('../../dao/sessionDao', () => ({
  sessionDao: {
    pick: vi.fn(),
    pickSettings: mocks.sessionPickSettings,
    findById: mocks.sessionFindById
  }
}))
vi.mock('../../dao/projectDao', () => ({
  projectDao: {
    pick: vi.fn(),
    findById: mocks.projectFindById
  }
}))
vi.mock('../../logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() })
}))

import { runtimeEnvStore } from '../runtimeEnv'
import { runtimeDriverRegistry } from '../runtimeEnv/driver'
import {
  expectedRemoteWorkspaceCwd,
  resolveSessionExecEnv,
  unmountTempWorkspaceFromRuntimeEnvs
} from '../sessionExecEnv'

function makeEnv(id: string, kind: RuntimeEnvironmentKind = 'unkernel'): RuntimeEnvironment {
  return {
    id,
    name: id,
    kind,
    builtin: false,
    config: { ...DEFAULT_UNKERNEL_CONFIG },
    capabilities: { ...DEFAULT_ENVIRONMENT_CAPABILITIES },
    createdAt: 1,
    updatedAt: 1
  }
}

function makeSysInfo(): SysInfo {
  return {
    protocol: 1,
    version: '0.1.0',
    os: 'linux',
    arch: 'arm64',
    shell: '/bin/sh',
    home_dir: '/home/user',
    temp_dir: '/tmp',
    pid: 100,
    max_frame_bytes: 16 * 1024 * 1024,
    capabilities: ['fs', 'exec', 'pty']
  }
}

function makeDriver(
  kind: RuntimeEnvironmentKind,
  overrides: Partial<RuntimeEnvironmentDriver> = {}
): RuntimeEnvironmentDriver {
  const client = { info: makeSysInfo() } as unknown as ExecClient
  return {
    kind,
    workspaceMode: kind === 'unkernel' ? 'mounted' : 'native',
    ensureClient: vi.fn(async () => client),
    getClient: vi.fn(() => undefined),
    runningEnvIds: vi.fn(() => []),
    mountWorkspace: vi.fn(async (_env, mountKey) => `/workspace/${mountKey}`),
    unmountWorkspace: vi.fn(async () => undefined),
    stop: vi.fn(async () => undefined),
    stopAll: vi.fn(async () => undefined),
    getStatus: vi.fn((envId: string) => ({
      envId,
      phase: 'stopped' as const,
      readiness: 'ready' as const,
      mountedProjects: []
    })),
    onStatusChange: vi.fn(() => () => undefined),
    ...overrides
  }
}

beforeEach(() => {
  mocks.userDataDir = mkdtempSync(join(tmpdir(), 'shuvix-exec-env-mount-'))
  mocks.sessionPickSettings.mockReset()
  mocks.sessionFindById.mockReset()
  mocks.projectFindById.mockReset()
  mocks.externalDefaultExecd = false
  mocks.getDefaultExecClient.mockReset()
})

afterEach(() => {
  mocks.externalDefaultExecd = false
  delete process.env.SHUVIX_DEFAULT_EXECD_URL
  delete process.env.SHUVIX_DEFAULT_EXECD_TEMP_DIR
  vi.restoreAllMocks()
  rmSync(mocks.userDataDir, { recursive: true, force: true })
})

describe('sessionExecEnv 挂载键与清理契约（DESK-01..DESK-03）', () => {
  it('DESK-01 fork/子会话共享临时工作区挂载键复用 session-<ownerId>；无项目自定义目录挂载 session-<sessionId>', async () => {
    const ukEnv = makeEnv('uk-mount')
    const driver = makeDriver('unkernel')
    vi.spyOn(runtimeEnvStore, 'get').mockReturnValue(ukEnv)
    vi.spyOn(runtimeDriverRegistry, 'get').mockReturnValue(driver)

    // 1. fork / 子会话共享父会话的临时工作区 -> mountKey 复用 session-<ownerId>
    const ownerTempDir = join(mocks.userDataDir, 'temp_workspace', 'parent-owner')
    mocks.sessionPickSettings.mockReturnValue({ runtimeEnvId: 'uk-mount' })
    mocks.sessionFindById.mockReturnValue({
      id: 'child-fork-1',
      projectId: null,
      parentId: 'parent-owner',
      settings: { runtimeEnvId: 'uk-mount', workingDirectory: ownerTempDir }
    })

    const childResolved = await resolveSessionExecEnv('child-fork-1')
    expect(driver.mountWorkspace).toHaveBeenCalledWith(ukEnv, 'session-parent-owner', ownerTempDir)
    expect(childResolved.remoteCwd).toBe('/workspace/session-parent-owner')
    expect(childResolved.hostCwd).toBe(ownerTempDir)
    expect(childResolved.mapHostPath(join(ownerTempDir, 'a.txt'))).toBe(
      '/workspace/session-parent-owner/a.txt'
    )
    expect(childResolved.mapGuestPath('/workspace/session-parent-owner/a.txt')).toBe(
      join(ownerTempDir, 'a.txt')
    )
    expect(expectedRemoteWorkspaceCwd('child-fork-1')).toBe('/workspace/session-parent-owner')

    // 2. 无项目自定义目录（非 temp_workspace）-> mountKey 为 session-<sessionId>
    const customDir = join(mocks.userDataDir, 'my-notes')
    ;(driver.mountWorkspace as ReturnType<typeof vi.fn>).mockClear()
    mocks.sessionFindById.mockReturnValue({
      id: 'sess-custom-dir',
      projectId: null,
      settings: { runtimeEnvId: 'uk-mount', workingDirectory: customDir }
    })

    const customResolved = await resolveSessionExecEnv('sess-custom-dir')
    expect(driver.mountWorkspace).toHaveBeenCalledWith(ukEnv, 'session-sess-custom-dir', customDir)
    expect(customResolved.remoteCwd).toBe('/workspace/session-sess-custom-dir')
    expect(customResolved.hostCwd).toBe(customDir)
    expect(expectedRemoteWorkspaceCwd('sess-custom-dir')).toBe('/workspace/session-sess-custom-dir')
  })

  it('DESK-02 expectedRemoteWorkspaceCwd 纯计算预期路径且绝不在磁盘创建 temp_workspace 目录', () => {
    mocks.sessionFindById.mockReturnValue({
      id: 'sess-lazy-temp',
      projectId: null,
      settings: { runtimeEnvId: 'uk-1' }
    })

    const expected = expectedRemoteWorkspaceCwd('sess-lazy-temp')
    expect(expected).toBe('/workspace/session-sess-lazy-temp')

    const tempDir = join(mocks.userDataDir, 'temp_workspace', 'sess-lazy-temp')
    expect(existsSync(tempDir)).toBe(false)
    expect(existsSync(join(mocks.userDataDir, 'temp_workspace'))).toBe(false)
  })

  it('DESK-03 unmountTempWorkspaceFromRuntimeEnvs 对多驱动/多运行实例尽力卸载且单失败不阻断', async () => {
    const tempDir = join(mocks.userDataDir, 'temp_workspace', 'owner-sess')
    const unmountOrder: Array<[string, string, string]> = []

    const ukDriver = makeDriver('unkernel', {
      runningEnvIds: vi.fn(() => ['uk-1', 'uk-2']),
      unmountWorkspace: vi.fn(async (envId, mountKey) => {
        unmountOrder.push(['unkernel', envId, mountKey])
        if (envId === 'uk-1') {
          throw new Error('uk-1 unmount failed')
        }
      })
    })
    const dockerKind = 'docker' as RuntimeEnvironmentKind
    const dockerDriver = makeDriver(dockerKind, {
      runningEnvIds: vi.fn(() => ['dk-1']),
      unmountWorkspace: vi.fn(async (envId, mountKey) => {
        unmountOrder.push(['docker', envId, mountKey])
      })
    })

    vi.spyOn(runtimeDriverRegistry, 'listKinds').mockReturnValue(['unkernel', dockerKind])
    vi.spyOn(runtimeDriverRegistry, 'get').mockImplementation((kind) =>
      kind === 'unkernel' ? ukDriver : kind === dockerKind ? dockerDriver : undefined
    )

    await expect(
      unmountTempWorkspaceFromRuntimeEnvs('owner-sess', tempDir)
    ).resolves.toBeUndefined()

    expect(unmountOrder).toEqual([
      ['unkernel', 'uk-1', 'session-owner-sess'],
      ['unkernel', 'uk-2', 'session-owner-sess'],
      ['docker', 'dk-1', 'session-owner-sess']
    ])
  })

  it('D-09 外部默认 shuvix-execd 下：resolveSessionExecEnv 自动 mkdir 远端临时工作区，有显式项目目录时不 mkdir，清理时调 client.remove', async () => {
    mocks.externalDefaultExecd = true
    process.env.SHUVIX_DEFAULT_EXECD_URL = 'tcp://shuvix-runner:7767'
    process.env.SHUVIX_DEFAULT_EXECD_TEMP_DIR = '/tmp/remote-sessions'

    const mkdir = vi.fn(async () => undefined)
    const remove = vi.fn(async () => undefined)
    const remoteClient = {
      info: makeSysInfo(),
      mkdir,
      remove
    } as unknown as ExecClient

    const remoteBuiltinEnv: RuntimeEnvironment = {
      id: HOST_ENVIRONMENT_ID,
      name: 'External shuvix-execd',
      kind: 'remote',
      builtin: true,
      isolated: false,
      remoteConfig: {
        endpoint: 'tcp://shuvix-runner:7767',
        authMode: 'psk',
        isolated: false
      },
      capabilities: { ...DEFAULT_ENVIRONMENT_CAPABILITIES },
      createdAt: 0,
      updatedAt: 0
    }
    const remoteDriver = makeDriver('remote', {
      workspaceMode: 'native',
      ensureClient: vi.fn(async () => remoteClient)
    })

    vi.spyOn(runtimeEnvStore, 'get').mockReturnValue(remoteBuiltinEnv)
    vi.spyOn(runtimeDriverRegistry, 'get').mockReturnValue(remoteDriver)
    mocks.getDefaultExecClient.mockResolvedValue(remoteClient)

    // 1. 临时会话（无项目、无 settings.workingDirectory）-> 自动在远端 mkdir 临时目录
    mocks.sessionPickSettings.mockReturnValue({})
    mocks.sessionFindById.mockReturnValue({
      id: 'sess-remote-tmp',
      projectId: null,
      parentId: null,
      settings: {}
    })

    const resolvedTmp = await resolveSessionExecEnv('sess-remote-tmp')
    expect(resolvedTmp.kind).toBe('remote')
    expect(resolvedTmp.workspaceMode).toBe('native')
    expect(resolvedTmp.isRemote).toBe(true)
    expect(resolvedTmp.isolated).toBe(false)
    expect(resolvedTmp.remoteCwd).toBe('/tmp/remote-sessions/sess-remote-tmp')
    expect(resolvedTmp.hostCwd).toBe('/tmp/remote-sessions/sess-remote-tmp')
    expect(resolvedTmp.mapHostPath('/workspace/a')).toBe('/workspace/a')
    expect(resolvedTmp.mapGuestPath('/workspace/a')).toBe('/workspace/a')
    expect(mkdir).toHaveBeenCalledTimes(1)
    expect(mkdir).toHaveBeenCalledWith('/tmp/remote-sessions/sess-remote-tmp', { recursive: true })

    // 2. 项目会话（有显式 projectPath）-> 不调用 mkdir 创建临时目录
    mkdir.mockClear()
    mocks.projectFindById.mockReturnValue({ id: 'proj-remote', path: '/workspace/my-repo' })
    mocks.sessionFindById.mockReturnValue({
      id: 'sess-remote-proj',
      projectId: 'proj-remote',
      parentId: null,
      settings: {}
    })

    const resolvedProj = await resolveSessionExecEnv('sess-remote-proj')
    expect(resolvedProj.remoteCwd).toBe('/workspace/my-repo')
    expect(mkdir).not.toHaveBeenCalled()

    // 3. 清理临时工作区 -> 调 client.remove(tempDirPath, { recursive: true })
    await unmountTempWorkspaceFromRuntimeEnvs(
      'sess-remote-tmp',
      '/tmp/remote-sessions/sess-remote-tmp'
    )
    expect(remove).toHaveBeenCalledTimes(1)
    expect(remove).toHaveBeenCalledWith('/tmp/remote-sessions/sess-remote-tmp', { recursive: true })

    // 4. 远端不可达时清理静默容错不抛错
    mocks.getDefaultExecClient.mockRejectedValueOnce(new Error('ECONNREFUSED'))
    await expect(
      unmountTempWorkspaceFromRuntimeEnvs('sess-remote-tmp', '/tmp/remote-sessions/sess-remote-tmp')
    ).resolves.toBeUndefined()
  })
})
