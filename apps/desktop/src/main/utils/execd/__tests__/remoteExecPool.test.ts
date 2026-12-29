/**
 * `RemoteExecPool` 连接池生命周期测试（C-02..C-06）：
 * - C-02: ensureClient 建连失败时状态流转 booting -> error
 * - C-03: 并发 ensureClient 去重，只建立一条连接
 * - C-04: 状态通知 booting -> running，对端断开 onClose -> stopped，再次调用懒重连
 * - C-05: disconnect / disconnectAll 只调 client.close()，严禁调 client.shutdown()
 * - C-06: 建连途中 disconnect 丢弃迟到连接；spec 变更时先断开再重连
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { RuntimeEnvironmentStatus } from '@shuvix/chat-protocol/runtimeEnvironment'
import type { ExecClient, SysInfo } from '@shuvix/exec-client'

const mocks = vi.hoisted(() => ({
  connectNodeExecdEndpoint: vi.fn()
}))

vi.mock('../../../logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() })
}))

vi.mock('../nodeTransports', () => ({
  connectNodeExecdEndpoint: (...args: unknown[]) => mocks.connectNodeExecdEndpoint(...args)
}))

import { RemoteExecPool } from '../remoteExecPool'

interface FakeExecClient {
  client: ExecClient
  close: ReturnType<typeof vi.fn>
  shutdown: ReturnType<typeof vi.fn>
  triggerClose: (reason?: string) => void
}

function makeFakeClient(label = 'c1'): FakeExecClient {
  let closed = false
  const closeListeners = new Set<(reason?: string) => void>()
  const close = vi.fn(() => {
    closed = true
  })
  const shutdown = vi.fn(async () => undefined)
  const info: SysInfo = {
    protocol: 1,
    version: `0.1.0-${label}`,
    os: 'linux',
    arch: 'x64',
    shell: '/bin/bash',
    home_dir: '/home/shuvix',
    temp_dir: '/tmp',
    workspace_root: '/workspace',
    pid: 100,
    max_frame_bytes: 16 * 1024 * 1024,
    capabilities: ['fs', 'exec', 'pty']
  }
  const client = {
    info,
    get isClosed() {
      return closed
    },
    close,
    shutdown,
    onClose(cb: (reason?: string) => void) {
      closeListeners.add(cb)
      return () => closeListeners.delete(cb)
    }
  } as unknown as ExecClient
  return {
    client,
    close,
    shutdown,
    triggerClose(reason = 'peer reset') {
      closed = true
      for (const cb of [...closeListeners]) cb(reason)
    }
  }
}

beforeEach(() => {
  mocks.connectNodeExecdEndpoint.mockReset()
})

describe('RemoteExecPool 生命周期与不杀远端约束（C-02..C-06）', () => {
  it('C-02 ensureClient 建连失败时状态从 booting 流转为 error，并记录错误原因', async () => {
    const pool = new RemoteExecPool()
    const statuses: RuntimeEnvironmentStatus[] = []
    pool.onStatusChange((st) => statuses.push(st))

    mocks.connectNodeExecdEndpoint.mockRejectedValueOnce(new Error('ECONNREFUSED'))

    await expect(
      pool.ensureClient('host', { endpoint: 'tcp://runner:7767', pskHex: 'a'.repeat(64) })
    ).rejects.toThrow('ECONNREFUSED')

    expect(statuses.map((s) => s.phase)).toEqual(['booting', 'error'])
    expect(statuses[1]).toMatchObject({
      envId: 'host',
      phase: 'error',
      detail: 'tcp://runner:7767',
      error: 'ECONNREFUSED'
    })
    expect(pool.getClient('host')).toBeUndefined()
    expect(pool.runningEnvIds()).toEqual([])
  })

  it('C-03 并发 ensureClient 去重：并行调用共享同一次建连并返回同一实例', async () => {
    const pool = new RemoteExecPool()
    const fake = makeFakeClient('shared')
    let resolveConnect!: (c: ExecClient) => void
    mocks.connectNodeExecdEndpoint.mockImplementationOnce(
      () =>
        new Promise<ExecClient>((resolve) => {
          resolveConnect = resolve
        })
    )

    const spec = { endpoint: 'tcp://runner:7767', pskHex: 'b'.repeat(64) }
    const p1 = pool.ensureClient('host', spec)
    const p2 = pool.ensureClient('host', spec)
    const p3 = pool.ensureClient('host', spec)

    expect(mocks.connectNodeExecdEndpoint).toHaveBeenCalledTimes(1)
    resolveConnect(fake.client)

    const [c1, c2, c3] = await Promise.all([p1, p2, p3])
    expect(c1).toBe(fake.client)
    expect(c2).toBe(fake.client)
    expect(c3).toBe(fake.client)
    expect(pool.peekSysInfo('host')?.version).toBe('0.1.0-shared')
  })

  it('C-04 状态流转 booting -> running，对端 onClose -> stopped，再次调用透明懒重连', async () => {
    const pool = new RemoteExecPool()
    const phases: string[] = []
    const unsub = pool.onStatusChange((st) => phases.push(st.phase))

    const first = makeFakeClient('first')
    const second = makeFakeClient('second')
    mocks.connectNodeExecdEndpoint
      .mockResolvedValueOnce(first.client)
      .mockResolvedValueOnce(second.client)

    const spec = { endpoint: 'unix:///run/shuvix/execd.sock', pskHex: 'c'.repeat(64) }
    const c1 = await pool.ensureClient('host', spec)
    expect(c1).toBe(first.client)
    expect(pool.runningEnvIds()).toEqual(['host'])

    // 模拟对端断开
    first.triggerClose('socket closed')
    expect(pool.getClient('host')).toBeUndefined()
    expect(pool.getStatus('host').phase).toBe('stopped')
    expect(pool.getStatus('host').error).toBe('socket closed')
    expect(pool.runningEnvIds()).toEqual([])

    // 再次 ensureClient 自动懒重连
    const c2 = await pool.ensureClient('host', spec)
    expect(c2).toBe(second.client)
    expect(mocks.connectNodeExecdEndpoint).toHaveBeenCalledTimes(2)
    expect(phases).toEqual(['booting', 'running', 'stopped', 'booting', 'running'])
    unsub()
  })

  it('C-05 断开绝不杀远端守护进程：disconnect / disconnectAll 只调 client.close()，严禁调 client.shutdown()', async () => {
    const pool = new RemoteExecPool()
    const cHost = makeFakeClient('host')
    const cExtra = makeFakeClient('extra')
    mocks.connectNodeExecdEndpoint
      .mockResolvedValueOnce(cHost.client)
      .mockResolvedValueOnce(cExtra.client)

    await pool.ensureClient('host', { endpoint: 'tcp://runner-1:7767' })
    await pool.ensureClient('remote-2', { endpoint: 'tcp://runner-2:7767' })
    expect(pool.runningEnvIds().sort()).toEqual(['host', 'remote-2'])

    await pool.disconnect('host')
    expect(cHost.close).toHaveBeenCalledTimes(1)
    expect(cHost.shutdown).not.toHaveBeenCalled()
    expect(pool.getStatus('host').phase).toBe('stopped')
    expect(pool.getClient('host')).toBeUndefined()

    await pool.disconnectAll()
    expect(cExtra.close).toHaveBeenCalledTimes(1)
    expect(cExtra.shutdown).not.toHaveBeenCalled()
    expect(pool.runningEnvIds()).toEqual([])
  })

  it('C-06 建连途中 disconnect 丢弃迟到连接；spec 变更时先断开旧连接再重连', async () => {
    const pool = new RemoteExecPool()

    // 1. 建连途中 disconnect：迟到连接被立即 close() 且不会入池
    const lateClient = makeFakeClient('late')
    let resolveLate!: (c: ExecClient) => void
    mocks.connectNodeExecdEndpoint.mockImplementationOnce(
      () =>
        new Promise<ExecClient>((resolve) => {
          resolveLate = resolve
        })
    )

    const inFlight = pool.ensureClient('host', { endpoint: 'tcp://runner-a:7767' })
    const disconnectPromise = pool.disconnect('host')
    resolveLate(lateClient.client)

    await expect(inFlight).rejects.toThrow(/disconnected while connecting/i)
    await disconnectPromise
    expect(lateClient.close).toHaveBeenCalledTimes(1)
    expect(lateClient.shutdown).not.toHaveBeenCalled()
    expect(pool.getClient('host')).toBeUndefined()
    expect(pool.getStatus('host').phase).toBe('stopped')

    // 2. spec 变更（endpoint / pskHex / authToken 任一变化）：先断开旧连接再重连
    const first = makeFakeClient('v1')
    const second = makeFakeClient('v2')
    const third = makeFakeClient('v3')
    mocks.connectNodeExecdEndpoint
      .mockResolvedValueOnce(first.client)
      .mockResolvedValueOnce(second.client)
      .mockResolvedValueOnce(third.client)

    const c1 = await pool.ensureClient('host', {
      endpoint: 'tcp://runner-a:7767',
      pskHex: 'a'.repeat(64)
    })
    expect(c1).toBe(first.client)

    // 更改 pskHex 触发断开重连
    const c2 = await pool.ensureClient('host', {
      endpoint: 'tcp://runner-a:7767',
      pskHex: 'b'.repeat(64)
    })
    expect(first.close).toHaveBeenCalledTimes(1)
    expect(first.shutdown).not.toHaveBeenCalled()
    expect(c2).toBe(second.client)

    // 更改 endpoint 触发断开重连
    const c3 = await pool.ensureClient('host', {
      endpoint: 'unix:///run/shuvix/execd.sock',
      pskHex: 'b'.repeat(64)
    })
    expect(second.close).toHaveBeenCalledTimes(1)
    expect(second.shutdown).not.toHaveBeenCalled()
    expect(c3).toBe(third.client)
  })
})
