/**
 * shuvix-preview:// 协议 exec 流式桥接单测（handleExecPreviewRequest）+ local 兼容回归。
 *
 * mock electron protocol.handle 捕获 'shuvix-preview' 处理器；resolvePreviewTarget 直接给分流结果。
 * 断言状态码、Range 头、legacy 后缀范围（bytes=-4 → 0-4，与 RFC 区分）、HEAD / 空文件不读流、
 * 取消（reader.cancel / body.cancel / request.signal）向 readStream 的 opts.signal 传递与迭代器清理。
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi, type Mock } from 'vitest'

const fx = vi.hoisted(() => ({
  handle: vi.fn(),
  registerSchemesAsPrivileged: vi.fn(),
  netFetch: vi.fn(),
  readSandboxLib: vi.fn(),
  resolvePreviewTarget: vi.fn(),
  warn: vi.fn()
}))

vi.mock('electron', () => ({
  protocol: {
    handle: fx.handle,
    registerSchemesAsPrivileged: fx.registerSchemesAsPrivileged
  },
  net: { fetch: fx.netFetch }
}))
vi.mock('../fileServing', () => ({
  readSandboxLib: fx.readSandboxLib,
  resolvePreviewTarget: fx.resolvePreviewTarget,
  resolvePreviewTargetAsync: fx.resolvePreviewTarget
}))
vi.mock('../../logger', () => ({
  createLogger: () => ({ info() {}, warn: fx.warn, error() {}, debug() {} })
}))

import { registerCustomProtocolHandlers } from '../customProtocols'

type PreviewHandler = (request: Request) => Promise<Response>
let previewHandler: PreviewHandler
let tmpDir: string
let localPngPath: string

interface StreamOpts {
  offset: number
  maxBytes: number
  signal: AbortSignal
}

/** 分块大小 4 字节的 fake exec client（支持从共享内容按 offset..offset+maxBytes 切片） */
function makeStreamClient(
  content: Uint8Array,
  size = content.length
): { client: { stat: Mock; readStream: Mock }; cleanups: () => number } {
  let cleanups = 0
  const client = {
    stat: vi.fn(async () => ({ exists: true, is_file: true, size })),
    readStream: vi.fn((_path: string, opts: StreamOpts) => {
      return (async function* () {
        try {
          for (let pos = opts.offset; pos < opts.offset + opts.maxBytes; pos += 4) {
            if (opts.signal.aborted) return
            yield content.subarray(pos, Math.min(pos + 4, opts.offset + opts.maxBytes))
          }
        } finally {
          cleanups++
        }
      })()
    })
  }
  return {
    client,
    cleanups: () => cleanups
  }
}

function execTargetOf(
  client: { stat: unknown; readStream: unknown },
  absolutePath = '/remote/a.bin'
): {
  target: {
    kind: 'exec'
    absolutePath: string
    sessionId: string
    policyPath: string
    getClient: Mock
  }
  getClient: Mock
} {
  const getClient = vi.fn(async () => client)
  return {
    target: {
      kind: 'exec' as const,
      absolutePath,
      sessionId: 's1',
      policyPath: absolutePath,
      getClient
    },
    getClient
  }
}

function reqUrl(path = '/remote/a.bin'): string {
  return `shuvix-preview://load/?session=s1&path=${encodeURIComponent(path)}`
}

beforeAll(() => {
  tmpDir = mkdtempSync(join(tmpdir(), 'shuvix-cpx-'))
  localPngPath = join(tmpDir, 'local.png')
  writeFileSync(localPngPath, Buffer.from('0123456789', 'ascii'))
  registerCustomProtocolHandlers()
  const call = fx.handle.mock.calls.find(([scheme]) => scheme === 'shuvix-preview')
  if (!call) throw new Error('shuvix-preview handler not registered')
  previewHandler = call[1] as unknown as PreviewHandler
})

afterAll(() => {
  rmSync(tmpDir, { recursive: true, force: true })
})

beforeEach(() => {
  vi.clearAllMocks()
})

