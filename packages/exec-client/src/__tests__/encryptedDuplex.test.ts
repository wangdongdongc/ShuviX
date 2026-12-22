import { afterEach, describe, expect, it, vi } from 'vitest'
import { ExecClient, type SysInfo } from '../client'
import {
  SEPC_HANDSHAKE_MSG_LEN,
  SEPC_MAGIC,
  SEPC_MAX_RECORD_CIPHERTEXT,
  SEPC_PSK_LEN,
  SEPC_RECORD_HEADER_LEN,
  SEPC_RECORD_TYPE_CLOSE,
  SEPC_RECORD_TYPE_DATA,
  SEPC_TAG_LEN,
  acceptEncryptedDuplex,
  createEncryptedDuplex,
  generateExecdPskHex,
  parsePskBytes
} from '../encryptedDuplex'
import {
  SEP_DEFAULT_MAX_FRAME_BYTES,
  SEP_PROTOCOL_VERSION,
  SepFrameDecoder,
  SepFrameKind,
  decodeJsonMeta,
  encodeFrame,
  encodeJsonMeta
} from '../protocol'
import type { ByteDuplex } from '../transport'

const textEncoder = new TextEncoder()
const textDecoder = new TextDecoder()

function concat(...parts: Uint8Array[]): Uint8Array {
  let total = 0
  for (const p of parts) total += p.byteLength
  const out = new Uint8Array(total)
  let off = 0
  for (const p of parts) {
    out.set(p, off)
    off += p.byteLength
  }
  return out
}

interface DuplexPairOptions {
  /** Transform or inspect chunks written from client -> server before delivery. */
  onClientWrite?: (chunk: Uint8Array, deliver: (c: Uint8Array) => void) => void | Promise<void>
  /** Transform or inspect chunks written from server -> client before delivery. */
  onServerWrite?: (chunk: Uint8Array, deliver: (c: Uint8Array) => void) => void | Promise<void>
}

interface InMemoryDuplexPair {
  client: ByteDuplex
  server: ByteDuplex
  clientToServerWire: Uint8Array[]
  serverToClientWire: Uint8Array[]
  get clientClosed(): boolean
  get serverClosed(): boolean
  deliverToClient: (chunk: Uint8Array) => void
  deliverToServer: (chunk: Uint8Array) => void
  forceCloseClient: (reason?: string) => void
  forceCloseServer: (reason?: string) => void
}

function createDuplexPair(opts: DuplexPairOptions = {}): InMemoryDuplexPair {
  const clientData = new Set<(chunk: Uint8Array) => void>()
  const serverData = new Set<(chunk: Uint8Array) => void>()
  const clientClose = new Set<(reason?: string) => void>()
  const serverClose = new Set<(reason?: string) => void>()

  const clientToServerWire: Uint8Array[] = []
  const serverToClientWire: Uint8Array[] = []
  let isClientClosed = false
  let isServerClosed = false

  const deliverToServer = (chunk: Uint8Array): void => {
    if (isServerClosed) return
    const copy = new Uint8Array(chunk)
    for (const fn of [...serverData]) fn(copy)
  }

  const deliverToClient = (chunk: Uint8Array): void => {
    if (isClientClosed) return
    const copy = new Uint8Array(chunk)
    for (const fn of [...clientData]) fn(copy)
  }

  const forceCloseClient = (reason?: string): void => {
    if (isClientClosed) return
    isClientClosed = true
    for (const fn of [...clientClose]) fn(reason)
  }

  const forceCloseServer = (reason?: string): void => {
    if (isServerClosed) return
    isServerClosed = true
    for (const fn of [...serverClose]) fn(reason)
  }

  const client: ByteDuplex = {
    async write(chunk: Uint8Array) {
      if (isClientClosed) throw new Error('client transport closed')
      const copy = new Uint8Array(chunk)
      clientToServerWire.push(copy)
      if (opts.onClientWrite) {
        await opts.onClientWrite(copy, deliverToServer)
      } else {
        deliverToServer(copy)
      }
    },
    onData(listener) {
      clientData.add(listener)
      return () => {
        clientData.delete(listener)
      }
    },
    onClose(listener) {
      clientClose.add(listener)
      return () => {
        clientClose.delete(listener)
      }
    },
    close() {
      isClientClosed = true
      forceCloseServer('peer closed')
    }
  }

  const server: ByteDuplex = {
    async write(chunk: Uint8Array) {
      if (isServerClosed) throw new Error('server transport closed')
      const copy = new Uint8Array(chunk)
      serverToClientWire.push(copy)
      if (opts.onServerWrite) {
        await opts.onServerWrite(copy, deliverToClient)
      } else {
        deliverToClient(copy)
      }
    },
    onData(listener) {
      serverData.add(listener)
      return () => {
        serverData.delete(listener)
      }
    },
    onClose(listener) {
      serverClose.add(listener)
      return () => {
        serverClose.delete(listener)
      }
    },
    close() {
      isServerClosed = true
      forceCloseClient('peer closed')
    }
  }

  return {
    client,
    server,
    clientToServerWire,
    serverToClientWire,
    get clientClosed() {
      return isClientClosed
    },
    get serverClosed() {
      return isServerClosed
    },
    deliverToClient,
    deliverToServer,
    forceCloseClient,
    forceCloseServer
  }
}

