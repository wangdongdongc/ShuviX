/**
 * createCredentialHttpClient 鉴权优先级、跨 origin 重定向隔离与 HTTP 重定向语义契约测试。
 * transport 为内存假对象：每次把 req.body 读全记录字节并返回脚本化响应。
 */
import { describe, it, expect, afterEach, vi } from 'vitest'
import { createCredentialHttpClient } from '../credentialHttpClient'
import type { GitHttpClientLike, GitHttpRequestLike, GitHttpResponseLike } from '../httpTypes'

interface RecordedRequest {
  url: string
  method?: string
  headers: Record<string, string>
  body: Uint8Array
  signal?: unknown
}

interface ScriptResult {
  statusCode: number
  statusMessage?: string
  headers?: Record<string, string>
}

type ScriptFn = (record: RecordedRequest, hop: number) => ScriptResult

afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
})

async function readAllBytes(
  body: AsyncIterableIterator<Uint8Array> | undefined
): Promise<Uint8Array> {
  if (!body) return new Uint8Array(0)
  const chunks: Uint8Array[] = []
  let total = 0
  for await (const chunk of body) {
    if (chunk.byteLength > 0) {
      chunks.push(chunk)
      total += chunk.byteLength
    }
  }
  const out = new Uint8Array(total)
  let pos = 0
  for (const c of chunks) {
    out.set(c, pos)
    pos += c.byteLength
  }
  return out
}

async function* chunkStream(chunks: Uint8Array[]): AsyncIterableIterator<Uint8Array> {
  for (const chunk of chunks) yield chunk
}

function emptyStream(): AsyncIterableIterator<Uint8Array> {
  return chunkStream([])
}

function headerOf(headers: Record<string, string> | undefined, name: string): string | undefined {
  const all = headers ?? {}
  const key = Object.keys(all).find((k) => k.toLowerCase() === name.toLowerCase())
  return key !== undefined ? all[key] : undefined
}

function basicHeader(user: string, pass: string): string {
  return `Basic ${Buffer.from(`${user}:${pass}`, 'utf8').toString('base64')}`
}

function createFakeTransport(script?: ScriptFn): {
  transport: GitHttpClientLike
  records: RecordedRequest[]
  requestMock: ReturnType<typeof vi.fn>
} {
  const records: RecordedRequest[] = []
  const requestMock = vi.fn(async (req: GitHttpRequestLike): Promise<GitHttpResponseLike> => {
    const body = await readAllBytes(req.body)
    const record: RecordedRequest = {
      url: req.url,
      method: req.method,
      headers: { ...(req.headers ?? {}) },
      body,
      signal: req.signal
    }
    records.push(record)
    const out = script ? script(record, records.length - 1) : { statusCode: 200 }
    return {
      statusCode: out.statusCode,
      statusMessage: out.statusMessage ?? 'OK',
      headers: out.headers ?? {},
      url: record.url,
      method: record.method ?? 'GET',
      body: emptyStream()
    }
  })
  return { transport: { request: requestMock }, records, requestMock }
}