describe('shuvix-preview exec 流式桥接', () => {
  it('CPX-01 exec 无 Range → 200 整文件，头齐全且 readStream(0, 10)', async () => {
    const bytes = new TextEncoder().encode('0123456789')
    const { client } = makeStreamClient(bytes)
    const { target, getClient } = execTargetOf(client)
    fx.resolvePreviewTarget.mockReturnValue(target)

    const res = await previewHandler(new Request(reqUrl()))
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('application/octet-stream')
    expect(res.headers.get('content-length')).toBe('10')
    expect(res.headers.get('accept-ranges')).toBe('bytes')
    expect(res.headers.get('cache-control')).toBe('no-cache')
    expect(res.headers.get('content-range')).toBeNull()
    expect(new TextDecoder().decode(new Uint8Array(await res.arrayBuffer()))).toBe('0123456789')
    expect(client.readStream).toHaveBeenCalledTimes(1)
    const [p, opts] = client.readStream.mock.calls[0] as unknown as [string, StreamOpts]
    expect(p).toBe('/remote/a.bin')
    expect(opts.offset).toBe(0)
    expect(opts.maxBytes).toBe(10)
    expect(opts.signal).toBeInstanceOf(AbortSignal)
    expect(getClient).toHaveBeenCalledTimes(1)

    // .png 扩展 → image/png
    const pngTarget = execTargetOf(client, '/remote/a.png')
    fx.resolvePreviewTarget.mockReturnValue(pngTarget.target)
    const pngRes = await previewHandler(new Request(reqUrl('/remote/a.png')))
    expect(pngRes.status).toBe(200)
    expect(pngRes.headers.get('content-type')).toBe('image/png')
    await pngRes.arrayBuffer()
  })

  it('CPX-02 exec Range: bytes=2-5 → 206 切片 2345', async () => {
    const { client } = makeStreamClient(new TextEncoder().encode('0123456789'))
    fx.resolvePreviewTarget.mockReturnValue(execTargetOf(client).target)
    const res = await previewHandler(new Request(reqUrl(), { headers: { Range: 'bytes=2-5' } }))
    expect(res.status).toBe(206)
    expect(res.headers.get('content-range')).toBe('bytes 2-5/10')
    expect(res.headers.get('content-length')).toBe('4')
    expect(new TextDecoder().decode(new Uint8Array(await res.arrayBuffer()))).toBe('2345')
    expect(client.readStream).toHaveBeenCalledTimes(1)
    const [, opts] = client.readStream.mock.calls[0] as unknown as [string, StreamOpts]
    expect(opts).toMatchObject({ offset: 2, maxBytes: 4 })
  })

  it('CPX-03 exec legacy 后缀范围：bytes=-4 → 0-4（非最后 4 字节）；bytes=- 走 legacy 全段', async () => {
    const { client } = makeStreamClient(new TextEncoder().encode('0123456789'))
    fx.resolvePreviewTarget.mockReturnValue(execTargetOf(client).target)

    const res = await previewHandler(new Request(reqUrl(), { headers: { Range: 'bytes=-4' } }))
    expect(res.status).toBe(206)
    expect(res.headers.get('content-range')).toBe('bytes 0-4/10')
    expect(res.headers.get('content-length')).toBe('5')
    expect(new TextDecoder().decode(new Uint8Array(await res.arrayBuffer()))).toBe('01234')
    expect(client.readStream).toHaveBeenLastCalledWith(
      '/remote/a.bin',
      expect.objectContaining({ offset: 0, maxBytes: 5 })
    )

    // legacy 正则 /^bytes=(\d*)-(\d*)$/ 匹配 bytes=-：start=0, end=size-1（整段 partial），读 0..10 字节
    const res2 = await previewHandler(new Request(reqUrl(), { headers: { Range: 'bytes=-' } }))
    expect(res2.headers.get('content-length')).toBe('10')
    expect(new TextDecoder().decode(new Uint8Array(await res2.arrayBuffer()))).toBe('0123456789')
    expect(client.readStream).toHaveBeenLastCalledWith(
      '/remote/a.bin',
      expect.objectContaining({ offset: 0, maxBytes: 10 })
    )
  })

  it('CPX-04 exec 416：bytes=10- 与 bytes=99-100 不读流', async () => {
    for (const range of ['bytes=10-', 'bytes=99-100']) {
      const { client } = makeStreamClient(new TextEncoder().encode('0123456789'))
      const { target, getClient } = execTargetOf(client)
      fx.resolvePreviewTarget.mockReturnValue(target)
      const res = await previewHandler(new Request(reqUrl(), { headers: { Range: range } }))
      expect(res.status).toBe(416)
      expect(res.headers.get('content-range')).toBe('bytes */10')
      await res.arrayBuffer()
      expect(client.stat).toHaveBeenCalledTimes(1)
      expect(client.readStream).not.toHaveBeenCalled()
      expect(getClient).toHaveBeenCalledTimes(1)
    }
  })

  it('CPX-05 exec 404 三分支：不存在、目录、stat reject', async () => {
    const c1 = makeStreamClient(new Uint8Array(10))
    c1.client.stat.mockResolvedValueOnce({ exists: false, is_file: false, size: 0 })
    const c2 = makeStreamClient(new Uint8Array(10))
    c2.client.stat.mockResolvedValueOnce({ exists: true, is_file: false, size: 10 })
    const c3 = makeStreamClient(new Uint8Array(10))
    c3.client.stat.mockRejectedValueOnce(new Error('io error'))

    for (const { client } of [c1, c2, c3]) {
      fx.resolvePreviewTarget.mockReturnValue(execTargetOf(client).target)
      const res = await previewHandler(new Request(reqUrl()))
      expect(res.status).toBe(404)
      await res.arrayBuffer()
      expect(client.readStream).not.toHaveBeenCalled()
    }
  })

  it('CPX-06 exec HEAD 与空文件只回头不读流', async () => {
    // ① HEAD 100 字节无 Range
    const c1 = makeStreamClient(new Uint8Array(100), 100)
    fx.resolvePreviewTarget.mockReturnValue(execTargetOf(c1.client).target)
    const r1 = await previewHandler(new Request(reqUrl(), { method: 'HEAD' }))
    expect(r1.status).toBe(200)
    expect(r1.headers.get('content-length')).toBe('100')
    expect(r1.headers.get('accept-ranges')).toBe('bytes')
    expect(r1.headers.get('cache-control')).toBe('no-cache')
    expect((await r1.arrayBuffer()).byteLength).toBe(0)
    expect(c1.client.readStream).not.toHaveBeenCalled()

    // ② HEAD 带 Range bytes=2-5（100 字节文件）
    const c2 = makeStreamClient(new Uint8Array(100), 100)
    fx.resolvePreviewTarget.mockReturnValue(execTargetOf(c2.client).target)
    const r2 = await previewHandler(
      new Request(reqUrl(), { method: 'HEAD', headers: { Range: 'bytes=2-5' } })
    )
    expect(r2.status).toBe(206)
    expect(r2.headers.get('content-length')).toBe('4')
    expect(r2.headers.get('content-range')).toBe('bytes 2-5/100')
    expect((await r2.arrayBuffer()).byteLength).toBe(0)
    expect(c2.client.readStream).not.toHaveBeenCalled()

    // ③ GET size=0
    const c3 = makeStreamClient(new Uint8Array(0), 0)
    fx.resolvePreviewTarget.mockReturnValue(execTargetOf(c3.client).target)
    const r3 = await previewHandler(new Request(reqUrl()))
    expect(r3.status).toBe(200)
    expect(r3.headers.get('content-length')).toBe('0')
    expect((await r3.arrayBuffer()).byteLength).toBe(0)
    expect(c3.client.readStream).not.toHaveBeenCalled()
  })

  it('CPX-07 多 chunk 流消费端 reader.cancel() → signal abort 且迭代器清理', async () => {
    const content = new Uint8Array(12)
    content.set([1, 2, 3, 4], 0)
    const { client, cleanups } = makeStreamClient(content)
    fx.resolvePreviewTarget.mockReturnValue(execTargetOf(client).target)
    const res = await previewHandler(new Request(reqUrl()))
    expect(res.status).toBe(200)
    const reader = res.body!.getReader()
    const first = await reader.read()
    expect(first.done).toBe(false)
    await reader.cancel('done')
    const [, opts] = client.readStream.mock.calls[0] as unknown as [string, StreamOpts]
    expect(opts.signal.aborted).toBe(true)
    expect(cleanups()).toBe(1)
  })

  it('CPX-08 response.body.cancel()（未取锁直接取消）→ signal abort 且清理迭代器', async () => {
    const content = new Uint8Array(16)
    let cleanedUp = false
    const client = {
      stat: vi.fn(async () => ({ exists: true, is_file: true, size: 16 })),
      readStream: vi.fn((_p: string, _opts: StreamOpts) => {
        void _opts
        return (async function* () {
          try {
            yield content.subarray(0, 4)
            yield content.subarray(4, 8)
            yield content.subarray(8, 12)
          } finally {
            cleanedUp = true
          }
        })()
      })
    }
    fx.resolvePreviewTarget.mockReturnValue(execTargetOf(client).target)
    const res = await previewHandler(new Request(reqUrl()))
    await res.body!.cancel()
    const opts = client.readStream.mock.calls[0][1] as unknown as StreamOpts
    expect(opts.signal.aborted).toBe(true)
    expect(cleanedUp).toBe(true)
  })

  it('CPX-09 request.signal 中途 abort → 派生 opts.signal abort 且后续 read 不挂死', async () => {
    const reqAc = new AbortController()
    const content = new Uint8Array(16).fill(7)
    let cleanedUp = false
    const client = {
      stat: vi.fn(async () => ({ exists: true, is_file: true, size: 16 })),
      readStream: vi.fn((_p: string, opts: StreamOpts) =>
        (async function* () {
          try {
            yield content.subarray(0, 4)
            await new Promise((r) => setTimeout(r, 10))
            if (opts.signal.aborted) return
            yield content.subarray(4, 8)
          } finally {
            cleanedUp = true
          }
        })()
      )
    }
    fx.resolvePreviewTarget.mockReturnValue(execTargetOf(client).target)
    const res = await previewHandler(new Request(reqUrl(), { signal: reqAc.signal }))
    const reader = res.body!.getReader()
    const first = await reader.read()
    expect(first.done).toBe(false)
    reqAc.abort()
    const outcome = await Promise.race([
      reader.read().then(
        (r) => ({ settled: true as const, r }),
        (e: unknown) => ({ settled: true as const, err: e })
      ),
      new Promise<{ settled: false }>((resolve) =>
        setTimeout(() => resolve({ settled: false }), 1000)
      )
    ])
    expect(outcome.settled).toBe(true)
    const opts = client.readStream.mock.calls[0][1]
    expect(opts.signal.aborted).toBe(true)
    await reader.cancel().catch(() => undefined)
    expect(cleanedUp).toBe(true)
  })

  it('CPX-11 [加固] request signal 预先 aborted → opts.signal.aborted=true 且迭代器 return 清理', async () => {
    const reqAc = new AbortController()
    reqAc.abort()
    const retSpy = vi.fn(async () => ({ value: undefined, done: true as const }))
    const iterable = {
      next: vi.fn(async () => ({ value: new Uint8Array(4).fill(1), done: false })),
      return: retSpy,
      [Symbol.asyncIterator]() {
        return this
      }
    }
    const client = {
      stat: vi.fn(async () => ({ exists: true, is_file: true, size: 100 })),
      readStream: vi.fn((_p: string, _opts: StreamOpts) => iterable)
    }
    fx.resolvePreviewTarget.mockReturnValue(execTargetOf(client).target)
    const res = await previewHandler(new Request(reqUrl(), { signal: reqAc.signal }))
    await Promise.resolve()
    await Promise.resolve()
    const opts = client.readStream.mock.calls[0][1]
    expect(opts.signal).toBeInstanceOf(AbortSignal)
    expect(opts.signal.aborted).toBe(true)
    expect(retSpy).toHaveBeenCalledTimes(1)

    // 消费端取消后迭代器 return 不重复、不泄漏
    await res.body!.cancel().catch(() => undefined)
    expect(retSpy).toHaveBeenCalledTimes(1)
  })

  it('CPX-12 [加固] fake readStream 不响应 signal 且阻塞在第 2 块：request abort 仍 abort 派生 signal、调用 iterator.return 并移除监听', async () => {
    const reqAc = new AbortController()
    const removeSpy = vi.spyOn(reqAc.signal, 'removeEventListener')
    const retSpy = vi.fn(async () => ({ value: undefined, done: true as const }))
    let call = 0
    const iterable = {
      next: vi.fn(() => {
        call++
        if (call === 1) return Promise.resolve({ value: new Uint8Array(4).fill(9), done: false })
        // 永久阻塞且完全不监听 opts.signal
        return new Promise<never>(() => {})
      }),
      return: retSpy,
      [Symbol.asyncIterator]() {
        return this
      }
    }
    const client = {
      stat: vi.fn(async () => ({ exists: true, is_file: true, size: 100 })),
      readStream: vi.fn((_p: string, _opts: StreamOpts) => iterable)
    }
    fx.resolvePreviewTarget.mockReturnValue(execTargetOf(client).target)
    const res = await previewHandler(new Request(reqUrl(), { signal: reqAc.signal }))
    const reader = res.body!.getReader()
    const first = await reader.read()
    expect(first.done).toBe(false)

    reqAc.abort()
    await Promise.resolve()
    await Promise.resolve()

    const opts = client.readStream.mock.calls[0][1]
    expect(opts.signal.aborted).toBe(true)
    expect(retSpy).toHaveBeenCalledTimes(1)
    expect(removeSpy).toHaveBeenCalledWith('abort', expect.any(Function))

    // 已移除监听：再次手动派发 abort 不应重复触发清理（return 幂等）
    reqAc.signal.dispatchEvent(new Event('abort'))
    await Promise.resolve()
    expect(retSpy).toHaveBeenCalledTimes(1)
  })
})

