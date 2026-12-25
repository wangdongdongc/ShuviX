/**
 * isomorphic-git `HttpClient` 鉴权与重定向装饰器（纯 TS，宿主无关）。
 *
 * 优先级（每个真实 HTTP 请求独立判定）：
 *   1. URL 自带 userinfo（`https://user:pass@host/...` 由 isomorphic-git 转成 `Authorization` 头，或直接出现在 URL 上）；
 *   2. 同 origin 内调用方已有的 `Authorization` 头；
 *   3. `resolveAuthHeaders(url)` 从宿主加密凭据库按 host/pathPrefix 自动匹配出的鉴权头（无自带 auth 时才注入）。
 *
 * 跨 origin 重定向绝不继承上一跳的 Authorization/Cookie；底层 `transport` 须不自动跟随重定向。
 */
import type { GitHttpClientLike, GitHttpRequestLike, GitHttpResponseLike } from './httpTypes'

const B64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'

function bytesToBase64(bytes: Uint8Array): string {
  let out = ''
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i]
    const b1 = i + 1 < bytes.length ? bytes[i + 1] : 0
    const b2 = i + 2 < bytes.length ? bytes[i + 2] : 0
    out += B64_ALPHABET[b0 >> 2]
    out += B64_ALPHABET[((b0 & 0x03) << 4) | (b1 >> 4)]
    out += i + 1 < bytes.length ? B64_ALPHABET[((b1 & 0x0f) << 2) | (b2 >> 6)] : '='
    out += i + 2 < bytes.length ? B64_ALPHABET[b2 & 0x3f] : '='
  }
  return out
}

function safeDecodeUri(s: string): string {
  try {
    return decodeURIComponent(s)
  } catch {
    return s
  }
}

export function basicAuthHeader(username: string, password: string): string {
  return `Basic ${bytesToBase64(new TextEncoder().encode(`${username}:${password}`))}`
}

function singleBody(data: Uint8Array | undefined): AsyncIterableIterator<Uint8Array> | undefined {
  if (!data || data.byteLength === 0) return undefined
  let sent = false
  return {
    async next(): Promise<IteratorResult<Uint8Array>> {
      if (sent) return { done: true, value: undefined }
      sent = true
      return { done: false, value: data }
    },
    async return(value?: unknown): Promise<IteratorResult<Uint8Array>> {
      sent = true
      void value
      return { done: true, value: undefined }
    },
    async throw(err?: unknown): Promise<IteratorResult<Uint8Array>> {
      sent = true
      throw err
    },
    [Symbol.asyncIterator]() {
      return this
    }
  }
}

async function readRequestBody(
  body: AsyncIterableIterator<Uint8Array> | undefined
): Promise<Uint8Array | undefined> {
  if (!body) return undefined
  const chunks: Uint8Array[] = []
  let total = 0
  for await (const c of body) {
    if (c.byteLength > 0) {
      chunks.push(c)
      total += c.byteLength
    }
  }
  if (total === 0) return undefined
  const out = new Uint8Array(total)
  let pos = 0
  for (const c of chunks) {
    out.set(c, pos)
    pos += c.byteLength
  }
  return out
}

function findHeaderKey(headers: Record<string, string>, name: string): string | undefined {
  const lower = name.toLowerCase()
  for (const k of Object.keys(headers)) {
    if (k.toLowerCase() === lower) return k
  }
  return undefined
}

function headerValue(headers: Record<string, string> | undefined, key: string): string | undefined {
  if (!headers) return undefined
  const k = findHeaderKey(headers, key)
  return k !== undefined ? headers[k] : undefined
}

function cleanCallerHeaders(
  headers: Record<string, string> | undefined,
  dropAuth: boolean,
  blockExtra: readonly string[]
): Record<string, string> {
  const blocked = new Set<string>([
    'cookie',
    'proxy-authorization',
    ...(dropAuth ? ['authorization'] : []),
    ...blockExtra.map((s) => s.toLowerCase())
  ])
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(headers ?? {})) {
    if (!blocked.has(k.toLowerCase())) out[k] = v
  }
  return out
}

export function createCredentialHttpClient(
  transport: GitHttpClientLike,
  opts: {
    resolveAuthHeaders: (url: string) => Promise<Record<string, string> | undefined>
    maxRedirects?: number
  }
): GitHttpClientLike {
  const maxRedirects = opts.maxRedirects ?? 5

  async function request(req: GitHttpRequestLike): Promise<GitHttpResponseLike> {
    const initialBody = await readRequestBody(req.body)
    let currentUrl = req.url
    let method = (req.method ?? 'GET').toUpperCase()
    let bodyBytes: Uint8Array | undefined = initialBody
    let initialOrigin: string | undefined

    for (let hop = 0; hop <= maxRedirects; hop++) {
      let parsed: URL
      try {
        parsed = new URL(currentUrl)
      } catch {
        throw new Error(`Invalid remote URL: ${currentUrl.slice(0, 200)}`)
      }
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new Error(`Unsupported remote URL protocol: ${parsed.protocol}`)
      }
      const origin = parsed.origin
      if (initialOrigin === undefined) initialOrigin = origin

      // 直接带 userinfo 的 URL（若有）：转成 Basic 头并在 wire URL 上剥掉
      let urlUserinfoHeader: string | undefined
      if (parsed.username || parsed.password) {
        urlUserinfoHeader = basicAuthHeader(
          safeDecodeUri(parsed.username),
          safeDecodeUri(parsed.password)
        )
        parsed.username = ''
        parsed.password = ''
      }
      const wireUrl = parsed.toString()
      const crossOrigin = origin !== initialOrigin

      // 跨 origin 跳转时不继承上一步 Authorization；同 origin 保留
      const cleanedCaller = cleanCallerHeaders(req.headers, crossOrigin, [])
      if (urlUserinfoHeader) {
        cleanedCaller.authorization = urlUserinfoHeader
      }

      let merged: Record<string, string>
      if (findHeaderKey(cleanedCaller, 'authorization') !== undefined) {
        // 显式已有 Authorization（URL userinfo / isomorphic-git onAuth）→ 不再自动覆盖
        merged = cleanedCaller
      } else {
        const resolved = await opts.resolveAuthHeaders(wireUrl)
        merged = { ...cleanedCaller, ...(resolved ?? {}) }
      }

      const resp = await transport.request({
        url: wireUrl,
        method,
        headers: merged,
        body: singleBody(bodyBytes),
        signal: req.signal
      })

      const status = resp.statusCode
      const isRedirect =
        status === 301 || status === 302 || status === 303 || status === 307 || status === 308
      const location = headerValue(resp.headers, 'location')
      if (isRedirect && location && hop >= maxRedirects) {
        throw new Error(`Exceeded maximum of ${maxRedirects} HTTP redirects`)
      }
      if (isRedirect && location) {
        const nextUrl = new URL(location, wireUrl).toString()
        if (status === 303 || ((status === 301 || status === 302) && method === 'POST')) {
          method = 'GET'
          bodyBytes = undefined
        }
        currentUrl = nextUrl
        continue
      }
      return resp
    }
    throw new Error(`Exceeded maximum of ${maxRedirects} HTTP redirects`)
  }

  return { request }
}
