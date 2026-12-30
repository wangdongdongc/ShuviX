/**
 * `createNodeGitHttpClient` 控制面原生 fetch 适配器契约测试（Group C: NH-01 ~ NH-09）。
 *
 * 覆盖：
 * - method 归一、`redirect: 'manual'`、响应状态与小写响应头映射、url 回退
 * - POST 多 chunk 二进制请求体拼接与空体省略；GET/HEAD 不发送也不消费 req.body 迭代器（DEF-05）
 * - 响应体 ReadableStream 逐块流式消费、null 响应体、return()/throw() 取消底层流
 * - AbortSignal 组合、超时中止与非有限/非正 timeoutMs 保护（DEF-05）
 * - 与 createCredentialHttpClient 协同完成跨 origin 重定向剥离 Authorization
 */
import { describe, expect, it, vi } from 'vitest'
import { createCredentialHttpClient } from '@shuvix/agent-runtime'
import { createNodeGitHttpClient } from '../nodeGitHttpClient'

async function* chunkStream(chunks: Uint8Array[]): AsyncIterableIterator<Uint8Array> {
  for (const chunk of chunks) yield chunk
}

function makeResponseWithUrl(
  body: BodyInit | null,
  init: ResponseInit,
  responseUrl: string
): Response {
  const res = new Response(body, init)
  if (responseUrl) {
    Object.defineProperty(res, 'url', { value: responseUrl, configurable: true })
  }
  return res
}