describe('shuvix-preview local target 回归', () => {
  it('CPX-10 local 文件 200 / 206 / legacy bytes=-4 / 416 / 不存在 500 / 缺参 400', async () => {
    fx.resolvePreviewTarget.mockReturnValue({ kind: 'local', absolutePath: localPngPath })

    const r200 = await previewHandler(new Request(reqUrl(localPngPath)))
    expect(r200.status).toBe(200)
    expect([...r200.headers.keys()].sort()).toEqual([
      'accept-ranges',
      'content-length',
      'content-type'
    ])
    expect(r200.headers.get('cache-control')).toBeNull()
    expect(r200.headers.get('content-type')).toBe('image/png')
    expect(new TextDecoder().decode(new Uint8Array(await r200.arrayBuffer()))).toBe('0123456789')

    const r206 = await previewHandler(
      new Request(reqUrl(localPngPath), { headers: { Range: 'bytes=2-5' } })
    )
    expect(r206.status).toBe(206)
    expect(new TextDecoder().decode(new Uint8Array(await r206.arrayBuffer()))).toBe('2345')

    const rLegacy = await previewHandler(
      new Request(reqUrl(localPngPath), { headers: { Range: 'bytes=-4' } })
    )
    expect(rLegacy.status).toBe(206)
    expect(rLegacy.headers.get('content-range')).toBe('bytes 0-4/10')
    expect(new TextDecoder().decode(new Uint8Array(await rLegacy.arrayBuffer()))).toBe('01234')

    const r416 = await previewHandler(
      new Request(reqUrl(localPngPath), { headers: { Range: 'bytes=20-30' } })
    )
    expect(r416.status).toBe(416)
    expect(r416.headers.get('content-range')).toBe('bytes */10')
    await r416.arrayBuffer()

    // 不存在的本地文件 → 500 'Internal error'
    fx.resolvePreviewTarget.mockReturnValue({
      kind: 'local',
      absolutePath: join(tmpDir, 'not-exist.png')
    })
    const r500 = await previewHandler(new Request(reqUrl(join(tmpDir, 'not-exist.png'))))
    expect(r500.status).toBe(500)
    expect(await r500.text()).toBe('Internal error')

    // 缺 session 或 path → 400 且 resolvePreviewTarget 0 次
    fx.resolvePreviewTarget.mockClear()
    const bad1 = await previewHandler(new Request('shuvix-preview://load/?path=%2Ftmp%2Fa.png'))
    const bad2 = await previewHandler(new Request('shuvix-preview://load/?session=s1'))
    expect(bad1.status).toBe(400)
    expect(bad2.status).toBe(400)
    expect(fx.resolvePreviewTarget).not.toHaveBeenCalled()
  })
})
