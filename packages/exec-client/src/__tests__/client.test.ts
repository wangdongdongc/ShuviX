import { afterEach, describe, expect, it, vi } from 'vitest'
import { ExecClient, type ExecClientOptions, type PtyExitEvent, type SysInfo } from '../client'
import {
  SEP_DEFAULT_MAX_FRAME_BYTES,
  SEP_FLAG_END_STREAM,
  SEP_INITIAL_STREAM_CREDIT,
  SEP_PROTOCOL_VERSION,
  SepError,
  SepFrameDecoder,
  SepFrameKind,
  decodeJsonMeta,
  encodeFrame,
  encodeJsonMeta,
  type SepFrame
} from '../protocol'
import type { ByteDuplex } from '../transport'

const textEncoder = new TextEncoder()
const textDecoder = new TextDecoder()

interface ReqMeta {
  method: string
  params?: Record<string, unknown>
}

interface MockServer {
  duplex: ByteDuplex
  sentFrames: SepFrame[]
  transportCloseCount: number
  isTransportClosed: boolean
  setFrameHandler: (handler: ((frame: SepFrame) => void) | null) => void
  sendFrame: (frame: {
    kind: SepFrameKind
    flags?: number
    streamId: number
    meta?: Uint8Array
    body?: Uint8Array
  }) => void
  sendResOk: (streamId: number, result: unknown, body?: Uint8Array) => void
  sendResErr: (
    streamId: number,
    error: { code: string; message: string; os_errno?: number; retryable?: boolean }
  ) => void
  sendStreamData: (streamId: number, body: Uint8Array, seq?: number) => void
  sendStreamEnd: (
    streamId: number,
    opts?: { result?: unknown; error?: { code: string; message: string } }
  ) => void
  sendNotify: (event: string, params: unknown) => void
  sendRaw: (bytes: Uint8Array) => void
  serverClose: (reason?: string) => void
}

function defaultSysInfo(overrides: Partial<SysInfo> = {}): SysInfo {
  return {
    protocol: SEP_PROTOCOL_VERSION,
    version: '0.1.0',
    os: 'darwin',
    arch: 'arm64',
    shell: '/bin/zsh',
    home_dir: '/Users/test',
    temp_dir: '/tmp',
    pid: 12345,
    uid: 501,
    max_frame_bytes: SEP_DEFAULT_MAX_FRAME_BYTES,
    capabilities: ['fs', 'grep', 'list_files', 'exec', 'pty'],
    ...overrides
  }
}

function createMockServer(): MockServer {
  const dataListeners = new Set<(chunk: Uint8Array) => void>()
  const closeListeners = new Set<(reason?: string) => void>()
  const decoder = new SepFrameDecoder()
  const sentFrames: SepFrame[] = []
  let frameHandler: ((frame: SepFrame) => void) | null = null
  let transportCloseCount = 0
  let isTransportClosed = false

  const emitClose = (reason?: string): void => {
    for (const fn of [...closeListeners]) {
      fn(reason)
    }
  }

  const duplex: ByteDuplex = {
    write(chunk: Uint8Array) {
      if (isTransportClosed) return
      const frames = decoder.push(chunk)
      for (const frame of frames) {
        sentFrames.push(frame)
        frameHandler?.(frame)
      }
    },
    onData(listener) {
      dataListeners.add(listener)
      return () => {
        dataListeners.delete(listener)
      }
    },
    onClose(listener) {
      closeListeners.add(listener)
      return () => {
        closeListeners.delete(listener)
      }
    },
    close() {
      transportCloseCount += 1
      isTransportClosed = true
    }
  }

  const sendRaw = (bytes: Uint8Array): void => {
    for (const fn of [...dataListeners]) {
      fn(bytes)
    }
  }

  const sendFrame: MockServer['sendFrame'] = (frame) => {
    sendRaw(encodeFrame(frame))
  }

  return {
    duplex,
    sentFrames,
    get transportCloseCount() {
      return transportCloseCount
    },
    get isTransportClosed() {
      return isTransportClosed
    },
    setFrameHandler(handler) {
      frameHandler = handler
    },
    sendFrame,
    sendResOk(streamId, result, body) {
      sendFrame({
        kind: SepFrameKind.ResOk,
        streamId,
        meta: encodeJsonMeta({ result }),
        body
      })
    },
    sendResErr(streamId, error) {
      sendFrame({
        kind: SepFrameKind.ResErr,
        streamId,
        meta: encodeJsonMeta({ error })
      })
    },
    sendStreamData(streamId, body, seq = 0) {
      sendFrame({
        kind: SepFrameKind.StreamData,
        streamId,
        meta: encodeJsonMeta({ seq }),
        body
      })
    },
    sendStreamEnd(streamId, opts) {
      const metaObj = opts?.error
        ? { error: opts.error }
        : opts?.result !== undefined
          ? { result: opts.result }
          : {}
      sendFrame({
        kind: SepFrameKind.StreamEnd,
        flags: SEP_FLAG_END_STREAM,
        streamId,
        meta: encodeJsonMeta(metaObj)
      })
    },
    sendNotify(event, params) {
      sendFrame({
        kind: SepFrameKind.Notify,
        streamId: 0,
        meta: encodeJsonMeta({ event, params })
      })
    },
    sendRaw,
    serverClose(reason?: string) {
      isTransportClosed = true
      emitClose(reason)
    }
  }
}

async function createConnectedClient(
  opts: ExecClientOptions = { heartbeatIntervalMs: 0 },
  sysInfoOverrides: Partial<SysInfo> = {}
): Promise<{ client: ExecClient; server: MockServer; info: SysInfo }> {
  const server = createMockServer()
  const sysInfo = defaultSysInfo(sysInfoOverrides)
  server.setFrameHandler((frame) => {
    if (frame.kind === SepFrameKind.Req) {
      const meta = decodeJsonMeta<ReqMeta>(frame.meta)
      if (meta.method === 'sys.hello') {
        server.sendResOk(frame.streamId, sysInfo)
      }
    }
  })
  const client = new ExecClient(server.duplex, opts)
  const info = await client.connect()
  server.setFrameHandler(null)
  return { client, server, info }
}

async function expectRejectsSepError(promise: Promise<unknown>, code: string): Promise<SepError> {
  try {
    await promise
  } catch (err) {
    expect(err).toBeInstanceOf(SepError)
    const sep = err as SepError
    expect(sep.code).toBe(code)
    return sep
  }
  throw new Error(`Expected promise to reject with SepError(${code})`)
}

afterEach(() => {
  vi.useRealTimers()
})