describe('createNodeGitHttpClient（Group C）', () => {
  it('NH-01: method 归一、固定 redirect:manual、请求头透传与响应字段/小写头/url 回退映射', async () => {
    const fetchFn = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        makeResponseWithUrl(
          new Uint8Array([1]),
          {
            status: 201,
            statusText: 'Created',
            headers: { 'X-Custom-Header': 'Val', 'Content-Type': 'application/octet-stream' }
          },
          'https://git.example.test/final'
        )
      )
      .mockResolvedValueOnce(
        // 合成 Response 的 res.url 为空串时应回退到 req.url
        new Response(null, { status: 204, statusText: 'No Content' })
      )

    const client = createNodeGitHttpClient({ fetchFn })

    const r1 = await client.request({
      url: 'https://git.example.test/start',
      method: 'post',
      headers: { Accept: 'application/x-git-upload-pack-result' }
    })
    expect(fetchFn).toHaveBeenNthCalledWith(
      1,
      'https://git.example.test/start',
      expect.objectContaining({
        method: 'POST',
        headers: { Accept: 'application/x-git-upload-pack-result' },
        redirect: 'manual'
      })
    )
    expect(r1.statusCode).toBe(201)
    expect(r1.statusMessage).toBe('Created')
    expect(r1.method).toBe('POST')
    expect(r1.url).toBe('https://git.example.test/final')
    expect(r1.headers?.['x-custom-header']).toBe('Val')
    expect(r1.headers?.['content-type']).toBe('application/octet-stream')

    const r2 = await client.request({ url: 'https://git.example.test/empty' })
    expect(fetchFn).toHaveBeenNthCalledWith(
      2,
      'https://git.example.test/empty',
      expect.objectContaining({ method: 'GET', headers: {}, redirect: 'manual' })
    )
    expect(r2.method).toBe('GET')
    expect(r2.url).toBe('https://git.example.test/empty')
    expect(r2.statusCode).toBe(204)
  })

  it('NH-02: POST 多 chunk 二进制请求体（含空 chunk）拼成单块 Uint8Array；缺省/空迭代器/全空 chunk 省略 init.body', async () => {
    const capturedInits: Array<RequestInit | undefined> = []
    const fetchFn = vi.fn<typeof fetch>(async (_input, init) => {
      capturedInits.push(init)
      return new Response('ok', { status: 200 })
    })
    const client = createNodeGitHttpClient({ fetchFn })

    await client.request({
      url: 'https://git.example.test/upload',
      method: 'POST',
      body: chunkStream([
        Uint8Array.from([0, 1, 2]),
        new Uint8Array(0),
        Uint8Array.from([254, 255])
      ])
    })
    expect(capturedInits[0]?.body).toBeInstanceOf(Uint8Array)
    expect(Array.from(capturedInits[0]?.body as Uint8Array)).toEqual([0, 1, 2, 254, 255])

    await client.request({ url: 'https://git.example.test/p1', method: 'POST' })
    await client.request({
      url: 'https://git.example.test/p2',
      method: 'POST',
      body: chunkStream([])
    })
    await client.request({
      url: 'https://git.example.test/p3',
      method: 'POST',
      body: chunkStream([new Uint8Array(0), new Uint8Array(0)])
    })
    for (const idx of [1, 2, 3]) {
      expect(capturedInits[idx]?.body).toBeUndefined()
    }
  })

  it('NH-03: 响应体按 ReadableStream 逐块流式产出（不整包缓冲）；res.body 为 null 时安全返回空迭代器', async () => {
    let controller!: ReadableStreamDefaultController<Uint8Array>
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        controller = c
      }
    })
    const fetchFn = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(stream, { status: 200 }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))

    const client = createNodeGitHttpClient({ fetchFn })
    const res = await client.request({ url: 'https://git.example.test/pack' })
    expect(res.body).toBeDefined()

    // 第一块入队即可立刻读出，无需等整个流结束
    controller.enqueue(Uint8Array.from([10, 20]))
    const first = await res.body!.next()
    expect(first.done).toBe(false)
    expect(Array.from(first.value)).toEqual([10, 20])

    controller.enqueue(Uint8Array.from([30]))
    controller.close()
    const second = await res.body!.next()
    expect(second.done).toBe(false)
    expect(Array.from(second.value)).toEqual([30])
    const end = await res.body!.next()
    expect(end.done).toBe(true)

    // null 响应体
    const emptyRes = await client.request({ url: 'https://git.example.test/no-body' })
    const chunks: Uint8Array[] = []
    for await (const c of emptyRes.body!) chunks.push(c)
    expect(chunks).toEqual([])
    expect(await emptyRes.body!.return?.()).toEqual({ done: true, value: undefined })
    await expect(emptyRes.body!.throw?.(new Error('empty-throw'))).rejects.toThrow('empty-throw')
  })

  it('NH-04: GET 与 HEAD（含小写）既不附带 init.body 也不消费 req.body 迭代器（DEF-05）', async () => {
    const capturedInits: Array<RequestInit | undefined> = []
    const fetchFn = vi.fn<typeof fetch>(async (_input, init) => {
      capturedInits.push(init)
      return new Response(null, { status: 200 })
    })
    const client = createNodeGitHttpClient({ fetchFn })

    for (const method of [undefined, 'GET', 'get', 'HEAD', 'head']) {
      const nextSpy = vi.fn(async () => ({ done: false as const, value: Uint8Array.from([1, 2]) }))
      const spyBody: AsyncIterableIterator<Uint8Array> = {
        next: nextSpy,
        [Symbol.asyncIterator]() {
          return this
        }
      }
      await client.request({
        url: 'https://git.example.test/info/refs',
        method,
        body: spyBody
      })
      expect(nextSpy).not.toHaveBeenCalled()
    }
    for (const init of capturedInits) {
      expect(init?.body).toBeUndefined()
    }
  })

  it('NH-05: 提前 break（return()）或 throw() 取消底层 ReadableStream 释放读取器', async () => {
    let cancelReason1: unknown = 'not-cancelled'
    const stream1 = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(Uint8Array.from([1]))
        c.enqueue(Uint8Array.from([2]))
      },
      cancel(reason) {
        cancelReason1 = reason
      }
    })

    let cancelReason2: unknown = 'not-cancelled'
    const stream2 = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(Uint8Array.from([9]))
      },
      cancel(reason) {
        cancelReason2 = reason
      }
    })

    const fetchFn = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(stream1, { status: 200 }))
      .mockResolvedValueOnce(new Response(stream2, { status: 200 }))

    const client = createNodeGitHttpClient({ fetchFn })

    // 提前 break 触发 return() -> reader.cancel()
    const r1 = await client.request({ url: 'https://git.example.test/s1' })
    const seen: number[] = []
    for await (const chunk of r1.body!) {
      seen.push(...chunk)
      break
    }
    expect(seen).toEqual([1])
    expect(cancelReason1).not.toBe('not-cancelled')

    // throw(err) -> reader.cancel(err) 并重新抛出 err
    const r2 = await client.request({ url: 'https://git.example.test/s2' })
    const boom = new Error('consumer-abort')
    await expect(r2.body!.throw!(boom)).rejects.toBe(boom)
    expect(cancelReason2).toBe(boom)
  })

  it('NH-06: 调用方 AbortSignal 传播到 fetch init.signal；非 AbortSignal 伪值被安全忽略', async () => {
    const signals: Array<AbortSignal | null | undefined> = []
    const fetchFn = vi.fn<typeof fetch>(async (_input, init) => {
      signals.push(init?.signal)
      return new Response('ok', { status: 200 })
    })
    const client = createNodeGitHttpClient({ fetchFn })

    const ac = new AbortController()
    await client.request({ url: 'https://git.example.test/sig', signal: ac.signal })
    expect(signals[0]).toBeInstanceOf(AbortSignal)
    expect(signals[0]?.aborted).toBe(false)
    ac.abort(new Error('caller-cancelled'))
    expect(signals[0]?.aborted).toBe(true)

    for (const fakeSignal of [{}, 'not-a-signal', null, undefined]) {
      await expect(
        client.request({ url: 'https://git.example.test/fake', signal: fakeSignal })
      ).resolves.toMatchObject({ statusCode: 200 })
    }
  })

  it('NH-07: 短 timeoutMs 超时后中止传入 fetch 的 signal；默认 timeoutMs 也会挂上有效 AbortSignal', async () => {
    const defaultSignals: Array<AbortSignal | null | undefined> = []
    const defaultClient = createNodeGitHttpClient({
      fetchFn: vi.fn<typeof fetch>(async (_input, init) => {
        defaultSignals.push(init?.signal)
        return new Response('ok', { status: 200 })
      })
    })
    await defaultClient.request({ url: 'https://git.example.test/default-timeout' })
    expect(defaultSignals[0]).toBeInstanceOf(AbortSignal)
    expect(defaultSignals[0]?.aborted).toBe(false)

    const hangingFetch = vi.fn<typeof fetch>(
      (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          const sig = init?.signal
          if (!sig) return
          if (sig.aborted) {
            reject(sig.reason ?? new Error('aborted'))
            return
          }
          sig.addEventListener('abort', () => reject(sig.reason ?? new Error('timed out')), {
            once: true
          })
        })
    )
    const fastTimeoutClient = createNodeGitHttpClient({ fetchFn: hangingFetch, timeoutMs: 25 })
    await expect(
      fastTimeoutClient.request({ url: 'https://git.example.test/slow' })
    ).rejects.toThrow()
  })

  it('NH-08: timeoutMs 为 Infinity / NaN / 0 / 负数时不抛错（DEF-05）：无调用方 signal 则省略，有则直接透传调用方 signal', async () => {
    for (const timeoutMs of [Infinity, Number.NaN, 0, -50]) {
      const captured: Array<AbortSignal | null | undefined> = []
      const fetchFn = vi.fn<typeof fetch>(async (_input, init) => {
        captured.push(init?.signal)
        return new Response('ok', { status: 200 })
      })
      const client = createNodeGitHttpClient({ fetchFn, timeoutMs })

      const r1 = await client.request({ url: 'https://git.example.test/no-sig' })
      expect(r1.statusCode).toBe(200)
      expect(captured[0]).toBeUndefined()

      const ac = new AbortController()
      const r2 = await client.request({
        url: 'https://git.example.test/with-sig',
        signal: ac.signal
      })
      expect(r2.statusCode).toBe(200)
      expect(captured[1]).toBe(ac.signal)
    }
  })

  it('NH-09: 底层保持 redirect:manual 原样返回 302，与 createCredentialHttpClient 组合后跨 origin 剥离 Authorization', async () => {
    const calls: Array<{
      url: string
      headers: Record<string, string>
      redirect?: RequestRedirect
    }> = []
    const fetchFn = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input)
      calls.push({
        url,
        headers: { ...((init?.headers as Record<string, string>) ?? {}) },
        redirect: init?.redirect
      })
      if (calls.length === 1) {
        return new Response(null, {
          status: 302,
          statusText: 'Found',
          headers: { Location: 'https://cdn.other.test/pack' }
        })
      }
      return new Response('packdata', { status: 200, statusText: 'OK' })
    })

    // 单独调用 nodeGitHttpClient 看到原始 302
    const rawClient = createNodeGitHttpClient({ fetchFn })
    const rawRes = await rawClient.request({ url: 'https://git.origin.test/repo.git' })
    expect(rawRes.statusCode).toBe(302)
    expect(rawRes.headers?.location).toBe('https://cdn.other.test/pack')
    expect(calls[0].redirect).toBe('manual')

    // 与 createCredentialHttpClient 组合：跨 origin 自动跟跳并剥离旧 Authorization
    calls.length = 0
    fetchFn.mockClear()
    const credClient = createCredentialHttpClient(createNodeGitHttpClient({ fetchFn }), {
      resolveAuthHeaders: async (url) =>
        url.startsWith('https://git.origin.test/')
          ? { Authorization: 'Bearer origin-secret' }
          : undefined
    })

    const finalRes = await credClient.request({ url: 'https://git.origin.test/repo.git' })
    expect(finalRes.statusCode).toBe(200)
    expect(calls).toHaveLength(2)
    expect(calls[0].redirect).toBe('manual')
    expect(calls[0].headers.Authorization).toBe('Bearer origin-secret')
    expect(calls[1].url).toBe('https://cdn.other.test/pack')
    expect(
      Object.keys(calls[1].headers).find((k) => k.toLowerCase() === 'authorization')
    ).toBeUndefined()
  })
})
