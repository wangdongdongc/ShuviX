/**
 * 双向多路复用 NDJSON 帧通道（零原生依赖，宿主机 / unkernelHost / Guest Worker 共用）。
 *
 * 支持三类消息：
 *  - `req` / `res`：一问一答 RPC
 *  - `stream_req` / `stream_chunk` / `stream_end`：流式 RPC（用于 LLM 推理流等）
 *  - `notify`：单向通知（用于状态广播、视图同步帧等）
 */

export type ChannelFrame =
  | { type: 'req'; id: number; method: string; params?: unknown }
  | { type: 'res'; id: number; result?: unknown; error?: string }
  | { type: 'stream_req'; id: number; method: string; params?: unknown }
  | { type: 'stream_chunk'; id: number; event: unknown }
  | { type: 'stream_end'; id: number; error?: string }
  | { type: 'notify'; method: string; params?: unknown }

export interface LineWriter {
  writeLine(line: string): void
}

export type RequestHandler = (params: unknown) => Promise<unknown> | unknown
export type StreamRequestHandler = (
  params: unknown,
  emit: (event: unknown) => void
) => Promise<void>
export type NotifyHandler = (params: unknown) => void

interface PendingCall {
  resolve: (value: unknown) => void
  reject: (err: Error) => void
}

interface ActiveStream {
  push: (event: unknown) => void
  end: (error?: string) => void
}

export class RpcChannel {
  private nextId = 1
  private readonly pending = new Map<number, PendingCall>()
  private readonly streams = new Map<number, ActiveStream>()
  private readonly reqHandlers = new Map<string, RequestHandler>()
  private readonly streamHandlers = new Map<string, StreamRequestHandler>()
  private readonly notifyHandlers = new Map<string, NotifyHandler>()
  private fallbackReqHandler: ((method: string, params: unknown) => Promise<unknown>) | null = null
  private fallbackStreamHandler:
    | ((method: string, params: unknown, emit: (event: unknown) => void) => Promise<void>)
    | null = null
  private fallbackNotifyHandler: ((method: string, params: unknown) => void) | null = null
  private buffer = ''
  private closed = false

  constructor(private readonly writer: LineWriter) {}

  /** 喂入一段 UTF-8 文本，自动按换行拆帧并分发 */
  feed(chunk: string): void {
    if (this.closed) return
    this.buffer += chunk
    let nl: number
    while ((nl = this.buffer.indexOf('\n')) !== -1) {
      const line = this.buffer.slice(0, nl)
      this.buffer = this.buffer.slice(nl + 1)
      if (!line.trim()) continue
      let frame: ChannelFrame
      try {
        frame = JSON.parse(line) as ChannelFrame
      } catch {
        continue
      }
      this.dispatch(frame)
    }
  }

  /** 通道断开时拒绝所有在途请求并结束在途流 */
  close(reason = 'Channel closed'): void {
    if (this.closed) return
    this.closed = true
    const err = new Error(reason)
    for (const p of this.pending.values()) p.reject(err)
    this.pending.clear()
    for (const s of this.streams.values()) s.end(reason)
    this.streams.clear()
  }

  get isClosed(): boolean {
    return this.closed
  }

  sendFrame(frame: ChannelFrame): void {
    if (this.closed) throw new Error('Channel is closed')
    this.writer.writeLine(JSON.stringify(frame))
  }