describe('CLI: ExecClient 状态机与可靠传输', () => {
  it('CLI-01 connect() 发送 sys.hello、缓存 client.info 并按协商 max_frame_bytes 更新解码器上限', async () => {
    const server = createMockServer()
    const negotiatedMax = 1024
    const sysInfo = defaultSysInfo({ max_frame_bytes: negotiatedMax })

    server.setFrameHandler((frame) => {
      if (frame.kind === SepFrameKind.Req) {
        const meta = decodeJsonMeta<ReqMeta>(frame.meta)
        if (meta.method === 'sys.hello') {
          server.sendResOk(frame.streamId, sysInfo)
        }
      }
    })

    const client = new ExecClient(server.duplex, {
      authToken: 'secret-tok',
      maxFrameBytes: 4096,
      heartbeatIntervalMs: 0
    })

    const info = await client.connect()
    expect(info).toEqual(sysInfo)
    expect(client.info).toEqual(sysInfo)
    expect(client.isClosed).toBe(false)

    // 校验发出的 sys.hello 载荷
    expect(server.sentFrames).toHaveLength(1)
    const helloFrame = server.sentFrames[0]
    expect(helloFrame.kind).toBe(SepFrameKind.Req)
    expect(helloFrame.streamId).toBe(1)
    expect(decodeJsonMeta<ReqMeta>(helloFrame.meta)).toEqual({
      method: 'sys.hello',
      params: {
        protocol_min: 1,
        protocol_max: 1,
        auth_token: 'secret-tok',
        max_frame_bytes: 4096
      }
    })

    // 未指定 authToken 时不应发送 auth_token 字段
    const noAuth = await createConnectedClient({ heartbeatIntervalMs: 0 })
    const noAuthMeta = decodeJsonMeta<ReqMeta>(noAuth.server.sentFrames[0].meta)
    expect(noAuthMeta.params).not.toHaveProperty('auth_token')
    await noAuth.client.close()

    // 验证解码器已更新为服务端协商的 max_frame_bytes（1024）：
    // 发送 total > 1024（但仍 < 客户端初始 4096）的帧会触发解码失败并关闭客户端
    const closeReasons: string[] = []
    client.onClose((reason) => closeReasons.push(reason))
    const oversized = encodeFrame({
      kind: SepFrameKind.Notify,
      streamId: 0,
      meta: encodeJsonMeta({ event: 'noop', params: {} }),
      body: new Uint8Array(negotiatedMax) // total = 13 + meta + 1024 > 1024
    })
    server.sendRaw(oversized)
    expect(client.isClosed).toBe(true)
    expect(closeReasons).toHaveLength(1)
    expect(closeReasons[0]).toContain('Invalid SEP frame length')
  })

  it('CLI-02 connect() 超时以 TIMEOUT reject，置 isClosed 并调用 transport.close()', async () => {
    vi.useFakeTimers()
    const server = createMockServer()
    const client = new ExecClient(server.duplex, {
      handshakeTimeoutMs: 500,
      heartbeatIntervalMs: 0
    })
    const closeSpy = vi.fn()
    client.onClose(closeSpy)

    const connectPromise = client.connect()
    const check = expectRejectsSepError(connectPromise, 'TIMEOUT')

    await vi.advanceTimersByTimeAsync(500)
    await check

    expect(client.isClosed).toBe(true)
    expect(server.transportCloseCount).toBe(1)
    expect(closeSpy).toHaveBeenCalledTimes(1)
  })

  it('CLI-03 connect() 收到 RES_ERR(AUTH_FAILED) 以 AUTH_FAILED reject 并关闭客户端', async () => {
    const server = createMockServer()
    server.setFrameHandler((frame) => {
      server.sendResErr(frame.streamId, {
        code: 'AUTH_FAILED',
        message: 'invalid auth token'
      })
    })

    const client = new ExecClient(server.duplex, {
      authToken: 'wrong',
      heartbeatIntervalMs: 0
    })

    const err = await expectRejectsSepError(client.connect(), 'AUTH_FAILED')
    expect(err.message).toContain('invalid auth token')
    expect(client.isClosed).toBe(true)
    expect(server.transportCloseCount).toBe(1)
  })

  it('CLI-04 并发多路复用与乱序响应：StreamID 从 1 单调递增且不含 0，乱序回包精确路由', async () => {
    const { client, server } = await createConnectedClient()
    // connect 已用掉 streamId=1，后续三个请求应为 2, 3, 4
    const p1 = client.stat('/a')
    const p2 = client.readBytes('/b', 0, 4)
    const p3 = client.readdir('/c')

    const reqFrames = server.sentFrames.slice(1)
    expect(reqFrames.map((f) => f.streamId)).toEqual([2, 3, 4])
    expect(reqFrames.every((f) => f.streamId > 0)).toBe(true)

    // 乱序回包：先 4，再 2，最后 3
    server.sendResOk(4, {
      entries: [{ name: 'child.txt', is_dir: false, is_file: true, is_symlink: false }]
    })
    server.sendResOk(2, { exists: true, is_file: true, is_dir: false, size: 99, mtime_ms: 1000 })
    server.sendResOk(
      3,
      { bytes_read: 4, total_size: 4, eof: true },
      new Uint8Array([0xde, 0xad, 0xbe, 0xef])
    )

    const [r1, r2, r3] = await Promise.all([p1, p2, p3])
    expect(r1).toEqual({ exists: true, is_file: true, is_dir: false, size: 99, mtime_ms: 1000 })
    expect(r2.bytes_read).toBe(4)
    expect(Array.from(r2.data)).toEqual([0xde, 0xad, 0xbe, 0xef])
    expect(r3).toEqual([{ name: 'child.txt', is_dir: false, is_file: true, is_symlink: false }])

    await client.close()
  })

  it('CLI-05 协作取消（RPC）：预取消不发帧、在途 abort 发 CANCEL、RES_OK 竞态安全', async () => {
    const { client, server } = await createConnectedClient()
    const countBefore = server.sentFrames.length

    // 1. 已 aborted 信号：立即 reject CANCELLED 且不发帧
    const preAborted = new AbortController()
    preAborted.abort()
    await expectRejectsSepError(client.listFiles({ cwd: '/tmp' }, preAborted.signal), 'CANCELLED')
    expect(server.sentFrames.length).toBe(countBefore)

    // 2. 运行中 abort：发送 CANCEL 帧，服务端回 RES_ERR(CANCELLED) 后正确 reject
    const ac1 = new AbortController()
    const grepPromise = client.grep({ cwd: '/tmp', pattern: 'foo' }, ac1.signal)
    const grepReq = server.sentFrames.at(-1)!
    expect(grepReq.kind).toBe(SepFrameKind.Req)

    ac1.abort()
    const cancelFrame = server.sentFrames.at(-1)!
    expect(cancelFrame.kind).toBe(SepFrameKind.Cancel)
    expect(cancelFrame.streamId).toBe(grepReq.streamId)

    server.sendResErr(grepReq.streamId, { code: 'CANCELLED', message: 'grep cancelled' })
    await expectRejectsSepError(grepPromise, 'CANCELLED')

    // 3. 服务端先回 RES_OK 后再触发 abort（或并发竞态）：不崩、不发多余 CANCEL
    const ac2 = new AbortController()
    const listPromise = client.listFiles({ cwd: '/tmp' }, ac2.signal)
    const listReq = server.sentFrames.at(-1)!
    server.sendResOk(listReq.streamId, { files: [{ path: 'a.ts' }], truncated: false })
    const listRes = await listPromise
    expect(listRes).toEqual({ files: [{ path: 'a.ts' }], truncated: false })

    const frameCountAfterOk = server.sentFrames.length
    ac2.abort()
    expect(server.sentFrames.length).toBe(frameCountAfterOk)

    await client.close()
  })

  it('CLI-06 协作取消（readStream）：预取消、在途 abort 与消费者提前 break', async () => {
    const { client, server } = await createConnectedClient()

    // 1. 预取消：不发帧，迭代抛 CANCELLED
    const countBefore = server.sentFrames.length
    const preAborted = new AbortController()
    preAborted.abort()
    const preStream = client.readStream('/a', { signal: preAborted.signal })
    await expectRejectsSepError(
      (async () => {
        for await (const _chunk of preStream) {
          // unreachable
        }
      })(),
      'CANCELLED'
    )
    expect(server.sentFrames.length).toBe(countBefore)

    // 2. 在途 abort：发 CANCEL，服务端回 StreamEnd(CANCELLED) 终止迭代
    const ac = new AbortController()
    const s2 = client.readStream('/b', { signal: ac.signal })
    const s2Req = server.sentFrames.at(-1)!
    server.sendStreamData(s2Req.streamId, textEncoder.encode('part-1'), 0)

    const seen: string[] = []
    await expectRejectsSepError(
      (async () => {
        for await (const chunk of s2) {
          seen.push(textDecoder.decode(chunk))
          ac.abort()
          const cancelFrame = server.sentFrames.at(-1)!
          expect(cancelFrame.kind).toBe(SepFrameKind.Cancel)
          expect(cancelFrame.streamId).toBe(s2Req.streamId)
          server.sendStreamEnd(s2Req.streamId, {
            error: { code: 'CANCELLED', message: 'read_stream cancelled' }
          })
        }
      })(),
      'CANCELLED'
    )
    expect(seen).toEqual(['part-1'])

    // 3. 消费者提前 break：触发 return() 发送 CANCEL 并清理流表
    const s3 = client.readStream('/c')
    const s3Req = server.sentFrames.at(-1)!
    server.sendStreamData(s3Req.streamId, textEncoder.encode('first'), 0)
    server.sendStreamData(s3Req.streamId, textEncoder.encode('second'), 1)

    const received: string[] = []
    for await (const chunk of s3) {
      received.push(textDecoder.decode(chunk))
      break
    }
    expect(received).toEqual(['first'])

    const breakCancel = server.sentFrames.at(-1)!
    expect(breakCancel.kind).toBe(SepFrameKind.Cancel)
    expect(breakCancel.streamId).toBe(s3Req.streamId)
    expect(decodeJsonMeta<{ reason?: string }>(breakCancel.meta).reason).toBe('consumer_closed')

    // 后续残留 StreamData 不抛错、不产生副作用
    expect(() =>
      server.sendStreamData(s3Req.streamId, textEncoder.encode('stray'), 2)
    ).not.toThrow()

    await client.close()
  })

  it('CLI-07 流控 CREDIT 补充阈值：readStream 与 execSpawn 累计消费达 64 KiB 才发 CREDIT，暂停消费不发', async () => {
    const { client, server } = await createConnectedClient()
    const threshold = Math.floor(SEP_INITIAL_STREAM_CREDIT / 4)
    expect(threshold).toBe(64 * 1024)

    const chunk32k = new Uint8Array(32 * 1024)

    // 1. readStream 流控
    {
      const stream = client.readStream('/big')
      const req = server.sentFrames.at(-1)!
      const it = stream[Symbol.asyncIterator]()

      // 投喂两块 32 KiB，但先不消费
      server.sendStreamData(req.streamId, chunk32k, 0)
      server.sendStreamData(req.streamId, chunk32k, 1)
      const creditsBefore = server.sentFrames.filter(
        (f) => f.kind === SepFrameKind.Credit && f.streamId === req.streamId
      )
      expect(creditsBefore).toHaveLength(0)

      // 消费第 1 块（32 KiB < 64 KiB）仍不发 CREDIT
      const first = await it.next()
      expect(first.done).toBe(false)
      expect(first.value.byteLength).toBe(32 * 1024)
      expect(
        server.sentFrames.filter(
          (f) => f.kind === SepFrameKind.Credit && f.streamId === req.streamId
        )
      ).toHaveLength(0)

      // 消费第 2 块（累计 64 KiB >= 64 KiB）发送 CREDIT { bytes: 65536 }
      const second = await it.next()
      expect(second.done).toBe(false)
      const creditsAfter = server.sentFrames.filter(
        (f) => f.kind === SepFrameKind.Credit && f.streamId === req.streamId
      )
      expect(creditsAfter).toHaveLength(1)
      expect(decodeJsonMeta<{ bytes: number }>(creditsAfter[0].meta)).toEqual({ bytes: 64 * 1024 })

      server.sendStreamEnd(req.streamId)
      expect((await it.next()).done).toBe(true)
    }

    // 2. execSpawn(stream_output: true) 流控
    {
      const spawnPromise = client.execSpawn({
        argv: ['/bin/echo', 'hi'],
        cwd: '/tmp',
        stream_output: true
      })
      const req = server.sentFrames.at(-1)!
      server.sendResOk(req.streamId, { proc_id: 10, pid: 5000 })
      const proc = await spawnPromise
      expect(proc.output).toBeDefined()

      const it = proc.output![Symbol.asyncIterator]()
      server.sendStreamData(req.streamId, chunk32k, 0)
      server.sendStreamData(req.streamId, chunk32k, 1)

      // 未消费不发 CREDIT
      expect(
        server.sentFrames.filter(
          (f) => f.kind === SepFrameKind.Credit && f.streamId === req.streamId
        )
      ).toHaveLength(0)

      await it.next()
      expect(
        server.sentFrames.filter(
          (f) => f.kind === SepFrameKind.Credit && f.streamId === req.streamId
        )
      ).toHaveLength(0)

      await it.next()
      const credits = server.sentFrames.filter(
        (f) => f.kind === SepFrameKind.Credit && f.streamId === req.streamId
      )
      expect(credits).toHaveLength(1)
      expect(decodeJsonMeta<{ bytes: number }>(credits[0].meta)).toEqual({ bytes: 64 * 1024 })

      server.sendStreamEnd(req.streamId)
      server.sendNotify('exec.exit', { proc_id: 10, exit_code: 0, signal: null })
      expect((await it.next()).done).toBe(true)
      await proc.waitExit()
    }

    await client.close()
  })

  it('CLI-08 心跳与断连判定：定时 PING、回服务端 PING、PONG 清零、连丢 2 次 PONG 触发全量清理', async () => {
    vi.useFakeTimers()
    const { client, server } = await createConnectedClient({ heartbeatIntervalMs: 1000 })

    // 1. 收到服务端 PING -> 立即回 PONG { ts }
    server.sendFrame({
      kind: SepFrameKind.Ping,
      streamId: 0,
      meta: encodeJsonMeta({ ts: 4242 })
    })
    const pongReply = server.sentFrames.at(-1)!
    expect(pongReply.kind).toBe(SepFrameKind.Pong)
    expect(pongReply.streamId).toBe(0)
    expect(decodeJsonMeta<{ ts: number }>(pongReply.meta)).toEqual({ ts: 4242 })

    // 2. 第 1 次心跳发送 PING，服务端回 PONG 后清零计数
    await vi.advanceTimersByTimeAsync(1000)
    const ping1 = server.sentFrames.at(-1)!
    expect(ping1.kind).toBe(SepFrameKind.Ping)
    expect(ping1.streamId).toBe(0)
    const ts1 = decodeJsonMeta<{ ts: number }>(ping1.meta).ts
    expect(typeof ts1).toBe('number')

    server.sendFrame({
      kind: SepFrameKind.Pong,
      streamId: 0,
      meta: encodeJsonMeta({ ts: ts1 })
    })

    // 准备一个 pending RPC、一个活跃流、一个活跃 exec、一个活跃 pty
    const pendingRpc = client.stat('/pending')
    const rpcCheck = expectRejectsSepError(pendingRpc, 'TRANSPORT_CLOSED')

    const activeStream = client.readStream('/stream')
    const streamCheck = expectRejectsSepError(
      (async () => {
        for await (const _chunk of activeStream) {
          // wait for transport close
        }
      })(),
      'TRANSPORT_CLOSED'
    )

    const spawnP = client.execSpawn({ argv: ['/bin/sleep', '60'], cwd: '/tmp' })
    const spawnReq = server.sentFrames.at(-1)!
    server.sendResOk(spawnReq.streamId, { proc_id: 21, pid: 6001 })
    const proc = await spawnP

    const ptyP = client.ptyOpen({ cols: 80, rows: 24 })
    const ptyReq = server.sentFrames.at(-1)!
    server.sendResOk(ptyReq.streamId, { pty_id: 31, pid: 7001 })
    const pty = await ptyP
    const ptyExitEvents: PtyExitEvent[] = []
    pty.onExit((ev) => ptyExitEvents.push(ev))

    const closeSpy = vi.fn()
    client.onClose(closeSpy)

    // 3. 连续丢 2 个 PONG：tick 1 (missed=1), tick 2 (missed=2), tick 3 -> 判定超时关闭
    await vi.advanceTimersByTimeAsync(1000)
    expect(client.isClosed).toBe(false)
    await vi.advanceTimersByTimeAsync(1000)
    expect(client.isClosed).toBe(false)
    await vi.advanceTimersByTimeAsync(1000)

    expect(client.isClosed).toBe(true)
    expect(server.transportCloseCount).toBe(1)
    expect(closeSpy).toHaveBeenCalledTimes(1)

    await rpcCheck
    await streamCheck
    await expect(proc.waitExit()).resolves.toEqual({
      proc_id: 21,
      exit_code: null,
      signal: 'TRANSPORT_CLOSED'
    })
    expect(ptyExitEvents).toEqual([{ pty_id: 31, exit_code: null, signal: 'TRANSPORT_CLOSED' }])
  })

  it('CLI-09 传输意外断开 / 帧损坏 / 损坏 JSON meta 均幂等关闭、清理资源并拒绝后续调用', async () => {
    const scenarios: Array<{
      name: string
      trigger: (server: MockServer) => void
    }> = [
      {
        name: 'unexpected transport close',
        trigger: (server) => {
          server.serverClose('peer reset')
          // 第二次关闭事件应被幂等忽略
          server.serverClose('duplicate close')
        }
      },
      {
        name: 'corrupted frame bytes (bad magic)',
        trigger: (server) => {
          const bad = encodeFrame({ kind: SepFrameKind.Ping, streamId: 0 })
          bad[4] = 0x00
          server.sendRaw(bad)
        }
      },
      {
        name: 'corrupted JSON meta in Notify',
        trigger: (server) => {
          server.sendFrame({
            kind: SepFrameKind.Notify,
            streamId: 0,
            meta: textEncoder.encode('{not-valid-json')
          })
        }
      }
    ]

    for (const scenario of scenarios) {
      const { client, server } = await createConnectedClient()
      const closeSpy = vi.fn()
      client.onClose(closeSpy)

      const rpcPromise = client.stat('/x')
      const rpcCheck = expectRejectsSepError(rpcPromise, 'TRANSPORT_CLOSED')

      const stream = client.readStream('/y')
      const streamCheck = expectRejectsSepError(
        (async () => {
          for await (const _chunk of stream) {
            // wait
          }
        })(),
        'TRANSPORT_CLOSED'
      )

      const spawnP = client.execSpawn({ argv: ['/bin/sleep', '5'], cwd: '/tmp' })
      server.sendResOk(server.sentFrames.at(-1)!.streamId, { proc_id: 1, pid: 100 })
      const proc = await spawnP

      const ptyP = client.ptyOpen({ cols: 80, rows: 24 })
      server.sendResOk(server.sentFrames.at(-1)!.streamId, { pty_id: 2, pid: 200 })
      const pty = await ptyP
      const ptyExits: PtyExitEvent[] = []
      pty.onExit((ev) => ptyExits.push(ev))

      scenario.trigger(server)

      expect(client.isClosed, scenario.name).toBe(true)
      expect(closeSpy, scenario.name).toHaveBeenCalledTimes(1)
      await rpcCheck
      await streamCheck
      await expect(proc.waitExit()).resolves.toEqual({
        proc_id: 1,
        exit_code: null,
        signal: 'TRANSPORT_CLOSED'
      })
      expect(ptyExits).toEqual([{ pty_id: 2, exit_code: null, signal: 'TRANSPORT_CLOSED' }])

      // 后续调用直接 reject TRANSPORT_CLOSED
      await expectRejectsSepError(client.stat('/after-close'), 'TRANSPORT_CLOSED')
    }
  })

  // 缺陷归因：packages/exec-client/src/client.ts 的 dispatchFrame 在 ResOk / ResErr / StreamEnd
  // 分支先执行了 this.pending.delete(streamId) / this.streams.delete(streamId)，再调用
  // decodeJsonMeta(frame.meta)；当 meta 为坏 JSON 抛错进入 handleClose() 时，当前 streamId
  // 已被提前删除，导致对应 Promise / AsyncIterable 永久挂起。
  it('CLI-09 (defect) ResOk 携带坏 JSON meta 时当前 pending RPC 应以 TRANSPORT_CLOSED reject 而非永久挂起', async () => {
    const { client, server } = await createConnectedClient()
    const rpcPromise = client.stat('/bad-json-res-ok')
    const rpcStreamId = server.sentFrames.at(-1)!.streamId

    server.sendFrame({
      kind: SepFrameKind.ResOk,
      streamId: rpcStreamId,
      meta: textEncoder.encode('{not-valid-json')
    })

    expect(client.isClosed).toBe(true)
    const outcome = await Promise.race([
      rpcPromise.then(
        () => 'RESOLVED',
        (err: unknown) => (err instanceof SepError ? err.code : 'OTHER_ERR')
      ),
      new Promise<string>((resolve) => setTimeout(() => resolve('HUNG'), 50))
    ])
    expect(outcome).toBe('TRANSPORT_CLOSED')
  })

  it('CLI-10 execSpawn / ptyOpen 早到事件竞态：早到 exec.exit、早到 pty 数据缓冲冲刷与早到 pty.exit', async () => {
    const { client, server } = await createConnectedClient()

    // 1. NOTIFY(exec.exit) 早于 exec.spawn 的 RES_OK 到达
    const spawnP = client.execSpawn({ argv: ['/bin/true'], cwd: '/tmp' })
    const spawnReq = server.sentFrames.at(-1)!
    server.sendNotify('exec.exit', { proc_id: 77, exit_code: 0, signal: null })
    server.sendResOk(spawnReq.streamId, { proc_id: 77, pid: 9001 })
    const proc = await spawnP
    await expect(proc.waitExit()).resolves.toEqual({
      proc_id: 77,
      exit_code: 0,
      signal: null
    })

    // 2. PTY: STREAM_DATA 早于 onData 注册 -> 先缓冲，首个监听注册时按序冲刷；
    //    pty.exit 在 ptyOpen resolve 之后、onExit 注册之前到达 -> 注册 onExit 仍触发
    const ptyP = client.ptyOpen({ cols: 80, rows: 24 })
    const ptyReq = server.sentFrames.at(-1)!
    server.sendStreamData(ptyReq.streamId, textEncoder.encode('early-A|'), 0)
    server.sendResOk(ptyReq.streamId, { pty_id: 88, pid: 9002 })
    const pty = await ptyP
    server.sendStreamData(ptyReq.streamId, textEncoder.encode('early-B'), 1)

    const chunks: string[] = []
    pty.onData((chunk) => chunks.push(textDecoder.decode(chunk)))
    expect(chunks).toEqual(['early-A|', 'early-B'])

    // pty.exit 在 ptyOpen resolve 后、onExit 注册前到达
    server.sendNotify('pty.exit', { pty_id: 88, exit_code: 0, signal: null })
    const exitEvent = await new Promise<PtyExitEvent>((resolve) => {
      pty.onExit(resolve)
    })
    expect(exitEvent).toEqual({ pty_id: 88, exit_code: 0, signal: null })

    // 3. pty.exit 甚至早于 ptyOpen 的 RES_OK 到达时同样触发 onExit
    const ptyP2 = client.ptyOpen({ cols: 80, rows: 24 })
    const ptyReq2 = server.sentFrames.at(-1)!
    server.sendNotify('pty.exit', { pty_id: 89, exit_code: 1, signal: null })
    server.sendResOk(ptyReq2.streamId, { pty_id: 89, pid: 9003 })
    const pty2 = await ptyP2
    const exitEvent2 = await new Promise<PtyExitEvent>((resolve) => {
      pty2.onExit(resolve)
    })
    expect(exitEvent2).toEqual({ pty_id: 89, exit_code: 1, signal: null })

    await client.close()
  })

  it('CLI-11 execSpawn / ptyOpen 失败回滚清理流，且单个监听器抛错不影响其他监听器', async () => {
    const { client, server } = await createConnectedClient()

    // 1. execSpawn(stream_output: true) 返回 RES_ERR -> reject 且清理预注册流
    const badExecP = client.execSpawn({
      argv: ['/no/such/bin'],
      cwd: '/tmp',
      stream_output: true
    })
    const badExecReq = server.sentFrames.at(-1)!
    server.sendResErr(badExecReq.streamId, { code: 'ENOENT', message: 'not found' })
    await expectRejectsSepError(badExecP, 'ENOENT')
    expect(() =>
      server.sendStreamData(badExecReq.streamId, textEncoder.encode('stray'), 0)
    ).not.toThrow()

    // 2. ptyOpen 返回 RES_ERR -> reject 且清理预注册流
    const badPtyP = client.ptyOpen({ argv: ['/no/such/shell'], cols: 80, rows: 24 })
    const badPtyReq = server.sentFrames.at(-1)!
    server.sendResErr(badPtyReq.streamId, { code: 'ENOENT', message: 'spawn failed' })
    await expectRejectsSepError(badPtyP, 'ENOENT')
    expect(() =>
      server.sendStreamData(badPtyReq.streamId, textEncoder.encode('stray'), 0)
    ).not.toThrow()

    // 3. 单个监听器抛错不影响同组其他监听器（pty.onData / pty.onExit / client.onClose）
    const ptyP = client.ptyOpen({ cols: 80, rows: 24 })
    const ptyReq = server.sentFrames.at(-1)!
    server.sendResOk(ptyReq.streamId, { pty_id: 55, pid: 8001 })
    const pty = await ptyP

    const secondDataSpy = vi.fn()
    pty.onData(() => {
      throw new Error('boom in data listener 1')
    })
    pty.onData(secondDataSpy)
    server.sendStreamData(ptyReq.streamId, textEncoder.encode('hello'), 0)
    expect(secondDataSpy).toHaveBeenCalledTimes(1)

    const secondExitSpy = vi.fn()
    pty.onExit(() => {
      throw new Error('boom in exit listener 1')
    })
    pty.onExit(secondExitSpy)
    server.sendNotify('pty.exit', { pty_id: 55, exit_code: 0, signal: null })
    expect(secondExitSpy).toHaveBeenCalledWith({ pty_id: 55, exit_code: 0, signal: null })

    const secondCloseSpy = vi.fn()
    client.onClose(() => {
      throw new Error('boom in close listener 1')
    })
    client.onClose(secondCloseSpy)
    await client.close()
    expect(secondCloseSpy).toHaveBeenCalledTimes(1)
  })

  it('CLI-12 shutdown() 发送 kill_children、断连容错及重复 shutdown()/close() 幂等', async () => {
    // 1. 正常响应（验证 kill_children=false 参数）
    {
      const { client, server } = await createConnectedClient()
      server.setFrameHandler((frame) => {
        if (frame.kind === SepFrameKind.Req) {
          const meta = decodeJsonMeta<ReqMeta>(frame.meta)
          if (meta.method === 'sys.shutdown') {
            server.sendResOk(frame.streamId, { ok: true })
          }
        }
      })

      const closeSpy = vi.fn()
      client.onClose(closeSpy)

      await client.shutdown(false)
      const shutdownFrame = server.sentFrames.find(
        (f) =>
          f.kind === SepFrameKind.Req && decodeJsonMeta<ReqMeta>(f.meta).method === 'sys.shutdown'
      )
      expect(shutdownFrame).toBeDefined()
      expect(decodeJsonMeta<ReqMeta>(shutdownFrame!.meta).params).toEqual({ kill_children: false })
      expect(client.isClosed).toBe(true)
      expect(server.transportCloseCount).toBe(1)
      expect(closeSpy).toHaveBeenCalledTimes(1)

      // 重复调用 shutdown() / close() 不再发帧，不重复触发 onClose
      const frameCount = server.sentFrames.length
      await client.shutdown(true)
      await client.close()
      expect(server.sentFrames.length).toBe(frameCount)
      expect(closeSpy).toHaveBeenCalledTimes(1)
    }

    // 2. 容错：回包前服务端直接断连，shutdown() 仍正常 resolve
    {
      const { client, server } = await createConnectedClient()
      server.setFrameHandler((frame) => {
        if (frame.kind === SepFrameKind.Req) {
          const meta = decodeJsonMeta<ReqMeta>(frame.meta)
          if (meta.method === 'sys.shutdown') {
            server.serverClose('daemon exited immediately')
          }
        }
      })

      await expect(client.shutdown(true)).resolves.toBeUndefined()
      expect(client.isClosed).toBe(true)
      expect(server.transportCloseCount).toBe(1)
    }
  })
})

