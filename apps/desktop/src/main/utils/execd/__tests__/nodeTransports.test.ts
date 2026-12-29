/**
 * `nodeTransports.ts` —— `connectNodeExecdEndpoint` 真实 TCP 与 Unix Domain Socket 建连、握手与错误测试（C-01）。
 */
import net from 'node:net'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  SepFrameDecoder,
  SepFrameKind,
  decodeJsonMeta,
  encodeFrame,
  encodeJsonMeta
} from '@shuvix/exec-client'
import { connectNodeExecdEndpoint } from '../nodeTransports'

const servers: net.Server[] = []
const acceptedSockets = new Set<net.Socket>()
const tempDirs: string[] = []

function createSepHelloServer(opts?: { rejectAuth?: boolean; hang?: boolean }): net.Server {
  const server = net.createServer((socket) => {
    acceptedSockets.add(socket)
    socket.once('close', () => acceptedSockets.delete(socket))
    if (opts?.hang) return
    const decoder = new SepFrameDecoder()
    socket.on('data', (chunk: Buffer) => {
      const frames = decoder.push(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength))
      for (const frame of frames) {
        if (frame.kind !== SepFrameKind.Req) continue
        const req = decodeJsonMeta<{ method: string; params?: Record<string, unknown> }>(frame.meta)
        if (req.method === 'sys.hello') {
          if (opts?.rejectAuth) {
            socket.write(
              encodeFrame({
                kind: SepFrameKind.ResErr,
                streamId: frame.streamId,
                meta: encodeJsonMeta({
                  error: { code: 'AUTH_FAILED', message: 'bad token' }
                })
              })
            )
            continue
          }
          socket.write(
            encodeFrame({
              kind: SepFrameKind.ResOk,
              streamId: frame.streamId,
              meta: encodeJsonMeta({
                result: {
                  protocol: 1,
                  version: '0.1.0-test',
                  os: 'linux',
                  arch: 'x64',
                  shell: '/bin/bash',
                  home_dir: '/home/runner',
                  temp_dir: '/tmp',
                  workspace_root: '/workspace',
                  pid: 1234,
                  max_frame_bytes: 16 * 1024 * 1024,
                  capabilities: ['fs', 'exec', 'pty']
                }
              })
            })
          )
        }
      }
    })
  })
  servers.push(server)
  return server
}

async function listenTcp(server: net.Server): Promise<number> {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve())
  })
  const addr = server.address()
  if (!addr || typeof addr === 'string') throw new Error('Expected TCP address')
  return addr.port
}

async function listenUnix(server: net.Server, sockPath: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(sockPath, () => resolve())
  })
}

afterEach(async () => {
  for (const sock of [...acceptedSockets]) {
    sock.destroy()
  }
  acceptedSockets.clear()
  while (servers.length > 0) {
    const s = servers.pop()!
    await new Promise<void>((resolve) => s.close(() => resolve()))
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('connectNodeExecdEndpoint 真实 TCP / Unix Socket 建连（C-01）', () => {
  it('TCP 建连与 SEP v1 sys.hello 握手成功，并可正常 close 释放连接', async () => {
    const server = createSepHelloServer()
    const port = await listenTcp(server)

    const client = await connectNodeExecdEndpoint(`tcp://127.0.0.1:${port}`, {
      heartbeatIntervalMs: 0
    })
    try {
      expect(client.info?.version).toBe('0.1.0-test')
      expect(client.info?.workspace_root).toBe('/workspace')
      expect(client.isClosed).toBe(false)
    } finally {
      client.close()
    }
    expect(client.isClosed).toBe(true)
  })

  it.skipIf(process.platform === 'win32')(
    'Unix Domain Socket 建连与 SEP v1 sys.hello 握手成功',
    async () => {
      const dir = mkdtempSync(join(tmpdir(), 'shuvix-uds-'))
      tempDirs.push(dir)
      const sockPath = join(dir, 'execd.sock')
      const server = createSepHelloServer()
      await listenUnix(server, sockPath)

      const client = await connectNodeExecdEndpoint(`unix://${sockPath}`, {
        heartbeatIntervalMs: 0
      })
      try {
        expect(client.info?.shell).toBe('/bin/bash')
        expect(client.info?.home_dir).toBe('/home/runner')
      } finally {
        client.close()
      }
    }
  )

  it('TCP 端口未监听或 UDS 路径不存在时以清晰错误失败', async () => {
    // 找一个已释放的本地端口
    const probe = net.createServer()
    const unusedPort = await new Promise<number>((resolve) => {
      probe.listen(0, '127.0.0.1', () => {
        const port = (probe.address() as net.AddressInfo).port
        probe.close(() => resolve(port))
      })
    })

    await expect(
      connectNodeExecdEndpoint(`tcp://127.0.0.1:${unusedPort}`, {
        connectTimeoutMs: 2_000,
        heartbeatIntervalMs: 0
      })
    ).rejects.toThrow(/Failed to connect to shuvix-execd at tcp:\/\/127\.0\.0\.1:/)

    if (process.platform !== 'win32') {
      const missingSock = join(tmpdir(), `shuvix-missing-${Date.now()}.sock`)
      await expect(
        connectNodeExecdEndpoint(`unix://${missingSock}`, {
          connectTimeoutMs: 2_000,
          heartbeatIntervalMs: 0
        })
      ).rejects.toThrow(/Failed to connect to shuvix-execd at unix:\/\//)
    }
  })

  it('SEP 握手返回 AUTH_FAILED 或握手超时时关闭 socket 并抛出错误', async () => {
    const authServer = createSepHelloServer({ rejectAuth: true })
    const authPort = await listenTcp(authServer)
    await expect(
      connectNodeExecdEndpoint(`tcp://127.0.0.1:${authPort}`, {
        authToken: 'wrong-token',
        heartbeatIntervalMs: 0
      })
    ).rejects.toThrow(/bad token|AUTH_FAILED/i)

    const hangServer = createSepHelloServer({ hang: true })
    const hangPort = await listenTcp(hangServer)
    await expect(
      connectNodeExecdEndpoint(`tcp://127.0.0.1:${hangPort}`, {
        handshakeTimeoutMs: 120,
        heartbeatIntervalMs: 0
      })
    ).rejects.toThrow(/timeout|timed out/i)
  })
})
