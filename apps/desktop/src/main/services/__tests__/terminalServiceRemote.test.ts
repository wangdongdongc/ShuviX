/**
 * 主进程终端服务与远程运行环境路由单测（SRI v2：统一走 `ExecClient.ptyOpen`）。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_ENVIRONMENT_CAPABILITIES,
  DEFAULT_UNKERNEL_CONFIG,
  HOST_ENVIRONMENT_ID,
  type RuntimeEnvironment,
  type RuntimeEnvironmentKind
} from '@shuvix/chat-protocol/runtimeEnvironment'
import type { ExecClient, PtyExitEvent, PtyHandle } from '@shuvix/exec-client'
import type { RuntimeEnvironmentDriver } from '../runtimeEnv/driver'
import { FakeWebContents } from '../../frontend/sync/__tests__/support/ipcLinkRig'
/* eslint-disable boundaries/dependencies -- IPC & 网络传输夹具 */
import { createNetworkTransport, type NetworkTransport } from '../../frontend/network/transport'
import {
  fakeConnection,
  netClient,
  netCtx
} from '../../frontend/network/__tests__/support/fakeNetworkConnection'
/* eslint-enable boundaries/dependencies */
import type { ChannelDefinition, ClientContext } from '../../ipc/registry'

const encoder = new TextEncoder()

interface FakePtyCtrl {
  handle: PtyHandle
  write: ReturnType<typeof vi.fn>
  resize: ReturnType<typeof vi.fn>
  kill: ReturnType<typeof vi.fn>
  emitData: (data: string) => void
  emitExit: (exitCode: number) => void
}

function createFakePtyCtrl(opts?: { syncExitCode?: number }): FakePtyCtrl {
  const dataListeners = new Set<(chunk: Uint8Array) => void>()
  const exitListeners = new Set<(ev: PtyExitEvent) => void>()
  const write = vi.fn(async () => undefined)
  const resize = vi.fn(async () => undefined)
  const kill = vi.fn(async () => true)
  const handle: PtyHandle = {
    ptyId: 1,
    pid: 4242,
    write,
    resize,
    kill,
    onData: (cb) => {
      dataListeners.add(cb)
      return () => dataListeners.delete(cb)
    },
    onExit: (cb) => {
      if (opts?.syncExitCode !== undefined) {
        cb({ pty_id: 1, exit_code: opts.syncExitCode, signal: null })
        return () => {}
      }
      exitListeners.add(cb)
      return () => exitListeners.delete(cb)
    }
  }
  return {
    handle,
    write,
    resize,
    kill,
    emitData: (data) => {
      const bytes = encoder.encode(data)
      for (const cb of [...dataListeners]) cb(bytes)
    },
    emitExit: (exitCode) => {
      for (const cb of [...exitListeners]) cb({ pty_id: 1, exit_code: exitCode, signal: null })
    }
  }
}

const mockState = vi.hoisted(() => ({
  localPtyOpen: vi.fn(),
  externalDefaultExecd: false,
  getDefaultExecClient: vi.fn(),
  envs: new Map<string, RuntimeEnvironment>(),
  drivers: new Map<RuntimeEnvironmentKind, Partial<RuntimeEnvironmentDriver>>(),
  driverRegistryGet: vi.fn(),
  fromId: vi.fn((_id: number): unknown => undefined),
  sessionWorkingDirectory: vi.fn<(sessionId: string) => string>(() => ''),
  projectFindById: vi.fn<(id: string) => { id: string; path: string } | undefined>(() => undefined),
  tempWorkspaceBase: '/tmp/shuvix-term-test/temp_workspace'
}))