function collectBytes(duplex: ByteDuplex, targetLen: number): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    const chunks: Uint8Array[] = []
    let received = 0
    let done = false
    const unsubs: Array<() => void> = []

    const finish = (err?: Error): void => {
      if (done) return
      done = true
      for (const fn of unsubs) fn()
      unsubs.length = 0
      if (err) reject(err)
      else resolve(concat(...chunks))
    }

    const unsubData = duplex.onData((c) => {
      chunks.push(new Uint8Array(c))
      received += c.byteLength
      if (received >= targetLen) {
        finish()
      }
    })
    if (done) {
      unsubData()
      return
    }
    unsubs.push(unsubData)

    const unsubClose = duplex.onClose((reason) => {
      if (received >= targetLen) {
        finish()
      } else {
        finish(
          new Error(`Closed before receiving ${targetLen} bytes (got ${received}): ${reason ?? ''}`)
        )
      }
    })
    if (done) {
      unsubClose()
      return
    }
    unsubs.push(unsubClose)
  })
}

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('TS-PSK: PSK 生成与解析', () => {
  it('TS-PSK-01 generateExecdPskHex 生成 64 位小写十六进制且高熵不重复', () => {
    const psk1 = generateExecdPskHex()
    const psk2 = generateExecdPskHex()
    expect(psk1).toMatch(/^[0-9a-f]{64}$/)
    expect(psk2).toMatch(/^[0-9a-f]{64}$/)
    expect(psk1).not.toBe(psk2)

    const parsed = parsePskBytes(psk1)
    expect(parsed).toBeInstanceOf(Uint8Array)
    expect(parsed.byteLength).toBe(SEPC_PSK_LEN)
  })

  it('TS-PSK-02 parsePskBytes 接受合法 hex 与 32B Uint8Array，拒绝非法输入', () => {
    const hex = '00112233445566778899aabbccddeeff0123456789abcdef0011223344556677'
    const expected = new Uint8Array([
      0x00, 0x11, 0x22, 0x33, 0x44, 0x55, 0x66, 0x77, 0x88, 0x99, 0xaa, 0xbb, 0xcc, 0xdd, 0xee,
      0xff, 0x01, 0x23, 0x45, 0x67, 0x89, 0xab, 0xcd, 0xef, 0x00, 0x11, 0x22, 0x33, 0x44, 0x55,
      0x66, 0x77
    ])

    expect(parsePskBytes(hex)).toEqual(expected)
    expect(parsePskBytes(hex.toUpperCase())).toEqual(expected)
    expect(parsePskBytes(`  \t${hex}\r\n `)).toEqual(expected)

    // Defensive copy for Uint8Array input
    const raw = new Uint8Array(expected)
    const parsedRaw = parsePskBytes(raw)
    expect(parsedRaw).toEqual(expected)
    raw[0] = 0xff
    expect(parsedRaw[0]).toBe(0x00)

    // Invalid strings
    expect(() => parsePskBytes('')).toThrow()
    expect(() => parsePskBytes('a'.repeat(63))).toThrow()
    expect(() => parsePskBytes('a'.repeat(65))).toThrow()
    expect(() => parsePskBytes('g'.repeat(64))).toThrow()
    expect(() => parsePskBytes(`0x${'a'.repeat(64)}`)).toThrow()
    expect(() => parsePskBytes(`0x${'a'.repeat(62)}`)).toThrow()

    // Invalid Uint8Array lengths
    expect(() => parsePskBytes(new Uint8Array(0))).toThrow()
    expect(() => parsePskBytes(new Uint8Array(31))).toThrow()
    expect(() => parsePskBytes(new Uint8Array(33))).toThrow()
  })
})

