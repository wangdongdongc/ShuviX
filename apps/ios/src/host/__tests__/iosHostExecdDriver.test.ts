/**
 * `iosHostExecdDriver` 单测：base64 纯函数、原生 `ShuviXHostExecd` ByteDuplex 桥（默认构造路径）
 * 与 `ensureClient` 状态机/单飞/重连契约。原生插件与 `connectExecdDuplex` 在模块边界替身化。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ExecClient } from '@shuvix/exec-client'
import type { ByteDuplex } from '@shuvix/exec-client'

type HostEv = { handleId: string; data?: string; closed?: boolean }

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const mocks = vi.hoisted(() => {
  const listeners: Array<(ev: HostEv) => void> = []
  const removeListener = vi.fn(async () => undefined)
  const hostPlugin = {
    start: vi.fn(async (opts: { handleId: string; pskHex: string }) => ({
      handleId: opts.handleId
    })),
    write: vi.fn(async (_opts: { handleId: string; data: string }) => undefined),
    close: vi.fn(async (_opts: { handleId: string }) => undefined),
    addListener: vi.fn(async (_event: string, cb: (ev: HostEv) => void) => {
      listeners.push(cb)
      return { remove: removeListener }
    })
  }
  const fsPlugin: {
    basePath: ReturnType<typeof vi.fn<() => Promise<{ path: string }>>>
    workspacePaths?: ReturnType<typeof vi.fn<() => Promise<Record<string, unknown>>>>
  } = {
    basePath: vi.fn(async () => ({ path: '/var/mobile/.../Documents/我的 Library/shuvix///' }))
  }
  const connectExecdDuplex = vi.fn()
  const registerPlugin = vi.fn((name: string) => (name === 'ShuviXFs' ? fsPlugin : hostPlugin))
  return { listeners, removeListener, hostPlugin, fsPlugin, connectExecdDuplex, registerPlugin }
})

vi.mock('@capacitor/core', () => ({
  Capacitor: { isNativePlatform: () => true },
  registerPlugin: mocks.registerPlugin
}))

vi.mock('@shuvix/exec-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@shuvix/exec-client')>()),
  connectExecdDuplex: mocks.connectExecdDuplex
}))

import {
  IosHostExecdDriver,
  base64ToBytes,
  bytesToBase64,
  readNativeShuvixBasePath,
  readNativeWorkspacePaths
} from '../iosHostExecdDriver'

function fakeClient(isClosed = false): ExecClient {
  return { isClosed } as unknown as ExecClient
}

function fakeByteDuplex(): ByteDuplex {
  return {
    write: vi.fn(async () => undefined),
    onData: () => () => undefined,
    onClose: () => () => undefined,
    close: vi.fn(async () => undefined)
  }
}

/** 驱动默认（原生桥）路径打开一个 duplex，并返回该 handleId 的原生事件注入器与 duplex */
async function openNativeBridge() {
  mocks.connectExecdDuplex.mockResolvedValueOnce(fakeClient())
  const driver = new IosHostExecdDriver()
  const client = await driver.ensureClient()
  const duplex = mocks.connectExecdDuplex.mock.calls.at(-1)![0] as ByteDuplex
  const startArgs = mocks.hostPlugin.start.mock.calls.at(-1)![0]
  const handleId = startArgs.handleId
  const emit = (ev: Omit<HostEv, 'handleId'> & { handleId?: string }) => {
    for (const fn of mocks.listeners) fn({ ...ev, handleId: ev.handleId ?? handleId })
  }
  return { driver, client, duplex, handleId, emit }
}