describe('CLI-SSH: ExecClient ssh.* protocol surface', () => {
  const sampleHop = {
    host: '10.0.0.10',
    port: 2222,
    username: 'deploy',
    auth_type: 'key' as const,
    private_key: '---BEGIN KEY---',
    passphrase: 'secret',
    password: ''
  }

  const jumpHop = {
    host: 'bastion.example.com',
    port: 2200,
    username: 'jump',
    auth_type: 'password' as const,
    private_key: '',
    passphrase: '',
    password: 'pw'
  }

  it('SEP-SSH-01 sshTest 发送 snake_case hops 与可选 timeout_ms 并解码成功/失败响应', async () => {
    const { client, server } = await createConnectedClient()

    // 1. 成功响应（含多跳与 timeout_ms）
    const p1 = client.sshTest({ hops: [jumpHop, sampleHop], timeout_ms: 8_000 })
    const req1 = server.sentFrames.at(-1)!
    expect(req1.kind).toBe(SepFrameKind.Req)
    expect(req1.body.byteLength).toBe(0)
    expect(decodeJsonMeta<ReqMeta>(req1.meta)).toEqual({
      method: 'ssh.test',
      params: {
        hops: [jumpHop, sampleHop],
        timeout_ms: 8_000
      }
    })
    server.sendResOk(req1.streamId, { success: true, latency_ms: 37 })
    await expect(p1).resolves.toEqual({ success: true, latency_ms: 37 })

    // 2. 失败响应（不传 timeout_ms）
    const p2 = client.sshTest({ hops: [sampleHop] })
    const req2 = server.sentFrames.at(-1)!
    expect(decodeJsonMeta<ReqMeta>(req2.meta)).toEqual({
      method: 'ssh.test',
      params: { hops: [sampleHop] }
    })
    server.sendResOk(req2.streamId, { success: false, error: 'authentication rejected' })
    await expect(p2).resolves.toEqual({ success: false, error: 'authentication rejected' })

    await client.close()
  })

  it('SEP-SSH-02 sshExec 正确封包并解码正常退出、非零退出码、timed_out 与 aborted', async () => {
    const { client, server } = await createConnectedClient()

    // 1. 正常退出
    const pOk = client.sshExec({
      session_id: 's1',
      alias: 'prod',
      hops: [sampleHop],
      command: 'uname -a',
      timeout_ms: 30_000
    })
    const reqOk = server.sentFrames.at(-1)!
    expect(reqOk.kind).toBe(SepFrameKind.Req)
    expect(reqOk.body.byteLength).toBe(0)
    expect(decodeJsonMeta<ReqMeta>(reqOk.meta)).toEqual({
      method: 'ssh.exec',
      params: {
        session_id: 's1',
        alias: 'prod',
        hops: [sampleHop],
        command: 'uname -a',
        timeout_ms: 30_000
      }
    })
    server.sendResOk(reqOk.streamId, {
      stdout: 'Linux\n',
      stderr: '',
      exit_code: 0,
      timed_out: false,
      aborted: false
    })
    await expect(pOk).resolves.toEqual({
      stdout: 'Linux\n',
      stderr: '',
      exit_code: 0,
      timed_out: false,
      aborted: false
    })

    // 2. 非零退出码
    const pNonZero = client.sshExec({
      session_id: 's1',
      alias: 'prod',
      hops: [sampleHop],
      command: 'exit 7'
    })
    server.sendResOk(server.sentFrames.at(-1)!.streamId, {
      stdout: 'partial',
      stderr: 'err detail',
      exit_code: 7,
      timed_out: false,
      aborted: false
    })
    await expect(pNonZero).resolves.toEqual({
      stdout: 'partial',
      stderr: 'err detail',
      exit_code: 7,
      timed_out: false,
      aborted: false
    })

    // 3. timed_out: true
    const pTimeout = client.sshExec({
      session_id: 's1',
      alias: 'prod',
      hops: [sampleHop],
      command: 'sleep 99',
      timeout_ms: 1000
    })
    server.sendResOk(server.sentFrames.at(-1)!.streamId, {
      stdout: '',
      stderr: '',
      exit_code: 124,
      timed_out: true,
      aborted: false
    })
    await expect(pTimeout).resolves.toEqual({
      stdout: '',
      stderr: '',
      exit_code: 124,
      timed_out: true,
      aborted: false
    })

    // 4. aborted: true
    const pAborted = client.sshExec({
      session_id: 's1',
      alias: 'prod',
      hops: [sampleHop],
      command: 'tail -f /var/log/syslog'
    })
    server.sendResOk(server.sentFrames.at(-1)!.streamId, {
      stdout: 'line1\n',
      stderr: '',
      exit_code: 130,
      timed_out: false,
      aborted: true
    })
    await expect(pAborted).resolves.toEqual({
      stdout: 'line1\n',
      stderr: '',
      exit_code: 130,
      timed_out: false,
      aborted: true
    })

    await client.close()
  })

  it('SEP-SSH-03 sshUpload 与 sshDownload 不携带二进制 body，正确解码成功 bytes 与失败 error/timed_out', async () => {
    const { client, server } = await createConnectedClient()

    // 1. upload 成功
    const upOk = client.sshUpload({
      session_id: 's1',
      alias: 'prod',
      hops: [sampleHop],
      local_path: '/workspace/a.bin',
      remote_path: '/tmp/a.bin',
      timeout_ms: 15_000
    })
    const upReq = server.sentFrames.at(-1)!
    expect(upReq.kind).toBe(SepFrameKind.Req)
    expect(upReq.body.byteLength).toBe(0)
    expect(decodeJsonMeta<ReqMeta>(upReq.meta)).toEqual({
      method: 'ssh.upload',
      params: {
        session_id: 's1',
        alias: 'prod',
        hops: [sampleHop],
        local_path: '/workspace/a.bin',
        remote_path: '/tmp/a.bin',
        timeout_ms: 15_000
      }
    })
    server.sendResOk(upReq.streamId, { ok: true, bytes: 4096 })
    await expect(upOk).resolves.toEqual({ ok: true, bytes: 4096 })

    // 2. upload 失败且 timed_out
    const upFail = client.sshUpload({
      session_id: 's1',
      alias: 'prod',
      hops: [sampleHop],
      local_path: '/workspace/big.bin',
      remote_path: '/tmp/big.bin'
    })
    server.sendResOk(server.sentFrames.at(-1)!.streamId, {
      ok: false,
      error: 'SFTP upload timed out',
      timed_out: true
    })
    await expect(upFail).resolves.toEqual({
      ok: false,
      error: 'SFTP upload timed out',
      timed_out: true
    })

    // 3. download 成功
    const dlOk = client.sshDownload({
      session_id: 's1',
      alias: 'prod',
      hops: [sampleHop],
      local_path: '/workspace/out.log',
      remote_path: '/var/log/app.log',
      timeout_ms: 20_000
    })
    const dlReq = server.sentFrames.at(-1)!
    expect(dlReq.kind).toBe(SepFrameKind.Req)
    expect(dlReq.body.byteLength).toBe(0)
    expect(decodeJsonMeta<ReqMeta>(dlReq.meta)).toEqual({
      method: 'ssh.download',
      params: {
        session_id: 's1',
        alias: 'prod',
        hops: [sampleHop],
        local_path: '/workspace/out.log',
        remote_path: '/var/log/app.log',
        timeout_ms: 20_000
      }
    })
    server.sendResOk(dlReq.streamId, { ok: true, bytes: 1024 })
    await expect(dlOk).resolves.toEqual({ ok: true, bytes: 1024 })

    // 4. download 失败（普通错误）
    const dlFail = client.sshDownload({
      session_id: 's1',
      alias: 'prod',
      hops: [sampleHop],
      local_path: '/workspace/missing.log',
      remote_path: '/var/log/missing.log'
    })
    server.sendResOk(server.sentFrames.at(-1)!.streamId, {
      ok: false,
      error: 'No such file'
    })
    await expect(dlFail).resolves.toEqual({
      ok: false,
      error: 'No such file'
    })

    await client.close()
  })

  it('SEP-SSH-04 sshDisconnect 支持按 alias 断开与按 session 全量断开', async () => {
    const { client, server } = await createConnectedClient()

    // 1. 带 alias
    const pAlias = client.sshDisconnect({ session_id: 's1', alias: 'prod' })
    const reqAlias = server.sentFrames.at(-1)!
    expect(reqAlias.kind).toBe(SepFrameKind.Req)
    expect(decodeJsonMeta<ReqMeta>(reqAlias.meta)).toEqual({
      method: 'ssh.disconnect',
      params: { session_id: 's1', alias: 'prod' }
    })
    server.sendResOk(reqAlias.streamId, { was_connected: true, closed: ['prod'] })
    await expect(pAlias).resolves.toEqual({ was_connected: true, closed: ['prod'] })

    // 2. 不带 alias
    const pAll = client.sshDisconnect({ session_id: 's1' })
    const reqAll = server.sentFrames.at(-1)!
    expect(decodeJsonMeta<ReqMeta>(reqAll.meta)).toEqual({
      method: 'ssh.disconnect',
      params: { session_id: 's1' }
    })
    server.sendResOk(reqAll.streamId, { was_connected: true, closed: ['a', 'b'] })
    await expect(pAll).resolves.toEqual({ was_connected: true, closed: ['a', 'b'] })

    await client.close()
  })

  it('SEP-SSH-05 ResErr (EINVAL / SSH_ERROR / UNSUPPORTED) 与已关闭客户端 TRANSPORT_CLOSED 正确 reject', async () => {
    const { client, server } = await createConnectedClient()

    const pEinval = client.sshExec({
      session_id: '',
      alias: 'prod',
      hops: [sampleHop],
      command: 'id'
    })
    server.sendResErr(server.sentFrames.at(-1)!.streamId, {
      code: 'EINVAL',
      message: 'session_id is required'
    })
    const einval = await expectRejectsSepError(pEinval, 'EINVAL')
    expect(einval.message).toContain('session_id is required')

    const pSshErr = client.sshExec({
      session_id: 's1',
      alias: 'prod',
      hops: [],
      command: 'id'
    })
    server.sendResErr(server.sentFrames.at(-1)!.streamId, {
      code: 'SSH_ERROR',
      message: 'At least one SSH hop is required'
    })
    const sshErr = await expectRejectsSepError(pSshErr, 'SSH_ERROR')
    expect(sshErr.message).toContain('At least one SSH hop is required')

    const pUnsupported = client.sshTest({ hops: [sampleHop] })
    server.sendResErr(server.sentFrames.at(-1)!.streamId, {
      code: 'UNSUPPORTED',
      message: 'unknown method: ssh.test'
    })
    await expectRejectsSepError(pUnsupported, 'UNSUPPORTED')

    // 客户端关闭后调用全部以 TRANSPORT_CLOSED reject
    await client.close()
    await expectRejectsSepError(client.sshTest({ hops: [sampleHop] }), 'TRANSPORT_CLOSED')
    await expectRejectsSepError(
      client.sshExec({ session_id: 's1', alias: 'prod', hops: [sampleHop], command: 'id' }),
      'TRANSPORT_CLOSED'
    )
    await expectRejectsSepError(
      client.sshUpload({
        session_id: 's1',
        alias: 'prod',
        hops: [sampleHop],
        local_path: '/a',
        remote_path: '/b'
      }),
      'TRANSPORT_CLOSED'
    )
    await expectRejectsSepError(
      client.sshDownload({
        session_id: 's1',
        alias: 'prod',
        hops: [sampleHop],
        local_path: '/a',
        remote_path: '/b'
      }),
      'TRANSPORT_CLOSED'
    )
    await expectRejectsSepError(client.sshDisconnect({ session_id: 's1' }), 'TRANSPORT_CLOSED')
  })

  it('SEP-SSH-06 sshTest/sshExec/sshUpload/sshDownload 支持 AbortSignal（预取消/在途取消/完成后取消无多余帧）', async () => {
    const { client, server } = await createConnectedClient()

    const ops: Array<{
      name: string
      invoke: (signal: AbortSignal) => Promise<unknown>
      okResult: unknown
    }> = [
      {
        name: 'sshTest',
        invoke: (signal) => client.sshTest({ hops: [sampleHop] }, signal),
        okResult: { success: true, latency_ms: 12 }
      },
      {
        name: 'sshExec',
        invoke: (signal) =>
          client.sshExec(
            { session_id: 's1', alias: 'prod', hops: [sampleHop], command: 'sleep 10' },
            signal
          ),
        okResult: { stdout: '', stderr: '', exit_code: 0, timed_out: false, aborted: false }
      },
      {
        name: 'sshUpload',
        invoke: (signal) =>
          client.sshUpload(
            {
              session_id: 's1',
              alias: 'prod',
              hops: [sampleHop],
              local_path: '/a',
              remote_path: '/b'
            },
            signal
          ),
        okResult: { ok: true, bytes: 10 }
      },
      {
        name: 'sshDownload',
        invoke: (signal) =>
          client.sshDownload(
            {
              session_id: 's1',
              alias: 'prod',
              hops: [sampleHop],
              local_path: '/a',
              remote_path: '/b'
            },
            signal
          ),
        okResult: { ok: true, bytes: 10 }
      }
    ]

    for (const op of ops) {
      // 1. 预取消：立即 reject CANCELLED 且 0 Req 帧
      const preAc = new AbortController()
      preAc.abort()
      const countBeforePre = server.sentFrames.length
      await expectRejectsSepError(op.invoke(preAc.signal), 'CANCELLED')
      expect(server.sentFrames.length, `${op.name} pre-aborted`).toBe(countBeforePre)

      // 2. 在途 abort：发出匹配 streamId 的 Cancel 帧并携带 { reason: 'aborted' }
      const midAc = new AbortController()
      const midPromise = op.invoke(midAc.signal)
      const reqFrame = server.sentFrames.at(-1)!
      expect(reqFrame.kind, `${op.name} req`).toBe(SepFrameKind.Req)

      midAc.abort()
      const cancelFrame = server.sentFrames.at(-1)!
      expect(cancelFrame.kind, `${op.name} cancel kind`).toBe(SepFrameKind.Cancel)
      expect(cancelFrame.streamId, `${op.name} cancel streamId`).toBe(reqFrame.streamId)
      expect(decodeJsonMeta<{ reason?: string }>(cancelFrame.meta)).toEqual({ reason: 'aborted' })

      server.sendResErr(reqFrame.streamId, { code: 'CANCELLED', message: `${op.name} cancelled` })
      await expectRejectsSepError(midPromise, 'CANCELLED')

      // 3. 完成后再 abort：不发多余 Cancel 帧
      const postAc = new AbortController()
      const postPromise = op.invoke(postAc.signal)
      const postReq = server.sentFrames.at(-1)!
      server.sendResOk(postReq.streamId, op.okResult)
      await expect(postPromise).resolves.toEqual(op.okResult)

      const countAfterResolve = server.sentFrames.length
      postAc.abort()
      expect(server.sentFrames.length, `${op.name} post-resolve abort`).toBe(countAfterResolve)
    }

    await client.close()
  })
})