describe('TS-RT: EncryptedDuplex 握手、往返、分片与合并帧', () => {
  it('TS-RT-01 createEncryptedDuplex ↔ acceptEncryptedDuplex 双向 >64 KiB、空写、密文不含明文与 ExecClient RPC 往返', async () => {
    const psk = generateExecdPskHex()
    const pair = createDuplexPair()

    const [encClient, encServer] = await Promise.all([
      createEncryptedDuplex(pair.client, psk),
      acceptEncryptedDuplex(pair.server, psk)
    ])

    // 1. >64 KiB bidirectional transfer (150 KiB -> 3 records)
    const marker = textEncoder.encode('SUPER-SECRET-PLAINTEXT-MARKER-987654321')
    const c2sPayload = new Uint8Array(150_000)
    for (let i = 0; i < c2sPayload.length; i++) c2sPayload[i] = (i * 13 + 5) & 0xff
    c2sPayload.set(marker, 1024)

    const s2cPayload = new Uint8Array(140_000)
    for (let i = 0; i < s2cPayload.length; i++) s2cPayload[i] = (i * 29 + 11) & 0xff

    const wireBeforeEmpty = pair.clientToServerWire.length
    await encClient.write(new Uint8Array(0))
    expect(pair.clientToServerWire.length).toBe(wireBeforeEmpty)

    const serverRecvP = collectBytes(encServer, c2sPayload.byteLength)
    const clientRecvP = collectBytes(encClient, s2cPayload.byteLength)

    await Promise.all([encClient.write(c2sPayload), encServer.write(s2cPayload)])
    const [serverGot, clientGot] = await Promise.all([serverRecvP, clientRecvP])

    expect(serverGot).toEqual(c2sPayload)
    expect(clientGot).toEqual(s2cPayload)

    // Verify ciphertext on wire does not contain plaintext marker
    const allWire = concat(...pair.clientToServerWire)
    const wireStr = textDecoder.decode(allWire)
    expect(wireStr).not.toContain('SUPER-SECRET-PLAINTEXT-MARKER-987654321')

    await encClient.close()

    // 2. Full ExecClient RPC roundtrip over EncryptedDuplex
    const rpcPair = createDuplexPair()
    const [rpcClientDuplex, rpcServerDuplex] = await Promise.all([
      createEncryptedDuplex(rpcPair.client, psk),
      acceptEncryptedDuplex(rpcPair.server, psk)
    ])

    const sysInfo: SysInfo = {
      protocol: SEP_PROTOCOL_VERSION,
      version: '0.1.0',
      os: 'darwin',
      arch: 'arm64',
      shell: '/bin/zsh',
      home_dir: '/Users/test',
      temp_dir: '/tmp',
      pid: 42,
      uid: 501,
      max_frame_bytes: SEP_DEFAULT_MAX_FRAME_BYTES,
      capabilities: ['fs', 'exec']
    }

    const decoder = new SepFrameDecoder()
    rpcServerDuplex.onData((chunk) => {
      for (const frame of decoder.push(chunk)) {
        if (frame.kind === SepFrameKind.Req) {
          const meta = decodeJsonMeta<{ method: string; params?: Record<string, unknown> }>(
            frame.meta
          )
          if (meta.method === 'sys.hello') {
            void rpcServerDuplex.write(
              encodeFrame({
                kind: SepFrameKind.ResOk,
                streamId: frame.streamId,
                meta: encodeJsonMeta({ result: sysInfo })
              })
            )
          } else if (meta.method === 'fs.stat') {
            void rpcServerDuplex.write(
              encodeFrame({
                kind: SepFrameKind.ResOk,
                streamId: frame.streamId,
                meta: encodeJsonMeta({
                  result: {
                    exists: true,
                    is_file: false,
                    is_dir: true,
                    size: 0,
                    mtime_ms: 1700000000000
                  }
                })
              })
            )
          }
        }
      }
    })

    const client = new ExecClient(rpcClientDuplex, { heartbeatIntervalMs: 0 })
    const info = await client.connect()
    expect(info).toEqual(sysInfo)
    const st = await client.stat('/tmp')
    expect(st.exists).toBe(true)
    expect(st.is_dir).toBe(true)
    await client.close()
  })

  it('TS-RT-02 1 字节极端分片与随机分片下握手及多记录传输完整无损', async () => {
    const psk = generateExecdPskHex()

    // 1-byte fragmentation on both directions
    {
      const pair = createDuplexPair({
        onClientWrite(chunk, deliver) {
          for (let i = 0; i < chunk.byteLength; i++) {
            deliver(chunk.subarray(i, i + 1))
          }
        },
        onServerWrite(chunk, deliver) {
          for (let i = 0; i < chunk.byteLength; i++) {
            deliver(chunk.subarray(i, i + 1))
          }
        }
      })

      const [encClient, encServer] = await Promise.all([
        createEncryptedDuplex(pair.client, psk),
        acceptEncryptedDuplex(pair.server, psk)
      ])

      const msg = textEncoder.encode('1-byte-chunked-message-'.repeat(200))
      const recvP = collectBytes(encServer, msg.byteLength)
      await encClient.write(msg)
      expect(await recvP).toEqual(msg)
      await encClient.close()
    }

    // Deterministic pseudo-random chunk sizes (1..17 bytes)
    {
      let seed = 0x12345678
      const nextChunkSize = (): number => {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
        return (seed % 17) + 1
      }
      const fragment = (chunk: Uint8Array, deliver: (c: Uint8Array) => void): void => {
        let off = 0
        while (off < chunk.byteLength) {
          const n = Math.min(nextChunkSize(), chunk.byteLength - off)
          deliver(chunk.subarray(off, off + n))
          off += n
        }
      }

      const pair = createDuplexPair({
        onClientWrite: fragment,
        onServerWrite: fragment
      })

      const [encClient, encServer] = await Promise.all([
        createEncryptedDuplex(pair.client, psk),
        acceptEncryptedDuplex(pair.server, psk)
      ])

      const big = new Uint8Array(70_000)
      for (let i = 0; i < big.length; i++) big[i] = i & 0xff
      const recvP = collectBytes(encClient, big.byteLength)
      await encServer.write(big)
      expect(await recvP).toEqual(big)
      await encClient.close()
    }
  })

  it('TS-RT-03 合并帧：服务端 Resp 与首个加密 DATA 记录在同一个 TCP/pipe chunk 中到达客户端', async () => {
    const psk = generateExecdPskHex()

    // Buffer server's Resp and first DATA record, then flush them concatenated in a single chunk
    let heldResp: Uint8Array | null = null

    const pair = createDuplexPair({
      onServerWrite(chunk, deliver) {
        if (!heldResp) {
          heldResp = chunk
          return
        }
        const combined = concat(heldResp, chunk)
        heldResp = null
        deliver(combined)
      }
    })

    const serverHandshakeP = acceptEncryptedDuplex(pair.server, psk)
    const clientHandshakeP = createEncryptedDuplex(pair.client, psk)

    // Server completes handshake right after writing Resp (since client already sent Init)
    const encServer = await serverHandshakeP
    const firstMsg = textEncoder.encode('coalesced-first-data-record!')
    // This write triggers onServerWrite with the encrypted DATA record, which flushes [Resp || DATA] as one chunk
    await encServer.write(firstMsg)

    const encClient = await clientHandshakeP
    const got = await collectBytes(encClient, firstMsg.byteLength)
    expect(got).toEqual(firstMsg)
    await encClient.close()
  })
})

