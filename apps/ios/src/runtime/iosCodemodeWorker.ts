/**
 * iOS 端持久化代码模式（`pi-durable/codemode`）的 Web Worker 执行入口。
 *
 * 与桌面端 `apps/desktop/src/main/services/codemode/worker.ts` 同构，
 * 区别仅在于底层传输：这里运行在浏览器 / WKWebView Web Worker 内，零 `node:*` 依赖，
 * 通过 `@earendil-works/pi-codemode/portable` 的 `serveCodemodeRemote` 驱动 `quickjs-wasi`。
 */
import {
  serveCodemodeRemote,
  type CodemodeRemoteMessage,
  type CodemodeRemoteReply,
  type CodemodeRemoteRequest
} from '@earendil-works/pi-codemode/portable'
import quickjsWasmUrl from 'quickjs-wasi/quickjs.wasm?url'

export type HostToCodemodeWorkerMessage =
  | { type: 'execute'; request: CodemodeRemoteRequest }
  | { type: 'reply'; seq: number; reply: CodemodeRemoteReply }

export type CodemodeWorkerToHostMessage =
  | { type: 'exchange'; seq: number; messages: CodemodeRemoteMessage[] }
  | { type: 'done' }

interface WorkerScopeLike {
  postMessage(message: CodemodeWorkerToHostMessage): void
  addEventListener(
    type: 'message',
    listener: (event: MessageEvent<HostToCodemodeWorkerMessage>) => void
  ): void
}

const workerScope = globalThis as unknown as WorkerScopeLike

let wasmPromise: Promise<WebAssembly.Module> | undefined

/**
 * 懒加载并编译 `quickjs.wasm`：优先 `compileStreaming`，在 Capacitor 自定义协议
 * （`capacitor://localhost`）未返回 `application/wasm` MIME 时自动回落 `arrayBuffer + compile`。
 */
function loadQuickJsWasmModule(): Promise<WebAssembly.Module> {
  if (!wasmPromise) {
    wasmPromise = (async () => {
      const response = await fetch(quickjsWasmUrl)
      if (!response.ok) {
        throw new Error(`Failed to fetch quickjs.wasm (${response.status})`)
      }
      if (typeof WebAssembly.compileStreaming === 'function') {
        try {
          return await WebAssembly.compileStreaming(response.clone())
        } catch {
          // Capacitor custom scheme / 静态服务器可能缺少 application/wasm MIME，回落全量编译
        }
      }
      const bytes = await response.arrayBuffer()
      return await WebAssembly.compile(bytes)
    })().catch((error) => {
      wasmPromise = undefined
      throw error
    })
  }
  return wasmPromise
}

let nextSeq = 1
const pendingReplies = new Map<number, (reply: CodemodeRemoteReply) => void>()

workerScope.addEventListener('message', (event) => {
  const data = event.data
  if (!data || typeof data !== 'object') return

  if (data.type === 'reply') {
    const resolve = pendingReplies.get(data.seq)
    if (resolve) {
      pendingReplies.delete(data.seq)
      resolve(data.reply)
    }
    return
  }

  if (data.type === 'execute') {
    const exchange = (messages: CodemodeRemoteMessage[]): Promise<CodemodeRemoteReply> =>
      new Promise((resolve) => {
        const seq = nextSeq++
        pendingReplies.set(seq, resolve)
        workerScope.postMessage({ type: 'exchange', seq, messages })
      })

    void serveCodemodeRemote(data.request, exchange, {
      wasm: loadQuickJsWasmModule()
    })
      .catch(() => undefined)
      .finally(() => {
        workerScope.postMessage({ type: 'done' })
      })
  }
})