describe('ExecClient fs.edit_text 与 writeBytes 分片（CLI-ET / CLI-WB）', () => {
  it('CLI-ET-01 editText 序列化参数、解码完整结果，并传播 SEP 错误码与 TRANSPORT_CLOSED', async () => {
    const { client, server } = await createConnectedClient()

    // 1. 缺省 dryRun=false，可选字段省略
    const pMin = client.editText('/ws/a.ts', { oldText: 'old', newText: 'new' })
    const minReq = server.sentFrames.at(-1)!
    expect(minReq.kind).toBe(SepFrameKind.Req)
    expect(minReq.body.byteLength).toBe(0)
    expect(decodeJsonMeta<ReqMeta>(minReq.meta)).toEqual({
      method: 'fs.edit_text',
      params: {
        path: '/ws/a.ts',
        old_text: 'old',
        new_text: 'new',
        dry_run: false
      }
    })
    const minResult = {
      diff: '-1 old\n+1 new',
      first_changed_line: 1,
      replacer_name: 'Exact',
      applied: true,
      content_sha256: 'a'.repeat(64),
      file_size: 3,
      mtime_ms: 1700000000000,
      is_shuvix_md: false
    }
    server.sendResOk(minReq.streamId, minResult)
    await expect(pMin).resolves.toEqual(minResult)

    // 2. 全量参数（dryRun / expectedSha256 / contextLines）与 is_shuvix_md=true
    const pFull = client.editText('/ws/agent.md', {
      oldText: 'v1',
      newText: 'v2',
      dryRun: true,
      expectedSha256: 'b'.repeat(64),
      contextLines: 2
    })
    const fullReq = server.sentFrames.at(-1)!
    expect(decodeJsonMeta<ReqMeta>(fullReq.meta)).toEqual({
      method: 'fs.edit_text',
      params: {
        path: '/ws/agent.md',
        old_text: 'v1',
        new_text: 'v2',
        dry_run: true,
        expected_sha256: 'b'.repeat(64),
        context_lines: 2
      }
    })
    const fullResult = {
      diff: '-2 v1\n+2 v2',
      replacer_name: 'LineTrimmed',
      applied: false,
      content_sha256: 'b'.repeat(64),
      file_size: 42,
      mtime_ms: 1700000000123,
      is_shuvix_md: true
    }
    server.sendResOk(fullReq.streamId, fullResult)
    await expect(pFull).resolves.toEqual(fullResult)

    // 3. 全部编辑相关 SEP 错误码透传
    const codes = [
      'ECONFLICT',
      'EEDIT_NOT_FOUND',
      'EEDIT_MULTIPLE',
      'EEDIT_NOOP',
      'EFBIG',
      'EISDIR',
      'ENOENT',
      'EINVAL'
    ] as const
    for (const code of codes) {
      const pErr = client.editText('/ws/x.ts', { oldText: 'a', newText: 'b' })
      server.sendResErr(server.sentFrames.at(-1)!.streamId, {
        code,
        message: `err:${code}`
      })
      const caught = await expectRejectsSepError(pErr, code)
      expect(caught.message).toBe(`err:${code}`)
    }

    // 4. 关闭后调用以 TRANSPORT_CLOSED reject
    await client.close()
    await expectRejectsSepError(
      client.editText('/ws/x.ts', { oldText: 'a', newText: 'b' }),
      'TRANSPORT_CLOSED'
    )
  })

  it('CLI-ET-02 editText AbortSignal（预取消零帧、在途发 Cancel 帧、完成后再 abort 无多余帧）', async () => {
    const { client, server } = await createConnectedClient()

    // 1. 预取消：立即 reject CANCELLED 且 0 Req 帧
    const preAc = new AbortController()
    preAc.abort()
    const beforePre = server.sentFrames.length
    await expectRejectsSepError(
      client.editText('/ws/a.ts', { oldText: 'a', newText: 'b', signal: preAc.signal }),
      'CANCELLED'
    )
    expect(server.sentFrames.length).toBe(beforePre)

    // 2. 在途取消：发送匹配 streamId 的 Cancel 帧 { reason: 'aborted' }
    const midAc = new AbortController()
    const midPromise = client.editText('/ws/a.ts', {
      oldText: 'a',
      newText: 'b',
      dryRun: true,
      signal: midAc.signal
    })
    const reqFrame = server.sentFrames.at(-1)!
    expect(reqFrame.kind).toBe(SepFrameKind.Req)
    expect(decodeJsonMeta<ReqMeta>(reqFrame.meta).method).toBe('fs.edit_text')

    midAc.abort()
    const cancelFrame = server.sentFrames.at(-1)!
    expect(cancelFrame.kind).toBe(SepFrameKind.Cancel)
    expect(cancelFrame.streamId).toBe(reqFrame.streamId)
    expect(decodeJsonMeta<{ reason?: string }>(cancelFrame.meta)).toEqual({ reason: 'aborted' })

    server.sendResErr(reqFrame.streamId, { code: 'CANCELLED', message: 'edit_text cancelled' })
    await expectRejectsSepError(midPromise, 'CANCELLED')

    // 3. 完成后再 abort：移除监听，不再发 Cancel 帧
    const postAc = new AbortController()
    const postPromise = client.editText('/ws/a.ts', {
      oldText: 'a',
      newText: 'b',
      signal: postAc.signal
    })
    const postReq = server.sentFrames.at(-1)!
    server.sendResOk(postReq.streamId, {
      diff: '-1 a\n+1 b',
      first_changed_line: 1,
      replacer_name: 'Exact',
      applied: true,
      content_sha256: 'c'.repeat(64),
      file_size: 1,
      mtime_ms: 1,
      is_shuvix_md: false
    })
    await expect(postPromise).resolves.toMatchObject({ applied: true })

    const countAfter = server.sentFrames.length
    postAc.abort()
    expect(server.sentFrames.length).toBe(countAfter)

    await client.close()
  })

  it('CLI-WB-01 writeBytes 依协商 max_frame_bytes 自动分片与下限保护（Math.max(1024, max-4096)）', async () => {
    // 1. negotiated max_frame_bytes = 64 KiB -> maxChunkBytes = 61440
    {
      const { client, server } = await createConnectedClient(
        { heartbeatIntervalMs: 0, maxFrameBytes: 64 * 1024 },
        { max_frame_bytes: 64 * 1024 }
      )
      const received: Array<{ params: Record<string, unknown>; body: Uint8Array }> = []
      let mtimeSeq = 100
      server.setFrameHandler((frame) => {
        if (frame.kind === SepFrameKind.Req) {
          const meta = decodeJsonMeta<ReqMeta>(frame.meta)
          if (meta.method === 'fs.write_bytes') {
            received.push({ params: meta.params ?? {}, body: frame.body })
            mtimeSeq += 10
            server.sendResOk(frame.streamId, {
              bytes_written: frame.body.byteLength,
              mtime_ms: mtimeSeq
            })
          }
        }
      })

      // 恰好等于 maxChunkBytes (61440) -> 单帧直发并保留 atomic: true
      const exactPayload = new Uint8Array(61440).fill(0x55)
      const singleRes = await client.writeBytes('/ws/exact.bin', exactPayload, {
        atomic: true,
        mode: 0o640
      })
      expect(singleRes).toEqual({ bytes_written: 61440, mtime_ms: 110 })
      expect(received).toHaveLength(1)
      expect(received[0].params).toEqual({
        path: '/ws/exact.bin',
        create_dirs: true,
        atomic: true,
        append: false,
        mode: 0o640
      })

      // 超过 maxChunkBytes (130_000 -> 61440 + 61440 + 7120 = 3 帧)
      received.length = 0
      const bigPayload = new Uint8Array(130_000)
      for (let i = 0; i < bigPayload.length; i++) bigPayload[i] = i & 0xff
      const multiRes = await client.writeBytes('/ws/big.bin', bigPayload, {
        atomic: true,
        mode: 0o600
      })
      expect(multiRes).toEqual({ bytes_written: 130_000, mtime_ms: 140 })
      expect(received.map((r) => r.body.byteLength)).toEqual([61440, 61440, 7120])
      expect(received[0].params).toEqual({
        path: '/ws/big.bin',
        create_dirs: true,
        atomic: false,
        append: false,
        mode: 0o600,
        offset: 0,
        truncate: true
      })
      expect(received[1].params).toEqual({
        path: '/ws/big.bin',
        create_dirs: false,
        atomic: false,
        append: false,
        offset: 61440,
        truncate: false
      })
      expect(received[2].params).toEqual({
        path: '/ws/big.bin',
        create_dirs: false,
        atomic: false,
        append: false,
        offset: 122880,
        truncate: false
      })
      // 拼接校验完全一致
      const stitched = new Uint8Array(130_000)
      let pos = 0
      for (const r of received) {
        stitched.set(r.body, pos)
        pos += r.body.byteLength
      }
      expect(stitched).toEqual(bigPayload)

      await client.close()
    }

    // 2. 极小 max_frame_bytes（2048 < 4096）-> 分片下限钳制到 1024 字节，不会 0 字节死循环
    {
      const { client, server } = await createConnectedClient(
        { heartbeatIntervalMs: 0, maxFrameBytes: 2048 },
        { max_frame_bytes: 2048 }
      )
      const chunkSizes: number[] = []
      server.setFrameHandler((frame) => {
        if (frame.kind === SepFrameKind.Req) {
          chunkSizes.push(frame.body.byteLength)
          server.sendResOk(frame.streamId, {
            bytes_written: frame.body.byteLength,
            mtime_ms: 999
          })
        }
      })

      const data = new Uint8Array(2500).fill(0x2a)
      const res = await client.writeBytes('/ws/tiny-frame.bin', data)
      expect(res).toEqual({ bytes_written: 2500, mtime_ms: 999 })
      expect(chunkSizes).toEqual([1024, 1024, 452])

      await client.close()
    }
  })

  it('CLI-WB-02 writeBytes 分片组合语义（offset / append / createNew / createNew+append / createNew+offset）', async () => {
    const { client, server } = await createConnectedClient(
      { heartbeatIntervalMs: 0, maxFrameBytes: 8192 },
      { max_frame_bytes: 8192 }
    )
    // maxChunkBytes = Math.max(1024, 8192 - 4096) = 4096
    const received: Array<{ params: Record<string, unknown>; len: number }> = []
    server.setFrameHandler((frame) => {
      if (frame.kind === SepFrameKind.Req) {
        const meta = decodeJsonMeta<ReqMeta>(frame.meta)
        received.push({ params: meta.params ?? {}, len: frame.body.byteLength })
        server.sendResOk(frame.streamId, { bytes_written: frame.body.byteLength, mtime_ms: 500 })
      }
    })
    const payload = new Uint8Array(5000).fill(0x61) // 4096 + 904

    // 1. offset（缺省 truncate=false）
    received.length = 0
    await client.writeBytes('/ws/off.bin', payload, { offset: 100 })
    expect(received).toEqual([
      {
        len: 4096,
        params: {
          path: '/ws/off.bin',
          create_dirs: true,
          atomic: false,
          append: false,
          offset: 100,
          truncate: false
        }
      },
      {
        len: 904,
        params: {
          path: '/ws/off.bin',
          create_dirs: false,
          atomic: false,
          append: false,
          offset: 4196,
          truncate: false
        }
      }
    ])

    // 2. offset + explicit truncate: true（仅首片 truncate=true）
    received.length = 0
    await client.writeBytes('/ws/off-trunc.bin', payload, { offset: 50, truncate: true })
    expect(received[0].params.truncate).toBe(true)
    expect(received[0].params.offset).toBe(50)
    expect(received[1].params.truncate).toBe(false)
    expect(received[1].params.offset).toBe(4146)

    // 3. append: true（所有分片 append=true，无 offset/truncate）
    received.length = 0
    await client.writeBytes('/ws/app.log', payload, { append: true, mode: 0o644 })
    expect(received).toEqual([
      {
        len: 4096,
        params: {
          path: '/ws/app.log',
          create_dirs: true,
          atomic: false,
          append: true,
          mode: 0o644
        }
      },
      {
        len: 904,
        params: {
          path: '/ws/app.log',
          create_dirs: false,
          atomic: false,
          append: true
        }
      }
    ])

    // 4. createNew: true（首片 create_new=true，后续按 offset 续写且不带 create_new）
    received.length = 0
    await client.writeBytes('/ws/new.bin', payload, { createNew: true, mode: 0o600 })
    expect(received).toEqual([
      {
        len: 4096,
        params: {
          path: '/ws/new.bin',
          create_dirs: true,
          atomic: false,
          append: false,
          mode: 0o600,
          create_new: true
        }
      },
      {
        len: 904,
        params: {
          path: '/ws/new.bin',
          create_dirs: false,
          atomic: false,
          append: false,
          offset: 4096,
          truncate: false
        }
      }
    ])

    // 5. createNew + append（首片 create_new=true & append=false，后续 append=true）
    received.length = 0
    await client.writeBytes('/ws/new-app.log', payload, { createNew: true, append: true })
    expect(received).toEqual([
      {
        len: 4096,
        params: {
          path: '/ws/new-app.log',
          create_dirs: true,
          atomic: false,
          append: false,
          create_new: true
        }
      },
      {
        len: 904,
        params: {
          path: '/ws/new-app.log',
          create_dirs: false,
          atomic: false,
          append: true
        }
      }
    ])

    // 6. createNew + offset（create_new 优先，首片从 0 建新，后续 offset 从 chunk0 长度续写）
    received.length = 0
    await client.writeBytes('/ws/new-off.bin', payload, { createNew: true, offset: 500 })
    expect(received).toEqual([
      {
        len: 4096,
        params: {
          path: '/ws/new-off.bin',
          create_dirs: true,
          atomic: false,
          append: false,
          create_new: true
        }
      },
      {
        len: 904,
        params: {
          path: '/ws/new-off.bin',
          create_dirs: false,
          atomic: false,
          append: false,
          offset: 4096,
          truncate: false
        }
      }
    ])

    await client.close()
  })
})

