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
