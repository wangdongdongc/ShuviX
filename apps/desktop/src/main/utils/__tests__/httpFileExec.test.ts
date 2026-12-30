/**
 * sendExecFileResponse（utils/httpFile.ts）单测 —— 真实模块不 mock。
 *
 * 钉 RFC Range（含 RFC 后缀 bytes=-N 与 legacy 差异）、416 / 403 / 404 状态与文本正文、
 * HEAD / 空文件只回头、SVG CSP 与 extraHeaders 覆盖、客户端断开（res close）触发 signal abort 且
 * 生成器 finally 执行、正常写完 close 不误 abort、迭代中途 throw 的清理与无 unhandled rejection，
 * 以及 readStream 同步 throw 兜底。
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import { Writable } from 'node:stream'
import type { ExecClient } from '@shuvix/exec-client'
import { beforeEach, describe, expect, it, vi, type Mock } from 'vitest'
import { sendExecFileResponse } from '../httpFile'

class FakeServerResponse extends Writable {
  statusCode = 0
  headersSent = false
  headers: Record<string, unknown> = {}
  chunks: Buffer[] = []
  onFirstWrite?: () => void

  writeHead(status: number, headers: Record<string, unknown>): this {
    this.statusCode = status
    this.headersSent = true
    Object.assign(this.headers, headers)
    return this
  }

  override _write(
    chunk: Buffer | string,
    _enc: BufferEncoding,
    cb: (err?: Error | null) => void
  ): void {
    this.chunks.push(Buffer.from(chunk))
    const first = this.chunks.length === 1
    cb()
    if (first) this.onFirstWrite?.()
  }

  body(): Buffer {
    return Buffer.concat(this.chunks)
  }
}

function makeReq(method = 'GET', range?: string): IncomingMessage {
  return {
    method,
    headers: range ? { range } : {}
  } as unknown as IncomingMessage
}

function asRes(r: FakeServerResponse): ServerResponse {
  return r as unknown as ServerResponse
}

interface StreamOpts {
  offset: number
  maxBytes: number
  signal: AbortSignal
}

function statClient(size: number): {
  stat: Mock
  readStream: Mock<(path: string, opts: StreamOpts) => AsyncIterable<Uint8Array>>
} {
  return {
    stat: vi.fn(async () => ({ exists: true, is_file: true, size })),
    readStream: vi.fn<(path: string, opts: StreamOpts) => AsyncIterable<Uint8Array>>()
  }
}

function bytesClient(content: Uint8Array): ReturnType<typeof statClient> {
  const c = statClient(content.byteLength)
  c.readStream.mockImplementation((_p: string, opts: StreamOpts) => {
    return (async function* () {
      const end = opts.offset + opts.maxBytes
      for (let pos = opts.offset; pos < end; pos += 4) {
        yield content.subarray(pos, Math.min(pos + 4, end))
      }
    })()
  })
  return c
}

function waitDone(res: FakeServerResponse): Promise<void> {
  if (res.writableFinished || res.destroyed) return Promise.resolve()
  return new Promise((resolve) => {
    res.once('finish', () => resolve())
    res.once('close', () => resolve())
  })
}

const tick = (ms = 10): Promise<void> => new Promise((r) => setTimeout(r, ms))

describe('sendExecFileResponse', () => {
  let client: ReturnType<typeof bytesClient>

  beforeEach(() => {
    client = bytesClient(new TextEncoder().encode('0123456789'))
  })

  it('HF-01 200 整文件：头齐全（png、no-cache、nosniff），无 CSP / Content-Range', async () => {
    const res = new FakeServerResponse()
    await sendExecFileResponse(
      makeReq(),
      asRes(res),
      client as unknown as ExecClient,
      '/exec/a.png'
    )
    await waitDone(res)
    expect(res.statusCode).toBe(200)
    expect(res.headers['Content-Type']).toBe('image/png')
    expect(res.headers['Accept-Ranges']).toBe('bytes')
    expect(res.headers['Cache-Control']).toBe('no-cache')
    expect(res.headers['X-Content-Type-Options']).toBe('nosniff')
    expect(Number(res.headers['Content-Length'])).toBe(10)
    expect('Content-Range' in res.headers).toBe(false)
    expect('Content-Security-Policy' in res.headers).toBe(false)
    expect(res.body().toString('utf8')).toBe('0123456789')
    expect(client.readStream).toHaveBeenCalledTimes(1)
    const opts = client.readStream.mock.calls[0][1]
    expect(opts).toMatchObject({ offset: 0, maxBytes: 10 })
    expect(opts.signal).toBeInstanceOf(AbortSignal)
  })

  it('HF-02 RFC Range 矩阵：bytes=3-6 / 6- / 0-9 / 多段与非 bytes 单位回 200', async () => {
    const cases: Array<{
      range: string
      status: number
      cr?: string
      body: string
      off: number
      max: number
    }> = [
      { range: 'bytes=3-6', status: 206, cr: 'bytes 3-6/10', body: '3456', off: 3, max: 4 },
      { range: 'bytes=6-', status: 206, cr: 'bytes 6-9/10', body: '6789', off: 6, max: 4 },
      { range: 'bytes=0-9', status: 206, cr: 'bytes 0-9/10', body: '0123456789', off: 0, max: 10 },
      { range: 'bytes=0-1,4-5', status: 200, body: '0123456789', off: 0, max: 10 },
      { range: 'items=0-1', status: 200, body: '0123456789', off: 0, max: 10 }
    ]
    for (const c of cases) {
      client.readStream.mockClear()
      const res = new FakeServerResponse()
      await sendExecFileResponse(
        makeReq('GET', c.range),
        asRes(res),
        client as unknown as ExecClient,
        '/exec/a.bin'
      )
      await waitDone(res)
      expect(res.statusCode).toBe(c.status)
      expect(Number(res.headers['Content-Length'])).toBe(c.body.length)
      if (c.cr) expect(res.headers['Content-Range']).toBe(c.cr)
      else expect('Content-Range' in res.headers).toBe(false)
      expect(res.body().toString('utf8')).toBe(c.body)
      expect(client.readStream.mock.calls[0][1]).toMatchObject({ offset: c.off, maxBytes: c.max })
    }
  })

  it('HF-03 RFC 后缀范围：bytes=-4 → 6-9、bytes=-20 → 0-9、bytes=-0 / 空文件 → 416', async () => {
    for (const [range, off, max, body, cr] of [
      ['bytes=-4', 6, 4, '6789', 'bytes 6-9/10'],
      ['bytes=-20', 0, 10, '0123456789', 'bytes 0-9/10']
    ] as const) {
      client.readStream.mockClear()
      const res = new FakeServerResponse()
      await sendExecFileResponse(
        makeReq('GET', range),
        asRes(res),
        client as unknown as ExecClient,
        '/exec/a.bin'
      )
      await waitDone(res)
      expect(res.statusCode).toBe(206)
      expect(res.headers['Content-Range']).toBe(cr)
      expect(res.body().toString('utf8')).toBe(body)
      expect(client.readStream.mock.calls[0][1]).toMatchObject({ offset: off, maxBytes: max })
    }

    // bytes=-0 → 416
    client.readStream.mockClear()
    const r416 = new FakeServerResponse()
    await sendExecFileResponse(
      makeReq('GET', 'bytes=-0'),
      asRes(r416),
      client as unknown as ExecClient,
      '/exec/a.bin'
    )
    await waitDone(r416)
    expect(r416.statusCode).toBe(416)
    expect(Number(r416.headers['Content-Length'])).toBe(0)
    expect(r416.headers['Content-Range']).toBe('bytes */10')
    expect(r416.headers['Cache-Control']).toBe('no-store')
    expect(r416.body().length).toBe(0)
    expect(client.readStream).not.toHaveBeenCalled()

    // size=0 时 bytes=-4 → 416 bytes */0
    const empty = statClient(0)
    const r0 = new FakeServerResponse()
    await sendExecFileResponse(
      makeReq('GET', 'bytes=-4'),
      asRes(r0),
      empty as unknown as ExecClient,
      '/exec/a.bin'
    )
    await waitDone(r0)
    expect(r0.statusCode).toBe(416)
    expect(r0.headers['Content-Range']).toBe('bytes */0')
    expect(empty.readStream).not.toHaveBeenCalled()
  })

  it('HF-04 416 普通越界：bytes=10- 与 bytes=20-30', async () => {
    for (const range of ['bytes=10-', 'bytes=20-30']) {
      client.readStream.mockClear()
      const res = new FakeServerResponse()
      await sendExecFileResponse(
        makeReq('GET', range),
        asRes(res),
        client as unknown as ExecClient,
        '/exec/a.bin'
      )
      await waitDone(res)
      expect(res.statusCode).toBe(416)
      expect(res.headers['Content-Range']).toBe('bytes */10')
      expect(client.readStream).not.toHaveBeenCalled()
    }
  })

  it('HF-05 HEAD（带与不带 Range）与 size=0 只回头不读流', async () => {
    const big = statClient(100)
    const r1 = new FakeServerResponse()
    await sendExecFileResponse(
      makeReq('HEAD'),
      asRes(r1),
      big as unknown as ExecClient,
      '/exec/a.bin'
    )
    await waitDone(r1)
    expect(r1.statusCode).toBe(200)
    expect(Number(r1.headers['Content-Length'])).toBe(100)
    expect(r1.body().length).toBe(0)

    const r2 = new FakeServerResponse()
    await sendExecFileResponse(
      makeReq('HEAD', 'bytes=2-5'),
      asRes(r2),
      big as unknown as ExecClient,
      '/exec/a.bin'
    )
    await waitDone(r2)
    expect(r2.statusCode).toBe(206)
    expect(Number(r2.headers['Content-Length'])).toBe(4)
    expect(r2.headers['Content-Range']).toBe('bytes 2-5/100')
    expect(r2.body().length).toBe(0)
    expect(big.readStream).not.toHaveBeenCalled()

    const empty = statClient(0)
    const r3 = new FakeServerResponse()
    await sendExecFileResponse(
      makeReq('GET'),
      asRes(r3),
      empty as unknown as ExecClient,
      '/exec/a.bin'
    )
    await waitDone(r3)
    expect(r3.statusCode).toBe(200)
    expect(Number(r3.headers['Content-Length'])).toBe(0)
    expect(empty.readStream).not.toHaveBeenCalled()
  })

  it('HF-06 stat 错误矩阵：不存在 / 目录 / EACCES / EPERM / ENOENT / 无 code → 404 或 403', async () => {
    const cases: Array<{
      statResult?: { exists: boolean; is_file: boolean; size: number }
      err?: { code?: string }
      status: number
      body: string
    }> = [
      { statResult: { exists: false, is_file: false, size: 0 }, status: 404, body: 'Not found.' },
      { statResult: { exists: true, is_file: false, size: 10 }, status: 404, body: 'Not found.' },
      { err: { code: 'EACCES' }, status: 403, body: 'Forbidden.' },
      { err: { code: 'EPERM' }, status: 403, body: 'Forbidden.' },
      { err: {}, status: 404, body: 'Not found.' },
      { err: { code: 'ENOENT' }, status: 404, body: 'Not found.' }
    ]
    for (const c of cases) {
      const cl = {
        stat: c.statResult
          ? vi.fn(async () => c.statResult)
          : vi.fn(async () => {
              throw c.err
            }),
        readStream: vi.fn()
      }
      const res = new FakeServerResponse()
      await sendExecFileResponse(makeReq(), asRes(res), cl as unknown as ExecClient, '/exec/a.bin')
      await waitDone(res)
      expect(res.statusCode).toBe(c.status)
      expect(res.body().toString('utf8')).toBe(c.body)
      expect(res.headers['Content-Type']).toBe('text/plain; charset=utf-8')
      expect(res.headers['Cache-Control']).toBe('no-store')
      expect(res.headers['X-Content-Type-Options']).toBe('nosniff')
      expect(cl.readStream).not.toHaveBeenCalled()
    }
  })

  it('HF-07 SVG CSP=sandbox；extraHeaders 透传且覆盖 Cache-Control', async () => {
    const svg = bytesClient(new Uint8Array([60, 115, 118, 103, 62, 60, 47, 62]))
    const rSvg = new FakeServerResponse()
    await sendExecFileResponse(makeReq(), asRes(rSvg), svg as unknown as ExecClient, '/exec/a.svg')
    await waitDone(rSvg)
    expect(rSvg.headers['Content-Security-Policy']).toBe('sandbox')
    expect(rSvg.headers['Content-Type']).toBe('image/svg+xml')

    client.readStream.mockClear()
    const rPng = new FakeServerResponse()
    await sendExecFileResponse(
      makeReq(),
      asRes(rPng),
      client as unknown as ExecClient,
      '/exec/a.png'
    )
    await waitDone(rPng)
    expect('Content-Security-Policy' in rPng.headers).toBe(false)

    client.readStream.mockClear()
    const rExtra = new FakeServerResponse()
    await sendExecFileResponse(
      makeReq(),
      asRes(rExtra),
      client as unknown as ExecClient,
      '/exec/a.png',
      {
        'Content-Disposition': 'attachment; filename="a.png"',
        'Cache-Control': 'no-store'
      }
    )
    await waitDone(rExtra)
    expect(rExtra.headers['Content-Disposition']).toBe('attachment; filename="a.png"')
    expect(rExtra.headers['Cache-Control']).toBe('no-store')
    expect(rExtra.headers['Accept-Ranges']).toBe('bytes')
  })

  it('HF-08 res 提前 close（客户端断开）→ signal abort、生成器 finally 执行、writableEnded=false', async () => {
    let capturedSignal: AbortSignal | undefined
    let cleanedUp = false
    const cl = {
      stat: vi.fn(async () => ({ exists: true, is_file: true, size: 64 })),
      readStream: vi.fn((_p: string, opts: StreamOpts) => {
        capturedSignal = opts.signal
        return (async function* () {
          try {
            for (let i = 0; i < 16; i++) {
              yield new Uint8Array(4).fill(i + 1)
              await tick(10)
            }
          } finally {
            cleanedUp = true
          }
        })()
      })
    }
    const res = new FakeServerResponse()
    const closed = new Promise<void>((resolve) => res.once('close', () => resolve()))
    res.onFirstWrite = () => {
      if (!res.writableEnded) res.destroy()
    }
    await sendExecFileResponse(makeReq(), asRes(res), cl as unknown as ExecClient, '/exec/a.bin')
    await closed
    await tick(30)
    expect(capturedSignal?.aborted).toBe(true)
    expect(cleanedUp).toBe(true)
    expect(res.writableEnded).toBe(false)
  })

  it('HF-09 正常写完后 close 不误 abort（signal 全程未 abort）', async () => {
    const content = new TextEncoder().encode('hello world 123')
    const cl = {
      stat: vi.fn(async () => ({ exists: true, is_file: true, size: content.length })),
      readStream: vi.fn((_p: string, _opts: StreamOpts) =>
        (async function* () {
          yield content.subarray(0, 5)
          yield content.subarray(5)
        })()
      )
    }
    const res = new FakeServerResponse()
    await sendExecFileResponse(makeReq(), asRes(res), cl as unknown as ExecClient, '/exec/a.bin')
    await waitDone(res)
    await tick(20)
    const opts = cl.readStream.mock.calls[0][1]
    expect(res.writableEnded).toBe(true)
    expect(res.body().toString('utf8')).toBe(new TextDecoder().decode(content))
    expect(opts.signal.aborted).toBe(false)
    res.emit('close')
    expect(opts.signal.aborted).toBe(false)
  })

  it('HF-10 readStream 迭代中途 throw → signal abort、连接销毁、无 unhandled rejection', async () => {
    let capturedSignal: AbortSignal | undefined
    const cl = {
      stat: vi.fn(async () => ({ exists: true, is_file: true, size: 20 })),
      readStream: vi.fn((_p: string, opts: StreamOpts) => {
        capturedSignal = opts.signal
        return (async function* () {
          yield new Uint8Array(4).fill(1)
          throw new Error('execd lost')
        })()
      })
    }
    const unhandled: unknown[] = []
    const onUnhandled = (e: unknown): void => {
      unhandled.push(e)
    }
    process.on('unhandledRejection', onUnhandled)
    try {
      const res = new FakeServerResponse()
      const destroySpy = vi.spyOn(res, 'destroy')
      const closed = new Promise<void>((resolve) => res.once('close', () => resolve()))
      await sendExecFileResponse(makeReq(), asRes(res), cl as unknown as ExecClient, '/exec/a.bin')
      await closed
      await tick(20)
      expect(capturedSignal?.aborted).toBe(true)
      expect(destroySpy).toHaveBeenCalled()
      expect(unhandled).toEqual([])
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }
  })

  it('HF-11 [加固] readStream 同步 throw → 不向外 reject、res.destroy 被调用且 writableEnded=false', async () => {
    let capturedSignal: AbortSignal | undefined
    const cl = {
      stat: vi.fn(async () => ({ exists: true, is_file: true, size: 10 })),
      readStream: vi.fn((_p: string, opts: StreamOpts) => {
        capturedSignal = opts.signal
        throw new Error('sync fail')
      })
    }
    const res = new FakeServerResponse()
    const destroySpy = vi.spyOn(res, 'destroy')
    await expect(
      sendExecFileResponse(makeReq(), asRes(res), cl as unknown as ExecClient, '/exec/a.bin')
    ).resolves.toBeUndefined()
    expect(destroySpy).toHaveBeenCalled()
    expect(res.writableEnded).toBe(false)
    expect(capturedSignal?.aborted).toBe(true)
  })
})
