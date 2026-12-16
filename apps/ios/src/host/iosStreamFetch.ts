/**
 * Native iOS URLSession streaming fetch bridge for WKWebView.
 *
 * When running inside the native Capacitor iOS app, cross-origin `http(s)://` requests
 * (Anthropic, OpenAI, Google, custom OpenAI-compatible endpoints) are dispatched via
 * `ShuviXStreamHttpPlugin` (`URLSession`) so WKWebView CORS never blocks LLM APIs
 * while preserving real-time SSE streaming chunks.
 */
import { Capacitor, registerPlugin, type PluginListenerHandle } from '@capacitor/core'

interface StreamEventPayload {
  requestId: string
  type: 'headers' | 'chunk' | 'end' | 'error'
  status?: number
  headers?: Record<string, string>
  base64?: string
  message?: string
}

interface ShuviXStreamHttpPluginApi {
  start(options: {
    requestId: string
    url: string
    method: string
    headers: Record<string, string>
    bodyBase64?: string
  }): Promise<{ started: boolean }>
  abort(options: { requestId: string }): Promise<void>
  addListener(
    eventName: 'streamEvent',
    listener: (ev: StreamEventPayload) => void
  ): Promise<PluginListenerHandle>
}

const ShuviXStreamHttp = registerPlugin<ShuviXStreamHttpPluginApi>('ShuviXStreamHttp')

function bytesToBase64(bytes: Uint8Array): string {
  let binary = ''
  const chunk = 0x8000
  for (let i = 0; i < bytes.byteLength; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk))
  }
  return btoa(binary)
}

function base64ToBytes(b64: string): Uint8Array {
  const binary = atob(b64)
  const out = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i)
  }
  return out
}

interface PendingStream {
  resolveResponse: (resp: Response) => void
  rejectResponse: (err: Error) => void
  responded: boolean
  controller: ReadableStreamDefaultController<Uint8Array> | null
  buffered: Uint8Array[]
  ended: boolean
  error: Error | null
  cleanupSignal: () => void
}

let listenerPromise: Promise<void> | null = null
let reqSeq = 0
const active = new Map<string, PendingStream>()

async function ensureListener(): Promise<void> {
  if (listenerPromise) return await listenerPromise
  listenerPromise = ShuviXStreamHttp.addListener('streamEvent', (ev) => {
    const entry = active.get(ev.requestId)
    if (!entry) return

    if (ev.type === 'headers') {
      const headers = new Headers(ev.headers ?? {})
      const stream = new ReadableStream<Uint8Array>({
        start(ctrl) {
          entry.controller = ctrl
          for (const chunk of entry.buffered) ctrl.enqueue(chunk)
          entry.buffered.length = 0
          if (entry.error) {
            ctrl.error(entry.error)
          } else if (entry.ended) {
            ctrl.close()
          }
        },
        cancel() {
          active.delete(ev.requestId)
          entry.cleanupSignal()
          void ShuviXStreamHttp.abort({ requestId: ev.requestId }).catch(() => undefined)
        }
      })
      entry.responded = true
      entry.resolveResponse(
        new Response(stream, {
          status: ev.status ?? 200,
          headers
        })
      )
      return
    }

    if (ev.type === 'chunk' && ev.base64) {
      const bytes = base64ToBytes(ev.base64)
      if (entry.controller) entry.controller.enqueue(bytes)
      else entry.buffered.push(bytes)
      return
    }

    if (ev.type === 'end') {
      active.delete(ev.requestId)
      entry.cleanupSignal()
      entry.ended = true
      if (entry.controller) {
        try {
          entry.controller.close()
        } catch {
          // ignore
        }
      } else if (!entry.responded) {
        entry.responded = true
        entry.resolveResponse(new Response('', { status: 200 }))
      }
      return
    }

    if (ev.type === 'error') {
      active.delete(ev.requestId)
      entry.cleanupSignal()
      const err = new Error(ev.message || 'iOS URLSession network error')
      entry.error = err
      if (entry.controller) {
        try {
          entry.controller.error(err)
        } catch {
          // ignore
        }
      } else if (!entry.responded) {
        entry.responded = true
        entry.rejectResponse(err)
      }
    }
  }).then(() => undefined)
  return await listenerPromise
}

