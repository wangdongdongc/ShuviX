/**
 * isomorphic-git `HttpClient`（结构兼容类型，免引包依赖）在 `ExecClient`（SEP `net.http`）上的适配。
 * 二进制 body 走 SEP 帧体；每次请求直连本机 execd（Rust `reqwest`），绕开 WebView CORS 与 Node 网络分叉。
 */
import type { ExecClient } from './client'

export interface GitHttpRequestLike {
  url: string
  method?: string
  headers?: Record<string, string>
  body?: AsyncIterableIterator<Uint8Array>
  signal?: unknown
}

export interface GitHttpResponseLike {
  url: string
  method?: string
  headers?: Record<string, string>
  body?: AsyncIterableIterator<Uint8Array>
  statusCode: number
  statusMessage: string
}

export interface GitHttpClientLike {
  request(req: GitHttpRequestLike): Promise<GitHttpResponseLike>
}

async function collectBody(
  iterable: AsyncIterableIterator<Uint8Array> | undefined
): Promise<Uint8Array | undefined> {
  if (!iterable) return undefined
  const chunks: Uint8Array[] = []
  let total = 0
  for await (const chunk of iterable) {
    if (chunk.byteLength > 0) {
      chunks.push(chunk)
      total += chunk.byteLength
    }
  }
  if (chunks.length === 0) return undefined
  const out = new Uint8Array(total)
  let pos = 0
  for (const c of chunks) {
    out.set(c, pos)
    pos += c.byteLength
  }
  return out
}

function singleChunkBody(data: Uint8Array): AsyncIterableIterator<Uint8Array> {
  let sent = false
  return {
    async next(): Promise<IteratorResult<Uint8Array>> {
      if (sent || data.byteLength === 0) {
        sent = true
        return { done: true, value: undefined }
      }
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

/** 读全一个 HTTP 响应 body（供重定向/测试层复用） */
export async function readAllHttpBody(
  body: AsyncIterableIterator<Uint8Array> | undefined
): Promise<Uint8Array> {
  return (await collectBody(body)) ?? new Uint8Array(0)
}

export function createExecGitHttpClient(
  getClient: () => Promise<ExecClient> | ExecClient,
  opts: { timeoutMs?: number; maxBytes?: number } = {}
): GitHttpClientLike {
  return {
    async request(req: GitHttpRequestLike): Promise<GitHttpResponseLike> {
      const client = await getClient()
      const bodyBytes = await collectBody(req.body)
      const signal =
        typeof AbortSignal !== 'undefined' && req.signal instanceof AbortSignal
          ? req.signal
          : undefined
      const r = await client.netHttp(
        {
          url: req.url,
          method: req.method ?? 'GET',
          headers: req.headers ?? {},
          timeout_ms: opts.timeoutMs ?? 60_000,
          max_bytes: opts.maxBytes
        },
        bodyBytes,
        signal
      )
      return {
        url: r.url,
        method: r.method,
        statusCode: r.status,
        statusMessage: r.statusText,
        headers: r.headers,
        body: singleChunkBody(r.data)
      }
    }
  }
}