beforeEach(() => {
  mocks.listeners.length = 0
  mocks.hostPlugin.start.mockClear()
  mocks.hostPlugin.write.mockClear()
  mocks.hostPlugin.close.mockClear()
  mocks.hostPlugin.addListener.mockClear()
  mocks.fsPlugin.basePath.mockReset()
  mocks.fsPlugin.basePath.mockImplementation(async () => ({
    path: '/var/mobile/.../Documents/我的 Library/shuvix///'
  }))
  delete mocks.fsPlugin.workspacePaths
  mocks.registerPlugin.mockClear()
  mocks.connectExecdDuplex.mockReset()
  mocks.removeListener.mockReset()
  mocks.removeListener.mockImplementation(async () => undefined)
  mocks.hostPlugin.start.mockImplementation(async (opts) => ({ handleId: opts.handleId }))
  mocks.hostPlugin.write.mockImplementation(async () => undefined)
  mocks.hostPlugin.close.mockImplementation(async () => undefined)
  mocks.hostPlugin.addListener.mockImplementation(async (_event, cb) => {
    mocks.listeners.push(cb)
    return { remove: mocks.removeListener }
  })
  mocks.connectExecdDuplex.mockImplementation(async () => fakeClient())
})

describe('base64 编解码边界', () => {
  it('B64-01 base64 二进制边界往返无损且为标准 base64', () => {
    const inputs = [
      new Uint8Array([]),
      new Uint8Array([0]),
      new Uint8Array([255]),
      new Uint8Array([0, 255, 128, 127]),
      Uint8Array.from({ length: 256 }, (_, i) => i)
    ]
    for (const bytes of inputs) {
      const b64 = bytesToBase64(bytes)
      expect(b64).toBe(Buffer.from(bytes).toString('base64'))
      expect(b64).not.toContain('-')
      expect(b64).not.toContain('_')
      expect(Array.from(base64ToBytes(b64))).toEqual(Array.from(bytes))
    }
  })

  it('B64-02 >64KB 大数组与 0x8000 分块边界不溢出、不乱序', () => {
    for (const len of [32767, 32768, 32769, 65536, 200003]) {
      let seed = (len * 2654435761) >>> 0
      const bytes = new Uint8Array(len)
      for (let i = 0; i < len; i++) {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
        bytes[i] = i % 7 === 0 ? 0 : i % 11 === 0 ? 255 : seed & 0xff
      }
      const b64 = bytesToBase64(bytes)
      expect(b64.length).toBe(Buffer.from(bytes).toString('base64').length)
      expect(b64).toBe(Buffer.from(bytes).toString('base64'))
      const back = base64ToBytes(b64)
      expect(back.byteLength).toBe(len)
      expect(Buffer.compare(Buffer.from(back), Buffer.from(bytes))).toBe(0)
    }
  })

  it('B64-03 带非零 byteOffset 的 subarray 视图往返正确', () => {
    const backing = new Uint8Array(512).fill(0xee)
    for (let i = 20; i < 140; i++) backing[i] = i & 0xff
    for (const view of [backing.subarray(3, 100), backing.subarray(100, 101)]) {
      const back = base64ToBytes(bytesToBase64(view))
      expect(Buffer.from(back).equals(Buffer.from(view))).toBe(true)
    }
    for (const [start, end] of [
      [10, 11],
      [10, 12],
      [10, 13]
    ] as const) {
      const view = backing.subarray(start, end)
      expect(Buffer.from(base64ToBytes(bytesToBase64(view))).equals(Buffer.from(view))).toBe(true)
    }
  })
})