describe('TS-DEF-01: 握手到记录层异步切换间隙回归测试', () => {
  it('TS-DEF-01 acceptEncryptedDuplex 在 await deriveBits 期间收到客户端首个加密 DATA 不丢包', async () => {
    const psk = generateExecdPskHex()
    const pair = createDuplexPair()

    // Delay the server's deriveBits call (2nd deriveBits in this test: client or server)
    // Specifically, intercept deriveBits so the call made AFTER server writes Resp pauses
    // until client has already completed its handshake AND sent an encrypted DATA record.
    let respWritten = false
    let releaseServerDerive!: () => void
    const serverDeriveGate = new Promise<void>((resolve) => {
      releaseServerDerive = resolve
    })

    const origOnServerWrite = pair.server.write.bind(pair.server)
    pair.server.write = async (chunk: Uint8Array) => {
      respWritten = true
      await origOnServerWrite(chunk)
    }

    const origDeriveBits = globalThis.crypto.subtle.deriveBits.bind(globalThis.crypto.subtle)
    let pausedServerDerive = false
    vi.spyOn(globalThis.crypto.subtle, 'deriveBits').mockImplementation(
      async (algorithm, baseKey, length) => {
        // The server calls deriveBits right after inner.write(respMsg).
        // Client calls deriveBits after receiving respMsg, so gate only the first deriveBits
        // seen when respWritten is true (which is the server's call before client's microtask runs).
        if (respWritten && !pausedServerDerive) {
          pausedServerDerive = true
          await serverDeriveGate
        }
        return origDeriveBits(algorithm, baseKey, length)
      }
    )

    const serverP = acceptEncryptedDuplex(pair.server, psk)
    const clientP = createEncryptedDuplex(pair.client, psk)

    // Client completes handshake while server is still paused inside deriveBits!
    const encClient = await clientP
    const earlyMsg = textEncoder.encode('sent-while-server-awaiting-deriveBits')
    await encClient.write(earlyMsg)

    // Verify wire already delivered the encrypted DATA record to server before server finished deriveBits
    expect(pair.clientToServerWire.length).toBeGreaterThanOrEqual(2)

    // Now let server finish deriveBits and transition to record layer
    releaseServerDerive()
    const encServer = await serverP

    const received = await collectBytes(encServer, earlyMsg.byteLength)
    expect(received).toEqual(earlyMsg)
    await encClient.close()
  })
})

