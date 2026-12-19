// @vitest-environment jsdom

import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createRedactionCrypto } from '@shuvix/agent-runtime'
import type { SandboxStatus } from '../../runtime/iosUnkernelExecDriver'

const STATE_FILE = 'ios-state.json'

interface Deferred<T> {
  promise: Promise<T>
  resolve(value: T): void
  reject(error: unknown): void
}

function deferred<T>(): Deferred<T> {
  let resolvePromise!: (value: T) => void
  let rejectPromise!: (error: unknown) => void
  const promise = new Promise<T>((resolve, reject) => {
    resolvePromise = resolve
    rejectPromise = reject
  })
  return { promise, resolve: resolvePromise, reject: rejectPromise }
}

const mocks = vi.hoisted(() => {
  const files = new Map<string, string>()
  let status: SandboxStatus = { phase: 'running' }
  return {
    files,
    read: vi.fn(),
    write: vi.fn(),
    redaction: vi.fn(),
    driver: {
      getStatus: vi.fn(() => ({ ...status })),
      ensureClient: vi.fn(async () => ({})),
      stop: vi.fn(async () => {
        status = { phase: 'idle' }
      }),
      sync: vi.fn(async () => undefined),
      onStatusChange: vi.fn(() => () => undefined),
      onLog: vi.fn(() => () => undefined)
    },
    reset() {
      files.clear()
      status = { phase: 'running' }
      this.read.mockReset()
      this.write.mockReset()
      this.redaction.mockReset()
      this.read.mockImplementation(async (path: string) => files.get(path) ?? null)
      this.write.mockImplementation(async (path: string, text: string) => {
        files.set(path, text)
      })
      for (const fn of Object.values(this.driver)) fn.mockClear()
    }
  }
})

vi.mock('@capacitor/core', () => ({
  Capacitor: { isNativePlatform: () => false },
  registerPlugin: () => ({ openExternal: vi.fn(async () => ({ success: true })) })
}))
vi.mock('@shuvix/agent-runtime', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@shuvix/agent-runtime')>()
  return {
    ...actual,
    createModelRegistry: vi.fn((options: Parameters<typeof actual.createModelRegistry>[0]) => {
      const registry = actual.createModelRegistry(options)
      // 空目录避免 init 的模型播种在生命周期观测点前合法触发一次 persist。
      vi.spyOn(registry.models, 'getModels').mockReturnValue([])
      return registry
    })
  }
})
vi.mock('@earendil-works/pi-durable/storage/indexeddb', () => ({
  IndexedDbStorage: {
    open: vi.fn(async () => ({})),
    delete: vi.fn(async () => undefined)
  }
}))
vi.mock('../../runtime/iosUnkernelExecDriver', () => ({
  iosUnkernelExecDriver: mocks.driver
}))
vi.mock('../iosNativeFs', () => ({
  readHostText: mocks.read,
  writeHostText: mocks.write,
  removeHostFile: vi.fn(async (path: string) => {
    mocks.files.delete(path)
  })
}))
vi.mock('../iosStreamFetch', () => ({ installIosNativeFetch: vi.fn() }))
vi.mock('../iosLayoutMetrics', () => ({ notifyIosAppReady: vi.fn() }))
vi.mock('../iosRedaction', () => ({ createIosRedactionHost: mocks.redaction }))

import { createIosWindowApi } from '../iosApiBridge'

async function usableRedaction(): Promise<ReturnType<typeof createRedactionCrypto>> {
  return createRedactionCrypto({ key: new Uint8Array(32) })
}

function seedSentinel(): string {
  const sentinel = JSON.stringify({
    providers: [],
    models: [],
    oauthRecords: {},
    projects: [],
    sessions: [],
    unreadSessionIds: [],
    aclEntries: [],
    sentinel: 'do-not-overwrite-before-init-succeeds'
  })
  mocks.files.set(STATE_FILE, sentinel)
  return sentinel
}

function stateWriteCount(): number {
  return mocks.write.mock.calls.filter(([path]) => path === STATE_FILE).length
}

function emitLifecycleEvents(): void {
  window.dispatchEvent(new Event('shuvixBackground'))
  window.dispatchEvent(new Event('shuvixMemoryWarning'))
}

beforeEach(() => {
  mocks.reset()
  mocks.redaction.mockImplementation(usableRedaction)
})

describe('createIosWindowApi · init 成功前的生命周期隔离', () => {
  it('IL-1 晚期 init 拒绝后 background/memory 不写 ios-state、不 sync/stop，sentinel 原样保留', async () => {
    const sentinel = seedSentinel()
    const failure = new Error('late redaction init failed')
    mocks.redaction.mockRejectedValueOnce(failure)

    await expect(createIosWindowApi()).rejects.toBe(failure)
    mocks.write.mockClear()
    mocks.driver.sync.mockClear()
    mocks.driver.stop.mockClear()
    emitLifecycleEvents()
    await Promise.resolve()

    expect(stateWriteCount()).toBe(0)
    expect(mocks.driver.sync).not.toHaveBeenCalled()
    expect(mocks.driver.stop).not.toHaveBeenCalled()
    expect(mocks.files.get(STATE_FILE)).toBe(sentinel)
  })

  it('IL-2 晚期 init 挂住时事件被忽略；成功安装后 background/memory 各响应一次', async () => {
    const sentinel = seedSentinel()
    const started = deferred<void>()
    const release = deferred<void>()
    mocks.redaction.mockImplementationOnce(async () => {
      started.resolve()
      await release.promise
      return await usableRedaction()
    })

    const pending = createIosWindowApi()
    await started.promise
    mocks.write.mockClear()
    emitLifecycleEvents()
    await Promise.resolve()

    expect(stateWriteCount()).toBe(0)
    expect(mocks.driver.sync).not.toHaveBeenCalled()
    expect(mocks.driver.stop).not.toHaveBeenCalled()
    expect(mocks.files.get(STATE_FILE)).toBe(sentinel)

    release.resolve()
    await pending
    mocks.write.mockClear()
    mocks.driver.sync.mockClear()
    mocks.driver.stop.mockClear()

    window.dispatchEvent(new Event('shuvixBackground'))
    await vi.waitFor(() => expect(stateWriteCount()).toBe(1))
    expect(mocks.driver.sync).toHaveBeenCalledTimes(1)
    expect(mocks.files.get(STATE_FILE)).not.toBe(sentinel)

    window.dispatchEvent(new Event('shuvixMemoryWarning'))
    expect(mocks.driver.stop).toHaveBeenCalledTimes(1)
  })
})
