/**
 * Node.js ByteDuplex transport adapters for `@shuvix/exec-client`.
 */
import type { ChildProcess } from 'node:child_process'
import net from 'node:net'
import { connectExecdDuplex, type ByteDuplex, type ExecClient } from '@shuvix/exec-client'

/** Wrap a spawned `shuvix-execd --stdio` child process into a ByteDuplex. */
export function createChildStdioDuplex(
  child: ChildProcess,
  onStderr?: (line: string) => void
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
    for (const fn of dataListeners) {
      try {
        fn(view)
      } catch {
        // ignore
      }
    }
  })

  if (onStderr) {
    child.stderr?.setEncoding('utf8')
    child.stderr?.on('data', (chunk: string) => {
      for (const line of chunk.split(/\r?\n/)) {
        const trimmed = line.trim()
        if (trimmed) onStderr(trimmed)
      }
    })
  } else {
    // Drain stderr so the child never blocks on a full stderr pipe buffer
    child.stderr?.resume()
  }

  child.stdin?.on('error', () => {
    notifyClose('shuvix-execd stdin closed')
  })
  child.stdout?.on('end', () => {
    notifyClose('shuvix-execd stdout ended')
  })
  child.once('exit', (code, signal) => {
    notifyClose(`shuvix-execd exited (code=${code ?? 'null'}, signal=${signal ?? 'null'})`)
  })
  child.once('error', (err) => {
    notifyClose(`shuvix-execd error: ${err.message}`)
  })

  return {
    write(chunk: Uint8Array): void {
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
    close(): void {
      notifyClose('closed by client')
      try {
        child.stdin?.end()
      } catch {
        // ignore
      }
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

/** Wrap a Node.js TCP / Unix socket into a ByteDuplex. */
export function createSocketDuplex(socket: net.Socket): ByteDuplex {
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
      try {
        fn(view)
      } catch {
        // ignore
      }
    }
  })
  socket.once('close', () => notifyClose('socket closed'))
  socket.once('error', (err) => notifyClose(`socket error: ${err.message}`))

  return {
    write(chunk: Uint8Array): void {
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
    close(): void {
      notifyClose('closed by client')
      socket.destroy()
    }
  }
}

export type ParsedExecdEndpoint =
  | { kind: 'tcp'; host: string; port: number; label: string }
  | { kind: 'unix'; path: string; label: string }

/**
 * Parse a `shuvix-execd` endpoint URI (`tcp://host:port` or `unix:///path/to/socket`).
 */
export function parseExecdEndpoint(raw: string): ParsedExecdEndpoint {
  const trimmed = raw.trim()
  if (!trimmed) {
    throw new Error('shuvix-execd endpoint cannot be empty')
  }
  if (trimmed.startsWith('unix://')) {
    const sockPath = trimmed.slice('unix://'.length).trim()
    if (!sockPath || !sockPath.startsWith('/')) {
      throw new Error(
        `Invalid shuvix-execd unix endpoint: "${raw}" (expected absolute path unix:///path/to/socket)`
      )
    }
    return { kind: 'unix', path: sockPath, label: `unix://${sockPath}` }
  }
  if (!trimmed.startsWith('tcp://')) {
    throw new Error(
      `Unsupported shuvix-execd endpoint "${raw}" (expected explicit tcp://host:port or unix:///path/to/socket)`
    )
  }
  let url: URL
  try {
    url = new URL(trimmed)
  } catch {
    throw new Error(`Invalid shuvix-execd endpoint: "${raw}"`)
  }
  const rawHostname = url.hostname
  const host = rawHostname.replace(/^\[|\]$/g, '')
  const port = Number(url.port)
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid shuvix-execd TCP endpoint: "${raw}" (expected tcp://host:port)`)
  }
  const displayHost = host.includes(':') ? `[${host}]` : host
  return { kind: 'tcp', host, port, label: `tcp://${displayHost}:${port}` }
}

export interface ConnectExecdEndpointOptions {
  pskHex?: string
  authToken?: string
  connectTimeoutMs?: number
  handshakeTimeoutMs?: number
  heartbeatIntervalMs?: number
}

/**
 * Connect to a listening `shuvix-execd` daemon over TCP or Unix Domain Socket and perform SEP v1 handshake.
 */
export async function connectNodeExecdEndpoint(
  endpointUrl: string,
  opts: ConnectExecdEndpointOptions = {}
): Promise<ExecClient> {
  const parsed = parseExecdEndpoint(endpointUrl)
  const connectTimeoutMs = opts.connectTimeoutMs ?? 10_000

  const socket = await new Promise<net.Socket>((resolve, reject) => {
    const sock =
      parsed.kind === 'unix'
        ? net.createConnection({ path: parsed.path })
        : net.createConnection({ host: parsed.host, port: parsed.port })

    let settled = false
    const timer =
      connectTimeoutMs > 0
        ? setTimeout(() => {
            if (settled) return
            settled = true
            sock.destroy()
            reject(new Error(`Timed out connecting to shuvix-execd at ${parsed.label}`))
          }, connectTimeoutMs)
        : null
    timer?.unref?.()

    const cleanup = (): void => {
      if (timer) clearTimeout(timer)
      sock.off('connect', onConnect)
      sock.off('error', onError)
    }

    const onConnect = (): void => {
      if (settled) return
      settled = true
      cleanup()
      resolve(sock)
    }

    const onError = (err: Error): void => {
      if (settled) return
      settled = true
      cleanup()
      sock.destroy()
      reject(new Error(`Failed to connect to shuvix-execd at ${parsed.label}: ${err.message}`))
    }

    sock.once('connect', onConnect)
    sock.once('error', onError)
  })

  const duplex = createSocketDuplex(socket)
  try {
    return await connectExecdDuplex(duplex, opts.pskHex, {
      sendPskLine: false,
      authToken: opts.authToken,
      handshakeTimeoutMs: opts.handshakeTimeoutMs,
      heartbeatIntervalMs: opts.heartbeatIntervalMs
    })
  } catch (err) {
    duplex.close()
    throw err
  }
}
