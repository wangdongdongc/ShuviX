/**
 * 主进程终端服务与 IPC 路由远程运行环境单测（terminalService + terminalHandlers）。
 *
 * 参考同目录 `terminalServiceRouting.test.ts` 的 IPC 适配器 + 假 WebContents + 真 NetworkTransport 夹具，
 * 覆盖：
 *   U-SVC-01 本机 host 路径零回归（同步返回、走 node-pty、不触碰 runtimeDriverRegistry）
 *   U-SVC-02 远程环境创建与操作转发（projectId+cwd 映射、无 projectId 不透传、write/resize/destroy）
 *   U-SVC-03 Fail-closed 错误路径（环境不存在 / 无驱动 / 无 openTerminal / openTerminal reject，绝不回退 node-pty）
 *   U-SVC-04 远程终端跨客户端路由隔离（Electron 窗口 / 网络客户端 / 窗口销毁后静默）
 *   U-SVC-05 窗口关闭与网络断连清理远程 PTY（destroyTerminalsByWindow / conn.close / 关闭回调基线回归）
 *   U-SVC-06 创建异步等待期间客户端断开竞态（网络断开 / 窗口销毁 / destroyTerminalsByWindow）
 *   U-SVC-07 远程 PTY 在订阅 onExit 时立即同步退出的清理
 */
import { beforeEach, describe, expect, it, vi, type Mock } from 'vitest'
import {
  DEFAULT_ENVIRONMENT_CAPABILITIES,
  DEFAULT_UNIKERNEL_CONFIG,
  HOST_ENVIRONMENT_ID,
  type RuntimeEnvironment,
  type RuntimeEnvironmentKind
} from '@shuvix/chat-protocol/runtimeEnvironment'
import type {
  RuntimeEnvironmentDriver,
  RuntimeTerminalHandle,
  RuntimeTerminalOpenOptions
} from '../runtimeEnv/driver'
import { FakeWebContents } from '../../frontend/sync/__tests__/support/ipcLinkRig'
/* eslint-disable boundaries/dependencies -- 网络客户端与 IPC 适配层测试夹具（与 terminalServiceRouting.test.ts 一致） */
import { createNetworkTransport, type NetworkTransport } from '../../frontend/network/transport'
import {
  fakeConnection,
  netClient,
  netCtx
} from '../../frontend/network/__tests__/support/fakeNetworkConnection'
/* eslint-enable boundaries/dependencies */
import type { ChannelDefinition, ClientContext } from '../../ipc/registry'

interface FakeRemoteHandle extends RuntimeTerminalHandle {
  write: Mock<(data: string) => void>
  resize: Mock<(cols: number, rows: number) => void>
  kill: Mock<() => void>
  emitData: (data: string) => void
  emitExit: (exitCode: number) => void
  dataListenerCount: () => number
  exitListenerCount: () => number
}

function createFakeRemoteHandle(options?: { syncExitCode?: number }): FakeRemoteHandle {
  const dataListeners = new Set<(data: string) => void>()
  const exitListeners = new Set<(info: { exitCode: number }) => void>()
  const write = vi.fn<(data: string) => void>()
  const resize = vi.fn<(cols: number, rows: number) => void>()
  const kill = vi.fn<() => void>()
  return {
    write,
    resize,
    kill,
    onData: (cb) => {
      dataListeners.add(cb)
      return () => {
        dataListeners.delete(cb)
      }
    },
    onExit: (cb) => {
      if (options?.syncExitCode !== undefined) {
        cb({ exitCode: options.syncExitCode })
        return () => {}
      }
      exitListeners.add(cb)
      return () => {
        exitListeners.delete(cb)
      }
    },
    emitData: (data) => {
      for (const cb of [...dataListeners]) cb(data)
    },
    emitExit: (exitCode) => {
      for (const cb of [...exitListeners]) cb({ exitCode })
    },
    dataListenerCount: () => dataListeners.size,
    exitListenerCount: () => exitListeners.size
  }
}

