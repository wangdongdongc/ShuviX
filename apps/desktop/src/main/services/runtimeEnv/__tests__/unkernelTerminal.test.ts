/**
 * SRI Layer 3 交互式 PTY 能力单测（UnkernelManager.openTerminal）。
 *
 * 通过替身 ChildProcess + 真实双向 RpcChannel 驱动 `UnkernelManager`，覆盖：
 *   U-L3-01 无项目上下文的远程 PTY 全生命周期（open / write / resize / data / exit / kill）
 *   U-L3-02 带项目上下文的工作区挂载与 cwd 映射（rw / ro / none）
 *   U-L3-03 早期首屏输出与早期退出缓冲回放不丢失
 *   U-L3-04 环境停止与子进程崩溃触发活跃 PTY 退出，且隔离其他环境
 *   U-L3-05 边界与错误处理（非 unikernel、ptyOpen 失败、关闭后静默忽略、退订、listener 抛错隔离）
 *   U-L3-06 同环境多终端并发隔离
 */
import { EventEmitter } from 'node:events'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_ENVIRONMENT_CAPABILITIES,
  DEFAULT_UNIKERNEL_CONFIG,
  HOST_ENVIRONMENT_ID,
  type RuntimeEnvironment,
  type UnikernelMountMode
} from '@shuvix/chat-protocol/runtimeEnvironment'
import { RpcChannel } from '../channel'

interface FakeHostPeer {
  child: EventEmitter & {
    stdin: { destroyed: boolean; write: ReturnType<typeof vi.fn>; end: ReturnType<typeof vi.fn> }
    stdout: EventEmitter & { setEncoding: ReturnType<typeof vi.fn> }
    stderr: EventEmitter & { setEncoding: ReturnType<typeof vi.fn> }
    kill: ReturnType<typeof vi.fn>
  }
  channel: RpcChannel
  notifies: Array<{ method: string; params: unknown }>
  requests: Array<{ method: string; params: unknown }>
  bootHandler: (params: unknown) => Promise<unknown> | unknown
  mountHandler: (params: unknown) => Promise<unknown> | unknown
  ptyOpenHandler: (params: unknown) => Promise<unknown> | unknown
  stopHandler: (params: unknown) => Promise<unknown> | unknown
}

const spawnState = vi.hoisted(() => ({
  peers: [] as FakeHostPeer[],
  nextPeerSetup: null as ((peer: FakeHostPeer) => void) | null
}))

vi.mock('node:child_process', () => ({
  spawn: vi.fn(() => {
    const child = new EventEmitter() as FakeHostPeer['child']
    const stdout = Object.assign(new EventEmitter(), { setEncoding: vi.fn() })
    const stderr = Object.assign(new EventEmitter(), { setEncoding: vi.fn() })

    const peer: FakeHostPeer = {
      child,
      channel: null as unknown as RpcChannel,
      notifies: [],
      requests: [],
      bootHandler: () => ({ ok: true }),
      mountHandler: (params) => {
        const p = params as { projectId: string }
        return { guestPath: `/workspace/${p.projectId}` }
      },
      ptyOpenHandler: (params) => {
        const p = params as { ptyId: string }
        return { ptyId: p.ptyId }
      },
      stopHandler: () => ({ ok: true })
    }

    const remoteChannel = new RpcChannel({
      writeLine: (line) => {
        stdout.emit('data', line + '\n')
      }
    })
    peer.channel = remoteChannel

    remoteChannel.onRequest('host.boot', (params) => {
      peer.requests.push({ method: 'host.boot', params })
      return peer.bootHandler(params)
    })
    remoteChannel.onRequest('host.mountProject', (params) => {
      peer.requests.push({ method: 'host.mountProject', params })
      return peer.mountHandler(params)
    })
    remoteChannel.onRequest('host.ptyOpen', (params) => {
      peer.requests.push({ method: 'host.ptyOpen', params })
      return peer.ptyOpenHandler(params)
    })
    remoteChannel.onRequest('host.stop', (params) => {
      peer.requests.push({ method: 'host.stop', params })
      return peer.stopHandler(params)
    })
    remoteChannel.onFallbackNotify((method, params) => {
      peer.notifies.push({ method, params })
    })

    const stdin = {
      destroyed: false,
      write: vi.fn((chunk: string) => {
        remoteChannel.feed(chunk)
        return true
      }),
      end: vi.fn(() => {
        stdin.destroyed = true
      })
    }

    child.stdin = stdin
    child.stdout = stdout
    child.stderr = stderr
    child.kill = vi.fn()

    spawnState.nextPeerSetup?.(peer)
    spawnState.nextPeerSetup = null
    spawnState.peers.push(peer)
    return child
  })
}))