describe('原生 ByteDuplex 桥', () => {
  it('BR-01 原生桥 start/write 参数与 sendPskLine:false 握手契约', async () => {
    const driver = new IosHostExecdDriver()
    await driver.ensureClient()

    expect(mocks.hostPlugin.addListener).toHaveBeenCalledTimes(1)
    expect(mocks.hostPlugin.addListener.mock.calls[0][0]).toBe('hostExecdEvent')
    const startOpts = mocks.hostPlugin.start.mock.calls[0][0]
    expect(startOpts.handleId.length).toBeGreaterThan(0)
    expect(startOpts.pskHex.length).toBeGreaterThan(0)
    expect(mocks.connectExecdDuplex).toHaveBeenCalledTimes(1)
    expect(mocks.connectExecdDuplex.mock.calls[0][1]).toBe(startOpts.pskHex)
    expect(mocks.connectExecdDuplex.mock.calls[0][2]).toMatchObject({
      sendPskLine: false,
      heartbeatIntervalMs: 15000
    })

    const duplex = mocks.connectExecdDuplex.mock.calls[0][0] as ByteDuplex
    const bytes = new Uint8Array([0, 255, 17, 128])
    await expect(duplex.write(bytes)).resolves.toBeUndefined()
    expect(mocks.hostPlugin.write).toHaveBeenCalledWith({
      handleId: startOpts.handleId,
      data: bytesToBase64(bytes)
    })
    expect(bytesToBase64(bytes)).toBe(Buffer.from(bytes).toString('base64'))
  })

  it('BR-02 无关 handleId 的 data/closed 事件完全忽略', async () => {
    const { duplex, emit } = await openNativeBridge()
    const received: Uint8Array[] = []
    const onClose = vi.fn()
    emit({ handleId: 'other-handle', data: bytesToBase64(new Uint8Array([1, 2])) })
    emit({ handleId: 'other-handle', closed: true })

    duplex.onData((chunk) => received.push(chunk))
    duplex.onClose(onClose)
    emit({ handleId: 'other-handle', data: bytesToBase64(new Uint8Array([3])) })
    emit({ handleId: 'other-handle', closed: true })
    expect(received).toHaveLength(0)
    expect(onClose).not.toHaveBeenCalled()

    emit({ data: bytesToBase64(new Uint8Array([7, 8])) })
    expect(received.map((c) => Array.from(c))).toEqual([[7, 8]])
    emit({ closed: true })
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('BR-03 挂 onData 前的早期字节按序缓冲只补发一次；多订阅者与退订；data+closed 先 data 后 close', async () => {
    const { duplex, emit } = await openNativeBridge()
    const chunks = (n: number) => new Uint8Array([n, n + 100])
    for (let i = 1; i <= 3; i++) emit({ data: bytesToBase64(chunks(i)) })

    const cb1 = vi.fn()
    const unsub1 = duplex.onData(cb1)
    expect(cb1.mock.calls.map(([c]) => Array.from(c as Uint8Array))).toEqual([
      [1, 101],
      [2, 102],
      [3, 103]
    ])
    emit({ data: bytesToBase64(chunks(4)) })
    expect(cb1).toHaveBeenCalledTimes(4)

    const cb2 = vi.fn()
    duplex.onData(cb2)
    expect(cb2).not.toHaveBeenCalled()
    emit({ data: bytesToBase64(chunks(5)) })
    expect(cb2.mock.calls.map(([c]) => Array.from(c as Uint8Array))).toEqual([[5, 105]])

    unsub1()
    emit({ data: bytesToBase64(chunks(6)) })
    expect(cb1).toHaveBeenCalledTimes(5)
    expect(cb2.mock.calls.map(([c]) => Array.from(c as Uint8Array))).toEqual([
      [5, 105],
      [6, 106]
    ])

    const order: string[] = []
    const cb3 = vi.fn((_chunk: Uint8Array) => {
      order.push('data')
    })
    const close3 = vi.fn(() => order.push('close'))
    duplex.onData(cb3)
    duplex.onClose(close3)
    emit({ data: bytesToBase64(chunks(7)), closed: true })
    expect(cb3.mock.calls.map(([c]) => Array.from(c as Uint8Array))).toEqual([[7, 107]])
    expect(close3).toHaveBeenCalledTimes(1)
    expect(order).toEqual(['data', 'close'])
  })

  it('BR-04 远端 closed 触发 onClose 一次、关后拒写与拒收 data、迟到订阅立即回调', async () => {
    const { duplex, emit } = await openNativeBridge()
    const close1 = vi.fn()
    const close2 = vi.fn()
    const onData = vi.fn()
    duplex.onClose(close1)
    const off2 = duplex.onClose(close2)
    duplex.onData(onData)

    emit({ closed: true })
    emit({ closed: true })
    emit({ data: bytesToBase64(new Uint8Array([1, 2, 3])) })

    expect(close1).toHaveBeenCalledTimes(1)
    expect(close2).toHaveBeenCalledTimes(1)
    expect(typeof close1.mock.calls[0][0]).toBe('string')
    expect(onData).not.toHaveBeenCalled()

    const close3 = vi.fn()
    duplex.onClose(close3)
    expect(close3).toHaveBeenCalledTimes(1)
    off2()
    expect(close2).toHaveBeenCalledTimes(1)

    await expect(duplex.write(new Uint8Array([9]))).rejects.toThrow(/closed/)
    expect(mocks.hostPlugin.write).not.toHaveBeenCalled()
  })

  it('BR-05 本地 close() 幂等、清理监听与 native close、错误隔离', async () => {
    for (const variant of ['ok', 'remove-reject', 'plugin-close-reject'] as const) {
      mocks.removeListener.mockClear()
      mocks.hostPlugin.close.mockClear()
      mocks.hostPlugin.write.mockClear()
      if (variant === 'remove-reject') {
        mocks.removeListener.mockRejectedValueOnce(new Error('remove failed'))
      }
      if (variant === 'plugin-close-reject') {
        mocks.hostPlugin.close.mockRejectedValueOnce(new Error('native close failed'))
      }

      const { duplex, handleId, emit } = await openNativeBridge()
      const onClose = vi.fn()
      duplex.onClose(onClose)

      await expect(Promise.all([duplex.close(), duplex.close()])).resolves.toHaveLength(2)
      await expect(duplex.close()).resolves.toBeUndefined()

      expect(mocks.removeListener).toHaveBeenCalledTimes(1)
      expect(mocks.hostPlugin.close).toHaveBeenCalledTimes(1)
      expect(mocks.hostPlugin.close).toHaveBeenCalledWith({ handleId })
      expect(onClose).toHaveBeenCalledTimes(1)

      emit({ closed: true })
      expect(onClose).toHaveBeenCalledTimes(1)
      await expect(duplex.write(new Uint8Array([1]))).rejects.toThrow(/closed/)
      expect(mocks.hostPlugin.write).not.toHaveBeenCalled()
    }
  })

  it('BR-06 远端先 closed 后再调 close() 仍移除监听并通知 native close 各一次', async () => {
    const { duplex, handleId, emit } = await openNativeBridge()
    const onClose = vi.fn()
    duplex.onClose(onClose)

    emit({ closed: true })
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(mocks.hostPlugin.close).not.toHaveBeenCalled()

    await duplex.close()
    await duplex.close()
    expect(mocks.removeListener).toHaveBeenCalledTimes(1)
    expect(mocks.hostPlugin.close).toHaveBeenCalledTimes(1)
    expect(mocks.hostPlugin.close).toHaveBeenCalledWith({ handleId })
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('BR-08 plugin.start reject 清理监听且不进入握手、状态回 off、下次可重试', async () => {
    const e1 = new Error('start fail')
    mocks.hostPlugin.start.mockRejectedValueOnce(e1)
    const driver = new IosHostExecdDriver()

    await expect(driver.ensureClient()).rejects.toBe(e1)
    expect(mocks.removeListener).toHaveBeenCalledTimes(1)
    expect(mocks.connectExecdDuplex).not.toHaveBeenCalled()
    expect(driver.getStatus().phase).toBe('off')

    const client = await driver.ensureClient()
    expect(client).toBeDefined()
    expect(driver.getStatus().phase).toBe('running')
    expect(mocks.connectExecdDuplex).toHaveBeenCalledTimes(1)
    const handleIds = mocks.hostPlugin.start.mock.calls.map(([o]) => o.handleId)
    expect(handleIds).toHaveLength(2)
    expect(handleIds[1]).not.toBe(handleIds[0])
  })
})

describe('IosHostExecdDriver ensureClient 状态机', () => {
  it('DRV-01 ensureClient 状态机与并发单飞复用', async () => {
    const duplex = fakeByteDuplex()
    const openDuplex = vi.fn(async () => duplex)
    const pending = deferred<ExecClient>()
    const shared = fakeClient()
    mocks.connectExecdDuplex.mockReturnValueOnce(pending.promise)
    const driver = new IosHostExecdDriver({ openDuplex })

    expect(driver.getStatus()).toEqual({ phase: 'off' })
    const promises = Array.from({ length: 5 }, () => driver.ensureClient())
    expect(driver.getStatus().phase).toBe('connecting')
    pending.resolve(shared)
    const clients = await Promise.all(promises)
    for (const c of clients) expect(c).toBe(shared)
    expect(driver.getStatus().phase).toBe('running')
    expect(openDuplex).toHaveBeenCalledTimes(1)
    expect(mocks.connectExecdDuplex).toHaveBeenCalledTimes(1)

    await expect(driver.ensureClient()).resolves.toBe(shared)
    expect(openDuplex).toHaveBeenCalledTimes(1)
  })

  it('DRV-02 client.isClosed 时自动重连', async () => {
    const openDuplex = vi.fn(async () => fakeByteDuplex())
    const c1 = fakeClient(false)
    const c2 = fakeClient(false)
    mocks.connectExecdDuplex.mockResolvedValueOnce(c1).mockResolvedValueOnce(c2)
    const driver = new IosHostExecdDriver({ openDuplex })

    const first = await driver.ensureClient()
    expect(first).toBe(c1)
    ;(c1 as { isClosed: boolean }).isClosed = true
    const second = await driver.ensureClient()
    expect(second).toBe(c2)
    expect(second).not.toBe(first)
    expect(openDuplex).toHaveBeenCalledTimes(2)
    expect(mocks.connectExecdDuplex).toHaveBeenCalledTimes(2)
    expect(driver.getStatus().phase).toBe('running')
  })

  it('DRV-03 forceReconnect=true 在健康连接上强制重连', async () => {
    const openDuplex = vi.fn(async () => fakeByteDuplex())
    const c1 = fakeClient(false)
    const c2 = fakeClient(false)
    mocks.connectExecdDuplex.mockResolvedValueOnce(c1).mockResolvedValueOnce(c2)
    const driver = new IosHostExecdDriver({ openDuplex })

    expect(await driver.ensureClient()).toBe(c1)
    const next = await driver.ensureClient(true)
    expect(next).toBe(c2)
    expect(next).not.toBe(c1)
    expect(mocks.connectExecdDuplex).toHaveBeenCalledTimes(2)
  })

  it('DRV-04 握手失败关闭 duplex、清状态并允许后续恢复（close resolve/reject 两种变体）', async () => {
    for (const closeFails of [false, true]) {
      const e1 = new Error(`handshake failed (${closeFails})`)
      const duplex = fakeByteDuplex()
      duplex.close = closeFails
        ? vi.fn(async () => {
            throw new Error('close also failed')
          })
        : vi.fn(async () => undefined)
      const openDuplex = vi
        .fn<() => Promise<ByteDuplex>>()
        .mockResolvedValueOnce(duplex)
        .mockResolvedValueOnce(fakeByteDuplex())
      mocks.connectExecdDuplex.mockReset()
      mocks.connectExecdDuplex
        .mockRejectedValueOnce(e1)
        .mockImplementation(async () => fakeClient())
      const driver = new IosHostExecdDriver({ openDuplex })

      await expect(driver.ensureClient()).rejects.toBe(e1)
      expect(duplex.close).toHaveBeenCalledTimes(1)
      expect(driver.getStatus().phase).toBe('off')

      await expect(driver.ensureClient()).resolves.toBeDefined()
      expect(openDuplex).toHaveBeenCalledTimes(2)
      expect(driver.getStatus().phase).toBe('running')
    }
  })

  it('DRV-05 并发 ensureClient(true) 合并到同一个在途打开、不并行泄漏连接', async () => {
    const openDuplex = vi.fn(async () => fakeByteDuplex())
    const pending = deferred<ExecClient>()
    mocks.connectExecdDuplex.mockReturnValueOnce(pending.promise)
    const driver = new IosHostExecdDriver({ openDuplex })

    const p1 = driver.ensureClient(true)
    const p2 = driver.ensureClient(true)
    const c = fakeClient()
    pending.resolve(c)
    const [a, b] = await Promise.all([p1, p2])
    expect(a).toBe(c)
    expect(b).toBe(c)
    expect(openDuplex).toHaveBeenCalledTimes(1)
    expect(mocks.connectExecdDuplex).toHaveBeenCalledTimes(1)
  })
})

describe('readNativeShuvixBasePath', () => {
  it('PATH-01 去尾斜杠并保留内部空格/Unicode，经 ShuviXFs 插件读取', async () => {
    await expect(readNativeShuvixBasePath()).resolves.toBe(
      '/var/mobile/.../Documents/我的 Library/shuvix'
    )
    expect(mocks.fsPlugin.basePath).toHaveBeenCalledTimes(1)
    expect(mocks.registerPlugin).toHaveBeenCalledWith('ShuviXFs')
  })
})

describe('readNativeWorkspacePaths（IOS-WS-01）', () => {
  it('IOS-WS-01a 原生 workspacePaths() 完整返回时规范化尾斜杠且不回落 basePath()', async () => {
    mocks.fsPlugin.workspacePaths = vi.fn(async () => ({
      documentsPath: '/var/mobile/Documents///',
      shuvixPath: '/var/mobile/Documents/shuvix/',
      projectsPath: '/var/mobile/Documents/Projects//',
      tempWorkspacesPath: '/var/mobile/Library/Application Support/shuvix/temp_workspace/'
    }))

    await expect(readNativeWorkspacePaths()).resolves.toEqual({
      documentsPath: '/var/mobile/Documents',
      shuvixPath: '/var/mobile/Documents/shuvix',
      projectsPath: '/var/mobile/Documents/Projects',
      tempWorkspacesPath: '/var/mobile/Library/Application Support/shuvix/temp_workspace'
    })
    expect(mocks.fsPlugin.workspacePaths).toHaveBeenCalledTimes(1)
    expect(mocks.fsPlugin.basePath).not.toHaveBeenCalled()
  })

  it('IOS-WS-01b workspacePaths() 缺 documentsPath 时从 shuvixPath 父目录派生', async () => {
    mocks.fsPlugin.workspacePaths = vi.fn(async () => ({
      shuvixPath: '/var/mobile/Documents/shuvix/',
      projectsPath: '/var/mobile/Documents/Projects',
      tempWorkspacesPath: '/var/mobile/Library/temp_workspace'
    }))

    await expect(readNativeWorkspacePaths()).resolves.toEqual({
      documentsPath: '/var/mobile/Documents',
      shuvixPath: '/var/mobile/Documents/shuvix',
      projectsPath: '/var/mobile/Documents/Projects',
      tempWorkspacesPath: '/var/mobile/Library/temp_workspace'
    })
    expect(mocks.fsPlugin.basePath).not.toHaveBeenCalled()
  })

  it('IOS-WS-01c workspacePaths 缺失、不完整或失败时回落 basePath() 派生两块区域', async () => {
    // 1. 插件没有 workspacePaths 方法
    delete mocks.fsPlugin.workspacePaths
    mocks.fsPlugin.basePath.mockResolvedValueOnce({ path: '/var/mobile/Documents/shuvix///' })
    await expect(readNativeWorkspacePaths()).resolves.toEqual({
      documentsPath: '/var/mobile/Documents',
      shuvixPath: '/var/mobile/Documents/shuvix',
      projectsPath: '/var/mobile/Documents/Projects',
      tempWorkspacesPath: '/var/mobile/Documents/shuvix/temp_workspace'
    })

    // 2. workspacePaths 抛错 -> 回落 basePath()
    mocks.fsPlugin.workspacePaths = vi.fn(async () => {
      throw new Error('bridge not implemented')
    })
    mocks.fsPlugin.basePath.mockResolvedValueOnce({ path: '/var/mobile/Docs/shuvix' })
    await expect(readNativeWorkspacePaths()).resolves.toEqual({
      documentsPath: '/var/mobile/Docs',
      shuvixPath: '/var/mobile/Docs/shuvix',
      projectsPath: '/var/mobile/Docs/Projects',
      tempWorkspacesPath: '/var/mobile/Docs/shuvix/temp_workspace'
    })

    // 3. workspacePaths 返回缺关键字段 -> 回落 basePath()
    mocks.fsPlugin.workspacePaths = vi.fn(async () => ({
      shuvixPath: '/var/mobile/Docs/shuvix'
    }))
    mocks.fsPlugin.basePath.mockResolvedValueOnce({ path: '/shuvix' })
    await expect(readNativeWorkspacePaths()).resolves.toEqual({
      documentsPath: '/',
      shuvixPath: '/shuvix',
      projectsPath: '/Projects',
      tempWorkspacesPath: '/shuvix/temp_workspace'
    })
  })
})