async function bodyToBase64(body: BodyInit | null | undefined): Promise<string | undefined> {
  if (body == null) return undefined
  if (typeof body === 'string') return bytesToBase64(new TextEncoder().encode(body))
  if (body instanceof Uint8Array) return bytesToBase64(body)
  if (body instanceof ArrayBuffer) return bytesToBase64(new Uint8Array(body))
  if (ArrayBuffer.isView(body)) {
    return bytesToBase64(new Uint8Array(body.buffer, body.byteOffset, body.byteLength))
  }
  const ab = await new Response(body).arrayBuffer()
  return bytesToBase64(new Uint8Array(ab))
}

let fetchPatched = false

/**
 * Install the native URLSession `fetch` shim on iOS so `pi-ai` and MCP HTTP requests
 * bypass WKWebView CORS while local `/runtime/*` asset fetches stay on WebView fetch.
 */
export function installIosNativeFetch(): void {
  if (fetchPatched || !Capacitor.isNativePlatform()) return
  fetchPatched = true
  const nativeFetch = window.fetch.bind(window)

  window.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const urlStr =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url

    // Keep same-origin / capacitor:// / relative asset requests on WebView's built-in fetch
    if (!/^https?:\/\//i.test(urlStr) || urlStr.startsWith(window.location.origin)) {
      return await nativeFetch(input, init)
    }

    await ensureListener()

    const req = input instanceof Request ? input : undefined
    const method = init?.method ?? req?.method ?? 'GET'
    const mergedHeaders = new Headers(req?.headers)
    if (init?.headers) {
      new Headers(init.headers).forEach((v, k) => mergedHeaders.set(k, v))
    }
    const headersObj: Record<string, string> = {}
    mergedHeaders.forEach((v, k) => {
      headersObj[k] = v
    })

    const bodyBase64 =
      init?.body !== undefined
        ? await bodyToBase64(init.body)
        : req && method !== 'GET' && method !== 'HEAD'
          ? await bodyToBase64(await req.clone().arrayBuffer())
          : undefined

    const requestId = `ios-http-${++reqSeq}-${Date.now()}`
    const signal = init?.signal ?? req?.signal

    return await new Promise<Response>((resolve, reject) => {
      if (signal?.aborted) {
        reject(new DOMException('Aborted', 'AbortError'))
        return
      }

      const entry: PendingStream = {
        resolveResponse: resolve,
        rejectResponse: reject,
        responded: false,
        controller: null,
        buffered: [],
        ended: false,
        error: null,
        cleanupSignal: () => undefined
      }
      active.set(requestId, entry)

      const onAbort = (): void => {
        active.delete(requestId)
        entry.cleanupSignal()
        void ShuviXStreamHttp.abort({ requestId }).catch(() => undefined)
        const err = new DOMException('Aborted', 'AbortError')
        if (entry.controller) {
          try {
            entry.controller.error(err)
          } catch {
            // ignore
          }
        } else if (!entry.responded) {
          entry.responded = true
          reject(err)
        }
      }
      entry.cleanupSignal = () => {
        signal?.removeEventListener('abort', onAbort)
      }
      signal?.addEventListener('abort', onAbort, { once: true })

      void ShuviXStreamHttp.start({
        requestId,
        url: urlStr,
        method,
        headers: headersObj,
        ...(bodyBase64 ? { bodyBase64 } : {})
      }).catch((err) => {
        active.delete(requestId)
        entry.cleanupSignal()
        if (!entry.responded) {
          entry.responded = true
          reject(err instanceof Error ? err : new Error(String(err)))
        }
      })
    })
  }
}