vi.mock('node:fs', async () => {
  const actual = await vi.importActual<typeof import('node:fs')>('node:fs')
  return {
    ...actual,
    // 让 isPreparedOnDisk 直接返回 true（data.img 存在、无 .provisioned），跳过 prepare 子进程
    existsSync: vi.fn((p: string) => String(p).endsWith('data.img'))
  }
})

vi.mock('../../../logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() })
}))

vi.mock('../../../utils/paths', () => ({
  getDefaultEnvironmentsDir: () => '/tmp/shuvix-test-envs'
}))

import { UnkernelManager } from '../unkernelManager'

function makeEnv(id: string, mountMode: UnikernelMountMode = 'rw'): RuntimeEnvironment {
  return {
    id,
    name: `Env ${id}`,
    kind: 'unikernel',
    builtin: false,
    config: { ...DEFAULT_UNIKERNEL_CONFIG, mountMode },
    capabilities: { ...DEFAULT_ENVIRONMENT_CAPABILITIES },
    createdAt: 1000,
    updatedAt: 1000
  }
}

let manager: UnkernelManager

beforeEach(() => {
  spawnState.peers.length = 0
  spawnState.nextPeerSetup = null
  manager = new UnkernelManager({ hostScriptPath: '/fake/unkernelHost.js' })
})

afterEach(async () => {
  await manager.stopAll()
})

