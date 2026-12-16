import http from 'node:http'
import https from 'node:https'

/**
 * Pure node:http / node:https fetch polyfill used when Node runs under `--jitless`
 * (where V8 disables WebAssembly and undici's wasm llhttp parser throws `WebAssembly is not defined`).
 */
export function installNodeHttpFetchIfNeeded(): void {
  if (typeof WebAssembly !== 'undefined') return

  const nodeFetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const req = input instanceof Request ? input : null
    const urlStr =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    const method = (init?.method ?? req?.method ?? 'GET').toUpperCase()
    const signal = init?.signal ?? req?.signal ?? undefined

    const headers = new Headers(req?.headers)
    if (init?.headers) {
      new Headers(init.headers).forEach((value, key) => {
        headers.set(key, value)
      })
    }

    let bodyBuf: Buffer | undefined
    const rawBody =
      init?.body ?? (req && method !== 'GET' && method !== 'HEAD' ? req.body : undefined)
    if (rawBody != null) {
      if (typeof rawBody === 'string') {
        bodyBuf = Buffer.from(rawBody, 'utf8')
      } else if (Buffer.isBuffer(rawBody)) {
        bodyBuf = rawBody
      } else if (rawBody instanceof Uint8Array) {
        bodyBuf = Buffer.from(rawBody.buffer, rawBody.byteOffset, rawBody.byteLength)
      } else if (rawBody instanceof ArrayBuffer) {
        bodyBuf = Buffer.from(rawBody)
      } else if (rawBody instanceof ReadableStream) {
        const chunks: Uint8Array[] = []
        const reader = rawBody.getReader()
        while (true) {
          const { done, value } = await reader.read()
          if (done) break
          if (value) chunks.push(value)
        }
        bodyBuf = Buffer.concat(chunks)
      } else if (rawBody instanceof URLSearchParams) {
        bodyBuf = Buffer.from(rawBody.toString(), 'utf8')
      } else if (rawBody instanceof Blob) {
        bodyBuf = Buffer.from(await rawBody.arrayBuffer())
      } else {
        bodyBuf = Buffer.from(String(rawBody), 'utf8')
      }
      if (!headers.has('content-length')) {
        headers.set('content-length', String(bodyBuf.byteLength))
      }
    }

    const perform = (targetUrl: string, redirectsLeft: number): Promise<Response> =>
      new Promise<Response>((resolve, reject) => {
        if (signal?.aborted) {
          reject(new DOMException('The operation was aborted.', 'AbortError'))
          return
        }

        const parsed = new URL(targetUrl)
        const mod = parsed.protocol === 'https:' ? https : http
        const outgoingHeaders: Record<string, string> = {}
        headers.forEach((v, k) => {
          outgoingHeaders[k] = v
        })

        const clientReq = mod.request(
          parsed,
          {
            method,
            headers: outgoingHeaders
          },
          (res) => {
            const status = res.statusCode ?? 200
            if (
              redirectsLeft > 0 &&
              [301, 302, 303, 307, 308].includes(status) &&
              res.headers.location
            ) {
              res.resume()
              const nextUrl = new URL(res.headers.location, parsed).toString()
              void perform(nextUrl, redirectsLeft - 1).then(resolve, reject)
              return
            }

            const respHeaders = new Headers()
            for (const [k, v] of Object.entries(res.headers)) {
              if (Array.isArray(v)) {
                for (const item of v) respHeaders.append(k, item)
              } else if (v !== undefined) {
                respHeaders.set(k, v)
              }
            }

            const noBodyStatus =
              status === 204 || status === 205 || status === 304 || method === 'HEAD'
            const stream = noBodyStatus
              ? null
              : new ReadableStream<Uint8Array>({
                  start(controller) {
                    res.on('data', (chunk: Buffer) => {
                      controller.enqueue(
                        new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength)
                      )
                    })
                    res.on('end', () => {
                      try {
                        controller.close()
                      } catch {
                        // already closed
                      }
                    })
                    res.on('error', (err) => {
                      try {
                        controller.error(err)
                      } catch {
                        // already errored
                      }
                    })
                  },
                  cancel() {
                    res.destroy()
                  }
                })

            if (noBodyStatus) {
              res.resume()
            }

            const response = new Response(stream, {
              status,
              statusText: res.statusMessage ?? '',
              headers: respHeaders
            })
            Object.defineProperty(response, 'url', { value: targetUrl })
            resolve(response)
          }
        )

        const onAbort = () => {
          clientReq.destroy(new DOMException('The operation was aborted.', 'AbortError'))
        }
        signal?.addEventListener('abort', onAbort, { once: true })

        clientReq.on('error', (err) => {
          signal?.removeEventListener('abort', onAbort)
          reject(err)
        })
        clientReq.on('close', () => {
          signal?.removeEventListener('abort', onAbort)
        })

        if (bodyBuf) {
          clientReq.write(bodyBuf)
        }
        clientReq.end()
      })

    return perform(urlStr, 5)
  }

  globalThis.fetch = nodeFetch as typeof globalThis.fetch
}
