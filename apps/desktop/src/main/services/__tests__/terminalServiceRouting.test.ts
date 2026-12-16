/**
 * 终端输出回送给**开终端的那个客户端**（统一经 `shuvix-execd` SEP v1 `ptyOpen`）。
 * 经真的 IPC 适配器与真的 `terminal:create` 处理器调用（假 ipcMain、以某个 webContents 的身份）；
 * `getLocalExecClient().ptyOpen` 为替身，测试 CH-4 与 NH-13 全部路由与生命周期不变量。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { PtyExitEvent, PtyHandle } from '@shuvix/exec-client'
import { FakeWebContents } from '../../frontend/sync/__tests__/support/ipcLinkRig'
/* eslint-disable boundaries/dependencies -- 网络客户端那一半：真的网络传输 + 假连接 */
import { createNetworkTransport, type NetworkTransport } from '../../frontend/network/transport'
import {
  fakeConnection,
  netClient,
  netCtx
} from '../../frontend/network/__tests__/support/fakeNetworkConnection'
/* eslint-enable boundaries/dependencies */
import type { ChannelDefinition, ClientContext } from '../../ipc/registry'

const encoder = new TextEncoder()

interface FakePty {
  emitData: (chunk: string) => void
  emitExit: (e: { exitCode: number }) => void
  kill: ReturnType<typeof vi.fn>
  write: ReturnType<typeof vi.fn>
  resize: ReturnType<typeof vi.fn>
}

const state = vi.hoisted(() => ({
  ptys: [] as FakePty[],
  fromId: vi.fn((_id: number): unknown => undefined)
}))

vi.mock('../../utils/execd/localExecDriver', () => ({
  getLocalExecClient: vi.fn(async () => ({
    ptyOpen: vi.fn(async (): Promise<PtyHandle> => {
      let dataCb: ((chunk: Uint8Array) => void) | undefined
      let exitCb: ((ev: PtyExitEvent) => void) | undefined
      const kill = vi.fn(async () => true)
      const write = vi.fn(async () => undefined)
      const resize = vi.fn(async () => undefined)
      const p: FakePty = {
        emitData: (chunk) => dataCb?.(encoder.encode(chunk)),
        emitExit: ({ exitCode }) =>
          exitCb?.({ pty_id: state.ptys.length, exit_code: exitCode, signal: null }),
        kill,
        write,
        resize
      }
      state.ptys.push(p)
      return {
        ptyId: state.ptys.length,
        pid: 1000 + state.ptys.length,
        write,
        resize,
        kill,
        onData: (cb) => {
          dataCb = cb
          return () => {
            if (dataCb === cb) dataCb = undefined
          }
        },
        onExit: (cb) => {
          exitCb = cb
          return () => {
            if (exitCb === cb) exitCb = undefined
          }
        }
      }
    })
  }))
}))

vi.mock('../../logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() })
}))
vi.mock('electron', () => ({
  ipcMain: { handle: vi.fn(), on: vi.fn() },
  BrowserWindow: { getAllWindows: vi.fn(() => []), fromWebContents: vi.fn(() => null) },
  webContents: { fromId: state.fromId }
}))

type IpcListener = (event: unknown, ...args: unknown[]) => unknown

let handled: Map<string, IpcListener>
let destroyTerminalsByWindow: (windowId: number) => void
let networkTransport: NetworkTransport
let definitions: () => readonly ChannelDefinition[]

beforeEach(async () => {
  vi.resetModules()
  state.ptys.length = 0
  handled = new Map()
  /* eslint-disable boundaries/dependencies -- 从服务侧经真 IPC 适配器测试 */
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
    on: () => {}
  } as never)
  registerTerminalHandlers()
  state.fromId.mockImplementation(() => new FakeWebContents(-99))
})

async function createFrom(sender: FakeWebContents): Promise<{ terminalId: string; pty: FakePty }> {
  const listener = handled.get('terminal:create')
  if (!listener) throw new Error('terminal:create not registered')
  const before = state.ptys.length
  const result = (await listener({ sender }, { cwd: '/tmp', cols: 80, rows: 24 })) as {
    terminalId: string
  }
  expect(state.ptys.length).toBe(before + 1)
  return { terminalId: result.terminalId, pty: state.ptys[before] }
}