describe('UnkernelManager SRI Layer 3 交互式 PTY', () => {
  it('U-L3-01 无项目上下文的远程 PTY 全生命周期', async () => {
    const env = makeEnv('env-basic')
    const handle = await manager.openTerminal(env, { cols: 120, rows: 36 })

    expect(spawnState.peers).toHaveLength(1)
    const peer = spawnState.peers[0]

    expect(peer.requests.map((r) => r.method)).toEqual(['host.boot', 'host.ptyOpen'])
    const openParams = peer.requests[1].params as Record<string, unknown>
    expect(typeof openParams.ptyId).toBe('string')
    expect(openParams.cols).toBe(120)
    expect(openParams.rows).toBe(36)
    expect('cwd' in openParams).toBe(false)
    const ptyId = openParams.ptyId as string

    // write / resize
    handle.write('echo hi\n')
    handle.resize(100, 40)
    expect(peer.notifies).toEqual([
      { method: 'host.ptyWrite', params: { ptyId, data: 'echo hi\n' } },
      { method: 'host.ptyResize', params: { ptyId, cols: 100, rows: 40 } }
    ])

    // 远端 ptyData → onData
    const received: string[] = []
    handle.onData((chunk) => received.push(chunk))
    peer.channel.notify('host.ptyData', { ptyId, data: 'hi\r\n' })
    expect(received).toEqual(['hi\r\n'])

    // kill → host.ptyClose
    handle.kill()
    expect(peer.notifies[2]).toEqual({ method: 'host.ptyClose', params: { ptyId } })

    // 另开一个 PTY 验证远端 host.ptyExit → onExit
    const handle2 = await manager.openTerminal(env, { cols: 80, rows: 24 })
    const ptyId2 = (peer.requests[2].params as { ptyId: string }).ptyId
    const exits: Array<{ exitCode: number }> = []
    handle2.onExit((info) => exits.push(info))
    peer.channel.notify('host.ptyExit', { ptyId: ptyId2, exitCode: 42 })
    expect(exits).toEqual([{ exitCode: 42 }])
  })

  it('U-L3-02 (a) mountMode 为 rw / ro 时先挂载工作区并将 guestPath 传入 ptyOpen.cwd', async () => {
    // rw 模式
    const rwEnv = makeEnv('env-rw', 'rw')
    await manager.openTerminal(rwEnv, {
      cols: 80,
      rows: 24,
      projectId: 'proj-rw',
      hostProjectPath: '/Users/dev/repo-rw'
    })
    const rwPeer = spawnState.peers[0]
    expect(rwPeer.requests.map((r) => r.method)).toEqual([
      'host.boot',
      'host.mountProject',
      'host.ptyOpen'
    ])
    expect(rwPeer.requests[1].params).toEqual({
      projectId: 'proj-rw',
      hostPath: '/Users/dev/repo-rw',
      readOnly: false
    })
    expect((rwPeer.requests[2].params as Record<string, unknown>).cwd).toBe('/workspace/proj-rw')

    // ro 模式
    const roEnv = makeEnv('env-ro', 'ro')
    await manager.openTerminal(roEnv, {
      cols: 80,
      rows: 24,
      projectId: 'proj-ro',
      hostProjectPath: '/Users/dev/repo-ro'
    })
    const roPeer = spawnState.peers[1]
    expect(roPeer.requests.map((r) => r.method)).toEqual([
      'host.boot',
      'host.mountProject',
      'host.ptyOpen'
    ])
    expect(roPeer.requests[1].params).toEqual({
      projectId: 'proj-ro',
      hostPath: '/Users/dev/repo-ro',
      readOnly: true
    })
    expect((roPeer.requests[2].params as Record<string, unknown>).cwd).toBe('/workspace/proj-ro')
  })

  it('U-L3-02 (b) mountMode 为 none 时不挂载且不把宿主机路径透传为 ptyOpen.cwd', async () => {
    const noneEnv = makeEnv('env-none', 'none')
    await manager.openTerminal(noneEnv, {
      cols: 80,
      rows: 24,
      projectId: 'proj-none',
      hostProjectPath: '/Users/dev/secret-host-path'
    })
    const peer = spawnState.peers[0]
    expect(peer.requests.map((r) => r.method)).toEqual(['host.boot', 'host.ptyOpen'])
    const openParams = peer.requests[1].params as Record<string, unknown>
    expect('cwd' in openParams).toBe(false)
  })

  it('U-L3-03 早期首屏输出与早期退出缓冲回放不丢失', async () => {
    const env = makeEnv('env-early')
    spawnState.nextPeerSetup = (peer) => {
      peer.ptyOpenHandler = (params) => {
        const { ptyId } = params as { ptyId: string }
        // 在 host.ptyOpen 响应返回之前，远端就先推了多段输出和退出
        peer.channel.notify('host.ptyData', { ptyId, data: 'Welcome to Alpine\r\n' })
        peer.channel.notify('host.ptyData', { ptyId, data: '/ # ' })
        peer.channel.notify('host.ptyExit', { ptyId, exitCode: 7 })
        return { ptyId }
      }
    }

    const handle = await manager.openTerminal(env, { cols: 80, rows: 24 })

    const chunks: string[] = []
    handle.onData((data) => chunks.push(data))
    expect(chunks).toEqual(['Welcome to Alpine\r\n', '/ # '])

    const exits: Array<{ exitCode: number }> = []
    handle.onExit((info) => exits.push(info))
    expect(exits).toEqual([{ exitCode: 7 }])
  })

  it('U-L3-04 环境停止与子进程崩溃触发活跃 PTY 退出，另一环境不受影响', async () => {
    const envA = makeEnv('env-a')
    const envB = makeEnv('env-b')
    const envC = makeEnv('env-c')

    const a1 = await manager.openTerminal(envA, { cols: 80, rows: 24 })
    const a2 = await manager.openTerminal(envA, { cols: 80, rows: 24 })
    const b1 = await manager.openTerminal(envB, { cols: 80, rows: 24 })
    const c1 = await manager.openTerminal(envC, { cols: 80, rows: 24 })
    const c2 = await manager.openTerminal(envC, { cols: 80, rows: 24 })

    const peerB = spawnState.peers[1]
    const peerC = spawnState.peers[2]
    const b1PtyId = (peerB.requests[1].params as { ptyId: string }).ptyId

    const exitsA1: number[] = []
    const exitsA2: number[] = []
    const exitsB1: number[] = []
    const exitsC1: number[] = []
    const exitsC2: number[] = []
    const dataB1: string[] = []

    a1.onExit((e) => exitsA1.push(e.exitCode))
    a2.onExit((e) => exitsA2.push(e.exitCode))
    b1.onExit((e) => exitsB1.push(e.exitCode))
    b1.onData((d) => dataB1.push(d))
    c1.onExit((e) => exitsC1.push(e.exitCode))
    c2.onExit((e) => exitsC2.push(e.exitCode))

    // (a) manager.stop(envA.id) → envA 的 2 个 PTY 收到 exitCode: 0
    await manager.stop(envA.id)
    expect(exitsA1).toEqual([0])
    expect(exitsA2).toEqual([0])
    expect(exitsB1).toEqual([])

    // (b) envC 子进程意外 exit(137) → envC 的 2 个 PTY 收到 exitCode: 137
    peerC.child.emit('exit', 137, null)
    expect(exitsC1).toEqual([137])
    expect(exitsC2).toEqual([137])

    // (c) envB 活跃 PTY 不受影响，仍可正常收发
    expect(exitsB1).toEqual([])
    peerB.channel.notify('host.ptyData', { ptyId: b1PtyId, data: 'still alive' })
    expect(dataB1).toEqual(['still alive'])
  })

  it('U-L3-05 边界与错误处理', async () => {
    // (a) 非 unikernel 环境调用 openTerminal reject
    const hostEnv: RuntimeEnvironment = {
      id: HOST_ENVIRONMENT_ID,
      name: 'Host',
      kind: 'host',
      builtin: true,
      capabilities: { ...DEFAULT_ENVIRONMENT_CAPABILITIES },
      createdAt: 0,
      updatedAt: 0
    }
    await expect(manager.openTerminal(hostEnv, { cols: 80, rows: 24 })).rejects.toThrow(
      /not a unikernel/i
    )

    // (b) host.ptyOpen reject 时不残留活跃 PTY
    const env = makeEnv('env-edge')
    let failNextOpen = true
    spawnState.nextPeerSetup = (peer) => {
      peer.ptyOpenHandler = (params) => {
        if (failNextOpen) {
          failNextOpen = false
          throw new Error('pty spawn failed')
        }
        return { ptyId: (params as { ptyId: string }).ptyId }
      }
    }
    await expect(manager.openTerminal(env, { cols: 80, rows: 24 })).rejects.toThrow(
      'pty spawn failed'
    )
    const peer = spawnState.peers[0]
    const failedPtyId = (peer.requests[1].params as { ptyId: string }).ptyId
    // 远端再推该 failedPtyId 的数据/退出不应抛错
    expect(() => {
      peer.channel.notify('host.ptyData', { ptyId: failedPtyId, data: 'ghost' })
      peer.channel.notify('host.ptyExit', { ptyId: failedPtyId, exitCode: 1 })
    }).not.toThrow()

    // (c) kill() 后再调 write / resize / 重复 kill() 静默忽略且不再发 RPC 通知
    const hKill = await manager.openTerminal(env, { cols: 80, rows: 24 })
    peer.notifies.length = 0
    hKill.kill()
    expect(peer.notifies).toHaveLength(1)
    expect(peer.notifies[0].method).toBe('host.ptyClose')
    hKill.write('after-kill')
    hKill.resize(90, 30)
    hKill.kill()
    expect(peer.notifies).toHaveLength(1)

    // 远端退出后再调 write / resize 同样静默忽略
    const hExited = await manager.openTerminal(env, { cols: 80, rows: 24 })
    const exitedPtyId = (peer.requests[3].params as { ptyId: string }).ptyId
    peer.notifies.length = 0
    peer.channel.notify('host.ptyExit', { ptyId: exitedPtyId, exitCode: 0 })
    hExited.write('after-exit')
    hExited.resize(90, 30)
    expect(peer.notifies).toEqual([])

    // (d) onData / onExit 退订函数生效 + (e) 单个 listener 抛错不阻断其他 listener
    const hSub = await manager.openTerminal(env, { cols: 80, rows: 24 })
    const subPtyId = (peer.requests[4].params as { ptyId: string }).ptyId

    const dataA: string[] = []
    const dataB: string[] = []
    const unsubDataA = hSub.onData((d) => dataA.push(d))
    hSub.onData(() => {
      throw new Error('boom data')
    })
    hSub.onData((d) => dataB.push(d))

    peer.channel.notify('host.ptyData', { ptyId: subPtyId, data: 'first' })
    unsubDataA()
    peer.channel.notify('host.ptyData', { ptyId: subPtyId, data: 'second' })
    expect(dataA).toEqual(['first'])
    expect(dataB).toEqual(['first', 'second'])

    const exitA: number[] = []
    const exitB: number[] = []
    const unsubExitA = hSub.onExit((e) => exitA.push(e.exitCode))
    hSub.onExit(() => {
      throw new Error('boom exit')
    })
    hSub.onExit((e) => exitB.push(e.exitCode))
    unsubExitA()

    peer.channel.notify('host.ptyExit', { ptyId: subPtyId, exitCode: 9 })
    expect(exitA).toEqual([])
    expect(exitB).toEqual([9])
  })

  it('U-L3-06 同环境多终端并发隔离', async () => {
    const env = makeEnv('env-multi')
    const p1 = await manager.openTerminal(env, { cols: 80, rows: 24 })
    const p2 = await manager.openTerminal(env, { cols: 80, rows: 24 })

    const peer = spawnState.peers[0]
    const ptyId1 = (peer.requests[1].params as { ptyId: string }).ptyId
    const ptyId2 = (peer.requests[2].params as { ptyId: string }).ptyId
    expect(ptyId1).not.toBe(ptyId2)

    const out1: string[] = []
    const out2: string[] = []
    const exit1: number[] = []
    const exit2: number[] = []
    p1.onData((d) => out1.push(d))
    p2.onData((d) => out2.push(d))
    p1.onExit((e) => exit1.push(e.exitCode))
    p2.onExit((e) => exit2.push(e.exitCode))

    peer.channel.notify('host.ptyData', { ptyId: ptyId1, data: 'only-1' })
    peer.channel.notify('host.ptyData', { ptyId: ptyId2, data: 'only-2' })
    expect(out1).toEqual(['only-1'])
    expect(out2).toEqual(['only-2'])

    // kill p1 不影响 p2
    peer.notifies.length = 0
    p1.kill()
    expect(peer.notifies).toEqual([{ method: 'host.ptyClose', params: { ptyId: ptyId1 } }])

    peer.channel.notify('host.ptyData', { ptyId: ptyId2, data: 'still-2' })
    peer.channel.notify('host.ptyExit', { ptyId: ptyId2, exitCode: 5 })
    expect(out1).toEqual(['only-1'])
    expect(out2).toEqual(['only-2', 'still-2'])
    expect(exit1).toEqual([])
    expect(exit2).toEqual([5])
  })
})
