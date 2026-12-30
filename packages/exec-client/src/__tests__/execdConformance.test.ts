import { execFileSync, spawn, type ChildProcess, type SpawnSyncReturns } from 'node:child_process'
import { spawnSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  truncateSync,
  utimesSync,
  writeFileSync
} from 'node:fs'
import { deflateSync } from 'node:zlib'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ExecClient } from '../client'
import { createExecFileSystemPort } from '../execFileSystemPort'
import {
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

// ─── Cross-platform binary resolution ─────────────────────────────────

type TargetKey =
  | 'darwin-arm64'
  | 'darwin-x64'
  | 'win32-x64'
  | 'win32-arm64'
  | 'linux-x64'
  | 'linux-arm64'

const RUST_TARGET_BY_KEY: Record<TargetKey, string> = {
  'darwin-arm64': 'aarch64-apple-darwin',
  'darwin-x64': 'x86_64-apple-darwin',
  'win32-x64': 'x86_64-pc-windows-msvc',
  'win32-arm64': 'aarch64-pc-windows-msvc',
  'linux-x64': 'x86_64-unknown-linux-musl',
  'linux-arm64': 'aarch64-unknown-linux-musl'
}

function getCurrentTargetKey(): TargetKey {
  const arch = process.arch === 'arm64' ? 'arm64' : 'x64'
  if (process.platform === 'darwin') return arch === 'arm64' ? 'darwin-arm64' : 'darwin-x64'
  if (process.platform === 'win32') return arch === 'arm64' ? 'win32-arm64' : 'win32-x64'
  return arch === 'arm64' ? 'linux-arm64' : 'linux-x64'
}

function resolveExecdBinary(): string | null {
  const fromEnv = process.env.SHUVIX_EXECD_PATH
  if (fromEnv && existsSync(fromEnv)) return fromEnv

  const key = getCurrentTargetKey()
  const binName = key.startsWith('win32-') ? 'shuvix-execd.exe' : 'shuvix-execd'
  const repoRoot = resolve(__dirname, '../../../..')

  const candidates = [
    join(repoRoot, 'apps', 'desktop', 'resources', 'execd', key, binName),
    join(repoRoot, 'crates', 'shuvix-execd', 'target', RUST_TARGET_BY_KEY[key], 'release', binName),
    join(repoRoot, 'crates', 'shuvix-execd', 'target', 'release', binName)
  ]
  for (const c of candidates) {
    if (existsSync(c)) return c
  }
  return null
}

const EXECD_BIN = resolveExecdBinary()
const IS_UNIX = process.platform !== 'win32'

// ─── Node ByteDuplex test transports ──────────────────────────────────

function createChildStdioDuplex(
  child: ChildProcess,
  opts?: {
    onRawStdout?: (chunk: Uint8Array) => void
    onStderr?: (line: string) => void
    killOnClose?: boolean
  }
): ByteDuplex {
  const dataListeners = new Set<(chunk: Uint8Array) => void>()
  const closeListeners = new Set<(reason?: string) => void>()
  let closed = false

  const notifyClose = (reason?: string): void => {
    if (closed) return
    closed = true
    for (const fn of closeListeners) {
      try {
        fn(reason)
      } catch {
        // ignore
      }
    }
    closeListeners.clear()
    dataListeners.clear()
  }

  child.stdout?.on('data', (chunk: Buffer) => {
    const view = new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength)
    opts?.onRawStdout?.(view)
    for (const fn of dataListeners) {
      fn(view)
    }
  })

  if (opts?.onStderr) {
    child.stderr?.setEncoding('utf8')
    child.stderr?.on('data', (chunk: string) => {
      for (const line of chunk.split(/\r?\n/)) {
        const trimmed = line.trim()
        if (trimmed) opts.onStderr?.(trimmed)
      }
    })
  } else {
    child.stderr?.resume()
  }

  child.stdin?.on('error', () => notifyClose('stdin error'))
  child.stdout?.on('end', () => notifyClose('stdout ended'))
  child.once('exit', (code, signal) => notifyClose(`exit code=${code} signal=${signal}`))
  child.once('error', (err) => notifyClose(err.message))

  return {
    write(chunk: Uint8Array) {
      if (closed || !child.stdin || child.stdin.destroyed) return
      child.stdin.write(Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength))
    },
    onData(listener) {
      dataListeners.add(listener)
      return () => {
        dataListeners.delete(listener)
      }
    },
    onClose(listener) {
      if (closed) {
        queueMicrotask(() => listener('already closed'))
        return () => {}
      }
      closeListeners.add(listener)
      return () => {
        closeListeners.delete(listener)
      }
    },
    close() {
      notifyClose('client closed')
      try {
        child.stdin?.end()
      } catch {
        // ignore
      }
      if (opts?.killOnClose !== false) {
        try {
          if (!child.killed && child.exitCode === null) {
            child.kill('SIGTERM')
          }
        } catch {
          // ignore
        }
      }
    }
  }
}

function createSocketDuplex(socket: net.Socket): ByteDuplex {
  const dataListeners = new Set<(chunk: Uint8Array) => void>()
  const closeListeners = new Set<(reason?: string) => void>()
  let closed = false

  const notifyClose = (reason?: string): void => {
    if (closed) return
    closed = true
    for (const fn of closeListeners) {
      try {
        fn(reason)
      } catch {
        // ignore
      }
    }
    closeListeners.clear()
    dataListeners.clear()
  }

  socket.setNoDelay(true)
  socket.on('data', (chunk: Buffer) => {
    const view = new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength)
    for (const fn of dataListeners) {
      fn(view)
    }
  })
  socket.once('close', () => notifyClose('socket closed'))
  socket.once('error', (err) => notifyClose(err.message))

  return {
    write(chunk: Uint8Array) {
      if (closed || socket.destroyed) return
      socket.write(Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength))
    },
    onData(listener) {
      dataListeners.add(listener)
      return () => {
        dataListeners.delete(listener)
      }
    },
    onClose(listener) {
      if (closed) {
        queueMicrotask(() => listener('already closed'))
        return () => {}
      }
      closeListeners.add(listener)
      return () => {
        closeListeners.delete(listener)
      }
    },
    close() {
      notifyClose('client closed')
      socket.destroy()
    }
  }
}

// ─── Test resource lifecycle tracking ─────────────────────────────────

const trackedChildren = new Set<ChildProcess>()
const trackedClients = new Set<ExecClient>()
const trackedSockets = new Set<net.Socket>()
const trackedTempDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'shuvix-execd-test-'))
  trackedTempDirs.push(dir)
  return dir
}

function spawnExecd(args: string[], env?: NodeJS.ProcessEnv): ChildProcess {
  if (!EXECD_BIN) throw new Error('shuvix-execd binary not found')
  const child = spawn(EXECD_BIN, args, {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: env ?? process.env
  })
  trackedChildren.add(child)
  child.once('exit', () => {
    trackedChildren.delete(child)
  })
  return child
}

async function startStdioClient(opts?: {
  args?: string[]
  env?: NodeJS.ProcessEnv
  clientOptions?: ConstructorParameters<typeof ExecClient>[1]
  onRawStdout?: (chunk: Uint8Array) => void
  killOnClose?: boolean
}): Promise<{ client: ExecClient; child: ChildProcess; duplex: ByteDuplex }> {
  const child = spawnExecd(opts?.args ?? ['--stdio'], opts?.env)
  const duplex = createChildStdioDuplex(child, {
    onRawStdout: opts?.onRawStdout,
    killOnClose: opts?.killOnClose
  })
  const client = new ExecClient(duplex, {
    heartbeatIntervalMs: 0,
    ...opts?.clientOptions
  })
  trackedClients.add(client)
  await client.connect()
  return { client, child, duplex }
}

async function getFreePort(): Promise<number> {
  return await new Promise<number>((resolvePort, reject) => {
    const srv = net.createServer()
    srv.once('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address()
      if (!addr || typeof addr === 'string') {
        srv.close()
        reject(new Error('Failed to get ephemeral port'))
        return
      }
      const { port } = addr
      srv.close((err) => (err ? reject(err) : resolvePort(port)))
    })
  })
}

async function startTcpDaemon(opts?: {
  authToken?: string
}): Promise<{ child: ChildProcess; port: number }> {
  const port = await getFreePort()
  const args = ['--listen', `tcp://127.0.0.1:${port}`]
  const env: NodeJS.ProcessEnv = { ...process.env }
  if (opts?.authToken !== undefined) {
    args.push('--auth-token-env', 'TEST_TOKEN')
    env.TEST_TOKEN = opts.authToken
  }
  const child = spawnExecd(args, env)
  child.stderr?.resume()

  await new Promise<void>((resolveReady, reject) => {
    let buf = ''
    const timer = setTimeout(() => reject(new Error('Timed out waiting for EXECD_READY')), 5000)
    const onData = (chunk: Buffer): void => {
      buf += chunk.toString('utf8')
      if (buf.includes('EXECD_READY')) {
        clearTimeout(timer)
        child.stdout?.off('data', onData)
        resolveReady()
      }
    }
    child.stdout?.on('data', onData)
    child.once('exit', (code) => {
      clearTimeout(timer)
      reject(new Error(`shuvix-execd exited early with code ${code}`))
    })
  })

  return { child, port }
}

async function connectTcpSocket(port: number): Promise<net.Socket> {
  return await new Promise<net.Socket>((resolveSock, reject) => {
    const sock = net.createConnection({ host: '127.0.0.1', port }, () => {
      trackedSockets.add(sock)
      sock.once('close', () => trackedSockets.delete(sock))
      resolveSock(sock)
    })
    sock.once('error', reject)
  })
}

async function readSingleRawFrame(child: ChildProcess, timeoutMs = 5000): Promise<SepFrame> {
  return await new Promise<SepFrame>((resolveFrame, reject) => {
    const decoder = new SepFrameDecoder()
    const timer = setTimeout(
      () => reject(new Error('Timed out waiting for raw SEP frame')),
      timeoutMs
    )
    const onData = (chunk: Buffer): void => {
      try {
        const frames = decoder.push(
          new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength)
        )
        if (frames.length > 0) {
          clearTimeout(timer)
          child.stdout?.off('data', onData)
          resolveFrame(frames[0])
        }
      } catch (err) {
        clearTimeout(timer)
        child.stdout?.off('data', onData)
        reject(err)
      }
    }
    child.stdout?.on('data', onData)
    child.once('exit', (code) => {
      clearTimeout(timer)
      reject(new Error(`child exited before frame (code=${code})`))
    })
  })
}

async function waitForExit(child: ChildProcess, timeoutMs = 5000): Promise<number | null> {
  if (child.exitCode !== null) return child.exitCode
  return await new Promise<number | null>((resolveExit, reject) => {
    const timer = setTimeout(
      () => reject(new Error('Timed out waiting for process exit')),
      timeoutMs
    )
    child.once('exit', (code) => {
      clearTimeout(timer)
      resolveExit(code)
    })
  })
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM'
  }
}

async function waitForPidDead(pid: number, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return
    await new Promise((r) => setTimeout(r, 30))
  }
  throw new Error(`PID ${pid} is still alive after ${timeoutMs}ms`)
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

async function collectStream(iterable: AsyncIterable<Uint8Array>): Promise<Uint8Array> {
  const chunks: Uint8Array[] = []
  let total = 0
  for await (const c of iterable) {
    chunks.push(c)
    total += c.byteLength
  }
  const out = new Uint8Array(total)
  let off = 0
  for (const c of chunks) {
    out.set(c, off)
    off += c.byteLength
  }
  return out
}

