import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ExecClient } from '../client'
import { createEncryptedDuplex, generateExecdPskHex } from '../encryptedDuplex'
import { SEP_PROTOCOL_VERSION } from '../protocol'
import type { ByteDuplex } from '../transport'

const textDecoder = new TextDecoder()

function resolveExecdBinary(): string {
  const repoRoot = path.resolve(__dirname, '../../../..')
  const ext = process.platform === 'win32' ? '.exe' : ''
  const candidates = [
    path.join(
      repoRoot,
      'apps/desktop/resources/execd',
      `${process.platform}-${process.arch}`,
      `shuvix-execd${ext}`
    ),
    path.join(repoRoot, 'crates/shuvix-execd/target/release', `shuvix-execd${ext}`),
    path.join(repoRoot, 'crates/shuvix-execd/target/debug', `shuvix-execd${ext}`)
  ]
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  throw new Error(`Compiled shuvix-execd binary not found in: ${candidates.join(', ')}`)
}

function createChildStdioDuplex(child: ChildProcess): ByteDuplex {
  const dataListeners = new Set<(chunk: Uint8Array) => void>()
  const closeListeners = new Set<(reason?: string) => void>()
  let closed = false

  const emitClose = (reason?: string): void => {
    if (closed) return
    closed = true
    for (const fn of [...closeListeners]) fn(reason)
    closeListeners.clear()
    dataListeners.clear()
  }

  child.stdout!.on('data', (chunk: Buffer) => {
    const bytes = new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength)
    for (const fn of [...dataListeners]) fn(bytes)
  })
  child.stdout!.on('end', () => emitClose('stdout EOF'))
  child.on('exit', (code, signal) => emitClose(`exit code=${code} signal=${signal}`))
  child.on('error', (err) => emitClose(err.message))

  return {
    write(chunk: Uint8Array): Promise<void> {
      return new Promise((resolve, reject) => {
        if (closed || !child.stdin || child.stdin.destroyed) {
          reject(new Error('stdin closed'))
          return
        }
        child.stdin.write(chunk, (err) => {
          if (err) reject(err)
          else resolve()
        })
      })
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
      emitClose('closed by client')
      try {
        child.stdin?.end()
      } catch {
        // ignore
      }
    }
  }
}

function createTcpSocketDuplex(socket: net.Socket): ByteDuplex {
  const dataListeners = new Set<(chunk: Uint8Array) => void>()
  const closeListeners = new Set<(reason?: string) => void>()
  let closed = false

  const emitClose = (reason?: string): void => {
    if (closed) return
    closed = true
    for (const fn of [...closeListeners]) fn(reason)
    closeListeners.clear()
    dataListeners.clear()
  }

  socket.on('data', (chunk: Buffer) => {
    const bytes = new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength)
    for (const fn of [...dataListeners]) fn(bytes)
  })
  socket.on('close', () => emitClose('socket closed'))
  socket.on('error', (err) => emitClose(err.message))

  return {
    write(chunk: Uint8Array): Promise<void> {
      return new Promise((resolve, reject) => {
        if (closed || socket.destroyed) {
          reject(new Error('socket closed'))
          return
        }
        socket.write(chunk, (err) => {
          if (err) reject(err)
          else resolve()
        })
      })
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
      emitClose('closed by client')
      socket.destroy()
    }
  }
}

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer()
    srv.on('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address()
      if (!addr || typeof addr === 'string') {
        srv.close(() => reject(new Error('Failed to get ephemeral port')))
        return
      }
      const port = addr.port
      srv.close((err) => (err ? reject(err) : resolve(port)))
    })
  })
}

function connectTcp(port: number): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const sock = net.createConnection({ host: '127.0.0.1', port })
    sock.setNoDelay(true)
    const onError = (err: Error): void => {
      sock.off('connect', onConnect)
      reject(err)
    }
    const onConnect = (): void => {
      sock.off('error', onError)
      resolve(sock)
    }
    sock.once('error', onError)
    sock.once('connect', onConnect)
  })
}

function waitForExit(child: ChildProcess, timeoutMs = 5000): Promise<number | null> {
  return new Promise((resolve, reject) => {
    if (child.exitCode !== null) {
      resolve(child.exitCode)
      return
    }
    const timer = setTimeout(() => {
      reject(new Error(`Timed out waiting for child process to exit after ${timeoutMs}ms`))
    }, timeoutMs)
    child.once('exit', (code) => {
      clearTimeout(timer)
      resolve(code)
    })
  })
}