describe('TS-SEC: 认证、防篡改、超时与畸形帧 fail-closed', () => {
  it('TS-SEC-01 错误 PSK 拒绝握手并关闭底层传输', async () => {
    const pskA = generateExecdPskHex()
    const pskB = generateExecdPskHex()

    // Client uses pskA, server uses pskB
    const pair = createDuplexPair()
    const [clientRes, serverRes] = await Promise.allSettled([
      createEncryptedDuplex(pair.client, pskA),
      acceptEncryptedDuplex(pair.server, pskB)
    ])

    expect(serverRes.status).toBe('rejected')
    expect((serverRes as PromiseRejectedResult).reason.message).toContain(
      'client PSK authentication failed'
    )
    expect(clientRes.status).toBe('rejected')
    expect(pair.serverClosed).toBe(true)
    expect(pair.clientClosed).toBe(true)
  })

  it('TS-SEC-02 非法 magic、篡改 MAC 与反射攻击均被拒绝', async () => {
    const psk = generateExecdPskHex()

    // 1. Invalid magic -> server rejects
    {
      const pair = createDuplexPair()
      const serverP = acceptEncryptedDuplex(pair.server, psk)
      const badInit = new Uint8Array(SEPC_HANDSHAKE_MSG_LEN)
      badInit.set([0x53, 0x58, 0x53, 0x43, 0x02], 0) // SXSC\x02
      pair.deliverToServer(badInit)
      await expect(serverP).rejects.toThrow('Invalid client encrypted channel magic')
      expect(pair.serverClosed).toBe(true)
    }

    // 2. Invalid magic -> client rejects
    {
      const pair = createDuplexPair({
        onClientWrite(_init, _deliver) {
          const badResp = new Uint8Array(SEPC_HANDSHAKE_MSG_LEN)
          badResp.set(textEncoder.encode('BAD!!'), 0)
          pair.deliverToClient(badResp)
        }
      })
      await expect(createEncryptedDuplex(pair.client, psk)).rejects.toThrow(
        'Invalid server encrypted channel magic'
      )
      expect(pair.clientClosed).toBe(true)
    }

    // 3. Tampered 1 bit in Init MAC -> server rejects
    {
      const pair = createDuplexPair({
        onClientWrite(chunk, deliver) {
          const tampered = new Uint8Array(chunk)
          tampered[SEPC_HANDSHAKE_MSG_LEN - 1] ^= 0x01
          deliver(tampered)
        }
      })
      const [clientRes, serverRes] = await Promise.allSettled([
        createEncryptedDuplex(pair.client, psk),
        acceptEncryptedDuplex(pair.server, psk)
      ])
      expect(serverRes.status).toBe('rejected')
      expect((serverRes as PromiseRejectedResult).reason.message).toContain(
        'client PSK authentication failed'
      )
      expect(clientRes.status).toBe('rejected')
    }

    // 4. Tampered 1 bit in Resp MAC -> client rejects
    {
      const pair = createDuplexPair({
        onServerWrite(chunk, deliver) {
          const tampered = new Uint8Array(chunk)
          tampered[SEPC_HANDSHAKE_MSG_LEN - 1] ^= 0x80
          deliver(tampered)
        }
      })
      const serverP = acceptEncryptedDuplex(pair.server, psk)
      const clientP = createEncryptedDuplex(pair.client, psk)
      await expect(clientP).rejects.toThrow('server PSK authentication failed')
      await serverP
      expect(pair.clientClosed).toBe(true)
    }

    // 5. Reflection attack: echo client's Init back as Resp -> client rejects
    {
      const pair = createDuplexPair({
        onClientWrite(initChunk) {
          pair.deliverToClient(initChunk)
        }
      })
      await expect(createEncryptedDuplex(pair.client, psk)).rejects.toThrow(
        'server PSK authentication failed'
      )
      expect(pair.clientClosed).toBe(true)
    }
  })

  it('TS-SEC-03 握手超时触发 reject 并关闭底层传输', async () => {
    const psk = generateExecdPskHex()

    // Client timeout: wait until Init is written (timeout timer is registered right before inner.write),
    // then advance fake timers.
    {
      vi.useFakeTimers()
      let resolveInitSent!: () => void
      const initSent = new Promise<void>((r) => {
        resolveInitSent = r
      })
      const pair = createDuplexPair({
        onClientWrite() {
          resolveInitSent()
        }
      })
      const p = createEncryptedDuplex(pair.client, psk, { handshakeTimeoutMs: 250 })
      const rejection = expect(p).rejects.toThrow('timed out after 250ms')
      await initSent
      await vi.advanceTimersByTimeAsync(250)
      await rejection
      expect(pair.clientClosed).toBe(true)
      vi.useRealTimers()
    }

    // Server timeout: timer is registered synchronously before awaiting Init
    {
      vi.useFakeTimers()
      const pair = createDuplexPair()
      const p = acceptEncryptedDuplex(pair.server, psk, { handshakeTimeoutMs: 300 })
      const rejection = expect(p).rejects.toThrow('timed out after 300ms')
      await vi.advanceTimersByTimeAsync(300)
      await rejection
      expect(pair.serverClosed).toBe(true)
    }
  })

  it('TS-SEC-04 篡改密文 / Tag / Header / 重放 / 乱序均 fail-closed 且零明文泄漏', async () => {
    const psk = generateExecdPskHex()

    type AttackScenario = {
      name: string
      run: (
        encClient: ByteDuplex,
        encServer: ByteDuplex,
        deliverToServer: (c: Uint8Array) => void,
        capturedRecords: Uint8Array[]
      ) => Promise<void>
    }

    const scenarios: AttackScenario[] = [
      {
        name: 'ciphertext bit flip',
        async run(_c, _s, deliver, recs) {
          const bad = new Uint8Array(recs[0])
          bad[SEPC_RECORD_HEADER_LEN] ^= 0x01
          deliver(bad)
        }
      },
      {
        name: 'GCM tag bit flip',
        async run(_c, _s, deliver, recs) {
          const bad = new Uint8Array(recs[0])
          bad[bad.byteLength - 1] ^= 0x40
          deliver(bad)
        }
      },
      {
        name: 'header rec_type flip (DATA -> CLOSE)',
        async run(_c, _s, deliver, recs) {
          const bad = new Uint8Array(recs[0])
          bad[0] = SEPC_RECORD_TYPE_CLOSE
          deliver(bad)
        }
      },
      {
        name: 'replay record 0',
        async run(_c, _s, deliver, recs) {
          // Deliver R0 once (valid), then replay R0
          deliver(recs[0])
          deliver(recs[0])
        }
      },
      {
        name: 'reorder [R1, R0]',
        async run(_c, _s, deliver, recs) {
          deliver(recs[1])
          deliver(recs[0])
        }
      }
    ]

    for (const scenario of scenarios) {
      let intercepting = false
      const capturedRecords: Uint8Array[] = []
      const pair = createDuplexPair({
        onClientWrite(chunk, deliver) {
          if (intercepting) {
            capturedRecords.push(chunk)
            return
          }
          deliver(chunk)
        }
      })

      const [encClient, encServer] = await Promise.all([
        createEncryptedDuplex(pair.client, psk),
        acceptEncryptedDuplex(pair.server, psk)
      ])

      const receivedPlaintexts: string[] = []
      const closeReasons: Array<string | undefined> = []
      encServer.onData((pt) => receivedPlaintexts.push(textDecoder.decode(pt)))
      encServer.onClose((r) => closeReasons.push(r))

      intercepting = true
      await encClient.write(textEncoder.encode('record-zero-secret'))
      await encClient.write(textEncoder.encode('record-one-secret'))
      expect(capturedRecords).toHaveLength(2)

      await scenario.run(encClient, encServer, pair.deliverToServer, capturedRecords)

      if (scenario.name === 'replay record 0') {
        // First delivery of R0 succeeded; replayed R0 must NOT emit a second plaintext
        expect(receivedPlaintexts, scenario.name).toEqual(['record-zero-secret'])
      } else {
        // Zero tampered/reordered plaintext leaked
        expect(receivedPlaintexts, scenario.name).toEqual([])
      }

      expect(closeReasons, scenario.name).toHaveLength(1)
      expect(closeReasons[0], scenario.name).toContain('AES-256-GCM authentication failed')
      expect(pair.serverClosed, scenario.name).toBe(true)
      await expect(encServer.write(textEncoder.encode('after-fail'))).rejects.toThrow(
        'Encrypted channel is closed'
      )
    }
  })

  it('TS-SEC-05 畸形记录头（ctLen > MAX / ctLen < TAG_LEN / 未知 recType）立即 fail-closed', async () => {
    const psk = generateExecdPskHex()
    const makeHeader = (recType: number, ctLen: number): Uint8Array => {
      const h = new Uint8Array(SEPC_RECORD_HEADER_LEN + 32)
      h[0] = recType
      new DataView(h.buffer).setUint32(1, ctLen, false)
      return h
    }

    const badHeaders: Array<[string, Uint8Array]> = [
      ['ctLen > MAX', makeHeader(SEPC_RECORD_TYPE_DATA, SEPC_MAX_RECORD_CIPHERTEXT + 1)],
      ['ctLen = 0', makeHeader(SEPC_RECORD_TYPE_DATA, 0)],
      ['ctLen = TAG_LEN - 1', makeHeader(SEPC_RECORD_TYPE_DATA, SEPC_TAG_LEN - 1)],
      ['unknown recType = 0x00', makeHeader(0x00, SEPC_TAG_LEN)],
      ['unknown recType = 0x03', makeHeader(0x03, SEPC_TAG_LEN)],
      ['unknown recType = 0xff', makeHeader(0xff, SEPC_TAG_LEN)]
    ]

    for (const [label, frame] of badHeaders) {
      const pair = createDuplexPair()
      const [, encServer] = await Promise.all([
        createEncryptedDuplex(pair.client, psk),
        acceptEncryptedDuplex(pair.server, psk)
      ])

      const closeReasons: Array<string | undefined> = []
      encServer.onClose((r) => closeReasons.push(r))
      pair.deliverToServer(frame)

      expect(closeReasons, label).toHaveLength(1)
      expect(closeReasons[0], label).toContain('Invalid encrypted record header')
      expect(pair.serverClosed, label).toBe(true)
    }
  })
})

