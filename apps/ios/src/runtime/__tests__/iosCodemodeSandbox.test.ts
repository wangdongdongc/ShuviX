/**
 * iOS QuickJS Web Worker 代码模式沙箱与 Worker 协议单测（CM-06..CM-11）：
 *
 *   - CM-06：Web Worker 沙箱正常执行、输出收集、3 类监听清理、terminate() 与每次独立实例
 *   - CM-07：工具回呼（单次透传、并发 Promise.all 乱序匹配、工具抛错传播与未捕获清理）
 *   - CM-08：已 aborted 的 signal、运行中 abort() 与 timeoutMs 的 fail-closed 清理
 *   - CM-09：Worker error（有/无 message）、messageerror、exchange reject、postMessage 同步抛错、
 *            terminate() 抛错不掩盖原错误、settled 后重复事件幂等忽略、非法消息忽略
 *   - CM-10：懒单例（有/无 Worker）、退化模式不提前 fetch、fetch 失败清缓存可恢复、close 重置单例
 *   - CM-11：iosCodemodeWorker.ts compileStreaming 回落、fetch !ok 清缓存重试、非法/未知 seq 忽略、正常 done
 */
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { loadQuickJSWasm } from '@earendil-works/pi-codemode'
import {
  InlineCodemodeSandbox,
  RemoteCodemodeSandbox,
  serveCodemodeRemote,
  type CodemodeRemoteMessage,
  type CodemodeRemoteReply
} from '@earendil-works/pi-codemode/portable'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  closeIosCodemodeSandbox,
  createWebWorkerCodemodeSandbox,
  getIosCodemodeSandbox,
  type CodemodeWorkerLike
} from '../iosCodemodeSandbox'
import type { CodemodeWorkerToHostMessage, HostToCodemodeWorkerMessage } from '../iosCodemodeWorker'

const require = createRequire(import.meta.url)
const WASM_PATH = require.resolve('quickjs-wasi/quickjs.wasm')
const WASM_BYTES = readFileSync(WASM_PATH)
const WASM_MODULE = loadQuickJSWasm()

interface TrackedWorker extends CodemodeWorkerLike {
  readonly counts: {
    message: number
    error: number
    messageerror: number
  }
  readonly added: {
    message: number
    error: number
    messageerror: number
  }
  readonly removed: {
    message: number
    error: number
    messageerror: number
  }
  readonly terminateCalls: number
  readonly sentToWorker: HostToCodemodeWorkerMessage[]
  emitMessage(data: unknown): void
  emitError(event: { message?: string }): void
  emitMessageError(): void
}

interface FakeWorkerHooks {
  onPostMessage?: (message: HostToCodemodeWorkerMessage, worker: TrackedWorker) => void
  onTerminate?: () => void
  bridgeRealRemote?: boolean
}