function waitForReadyLine(child: ChildProcess, timeoutMs = 5000): Promise<void> {
  return new Promise((resolve, reject) => {
    let buf = ''
    const timer = setTimeout(() => {
      cleanup()
      reject(new Error(`Timed out waiting for EXECD_READY after ${timeoutMs}ms`))
    }, timeoutMs)
    const onData = (chunk: Buffer): void => {
      buf += chunk.toString('utf8')
      if (buf.includes('EXECD_READY')) {
        cleanup()
        resolve()
      }
    }
    const onExit = (code: number | null): void => {
      cleanup()
      reject(new Error(`shuvix-execd exited prematurely with code ${code}`))
    }
    const cleanup = (): void => {
      clearTimeout(timer)
      child.stdout?.off('data', onData)
      child.off('exit', onExit)
    }
    child.stdout!.on('data', onData)
    child.once('exit', onExit)
  })
}

const activeChildren = new Set<ChildProcess>()
const tempDirs: string[] = []

function trackChild(child: ChildProcess): ChildProcess {
  activeChildren.add(child)
  child.once('exit', () => activeChildren.delete(child))
  return child
}

afterEach(async () => {
  for (const child of [...activeChildren]) {
    try {
      child.kill('SIGKILL')
    } catch {
      // ignore
    }
    activeChildren.delete(child)
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await rm(dir, { recursive: true, force: true })
  }
})

