/**
 * iOS 端持久化代码模式（`pi-durable/codemode`）的薄沙箱适配器。
 *
 * 业务语义（开关、提示词、MCP 收拢、安全策略、脱敏、投影）全部由共享 `@shuvix/agent-runtime` 负责；
 * 本模块只提供底层的 QuickJS WASM 执行载体：
 * - 在 WKWebView / 浏览器中：每次执行启独立 Web Worker 运行 `iosCodemodeWorker.ts`（`quickjs.wasm`），
 *   不阻塞主线程 UI，执行结束、中止或超时立即 `worker.terminate()`；
 * - 在无 Web Worker 环境（如纯 Node 单测）中：自动回落 `InlineCodemodeSandbox`。
 *
 * 懒单例：从未实际调用 `codemode` 工具时不加载 wasm、不创建 Worker。
 */
import {
  InlineCodemodeSandbox,
  RemoteCodemodeSandbox,
  type CodemodeRemote,
  type CodemodeSandboxBase,
  type CodemodeSandboxBaseOptions,
  type CodemodeWasmModule
} from '@earendil-works/pi-codemode/portable'
import quickjsWasmUrl from 'quickjs-wasi/quickjs.wasm?url'
import type { CodemodeWorkerToHostMessage, HostToCodemodeWorkerMessage } from './iosCodemodeWorker'

export interface CodemodeWorkerLike {
  postMessage(message: HostToCodemodeWorkerMessage): void
  terminate(): void
  addEventListener(type: 'message', listener: (event: { data: unknown }) => void): void
  addEventListener(type: 'error', listener: (event: { message?: string }) => void): void
  addEventListener(type: 'messageerror', listener: () => void): void
  removeEventListener(type: 'message', listener: (event: { data: unknown }) => void): void
  removeEventListener(type: 'error', listener: (event: { message?: string }) => void): void
  removeEventListener(type: 'messageerror', listener: () => void): void
}

export interface WebWorkerCodemodeSandboxOptions extends CodemodeSandboxBaseOptions {
  /** 每次执行创建一个新的 Worker（测试可注入假 Worker） */
  readonly createWorker?: () => CodemodeWorkerLike
  /** 透传给 `RemoteCodemodeSandbox` 的中断预算 */
  readonly interruptBudget?: number
}

function createDefaultWorker(): CodemodeWorkerLike {
  return new Worker(new URL('./iosCodemodeWorker.ts', import.meta.url), {
    type: 'module'
  })
}

function createWorkerRemote(createWorker: () => CodemodeWorkerLike): CodemodeRemote {
  return {
    execute(request, exchange) {
      return new Promise<void>((resolve, reject) => {
        const worker = createWorker()
        let settled = false

        const cleanup = (): void => {
          worker.removeEventListener('message', onMessage)
          worker.removeEventListener('error', onError)
          worker.removeEventListener('messageerror', onMessageError)
          try {
            worker.terminate()
          } catch {
            // ignore
          }
        }

        const finish = (): void => {
          if (settled) return
          settled = true
          cleanup()
          resolve()
        }

        const fail = (error: unknown): void => {
          if (settled) return
          settled = true
          cleanup()
          reject(error instanceof Error ? error : new Error(String(error)))
        }

        const onMessage = (event: { data: unknown }): void => {
          if (settled) return
          const data = event.data as CodemodeWorkerToHostMessage | null | undefined
          if (!data || typeof data !== 'object') return

          if (data.type === 'done') {
            finish()
            return
          }

          if (data.type === 'exchange') {
            const { seq, messages } = data
            void Promise.resolve()
              .then(() => exchange(messages))
              .then(
                (reply) => {
                  if (settled) return
                  if (reply !== null && reply.type === 'stop') {
                    // 宿主已中止 / 超时：直接强杀 Worker，避免同步死循环继续占线程
                    finish()
                    return
                  }
                  try {
                    worker.postMessage({ type: 'reply', seq, reply })
                  } catch (error) {
                    fail(error)
                  }
                },
                (error) => fail(error)
              )
          }
        }

        const onError = (event: { message?: string }): void => {
          fail(new Error(event.message || 'Codemode worker crashed'))
        }

        const onMessageError = (): void => {
          fail(new Error('Codemode worker message deserialization failed'))
        }

        worker.addEventListener('message', onMessage)
        worker.addEventListener('error', onError)
        worker.addEventListener('messageerror', onMessageError)
        try {
          worker.postMessage({ type: 'execute', request })
        } catch (error) {
          fail(error)
        }
      })
    }
  }
}

/** 构造基于浏览器 Web Worker 的 `RemoteCodemodeSandbox`（每次执行独立 Worker） */
export function createWebWorkerCodemodeSandbox(
  options: WebWorkerCodemodeSandboxOptions = {}
): RemoteCodemodeSandbox {
  const { createWorker = createDefaultWorker, ...rest } = options
  return new RemoteCodemodeSandbox({
    ...rest,
    remote: () => createWorkerRemote(createWorker)
  })
}

async function loadInlineQuickJsWasm(): Promise<CodemodeWasmModule> {
  const response = await fetch(quickjsWasmUrl)
  if (!response.ok) {
    throw new Error(`Failed to fetch quickjs.wasm (${response.status})`)
  }
  const bytes = await response.arrayBuffer()
  return await WebAssembly.compile(bytes)
}

let singleton: CodemodeSandboxBase | undefined

/** iOS 宿主共享的 QuickJS 代码模式沙箱（懒单例） */
export function getIosCodemodeSandbox(): CodemodeSandboxBase {
  if (singleton === undefined) {
    if (typeof Worker !== 'undefined') {
      singleton = createWebWorkerCodemodeSandbox()
    } else {
      let cachedWasm: Promise<CodemodeWasmModule> | undefined
      singleton = new InlineCodemodeSandbox({
        wasm: {
          then(onfulfilled, onrejected) {
            cachedWasm ??= loadInlineQuickJsWasm().catch((err) => {
              cachedWasm = undefined
              throw err
            })
            return cachedWasm.then(onfulfilled, onrejected)
          }
        } as Promise<CodemodeWasmModule>
      })
    }
  }
  return singleton
}

/** 关闭并重置 iOS 沙箱单例（宿主重载 / 测试清理时调用） */
export async function closeIosCodemodeSandbox(): Promise<void> {
  const current = singleton
  singleton = undefined
  if (current) {
    await current.close().catch(() => undefined)
  }
}