afterEach(async () => {
  for (const client of [...trackedClients]) {
    trackedClients.delete(client)
    try {
      await client.close()
    } catch {
      // ignore
    }
  }
  for (const sock of [...trackedSockets]) {
    trackedSockets.delete(sock)
    try {
      sock.destroy()
    } catch {
      // ignore
    }
  }
  for (const child of [...trackedChildren]) {
    trackedChildren.delete(child)
    try {
      child.kill('SIGKILL')
    } catch {
      // ignore
    }
  }
  while (trackedTempDirs.length > 0) {
    const dir = trackedTempDirs.pop()!
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      // ignore
    }
  }
})

describe.skipIf(!EXECD_BIN)('shuvix-execd 协议一致性与端到端集成测试', () => {
  // ─── BIN-01 ~ BIN-07 ────────────────────────────────────────────────

  describe('BIN: 进程启动、握手、鉴权与生命周期', () => {
    it('BIN-01 sys.hello 返回完整元信息与 capabilities，且 stdout 零非 SEP 杂音', async () => {
      const firstBytes: number[] = []
      const { client, child } = await startStdioClient({
        onRawStdout: (chunk) => {
          if (firstBytes.length < 6) {
            for (const b of chunk) {
              if (firstBytes.length < 6) firstBytes.push(b)
            }
          }
        }
      })

      // stdout 首个字节起即为合法 SEP 帧（4 字节长度 + 'S' 'X' magic）
      expect(firstBytes.slice(4, 6)).toEqual([0x53, 0x58])

      const info = client.info!
      expect(info.protocol).toBe(1)
      expect(info.version).toMatch(/^\d+\.\d+\.\d+/)
      expect(info.os).toBe(process.platform === 'darwin' ? 'darwin' : process.platform)
      expect(info.arch).toBe(process.arch === 'arm64' ? 'arm64' : 'x64')
      expect(info.shell.length).toBeGreaterThan(0)
      expect(info.home_dir.length).toBeGreaterThan(0)
      expect(info.temp_dir.length).toBeGreaterThan(0)
      expect(info.pid).toBe(child.pid)
      if (IS_UNIX) {
        expect(typeof info.uid).toBe('number')
      }
      expect(info.max_frame_bytes).toBeGreaterThanOrEqual(64 * 1024)
      expect(info.capabilities).toEqual(
        expect.arrayContaining(['fs', 'grep', 'list_files', 'exec', 'pty'])
      )
    })

    it('BIN-02 未完成 sys.hello 握手直接发 fs.stat 返回 AUTH_FAILED 并断开', async () => {
      const child = spawnExecd(['--stdio'])
      const duplex = createChildStdioDuplex(child)
      const client = new ExecClient(duplex, { heartbeatIntervalMs: 0 })
      trackedClients.add(client)

      await expectRejectsSepError(client.stat('/tmp'), 'AUTH_FAILED')
      const exitCode = await waitForExit(child)
      expect(exitCode).toBe(0)
    })

    it('BIN-03 不兼容协议版本报 EINVAL；max_frame_bytes clamp 到 [64KiB, 64MiB]', async () => {
      // 1. 不兼容协议版本
      {
        const child = spawnExecd(['--stdio'])
        const badHello = encodeFrame({
          kind: SepFrameKind.Req,
          streamId: 1,
          meta: encodeJsonMeta({
            method: 'sys.hello',
            params: { protocol_min: 99, protocol_max: 100 }
          })
        })
        child.stdin!.write(Buffer.from(badHello))
        const frame = await readSingleRawFrame(child)
        expect(frame.kind).toBe(SepFrameKind.ResErr)
        const meta = decodeJsonMeta<{ error: { code: string } }>(frame.meta)
        expect(meta.error.code).toBe('EINVAL')
        child.stdin!.end()
        await waitForExit(child)
      }

      // 2. max_frame_bytes 下界 clamp 到 64 KiB
      {
        const { client } = await startStdioClient({
          clientOptions: { maxFrameBytes: 1024 }
        })
        expect(client.info!.max_frame_bytes).toBe(64 * 1024)
      }

      // 3. max_frame_bytes 上界 clamp 到 64 MiB
      {
        const { client } = await startStdioClient({
          clientOptions: { maxFrameBytes: 256 * 1024 * 1024 }
        })
        expect(client.info!.max_frame_bytes).toBe(64 * 1024 * 1024)
      }
    })

    it('BIN-04 --listen TCP 模式输出 EXECD_READY，拒错/缺/不同长度 token，正确 token 可执行 RPC', async () => {
      const secret = 'shuvix-secret-token-42'
      const { port } = await startTcpDaemon({ authToken: secret })
      const tmp = makeTempDir()

      // 1. 缺 token
      {
        const sock = await connectTcpSocket(port)
        const client = new ExecClient(createSocketDuplex(sock), { heartbeatIntervalMs: 0 })
        trackedClients.add(client)
        await expectRejectsSepError(client.connect(), 'AUTH_FAILED')
      }

      // 2. 同长度错 token
      {
        const sock = await connectTcpSocket(port)
        const client = new ExecClient(createSocketDuplex(sock), {
          authToken: 'shuvix-secret-token-99',
          heartbeatIntervalMs: 0
        })
        trackedClients.add(client)
        await expectRejectsSepError(client.connect(), 'AUTH_FAILED')
      }

      // 3. 不同长度 token
      {
        const sock = await connectTcpSocket(port)
        const client = new ExecClient(createSocketDuplex(sock), {
          authToken: 'short',
          heartbeatIntervalMs: 0
        })
        trackedClients.add(client)
        await expectRejectsSepError(client.connect(), 'AUTH_FAILED')
      }

      // 4. 正确 token 通过并可执行 RPC
      {
        const sock = await connectTcpSocket(port)
        const client = new ExecClient(createSocketDuplex(sock), {
          authToken: secret,
          heartbeatIntervalMs: 0
        })
        trackedClients.add(client)
        const info = await client.connect()
        expect(info.protocol).toBe(1)
        const stat = await client.stat(tmp)
        expect(stat.exists).toBe(true)
        expect(stat.is_dir).toBe(true)
      }
    })

    it('BIN-05 TCP 模式空连 5 秒未完成 sys.hello 握手被服务端主动断开', async () => {
      const { port } = await startTcpDaemon()
      const start = Date.now()
      const sock = await connectTcpSocket(port)

      await new Promise<void>((resolveClosed, reject) => {
        const timer = setTimeout(
          () => reject(new Error('TCP connection was not closed by timeout')),
          10_000
        )
        sock.once('close', () => {
          clearTimeout(timer)
          resolveClosed()
        })
      })

      const elapsed = Date.now() - start
      expect(elapsed).toBeGreaterThanOrEqual(4000)
      expect(elapsed).toBeLessThan(9500)
    }, 15_000)

    it('BIN-06 sys.shutdown(true) 返回 ok、进程 exit 0 并清理子进程与 PTY', async () => {
      const tmp = makeTempDir()
      const { client, child } = await startStdioClient({ killOnClose: false })

      const proc = await client.execSpawn({
        argv: [process.execPath, '-e', 'setTimeout(() => {}, 60000)'],
        cwd: tmp
      })
      expect(isPidAlive(proc.pid)).toBe(true)

      let ptyPid: number | undefined
      if (IS_UNIX) {
        const pty = await client.ptyOpen({
          argv: ['/bin/sh', '-c', 'sleep 60'],
          cwd: tmp,
          cols: 80,
          rows: 24
        })
        ptyPid = pty.pid
        expect(isPidAlive(ptyPid)).toBe(true)
      }

      await client.shutdown(true)
      const exitCode = await waitForExit(child)
      expect(exitCode).toBe(0)

      await waitForPidDead(proc.pid)
      if (ptyPid !== undefined) {
        await waitForPidDead(ptyPid)
      }
    })

    it('BIN-07 --version 退出 0、未知参数写 stderr 并退出 2、未知方法返回 UNSUPPORTED', async () => {
      const ver: SpawnSyncReturns<string> = spawnSync(EXECD_BIN!, ['--version'], {
        encoding: 'utf8'
      })
      expect(ver.status).toBe(0)
      expect(ver.stdout).toContain('shuvix-execd')

      const badArg = spawnSync(EXECD_BIN!, ['--totally-unknown-flag'], { encoding: 'utf8' })
      expect(badArg.status).toBe(2)
      expect(badArg.stderr.length).toBeGreaterThan(0)

      // 未知 SEP 方法返回 UNSUPPORTED
      const child = spawnExecd(['--stdio'])
      const helloWire = encodeFrame({
        kind: SepFrameKind.Req,
        streamId: 1,
        meta: encodeJsonMeta({
          method: 'sys.hello',
          params: { protocol_min: 1, protocol_max: 1 }
        })
      })
      child.stdin!.write(Buffer.from(helloWire))
      const helloResp = await readSingleRawFrame(child)
      expect(helloResp.kind).toBe(SepFrameKind.ResOk)

      const unknownWire = encodeFrame({
        kind: SepFrameKind.Req,
        streamId: 2,
        meta: encodeJsonMeta({ method: 'no.such.method', params: {} })
      })
      child.stdin!.write(Buffer.from(unknownWire))
      const errResp = await readSingleRawFrame(child)
      expect(errResp.kind).toBe(SepFrameKind.ResErr)
      expect(decodeJsonMeta<{ error: { code: string } }>(errResp.meta).error.code).toBe(
        'UNSUPPORTED'
      )
      child.stdin!.end()
      await waitForExit(child)
    })
  })

  // ─── FS-01 ~ FS-13 ──────────────────────────────────────────────────

  describe('FS: 文件系统与检索协议一致性', () => {
    it('FS-01 fs.stat 文件、目录、不存在、符号链接（follow true/false）与悬空链接', async () => {
      const tmp = makeTempDir()
      const filePath = join(tmp, 'file.txt')
      const dirPath = join(tmp, 'subdir')
      writeFileSync(filePath, 'hello')
      mkdirSync(dirPath)

      const { client } = await startStdioClient()

      const fStat = await client.stat(filePath)
      expect(fStat.exists).toBe(true)
      expect(fStat.is_file).toBe(true)
      expect(fStat.is_dir).toBe(false)
      expect(fStat.is_symlink).toBe(false)
      expect(fStat.size).toBe(5)
      expect(fStat.mtime_ms).toBeGreaterThan(0)

      const dStat = await client.stat(dirPath)
      expect(dStat.exists).toBe(true)
      expect(dStat.is_file).toBe(false)
      expect(dStat.is_dir).toBe(true)

      const missingStat = await client.stat(join(tmp, 'missing'))
      expect(missingStat).toEqual({ exists: false })

      if (IS_UNIX) {
        const linkPath = join(tmp, 'link.txt')
        const danglingPath = join(tmp, 'dangling.txt')
        symlinkSync(filePath, linkPath)
        symlinkSync(join(tmp, 'does-not-exist'), danglingPath)

        const followLink = await client.stat(linkPath, true)
        expect(followLink.exists).toBe(true)
        expect(followLink.is_file).toBe(true)
        expect(followLink.is_symlink).toBe(false)

        const noFollowLink = await client.stat(linkPath, false)
        expect(noFollowLink.exists).toBe(true)
        expect(noFollowLink.is_symlink).toBe(true)

        const followDangling = await client.stat(danglingPath, true)
        expect(followDangling.exists).toBe(false)

        const noFollowDangling = await client.stat(danglingPath, false)
        expect(noFollowDangling.exists).toBe(true)
        expect(noFollowDangling.is_symlink).toBe(true)
      }
    })

    it('FS-02 fs.read_link 普通文件/不存在/中间目录链接/相对/绝对/多跳/多跳悬空/符号链接父目录内相对链接', async () => {
      const tmp = makeTempDir()
      const realTmp = realpathSync(tmp)
      const plain = join(tmp, 'plain.txt')
      writeFileSync(plain, 'ok')

      const { client } = await startStdioClient()

      // 普通文件与不存在路径
      expect(await client.readLink(plain)).toEqual({ is_symlink: false })
      expect(await client.readLink(join(tmp, 'nonexistent'))).toEqual({ is_symlink: false })

      if (IS_UNIX) {
        // 中间目录是链接但末段是普通文件 -> is_symlink: false
        const realSub = join(tmp, 'real-sub')
        mkdirSync(realSub)
        writeFileSync(join(realSub, 'inside.txt'), 'hi')
        const dirLink = join(tmp, 'dir-link')
        symlinkSync(realSub, dirLink)
        expect(await client.readLink(join(dirLink, 'inside.txt'))).toEqual({ is_symlink: false })

        // 相对链接
        const relLink = join(tmp, 'rel-link')
        symlinkSync('plain.txt', relLink)
        expect(await client.readLink(relLink)).toEqual({
          is_symlink: true,
          target: 'plain.txt',
          resolved: join(realTmp, 'plain.txt')
        })

        // 绝对链接
        const absLink = join(tmp, 'abs-link')
        symlinkSync(plain, absLink)
        expect(await client.readLink(absLink)).toEqual({
          is_symlink: true,
          target: plain,
          resolved: join(realTmp, 'plain.txt')
        })

        // 多跳链：hop1 -> hop2 -> plain.txt
        const hop2 = join(tmp, 'hop2')
        const hop1 = join(tmp, 'hop1')
        symlinkSync('plain.txt', hop2)
        symlinkSync('hop2', hop1)
        expect(await client.readLink(hop1)).toEqual({
          is_symlink: true,
          target: 'hop2',
          resolved: join(realTmp, 'plain.txt')
        })

        // 多跳悬空链：dhop1 -> dhop2 -> missing-leaf.txt
        const dhop2 = join(tmp, 'dhop2')
        const dhop1 = join(tmp, 'dhop1')
        symlinkSync('missing-leaf.txt', dhop2)
        symlinkSync('dhop2', dhop1)
        expect(await client.readLink(dhop1)).toEqual({
          is_symlink: true,
          target: 'dhop2',
          resolved: join(realTmp, 'missing-leaf.txt')
        })

        // 符号链接父目录内的 ../ 相对链接：应基于物理父目录解析
        // nested/target.txt 为目标；nested/deep/parent-rel -> ../target.txt
        // 通过 <tmp>/deep-link -> nested/deep 访问 <tmp>/deep-link/parent-rel
        const nested = join(tmp, 'nested')
        const deep = join(nested, 'deep')
        mkdirSync(deep, { recursive: true })
        writeFileSync(join(nested, 'target.txt'), 'physical-parent-target')
        symlinkSync('../target.txt', join(deep, 'parent-rel'))
        const deepLink = join(tmp, 'deep-link')
        symlinkSync(deep, deepLink)

        expect(await client.readLink(join(deepLink, 'parent-rel'))).toEqual({
          is_symlink: true,
          target: '../target.txt',
          resolved: join(realTmp, 'nested', 'target.txt')
        })
      }
    })

    it('FS-03 fs.realpath 严格模式（不存在报 ENOENT）与 loose 模式（穿透链接祖先 + 拼回不存在尾部）', async () => {
      const tmp = makeTempDir()
      const realTmp = realpathSync(tmp)
      const realDir = join(tmp, 'actual-dir')
      mkdirSync(realDir)

      const { client } = await startStdioClient()

      await expectRejectsSepError(client.realpath(join(tmp, 'no-such'), false), 'ENOENT')

      if (IS_UNIX) {
        const dirLink = join(tmp, 'sym-dir')
        symlinkSync(realDir, dirLink)

        expect(await client.realpath(dirLink, false)).toBe(join(realTmp, 'actual-dir'))
        expect(await client.realpath(join(dirLink, 'future', 'leaf.txt'), true)).toBe(
          join(realTmp, 'actual-dir', 'future', 'leaf.txt')
        )
      }
    })

    it('FS-04 fs.write_bytes & fs.read_bytes 全二进制、offset/length/eof、create_dirs、atomic、append 与错误码', async () => {
      const tmp = makeTempDir()
      const { client } = await startStdioClient()

      // 全 256 字节值（含 0x00 / 0xFF）
      const allBytes = new Uint8Array(256)
      for (let i = 0; i < 256; i++) allBytes[i] = i

      const nestedFile = join(tmp, 'a', 'b', 'bin.dat')
      const writeRes = await client.writeBytes(nestedFile, allBytes, { createDirs: true })
      expect(writeRes.bytes_written).toBe(256)
      expect(writeRes.mtime_ms).toBeGreaterThan(0)

      // offset / length / eof
      const part1 = await client.readBytes(nestedFile, 0, 100)
      expect(part1.bytes_read).toBe(100)
      expect(part1.total_size).toBe(256)
      expect(part1.eof).toBe(false)
      expect(Array.from(part1.data)).toEqual(Array.from(allBytes.slice(0, 100)))

      const part2 = await client.readBytes(nestedFile, 100, 300)
      expect(part2.bytes_read).toBe(156)
      expect(part2.eof).toBe(true)
      expect(Array.from(part2.data)).toEqual(Array.from(allBytes.slice(100)))

      const pastEof = await client.readBytes(nestedFile, 999, 10)
      expect(pastEof.bytes_read).toBe(0)
      expect(pastEof.eof).toBe(true)
      expect(pastEof.data.byteLength).toBe(0)

      // createDirs: false 缺父目录报 ENOENT
      await expectRejectsSepError(
        client.writeBytes(join(tmp, 'no-parent', 'x.bin'), new Uint8Array([1]), {
          createDirs: false
        }),
        'ENOENT'
      )

      // atomic 写入不残留临时文件
      const atomicDir = join(tmp, 'atomic-dir')
      mkdirSync(atomicDir)
      const atomicFile = join(atomicDir, 'target.txt')
      await client.writeBytes(atomicFile, textEncoder.encode('atomic-v1'), { atomic: true })
      await client.writeBytes(atomicFile, textEncoder.encode('atomic-v2'), { atomic: true })
      expect(readFileSync(atomicFile, 'utf8')).toBe('atomic-v2')
      expect(readdirSync(atomicDir)).toEqual(['target.txt'])

      // append 模式
      await client.writeBytes(atomicFile, textEncoder.encode('+appended'), { append: true })
      expect(readFileSync(atomicFile, 'utf8')).toBe('atomic-v2+appended')

      // 读目录报 EISDIR、读不存在报 ENOENT
      await expectRejectsSepError(client.readBytes(atomicDir, 0, 16), 'EISDIR')
      await expectRejectsSepError(client.readBytes(join(tmp, 'missing.bin'), 0, 16), 'ENOENT')
    })

    it('FS-05 fs.read_bytes 协商小 max_frame_bytes（64KiB）时请求大 length 不触发帧超限崩溃', async () => {
      const tmp = makeTempDir()
      const filePath = join(tmp, '128k.bin')
      const content = new Uint8Array(128 * 1024)
      for (let i = 0; i < content.byteLength; i++) content[i] = i & 0xff
      writeFileSync(filePath, content)

      const { client } = await startStdioClient({
        clientOptions: { maxFrameBytes: 64 * 1024 }
      })
      expect(client.info!.max_frame_bytes).toBe(64 * 1024)

      const res = await client.readBytes(filePath, 0, 128 * 1024)
      expect(res.total_size).toBe(128 * 1024)
      expect(res.bytes_read).toBeGreaterThan(0)
      expect(res.bytes_read).toBeLessThanOrEqual(64 * 1024 - 512)
      expect(res.eof).toBe(false)
      expect(Array.from(res.data.slice(0, 64))).toEqual(Array.from(content.slice(0, 64)))

      // 连接未崩溃，后续 RPC 正常
      expect((await client.stat(filePath)).exists).toBe(true)
    })

    it('FS-06 fs.read_stream 小文件、空文件、offset/max_bytes/chunk_size、>1MiB 大文件与错误码', async () => {
      const tmp = makeTempDir()
      const smallPath = join(tmp, 'small.txt')
      const emptyPath = join(tmp, 'empty.txt')
      const bigPath = join(tmp, 'big.bin')
      writeFileSync(smallPath, '0123456789abcdef')
      writeFileSync(emptyPath, '')

      const bigLen = 1024 * 1024 + 12345
      const bigBuf = new Uint8Array(bigLen)
      for (let i = 0; i < bigLen; i++) bigBuf[i] = (i * 31 + 7) & 0xff
      writeFileSync(bigPath, bigBuf)

      const { client } = await startStdioClient()

      // 小文件
      expect(textDecoder.decode(await collectStream(client.readStream(smallPath)))).toBe(
        '0123456789abcdef'
      )

      // 空文件
      expect((await collectStream(client.readStream(emptyPath))).byteLength).toBe(0)

      // offset / maxBytes / chunkSize
      const sliced = await collectStream(
        client.readStream(smallPath, { offset: 4, maxBytes: 6, chunkSize: 4096 })
      )
      expect(textDecoder.decode(sliced)).toBe('456789')

      // > 1 MiB 大文件（跨多个 256 KiB credit 窗口）逐字节一致
      const streamedBig = await collectStream(client.readStream(bigPath, { chunkSize: 32 * 1024 }))
      expect(streamedBig.byteLength).toBe(bigLen)
      expect(Buffer.compare(Buffer.from(streamedBig), Buffer.from(bigBuf))).toBe(0)

      // 读目录报 EISDIR，不存在报 ENOENT
      await expectRejectsSepError(collectStream(client.readStream(tmp)), 'EISDIR')
      await expectRejectsSepError(collectStream(client.readStream(join(tmp, 'nope'))), 'ENOENT')
    })

    it('FS-07 fs.read_stream 背压隔离：大流暂停消费耗尽 credit 后同连接并发 fs.stat 不阻塞，恢复后流完整结束', async () => {
      const tmp = makeTempDir()
      const bigPath = join(tmp, 'backpressure.bin')
      const totalLen = 1024 * 1024
      const expected = new Uint8Array(totalLen)
      for (let i = 0; i < totalLen; i++) expected[i] = i & 0xff
      writeFileSync(bigPath, expected)

      const { client } = await startStdioClient()

      const stream = client.readStream(bigPath, { chunkSize: 32 * 1024 })
      const it = stream[Symbol.asyncIterator]()

      // 只拉第 1 块后暂停，让服务端把 256 KiB 初始 credit 全部发完并阻塞在 CreditGate
      const first = await it.next()
      expect(first.done).toBe(false)
      await new Promise((r) => setTimeout(r, 80))

      // 同连接并发 fs.stat 不应被暂停的大流阻塞
      const stats = await Promise.all([
        client.stat(bigPath),
        client.stat(tmp),
        client.stat(join(tmp, 'absent'))
      ])
      expect(stats[0].size).toBe(totalLen)
      expect(stats[1].is_dir).toBe(true)
      expect(stats[2].exists).toBe(false)

      // 恢复消费直至结束
      const chunks: Uint8Array[] = [first.value]
      let receivedLen = first.value.byteLength
      for (;;) {
        const next = await it.next()
        if (next.done) break
        chunks.push(next.value)
        receivedLen += next.value.byteLength
      }
      expect(receivedLen).toBe(totalLen)
      const full = new Uint8Array(receivedLen)
      let off = 0
      for (const c of chunks) {
        full.set(c, off)
        off += c.byteLength
      }
      expect(Buffer.compare(Buffer.from(full), Buffer.from(expected))).toBe(0)
    })

    it('FS-08 fs.read_stream 中途 AbortSignal 取消返回 CANCELLED，连接后续仍可用', async () => {
      const tmp = makeTempDir()
      const hugePath = join(tmp, 'cancel-stream.bin')
      writeFileSync(hugePath, new Uint8Array(4 * 1024 * 1024))

      const { client } = await startStdioClient()
      const ac = new AbortController()
      const stream = client.readStream(hugePath, { chunkSize: 16 * 1024, signal: ac.signal })

      let chunksRead = 0
      await expectRejectsSepError(
        (async () => {
          for await (const _chunk of stream) {
            chunksRead += 1
            if (chunksRead === 1) {
              ac.abort()
            }
          }
        })(),
        'CANCELLED'
      )
      expect(chunksRead).toBeGreaterThanOrEqual(1)

      // 连接后续仍可正常执行 RPC
      expect((await client.stat(hugePath)).exists).toBe(true)
    })

    it('FS-09 fs.readdir 列项（含文件/目录/符号链接）、空目录、对文件 ENOTDIR、不存在 ENOENT', async () => {
      const tmp = makeTempDir()
      const emptyDir = join(tmp, 'empty')
      const subDir = join(tmp, 'sub')
      const file = join(tmp, 'a.txt')
      mkdirSync(emptyDir)
      mkdirSync(subDir)
      writeFileSync(file, 'hello')
      if (IS_UNIX) {
        symlinkSync(file, join(tmp, 'link-file'))
        symlinkSync(subDir, join(tmp, 'link-dir'))
        symlinkSync(join(tmp, 'missing'), join(tmp, 'link-broken'))
      }

      const { client } = await startStdioClient()

      const entries = await client.readdir(tmp)
      const byName = new Map(entries.map((e) => [e.name, e]))
      expect(byName.get('a.txt')).toEqual({
        name: 'a.txt',
        is_dir: false,
        is_file: true,
        is_symlink: false
      })
      expect(byName.get('sub')).toEqual({
        name: 'sub',
        is_dir: true,
        is_file: false,
        is_symlink: false
      })
      if (IS_UNIX) {
        expect(byName.get('link-file')).toEqual({
          name: 'link-file',
          is_dir: false,
          is_file: true,
          is_symlink: true
        })
        expect(byName.get('link-dir')).toEqual({
          name: 'link-dir',
          is_dir: true,
          is_file: false,
          is_symlink: true
        })
        expect(byName.get('link-broken')).toEqual({
          name: 'link-broken',
          is_dir: false,
          is_file: false,
          is_symlink: true
        })
      }

      expect(await client.readdir(emptyDir)).toEqual([])
      await expectRejectsSepError(client.readdir(file), 'ENOTDIR')
      await expectRejectsSepError(client.readdir(join(tmp, 'no-such-dir')), 'ENOENT')
    })

    it('FS-10 fs.rename 建父目录、no_clobber 行为、大小写仅改名（foo.txt -> Foo.txt）与源不存在 ENOENT', async () => {
      const tmp = makeTempDir()
      const src = join(tmp, 'src.txt')
      const dst = join(tmp, 'nested', 'dst.txt')
      writeFileSync(src, 'payload-1')

      const { client } = await startStdioClient()

      // 自动建父目录
      await client.rename(src, dst, { createDirs: true, noClobber: true })
      expect(existsSync(src)).toBe(false)
      expect(readFileSync(dst, 'utf8')).toBe('payload-1')

      // noClobber: true 拒绝覆盖
      const src2 = join(tmp, 'src2.txt')
      writeFileSync(src2, 'payload-2')
      await expectRejectsSepError(client.rename(src2, dst, { noClobber: true }), 'EEXIST')
      expect(readFileSync(dst, 'utf8')).toBe('payload-1')

      // noClobber: false 允许覆盖
      await client.rename(src2, dst, { noClobber: false })
      expect(readFileSync(dst, 'utf8')).toBe('payload-2')

      // 大小写仅改名（在 macOS APFS 大小写不敏感盘上也必须成功）
      const lower = join(tmp, 'foo.txt')
      const upper = join(tmp, 'Foo.txt')
      writeFileSync(lower, 'case-test')
      await client.rename(lower, upper, { noClobber: true })
      expect(readdirSync(tmp)).toContain('Foo.txt')
      expect(readFileSync(upper, 'utf8')).toBe('case-test')

      // 源不存在报 ENOENT
      await expectRejectsSepError(client.rename(join(tmp, 'ghost'), join(tmp, 'out')), 'ENOENT')
    })

    it('FS-11 fs.remove 删文件、删符号链接（不删目标）、删空目录，非空目录报 ENOTEMPTY，不存在报 ENOENT', async () => {
      const tmp = makeTempDir()
      const file = join(tmp, 'f.txt')
      const target = join(tmp, 'target.txt')
      const emptyDir = join(tmp, 'empty')
      const nonEmptyDir = join(tmp, 'non-empty')
      writeFileSync(file, 'bye')
      writeFileSync(target, 'keep-me')
      mkdirSync(emptyDir)
      mkdirSync(nonEmptyDir)
      writeFileSync(join(nonEmptyDir, 'child.txt'), 'x')

      const { client } = await startStdioClient()

      await client.remove(file)
      expect(existsSync(file)).toBe(false)

      if (IS_UNIX) {
        const link = join(tmp, 'link-to-target')
        symlinkSync(target, link)
        await client.remove(link)
        expect(existsSync(link)).toBe(false)
        expect(readFileSync(target, 'utf8')).toBe('keep-me')
      }

      await client.remove(emptyDir)
      expect(existsSync(emptyDir)).toBe(false)

      await expectRejectsSepError(client.remove(nonEmptyDir), 'ENOTEMPTY')
      await expectRejectsSepError(client.remove(join(tmp, 'missing')), 'ENOENT')
    })

    it('FS-12 fs.list_files 递归、gitignore/info/exclude、跳 .git、过滤、排序、截断、错误码与取消', async () => {
      const tmp = makeTempDir()
      mkdirSync(join(tmp, '.git', 'info'), { recursive: true })
      writeFileSync(join(tmp, '.git', 'HEAD'), 'ref: refs/heads/main\n')
      writeFileSync(join(tmp, '.gitignore'), 'ignored.log\n')
      writeFileSync(join(tmp, '.git', 'info', 'exclude'), 'excluded.tmp\n')

      mkdirSync(join(tmp, 'src', 'deep'), { recursive: true })
      const f1 = join(tmp, 'root.ts')
      const f2 = join(tmp, 'src', 'app.ts')
      const f3 = join(tmp, 'src', 'deep', 'leaf.js')
      const fHidden = join(tmp, '.hidden')
      const fIgnored = join(tmp, 'ignored.log')
      const fExcluded = join(tmp, 'excluded.tmp')
      writeFileSync(f1, '1')
      writeFileSync(f2, '2')
      writeFileSync(f3, '3')
      writeFileSync(fHidden, 'h')
      writeFileSync(fIgnored, 'i')
      writeFileSync(fExcluded, 'e')

      // 显式设置 mtime 以便确定性验证 sort_by_mtime
      utimesSync(f1, new Date(1_700_000_010_000), new Date(1_700_000_010_000))
      utimesSync(f2, new Date(1_700_000_030_000), new Date(1_700_000_030_000))
      utimesSync(f3, new Date(1_700_000_020_000), new Date(1_700_000_020_000))

      const { client } = await startStdioClient()

      // 默认：遵循 .gitignore 和 .git/info/exclude，跳 .git/，包含隐藏文件
      const def = await client.listFiles({ cwd: tmp })
      const defPaths = def.files.map((f) => f.path)
      expect(defPaths).toContain('root.ts')
      expect(defPaths).toContain('src/app.ts')
      expect(defPaths).toContain('src/deep/leaf.js')
      expect(defPaths).toContain('.hidden')
      expect(defPaths).not.toContain('ignored.log')
      expect(defPaths).not.toContain('excluded.tmp')
      expect(defPaths.some((p) => p.startsWith('.git/'))).toBe(false)

      // ignore_gitignore: true 显示被忽略文件，但仍跳过 .git/
      const noGitIgnore = await client.listFiles({ cwd: tmp, ignore_gitignore: true })
      const noGiPaths = noGitIgnore.files.map((f) => f.path)
      expect(noGiPaths).toContain('ignored.log')
      expect(noGiPaths).toContain('excluded.tmp')
      expect(noGiPaths.some((p) => p.startsWith('.git/'))).toBe(false)

      // include_hidden: false 过滤隐藏文件
      const noHidden = await client.listFiles({ cwd: tmp, include_hidden: false })
      expect(noHidden.files.map((f) => f.path)).not.toContain('.hidden')

      // globs & exclude_globs
      const onlyTs = await client.listFiles({
        cwd: tmp,
        globs: ['**/*.ts'],
        exclude_globs: ['src/**']
      })
      expect(onlyTs.files.map((f) => f.path)).toEqual(['root.ts'])

      // max_depth=1 只列顶层文件
      const depth1 = await client.listFiles({ cwd: tmp, max_depth: 1, include_hidden: false })
      expect(depth1.files.map((f) => f.path)).toEqual(['root.ts'])

      // sort_by_mtime + limit + truncated
      const sorted = await client.listFiles({
        cwd: tmp,
        include_hidden: false,
        sort_by_mtime: true,
        limit: 2
      })
      expect(sorted.truncated).toBe(true)
      expect(sorted.files.map((f) => f.path)).toEqual(['src/app.ts', 'src/deep/leaf.js'])
      expect(sorted.files[0].mtime_ms).toBeGreaterThan(sorted.files[1].mtime_ms!)

      // 非目录 ENOTDIR、非法 glob EINVAL
      await expectRejectsSepError(client.listFiles({ cwd: f1 }), 'ENOTDIR')
      await expectRejectsSepError(client.listFiles({ cwd: tmp, globs: ['[unclosed'] }), 'EINVAL')

      // 取消：建立较大目录树，发出请求后立即 abort，验证服务端返回 CANCELLED
      const cancelTree = join(tmp, 'cancel-tree')
      for (let d = 0; d < 25; d++) {
        const sub = join(cancelTree, `d${d}`)
        mkdirSync(sub, { recursive: true })
        for (let k = 0; k < 20; k++) {
          writeFileSync(join(sub, `f${k}.txt`), 'x')
        }
      }
      const ac = new AbortController()
      const cancelPromise = client.listFiles({ cwd: cancelTree }, ac.signal)
      ac.abort()
      await expectRejectsSepError(cancelPromise, 'CANCELLED')
    })

    it('FS-13 fs.grep 正则/字面量、跳二进制与 .git、gitignore、文件与目录 target、include(含 .git*)、截断、行裁剪与取消', async () => {
      const tmp = makeTempDir()
      mkdirSync(join(tmp, '.git'), { recursive: true })
      writeFileSync(join(tmp, '.git', 'config'), 'needle_in_git\n')
      writeFileSync(join(tmp, '.gitignore'), 'ignored.txt\n')
      writeFileSync(join(tmp, 'ignored.txt'), 'needle_in_ignored\n')

      // 二进制文件（含 NUL 字节）
      writeFileSync(
        join(tmp, 'binary.dat'),
        Buffer.from([0x6e, 0x65, 0x65, 0x64, 0x6c, 0x65, 0x00, 0x61])
      )

      mkdirSync(join(tmp, 'sub'), { recursive: true })
      mkdirSync(join(tmp, '.github'), { recursive: true })
      writeFileSync(join(tmp, 'a.ts'), 'const x = "needle_123"\nconst y = "needle_456"\n')
      writeFileSync(join(tmp, 'sub', 'b.ts'), 'export const z = "needle_789"\n')
      writeFileSync(join(tmp, 'sub', 'c.txt'), 'plain needle_000\n')
      writeFileSync(join(tmp, '.gitkeep'), 'needle_gitkeep\n')
      writeFileSync(join(tmp, '.github', 'ci.yml'), 'needle_github_ci\n')
      writeFileSync(join(tmp, 'long.txt'), `needle_long_${'x'.repeat(200)}\n`)

      const { client } = await startStdioClient()

      // 正则搜索：跳二进制、跳 .git、遵循 .gitignore
      const regexRes = await client.grep({ cwd: tmp, pattern: 'needle_\\d+' })
      const files = new Set(regexRes.matches.map((m) => m.file))
      expect(files).toEqual(new Set(['a.ts', 'sub/b.ts', 'sub/c.txt']))
      expect(regexRes.matches.find((m) => m.file === 'a.ts' && m.line === 2)?.text).toContain(
        'needle_456'
      )

      // 单文件 target
      const fileTarget = await client.grep({ cwd: tmp, target: 'sub/b.ts', pattern: 'needle_' })
      expect(fileTarget.matches).toHaveLength(1)
      expect(fileTarget.matches[0]).toEqual({
        file: 'sub/b.ts',
        line: 1,
        text: 'export const z = "needle_789"'
      })

      // 子目录 target
      const dirTarget = await client.grep({ cwd: tmp, target: 'sub', pattern: 'needle_' })
      expect(new Set(dirTarget.matches.map((m) => m.file))).toEqual(
        new Set(['sub/b.ts', 'sub/c.txt'])
      )

      // include: *.ts 匹配根与子目录
      const incTs = await client.grep({ cwd: tmp, pattern: 'needle_', include: '*.ts' })
      expect(new Set(incTs.matches.map((m) => m.file))).toEqual(new Set(['a.ts', 'sub/b.ts']))

      // include: .git* 启用 literal_separator(true)，不得跨 '/' 匹配 .github/ci.yml
      const incDotGit = await client.grep({ cwd: tmp, pattern: 'needle_', include: '.git*' })
      expect(incDotGit.matches.map((m) => m.file)).toEqual(['.gitkeep'])

      // exclude_globs
      const excl = await client.grep({
        cwd: tmp,
        pattern: 'needle_\\d+',
        exclude_globs: ['sub/**']
      })
      expect(new Set(excl.matches.map((m) => m.file))).toEqual(new Set(['a.ts']))

      // max_matches + truncated
      const capped = await client.grep({ cwd: tmp, pattern: 'needle_', max_matches: 2 })
      expect(capped.matches).toHaveLength(2)
      expect(capped.truncated).toBe(true)

      // max_line_chars 裁剪
      const clipped = await client.grep({
        cwd: tmp,
        target: 'long.txt',
        pattern: 'needle_long',
        max_line_chars: 20
      })
      expect(clipped.matches).toHaveLength(1)
      expect(clipped.matches[0].text).toBe(`${'needle_long_xxxxxxxx'}...`)

      // 错误码：非法正则 / 含换行正则 -> REGEX_INVALID；空 pattern -> EINVAL；不存在 target -> ENOENT
      await expectRejectsSepError(client.grep({ cwd: tmp, pattern: '[unclosed' }), 'REGEX_INVALID')
      await expectRejectsSepError(client.grep({ cwd: tmp, pattern: 'a\nb' }), 'REGEX_INVALID')
      await expectRejectsSepError(client.grep({ cwd: tmp, pattern: '' }), 'EINVAL')
      await expectRejectsSepError(
        client.grep({ cwd: tmp, target: 'no-such-file', pattern: 'x' }),
        'ENOENT'
      )

      // FIFO 协作取消（Unix）
      if (IS_UNIX) {
        const fifoPath = join(tmp, 'wait.fifo')
        execFileSync('mkfifo', [fifoPath])
        const ac = new AbortController()
        setTimeout(() => ac.abort(), 80)
        await expectRejectsSepError(
          client.grep({ cwd: tmp, target: 'wait.fifo', pattern: 'never' }, ac.signal),
          'CANCELLED'
        )
      }
    })
  })

  // ─── EXE-01 ~ EXE-06 ────────────────────────────────────────────────

  describe('EXE: 子进程执行与管理', () => {
    it('EXE-01 exec.spawn(stream_output) argv/cwd/env/clear_env/merge_stderr、退出码与错误码', async () => {
      const tmp = makeTempDir()
      const realTmp = realpathSync(tmp)
      const { client } = await startStdioClient({
        env: { ...process.env, SHUVIX_PARENT_LEAK_CHECK: 'should-clear' }
      })

      // 1. argv / cwd / env / clear_env / merge_stderr=true / exit 0
      const p1 = await client.execSpawn({
        argv: [
          process.execPath,
          '-e',
          'console.log(JSON.stringify({ cwd: process.cwd(), custom: process.env.CUSTOM_K, leaked: process.env.SHUVIX_PARENT_LEAK_CHECK ?? null })); console.error("ERR_TAG");'
        ],
        cwd: tmp,
        env: { CUSTOM_K: 'val-123' },
        clear_env: true,
        merge_stderr: true,
        stream_output: true
      })
      const out1 = textDecoder.decode(await collectStream(p1.output!))
      const exit1 = await p1.waitExit()
      expect(exit1.exit_code).toBe(0)
      expect(exit1.signal).toBeNull()
      expect(out1).toContain('ERR_TAG')
      const parsed = JSON.parse(out1.split('\n').find((l) => l.startsWith('{'))!)
      expect(realpathSync(parsed.cwd)).toBe(realTmp)
      expect(parsed.custom).toBe('val-123')
      expect(parsed.leaked).toBeNull()

      // 2. merge_stderr=false 不包含 stderr + 非 0 退出码
      const p2 = await client.execSpawn({
        argv: [
          process.execPath,
          '-e',
          'process.stdout.write("OUT_ONLY"); process.stderr.write("HIDDEN_ERR"); process.exit(42);'
        ],
        cwd: tmp,
        merge_stderr: false,
        stream_output: true
      })
      const out2 = textDecoder.decode(await collectStream(p2.output!))
      const exit2 = await p2.waitExit()
      expect(out2).toBe('OUT_ONLY')
      expect(exit2.exit_code).toBe(42)

      // 3. 空 argv -> EINVAL；不存在命令 -> ENOENT
      await expectRejectsSepError(client.execSpawn({ argv: [], cwd: tmp }), 'EINVAL')
      await expectRejectsSepError(
        client.execSpawn({ argv: ['/definitely/no/such/binary-xyz'], cwd: tmp }),
        'ENOENT'
      )
    })

    it('EXE-02 exec.spawn(log_path) 零拷贝落盘、自动建父目录且 log_bytes 一致', async () => {
      const tmp = makeTempDir()
      const logPath = join(tmp, 'logs', 'nested', 'run.log')
      const { client } = await startStdioClient()

      const proc = await client.execSpawn({
        argv: [
          process.execPath,
          '-e',
          'process.stdout.write("stdout-line\\n"); process.stderr.write("stderr-line\\n");'
        ],
        cwd: tmp,
        log_path: logPath,
        merge_stderr: true
      })
      expect(proc.output).toBeUndefined()
      const exit = await proc.waitExit()
      expect(exit.exit_code).toBe(0)

      const diskBytes = readFileSync(logPath)
      const diskText = diskBytes.toString('utf8')
      expect(diskText).toContain('stdout-line')
      expect(diskText).toContain('stderr-line')
      expect(exit.log_bytes).toBe(diskBytes.byteLength)
    })

    it('EXE-03 exec.spawn 大输出（>512KiB）+ 多段小包（>=25 次短行）无 credit 死锁', async () => {
      const tmp = makeTempDir()
      const { client } = await startStdioClient()

      // 1. > 512 KiB 连续大输出
      const expectedBytes = 600 * 1024
      const pBig = await client.execSpawn({
        argv: [process.execPath, '-e', `process.stdout.write('X'.repeat(${expectedBytes}))`],
        cwd: tmp,
        stream_output: true
      })
      const bigOut = await collectStream(pBig.output!)
      const bigExit = await pBig.waitExit()
      expect(bigExit.exit_code).toBe(0)
      expect(bigOut.byteLength).toBe(expectedBytes)

      // 2. 28 次短行分批写出（每次间隔 5ms 迫使服务端走 28 次独立 read()，验证未用 credit 正确退回）
      const burstScript =
        'let i=0; const t=setInterval(()=>{ process.stdout.write("burst-"+i+"\\n"); if(++i>=28){ clearInterval(t); } }, 5);'
      const pBurst = await client.execSpawn({
        argv: [process.execPath, '-e', burstScript],
        cwd: tmp,
        stream_output: true
      })
      const burstText = textDecoder.decode(await collectStream(pBurst.output!))
      const burstExit = await pBurst.waitExit()
      expect(burstExit.exit_code).toBe(0)
      const lines = burstText.trim().split('\n')
      expect(lines).toHaveLength(28)
      expect(lines[0]).toBe('burst-0')
      expect(lines[27]).toBe('burst-27')
    }, 15_000)

    it('EXE-04 exec.spawn(stream_output: true, max_output_bytes) 超限自动强杀并正常结束', async () => {
      const tmp = makeTempDir()
      const { client } = await startStdioClient()

      const maxBytes = 32 * 1024
      const floodScript =
        'const buf = Buffer.alloc(4096, 65); function pump(){ while(process.stdout.write(buf)){} process.stdout.once("drain", pump); } pump();'
      const proc = await client.execSpawn({
        argv: [process.execPath, '-e', floodScript],
        cwd: tmp,
        stream_output: true,
        max_output_bytes: maxBytes
      })

      const out = await collectStream(proc.output!)
      const exit = await proc.waitExit()
      expect(out.byteLength).toBeLessThanOrEqual(maxBytes)
      if (IS_UNIX) {
        expect(exit.signal).toBe('SIGKILL')
      }
      await waitForPidDead(proc.pid)
    }, 10_000)

    it('EXE-05 exec.list & exec.kill(tree: true) 终止子进程与孙进程、报告 signal、移出 list 且二次 kill 返回 false', async () => {
      if (!IS_UNIX) return
      const tmp = makeTempDir()
      const { client } = await startStdioClient()

      const proc = await client.execSpawn({
        argv: ['/bin/sh', '-c', 'sleep 60 & echo "CHILD_PID=$!"; wait'],
        cwd: tmp,
        stream_output: true
      })

      // 等待读取孙进程 PID
      let acc = ''
      let grandchildPid = 0
      const it = proc.output![Symbol.asyncIterator]()
      while (grandchildPid === 0) {
        const next = await it.next()
        if (next.done) break
        acc += textDecoder.decode(next.value)
        const m = /CHILD_PID=(\d+)/.exec(acc)
        if (m) grandchildPid = Number(m[1])
      }
      expect(grandchildPid).toBeGreaterThan(0)
      expect(isPidAlive(grandchildPid)).toBe(true)

      // exec.list 包含活跃进程
      const activeList = await client.execList()
      expect(activeList.some((p) => p.proc_id === proc.procId && p.pid === proc.pid)).toBe(true)

      // tree kill
      const killed = await proc.kill('SIGTERM', true)
      expect(killed).toBe(true)

      const exit = await proc.waitExit()
      expect(exit.signal).toBe('SIGTERM')
      await waitForPidDead(proc.pid)
      await waitForPidDead(grandchildPid)

      // 退出后移出 list，二次 kill 返回 false
      const afterList = await client.execList()
      expect(afterList.some((p) => p.proc_id === proc.procId)).toBe(false)
      expect(await client.execKill(proc.procId, 'SIGTERM', true)).toBe(false)
    })

    it('EXE-06 断连清理：kill_on_disconnect: true 子进程在客户端断开后被自动终止无孤儿残留', async () => {
      const tmp = makeTempDir()
      const { client, child } = await startStdioClient()

      const proc = await client.execSpawn({
        argv: [process.execPath, '-e', 'setTimeout(() => {}, 60000)'],
        cwd: tmp,
        kill_on_disconnect: true
      })
      expect(isPidAlive(proc.pid)).toBe(true)

      // 模拟客户端突然断开连接（不发 sys.shutdown，直接关 stdin EOF）
      child.stdin!.end()
      await waitForExit(child)
      await waitForPidDead(proc.pid)
    })
  })

  // ─── PTY-01 ~ PTY-02 ────────────────────────────────────────────────

  describe('PTY: 伪终端全生命周期', () => {
    it('PTY-01 pty.open/write/resize/kill 全闭环：>=20 次短输出无死锁、stty size 验证 resize、kill 返回 true/false 及 onExit', async () => {
      if (!IS_UNIX) return
      const tmp = makeTempDir()
      const { client } = await startStdioClient()

      const pty = await client.ptyOpen({
        argv: ['/bin/sh'],
        cwd: tmp,
        cols: 80,
        rows: 24
      })

      let output = ''
      const waiters: Array<() => void> = []
      const waitForPattern = (re: RegExp, timeoutMs = 8000): Promise<void> =>
        new Promise((resolveMatch, reject) => {
          if (re.test(output)) {
            resolveMatch()
            return
          }
          const timer = setTimeout(
            () =>
              reject(new Error(`Timed out waiting for ${re}; output=${JSON.stringify(output)}`)),
            timeoutMs
          )
          const check = (): void => {
            if (re.test(output)) {
              clearTimeout(timer)
              resolveMatch()
            }
          }
          waiters.push(check)
        })

      pty.onData((chunk) => {
        output += textDecoder.decode(chunk)
        for (const w of waiters) w()
      })

      const exitPromise = new Promise<{
        pty_id: number
        exit_code: number | null
        signal: string | null
      }>((resolveExit) => {
        pty.onExit(resolveExit)
      })

      // >= 20 次短输出交互（每次独立 write 迫使多次 read()，验证不发生 credit 死锁）
      const burstCmd = `${JSON.stringify(process.execPath)} -e 'let i=0;const t=setInterval(()=>{process.stdout.write("PTY_LINE_"+i+"\\n");if(++i>=22){clearInterval(t);}},5)'\n`
      await pty.write(burstCmd)
      await waitForPattern(/PTY_LINE_21/)

      // resize 后通过 stty size 验证生效
      await pty.resize(120, 40)
      await pty.write('stty size\n')
      await waitForPattern(/\b40\s+120\b/)

      // kill 返回 true，触发 onExit，二次 kill 返回 false
      expect(await pty.kill()).toBe(true)
      const exitEv = await exitPromise
      expect(exitEv.pty_id).toBe(pty.ptyId)
      expect(await pty.kill()).toBe(false)
      await waitForPidDead(pty.pid)
    }, 15_000)

    it('PTY-02 非法 pty_id 报 ENOENT；客户端断连自动清理活跃 PTY 进程', async () => {
      if (!IS_UNIX) return
      const tmp = makeTempDir()

      // 1. 非法 pty_id（直接发送原始 SEP 请求）报 ENOENT
      {
        const child = spawnExecd(['--stdio'])
        child.stdin!.write(
          Buffer.from(
            encodeFrame({
              kind: SepFrameKind.Req,
              streamId: 1,
              meta: encodeJsonMeta({
                method: 'sys.hello',
                params: { protocol_min: 1, protocol_max: 1 }
              })
            })
          )
        )
        expect((await readSingleRawFrame(child)).kind).toBe(SepFrameKind.ResOk)

        child.stdin!.write(
          Buffer.from(
            encodeFrame({
              kind: SepFrameKind.Req,
              streamId: 2,
              meta: encodeJsonMeta({ method: 'pty.write', params: { pty_id: 999999 } }),
              body: textEncoder.encode('hi')
            })
          )
        )
        const writeErr = await readSingleRawFrame(child)
        expect(writeErr.kind).toBe(SepFrameKind.ResErr)
        expect(decodeJsonMeta<{ error: { code: string } }>(writeErr.meta).error.code).toBe('ENOENT')

        child.stdin!.write(
          Buffer.from(
            encodeFrame({
              kind: SepFrameKind.Req,
              streamId: 3,
              meta: encodeJsonMeta({
                method: 'pty.resize',
                params: { pty_id: 999999, cols: 80, rows: 24 }
              })
            })
          )
        )
        const resizeErr = await readSingleRawFrame(child)
        expect(resizeErr.kind).toBe(SepFrameKind.ResErr)
        expect(decodeJsonMeta<{ error: { code: string } }>(resizeErr.meta).error.code).toBe(
          'ENOENT'
        )
        child.stdin!.end()
        await waitForExit(child)
      }

      // 2. 客户端突然断连自动清理活跃 PTY
      {
        const { client, child } = await startStdioClient()
        const pty = await client.ptyOpen({
          argv: ['/bin/sh', '-c', 'sleep 60'],
          cwd: tmp,
          cols: 80,
          rows: 24
        })
        expect(isPidAlive(pty.pid)).toBe(true)

        child.stdin!.end()
        await waitForExit(child)
        await waitForPidDead(pty.pid)
      }
    })
  })

  // ─── E2E-FSP-01 ─────────────────────────────────────────────────────

  describe('E2E: ExecFileSystemPort 对接真实 shuvix-execd', () => {
    it('E2E-FSP-01 全量 FileSystemPort 操作闭环（含 UTF-8 BOM + CRLF 保留、跨 8192B 边界与提前 break 不泄漏）', async () => {
      const tmp = makeTempDir()
      const realTmp = realpathSync(tmp)
      const { client } = await startStdioClient()
      const port = createExecFileSystemPort(() => client)

      // 1. writeFile（自动建父目录）+ stat + readFile（保留 UTF-8 BOM 与 CRLF）+ readTextLines（首行剥离 BOM）
      const bomFile = join(tmp, 'sub', 'bom-crlf.txt')
      await port.writeFile(bomFile, '\uFEFF第一行\r\n第二行\r\n\uFEFF第三行')

      const st = await port.stat(bomFile)
      expect(st).not.toBeNull()
      expect(st!.isFile).toBe(true)
      expect(st!.isDirectory).toBe(false)
      expect(st!.size).toBeGreaterThan(0)
      expect(await port.stat(join(tmp, 'does-not-exist'))).toBeNull()

      const rawText = await port.readFile(bomFile)
      expect(rawText).toBe('\uFEFF第一行\r\n第二行\r\n\uFEFF第三行')

      const bomLines: string[] = []
      for await (const line of port.readTextLines(bomFile)) {
        bomLines.push(line)
      }
      expect(bomLines).toEqual(['第一行', '第二行', '\uFEFF第三行'])

      // 2. readBytes
      const first3 = await port.readBytes(bomFile, 0, 3)
      expect(Array.from(first3)).toEqual([0xef, 0xbb, 0xbf])

      // 3. 跨 8192 字节探测边界的多字节 UTF-8
      const boundaryFile = join(tmp, 'utf8-8192.txt')
      const prefix = 'a'.repeat(8190)
      await port.writeFile(boundaryFile, `${prefix}😀\n尾行中文`)
      const boundaryLines: string[] = []
      for await (const line of port.readTextLines(boundaryFile)) {
        boundaryLines.push(line)
      }
      expect(boundaryLines).toEqual([`${prefix}😀`, '尾行中文'])
      expect(boundaryLines[0]).not.toContain('\uFFFD')

      // 4. readTextLines 提前 break 不泄漏、不阻塞后续操作
      const bigTextFile = join(tmp, 'big-lines.txt')
      const manyLines = Array.from({ length: 5000 }, (_, i) => `row-${i}-${'x'.repeat(80)}`).join(
        '\n'
      )
      await port.writeFile(bigTextFile, manyLines)
      const headLines: string[] = []
      for await (const line of port.readTextLines(bigTextFile)) {
        headLines.push(line)
        if (headLines.length === 3) break
      }
      expect(headLines).toHaveLength(3)
      expect(headLines[0]).toMatch(/^row-0-/)
      expect(headLines[2]).toMatch(/^row-2-/)

      // 5. readdir / readLink / rename / remove
      const entries = await port.readdir(tmp)
      expect(entries.some((e) => e.name === 'sub' && e.isDirectory)).toBe(true)
      expect(entries.some((e) => e.name === 'utf8-8192.txt' && !e.isDirectory)).toBe(true)

      if (IS_UNIX) {
        const linkPath = join(tmp, 'sym.txt')
        symlinkSync('utf8-8192.txt', linkPath)
        expect(await port.readLink!(linkPath)).toEqual({
          target: 'utf8-8192.txt',
          resolved: join(realTmp, 'utf8-8192.txt')
        })
        expect(await port.readLink!(boundaryFile)).toBeNull()
        await port.remove!(linkPath)
      }

      const movedPath = join(tmp, 'moved', 'bom-renamed.txt')
      await port.rename!(bomFile, movedPath)
      expect(await port.stat(bomFile)).toBeNull()
      expect(await port.readFile(movedPath)).toBe('\uFEFF第一行\r\n第二行\r\n\uFEFF第三行')

      await port.remove!(movedPath)
      expect(await port.stat(movedPath)).toBeNull()
    })
  })

  // ─── EX-RT-01..02 & EX-RI-01..02 ────────────────────────────────────

  describe('fs.read_text & fs.read_image 协议一致性', () => {
    const crc32Table = (() => {
      const table = new Uint32Array(256)
      for (let i = 0; i < 256; i++) {
        let c = i
        for (let k = 0; k < 8; k++) {
          c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
        }
        table[i] = c >>> 0
      }
      return table
    })()

    function crc32(buf: Buffer): number {
      let c = 0xffffffff
      for (let i = 0; i < buf.length; i++) {
        c = crc32Table[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
      }
      return (c ^ 0xffffffff) >>> 0
    }

    function pngChunk(type: string, data: Buffer): Buffer {
      const len = Buffer.alloc(4)
      len.writeUInt32BE(data.length, 0)
      const typeBuf = Buffer.from(type, 'ascii')
      const crcBuf = Buffer.alloc(4)
      crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0)
      return Buffer.concat([len, typeBuf, data, crcBuf])
    }

    /** Generate a real, valid, decodable solid-color RGB PNG of arbitrary dimensions. */
    function makeSolidPng(width: number, height: number, rgb: [number, number, number]): Buffer {
      const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
      const ihdr = Buffer.alloc(13)
      ihdr.writeUInt32BE(width, 0)
      ihdr.writeUInt32BE(height, 4)
      ihdr[8] = 8 // bit depth
      ihdr[9] = 2 // RGB
      const row = Buffer.alloc(1 + width * 3)
      row[0] = 0 // filter: None
      for (let x = 0; x < width; x++) {
        row[1 + x * 3] = rgb[0]
        row[1 + x * 3 + 1] = rgb[1]
        row[1 + x * 3 + 2] = rgb[2]
      }
      const raw = Buffer.concat(Array.from({ length: height }, () => row))
      const idat = deflateSync(raw, { level: 1 })
      return Buffer.concat([
        sig,
        pngChunk('IHDR', ihdr),
        pngChunk('IDAT', idat),
        pngChunk('IEND', Buffer.alloc(0))
      ])
    }

    /** Generate a real, valid, decodable solid-color RGBA PNG (IHDR color type 6). */
    function makeSolidRgbaPng(
      width: number,
      height: number,
      rgba: [number, number, number, number]
    ): Buffer {
      const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
      const ihdr = Buffer.alloc(13)
      ihdr.writeUInt32BE(width, 0)
      ihdr.writeUInt32BE(height, 4)
      ihdr[8] = 8 // bit depth
      ihdr[9] = 6 // RGBA
      const row = Buffer.alloc(1 + width * 4)
      row[0] = 0 // filter: None
      for (let x = 0; x < width; x++) {
        row[1 + x * 4] = rgba[0]
        row[1 + x * 4 + 1] = rgba[1]
        row[1 + x * 4 + 2] = rgba[2]
        row[1 + x * 4 + 3] = rgba[3]
      }
      const raw = Buffer.concat(Array.from({ length: height }, () => row))
      const idat = deflateSync(raw, { level: 1 })
      return Buffer.concat([
        sig,
        pngChunk('IHDR', ihdr),
        pngChunk('IDAT', idat),
        pngChunk('IEND', Buffer.alloc(0))
      ])
    }

    /** Generate a PNG with valid IHDR dimensions but corrupt IDAT payload. */
    function makeCorruptIdatPng(width: number, height: number): Buffer {
      const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
      const ihdr = Buffer.alloc(13)
      ihdr.writeUInt32BE(width, 0)
      ihdr.writeUInt32BE(height, 4)
      ihdr[8] = 8
      ihdr[9] = 2
      return Buffer.concat([
        sig,
        pngChunk('IHDR', ihdr),
        pngChunk('IDAT', Buffer.from([0xde, 0xad, 0xbe, 0xef, 0x01, 0x02, 0x03])),
        pngChunk('IEND', Buffer.alloc(0))
      ])
    }

    it('EX-RT-01: client.readText 端到端协议一致（UTF-8 分页、GB18030、二进制、参数映射与 >8MiB 大文件）', async () => {
      const tmp = makeTempDir()
      const { client } = await startStdioClient()

      // 1. UTF-8 pagination + maxLineChars + maxBytes
      const utf8File = join(tmp, 'sample.txt')
      writeFileSync(
        utf8File,
        ['line-1-abcdefghij', 'line-2-0123456789abcdef', 'line-3', 'line-4', 'line-5'].join('\n')
      )
      const page = await client.readText(utf8File, {
        offset: 2,
        limit: 2,
        maxLineChars: 10
      })
      expect(page.kind).toBe('text')
      expect(page.encoding).toBe('UTF-8')
      expect(page.offset).toBe(2)
      expect(page.lines).toEqual(['line-2-012... (line truncated to 10 chars)', 'line-3'])
      expect(page.total_lines).toBe(5)
      expect(page.has_more_lines).toBe(true)
      expect(page.truncated_by_bytes).toBe(false)

      const capped = await client.readText(utf8File, { offset: 1, limit: 10, maxBytes: 25 })
      expect(capped.truncated_by_bytes).toBe(true)
      expect(capped.has_more_lines).toBe(true)
      expect(capped.total_lines).toBeUndefined()

      // 2. GB18030 decoding ("你好世界中文测试\n第二行中文内容")
      const gbBytes = Buffer.from([
        0xc4, 0xe3, 0xba, 0xc3, 0xca, 0xc0, 0xbd, 0xe7, 0xd6, 0xd0, 0xce, 0xc4, 0xb2, 0xe2, 0xca,
        0xd4, 0x0a, 0xb5, 0xda, 0xb6, 0xfe, 0xd0, 0xd0, 0xd6, 0xd0, 0xce, 0xc4, 0xc4, 0xda, 0xc8,
        0xdd
      ])
      const gbFile = join(tmp, 'gb18030.txt')
      writeFileSync(gbFile, gbBytes)
      const gbRes = await client.readText(gbFile)
      expect(gbRes.kind).toBe('text')
      expect(['GBK', 'GB18030']).toContain(gbRes.encoding)
      expect(gbRes.header_note).toContain(gbRes.encoding!)
      expect(gbRes.lines).toEqual(['你好世界中文测试', '第二行中文内容'])

      // 3. Binary returns kind: 'binary'
      const binFile = join(tmp, 'raw.bin')
      writeFileSync(binFile, Buffer.alloc(256, 0))
      const binRes = await client.readText(binFile)
      expect(binRes.kind).toBe('binary')
      expect(binRes.file_size).toBe(256)
      expect(binRes.lines ?? []).toEqual([])
      expect(binRes.total_lines).toBeUndefined()

      // 4. Large file (> 8 MiB): total_lines === undefined && has_more_lines === true
      const hugeFile = join(tmp, 'huge.log')
      const line64 = '0123456789abcdef'.repeat(4).slice(0, 63) + '\n'
      writeFileSync(hugeFile, Buffer.from(line64.repeat(150_000))) // ~9.6 MB
      const hugeRes = await client.readText(hugeFile, { offset: 1, limit: 5 })
      expect(hugeRes.kind).toBe('text')
      expect(hugeRes.lines).toHaveLength(5)
      expect(hugeRes.has_more_lines).toBe(true)
      expect(hugeRes.total_lines).toBeUndefined()
    })

    it('EX-RT-02: client.readText 错误码（EISDIR / ENOENT）与 AbortSignal 取消（CANCELLED）', async () => {
      const tmp = makeTempDir()
      const { client } = await startStdioClient()

      await expect(client.readText(tmp)).rejects.toSatisfy(
        (err: unknown) => err instanceof SepError && err.code === 'EISDIR'
      )
      await expect(client.readText(join(tmp, 'missing.txt'))).rejects.toSatisfy(
        (err: unknown) => err instanceof SepError && err.code === 'ENOENT'
      )

      // Pre-aborted AbortSignal throws SepError('CANCELLED') immediately without sending RPC
      const preAborted = new AbortController()
      preAborted.abort()
      await expect(
        client.readText(join(tmp, 'should-not-even-check-enoent.txt'), {
          signal: preAborted.signal
        })
      ).rejects.toSatisfy((err: unknown) => err instanceof SepError && err.code === 'CANCELLED')

      // In-flight abort on large file; connection must remain healthy for subsequent stat
      const bigFile = join(tmp, 'big-abort.txt')
      const chunk = 'a'.repeat(65535) + '\n'
      writeFileSync(bigFile, Buffer.from(chunk.repeat(320))) // ~20 MB
      const ctrl = new AbortController()
      const p = client.readText(bigFile, { offset: 100_000, limit: 10, signal: ctrl.signal })
      ctrl.abort()
      try {
        const res = await p
        expect(res.kind).toBe('text')
      } catch (err) {
        expect(err).toBeInstanceOf(SepError)
        expect((err as SepError).code).toBe('CANCELLED')
      }

      const st = await client.stat(bigFile)
      expect(st.exists).toBe(true)
    })

    it('EX-RI-01: client.readImage 端到端协议一致（小图直出、1440x900 缩放重编码、超长整页图直出）', async () => {
      const tmp = makeTempDir()
      const { client } = await startStdioClient()

      // 1. Small PNG: zero-reencode pass-through
      const smallBuf = makeSolidPng(80, 60, [10, 120, 220])
      const smallPath = join(tmp, 'small.png')
      writeFileSync(smallPath, smallBuf)
      const smallRes = await client.readImage(smallPath)
      expect(smallRes.mime_type).toBe('image/png')
      expect(smallRes.format).toBe('PNG')
      expect(smallRes.reencoded).toBe(false)
      expect(smallRes.resized).toBe(false)
      expect(smallRes.full_page_capped).toBe(false)
      expect(smallRes.width).toBe(80)
      expect(smallRes.height).toBe(60)
      expect(Buffer.from(smallRes.data).equals(smallBuf)).toBe(true)

      // 2. Wide 1440x900 PNG: downscaled to 1024x640 JPEG inside execd
      const wideBuf = makeSolidPng(1440, 900, [40, 80, 160])
      const widePath = join(tmp, 'wide.png')
      writeFileSync(widePath, wideBuf)
      const maxBytes = 1024 * 1024
      const wideRes = await client.readImage(widePath, { maxBytes })
      expect(wideRes.mime_type).toBe('image/jpeg')
      expect(wideRes.format).toBe('JPEG')
      expect(wideRes.reencoded).toBe(true)
      expect(wideRes.resized).toBe(true)
      expect(wideRes.original_width).toBe(1440)
      expect(wideRes.original_height).toBe(900)
      expect(wideRes.width).toBe(1024)
      expect(wideRes.height).toBe(640)
      expect(wideRes.data.byteLength).toBe(wideRes.bytes)
      expect(wideRes.bytes).toBeLessThanOrEqual(maxBytes)
      expect(wideRes.data[0]).toBe(0xff)
      expect(wideRes.data[1]).toBe(0xd8)

      // 3. Tall full-page 2428x3484 PNG (<= 1 MB): pass-through with full_page_capped = true
      const fullPageBuf = makeSolidPng(2428, 3484, [240, 240, 240])
      expect(fullPageBuf.byteLength).toBeLessThanOrEqual(maxBytes)
      const fullPagePath = join(tmp, 'fullpage.png')
      writeFileSync(fullPagePath, fullPageBuf)
      const fullRes = await client.readImage(fullPagePath)
      expect(fullRes.reencoded).toBe(false)
      expect(fullRes.resized).toBe(false)
      expect(fullRes.full_page_capped).toBe(true)
      expect(Buffer.from(fullRes.data).equals(fullPageBuf)).toBe(true)
    })

    it('EX-RI-02: client.readImage 边界错误（ENOENT / EISDIR / >64MiB EFBIG / decode_fallback / CANCELLED）', async () => {
      const tmp = makeTempDir()
      const { client } = await startStdioClient()

      await expect(client.readImage(join(tmp, 'missing.png'))).rejects.toSatisfy(
        (err: unknown) => err instanceof SepError && err.code === 'ENOENT'
      )
      await expect(client.readImage(tmp)).rejects.toSatisfy(
        (err: unknown) => err instanceof SepError && err.code === 'EISDIR'
      )

      // > 64 MiB sparse file -> EFBIG
      const hugeImg = join(tmp, 'huge.png')
      writeFileSync(hugeImg, Buffer.alloc(0))
      truncateSync(hugeImg, 64 * 1024 * 1024 + 1)
      await expect(client.readImage(hugeImg)).rejects.toSatisfy(
        (err: unknown) => err instanceof SepError && err.code === 'EFBIG'
      )

      // Readable header corrupt PNG <= 1 MB -> decode_fallback: true
      const corruptBuf = makeCorruptIdatPng(1440, 900)
      const corruptPath = join(tmp, 'corrupt.png')
      writeFileSync(corruptPath, corruptBuf)
      const fbRes = await client.readImage(corruptPath)
      expect(fbRes.decode_fallback).toBe(true)
      expect(fbRes.reencoded).toBe(false)
      expect(fbRes.resized).toBe(false)
      expect(Buffer.from(fbRes.data).equals(corruptBuf)).toBe(true)

      // Pre-aborted signal on readImage -> SepError('CANCELLED')
      const preAborted = new AbortController()
      preAborted.abort()
      await expect(client.readImage(corruptPath, { signal: preAborted.signal })).rejects.toSatisfy(
        (err: unknown) => err instanceof SepError && err.code === 'CANCELLED'
      )
    })

    it('EX-RI-03: client.readImage maxEdge + preservePng 端到端（RGBA PNG 缩放保真、小图原样直出）', async () => {
      const tmp = makeTempDir()
      const { client } = await startStdioClient()

      const tallBuf = makeSolidRgbaPng(1000, 3000, [120, 80, 200, 128])
      const tallPath = join(tmp, 'tall_rgba.png')
      writeFileSync(tallPath, tallBuf)
      const opts = {
        maxEdge: 2048,
        maxBytes: 4 * 1024 * 1024,
        minTokenSavingRatio: 0,
        preservePng: true,
        maxOriginalBytes: 20 * 1024 * 1024
      }

      const res = await client.readImage(tallPath, opts)
      expect(res.format).toBe('PNG')
      expect(res.mime_type).toBe('image/png')
      expect(res.reencoded).toBe(true)
      expect(res.resized).toBe(true)
      expect(res.width).toBe(683)
      expect(res.height).toBe(2048)
      expect(res.bytes).toBe(res.data.byteLength)
      expect(Array.from(res.data.subarray(0, 8))).toEqual([
        0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a
      ])
      expect(res.data[25]).toBe(6) // IHDR color type = RGBA

      const smallBuf = makeSolidRgbaPng(80, 60, [120, 80, 200, 128])
      const smallPath = join(tmp, 'small_rgba.png')
      writeFileSync(smallPath, smallBuf)
      const smallRes = await client.readImage(smallPath, opts)
      expect(smallRes.reencoded).toBe(false)
      expect(smallRes.resized).toBe(false)
      expect(smallRes.format).toBe('PNG')
      expect(Buffer.from(smallRes.data).equals(smallBuf)).toBe(true)
    })

    it('EX-RI-04: client.readImage maxOriginalBytes 门控（21MiB 超 20MiB 报 EFBIG，放宽到 32MiB 进入解码失败）', async () => {
      const tmp = makeTempDir()
      const { client } = await startStdioClient()

      const sparsePath = join(tmp, 'sparse_21mib.png')
      writeFileSync(sparsePath, Buffer.alloc(0))
      truncateSync(sparsePath, 21 * 1024 * 1024)

      await expect(
        client.readImage(sparsePath, {
          maxOriginalBytes: 20 * 1024 * 1024,
          maxBytes: 4 * 1024 * 1024
        })
      ).rejects.toSatisfy(
        (err: unknown) =>
          err instanceof SepError && err.code === 'EFBIG' && err.message.includes('Image too large')
      )

      await expect(
        client.readImage(sparsePath, {
          maxOriginalBytes: 32 * 1024 * 1024,
          maxBytes: 4 * 1024 * 1024
        })
      ).rejects.toSatisfy(
        (err: unknown) => err instanceof SepError && err.code !== 'EFBIG' && err.code === 'EIO'
      )
    })

    it('EX-ET-01: 真实 execd fs.edit_text 两阶段/错误码 + 64KiB 帧上限下 200KiB 分片 writeBytes 与 readBytes 跨帧拼接', async () => {
      const tmp = makeTempDir()
      const { client } = await startStdioClient({
        clientOptions: { maxFrameBytes: 64 * 1024 }
      })
      expect(client.info?.max_frame_bytes).toBe(64 * 1024)

      // 1. fs.edit_text 两阶段（保留 BOM + CRLF）+ ECONFLICT
      const editFile = join(tmp, 'target.ts')
      writeFileSync(editFile, '\uFEFFconst x = 1;\r\nconst y = 2;\r\n', 'utf8')
      const preview = await client.editText(editFile, {
        oldText: 'const y = 2;',
        newText: 'const y = 42;',
        dryRun: true
      })
      expect(preview.applied).toBe(false)
      expect(preview.replacer_name).toBe('Exact')
      expect(preview.first_changed_line).toBe(2)
      expect(preview.diff).toContain('-2 const y = 2;')
      expect(preview.diff).toContain('+2 const y = 42;')
      expect(preview.is_shuvix_md).toBe(false)
      expect(readFileSync(editFile, 'utf8')).toBe('\uFEFFconst x = 1;\r\nconst y = 2;\r\n')

      // Wrong expectedSha256 -> ECONFLICT
      await expect(
        client.editText(editFile, {
          oldText: 'const y = 2;',
          newText: 'const y = 42;',
          dryRun: false,
          expectedSha256: '0'.repeat(64)
        })
      ).rejects.toSatisfy((err: unknown) => err instanceof SepError && err.code === 'ECONFLICT')

      // Matching expectedSha256 -> applied
      const applied = await client.editText(editFile, {
        oldText: 'const y = 2;',
        newText: 'const y = 42;',
        dryRun: false,
        expectedSha256: preview.content_sha256
      })
      expect(applied.applied).toBe(true)
      expect(applied.content_sha256).not.toBe(preview.content_sha256)
      expect(readFileSync(editFile, 'utf8')).toBe('\uFEFFconst x = 1;\r\nconst y = 42;\r\n')

      // 2. fs.edit_text 各类边界错误码（EEDIT_NOT_FOUND / EEDIT_MULTIPLE / EEDIT_NOOP / EFBIG / EISDIR / ENOENT / CANCELLED）
      await expect(
        client.editText(editFile, { oldText: 'missing-token', newText: 'x', dryRun: true })
      ).rejects.toSatisfy(
        (err: unknown) => err instanceof SepError && err.code === 'EEDIT_NOT_FOUND'
      )

      const dupFile = join(tmp, 'dup.txt')
      writeFileSync(dupFile, 'same\nsame\n', 'utf8')
      await expect(
        client.editText(dupFile, { oldText: 'same', newText: 'other', dryRun: true })
      ).rejects.toSatisfy(
        (err: unknown) => err instanceof SepError && err.code === 'EEDIT_MULTIPLE'
      )

      await expect(
        client.editText(editFile, {
          oldText: 'const x = 1;',
          newText: 'const x = 1;',
          dryRun: true
        })
      ).rejects.toSatisfy((err: unknown) => err instanceof SepError && err.code === 'EEDIT_NOOP')

      const sparseHuge = join(tmp, 'huge-128m.txt')
      writeFileSync(sparseHuge, Buffer.alloc(0))
      truncateSync(sparseHuge, 128 * 1024 * 1024 + 1)
      await expect(
        client.editText(sparseHuge, { oldText: 'a', newText: 'b', dryRun: true })
      ).rejects.toSatisfy((err: unknown) => err instanceof SepError && err.code === 'EFBIG')

      await expect(
        client.editText(tmp, { oldText: 'a', newText: 'b', dryRun: true })
      ).rejects.toSatisfy((err: unknown) => err instanceof SepError && err.code === 'EISDIR')

      await expect(
        client.editText(join(tmp, 'absent.txt'), { oldText: 'a', newText: 'b', dryRun: true })
      ).rejects.toSatisfy((err: unknown) => err instanceof SepError && err.code === 'ENOENT')

      const preAborted = new AbortController()
      preAborted.abort()
      await expect(
        client.editText(editFile, {
          oldText: 'const x = 1;',
          newText: 'const x = 2;',
          signal: preAborted.signal
        })
      ).rejects.toSatisfy((err: unknown) => err instanceof SepError && err.code === 'CANCELLED')

      // 3. 64 KiB 帧上限下 200 KiB 分片 writeBytes（覆写 / offset / append / createNew / createNew+append）
      const payload200k = new Uint8Array(200 * 1024)
      for (let i = 0; i < payload200k.length; i++) payload200k[i] = (i * 31 + 7) & 0xff

      // 3a. 覆写（先写大垃圾，再覆写 200 KiB 验证截断与字节一致）
      const overwritePath = join(tmp, 'overwrite-200k.bin')
      writeFileSync(overwritePath, Buffer.alloc(260 * 1024, 0xaa))
      const owRes = await client.writeBytes(overwritePath, payload200k)
      expect(owRes.bytes_written).toBe(payload200k.byteLength)
      expect(Buffer.from(readFileSync(overwritePath)).equals(Buffer.from(payload200k))).toBe(true)

      // 3b. offset 覆写中段（保留前后原有字节）
      const offsetPath = join(tmp, 'offset-200k.bin')
      const baseBuf = Buffer.alloc(220 * 1024, 0x11)
      writeFileSync(offsetPath, baseBuf)
      const offRes = await client.writeBytes(offsetPath, payload200k, { offset: 1024 })
      expect(offRes.bytes_written).toBe(payload200k.byteLength)
      const afterOff = readFileSync(offsetPath)
      expect(afterOff.byteLength).toBe(220 * 1024)
      expect(afterOff.subarray(0, 1024).equals(Buffer.alloc(1024, 0x11))).toBe(true)
      expect(
        afterOff.subarray(1024, 1024 + payload200k.byteLength).equals(Buffer.from(payload200k))
      ).toBe(true)
      expect(
        afterOff
          .subarray(1024 + payload200k.byteLength)
          .equals(Buffer.alloc(220 * 1024 - 1024 - payload200k.byteLength, 0x11))
      ).toBe(true)

      // 3c. append 追加 200 KiB
      const appendPath = join(tmp, 'append-200k.bin')
      const header = Buffer.from('HEADER-PREFIX:')
      writeFileSync(appendPath, header)
      const appRes = await client.writeBytes(appendPath, payload200k, { append: true })
      expect(appRes.bytes_written).toBe(payload200k.byteLength)
      const afterApp = readFileSync(appendPath)
      expect(afterApp.byteLength).toBe(header.byteLength + payload200k.byteLength)
      expect(afterApp.subarray(0, header.byteLength).equals(header)).toBe(true)
      expect(afterApp.subarray(header.byteLength).equals(Buffer.from(payload200k))).toBe(true)

      // 3d. createNew（新文件成功；已有文件 EEXIST；createNew + append 也成功）
      const createNewPath = join(tmp, 'create-new-200k.bin')
      const cnRes = await client.writeBytes(createNewPath, payload200k, { createNew: true })
      expect(cnRes.bytes_written).toBe(payload200k.byteLength)
      expect(Buffer.from(readFileSync(createNewPath)).equals(Buffer.from(payload200k))).toBe(true)
      await expect(
        client.writeBytes(createNewPath, payload200k, { createNew: true })
      ).rejects.toSatisfy((err: unknown) => err instanceof SepError && err.code === 'EEXIST')

      const createNewAppendPath = join(tmp, 'create-new-append-200k.bin')
      const cnaRes = await client.writeBytes(createNewAppendPath, payload200k, {
        createNew: true,
        append: true
      })
      expect(cnaRes.bytes_written).toBe(payload200k.byteLength)
      expect(Buffer.from(readFileSync(createNewAppendPath)).equals(Buffer.from(payload200k))).toBe(
        true
      )

      // 4. 64 KiB 帧上限下 ExecFileSystemPort.readBytes 跨多帧精确拼接（全量 200 KiB 与中段切片）
      const port = createExecFileSystemPort(() => client)
      const fullRead = await port.readBytes(overwritePath, 0, payload200k.byteLength)
      expect(fullRead.byteLength).toBe(payload200k.byteLength)
      expect(Buffer.from(fullRead).equals(Buffer.from(payload200k))).toBe(true)

      const midSlice = await port.readBytes(overwritePath, 12_345, 150_000)
      expect(midSlice.byteLength).toBe(150_000)
      expect(
        Buffer.from(midSlice).equals(Buffer.from(payload200k.subarray(12_345, 12_345 + 150_000)))
      ).toBe(true)
    })
  })
})
