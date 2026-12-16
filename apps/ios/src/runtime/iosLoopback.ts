import { Capacitor, registerPlugin, type PluginListenerHandle } from '@capacitor/core'
import type { GuestSocket, KernelInstance } from 'unkernel/web'

interface LoopbackEventPayload {
  connId: string
  type: 'open' | 'data' | 'close'
  base64?: string
}

interface ShuviXLoopbackPlugin {
  start(options?: { port?: number }): Promise<{ port: number }>
  ensureListening(): Promise<{ port: number; restarted: boolean }>
  stop(): Promise<void>
  write(options: { connId: string; base64: string }): Promise<void>
  close(options: { connId: string }): Promise<void>
  addListener(
    eventName: 'loopbackEvent',
    listenerFunc: (event: LoopbackEventPayload) => void
  ): Promise<PluginListenerHandle>
}

const ShuviXLoopback = registerPlugin<ShuviXLoopbackPlugin>('ShuviXLoopback')

function bytesToBase64(bytes: Uint8Array): string {
  let binary = ''
  const chunk = 0x8000
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk))
  }
  return btoa(binary)
}

function base64ToBytes(b64: string): Uint8Array {
  const binary = atob(b64)
  const out = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i)
  }
  return out
}

export interface LoopbackBridgeHandle {
  port: number
  url: string
  ensureListening(): Promise<boolean>
  stop(): Promise<void>
}

export function isNativeIosApp(): boolean {
  return Capacitor.isNativePlatform() && Capacitor.getPlatform() === 'ios'
}

/**
 * Starts a local 127.0.0.1 TCP listener on iOS and forwards every accepted connection
 * to `vm.connect(guestPort)` inside unkernel over AF_VSOCK.
 */
export async function startIosLoopbackBridge(
  vm: KernelInstance,
  guestPort: number
): Promise<LoopbackBridgeHandle> {
  interface PipeState {
    socket: GuestSocket | null
    writer: WritableStreamDefaultWriter<Uint8Array> | null
    pendingWrites: Uint8Array[]
    closed: boolean
  }

  const pipes = new Map<string, PipeState>()

  const closePipe = (connId: string) => {
    const pipe = pipes.get(connId)
    if (!pipe || pipe.closed) return
    pipe.closed = true
    pipes.delete(connId)
    void pipe.writer?.close().catch(() => {})
    void pipe.socket?.close().catch(() => {})
    void ShuviXLoopback.close({ connId }).catch(() => {})
  }

  const listener = await ShuviXLoopback.addListener('loopbackEvent', (event) => {
    const { connId, type, base64 } = event
    if (type === 'open') {
      const state: PipeState = {
        socket: null,
        writer: null,
        pendingWrites: [],
        closed: false
      }
      pipes.set(connId, state)

      void vm
        .connect(guestPort)
        .then(async (sock) => {
          if (state.closed) {
            await sock.close().catch(() => {})
            return
          }
          state.socket = sock
          const writer = sock.writable.getWriter()
          state.writer = writer

          while (state.pendingWrites.length > 0 && !state.closed) {
            await writer.write(state.pendingWrites.shift()!)
          }

          const reader = sock.readable.getReader()
          try {
            while (!state.closed) {
              const { done, value } = await reader.read()
              if (done) break
              if (value && value.byteLength > 0) {
                await ShuviXLoopback.write({ connId, base64: bytesToBase64(value) })
              }
            }
          } catch {
            // socket closed or reset
          } finally {
            reader.releaseLock()
            closePipe(connId)
          }
        })
        .catch(() => {
          closePipe(connId)
        })
      return
    }

    const pipe = pipes.get(connId)
    if (!pipe || pipe.closed) return

    if (type === 'data' && base64) {
      const bytes = base64ToBytes(base64)
      if (pipe.writer) {
        void pipe.writer.write(bytes).catch(() => closePipe(connId))
      } else {
        pipe.pendingWrites.push(bytes)
      }
    } else if (type === 'close') {
      closePipe(connId)
    }
  })

  const { port } = await ShuviXLoopback.start({ port: guestPort })
  return {
    port,
    url: `http://127.0.0.1:${port}/`,
    async ensureListening(): Promise<boolean> {
      const res = await ShuviXLoopback.ensureListening()
      return res.restarted
    },
    async stop() {
      for (const connId of [...pipes.keys()]) {
        closePipe(connId)
      }
      await listener.remove()
      await ShuviXLoopback.stop()
    }
  }
}