describe('CLI-SP: sshExec 与 mcpCallTool 原地 spill_uri 透传与取消', () => {
  it('CLI-SP-01 sshExec 透传 spill_uri / inline_max_bytes，原样解包 spilled / total_bytes / total_lines / disk_capped 与 EINVAL', async () => {
    const { client, server } = await createConnectedClient()

    const hop = {
      host: '10.0.0.1',
      port: 22,
      username: 'ops',
      auth_type: 'key' as const,
      private_key: '-----BEGIN OPENSSH PRIVATE KEY-----',
      passphrase: '',
      password: ''
    }

    // 1. 携带 spill_uri & inline_max_bytes，并回传完整溢出元信息（含 disk_capped）
    const pSpilled = client.sshExec({
      session_id: 'sess-01',
      alias: 'prod',
      hops: [hop],
      command: 'cat /var/log/huge.log',
      timeout_ms: 30_000,
      spill_uri: 'shuvix://tool-result/sess-01/call_1.txt',
      inline_max_bytes: 51_200
    })

    const reqSpilled = server.sentFrames.at(-1)!
    expect(reqSpilled.kind).toBe(SepFrameKind.Req)
    expect(decodeJsonMeta<ReqMeta>(reqSpilled.meta)).toEqual({
      method: 'ssh.exec',
      params: {
        session_id: 'sess-01',
        alias: 'prod',
        hops: [hop],
        command: 'cat /var/log/huge.log',
        timeout_ms: 30_000,
        spill_uri: 'shuvix://tool-result/sess-01/call_1.txt',
        inline_max_bytes: 51_200
      }
    })

    server.sendResOk(reqSpilled.streamId, {
      stdout: 'HEAD\n\n... [omitted 10.0MB from middle of 10.0MB total output] ...\n\nTAIL',
      stderr: '',
      exit_code: 0,
      timed_out: false,
      aborted: false,
      spilled: true,
      total_bytes: 10_485_760,
      total_lines: 120_000,
      disk_capped: true
    })

    await expect(pSpilled).resolves.toEqual({
      stdout: 'HEAD\n\n... [omitted 10.0MB from middle of 10.0MB total output] ...\n\nTAIL',
      stderr: '',
      exit_code: 0,
      timed_out: false,
      aborted: false,
      spilled: true,
      total_bytes: 10_485_760,
      total_lines: 120_000,
      disk_capped: true
    })

    // 2. 不传 spill_uri 的内联返回：可选溢出字段缺席
    const pInline = client.sshExec({
      session_id: 'sess-01',
      alias: 'prod',
      hops: [hop],
      command: 'echo ok'
    })
    const reqInline = server.sentFrames.at(-1)!
    const inlineMeta = decodeJsonMeta<ReqMeta>(reqInline.meta)
    expect(inlineMeta.method).toBe('ssh.exec')
    expect(inlineMeta.params).not.toHaveProperty('spill_uri')
    expect(inlineMeta.params).not.toHaveProperty('inline_max_bytes')

    server.sendResOk(reqInline.streamId, {
      stdout: 'ok\n',
      stderr: '',
      exit_code: 0,
      timed_out: false,
      aborted: false
    })
    const inlineRes = await pInline
    expect(inlineRes.spilled).toBeUndefined()
    expect(inlineRes.total_bytes).toBeUndefined()
    expect(inlineRes.total_lines).toBeUndefined()
    expect(inlineRes.disk_capped).toBeUndefined()

    // 3. 服务端返回 EINVAL（如非法 spill_uri）时以 SepError('EINVAL') reject
    const pInvalid = client.sshExec({
      session_id: 'sess-01',
      alias: 'prod',
      hops: [hop],
      command: 'echo ok',
      spill_uri: 'shuvix://tool-result/../escape.txt'
    })
    const reqInvalid = server.sentFrames.at(-1)!
    server.sendResErr(reqInvalid.streamId, {
      code: 'EINVAL',
      message: 'Invalid spill_uri segment'
    })
    await expectRejectsSepError(pInvalid, 'EINVAL')

    // 4. AbortSignal：预取消不发帧，在途 abort 发 CANCEL 帧
    const beforeAbort = server.sentFrames.length
    const preAc = new AbortController()
    preAc.abort()
    await expectRejectsSepError(
      client.sshExec(
        { session_id: 'sess-01', alias: 'prod', hops: [hop], command: 'sleep 10' },
        preAc.signal
      ),
      'CANCELLED'
    )
    expect(server.sentFrames.length).toBe(beforeAbort)

    const ac = new AbortController()
    const pAbort = client.sshExec(
      { session_id: 'sess-01', alias: 'prod', hops: [hop], command: 'sleep 10' },
      ac.signal
    )
    const reqAbort = server.sentFrames.at(-1)!
    ac.abort()
    const cancelFrame = server.sentFrames.at(-1)!
    expect(cancelFrame.kind).toBe(SepFrameKind.Cancel)
    expect(cancelFrame.streamId).toBe(reqAbort.streamId)
    server.sendResOk(reqAbort.streamId, {
      stdout: '',
      stderr: '',
      exit_code: 130,
      timed_out: false,
      aborted: true
    })
    await expect(pAbort).resolves.toMatchObject({ aborted: true, exit_code: 130 })

    await client.close()
  })

  it('CLI-SP-02 mcpCallTool 透传 spill_uri / inline_max_bytes，原样解包 spilled / total_bytes / total_lines / disk_capped、EINVAL 与 AbortSignal Cancel 帧', async () => {
    const { client, server } = await createConnectedClient()

    const mcpServer = {
      id: 'srv-1',
      name: 'docs',
      transport: 'http' as const,
      url: 'http://127.0.0.1:8080/mcp'
    }

    // 1. 携带 spill_uri & inline_max_bytes，完整回传溢出元信息（含 D3 disk_capped）
    const pSpilled = client.mcpCallTool({
      server: mcpServer,
      tool_name: 'search',
      arguments: { q: 'all' },
      timeout_ms: 60_000,
      spill_uri: 'shuvix://tool-result/sess-02/mcp_call_9.txt',
      inline_max_bytes: 51_200
    })

    const reqSpilled = server.sentFrames.at(-1)!
    expect(reqSpilled.kind).toBe(SepFrameKind.Req)
    expect(decodeJsonMeta<ReqMeta>(reqSpilled.meta)).toEqual({
      method: 'mcp.call_tool',
      params: {
        server: mcpServer,
        tool_name: 'search',
        arguments: { q: 'all' },
        timeout_ms: 60_000,
        spill_uri: 'shuvix://tool-result/sess-02/mcp_call_9.txt',
        inline_max_bytes: 51_200
      }
    })

    server.sendResOk(reqSpilled.streamId, {
      content: [
        { type: 'text', text: 'HEAD\n\n... [omitted 5.0MB] ...\n\nTAIL' },
        { type: 'image', data: 'iVBORw0=', mimeType: 'image/png' }
      ],
      is_error: false,
      spilled: true,
      total_bytes: 5_242_880,
      total_lines: 65_536,
      disk_capped: true
    })

    await expect(pSpilled).resolves.toEqual({
      content: [
        { type: 'text', text: 'HEAD\n\n... [omitted 5.0MB] ...\n\nTAIL' },
        { type: 'image', data: 'iVBORw0=', mimeType: 'image/png' }
      ],
      is_error: false,
      spilled: true,
      total_bytes: 5_242_880,
      total_lines: 65_536,
      disk_capped: true
    })

    // 2. 内联返回：不带可选溢出字段
    const pInline = client.mcpCallTool({
      server: mcpServer,
      tool_name: 'ping',
      arguments: {}
    })
    const reqInline = server.sentFrames.at(-1)!
    const inlineMeta = decodeJsonMeta<ReqMeta>(reqInline.meta)
    expect(inlineMeta.method).toBe('mcp.call_tool')
    expect(inlineMeta.params).not.toHaveProperty('spill_uri')
    expect(inlineMeta.params).not.toHaveProperty('inline_max_bytes')

    server.sendResOk(reqInline.streamId, {
      content: [{ type: 'text', text: 'pong' }],
      is_error: false
    })
    const inlineRes = await pInline
    expect(inlineRes.spilled).toBeUndefined()
    expect(inlineRes.total_bytes).toBeUndefined()
    expect(inlineRes.total_lines).toBeUndefined()
    expect(inlineRes.disk_capped).toBeUndefined()

    // 3. EINVAL 错误透传
    const pInvalid = client.mcpCallTool({
      server: mcpServer,
      tool_name: 'search',
      spill_uri: 'shuvix://tool-result/only-one'
    })
    const reqInvalid = server.sentFrames.at(-1)!
    server.sendResErr(reqInvalid.streamId, {
      code: 'EINVAL',
      message: 'spill_uri must have exactly 2 segments'
    })
    await expectRejectsSepError(pInvalid, 'EINVAL')

    // 4. AbortSignal：预取消不发帧；在途 abort 发 CANCEL 帧并在服务端回 CANCELLED 后 reject
    const beforePre = server.sentFrames.length
    const preAc = new AbortController()
    preAc.abort()
    await expectRejectsSepError(
      client.mcpCallTool({ server: mcpServer, tool_name: 'slow' }, preAc.signal),
      'CANCELLED'
    )
    expect(server.sentFrames.length).toBe(beforePre)

    const ac = new AbortController()
    const pCancel = client.mcpCallTool(
      {
        server: mcpServer,
        tool_name: 'slow',
        spill_uri: 'shuvix://tool-result/sess-02/cancel.txt'
      },
      ac.signal
    )
    const reqCancel = server.sentFrames.at(-1)!
    ac.abort()
    const cancelFrame = server.sentFrames.at(-1)!
    expect(cancelFrame.kind).toBe(SepFrameKind.Cancel)
    expect(cancelFrame.streamId).toBe(reqCancel.streamId)

    server.sendResErr(reqCancel.streamId, {
      code: 'CANCELLED',
      message: 'MCP operation cancelled'
    })
    await expectRejectsSepError(pCancel, 'CANCELLED')

    await client.close()
  })
})