function createTrackedWorker(hooks: FakeWorkerHooks = {}): TrackedWorker {
  const messageListeners = new Set<(event: { data: unknown }) => void>()
  const errorListeners = new Set<(event: { message?: string }) => void>()
  const messageErrorListeners = new Set<() => void>()

  const added = { message: 0, error: 0, messageerror: 0 }
  const removed = { message: 0, error: 0, messageerror: 0 }
  let terminateCalls = 0
  let terminated = false
  const sentToWorker: HostToCodemodeWorkerMessage[] = []

  let nextSeq = 1
  const pendingReplies = new Map<number, (reply: CodemodeRemoteReply) => void>()

  const worker: TrackedWorker = {
    get counts() {
      return {
        message: messageListeners.size,
        error: errorListeners.size,
        messageerror: messageErrorListeners.size
      }
    },
    added,
    removed,
    get terminateCalls() {
      return terminateCalls
    },
    sentToWorker,
    emitMessage(data: unknown) {
      for (const fn of [...messageListeners]) fn({ data })
    },
    emitError(event: { message?: string }) {
      for (const fn of [...errorListeners]) fn(event)
    },
    emitMessageError() {
      for (const fn of [...messageErrorListeners]) fn()
    },
    addEventListener(type: string, listener: (...args: never[]) => void) {
      if (type === 'message') {
        added.message++
        messageListeners.add(listener as (event: { data: unknown }) => void)
      } else if (type === 'error') {
        added.error++
        errorListeners.add(listener as (event: { message?: string }) => void)
      } else if (type === 'messageerror') {
        added.messageerror++
        messageErrorListeners.add(listener as () => void)
      }
    },
    removeEventListener(type: string, listener: (...args: never[]) => void) {
      if (type === 'message') {
        removed.message++
        messageListeners.delete(listener as (event: { data: unknown }) => void)
      } else if (type === 'error') {
        removed.error++
        errorListeners.delete(listener as (event: { message?: string }) => void)
      } else if (type === 'messageerror') {
        removed.messageerror++
        messageErrorListeners.delete(listener as () => void)
      }
    },
    terminate() {
      terminateCalls++
      terminated = true
      hooks.onTerminate?.()
    },
    postMessage(message: HostToCodemodeWorkerMessage) {
      sentToWorker.push(message)
      if (hooks.onPostMessage) {
        hooks.onPostMessage(message, worker)
        return
      }
      if (!hooks.bridgeRealRemote) return

      if (message.type === 'reply') {
        const resolve = pendingReplies.get(message.seq)
        if (resolve) {
          pendingReplies.delete(message.seq)
          resolve(message.reply)
        }
        return
      }

      if (message.type === 'execute') {
        const exchange = (messages: CodemodeRemoteMessage[]): Promise<CodemodeRemoteReply> =>
          new Promise((resolve) => {
            if (terminated) {
              resolve({ type: 'stop' })
              return
            }
            const seq = nextSeq++
            pendingReplies.set(seq, resolve)
            queueMicrotask(() => {
              if (!terminated) {
                worker.emitMessage({
                  type: 'exchange',
                  seq,
                  messages
                } satisfies CodemodeWorkerToHostMessage)
              }
            })
          })

        void serveCodemodeRemote(message.request, exchange, {
          wasm: WASM_MODULE
        })
          .catch(() => undefined)
          .finally(() => {
            queueMicrotask(() => {
              if (!terminated) {
                worker.emitMessage({ type: 'done' } satisfies CodemodeWorkerToHostMessage)
              }
            })
          })
      }
    }
  }

  return worker
}

async function expectCleanedUp(worker: TrackedWorker, expectedTerminateCalls = 1): Promise<void> {
  await vi.waitFor(() => {
    expect(worker.added).toEqual({ message: 1, error: 1, messageerror: 1 })
    expect(worker.removed).toEqual({ message: 1, error: 1, messageerror: 1 })
    expect(worker.counts).toEqual({ message: 0, error: 0, messageerror: 0 })
    expect(worker.terminateCalls).toBe(expectedTerminateCalls)
  })
}

function makeWasmResponse(bytes: Uint8Array = WASM_BYTES): Response {
  const copy = new Uint8Array(bytes.byteLength)
  copy.set(bytes)
  return new Response(copy, {
    status: 200,
    headers: { 'content-type': 'application/wasm' }
  })
}