describe('CH-4 终端输出回送给开它的客户端', () => {
  it('CH-4 (a) invoke 返回之后的输出 / 退出 → wc7.send，别的窗口什么也收不到', async () => {
    const wc7 = new FakeWebContents(7)
    const wc8 = new FakeWebContents(8)
    const { terminalId, pty } = await createFrom(wc7)
    expect(typeof terminalId).toBe('string')
    expect(wc7.sent).toEqual([])

    pty.emitData('hello')
    pty.emitData('world')
    pty.emitExit({ exitCode: 3 })
    expect(wc7.sent).toEqual([
      ['terminal:data', { terminalId, data: 'hello' }],
      ['terminal:data', { terminalId, data: 'world' }],
      ['terminal:exit', { terminalId, exitCode: 3 }]
    ])
    expect(wc8.sent).toEqual([])
  })

  it('CH-4 (b) wc7 销毁之后：输出 / 退出都不再发、不抛', async () => {
    const wc7 = new FakeWebContents(7)
    const { terminalId, pty } = await createFrom(wc7)
    pty.emitData('before')
    wc7.destroy()
    wc7.throwOnSend = true
    expect(() => pty.emitData('after')).not.toThrow()
    expect(() => pty.emitExit({ exitCode: 0 })).not.toThrow()
    expect(wc7.sent).toEqual([['terminal:data', { terminalId, data: 'before' }]])
  })

  it('CH-4 (c) destroyTerminalsByWindow(7) 只杀 wc7 开的终端；wc8 的照旧回送', async () => {
    const wc7 = new FakeWebContents(7)
    const wc8 = new FakeWebContents(8)
    const a = await createFrom(wc7)
    const b = await createFrom(wc7)
    const c = await createFrom(wc8)

    destroyTerminalsByWindow(7)
    expect(a.pty.kill).toHaveBeenCalledTimes(1)
    expect(b.pty.kill).toHaveBeenCalledTimes(1)
    expect(c.pty.kill).not.toHaveBeenCalled()

    destroyTerminalsByWindow(7)
    expect(a.pty.kill).toHaveBeenCalledTimes(1)
    expect(b.pty.kill).toHaveBeenCalledTimes(1)

    destroyTerminalsByWindow(9)
    expect(c.pty.kill).not.toHaveBeenCalled()

    c.pty.emitData('still here')
    expect(wc8.sent).toEqual([['terminal:data', { terminalId: c.terminalId, data: 'still here' }]])
    expect(wc7.sent).toEqual([])
  })
})

describe('NH-13 网络客户端开的终端', () => {
  const call = (ctx: ClientContext, channel: string, ...args: unknown[]): unknown => {
    const definition = definitions().find((d) => d.channel === channel)
    if (!definition) throw new Error(`no definition for ${channel}`)
    return definition.fn(ctx, ...args)
  }

  async function createFromNet(): Promise<{ terminalId: string; pty: FakePty }> {
    const before = state.ptys.length
    const result = (await call(netCtx(1), 'terminal:create', {
      cwd: '/tmp',
      cols: 80,
      rows: 24
    })) as { terminalId: string }
    expect(state.ptys.length).toBe(before + 1)
    return { terminalId: result.terminalId, pty: state.ptys[before] }
  }

  it('NH-13 (a) 输出 / 退出 → 那条连接收到推送', async () => {
    const conn = fakeConnection(netClient(1))
    networkTransport.add(conn)
    const { terminalId, pty } = await createFromNet()
    pty.emitData('hello')
    pty.emitExit({ exitCode: 2 })
    expect(conn.sent).toStrictEqual([
      { t: 'push', channel: 'terminal:data', args: [{ terminalId, data: 'hello' }] },
      { t: 'push', channel: 'terminal:exit', args: [{ terminalId, exitCode: 2 }] }
    ])
  })

  it('NH-13 (b) 连接关了 → pty 恰 kill 一次；之后 terminal:write 到不了它', async () => {
    const conn = fakeConnection(netClient(1))
    networkTransport.add(conn)
    const { terminalId, pty } = await createFromNet()
    call(netCtx(1), 'terminal:write', { terminalId, data: 'ls\n' })
    expect(pty.write).toHaveBeenCalledTimes(1)
    conn.close(1001, 'gone')
    expect(pty.kill).toHaveBeenCalledTimes(1)
    call(netCtx(1), 'terminal:write', { terminalId, data: 'pwd\n' })
    expect(pty.write).toHaveBeenCalledTimes(1)
    expect(() => pty.emitData('late')).not.toThrow()
    expect(conn.sent).toStrictEqual([])
  })

  it('NH-13 (c) 窗口开的终端不受网络连接关闭的影响', async () => {
    const conn = fakeConnection(netClient(1))
    networkTransport.add(conn)
    const wc7 = new FakeWebContents(7)
    const win = await createFrom(wc7)
    const net = await createFromNet()
    conn.close(1001, 'gone')
    expect(net.pty.kill).toHaveBeenCalledTimes(1)
    expect(win.pty.kill).not.toHaveBeenCalled()
    win.pty.emitData('still')
    expect(wc7.sent).toEqual([['terminal:data', { terminalId: win.terminalId, data: 'still' }]])
  })

  it('NH-13 (d) 开终端时客户端已经没了 → 拒绝创建并清理 PTY', async () => {
    await expect(createFromNet()).rejects.toThrow(/disconnected/)
    expect(state.ptys[0]?.kill).toHaveBeenCalledTimes(1)
  })

  it('NH-13 (e) 退出 / 销毁时撤掉连接上的关闭回调', async () => {
    const conn = fakeConnection(netClient(1))
    networkTransport.add(conn)
    const baseline = conn.closeHandlerCount()
    const exited = await createFromNet()
    expect(conn.closeHandlerCount()).toBe(baseline + 1)
    exited.pty.emitExit({ exitCode: 0 })
    expect(conn.closeHandlerCount()).toBe(baseline)

    const destroyed = await createFromNet()
    expect(conn.closeHandlerCount()).toBe(baseline + 1)
    expect(call(netCtx(1), 'terminal:destroy', destroyed.terminalId)).toEqual({ success: true })
    expect(destroyed.pty.kill).toHaveBeenCalledTimes(1)
    expect(conn.closeHandlerCount()).toBe(baseline)

    conn.close(1000, 'bye')
    expect(exited.pty.kill).not.toHaveBeenCalled()
    expect(destroyed.pty.kill).toHaveBeenCalledTimes(1)
  })
})