vi.mock('../../utils/execd/defaultExecClient', () => ({
  isExternalDefaultExecd: () => mockState.externalDefaultExecd,
  getDefaultExecClient: (...args: unknown[]) => mockState.getDefaultExecClient(...args)
}))
vi.mock('../../utils/execd/localExecDriver', () => ({
  getLocalExecClient: vi.fn(async () => ({
    ptyOpen: mockState.localPtyOpen
  }))
}))
vi.mock('../../utils/paths', () => ({
  getTempWorkspaceBase: () => mockState.tempWorkspaceBase,
  getTempWorkspace: (sessionId: string) => `${mockState.tempWorkspaceBase}/${sessionId}`
}))
vi.mock('../acl/workdir', () => ({
  sessionWorkingDirectory: (sessionId: string) => mockState.sessionWorkingDirectory(sessionId)
}))
vi.mock('../../dao/projectDao', () => ({
  projectDao: {
    findById: (id: string) => mockState.projectFindById(id)
  }
}))
vi.mock('../../logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() })
}))
vi.mock('electron', () => ({
  ipcMain: { handle: vi.fn(), on: vi.fn() },
  BrowserWindow: { getAllWindows: vi.fn(() => []), fromWebContents: vi.fn(() => null) },
  webContents: { fromId: mockState.fromId }
}))
vi.mock('../runtimeEnv', () => ({
  runtimeEnvStore: {
    get: (id: string) => mockState.envs.get(id)
  }
}))
vi.mock('../runtimeEnv/driver', () => ({
  runtimeDriverRegistry: {
    get: (kind: RuntimeEnvironmentKind) => {
      mockState.driverRegistryGet(kind)
      return mockState.drivers.get(kind)
    }
  }
}))

type IpcListener = (event: unknown, ...args: unknown[]) => unknown

let handled: Map<string, IpcListener>
let destroyTerminalsByWindow: (windowId: number) => void
let networkTransport: NetworkTransport
let definitions: () => readonly ChannelDefinition[]

const UNKERNEL_ENV: RuntimeEnvironment = {
  id: 'env-uk-1',
  name: 'Alpine Sandbox',
  kind: 'unkernel',
  builtin: false,
  capabilities: DEFAULT_ENVIRONMENT_CAPABILITIES,
  config: DEFAULT_UNKERNEL_CONFIG,
  createdAt: 1,
  updatedAt: 1
}

beforeEach(async () => {
  vi.resetModules()
  mockState.localPtyOpen.mockReset()
  mockState.externalDefaultExecd = false
  mockState.getDefaultExecClient.mockReset()
  mockState.envs.clear()
  mockState.drivers.clear()
  mockState.driverRegistryGet.mockReset()
  mockState.sessionWorkingDirectory.mockReset().mockReturnValue('')
  mockState.projectFindById.mockReset().mockReturnValue(undefined)
  handled = new Map()
  /* eslint-disable boundaries/dependencies -- IPC 适配层夹具 */
  const { attachIpcAdapter } = await import('../../ipc/ipcAdapter')
  const { registerTerminalHandlers } = await import('../../ipc/terminalHandlers')
  /* eslint-enable boundaries/dependencies */
  const registry = await import('../../ipc/registry')
  networkTransport = createNetworkTransport()
  registry.attachTransport(networkTransport)
  definitions = registry.listDefinitions
  ;({ destroyTerminalsByWindow } = await import('../terminalService'))
  attachIpcAdapter({
    handle: (channel: string, listener: IpcListener) => {
      handled.set(channel, listener)
    },
    on: (channel: string, listener: IpcListener) => {
      handled.set(channel, listener)
    }
  } as never)
  registerTerminalHandlers()
})

