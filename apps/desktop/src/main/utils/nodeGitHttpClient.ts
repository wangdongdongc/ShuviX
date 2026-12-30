/**
 * 控制面原生 Node `fetch` 实现的 `isomorphic-git` HTTP 客户端。
 *
 * 用于桌面控制面仓库（OKF 知识库远端同步与控制面内置 `git` 工具）：
 * - 直接在控制面发起 HTTP(S) 请求，不经执行面 `shuvix-execd` 转发，避免跨网回环与 SEP 16MB 单帧上限；
 * - 固定 `redirect: 'manual'`，把重定向策略交给外层 `createCredentialHttpClient`（确保跨 origin 剥离 Authorization/Cookie）；
 * - 响应体按 `ReadableStream` 流式产出 `Uint8Array`，不把整个 packfile 缓冲成单块内存。
 */
import type {
  GitHttpClientLike,
  GitHttpRequestLike,
  GitHttpResponseLike
} from '@shuvix/agent-runtime'

async function collectRequestBody(
  iterable: AsyncIterableIterator<Uint8Array> | undefined
): Promise<Uint8Array<ArrayBuffer> | undefined> {
  if (!iterable) return undefined
  const chunks: Uint8Array[] = []
  let total = 0
  for await (const chunk of iterable) {
    if (chunk.byteLength > 0) {
      chunks.push(chunk)
      total += chunk.byteLength
    }
  }
  if (total === 0) return undefined
  const out = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.byteLength
  }
  return out
}

function emptyBodyIterator(): AsyncIterableIterator<Uint8Array> {
  return {
    async next(): Promise<IteratorResult<Uint8Array>> {
      return { done: true, value: undefined }
    },
    async return(): Promise<IteratorResult<Uint8Array>> {
      return { done: true, value: undefined }
    },
    async throw(err?: unknown): Promise<IteratorResult<Uint8Array>> {
      throw err
    },
    [Symbol.asyncIterator]() {
      return this
    }
  }
}

function streamToAsyncIterator(
  stream: ReadableStream<Uint8Array> | null
): AsyncIterableIterator<Uint8Array> {
  if (!stream) return emptyBodyIterator()
  const reader = stream.getReader()
  return {
    async next(): Promise<IteratorResult<Uint8Array>> {
      const { done, value } = await reader.read()
      if (done) return { done: true, value: undefined }
      return { done: false, value }
    },
    async return(): Promise<IteratorResult<Uint8Array>> {
      try {
        await reader.cancel()
      } catch {
        // ignore cancel errors on already-closed stream
      }
      return { done: true, value: undefined }
    },
    async throw(err?: unknown): Promise<IteratorResult<Uint8Array>> {
      try {
        await reader.cancel(err)
      } catch {
        // ignore cancel errors
      }
      throw err
    },
    [Symbol.asyncIterator]() {
      return this
    }
  }
}

function composeSignal(callerSignal: unknown, timeoutMs: number): AbortSignal | undefined {
  const userSignal =
    typeof AbortSignal !== 'undefined' && callerSignal instanceof AbortSignal
      ? callerSignal
      : undefined
  const timeoutSignal =
    Number.isFinite(timeoutMs) &&
    timeoutMs > 0 &&
    typeof AbortSignal !== 'undefined' &&
    typeof AbortSignal.timeout === 'function'
      ? AbortSignal.timeout(timeoutMs)
      : undefined

  if (userSignal && timeoutSignal) {
    return typeof AbortSignal.any === 'function'
      ? AbortSignal.any([userSignal, timeoutSignal])
      : userSignal
  }
  return userSignal ?? timeoutSignal
}

export interface NodeGitHttpClientOptions {
  timeoutMs?: number
  fetchFn?: typeof fetch
}

export function createNodeGitHttpClient(opts: NodeGitHttpClientOptions = {}): GitHttpClientLike {
  const timeoutMs = opts.timeoutMs ?? 60_000
  const fetchImpl = opts.fetchFn ?? fetch

  return {
    async request(req: GitHttpRequestLike): Promise<GitHttpResponseLike> {
      const method = (req.method ?? 'GET').toUpperCase()
      const allowBody = method !== 'GET' && method !== 'HEAD'
      const bodyBytes = allowBody ? await collectRequestBody(req.body) : undefined
      const signal = composeSignal(req.signal, timeoutMs)

      const init: RequestInit = {
        method,
        headers: req.headers ?? {},
        redirect: 'manual',
        ...(signal ? { signal } : {}),
        ...(bodyBytes ? { body: bodyBytes } : {})
      }

      const res = await fetchImpl(req.url, init)
      const headers: Record<string, string> = {}
      res.headers.forEach((value, key) => {
        headers[key.toLowerCase()] = value
      })

      return {
        url: res.url || req.url,
        method,
        headers,
        body: streamToAsyncIterator(res.body),
        statusCode: res.status,
        statusMessage: res.statusText
      }
    }
  }
}
