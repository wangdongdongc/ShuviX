/**
 * 主进程终端服务与远程运行环境路由单测（SRI v2：统一走 `ExecClient.ptyOpen`）。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_ENVIRONMENT_CAPABILITIES,
  DEFAULT_UNIKERNEL_CONFIG,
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
  envs: new Map<string, RuntimeEnvironment>(),
  drivers: new Map<RuntimeEnvironmentKind, Partial<RuntimeEnvironmentDriver>>(),
  driverRegistryGet: vi.fn(),
  fromId: vi.fn((_id: number): unknown => undefined)
}))

vi.mock('../../utils/execd/localExecDriver', () => ({
  getLocalExecClient: vi.fn(async () => ({
    ptyOpen: mockState.localPtyOpen
  }))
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
  kind: 'unikernel',
  builtin: false,
  capabilities: DEFAULT_ENVIRONMENT_CAPABILITIES,
  config: DEFAULT_UNIKERNEL_CONFIG,
  createdAt: 1,
  updatedAt: 1
}

beforeEach(async () => {
  vi.resetModules()
  mockState.localPtyOpen.mockReset()
  mockState.envs.clear()
  mockState.drivers.clear()
  mockState.driverRegistryGet.mockReset()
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
    mockState.drivers.set('unikernel', {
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
    mockState.drivers.set('unikernel', {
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
    mockState.drivers.set('unikernel', {
      ensureClient: vi.fn(
        async () =>
          ({
            ptyOpen: vi.fn(async () => remoteCtrl.handle),
            info: { home_dir: '/home/user' }
          }) as unknown as ExecClient
      ),
      mountWorkspace: vi.fn(async () => null)
    })

    const wc = new FakeWebContents(13)
    const create = handled.get('terminal:create')!
    await create({ sender: wc }, { runtimeEnvId: UNKERNEL_ENV.id })
    destroyTerminalsByWindow(13)
    expect(remoteCtrl.kill).toHaveBeenCalledTimes(1)

    const netCtrl = createFakePtyCtrl()
    mockState.drivers.set('unikernel', {
      ensureClient: vi.fn(
        async () =>
          ({
            ptyOpen: vi.fn(async () => netCtrl.handle),
            info: { home_dir: '/home/user' }
          }) as unknown as ExecClient
      ),
      mountWorkspace: vi.fn(async () => null)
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
    mockState.drivers.set('unikernel', {
      ensureClient: vi.fn(
        async () =>
          ({
            ptyOpen: vi.fn(async () => syncExitCtrl.handle),
            info: { home_dir: '/home/user' }
          }) as unknown as ExecClient
      ),
      mountWorkspace: vi.fn(async () => null)
    })

    const wc = new FakeWebContents(14)
    const create = handled.get('terminal:create')!
    const { terminalId } = (await create({ sender: wc }, { runtimeEnvId: UNKERNEL_ENV.id })) as {
      terminalId: string
    }
    expect(wc.sent).toEqual([['terminal:exit', { terminalId, exitCode: 42 }]])
  })
})