function deferred<T>(): {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (err: unknown) => void
} {
  let resolve!: (value: T) => void
  let reject!: (err: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const mockState = vi.hoisted(() => ({
  ptySpawn: vi.fn(() => ({
    onData: vi.fn(),
    onExit: vi.fn(),
    kill: vi.fn(),
    write: vi.fn(),
    resize: vi.fn()
  })),
  envs: new Map<string, RuntimeEnvironment>(),
  drivers: new Map<RuntimeEnvironmentKind, Partial<RuntimeEnvironmentDriver>>(),
  driverRegistryGet: vi.fn(),
  envStoreGet: vi.fn(),
  fromId: vi.fn((_id: number): unknown => undefined)
}))

vi.mock('node-pty', () => ({
  spawn: mockState.ptySpawn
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
    get: (id: string) => {
      mockState.envStoreGet(id)
      return mockState.envs.get(id)
    }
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
let listened: Map<string, IpcListener>
let destroyTerminalsByWindow: (windowId: number) => void
let networkTransport: NetworkTransport
let definitions: () => readonly ChannelDefinition[]

function makeUnikernelEnv(id = 'uk-1', name = 'Alpine Sandbox'): RuntimeEnvironment {
  return {
    id,
    name,
    kind: 'unikernel',
    builtin: false,
    config: { ...DEFAULT_UNIKERNEL_CONFIG },
    capabilities: { ...DEFAULT_ENVIRONMENT_CAPABILITIES },
    createdAt: 1000,
    updatedAt: 1000
  }
}

beforeEach(async () => {
  vi.resetModules()
  mockState.ptySpawn.mockClear()
  mockState.envs.clear()
  mockState.drivers.clear()
  mockState.driverRegistryGet.mockClear()
  mockState.envStoreGet.mockClear()
  handled = new Map()
  listened = new Map()

  /* eslint-disable boundaries/dependencies -- 从服务侧经真实 IPC 适配器与 terminalHandlers 驱动 */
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
      listened.set(channel, listener)
    }
  } as never)
  registerTerminalHandlers()
  mockState.fromId.mockImplementation(() => new FakeWebContents(-99))
})

function invokeWindow(sender: FakeWebContents, channel: string, ...args: unknown[]): unknown {
  const fn = handled.get(channel)
  if (!fn) throw new Error(`handler not registered: ${channel}`)
  return fn({ sender }, ...args)
}

function sendWindow(sender: FakeWebContents, channel: string, ...args: unknown[]): void {
  const fn = listened.get(channel)
  if (!fn) throw new Error(`listener not registered: ${channel}`)
  fn({ sender }, ...args)
}

function callNet(ctx: ClientContext, channel: string, ...args: unknown[]): unknown {
  const def = definitions().find((d) => d.channel === channel)
  if (!def) throw new Error(`no definition for ${channel}`)
  return def.fn(ctx, ...args)
}

describe('terminalService 远程运行环境路由与生命周期', () => {
  it('U-SVC-01 本机 host 路径零回归：省略或显式传 host 时同步返回且不触碰 runtimeDriverRegistry', () => {
    const wc7 = new FakeWebContents(7)

    const resDefault = invokeWindow(wc7, 'terminal:create', { cwd: '/tmp', cols: 80, rows: 24 })
    expect(resDefault instanceof Promise).toBe(false)
    expect(typeof (resDefault as { terminalId: string }).terminalId).toBe('string')

    const resHost = invokeWindow(wc7, 'terminal:create', {
      cwd: '/tmp',
      cols: 80,
      rows: 24,
      runtimeEnvId: HOST_ENVIRONMENT_ID
    })
    expect(resHost instanceof Promise).toBe(false)
    expect(typeof (resHost as { terminalId: string }).terminalId).toBe('string')

    expect(mockState.ptySpawn).toHaveBeenCalledTimes(2)
    expect(mockState.driverRegistryGet).not.toHaveBeenCalled()
    expect(mockState.envStoreGet).not.toHaveBeenCalled()
  })

  it('U-SVC-02 远程环境创建与操作转发（含 projectId+cwd 映射与无 projectId 场景）', async () => {
    const env = makeUnikernelEnv('uk-1', 'Alpine')
    mockState.envs.set(env.id, env)

    const handles: FakeRemoteHandle[] = []
    const openTerminal = vi.fn(
      async (_env: RuntimeEnvironment, _opts: RuntimeTerminalOpenOptions) => {
        const h = createFakeRemoteHandle()
        handles.push(h)
        return h
      }
    )
    mockState.drivers.set('unikernel', { openTerminal })

    const wc7 = new FakeWebContents(7)

    // 1) 带 projectId + cwd → 透传 projectId & hostProjectPath，不传 options.cwd
    const { terminalId: t1 } = (await invokeWindow(wc7, 'terminal:create', {
      runtimeEnvId: 'uk-1',
      projectId: 'proj-42',
      cwd: '/Users/dev/my-app',
      cols: 120,
      rows: 36
    })) as { terminalId: string }

    expect(openTerminal).toHaveBeenCalledTimes(1)
    expect(openTerminal.mock.calls[0][0]).toBe(env)
    const opts1 = openTerminal.mock.calls[0][1]
    expect(opts1).toEqual({
      cols: 120,
      rows: 36,
      projectId: 'proj-42',
      hostProjectPath: '/Users/dev/my-app'
    })
    expect('cwd' in opts1).toBe(false)

    // write / resize / destroy 转发到远程 handle
    sendWindow(wc7, 'terminal:write', { terminalId: t1, data: 'uname -a\n' })
    sendWindow(wc7, 'terminal:resize', { terminalId: t1, cols: 100, rows: 30 })
    expect(handles[0].write).toHaveBeenCalledWith('uname -a\n')
    expect(handles[0].resize).toHaveBeenCalledWith(100, 30)

    const destroyRes = invokeWindow(wc7, 'terminal:destroy', t1)
    expect(destroyRes).toEqual({ success: true })
    expect(handles[0].kill).toHaveBeenCalledTimes(1)

    // 2) 不传 projectId → 不透传 projectId / hostProjectPath
    await invokeWindow(wc7, 'terminal:create', {
      runtimeEnvId: 'uk-1',
      cwd: '/Users/dev/ignored-without-project',
      cols: 80,
      rows: 24
    })
    const opts2 = openTerminal.mock.calls[1][1]
    expect(opts2).toEqual({ cols: 80, rows: 24 })
    expect('projectId' in opts2).toBe(false)
    expect('hostProjectPath' in opts2).toBe(false)
    expect('cwd' in opts2).toBe(false)
    expect(mockState.ptySpawn).not.toHaveBeenCalled()
  })

  it('U-SVC-03 Fail-closed 错误路径：环境缺失 / 无驱动 / 无 openTerminal / openTerminal reject 均报错且绝不回退 node-pty', async () => {
    const wc7 = new FakeWebContents(7)

    // (a) runtimeEnvId 不存在
    await expect(
      invokeWindow(wc7, 'terminal:create', { runtimeEnvId: 'missing-env' })
    ).rejects.toThrow(/Runtime environment not found: missing-env/)

    // (b) env.kind 未注册驱动
    const env = makeUnikernelEnv('uk-no-driver', 'NoDriver')
    mockState.envs.set(env.id, env)
    await expect(invokeWindow(wc7, 'terminal:create', { runtimeEnvId: env.id })).rejects.toThrow(
      /does not support interactive terminals/
    )

    // (c) 驱动未实现 openTerminal
    mockState.drivers.set('unikernel', {})
    await expect(invokeWindow(wc7, 'terminal:create', { runtimeEnvId: env.id })).rejects.toThrow(
      /does not support interactive terminals/
    )

    // (d) driver.openTerminal reject
    mockState.drivers.set('unikernel', {
      openTerminal: vi.fn(async () => {
        throw new Error('guest vm crashed during pty open')
      })
    })
    await expect(invokeWindow(wc7, 'terminal:create', { runtimeEnvId: env.id })).rejects.toThrow(
      'guest vm crashed during pty open'
    )

    expect(mockState.ptySpawn).not.toHaveBeenCalled()
  })

  it('U-SVC-04 远程终端跨客户端路由隔离（Electron 窗口、网络客户端、窗口销毁后静默）', async () => {
    const env = makeUnikernelEnv('uk-route')
    mockState.envs.set(env.id, env)
    const handles: FakeRemoteHandle[] = []
    mockState.drivers.set('unikernel', {
      openTerminal: vi.fn(async () => {
        const h = createFakeRemoteHandle()
        handles.push(h)
        return h
      })
    })

    // (a) wc7 开的远程终端仅推给 wc7，wc8 收不到
    const wc7 = new FakeWebContents(7)
    const wc8 = new FakeWebContents(8)
    const { terminalId: winTermId } = (await invokeWindow(wc7, 'terminal:create', {
      runtimeEnvId: env.id
    })) as { terminalId: string }
    const winHandle = handles[0]

    winHandle.emitData('from-guest')
    expect(wc7.sent).toEqual([['terminal:data', { terminalId: winTermId, data: 'from-guest' }]])
    expect(wc8.sent).toEqual([])

    // (b) 网络客户端 net1 开的远程终端仅推给 net1，net2 与 wc7 收不到
    const conn1 = fakeConnection(netClient(1))
    const conn2 = fakeConnection(netClient(2))
    networkTransport.add(conn1)
    networkTransport.add(conn2)

    const { terminalId: netTermId } = (await callNet(netCtx(1), 'terminal:create', {
      runtimeEnvId: env.id
    })) as { terminalId: string }
    const netHandle = handles[1]

    netHandle.emitData('net-chunk')
    netHandle.emitExit(4)
    expect(conn1.sent).toStrictEqual([
      { t: 'push', channel: 'terminal:data', args: [{ terminalId: netTermId, data: 'net-chunk' }] },
      { t: 'push', channel: 'terminal:exit', args: [{ terminalId: netTermId, exitCode: 4 }] }
    ])
    expect(conn2.sent).toStrictEqual([])
    expect(wc7.sent).toHaveLength(1)

    // (c) wc7 销毁后远程输出/退出不发不抛
    wc7.destroy()
    wc7.throwOnSend = true
    expect(() => winHandle.emitData('late-data')).not.toThrow()
    expect(() => winHandle.emitExit(0)).not.toThrow()
    expect(wc7.sent).toHaveLength(1)
  })

  it('U-SVC-05 窗口关闭与网络断连清理远程 PTY 且不泄漏关闭回调', async () => {
    const env = makeUnikernelEnv('uk-cleanup')
    mockState.envs.set(env.id, env)
    const handles: FakeRemoteHandle[] = []
    mockState.drivers.set('unikernel', {
      openTerminal: vi.fn(async () => {
        const h = createFakeRemoteHandle()
        handles.push(h)
        return h
      })
    })

    // (a) destroyTerminalsByWindow(7) 只杀 wc7 的远程终端并撤掉监听，不影响 wc8
    const wc7 = new FakeWebContents(7)
    const wc8 = new FakeWebContents(8)
    await invokeWindow(wc7, 'terminal:create', { runtimeEnvId: env.id })
    const { terminalId: t8 } = (await invokeWindow(wc8, 'terminal:create', {
      runtimeEnvId: env.id
    })) as { terminalId: string }
    const h7 = handles[0]
    const h8 = handles[1]

    destroyTerminalsByWindow(7)
    expect(h7.kill).toHaveBeenCalledTimes(1)
    expect(h7.dataListenerCount()).toBe(0)
    expect(h7.exitListenerCount()).toBe(0)
    expect(h8.kill).not.toHaveBeenCalled()

    h8.emitData('wc8-ok')
    expect(wc8.sent).toEqual([['terminal:data', { terminalId: t8, data: 'wc8-ok' }]])

    // (b) 网络连接关闭时远程 PTY 恰 kill 一次、后续 terminal:write 无效
    const conn1 = fakeConnection(netClient(1))
    networkTransport.add(conn1)
    const { terminalId: tNet1 } = (await callNet(netCtx(1), 'terminal:create', {
      runtimeEnvId: env.id
    })) as { terminalId: string }
    const hNet1 = handles[2]

    callNet(netCtx(1), 'terminal:write', { terminalId: tNet1, data: 'ls\n' })
    expect(hNet1.write).toHaveBeenCalledTimes(1)

    conn1.close(1001, 'gone')
    expect(hNet1.kill).toHaveBeenCalledTimes(1)
    callNet(netCtx(1), 'terminal:write', { terminalId: tNet1, data: 'pwd\n' })
    expect(hNet1.write).toHaveBeenCalledTimes(1)

    // (c) 远程 PTY 正常退出或 terminal:destroy 后，网络连接上的关闭回调计数回到基线
    const conn2 = fakeConnection(netClient(2))
    networkTransport.add(conn2)
    const baseline = conn2.closeHandlerCount()

    await callNet(netCtx(2), 'terminal:create', { runtimeEnvId: env.id })
    const hExit = handles[3]
    expect(conn2.closeHandlerCount()).toBe(baseline + 1)
    hExit.emitExit(0)
    expect(conn2.closeHandlerCount()).toBe(baseline)

    const { terminalId: tDestroy } = (await callNet(netCtx(2), 'terminal:create', {
      runtimeEnvId: env.id
    })) as { terminalId: string }
    const hDestroy = handles[4]
    expect(conn2.closeHandlerCount()).toBe(baseline + 1)
    expect(callNet(netCtx(2), 'terminal:destroy', tDestroy)).toEqual({ success: true })
    expect(hDestroy.kill).toHaveBeenCalledTimes(1)
    expect(conn2.closeHandlerCount()).toBe(baseline)
  })

  it('U-SVC-06 创建异步等待期间客户端断开竞态：网络断开、窗口销毁与 destroyTerminalsByWindow 均立即清理', async () => {
    const env = makeUnikernelEnv('uk-race')
    mockState.envs.set(env.id, env)

    // (a) 网络客户端在 openTerminal pending 期间 conn.close()
    const dNet = deferred<FakeRemoteHandle>()
    mockState.drivers.set('unikernel', { openTerminal: vi.fn(() => dNet.promise) })

    const conn = fakeConnection(netClient(10))
    networkTransport.add(conn)
    const pendingNet = callNet(netCtx(10), 'terminal:create', {
      runtimeEnvId: env.id
    }) as Promise<{ terminalId: string }>

    conn.close(1001, 'client left')
    const hNet = createFakeRemoteHandle()
    dNet.resolve(hNet)

    await expect(pendingNet).rejects.toThrow(/disconnected/i)
    expect(hNet.kill).toHaveBeenCalledTimes(1)
    expect(hNet.dataListenerCount()).toBe(0)
    expect(hNet.exitListenerCount()).toBe(0)

    // (b-1) Electron 窗口在 openTerminal pending 期间 destroy()
    const dWinDestroy = deferred<FakeRemoteHandle>()
    mockState.drivers.set('unikernel', { openTerminal: vi.fn(() => dWinDestroy.promise) })

    const wc20 = new FakeWebContents(20)
    const pendingWinDestroy = invokeWindow(wc20, 'terminal:create', {
      runtimeEnvId: env.id
    }) as Promise<{ terminalId: string }>

    wc20.destroy()
    const hWinDestroy = createFakeRemoteHandle()
    dWinDestroy.resolve(hWinDestroy)

    await expect(pendingWinDestroy).rejects.toThrow(/disconnected/i)
    expect(hWinDestroy.kill).toHaveBeenCalledTimes(1)
    expect(hWinDestroy.dataListenerCount()).toBe(0)

    // (b-2) Electron 窗口在 openTerminal pending 期间调用 destroyTerminalsByWindow(21)
    const dWinCancel = deferred<FakeRemoteHandle>()
    mockState.drivers.set('unikernel', { openTerminal: vi.fn(() => dWinCancel.promise) })

    const wc21 = new FakeWebContents(21)
    const pendingWinCancel = invokeWindow(wc21, 'terminal:create', {
      runtimeEnvId: env.id
    }) as Promise<{ terminalId: string }>

    destroyTerminalsByWindow(21)
    const hWinCancel = createFakeRemoteHandle()
    dWinCancel.resolve(hWinCancel)

    await expect(pendingWinCancel).rejects.toThrow(/disconnected/i)
    expect(hWinCancel.kill).toHaveBeenCalledTimes(1)
    expect(hWinCancel.dataListenerCount()).toBe(0)
  })

  it('U-SVC-07 远程 PTY 在订阅 onExit 时立即同步退出：发出 terminal:exit 且不残留活跃终端与网络关闭回调', async () => {
    const env = makeUnikernelEnv('uk-sync-exit')
    mockState.envs.set(env.id, env)

    const syncHandle = createFakeRemoteHandle({ syncExitCode: 12 })
    mockState.drivers.set('unikernel', {
      openTerminal: vi.fn(async () => syncHandle)
    })

    const conn = fakeConnection(netClient(30))
    networkTransport.add(conn)
    const baseline = conn.closeHandlerCount()

    const { terminalId } = (await callNet(netCtx(30), 'terminal:create', {
      runtimeEnvId: env.id
    })) as { terminalId: string }

    expect(conn.sent).toStrictEqual([
      { t: 'push', channel: 'terminal:exit', args: [{ terminalId, exitCode: 12 }] }
    ])
    // 网络关闭回调已撤掉，回到基线
    expect(conn.closeHandlerCount()).toBe(baseline)
    // data 监听已清理
    expect(syncHandle.dataListenerCount()).toBe(0)
    // 不残留于活跃终端表：后续 write 无效
    callNet(netCtx(30), 'terminal:write', { terminalId, data: 'noop\n' })
    expect(syncHandle.write).not.toHaveBeenCalled()
  })
})