  call<T = unknown>(method: string, params?: unknown): Promise<T> {
    if (this.closed) return Promise.reject(new Error('Channel is closed'))
    const id = this.nextId++
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, {
        resolve: resolve as (v: unknown) => void,
        reject
      })
      try {
        this.sendFrame({ type: 'req', id, method, params })
      } catch (err) {
        this.pending.delete(id)
        reject(err instanceof Error ? err : new Error(String(err)))
      }
    })
  }

  streamCall<T = unknown>(method: string, params?: unknown): AsyncIterable<T> {
    const id = this.nextId++
    const queue: T[] = []
    let notify: (() => void) | null = null
    let done = false
    let streamError: string | null = null

    this.streams.set(id, {
      push: (ev) => {
        queue.push(ev as T)
        if (notify) {
          const fn = notify
          notify = null
          fn()
        }
      },
      end: (error) => {
        done = true
        streamError = error ?? null
        if (notify) {
          const fn = notify
          notify = null
          fn()
        }
      }
    })

    try {
      this.sendFrame({ type: 'stream_req', id, method, params })
    } catch (err) {
      this.streams.delete(id)
      done = true
      streamError = err instanceof Error ? err.message : String(err)
    }

    return {
      async *[Symbol.asyncIterator]() {
        while (true) {
          while (queue.length > 0) {
            yield queue.shift() as T
          }
          if (streamError) throw new Error(streamError)
          if (done) return
          await new Promise<void>((resolve) => {
            notify = resolve
          })
        }
      }
    }
  }

  notify(method: string, params?: unknown): void {
    if (this.closed) return
    this.sendFrame({ type: 'notify', method, params })
  }

  onRequest(method: string, handler: RequestHandler): void {
    this.reqHandlers.set(method, handler)
  }

  onStreamRequest(method: string, handler: StreamRequestHandler): void {
    this.streamHandlers.set(method, handler)
  }

  onNotify(method: string, handler: NotifyHandler): void {
    this.notifyHandlers.set(method, handler)
  }

  onFallbackRequest(handler: (method: string, params: unknown) => Promise<unknown>): void {
    this.fallbackReqHandler = handler
  }

  onFallbackStreamRequest(
    handler: (method: string, params: unknown, emit: (event: unknown) => void) => Promise<void>
  ): void {
    this.fallbackStreamHandler = handler
  }

  onFallbackNotify(handler: (method: string, params: unknown) => void): void {
    this.fallbackNotifyHandler = handler
  }

  private dispatch(frame: ChannelFrame): void {
    switch (frame.type) {
      case 'res': {
        const p = this.pending.get(frame.id)
        if (!p) return
        this.pending.delete(frame.id)
        if (frame.error) p.reject(new Error(frame.error))
        else p.resolve(frame.result)
        return
      }
      case 'stream_chunk': {
        this.streams.get(frame.id)?.push(frame.event)
        return
      }
      case 'stream_end': {
        const s = this.streams.get(frame.id)
        this.streams.delete(frame.id)
        s?.end(frame.error)
        return
      }
      case 'notify': {
        const h = this.notifyHandlers.get(frame.method)
        if (h) h(frame.params)
        else this.fallbackNotifyHandler?.(frame.method, frame.params)
        return
      }
      case 'req': {
        const h = this.reqHandlers.get(frame.method)
        const run = h
          ? () => Promise.resolve(h(frame.params))
          : this.fallbackReqHandler
            ? () => this.fallbackReqHandler!(frame.method, frame.params)
            : null
        if (!run) {
          this.safeSend({ type: 'res', id: frame.id, error: `Unknown method: ${frame.method}` })
          return
        }
        void run()
          .then((result) => this.safeSend({ type: 'res', id: frame.id, result }))
          .catch((err: unknown) =>
            this.safeSend({
              type: 'res',
              id: frame.id,
              error: err instanceof Error ? err.message : String(err)
            })
          )
        return
      }
      case 'stream_req': {
        const h = this.streamHandlers.get(frame.method)
        const emit = (event: unknown): void => {
          this.safeSend({ type: 'stream_chunk', id: frame.id, event })
        }
        const run = h
          ? () => h(frame.params, emit)
          : this.fallbackStreamHandler
            ? () => this.fallbackStreamHandler!(frame.method, frame.params, emit)
            : null
        if (!run) {
          this.safeSend({
            type: 'stream_end',
            id: frame.id,
            error: `Unknown stream method: ${frame.method}`
          })
          return
        }
        void run()
          .then(() => this.safeSend({ type: 'stream_end', id: frame.id }))
          .catch((err: unknown) =>
            this.safeSend({
              type: 'stream_end',
              id: frame.id,
              error: err instanceof Error ? err.message : String(err)
            })
          )
        return
      }
    }
  }

  private safeSend(frame: ChannelFrame): void {
    if (this.closed) return
    try {
      this.sendFrame(frame)
    } catch {
      // ignore write errors during teardown
    }
  }
}