describe('createCredentialHttpClient', () => {
  it('CH-01 URL userinfo 最高优先转 Basic 且 wire URL 剥离 userinfo，自带 Authorization 也优先于 store', async () => {
    const { transport, records } = createFakeTransport()
    const resolveAuthHeaders = vi.fn(async () => ({ Authorization: 'Bearer store' }))
    const client = createCredentialHttpClient(transport, { resolveAuthHeaders })

    const res = await client.request({ url: 'https://u%40x:p%3Aq@h/r.git' })
    expect(res.statusCode).toBe(200)
    expect(records[0].url).toBe('https://h/r.git')
    expect(records[0].url).not.toContain('@')
    expect(headerOf(records[0].headers, 'authorization')).toBe(basicHeader('u@x', 'p:q'))
    expect(resolveAuthHeaders).not.toHaveBeenCalled()

    await client.request({
      url: 'https://h/other.git',
      headers: { Authorization: 'Bearer caller' }
    })
    expect(headerOf(records[1].headers, 'authorization')).toBe('Bearer caller')
    expect(resolveAuthHeaders).not.toHaveBeenCalled()
  })

  it('CH-02 调用方自带混合大小写 Authorization 保留原值不被凭据库覆盖', async () => {
    const { transport, records } = createFakeTransport()
    const resolveAuthHeaders = vi.fn(async () => ({ Authorization: 'Bearer store' }))
    const client = createCredentialHttpClient(transport, { resolveAuthHeaders })
    await client.request({
      url: 'https://h/r.git',
      headers: { aUtHoRiZaTiOn: 'Bearer mine', Accept: 'application/json' }
    })
    expect(headerOf(records[0].headers, 'authorization')).toBe('Bearer mine')
    expect(headerOf(records[0].headers, 'accept')).toBe('application/json')
    expect(resolveAuthHeaders).not.toHaveBeenCalled()
  })

  it('CH-03 无自带 Authorization 时注入凭据库头并保留 Accept 等非鉴权头', async () => {
    const { transport, records } = createFakeTransport()
    const resolveAuthHeaders = vi.fn(async (url: string) => {
      expect(url).toBe('https://h/r.git')
      return { Authorization: 'Bearer from-store', 'x-cred': 'yes' }
    })
    const client = createCredentialHttpClient(transport, { resolveAuthHeaders })
    await client.request({ url: 'https://h/r.git', headers: { Accept: 'text/plain' } })
    expect(resolveAuthHeaders).toHaveBeenCalledWith('https://h/r.git')
    expect(headerOf(records[0].headers, 'authorization')).toBe('Bearer from-store')
    expect(headerOf(records[0].headers, 'x-cred')).toBe('yes')
    expect(headerOf(records[0].headers, 'accept')).toBe('text/plain')
  })

  it('CH-04 cookie 与 proxy-authorization 大小写变体被屏蔽而 Accept 保留', async () => {
    const { transport, records } = createFakeTransport()
    const client = createCredentialHttpClient(transport, {
      resolveAuthHeaders: async () => undefined
    })
    await client.request({
      url: 'https://h/r.git',
      headers: {
        Cookie: 'a=1',
        cookie: 'b=2',
        'Proxy-Authorization': 'Basic abc',
        'PROXY-AUTHORIZATION': 'Basic def',
        Accept: 'text/plain'
      }
    })
    expect(headerOf(records[0].headers, 'cookie')).toBeUndefined()
    expect(headerOf(records[0].headers, 'proxy-authorization')).toBeUndefined()
    expect(headerOf(records[0].headers, 'accept')).toBe('text/plain')
  })

  it('CH-05 同 origin 相对跳转保留调用方 Authorization 且不调用 store', async () => {
    const { transport, records } = createFakeTransport((_record, hop) =>
      hop === 0 ? { statusCode: 302, headers: { Location: '/b' } } : { statusCode: 200 }
    )
    const resolveAuthHeaders = vi.fn(async () => ({ Authorization: 'Bearer store' }))
    const client = createCredentialHttpClient(transport, { resolveAuthHeaders })
    const res = await client.request({
      url: 'https://h/a',
      headers: { Authorization: 'Bearer caller' }
    })
    expect(res.statusCode).toBe(200)
    expect(records).toHaveLength(2)
    expect(records[1].url).toBe('https://h/b')
    expect(headerOf(records[1].headers, 'authorization')).toBe('Bearer caller')
    expect(resolveAuthHeaders).not.toHaveBeenCalled()
  })

  it('CH-06 跨 origin 跳转丢弃旧 Bearer A 并从凭据库取新 origin 的凭据头', async () => {
    const { transport, records } = createFakeTransport((_record, hop) =>
      hop === 0
        ? { statusCode: 302, headers: { Location: 'https://b.com/x' } }
        : { statusCode: 200 }
    )
    const resolveAuthHeaders = vi.fn(async (url: string) => {
      if (url !== 'https://b.com/x') return undefined
      return { Authorization: 'Bearer B' }
    })
    const client = createCredentialHttpClient(transport, { resolveAuthHeaders })
    await client.request({
      url: 'https://a.com/r',
      headers: { Authorization: 'Bearer A' }
    })
    expect(records).toHaveLength(2)
    expect(records[1].url).toBe('https://b.com/x')
    expect(headerOf(records[1].headers, 'authorization')).toBe('Bearer B')
    expect(resolveAuthHeaders).toHaveBeenCalledTimes(1)
    expect(resolveAuthHeaders).toHaveBeenCalledWith('https://b.com/x')
  })

  it('CH-07 跨 origin 且新 origin 无凭据时第二跳完全无 Authorization 与 cookie', async () => {
    const { transport, records } = createFakeTransport((_record, hop) =>
      hop === 0
        ? { statusCode: 302, headers: { Location: 'https://b.com/x' } }
        : { statusCode: 200 }
    )
    const client = createCredentialHttpClient(transport, {
      resolveAuthHeaders: async () => undefined
    })
    await client.request({
      url: 'https://a.com/r',
      headers: { Authorization: 'Bearer A', Cookie: 'secret=1' }
    })
    expect(records[1].headers).not.toHaveProperty('Authorization')
    expect(records[1].headers).not.toHaveProperty('Cookie')
    expect(headerOf(records[1].headers, 'authorization')).toBeUndefined()
    expect(headerOf(records[1].headers, 'cookie')).toBeUndefined()
  })

  it('CH-08 301 与 302 对 POST 重写 GET 并丢弃 body', async () => {
    for (const status of [301, 302]) {
      const { transport, records } = createFakeTransport((_record, hop) =>
        hop === 0 ? { statusCode: status, headers: { Location: '/next' } } : { statusCode: 200 }
      )
      const client = createCredentialHttpClient(transport, {
        resolveAuthHeaders: async () => undefined
      })
      await client.request({
        url: 'https://h/start',
        method: 'POST',
        body: chunkStream([Uint8Array.from([1, 2]), Uint8Array.from([3])])
      })
      expect(records[0].method).toBe('POST')
      expect(Array.from(records[0].body)).toEqual([1, 2, 3])
      expect(records[1].method).toBe('GET')
      expect(records[1].body.byteLength).toBe(0)
    }
  })

  it('CH-09 303 对非 GET 请求转 GET 且丢弃 body', async () => {
    for (const method of ['POST', 'PUT']) {
      const { transport, records } = createFakeTransport((_record, hop) =>
        hop === 0 ? { statusCode: 303, headers: { Location: '/see-other' } } : { statusCode: 200 }
      )
      const client = createCredentialHttpClient(transport, {
        resolveAuthHeaders: async () => undefined
      })
      await client.request({
        url: 'https://h/submit',
        method,
        body: chunkStream([Uint8Array.from([10, 20])])
      })
      expect(records[1].method).toBe('GET')
      expect(records[1].body.byteLength).toBe(0)
    }
  })

  it('CH-10 307→308 多跳保持 POST 与多 chunk（含空 chunk）二进制 body 字节完全相等', async () => {
    const payload = Uint8Array.from([0, 255, 1, 128, 42])
    const { transport, records } = createFakeTransport((_record, hop): ScriptResult => {
      if (hop === 0) return { statusCode: 307, headers: { Location: '/step1' } }
      if (hop === 1) return { statusCode: 308, headers: { location: '/step2' } }
      return { statusCode: 200 }
    })
    const client = createCredentialHttpClient(transport, {
      resolveAuthHeaders: async () => undefined
    })
    await client.request({
      url: 'https://h/upload',
      method: 'POST',
      body: chunkStream([
        Uint8Array.from([0, 255, 1]),
        new Uint8Array(0),
        Uint8Array.from([128, 42])
      ])
    })
    expect(records).toHaveLength(3)
    for (const rec of records) {
      expect(rec.method).toBe('POST')
      expect(Buffer.compare(Buffer.from(rec.body), Buffer.from(payload))).toBe(0)
    }
  })

  it('CH-11 非重定向响应或缺 Location 的 302 原样引用相等返回', async () => {
    const plainResp: GitHttpResponseLike = {
      statusCode: 200,
      statusMessage: 'OK',
      headers: { 'x-test': '1' },
      url: 'https://h/a',
      method: 'GET'
    }
    const noLocResp: GitHttpResponseLike = {
      statusCode: 302,
      statusMessage: 'Found',
      headers: {},
      url: 'https://h/no-loc',
      method: 'GET'
    }
    const request = vi.fn().mockResolvedValueOnce(plainResp).mockResolvedValueOnce(noLocResp)
    const client = createCredentialHttpClient(
      { request },
      { resolveAuthHeaders: async () => undefined }
    )
    expect(await client.request({ url: 'https://h/a' })).toBe(plainResp)
    expect(await client.request({ url: 'https://h/no-loc' })).toBe(noLocResp)
    expect(request).toHaveBeenCalledTimes(2)
  })

  it('CH-12 默认 5 次跳转上限内连续 5 个 302 后第 6 跳 200 成功返回且共请求 6 次', async () => {
    const { transport, records } = createFakeTransport((_record, hop) =>
      hop < 5 ? { statusCode: 302, headers: { Location: `/hop${hop + 1}` } } : { statusCode: 200 }
    )
    const client = createCredentialHttpClient(transport, {
      resolveAuthHeaders: async () => undefined
    })
    const res = await client.request({ url: 'https://h/hop0' })
    expect(res.statusCode).toBe(200)
    expect(records).toHaveLength(6)
  })

  it('CH-13 maxRedirects:2 连续 302 链第 3 跳仍 302 时抛 Exceeded maximum 错误', async () => {
    const { transport, requestMock } = createFakeTransport(() => ({
      statusCode: 302,
      headers: { Location: '/loop' }
    }))
    const client = createCredentialHttpClient(transport, {
      resolveAuthHeaders: async () => undefined,
      maxRedirects: 2
    })
    await expect(client.request({ url: 'https://h/start' })).rejects.toThrow(
      /Exceeded maximum of 2 HTTP redirects/
    )
    expect(requestMock).toHaveBeenCalledTimes(3)
  })

  it('CH-14 非 http(s) 协议与非法 URL 在发出请求前 reject 且 transport 零调用', async () => {
    const { transport, requestMock } = createFakeTransport()
    const client = createCredentialHttpClient(transport, {
      resolveAuthHeaders: async () => undefined
    })
    for (const url of ['ftp://example.com/x', 'ssh://example.com/x']) {
      await expect(client.request({ url })).rejects.toThrow(/Unsupported remote URL protocol/)
    }
    await expect(client.request({ url: 'not a url' })).rejects.toThrow(/Invalid remote URL/)
    expect(requestMock).not.toHaveBeenCalled()
  })

  it('CH-15 跳转到带 userinfo 的 URL 时用该 Basic 且不继承 origin1 凭据或调 store，默认 GET 且透传 signal', async () => {
    const { transport, records } = createFakeTransport((_record, hop) =>
      hop === 0
        ? { statusCode: 302, headers: { Location: 'https://u2:p2@origin2.test/b' } }
        : { statusCode: 200 }
    )
    const resolveAuthHeaders = vi.fn(async () => ({ Authorization: 'Bearer store' }))
    const client = createCredentialHttpClient(transport, { resolveAuthHeaders })
    const signal = new AbortController().signal
    const res = await client.request({
      url: 'https://origin1.test/a',
      headers: { Authorization: 'Bearer origin1' },
      signal
    })
    expect(res.statusCode).toBe(200)
    expect(records).toHaveLength(2)
    expect(records[0].method).toBe('GET')
    expect(records[1].method).toBe('GET')
    expect(records[1].url).toBe('https://origin2.test/b')
    expect(records[1].url).not.toContain('@')
    expect(headerOf(records[1].headers, 'authorization')).toBe(basicHeader('u2', 'p2'))
    expect(records[1].signal).toBe(signal)
    expect(resolveAuthHeaders).not.toHaveBeenCalled()
  })
})
