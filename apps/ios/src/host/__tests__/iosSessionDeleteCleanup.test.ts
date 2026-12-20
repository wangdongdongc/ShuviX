/**
 * iOS session delete cleanup · concurrent state/ACL/provider writes (preview):
 * - Pausing or failing pending deletion writes in `ios-state.json` keeps session A intact
 *   and allows concurrent ACL/provider writes for session B to succeed cleanly without corruption.
 * - Retrying deletion after failure cleans up session A rows, runtime, ACL, and pending markers,
 *   while preserving session B's ACL and provider updates across reload.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SessionHost, SessionHostDeps } from '@shuvix/agent-runtime'
import { readSessionsFile } from './support/iosProjectFixtures'

const STATE_FILE = 'ios-state.json'
const SETTINGS_FILE = 'ios-settings.json'
const ACL_FILE = 'ios-acl.json'

interface Deferred<T> {
  promise: Promise<T>
  resolve: (value: T | PromiseLike<T>) => void
  reject: (reason?: unknown) => void
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

async function isSettled(promise: Promise<unknown>): Promise<boolean> {
  const sentinel = Symbol('pending')
  const outcome = await Promise.race([
    promise.then(
      () => 'resolved',
      () => 'rejected'
    ),
    new Promise<typeof sentinel>((resolve) => setTimeout(() => resolve(sentinel), 0))
  ])
  return outcome !== sentinel
}

const mocks = vi.hoisted(() => {
  const files = new Map<string, string>()
  const sessionDeletes: string[] = []
  const read = vi.fn(async (path: string) => files.get(path) ?? null)
  const write = vi.fn(async (path: string, content: string) => {
    files.set(path, content)
  })
  return {
    files,
    sessionDeletes,
    read,
    write,
    reset() {
      files.clear()
      sessionDeletes.length = 0
      read.mockReset()
      read.mockImplementation(async (path: string) => files.get(path) ?? null)
      write.mockReset()
      write.mockImplementation(async (path: string, content: string) => {
        files.set(path, content)
      })
    }
  }
})

vi.mock('@capacitor/core', () => ({
  Capacitor: { isNativePlatform: () => false },
  registerPlugin: () => ({
    openExternal: vi.fn(async () => ({ success: true })),
    getProviderSecretsKey: vi.fn(async () => ({ key: '' }))
  })
}))
vi.mock('@earendil-works/pi-ai/providers/all', () => ({
  getBuiltinModels: () => [],
  builtinProviders: () => []
}))
vi.mock('../iosNativeFs', () => ({
  readHostText: (path: string) => mocks.read(path),
  writeHostText: (path: string, content: string) => mocks.write(path, content)
}))
vi.mock('../iosSessionStorage', () => ({
  createIosSessionStorage: () => ({
    openStorage: () => {
      throw new Error('storage not used in this test')
    },
    storageExists: () => false,
    deleteStorage: async () => undefined
  })
}))
vi.mock('../iosRedaction', () => ({
  createIosRedactionHost: async () => ({
    masterKey: new Uint8Array(32).fill(7),
    onError: () => undefined
  })
}))
vi.mock('../iosShellParser', () => ({
  iosShellParser: { ensureReady: async () => undefined, parse: () => null }
}))
vi.mock('../iosLiteLLM', () => ({
  getIosLiteLLMResolver: () => null
}))
vi.mock('../../runtime/iosUnkernelExecDriver', () => ({
  iosUnkernelExecDriver: {
    getStatus: () => ({ state: 'idle' }),
    onStatusChange: () => () => undefined,
    onLog: () => () => undefined,
    ensureClient: async () => ({
      realpath: async (p: string) => p
    }),
    stop: async () => undefined
  }
}))
vi.mock('@shuvix/agent-runtime', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@shuvix/agent-runtime')>()
  return {
    ...actual,
    createSessionHost: (_opts: SessionHostDeps): SessionHost =>
      ({
        get: () => undefined,
        peek: async () => undefined,
        open: async () => {
          throw new Error('open not expected')
        },
        openSessionIds: () => [],
        delete: async (sessionId: string) => {
          mocks.sessionDeletes.push(sessionId)
        },
        closeAll: async () => undefined
      }) as unknown as SessionHost,
    createViewServer: () =>
      ({
        hasSubscribers: () => false,
        attach: () => undefined,
        deleteSession: async () => undefined,
        close: () => undefined
      }) as unknown as ReturnType<typeof actual.createViewServer>
  }
})

function rawState(): Record<string, unknown> {
  const raw = mocks.files.get(STATE_FILE)
  return raw ? (JSON.parse(raw) as Record<string, unknown>) : {}
}

function snapshotHasPendingFor(text: string, sessionId: string): boolean {
  try {
    const parsed = JSON.parse(text) as {
      pendingSessionDeletions?: Array<{ sessionIds?: string[] }>
    }
    return (parsed.pendingSessionDeletions ?? []).some((item) =>
      (item.sessionIds ?? []).includes(sessionId)
    )
  } catch {
    return false
  }
}

async function createApi(): Promise<ShuviXAPI> {
  const { createIosWindowApi } = await import('../iosApiBridge')
  return (await createIosWindowApi()) as unknown as ShuviXAPI
}

async function seedApiWithTwoSessions() {
  mocks.files.set(SETTINGS_FILE, JSON.stringify({}))
  const api = await createApi()
  const a = (await api.session.create({ title: 'A' })).id
  const b = (await api.session.create({ title: 'B' })).id
  await api.session.grantAcl({ id: a, target: '/granted/a', access: 'read' })
  const provider = await api.provider.add({
    name: 'Custom P',
    baseUrl: 'https://initial.local',
    apiKey: 'fake-key',
    apiProtocol: 'openai-completions'
  })
  return { api, a, b, providerId: provider.id }
}

beforeEach(() => {
  mocks.reset()
  vi.resetModules()
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('iOS session delete cleanup · concurrent state/ACL/provider writes (preview)', () => {
  it('DEL-CLEAN-01 pausing final cleanup write allows B ACL/provider writes and preserves B across reload', async () => {
    const { api, a, b, providerId } = await seedApiWithTwoSessions()
    const baseWrite = mocks.write.getMockImplementation()!
    const pauseStarted = deferred<void>()
    const pauseRelease = deferred<void>()
    let paused = false
    mocks.write.mockImplementation(async (path: string, text: string) => {
      if (path === STATE_FILE && !paused && !snapshotHasPendingFor(text, a)) {
        paused = true
        pauseStarted.resolve()
        await pauseRelease.promise
      }
      await baseWrite(path, text)
    })

    const deleting = api.session.delete(a)
    await pauseStarted.promise
    expect(await isSettled(deleting)).toBe(false)

    await expect(
      api.session.grantAcl({ id: b, target: '/granted/b', access: 'write' })
    ).resolves.toMatchObject({ success: true })
    await expect(
      api.provider.updateConfig({ id: providerId, baseUrl: 'https://new.local' })
    ).resolves.toEqual({ success: true })

    pauseRelease.resolve()
    await expect(deleting).resolves.toEqual({ success: true })

    expect(rawState().pendingSessionDeletions).toBeUndefined()
    expect(await api.session.listAcl(a)).toEqual([])
    expect((await api.session.listAcl(b)).some((e) => e.target === '/granted/b')).toBe(true)

    vi.resetModules()
    const reloaded = await createApi()
    expect(await reloaded.session.getById(a)).toBeNull()
    expect((await reloaded.session.listAcl(b)).some((e) => e.target === '/granted/b')).toBe(true)
    expect((await reloaded.provider.getById(providerId))?.baseUrl).toBe('https://new.local')
  })

  it('DEL-CLEAN-02b pending write failure rejects delete without cleaning A, and retry succeeds while keeping B writes', async () => {
    const { api, a, b, providerId } = await seedApiWithTwoSessions()
    const baseWrite = mocks.write.getMockImplementation()!
    const pendingStarted = deferred<void>()
    const pendingGate = deferred<void>()
    let holdNextPending = true
    mocks.write.mockImplementation(async (path: string, text: string) => {
      if (path === STATE_FILE && holdNextPending && snapshotHasPendingFor(text, a)) {
        holdNextPending = false
        pendingStarted.resolve()
        await pendingGate.promise
      }
      await baseWrite(path, text)
    })

    const deleting = api.session.delete(a)
    await pendingStarted.promise
    expect(await isSettled(deleting)).toBe(false)

    await expect(
      api.session.grantAcl({ id: b, target: '/granted/b', access: 'read' })
    ).resolves.toMatchObject({ success: true })
    await expect(
      api.provider.updateConfig({ id: providerId, baseUrl: 'https://new.local' })
    ).resolves.toEqual({ success: true })

    const failure = new Error('pending write failed')
    pendingGate.reject(failure)
    await expect(deleting).rejects.toBe(failure)

    // A is still intact and retryable
    expect(await api.session.getById(a)).not.toBeNull()
    expect((await api.session.listAcl(a)).some((e) => e.target === '/granted/a')).toBe(true)
    expect(mocks.sessionDeletes).toEqual([])
    expect(rawState().pendingSessionDeletions).toBeUndefined()

    // Retry delete succeeds and cleans A's ACL while keeping B's ACL and provider updates
    await expect(api.session.delete(a)).resolves.toEqual({ success: true })
    expect(await api.session.getById(a)).toBeNull()
    expect(readSessionsFile(mocks.files).map((row) => row.id)).toEqual([b])
    expect(mocks.files.get(ACL_FILE)).toBeTruthy()
    expect((await api.session.listAcl(a)).length).toBe(0)
    expect((await api.session.listAcl(b)).some((e) => e.target === '/granted/b')).toBe(true)

    vi.resetModules()
    const reloaded = await createApi()
    expect(await reloaded.session.getById(a)).toBeNull()
    expect((await reloaded.session.listAcl(b)).some((e) => e.target === '/granted/b')).toBe(true)
    expect((await reloaded.provider.getById(providerId))?.baseUrl).toBe('https://new.local')
  })
})
