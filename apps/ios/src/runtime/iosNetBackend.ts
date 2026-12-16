import { registerPlugin, type PluginListenerHandle } from '@capacitor/core'
import type { NetBackend, NetConnection, NetConnectionEvents } from 'unkernel/web'

interface NetEventPayload {
  connId: string
  type: 'connect' | 'data' | 'end' | 'drain' | 'close'
  base64?: string
  bytes?: number
  error?: string
}

interface ShuviXNetPlugin {
  connect(options: { connId: string; host: string; port: number }): Promise<{ ok: boolean }>
  write(options: { connId: string; base64: string }): Promise<{ ok: boolean }>
  end(options: { connId: string }): Promise<void>
  destroy(options: { connId: string }): Promise<void>
  lookup(options: { name: string }): Promise<{ addresses: string[] }>
  addListener(
    eventName: 'netEvent',
    listenerFunc: (event: NetEventPayload) => void
  ): Promise<PluginListenerHandle>
}

const ShuviXNet = registerPlugin<ShuviXNetPlugin>('ShuviXNet')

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

interface ActiveConn {
  ev: NetConnectionEvents
  paused: boolean
  pendingData: Uint8Array[]
  pendingEnd: boolean
  buffered: number
  destroyed: boolean
}

let connSeq = 0

/**
 * Native iOS NetBackend for unkernel/web powered by Network.framework (NWConnection).
 * Enables direct outbound TCP + DNS from inside the guest Linux sandbox without any external proxy.
 */
export function createIosNetBackend(): NetBackend {
  const active = new Map<string, ActiveConn>()
  let closed = false

  const listenerPromise = ShuviXNet.addListener('netEvent', (event) => {
    const state = active.get(event.connId)
    if (!state || state.destroyed) return

    if (event.type === 'connect') {
      state.ev.onConnect()
    } else if (event.type === 'data' && event.base64) {
      const bytes = base64ToBytes(event.base64)
      if (state.paused) {
        state.pendingData.push(bytes)
      } else {
        state.ev.onData(bytes)
      }
    } else if (event.type === 'end') {
      if (state.paused) {
        state.pendingEnd = true
      } else {
        state.ev.onEnd()
      }
    } else if (event.type === 'drain') {
      state.buffered = Math.max(0, state.buffered - (event.bytes ?? 0))
      state.ev.onDrain()
    } else if (event.type === 'close') {
      active.delete(event.connId)
      state.destroyed = true
      state.ev.onClose(event.error ? new Error(event.error) : null)
    }
  })

  return {
    connect(addr, ev): NetConnection {
      const connId = `tcp-${Date.now()}-${++connSeq}`
      const state: ActiveConn = {
        ev,
        paused: false,
        pendingData: [],
        pendingEnd: false,
        buffered: 0,
        destroyed: false
      }
      active.set(connId, state)

      void listenerPromise
        .then(() => {
          if (state.destroyed || closed) return
          return ShuviXNet.connect({ connId, host: addr.host, port: addr.port })
        })
        .catch((err) => {
          if (state.destroyed) return
          active.delete(connId)
          state.destroyed = true
          ev.onClose(err instanceof Error ? err : new Error(String(err)))
        })

      return {
        write(data: Uint8Array) {
          if (state.destroyed) return
          state.buffered += data.byteLength
          void ShuviXNet.write({ connId, base64: bytesToBase64(data) })
        },
        end() {
          if (state.destroyed) return
          void ShuviXNet.end({ connId })
        },
        destroy() {
          if (state.destroyed) return
          state.destroyed = true
          active.delete(connId)
          void ShuviXNet.destroy({ connId })
        },
        pause() {
          state.paused = true
        },
        resume() {
          if (!state.paused || state.destroyed) return
          state.paused = false
          while (state.pendingData.length > 0 && !state.paused && !state.destroyed) {
            state.ev.onData(state.pendingData.shift()!)
          }
          if (state.pendingEnd && !state.paused && !state.destroyed) {
            state.pendingEnd = false
            state.ev.onEnd()
          }
        },
        get buffered() {
          return state.buffered
        }
      }
    },
    async lookup(name: string): Promise<string[]> {
      const res = await ShuviXNet.lookup({ name })
      return res.addresses ?? []
    },
    close() {
      closed = true
      for (const [connId, state] of active) {
        state.destroyed = true
        void ShuviXNet.destroy({ connId })
      }
      active.clear()
      void listenerPromise.then((h) => h.remove())
    }
  }
}
