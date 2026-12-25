/**
 * createExecGitHttpClient（isomorphic-git HttpClient → SEP net.http）适配契约测试。
 */
import { describe, it, expect, afterEach, vi } from 'vitest'
import { createExecGitHttpClient, readAllHttpBody } from '../gitHttpClient'
import type { ExecClient } from '../client'
import type { NetHttpParams, NetHttpResult } from '../protocol'

afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
})

async function* chunkStream(chunks: Uint8Array[]): AsyncIterableIterator<Uint8Array> {
  for (const chunk of chunks) yield chunk
}

function makeHarness(overrides?: Partial<NetHttpResult & { data: Uint8Array }>): {
  getClient: () => Promise<ExecClient>
  netHttp: ReturnType<typeof vi.fn>
} {
  const netHttp = vi.fn(
    async (
      _params: NetHttpParams,
      _body?: Uint8Array,
      _signal?: AbortSignal
    ): Promise<NetHttpResult & { data: Uint8Array }> => ({
      status: 200,
      statusText: 'OK',
      url: 'https://example.com/final',
      method: 'GET',
      headers: { 'x-default': '1' },
      data: new Uint8Array([1, 2, 3]),
      ...overrides
    })
  )
  const client = { netHttp } as unknown as ExecClient
  const getClient = vi.fn(async (): Promise<ExecClient> => client)
  return { getClient, netHttp }
}

describe('createExecGitHttpClient', () => {
  it('EH-01 多 chunk 二进制 body 拼接成单个 Uint8Array 作第 2 参，url/method/headers 透传', async () => {
    const { getClient, netHttp } = makeHarness()
    const client = createExecGitHttpClient(getClient)
    await client.request({
      url: 'https://git.example.com/r.git/git-upload-pack',
      method: 'POST',
      headers: { 'content-type': 'application/octet-stream' },
      body: chunkStream([Uint8Array.from([1, 2]), new Uint8Array(0), Uint8Array.from([3, 4])])
    })
    expect(netHttp).toHaveBeenCalledTimes(1)
    const [params, body] = netHttp.mock.calls[0] as [NetHttpParams, Uint8Array | undefined]
    expect(params.url).toBe('https://git.example.com/r.git/git-upload-pack')
    expect(params.method).toBe('POST')
    expect(params.headers).toEqual({ 'content-type': 'application/octet-stream' })
    expect(body).toBeInstanceOf(Uint8Array)
    expect(body).toBeDefined()
    expect(Array.from(body ?? [])).toEqual([1, 2, 3, 4])
  })

  it('EH-02 body 缺省、空迭代器、仅空 Uint8Array(0) chunk 三种情况第 2 参均为 undefined', async () => {
    const { getClient, netHttp } = makeHarness()
    const client = createExecGitHttpClient(getClient)
    await client.request({ url: 'https://example.com/1' })
    await client.request({ url: 'https://example.com/2', body: chunkStream([]) })
    await client.request({
      url: 'https://example.com/3',
      body: chunkStream([new Uint8Array(0), new Uint8Array(0)])
    })
    expect(netHttp).toHaveBeenCalledTimes(3)
    for (const call of netHttp.mock.calls) {
      expect(call[1]).toBeUndefined()
    }
  })

  it('EH-03 默认与自定义 timeoutMs/maxBytes/method/headers 正确映射', async () => {
    const { getClient, netHttp } = makeHarness()
    const defaultClient = createExecGitHttpClient(getClient)
    await defaultClient.request({ url: 'https://example.com/default' })
    const defParams = (netHttp.mock.calls[0] as [NetHttpParams])[0]
    expect(defParams.method).toBe('GET')
    expect(defParams.headers).toEqual({})
    expect(defParams.timeout_ms).toBe(60_000)
    expect(defParams.max_bytes).toBeUndefined()

    const customClient = createExecGitHttpClient(getClient, { timeoutMs: 1234, maxBytes: 4096 })
    await customClient.request({
      url: 'https://example.com/custom',
      method: 'POST',
      headers: { Accept: 'application/json' }
    })
    const customParams = (netHttp.mock.calls[1] as [NetHttpParams])[0]
    expect(customParams).toEqual({
      url: 'https://example.com/custom',
      method: 'POST',
      headers: { Accept: 'application/json' },
      timeout_ms: 1234,
      max_bytes: 4096
    })
  })

  it('EH-04 真 AbortSignal 作第 3 参透传，伪 signal 或 undefined 则第 3 参为 undefined', async () => {
    const { getClient, netHttp } = makeHarness()
    const client = createExecGitHttpClient(getClient)
    const signal = new AbortController().signal
    await client.request({ url: 'https://example.com/sig', signal })
    expect(netHttp.mock.calls[0][2]).toBe(signal)

    for (const badSignal of [{}, 'not-a-signal', undefined]) {
      await client.request({ url: 'https://example.com/no-sig', signal: badSignal })
    }
    for (const idx of [1, 2, 3]) {
      expect(netHttp.mock.calls[idx][2]).toBeUndefined()
    }
  })

  it('EH-05 响应字段映射 statusCode/statusMessage 与 url/method/headers 一致', async () => {
    const { getClient } = makeHarness({
      status: 418,
      statusText: "I'm a teapot",
      url: 'https://redirected.example.com/end',
      method: 'POST',
      headers: { 'x-res': 'yes', 'content-length': '0' },
      data: new Uint8Array(0)
    })
    const client = createExecGitHttpClient(getClient)
    const res = await client.request({ url: 'https://example.com/start', method: 'POST' })
    expect(res.statusCode).toBe(418)
    expect(res.statusMessage).toBe("I'm a teapot")
    expect(res.url).toBe('https://redirected.example.com/end')
    expect(res.method).toBe('POST')
    expect(res.headers).toEqual({ 'x-res': 'yes', 'content-length': '0' })
  })

  it('EH-06 返回 body 迭代器：非空读出 1 个相同字节 chunk，空读出 0 chunk；readAllHttpBody 一致', async () => {
    const data = new Uint8Array([9, 8, 7, 0, 255])
    const nonEmptyClient = createExecGitHttpClient(makeHarness({ data }).getClient)
    const nonEmptyRes = await nonEmptyClient.request({ url: 'https://example.com/data' })
    const chunks: Uint8Array[] = []
    for await (const chunk of nonEmptyRes.body ?? chunkStream([])) {
      chunks.push(chunk)
    }
    expect(chunks).toHaveLength(1)
    expect(Array.from(chunks[0])).toEqual(Array.from(data))
    const freshNonEmpty = await nonEmptyClient.request({ url: 'https://example.com/data2' })
    const collected = await readAllHttpBody(freshNonEmpty.body)
    expect(Array.from(collected)).toEqual(Array.from(data))

    const emptyClient = createExecGitHttpClient(makeHarness({ data: new Uint8Array(0) }).getClient)
    const emptyRes = await emptyClient.request({ url: 'https://example.com/empty' })
    const emptyChunks: Uint8Array[] = []
    for await (const chunk of emptyRes.body ?? chunkStream([])) {
      emptyChunks.push(chunk)
    }
    expect(emptyChunks).toHaveLength(0)
    const freshEmpty = await emptyClient.request({ url: 'https://example.com/empty2' })
    const emptyCollected = await readAllHttpBody(freshEmpty.body)
    expect(emptyCollected.byteLength).toBe(0)
  })
})