describe('terminalService 统一 ExecClient PTY 路由（本机 + 远程）', () => {
  it('U-SVC-01 本机 host 路径走 LocalExecDriver，不触碰 runtimeDriverRegistry', async () => {
    const localCtrl = createFakePtyCtrl()
    mockState.localPtyOpen.mockResolvedValueOnce(localCtrl.handle)
    const wc = new FakeWebContents(10)
    const create = handled.get('terminal:create')!

    const res = (await create(
      { sender: wc },
      { runtimeEnvId: HOST_ENVIRONMENT_ID, cwd: '/tmp', cols: 100, rows: 30 }
    )) as { terminalId: string }

    expect(res.terminalId).toMatch(/^term_/)
    expect(mockState.localPtyOpen).toHaveBeenCalledTimes(1)
    expect(mockState.driverRegistryGet).not.toHaveBeenCalled()

    localCtrl.emitData('hi-local')
    expect(wc.sent).toEqual([['terminal:data', { terminalId: res.terminalId, data: 'hi-local' }]])
  })

  it('U-SVC-02 远程环境经 ensureClient + mountWorkspace 打开 PTY 并转发 write/resize/destroy', async () => {
    const remoteCtrl = createFakePtyCtrl()
    const ptyOpen = vi.fn(async () => remoteCtrl.handle)
    const mountWorkspace = vi.fn(async () => '/workspace/proj-1')
    mockState.envs.set(UNKERNEL_ENV.id, UNKERNEL_ENV)
    mockState.drivers.set('unkernel', {
      ensureClient: vi.fn(
        async () => ({ ptyOpen, info: { home_dir: '/home/user' } }) as unknown as ExecClient
      ),
      mountWorkspace
    })

    const wc = new FakeWebContents(11)
    const create = handled.get('terminal:create')!
    const write = handled.get('terminal:write')!
    const resize = handled.get('terminal:resize')!
    const destroy = handled.get('terminal:destroy')!

    const { terminalId } = (await create(
      { sender: wc },
      {
        runtimeEnvId: UNKERNEL_ENV.id,
        projectId: 'proj-1',
        cwd: '/Users/dev/proj-1',
        cols: 120,
        rows: 40
      }
    )) as { terminalId: string }

    expect(mountWorkspace).toHaveBeenCalledWith(UNKERNEL_ENV, 'proj-1', '/Users/dev/proj-1')
    expect(ptyOpen).toHaveBeenCalledWith(
      expect.objectContaining({ cwd: '/workspace/proj-1', cols: 120, rows: 40 })
    )
    expect(mockState.localPtyOpen).not.toHaveBeenCalled()

    write({ sender: wc }, { terminalId, data: 'uname -a\n' })
    resize({ sender: wc }, { terminalId, cols: 140, rows: 50 })
    expect(remoteCtrl.write).toHaveBeenCalledWith('uname -a\n')
    expect(remoteCtrl.resize).toHaveBeenCalledWith(140, 50)

    remoteCtrl.emitData('Linux\r\n')
    expect(wc.sent).toEqual([['terminal:data', { terminalId, data: 'Linux\r\n' }]])

    destroy({ sender: wc }, terminalId)
    expect(remoteCtrl.kill).toHaveBeenCalledTimes(1)
  })

  it('U-SVC-03 Fail-closed：环境不存在 / 无驱动 / ensureClient 失败均报错且绝不回退本机', async () => {
    const wc = new FakeWebContents(12)
    const create = handled.get('terminal:create')!

    await expect(create({ sender: wc }, { runtimeEnvId: 'missing-env' })).rejects.toThrow(
      /not found/i
    )
    mockState.envs.set(UNKERNEL_ENV.id, UNKERNEL_ENV)
    await expect(create({ sender: wc }, { runtimeEnvId: UNKERNEL_ENV.id })).rejects.toThrow(
      /no registered execution driver/i
    )
    mockState.drivers.set('unkernel', {
      ensureClient: vi.fn(async () => {
        throw new Error('boot boom')
      })
    })
    await expect(create({ sender: wc }, { runtimeEnvId: UNKERNEL_ENV.id })).rejects.toThrow(
      'boot boom'
    )
    expect(mockState.localPtyOpen).not.toHaveBeenCalled()
  })

  it('U-SVC-05 窗口销毁与网络断连均正确清理远程 PTY', async () => {
    const remoteCtrl = createFakePtyCtrl()
    mockState.envs.set(UNKERNEL_ENV.id, UNKERNEL_ENV)
    mockState.drivers.set('unkernel', {
      ensureClient: vi.fn(
        async () =>
          ({
            ptyOpen: vi.fn(async () => remoteCtrl.handle),
            info: { home_dir: '/home/user' }
          }) as unknown as ExecClient
      ),
      mountWorkspace: vi.fn(async (_env, mountKey) => `/workspace/${mountKey}`)
    })

    const wc = new FakeWebContents(13)
    const create = handled.get('terminal:create')!
    await create({ sender: wc }, { runtimeEnvId: UNKERNEL_ENV.id })
    destroyTerminalsByWindow(13)
    expect(remoteCtrl.kill).toHaveBeenCalledTimes(1)

    const netCtrl = createFakePtyCtrl()
    mockState.drivers.set('unkernel', {
      ensureClient: vi.fn(
        async () =>
          ({
            ptyOpen: vi.fn(async () => netCtrl.handle),
            info: { home_dir: '/home/user' }
          }) as unknown as ExecClient
      ),
      mountWorkspace: vi.fn(async (_env, mountKey) => `/workspace/${mountKey}`)
    })
    const conn = fakeConnection(netClient(2))
    networkTransport.add(conn)
    const def = definitions().find((d) => d.channel === 'terminal:create')!
    await def.fn(netCtx(2) as ClientContext, { runtimeEnvId: UNKERNEL_ENV.id })
    conn.close(1001, 'closed')
    expect(netCtrl.kill).toHaveBeenCalledTimes(1)
  })

  it('U-SVC-07 远程 PTY 同步立即退出时自动清理并回送 terminal:exit', async () => {
    const syncExitCtrl = createFakePtyCtrl({ syncExitCode: 42 })
    mockState.envs.set(UNKERNEL_ENV.id, UNKERNEL_ENV)
    mockState.drivers.set('unkernel', {
      ensureClient: vi.fn(
        async () =>
          ({
            ptyOpen: vi.fn(async () => syncExitCtrl.handle),
            info: { home_dir: '/home/user' }
          }) as unknown as ExecClient
      ),
      mountWorkspace: vi.fn(async (_env, mountKey) => `/workspace/${mountKey}`)
    })

    const wc = new FakeWebContents(14)
    const create = handled.get('terminal:create')!
    const { terminalId } = (await create({ sender: wc }, { runtimeEnvId: UNKERNEL_ENV.id })) as {
      terminalId: string
    }
    expect(wc.sent).toEqual([['terminal:exit', { terminalId, exitCode: 42 }]])
  })

  it('DESK-05 远程终端强制挂载：无项目临时目录、仅 sessionId、仅 projectId、无 cwd 兜底及 mountWorkspace fail-closed', async () => {
    const ptyOpen = vi.fn(async (_opts?: Record<string, unknown>) => createFakePtyCtrl().handle)
    const mountWorkspace = vi.fn(async (_env, mountKey: string) => `/workspace/${mountKey}`)
    mockState.envs.set(UNKERNEL_ENV.id, UNKERNEL_ENV)
    mockState.drivers.set('unkernel', {
      ensureClient: vi.fn(
        async () => ({ ptyOpen, info: { home_dir: '/home/user' } }) as unknown as ExecClient
      ),
      mountWorkspace
    })

    const wc = new FakeWebContents(20)
    const create = handled.get('terminal:create')!

    // 1. 传无项目临时工作区目录（含共享 owner 目录）-> 复用 session-<ownerId>
    const tempOwnerDir = `${mockState.tempWorkspaceBase}/owner-temp`
    await create(
      { sender: wc },
      { runtimeEnvId: UNKERNEL_ENV.id, sessionId: 'child-1', cwd: tempOwnerDir }
    )
    expect(mountWorkspace).toHaveBeenLastCalledWith(
      UNKERNEL_ENV,
      'session-owner-temp',
      tempOwnerDir
    )
    expect(ptyOpen).toHaveBeenLastCalledWith(
      expect.objectContaining({ cwd: '/workspace/session-owner-temp' })
    )

    // 2. 仅传 sessionId -> 经 sessionWorkingDirectory 解析宿主目录并强制挂载
    mockState.sessionWorkingDirectory.mockReturnValueOnce('/Users/dev/session-notes')
    await create({ sender: wc }, { runtimeEnvId: UNKERNEL_ENV.id, sessionId: 'sess-only-1' })
    expect(mockState.sessionWorkingDirectory).toHaveBeenCalledWith('sess-only-1')
    expect(mountWorkspace).toHaveBeenLastCalledWith(
      UNKERNEL_ENV,
      'session-sess-only-1',
      '/Users/dev/session-notes'
    )
    expect(ptyOpen).toHaveBeenLastCalledWith(
      expect.objectContaining({ cwd: '/workspace/session-sess-only-1' })
    )

    // 3. 仅传 projectId -> 经 projectDao.findById 解析项目根并强制挂载
    mockState.projectFindById.mockReturnValueOnce({ id: 'proj-9', path: '/Users/dev/repo-9' })
    await create({ sender: wc }, { runtimeEnvId: UNKERNEL_ENV.id, projectId: 'proj-9' })
    expect(mockState.projectFindById).toHaveBeenCalledWith('proj-9')
    expect(mountWorkspace).toHaveBeenLastCalledWith(UNKERNEL_ENV, 'proj-9', '/Users/dev/repo-9')
    expect(ptyOpen).toHaveBeenLastCalledWith(expect.objectContaining({ cwd: '/workspace/proj-9' }))

    // 4. 无 cwd / 无 sessionId / 无 projectId -> 强制挂载宿主兜底临时目录，绝不回退 /home/user
    await create({ sender: wc }, { runtimeEnvId: UNKERNEL_ENV.id })
    expect(mountWorkspace).toHaveBeenLastCalledWith(
      UNKERNEL_ENV,
      'session-_terminal',
      `${mockState.tempWorkspaceBase}/_terminal`
    )
    expect(ptyOpen).toHaveBeenLastCalledWith(
      expect.objectContaining({ cwd: '/workspace/session-_terminal' })
    )
    expect(ptyOpen.mock.calls.at(-1)?.[0]).not.toMatchObject({ cwd: '/home/user' })

    // 5. mountWorkspace 抛错或返回空串 -> fail-closed，绝不调 ptyOpen
    ptyOpen.mockClear()
    mountWorkspace.mockRejectedValueOnce(new Error('9p mount failed'))
    await expect(
      create({ sender: wc }, { runtimeEnvId: UNKERNEL_ENV.id, cwd: '/Users/dev/p1' })
    ).rejects.toThrow('9p mount failed')
    expect(ptyOpen).not.toHaveBeenCalled()

    mountWorkspace.mockResolvedValueOnce('')
    await expect(
      create({ sender: wc }, { runtimeEnvId: UNKERNEL_ENV.id, cwd: '/Users/dev/p1' })
    ).rejects.toThrow(/failed to mount host working directory/i)
    expect(ptyOpen).not.toHaveBeenCalled()
    expect(mockState.localPtyOpen).not.toHaveBeenCalled()
  })

  it('D-11 外部默认 shuvix-execd 下不走 getLocalExecClient，使用远端 sysInfo.shell 与 workspace_root 打开 PTY', async () => {
    mockState.externalDefaultExecd = true
    const remoteCtrl = createFakePtyCtrl()
    const remotePtyOpen = vi.fn(async () => remoteCtrl.handle)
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
      capabilities: DEFAULT_ENVIRONMENT_CAPABILITIES,
      createdAt: 0,
      updatedAt: 0
    }
    mockState.envs.set(HOST_ENVIRONMENT_ID, remoteBuiltinEnv)
    mockState.drivers.set('remote', {
      kind: 'remote',
      workspaceMode: 'native',
      ensureClient: vi.fn()
    })
    mockState.getDefaultExecClient.mockResolvedValue({
      ptyOpen: remotePtyOpen,
      info: {
        shell: '/bin/zsh',
        workspace_root: '/workspace',
        home_dir: '/home/shuvix'
      }
    } as unknown as ExecClient)

    const wc = new FakeWebContents(30)
    const create = handled.get('terminal:create')!

    // 1. 不传 runtimeEnvId 与 cwd -> 默认走外部默认 execd、cwd 取 workspace_root、argv 取 [shell, '-l']
    const res1 = (await create({ sender: wc }, { cols: 100, rows: 30 })) as { terminalId: string }
    expect(res1.terminalId).toMatch(/^term_/)
    expect(mockState.localPtyOpen).not.toHaveBeenCalled()
    expect(mockState.getDefaultExecClient).toHaveBeenCalledTimes(1)
    expect(remotePtyOpen).toHaveBeenCalledWith({
      argv: ['/bin/zsh', '-l'],
      cwd: '/workspace',
      cols: 100,
      rows: 30
    })

    // 2. 传显式 runtimeEnvId='host' 且远端 sysInfo 无 shell / 无 workspace_root -> 回退 home_dir 与 POSIX shell 探测命令
    remotePtyOpen.mockClear()
    mockState.getDefaultExecClient.mockResolvedValueOnce({
      ptyOpen: remotePtyOpen,
      info: {
        shell: '',
        home_dir: '/home/runner'
      }
    } as unknown as ExecClient)

    await create({ sender: wc }, { runtimeEnvId: HOST_ENVIRONMENT_ID, cols: 80, rows: 24 })
    expect(mockState.localPtyOpen).not.toHaveBeenCalled()
    expect(remotePtyOpen).toHaveBeenCalledWith({
      argv: [
        '/bin/sh',
        '-c',
        'if [ -x /bin/bash ]; then exec /bin/bash -l; else exec /bin/sh -l; fi'
      ],
      cwd: '/home/runner',
      cols: 80,
      rows: 24
    })
  })
})