describe('IOP: Live TS EncryptedDuplex + ExecClient ↔ Rust shuvix-execd 跨语言互通', () => {
  const execdBin = resolveExecdBinary()

  it('IOP-01 --stdio --psk-stdin-line 真实握手、sys.hello、fs.stat、>64 KiB 读写、exec.spawn 与 shutdown', async () => {
    const psk = generateExecdPskHex()
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'shuvix-iop01-'))
    tempDirs.push(tmpDir)

    const child = trackChild(
      spawn(execdBin, ['--stdio', '--psk-stdin-line'], {
        stdio: ['pipe', 'pipe', 'pipe']
      })
    )

    // Send PSK line before starting SXSC\x01 handshake
    await new Promise<void>((resolve, reject) => {
      child.stdin!.write(`${psk}\n`, (err) => (err ? reject(err) : resolve()))
    })

    const rawDuplex = createChildStdioDuplex(child)
    const encDuplex = await createEncryptedDuplex(rawDuplex, psk)
    const client = new ExecClient(encDuplex, { heartbeatIntervalMs: 0 })

    // 1. sys.hello
    const info = await client.connect()
    expect(info.protocol).toBe(SEP_PROTOCOL_VERSION)
    expect(info.pid).toBe(child.pid)

    // 2. fs.stat
    const st = await client.stat(tmpDir)
    expect(st.exists).toBe(true)
    expect(st.is_dir).toBe(true)

    // 3. >64 KiB fs.write_bytes + fs.read_bytes (150 KiB -> spans 3 encrypted records)
    const bigPayload = new Uint8Array(150_000)
    for (let i = 0; i < bigPayload.length; i++) {
      bigPayload[i] = (i * 31 + 7) & 0xff
    }
    const bigFile = path.join(tmpDir, 'large-interop.bin')
    await client.writeBytes(bigFile, bigPayload, { atomic: true })
    const readRes = await client.readBytes(bigFile, 0, bigPayload.byteLength)
    expect(readRes.bytes_read).toBe(bigPayload.byteLength)
    expect(readRes.data).toEqual(bigPayload)

    // 4. exec.spawn
    const proc = await client.execSpawn({
      argv: ['/bin/sh', '-c', 'printf "interop-stdio-ok"'],
      cwd: tmpDir,
      stream_output: true
    })
    let output = ''
    for await (const chunk of proc.output!) {
      output += textDecoder.decode(chunk)
    }
    const exit = await proc.waitExit()
    expect(exit.exit_code).toBe(0)
    expect(output).toBe('interop-stdio-ok')

    // 5. sys.shutdown
    await client.shutdown(true)
    await client.close()
    const exitCode = await waitForExit(child)
    expect(exitCode).toBe(0)
  })

  it('IOP-02 --listen tcp:// --psk-env 真实 TCP 握手、RPC 与子进程环境变量已清除 PSK', async () => {
    const psk = generateExecdPskHex()
    const port = await getFreePort()
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'shuvix-iop02-'))
    tempDirs.push(tmpDir)

    const child = trackChild(
      spawn(execdBin, ['--listen', `tcp://127.0.0.1:${port}`, '--psk-env', 'SHUVIX_EXECD_PSK'], {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, SHUVIX_EXECD_PSK: psk }
      })
    )

    await waitForReadyLine(child)

    const sock = await connectTcp(port)
    const rawDuplex = createTcpSocketDuplex(sock)
    const encDuplex = await createEncryptedDuplex(rawDuplex, psk)
    const client = new ExecClient(encDuplex, { heartbeatIntervalMs: 0 })

    // 1. sys.hello
    const info = await client.connect()
    expect(info.protocol).toBe(SEP_PROTOCOL_VERSION)
    expect(info.pid).toBe(child.pid)

    // 2. fs.stat
    const st = await client.stat(tmpDir)
    expect(st.exists).toBe(true)
    expect(st.is_dir).toBe(true)

    // 3. exec.spawn verifies SHUVIX_EXECD_PSK is UNSET in child env
    const proc = await client.execSpawn({
      argv: ['/bin/sh', '-c', 'printf "%s" "${SHUVIX_EXECD_PSK-UNSET}"'],
      cwd: tmpDir,
      stream_output: true
    })
    let output = ''
    for await (const chunk of proc.output!) {
      output += textDecoder.decode(chunk)
    }
    const exit = await proc.waitExit()
    expect(exit.exit_code).toBe(0)
    expect(output).toBe('UNSET')

    await client.close()
  })

  it('IOP-03 错误 PSK 拒绝连接（stdio 退出非零；TCP 拒绝坏连接后守护进程保持存活接受合法重连）', async () => {
    const pskRight = generateExecdPskHex()
    const pskWrong = generateExecdPskHex()

    // 1. Stdio wrong PSK -> handshake fails & daemon exits non-zero
    {
      const child = trackChild(
        spawn(execdBin, ['--stdio', '--psk-stdin-line'], {
          stdio: ['pipe', 'pipe', 'pipe']
        })
      )
      await new Promise<void>((resolve, reject) => {
        child.stdin!.write(`${pskRight}\n`, (err) => (err ? reject(err) : resolve()))
      })

      const rawDuplex = createChildStdioDuplex(child)
      await expect(createEncryptedDuplex(rawDuplex, pskWrong)).rejects.toThrow()
      const exitCode = await waitForExit(child)
      expect(exitCode).toBe(1)
    }

    // 2. TCP wrong PSK -> bad client rejected, daemon stays alive for valid reconnect
    {
      const port = await getFreePort()
      const child = trackChild(
        spawn(execdBin, ['--listen', `tcp://127.0.0.1:${port}`, '--psk-env', 'SHUVIX_EXECD_PSK'], {
          stdio: ['ignore', 'pipe', 'pipe'],
          env: { ...process.env, SHUVIX_EXECD_PSK: pskRight }
        })
      )
      await waitForReadyLine(child)

      // Bad client
      const badSock = await connectTcp(port)
      const badDuplex = createTcpSocketDuplex(badSock)
      await expect(createEncryptedDuplex(badDuplex, pskWrong)).rejects.toThrow()

      // Good client reconnects to same daemon
      const goodSock = await connectTcp(port)
      const goodDuplex = createTcpSocketDuplex(goodSock)
      const encDuplex = await createEncryptedDuplex(goodDuplex, pskRight)
      const client = new ExecClient(encDuplex, { heartbeatIntervalMs: 0 })
      const info = await client.connect()
      expect(info.protocol).toBe(SEP_PROTOCOL_VERSION)
      expect(info.pid).toBe(child.pid)
      await client.close()
    }
  })

  it('IOP-04 CLI 启动参数与 PSK 配置错误均 fail-closed 退出码 2', async () => {
    // 1. --psk-env pointing to missing env var
    {
      const env = { ...process.env }
      delete env.SHUVIX_MISSING_PSK_TEST_VAR
      const child = trackChild(
        spawn(execdBin, ['--stdio', '--psk-env', 'SHUVIX_MISSING_PSK_TEST_VAR'], {
          stdio: ['pipe', 'pipe', 'pipe'],
          env
        })
      )
      expect(await waitForExit(child)).toBe(2)
    }

    // 2. --psk-env with malformed PSK
    {
      const child = trackChild(
        spawn(execdBin, ['--stdio', '--psk-env', 'SHUVIX_EXECD_PSK'], {
          stdio: ['pipe', 'pipe', 'pipe'],
          env: { ...process.env, SHUVIX_EXECD_PSK: 'not-a-valid-64-char-hex-psk' }
        })
      )
      expect(await waitForExit(child)).toBe(2)
    }

    // 3. --listen combined with --psk-stdin-line
    {
      const child = trackChild(
        spawn(execdBin, ['--listen', 'tcp://127.0.0.1:0', '--psk-stdin-line'], {
          stdio: ['pipe', 'pipe', 'pipe']
        })
      )
      expect(await waitForExit(child)).toBe(2)
    }

    // 4. --stdio --psk-stdin-line with malformed stdin line
    {
      const child = trackChild(
        spawn(execdBin, ['--stdio', '--psk-stdin-line'], {
          stdio: ['pipe', 'pipe', 'pipe']
        })
      )
      child.stdin!.end('bad-psk-from-stdin\n')
      expect(await waitForExit(child)).toBe(2)
    }
  })
})
