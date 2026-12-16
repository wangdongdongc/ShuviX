/**
 * Node.js ByteDuplex transport adapters for `@shuvix/exec-client`.
 */
import type { ChildProcess } from 'node:child_process'
import type net from 'node:net'
import type { ByteDuplex } from '@shuvix/exec-client'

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