describe('TS-CLS: 认证关闭、并发写序列化与握手期断连', () => {
  it('TS-CLS-01 认证 CLOSE 帧、晚注册 onClose、关闭后 write 拒绝、并发 write 序列化与重复 close 幂等', async () => {
    const psk = generateExecdPskHex()

    // 1. Concurrent write() serialization with async inner.write delays
    {
      let writeIndex = 0
      const pair = createDuplexPair({
        async onClientWrite(chunk, deliver) {
          const delay = (writeIndex++ % 3) * 2
          await new Promise((r) => setTimeout(r, delay))
          deliver(chunk)
        }
      })

      const [encClient, encServer] = await Promise.all([
        createEncryptedDuplex(pair.client, psk),
        acceptEncryptedDuplex(pair.server, psk)
      ])

      const messages: Uint8Array[] = []
      let totalBytes = 0
      for (let i = 0; i < 8; i++) {
        const size = i === 3 ? 70_000 : 128 // include one >64 KiB multi-record write
        const buf = new Uint8Array(size)
        buf.fill((i + 1) & 0xff)
        messages.push(buf)
        totalBytes += size
      }

      const recvP = collectBytes(encServer, totalBytes)
      // Fire all writes concurrently without awaiting each one
      await Promise.all(messages.map((m) => encClient.write(m)))

      const got = await recvP
      expect(got).toEqual(concat(...messages))

      // 2. Authenticated CLOSE & double close() idempotency
      const serverCloseReasons: Array<string | undefined> = []
      encServer.onClose((r) => serverCloseReasons.push(r))

      const wireCountBeforeClose = pair.clientToServerWire.length
      await Promise.all([encClient.close(), encClient.close()])

      // Only one CLOSE record should have been written
      expect(pair.clientToServerWire.length).toBe(wireCountBeforeClose + 1)
      const closeWire = pair.clientToServerWire.at(-1)!
      expect(closeWire[0]).toBe(SEPC_RECORD_TYPE_CLOSE)

      expect(serverCloseReasons).toEqual(['Encrypted channel closed by peer'])

      // Late onClose listener still fires via microtask
      const lateReason = await new Promise<string | undefined>((resolve) => {
        encServer.onClose((r) => resolve(r))
      })
      expect(lateReason).toBe('Encrypted channel closed by peer')

      // Post-close write() rejects
      await expect(encClient.write(textEncoder.encode('nope'))).rejects.toThrow(
        'Encrypted channel is closed'
      )
      await expect(encServer.write(textEncoder.encode('nope'))).rejects.toThrow(
        'Encrypted channel is closed'
      )
    }
  })

  it('TS-CLS-02 握手期间底层传输提前关闭，客户端与服务端均 reject', async () => {
    const psk = generateExecdPskHex()

    // Client side premature close
    {
      const pair = createDuplexPair({
        onClientWrite() {
          // Drop Init and close client transport before Resp arrives
          pair.forceCloseClient('reset by peer')
        }
      })
      await expect(createEncryptedDuplex(pair.client, psk)).rejects.toThrow(
        'Encrypted channel closed during handshake: reset by peer'
      )
      expect(SEPC_MAGIC.byteLength).toBe(5)
    }

    // Server side premature close
    {
      const pair = createDuplexPair()
      const serverP = acceptEncryptedDuplex(pair.server, psk)
      pair.forceCloseServer('EOF')
      await expect(serverP).rejects.toThrow('Encrypted channel closed during server handshake: EOF')
    }
  })
})