afterEach(async () => {
  await closeIosCodemodeSandbox()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('createWebWorkerCodemodeSandbox · 正常执行、工具回呼、中止与异常边界（CM-06..CM-09）', () => {
  it('CM-06 正常执行并收集输出，完成后移除 3 类监听并 terminate，连续两次执行各自创建独立 Worker', async () => {
    const workers: TrackedWorker[] = []
    const createWorker = vi.fn(() => {
      const w = createTrackedWorker({ bridgeRealRemote: true })
      workers.push(w)
      return w
    })

    const sandbox = createWebWorkerCodemodeSandbox({ createWorker })

    const res1 = await sandbox.execute(`
      text('hello from text');
      console.log('hello from console');
      return { sum: 1 + 2 };
    `)

    expect(res1.ok).toBe(true)
    if (res1.ok) {
      expect(res1.value).toEqual({ sum: 3 })
      expect(res1.output).toEqual([
        { type: 'text', text: 'hello from text' },
        { type: 'text', text: 'hello from console', console: true }
      ])
    }
    expect(createWorker).toHaveBeenCalledTimes(1)
    await expectCleanedUp(workers[0]!)

    const res2 = await sandbox.execute(`return 'second-run';`)
    expect(res2.ok).toBe(true)
    if (res2.ok) {
      expect(res2.value).toBe('second-run')
    }
    expect(createWorker).toHaveBeenCalledTimes(2)
    expect(workers[1]).not.toBe(workers[0])
    await expectCleanedUp(workers[1]!)
  })

  it('CM-07 工具回呼：单次透传、Promise.all 并发乱序完成精确匹配、工具抛错传播与未捕获清理', async () => {
    const workers: TrackedWorker[] = []
    const echoExec = vi.fn(async (args: unknown) => {
      const { text } = args as { text: string }
      return { echoed: text.toUpperCase() }
    })

    let resolveSlow!: (v: unknown) => void
    let resolveFast!: (v: unknown) => void
    const slowExec = vi.fn(
      () =>
        new Promise((resolve) => {
          resolveSlow = resolve
        })
    )
    const fastExec = vi.fn(
      () =>
        new Promise((resolve) => {
          resolveFast = resolve
        })
    )
    const failExec = vi.fn(async (args: unknown) => {
      const { reason } = args as { reason: string }
      throw new Error(`tool-boom:${reason}`)
    })

    const sandbox = createWebWorkerCodemodeSandbox({
      createWorker: () => {
        const w = createTrackedWorker({ bridgeRealRemote: true })
        workers.push(w)
        return w
      },
      tools: [
        { name: 'echo', execute: echoExec },
        { name: 'slow', execute: slowExec },
        { name: 'fast', execute: fastExec },
        { name: 'fail', execute: failExec }
      ]
    })

    // 1. 单次调用透传参数与结果
    const single = await sandbox.execute(`return await tools.echo({ text: 'ping' });`)
    expect(single.ok).toBe(true)
    if (single.ok) {
      expect(single.value).toEqual({ echoed: 'PING' })
    }
    expect(echoExec).toHaveBeenCalledWith({ text: 'ping' }, expect.any(Object))
    await expectCleanedUp(workers[0]!)

    // 2. 并发 Promise.all 乱序完成（fast 先于 slow 完成）仍精确匹配不串台
    const concurrentPromise = sandbox.execute(`
      const [a, b] = await Promise.all([
        tools.slow({ id: 'first' }),
        tools.fast({ id: 'second' })
      ]);
      return { a, b };
    `)

    // 等待两个工具均被触发后，故意先 resolve fast，再 resolve slow
    await vi.waitFor(() => {
      expect(slowExec).toHaveBeenCalledTimes(1)
      expect(fastExec).toHaveBeenCalledTimes(1)
    })
    resolveFast({ tag: 'FAST' })
    await Promise.resolve()
    resolveSlow({ tag: 'SLOW' })

    const concurrent = await concurrentPromise
    expect(concurrent.ok).toBe(true)
    if (concurrent.ok) {
      expect(concurrent.value).toEqual({
        a: { tag: 'SLOW' },
        b: { tag: 'FAST' }
      })
    }
    await expectCleanedUp(workers[1]!)

    // 3. 工具抛错可被脚本 try/catch 捕获
    const caught = await sandbox.execute(`
      try {
        await tools.fail({ reason: 'handled' });
        return 'unexpected';
      } catch (err) {
        return { caught: err.message };
      }
    `)
    expect(caught.ok).toBe(true)
    if (caught.ok) {
      expect(caught.value).toEqual({ caught: 'tool-boom:handled' })
    }
    await expectCleanedUp(workers[2]!)

    // 4. 工具抛错未捕获 → 执行失败，且仍清理 3 个监听器并 terminate()
    const uncaught = await sandbox.execute(`
      await tools.fail({ reason: 'unhandled' });
      return 'unreachable';
    `)
    expect(uncaught.ok).toBe(false)
    if (!uncaught.ok) {
      expect(uncaught.error.kind).toBe('script')
      expect(uncaught.error.message).toContain('tool-boom:unhandled')
    }
    await expectCleanedUp(workers[3]!)
  })

  it('CM-08 已 aborted 的 signal、运行中 abort() 与 timeoutMs 均触发 fail-closed 清理并正常落定', async () => {
    const workers: TrackedWorker[] = []
    let releasePending: (() => void) | undefined

    const sandbox = createWebWorkerCodemodeSandbox({
      createWorker: () => {
        const w = createTrackedWorker({ bridgeRealRemote: true })
        workers.push(w)
        return w
      },
      tools: [
        {
          name: 'hang',
          execute: (_args, ctx) =>
            new Promise((resolve) => {
              releasePending = () => resolve('done')
              ctx.signal.addEventListener('abort', () => resolve('aborted'), { once: true })
            })
        }
      ]
    })

    // 1. 已 aborted 的 signal
    const preAborted = new AbortController()
    preAborted.abort()
    const preRes = await sandbox.execute(`return 1;`, { signal: preAborted.signal })
    expect(preRes.ok).toBe(false)
    if (!preRes.ok) {
      expect(preRes.error.kind).toBe('aborted')
    }

    // 2. 运行中 abort() → exchange 返回 { type: 'stop' }，宿主立即 finish()、清理 3 个监听并 terminate()
    const workersBeforeAbort = workers.length
    const runningAbort = new AbortController()
    const abortRunPromise = sandbox.execute(`return await tools.hang({});`, {
      signal: runningAbort.signal
    })
    await vi.waitFor(() => {
      expect(workers.length).toBeGreaterThan(workersBeforeAbort)
      expect(releasePending).toBeDefined()
    })
    const abortWorker = workers[workers.length - 1]!
    runningAbort.abort()

    const abortRes = await abortRunPromise
    expect(abortRes.ok).toBe(false)
    if (!abortRes.ok) {
      expect(abortRes.error.kind).toBe('aborted')
    }
    await expectCleanedUp(abortWorker)
    // 宿主不应再向已中止 Worker 回发 reply（因为收到 stop 直接 finish + terminate）
    expect(abortWorker.sentToWorker.filter((m) => m.type === 'reply')).toHaveLength(0)

    // 3. timeoutMs 触发 → 同理 fail-closed 清理并落定 timeout
    const timeoutWorkers: TrackedWorker[] = []
    const timeoutSandbox = createWebWorkerCodemodeSandbox({
      timeoutMs: 60,
      createWorker: () => {
        const w = createTrackedWorker({ bridgeRealRemote: true })
        timeoutWorkers.push(w)
        return w
      },
      tools: [
        {
          name: 'slowTool',
          execute: () => new Promise(() => undefined)
        }
      ]
    })

    const timeoutRes = await timeoutSandbox.execute(`return await tools.slowTool({});`)
    expect(timeoutRes.ok).toBe(false)
    if (!timeoutRes.ok) {
      expect(timeoutRes.error.kind).toBe('timeout')
    }
    expect(timeoutWorkers).toHaveLength(1)
    await expectCleanedUp(timeoutWorkers[0]!)
  })

  it('CM-09 Worker 崩溃（有/无 message）、messageerror、exchange reject、postMessage 同步抛错、terminate 抛错与幂等/非法消息边界', async () => {
    // 1. error（有 message）
    {
      let worker!: TrackedWorker
      const sandbox = createWebWorkerCodemodeSandbox({
        createWorker: () => {
          worker = createTrackedWorker({
            onPostMessage: () => {
              queueMicrotask(() => worker.emitError({ message: 'Out of memory in worker' }))
            }
          })
          return worker
        }
      })
      const res = await sandbox.execute('return 1')
      expect(res.ok).toBe(false)
      if (!res.ok) {
        expect(res.error.kind).toBe('sandbox')
        expect(res.error.message).toContain('Out of memory in worker')
      }
      await expectCleanedUp(worker)
    }

    // 2. error（无 message）→ 默认回退消息
    {
      let worker!: TrackedWorker
      const sandbox = createWebWorkerCodemodeSandbox({
        createWorker: () => {
          worker = createTrackedWorker({
            onPostMessage: () => {
              queueMicrotask(() => worker.emitError({}))
            }
          })
          return worker
        }
      })
      const res = await sandbox.execute('return 1')
      expect(res.ok).toBe(false)
      if (!res.ok) {
        expect(res.error.kind).toBe('sandbox')
        expect(res.error.message).toContain('Codemode worker crashed')
      }
      await expectCleanedUp(worker)
    }

    // 3. messageerror
    {
      let worker!: TrackedWorker
      const sandbox = createWebWorkerCodemodeSandbox({
        createWorker: () => {
          worker = createTrackedWorker({
            onPostMessage: () => {
              queueMicrotask(() => worker.emitMessageError())
            }
          })
          return worker
        }
      })
      const res = await sandbox.execute('return 1')
      expect(res.ok).toBe(false)
      if (!res.ok) {
        expect(res.error.kind).toBe('sandbox')
        expect(res.error.message).toContain('Codemode worker message deserialization failed')
      }
      await expectCleanedUp(worker)
    }

    // 4. exchange reject → fail 并清理
    {
      let worker!: TrackedWorker
      const sandbox = createWebWorkerCodemodeSandbox({
        createWorker: () => {
          worker = createTrackedWorker({
            onPostMessage: () => {
              queueMicrotask(() => {
                // 构造一个在 remoteLauncher.exchange 读取 .type 时抛错的消息对象，使 exchange reject
                const poisoned = {}
                Object.defineProperty(poisoned, 'type', {
                  get() {
                    throw new Error('exchange getter boom')
                  }
                })
                worker.emitMessage({ type: 'exchange', seq: 1, messages: [poisoned] })
              })
            }
          })
          return worker
        }
      })
      const res = await sandbox.execute('return 1')
      expect(res.ok).toBe(false)
      if (!res.ok) {
        expect(res.error.kind).toBe('sandbox')
        expect(res.error.message).toContain('exchange getter boom')
      }
      await expectCleanedUp(worker)
    }

    // 5. postMessage 同步抛错（初始 execute）+ terminate() 抛错不掩盖原错误
    {
      let worker!: TrackedWorker
      const sandbox = createWebWorkerCodemodeSandbox({
        createWorker: () => {
          worker = createTrackedWorker({
            onPostMessage: () => {
              throw new Error('DataCloneError on execute')
            },
            onTerminate: () => {
              throw new Error('terminate boom should be swallowed')
            }
          })
          return worker
        }
      })
      const res = await sandbox.execute('return 1')
      expect(res.ok).toBe(false)
      if (!res.ok) {
        expect(res.error.kind).toBe('sandbox')
        expect(res.error.message).toContain('DataCloneError on execute')
        expect(res.error.message).not.toContain('terminate boom')
      }
      await expectCleanedUp(worker)
    }

    // 6. postMessage 同步抛错（reply 阶段）
    {
      let worker!: TrackedWorker
      const sandbox = createWebWorkerCodemodeSandbox({
        createWorker: () => {
          worker = createTrackedWorker({
            onPostMessage: (msg) => {
              if (msg.type === 'execute') {
                queueMicrotask(() => {
                  worker.emitMessage({
                    type: 'exchange',
                    seq: 1,
                    messages: [{ type: 'started', fingerprint: 'fp' }]
                  })
                })
              } else if (msg.type === 'reply') {
                throw new Error('DataCloneError on reply')
              }
            }
          })
          return worker
        }
      })
      const res = await sandbox.execute('return 1')
      expect(res.ok).toBe(false)
      if (!res.ok) {
        expect(res.error.kind).toBe('sandbox')
        expect(res.error.message).toContain('DataCloneError on reply')
      }
      await expectCleanedUp(worker)
    }

    // 7. 非法消息忽略 + settled 后重复事件幂等忽略
    {
      let worker!: TrackedWorker
      let savedOnMessage: ((event: { data: unknown }) => void) | undefined
      let savedOnError: ((event: { message?: string }) => void) | undefined
      const sandbox = createWebWorkerCodemodeSandbox({
        createWorker: () => {
          const base = createTrackedWorker({ bridgeRealRemote: true })
          // 捕获原始监听器，以便 settled 后手动再触发验证 settled 守卫幂等
          const origAdd = base.addEventListener.bind(base)
          base.addEventListener = ((type: string, listener: (...args: never[]) => void) => {
            if (type === 'message') savedOnMessage = listener as (event: { data: unknown }) => void
            if (type === 'error') savedOnError = listener as (event: { message?: string }) => void
            origAdd(type as 'message', listener as (event: { data: unknown }) => void)
          }) as CodemodeWorkerLike['addEventListener']
          worker = base
          return base
        }
      })

      const runPromise = sandbox.execute(`return 'ok-after-noise';`)
      await vi.waitFor(() => expect(worker).toBeDefined())
      // 发送各种非法消息，均应被忽略，不影响正常执行
      worker.emitMessage(null)
      worker.emitMessage(undefined)
      worker.emitMessage('raw-string')
      worker.emitMessage(42)
      worker.emitMessage({ type: 'unknown-type' })

      const res = await runPromise
      expect(res.ok).toBe(true)
      if (res.ok) {
        expect(res.value).toBe('ok-after-noise')
      }
      await expectCleanedUp(worker, 1)

      // settled 后重复触发原监听器应幂等忽略，不重复 terminate
      savedOnMessage?.({ data: { type: 'done' } })
      savedOnMessage?.({ data: { type: 'exchange', seq: 99, messages: [] } })
      savedOnError?.({ message: 'late error' })
      expect(worker.terminateCalls).toBe(1)
    }
  })
})

describe('getIosCodemodeSandbox / closeIosCodemodeSandbox（CM-10）', () => {
  it('CM-10 有 Worker 时返回 RemoteCodemodeSandbox 单例；closeIosCodemodeSandbox 容错关闭并重置', async () => {
    class FakeGlobalWorker {}
    vi.stubGlobal('Worker', FakeGlobalWorker)

    const s1 = getIosCodemodeSandbox()
    const s2 = getIosCodemodeSandbox()
    expect(s1).toBeInstanceOf(RemoteCodemodeSandbox)
    expect(s2).toBe(s1)

    // close 抛错时仍容错完成并重置单例
    vi.spyOn(s1, 'close').mockRejectedValueOnce(new Error('close failed'))
    await expect(closeIosCodemodeSandbox()).resolves.toBeUndefined()

    const s3 = getIosCodemodeSandbox()
    expect(s3).toBeInstanceOf(RemoteCodemodeSandbox)
    expect(s3).not.toBe(s1)
  })

  it('CM-10 无 Worker 时退化为 InlineCodemodeSandbox，懒加载不提前 fetch，首次 fetch 失败后清缓存下次可恢复', async () => {
    vi.stubGlobal('Worker', undefined)
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response('unavailable', { status: 503 }))
      .mockImplementationOnce(async () => makeWasmResponse())
    vi.stubGlobal('fetch', fetchMock)

    const sandbox = getIosCodemodeSandbox()
    expect(sandbox).toBeInstanceOf(InlineCodemodeSandbox)
    expect(getIosCodemodeSandbox()).toBe(sandbox)
    // 懒加载：仅获取单例时不触发 fetch
    expect(fetchMock).not.toHaveBeenCalled()

    // 首次执行 fetch 返回 503 → 失败并清缓存
    const failed = await sandbox.execute('return 1 + 1;')
    expect(failed.ok).toBe(false)
    if (!failed.ok) {
      expect(failed.error.kind).toBe('sandbox')
      expect(failed.error.message).toContain('503')
    }
    expect(fetchMock).toHaveBeenCalledTimes(1)

    // 下次执行重新 fetch 成功并正常得出结果
    const recovered = await sandbox.execute('return 20 + 22;')
    expect(recovered.ok).toBe(true)
    if (recovered.ok) {
      expect(recovered.value).toBe(42)
    }
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })
})

describe('iosCodemodeWorker.ts 协议分发与 WASM 加载回落（CM-11）', () => {
  async function loadWorkerHarness(fetchMock: typeof fetch) {
    vi.resetModules()
    const messageListeners: Array<(event: MessageEvent<HostToCodemodeWorkerMessage>) => void> = []
    const posted: CodemodeWorkerToHostMessage[] = []

    vi.stubGlobal('fetch', fetchMock)
    vi.stubGlobal(
      'addEventListener',
      vi.fn(
        (type: string, listener: (event: MessageEvent<HostToCodemodeWorkerMessage>) => void) => {
          if (type === 'message') messageListeners.push(listener)
        }
      )
    )
    vi.stubGlobal(
      'postMessage',
      vi.fn((msg: CodemodeWorkerToHostMessage) => {
        posted.push(msg)
      })
    )

    await import('../iosCodemodeWorker')
    expect(messageListeners).toHaveLength(1)
    const dispatch = (data: unknown): void => {
      messageListeners[0]!({ data } as MessageEvent<HostToCodemodeWorkerMessage>)
    }
    return { dispatch, posted }
  }

  it('CM-11 compileStreaming 抛错时回落 arrayBuffer + compile，忽略非法与未知 seq 消息，正常 execute 后发 done', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => makeWasmResponse())
    const compileStreamingSpy = vi
      .spyOn(WebAssembly, 'compileStreaming')
      .mockRejectedValue(new TypeError('Incorrect response MIME type'))
    const compileSpy = vi.spyOn(WebAssembly, 'compile')

    const { dispatch, posted } = await loadWorkerHarness(fetchMock)

    // 非法消息与未知 seq 的 reply 均被安全忽略
    expect(() => dispatch(null)).not.toThrow()
    expect(() => dispatch('invalid')).not.toThrow()
    expect(() => dispatch({ type: 'reply', seq: 9999, reply: null })).not.toThrow()
    expect(posted).toHaveLength(0)

    // 通过 RemoteCodemodeSandbox 走完整协议与 worker 交互
    const sandbox = createWebWorkerCodemodeSandbox({
      createWorker: () => {
        let onMessage: ((event: { data: unknown }) => void) | undefined
        const postedCursor = posted.length
        let delivered = postedCursor
        const flush = (): void => {
          while (delivered < posted.length) {
            const msg = posted[delivered++]!
            onMessage?.({ data: msg })
          }
        }
        const origPostMessage = globalThis.postMessage as unknown as (
          m: CodemodeWorkerToHostMessage
        ) => void
        vi.stubGlobal(
          'postMessage',
          vi.fn((msg: CodemodeWorkerToHostMessage) => {
            origPostMessage(msg)
            queueMicrotask(flush)
          })
        )
        return {
          postMessage: (msg) => dispatch(msg),
          terminate: () => undefined,
          addEventListener: (type, fn) => {
            if (type === 'message') onMessage = fn as (event: { data: unknown }) => void
          },
          removeEventListener: () => {
            onMessage = undefined
          }
        }
      }
    })

    const res = await sandbox.execute('return 6 * 7;')
    expect(res.ok).toBe(true)
    if (res.ok) {
      expect(res.value).toBe(42)
    }
    expect(compileStreamingSpy).toHaveBeenCalledTimes(1)
    expect(compileSpy).toHaveBeenCalledTimes(1)
    await vi.waitFor(() => {
      expect(posted.some((m) => m.type === 'done')).toBe(true)
    })
  })

  it('CM-11 fetch 返回 !ok 时清缓存允许重试，且失败轮次仍兜底发送 done', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response('not found', { status: 404 }))
      .mockImplementationOnce(async () => makeWasmResponse())
    vi.spyOn(WebAssembly, 'compileStreaming').mockRejectedValue(new TypeError('no streaming'))

    const { dispatch, posted } = await loadWorkerHarness(fetchMock)

    const makeBridgeWorker = (): CodemodeWorkerLike => {
      let onMessage: ((event: { data: unknown }) => void) | undefined
      let cursor = posted.length
      const origPostMessage = globalThis.postMessage as unknown as (
        m: CodemodeWorkerToHostMessage
      ) => void
      vi.stubGlobal(
        'postMessage',
        vi.fn((msg: CodemodeWorkerToHostMessage) => {
          origPostMessage(msg)
          queueMicrotask(() => {
            while (cursor < posted.length) {
              const next = posted[cursor++]!
              onMessage?.({ data: next })
            }
          })
        })
      )
      return {
        postMessage: (msg) => dispatch(msg),
        terminate: () => undefined,
        addEventListener: (type, fn) => {
          if (type === 'message') onMessage = fn as (event: { data: unknown }) => void
        },
        removeEventListener: () => {
          onMessage = undefined
        }
      }
    }

    const sandbox = createWebWorkerCodemodeSandbox({ createWorker: makeBridgeWorker })

    // 首次 fetch 返回 404 → sandbox 报错，worker 兜底发 done 且清缓存
    const first = await sandbox.execute('return 1;')
    expect(first.ok).toBe(false)
    if (!first.ok) {
      expect(first.error.kind).toBe('sandbox')
      expect(first.error.message).toContain('404')
    }
    expect(fetchMock).toHaveBeenCalledTimes(1)
    await vi.waitFor(() => {
      expect(posted.filter((m) => m.type === 'done')).toHaveLength(1)
    })

    // 第二次重试 fetch 成功 → 正常执行并发第二个 done
    const second = await sandbox.execute('return "recovered";')
    expect(second.ok).toBe(true)
    if (second.ok) {
      expect(second.value).toBe('recovered')
    }
    expect(fetchMock).toHaveBeenCalledTimes(2)
    await vi.waitFor(() => {
      expect(posted.filter((m) => m.type === 'done')).toHaveLength(2)
    })
  })
})