describe('ExecClient readImage 参数序列化（EXC）', () => {
  it('EXC-01 readImage 将新参数映射为 snake_case 且不泄漏 camelCase，正确拼接响应字节与 meta', async () => {
    const { client, server } = await createConnectedClient()

    const p = client.readImage('/tmp/a.png', {
      maxEdge: 2048,
      preservePng: true,
      maxOriginalBytes: 20 * 1024 * 1024,
      maxBytes: 4 * 1024 * 1024,
      minTokenSavingRatio: 0
    })
    const req = server.sentFrames.at(-1)!
    expect(req.kind).toBe(SepFrameKind.Req)
    const meta = decodeJsonMeta<ReqMeta>(req.meta)
    expect(meta.method).toBe('fs.read_image')
    expect(meta.params).toStrictEqual({
      path: '/tmp/a.png',
      max_edge: 2048,
      preserve_png: true,
      max_original_bytes: 20971520,
      max_bytes: 4194304,
      min_token_saving_ratio: 0
    })
    for (const camelKey of [
      'maxEdge',
      'preservePng',
      'maxOriginalBytes',
      'maxBytes',
      'minTokenSavingRatio'
    ]) {
      expect(meta.params).not.toHaveProperty(camelKey)
    }

    const bodyBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a])
    server.sendResOk(
      req.streamId,
      {
        mime_type: 'image/png',
        format: 'PNG',
        original_bytes: 100,
        bytes: 4,
        resized: true,
        reencoded: true,
        full_page_capped: false
      },
      bodyBytes
    )
    const res = await p
    expect(Array.from(res.data)).toEqual(Array.from(bodyBytes))
    expect(res.mime_type).toBe('image/png')
    expect(res.format).toBe('PNG')
    expect(res.original_bytes).toBe(100)
    expect(res.bytes).toBe(4)
    expect(res.resized).toBe(true)
    expect(res.reencoded).toBe(true)
    expect(res.full_page_capped).toBe(false)

    await client.close()
  })

  it('EXC-02 readImage 缺省/空对象不带新键，显式 falsy 值（0 / false）不被吞', async () => {
    const { client, server } = await createConnectedClient()

    const capture = async (
      opts?: Parameters<ExecClient['readImage']>[1]
    ): Promise<Record<string, unknown>> => {
      const p = client.readImage('/tmp/a.png', opts)
      const req = server.sentFrames.at(-1)!
      const params = decodeJsonMeta<ReqMeta>(req.meta).params ?? {}
      server.sendResOk(req.streamId, {
        mime_type: 'image/png',
        format: 'PNG',
        original_bytes: 0,
        bytes: 0,
        resized: false,
        reencoded: false,
        full_page_capped: false
      })
      await p
      return params
    }

    expect(await capture()).toStrictEqual({ path: '/tmp/a.png' })
    expect(await capture({})).toStrictEqual({ path: '/tmp/a.png' })
    expect(await capture({ maxEdge: 0, preservePng: false, maxOriginalBytes: 0 })).toStrictEqual({
      path: '/tmp/a.png',
      max_edge: 0,
      preserve_png: false,
      max_original_bytes: 0
    })

    await client.close()
  })
})
