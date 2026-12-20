/**
 * OAuth 1B shared chain over real pi-ai Models + createDbCredentialStore + real 1A
 * ProviderService/ProviderSqliteRepository on a temporary v44 SQLite file with a fake codec.
 * Only synthetic flows/credentials; no real network, Keychain or user data.
 */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import type { SqliteDatabase, SqliteExecutor, SqliteValue } from '@earendil-works/chord/sqlite'
import { createModels, ModelsError, type AuthInteraction } from '@earendil-works/pi-ai'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  createDbCredentialStore,
  PROVIDER_OAUTH_DEVICE_ID_KEY,
  ProviderOAuthCoordinator,
  ProviderOAuthError,
  providerOAuthSafeMessage,
  type ProviderCredentialPort,
  type ProviderOAuthDiagnostic,
  type ProviderOAuthModelsPort,
  type ProviderOAuthSettingsPort,
  type ProviderOAuthUiEvent
} from '@shuvix/agent-runtime'
import {
  ProviderService as SharedProviderService,
  ProviderSqliteRepository,
  type ProviderSecretCodec
} from '@shuvix/app-storage'
import { migrations } from '../../dao/migrations'

type Db = Parameters<(typeof migrations)[number]['up']>[0]
type ProviderListRow = ReturnType<SharedProviderService['listAll']>[number]
type ProviderArg = Parameters<ReturnType<typeof createModels>['setProvider']>[0]
type SettingsPort = ProviderOAuthSettingsPort
type FlowLogin = (
  interaction: AuthInteraction,
  options?: { getDeviceId?: () => string; agentName?: string }
) => Promise<unknown>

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

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve()
  await Promise.resolve()
  await Promise.resolve()
}

async function isSettled(promise: Promise<unknown>): Promise<boolean> {
  let settled = false
  void promise.then(
    () => {
      settled = true
    },
    () => {
      settled = true
    }
  )
  await flushMicrotasks()
  return settled
}

let nextCommitGate: { entered: Deferred<void>; release: Deferred<void> } | undefined

class NodeSqliteDb implements SqliteDatabase {
  constructor(private readonly raw: DatabaseSync) {}
  async exec(sql: string): Promise<void> {
    this.raw.exec(sql)
  }
  async run(sql: string, ...params: SqliteValue[]): Promise<void> {
    this.raw.prepare(sql).run(...(params as SQLInputValue[]))
  }
  async runCounted(sql: string, ...params: SqliteValue[]): Promise<number> {
    return Number(this.raw.prepare(sql).run(...(params as SQLInputValue[])).changes)
  }
  async get<T extends object>(sql: string, ...params: SqliteValue[]): Promise<T | undefined> {
    return this.raw.prepare(sql).get(...(params as SQLInputValue[])) as T | undefined
  }
  async all<T extends object>(sql: string, ...params: SqliteValue[]): Promise<T[]> {
    return this.raw.prepare(sql).all(...(params as SQLInputValue[])) as T[]
  }
  async close(): Promise<void> {
    if (this.raw.isOpen) this.raw.close()
  }
  async transaction<T>(callback: (transaction: SqliteExecutor) => Promise<T>): Promise<T> {
    const gate = nextCommitGate
    nextCommitGate = undefined
    this.raw.exec('BEGIN IMMEDIATE')
    try {
      const result = await callback(this as unknown as SqliteExecutor)
      if (gate) {
        gate.entered.resolve()
        await gate.release.promise
      }
      this.raw.exec('COMMIT')
      return result
    } catch (error) {
      this.raw.exec('ROLLBACK')
      throw error
    }
  }
}

const codec: ProviderSecretCodec = {
  encrypt: (plaintext) =>
    plaintext ? `oauth-real-enc:${Buffer.from(plaintext).toString('base64')}` : '',
  decrypt: (ciphertext) =>
    ciphertext.startsWith('oauth-real-enc:')
      ? Buffer.from(ciphertext.slice('oauth-real-enc:'.length), 'base64').toString()
      : undefined
}

function fakeCredential(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: 'oauth',
    access: 'fake-real-access-token',
    refresh: 'fake-real-refresh-token',
    expires: Date.now() + 60 * 60 * 1000,
    ...overrides
  }
}

function fakeFutureJson(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify(fakeCredential(overrides))
}

let tempDir = ''
let dbPath = ''
let db: DatabaseSync | undefined
let reader: DatabaseSync | undefined
let shared: SharedProviderService | undefined
let notifications = 0

async function openService(applyMigrations: boolean): Promise<SharedProviderService> {
  if (db?.isOpen) db.close()
  reader?.close()
  reader = undefined
  db = new DatabaseSync(dbPath)
  if (applyMigrations) {
    db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON')
    for (const migration of migrations) migration.up(db as unknown as Db)
  } else {
    db.exec('PRAGMA foreign_keys = ON')
  }
  reader = new DatabaseSync(dbPath, { readOnly: true })
  notifications = 0
  nextCommitGate = undefined
  const service = new SharedProviderService({
    repository: new ProviderSqliteRepository(new NodeSqliteDb(db)),
    codec,
    now: () => 1000,
    notifyChanged: () => {
      notifications += 1
    },
    capabilityResolver: null,
    getBuiltinModels: () => [],
    modelsAuth: { getAuth: async () => undefined }
  })
  await service.initialize()
  shared = service
  return service
}

function builtinRow(service: SharedProviderService, slug: string): ProviderListRow {
  const row = service
    .listAll()
    .find((candidate) => candidate.isBuiltin === 1 && candidate.name.toLowerCase() === slug)
  if (!row) throw new Error(`Missing seeded builtin provider: ${slug}`)
  return row
}

function durableOAuth(rowId: string): boolean {
  const row = reader?.prepare('SELECT oauth FROM providers WHERE id = ?').get(rowId) as
    | { oauth?: unknown }
    | undefined
  return typeof row?.oauth === 'string' && row.oauth.length > 0
}

function createFakeSettings(
  options: {
    initial?: Record<string, string>
    setImpl?: (key: string, value: string) => Promise<void> | void
    failSetOnce?: boolean
  } = {}
): {
  settings: SettingsPort
  map: Map<string, string>
  set: ReturnType<typeof vi.fn>
  get: (key: string) => string | undefined
} {
  const map = new Map(Object.entries(options.initial ?? {}))
  let failOnce = options.failSetOnce ?? false
  const set = vi.fn(async (key: string, value: string) => {
    if (options.setImpl) {
      await options.setImpl(key, value)
      map.set(key, value)
      return
    }
    if (failOnce) {
      failOnce = false
      throw new Error('settings write failed fake-settings-secret')
    }
    map.set(key, value)
  })
  const get = vi.fn((key: string) => map.get(key))
  const settings = {
    get,
    getOptimistic: vi.fn((key: string) => map.get(key)),
    set
  } as unknown as SettingsPort
  return { settings, map, set, get }
}

function createRealModels(
  service: SharedProviderService,
  options: {
    slug?: string
    flow?: FlowLogin
    portOverride?: Partial<ProviderCredentialPort>
  } = {}
): {
  models: ReturnType<typeof createModels>
  store: ReturnType<typeof createDbCredentialStore>
  flow: FlowLogin
  port: ProviderCredentialPort
} {
  const basePort = service.credentialPort()
  const port = { ...basePort, ...options.portOverride } as ProviderCredentialPort
  const store = createDbCredentialStore(port)
  const models = createModels({
    credentials: store,
    authContext: {
      env: async () => undefined,
      fileExists: async () => false
    }
  })
  const slug = options.slug ?? 'xai'
  const flow: FlowLogin = options.flow ?? (async () => fakeCredential())
  const provider = {
    id: slug,
    name: `${slug} fake`,
    auth: {
      oauth: {
        name: 'Fake OAuth',
        login: flow,
        refresh: async (credential: unknown) => credential,
        toAuth: async (credential: { access?: string }) => ({
          apiKey: credential.access ?? ''
        })
      }
    },
    getModels: () => []
  } as unknown as ProviderArg
  models.setProvider(provider)
  return { models, store, flow, port }
}

function createCoordinator(
  service: SharedProviderService,
  models: ReturnType<typeof createRealModels>['models'],
  store: ReturnType<typeof createRealModels>['store'],
  settings: SettingsPort,
  options: {
    supportedSlugs?: readonly string[]
    openExternal?: (url: string) => void | Promise<unknown>
    loginTimeoutMs?: number
  } = {}
): { coordinator: ProviderOAuthCoordinator; diagnostics: ProviderOAuthDiagnostic[] } {
  const diagnostics: ProviderOAuthDiagnostic[] = []
  const coordinator = new ProviderOAuthCoordinator({
    models: () => models as unknown as ProviderOAuthModelsPort,
    port: () => service.credentialPort() as unknown as ProviderCredentialPort,
    credentialStore: () => store,
    settings,
    supportedSlugs: options.supportedSlugs,
    openExternal: options.openExternal,
    onDiagnostic: (event) => diagnostics.push(event),
    loginTimeoutMs: options.loginTimeoutMs ?? 0
  })
  return { coordinator, diagnostics }
}

beforeEach(async () => {
  tempDir = await mkdtemp(join(tmpdir(), 'shuvix-oauth-real-models-'))
  dbPath = join(tempDir, 'shuvix.db')
  shared = undefined
  await openService(true)
})

afterEach(async () => {
  if (db?.isOpen) db.close()
  reader?.close()
  db = undefined
  reader = undefined
  shared = undefined
  nextCommitGate = undefined
  if (tempDir) {
    await rm(tempDir, { recursive: true, force: true })
    tempDir = ''
  }
  vi.restoreAllMocks()
})

describe('OAuth 1B real Models + real credential store + v44 ProviderService', () => {
  it('O1-01a flow-phase cancel ignores late flow success, writes nothing, finished once and retry succeeds', async () => {
    const service = shared!
    const row = builtinRow(service, 'xai')
    const flowEntered = deferred<void>()
    const releaseLateFlow = deferred<void>()
    let mode: 'hang' | 'ok' = 'hang'
    const real = createRealModels(service, {
      slug: 'xai',
      flow: async () => {
        if (mode === 'hang') {
          flowEntered.resolve()
          await releaseLateFlow.promise
        }
        return fakeCredential()
      }
    })
    const settings = createFakeSettings()
    const { coordinator } = createCoordinator(service, real.models, real.store, settings.settings)
    const events: ProviderOAuthUiEvent[] = []
    const loginPromise = coordinator.login(row.id, (event) => events.push(event), {
      owner: 'owner-a'
    })
    await flowEntered.promise
    expect(await coordinator.status(row.id)).toMatchObject({ pending: true })
    expect(coordinator.cancelLogin(row.id, 'owner-a')).toBe(true)
    await expect(loginPromise).resolves.toEqual({
      success: false,
      error: providerOAuthSafeMessage('cancelled'),
      cancelled: true,
      code: 'cancelled'
    })
    expect(events.filter((event) => event.kind === 'finished')).toHaveLength(1)
    expect(await coordinator.status(row.id)).toMatchObject({ pending: false })
    expect(notifications).toBe(0)
    expect(durableOAuth(row.id)).toBe(false)
    expect(service.readOAuthCredential(row.id)).toBeUndefined()

    // Late flow resolution after cancel must not write.
    releaseLateFlow.resolve()
    await flushMicrotasks()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(notifications).toBe(0)
    expect(durableOAuth(row.id)).toBe(false)

    mode = 'ok'
    await expect(coordinator.login(row.id, () => undefined)).resolves.toEqual({ success: true })
    expect(durableOAuth(row.id)).toBe(true)
    expect(service.getById(row.id)?.oauthConnected).toBe(1)
    expect(notifications).toBe(1)
  })

  it('O1-01b timeout ignores late flow success and O1-01c dispose cancels flow phase without writes', async () => {
    const service = shared!
    const kimi = builtinRow(service, 'kimi-coding')
    const timeoutEntered = deferred<void>()
    const timeoutRelease = deferred<void>()
    const timeoutModels = createRealModels(service, {
      slug: 'kimi-coding',
      flow: async () => {
        timeoutEntered.resolve()
        await timeoutRelease.promise
        return fakeCredential()
      }
    })
    const timeoutSettings = createFakeSettings()
    const timeout = createCoordinator(
      service,
      timeoutModels.models,
      timeoutModels.store,
      timeoutSettings.settings,
      { loginTimeoutMs: 25 }
    )
    const timeoutEvents: ProviderOAuthUiEvent[] = []
    const timeoutPromise = timeout.coordinator.login(kimi.id, (event) => timeoutEvents.push(event))
    await timeoutEntered.promise
    await expect(timeoutPromise).resolves.toEqual({
      success: false,
      error: providerOAuthSafeMessage('timeout'),
      code: 'timeout'
    })
    expect(timeoutEvents.filter((event) => event.kind === 'finished')).toHaveLength(1)
    expect(await timeout.coordinator.status(kimi.id)).toMatchObject({ pending: false })
    timeoutRelease.resolve()
    await flushMicrotasks()
    expect(notifications).toBe(0)
    expect(durableOAuth(kimi.id)).toBe(false)

    const xai = builtinRow(service, 'xai')
    const disposeEntered = deferred<void>()
    const disposeRelease = deferred<void>()
    const disposeModels = createRealModels(service, {
      slug: 'xai',
      flow: async () => {
        disposeEntered.resolve()
        await disposeRelease.promise
        return fakeCredential()
      }
    })
    const disposeSettings = createFakeSettings()
    const disposed = createCoordinator(
      service,
      disposeModels.models,
      disposeModels.store,
      disposeSettings.settings
    )
    const disposeEvents: ProviderOAuthUiEvent[] = []
    const disposePromise = disposed.coordinator.login(xai.id, (event) => disposeEvents.push(event))
    await disposeEntered.promise
    disposed.coordinator.dispose()
    await expect(disposePromise).resolves.toMatchObject({
      success: false,
      code: 'cancelled',
      cancelled: true
    })
    expect(disposeEvents.filter((event) => event.kind === 'finished')).toHaveLength(1)
    disposeRelease.resolve()
    await flushMicrotasks()
    expect(notifications).toBe(0)
    expect(durableOAuth(xai.id)).toBe(false)
    await expect(disposed.coordinator.login(xai.id, () => undefined)).resolves.toMatchObject({
      code: 'disposed'
    })
  })

  it('O1-02/03 SQL COMMIT gate: cancel is deferred during write confirmation, commit persists once/success; busy; write failure persistence no event', async () => {
    const service = shared!
    const row = builtinRow(service, 'xai')
    const gate = { entered: deferred<void>(), release: deferred<void>() }
    const real = createRealModels(service, { slug: 'xai' })
    const settings = createFakeSettings()
    const { coordinator, diagnostics } = createCoordinator(
      service,
      real.models,
      real.store,
      settings.settings
    )
    const events: ProviderOAuthUiEvent[] = []
    nextCommitGate = gate
    const loginPromise = coordinator.login(row.id, (event) => events.push(event), {
      owner: 'owner-a'
    })
    await gate.entered.promise
    expect(await isSettled(loginPromise)).toBe(false)
    expect(await coordinator.status(row.id)).toMatchObject({ pending: true })
    expect(events.some((event) => event.kind === 'finished')).toBe(false)
    expect(durableOAuth(row.id)).toBe(false)
    expect(service.readOAuthCredential(row.id)).toBeUndefined()

    expect(coordinator.cancelLogin(row.id, 'owner-a')).toBe(true)
    expect(await isSettled(loginPromise)).toBe(false)
    expect(await coordinator.status(row.id)).toMatchObject({ pending: true })
    expect(events.some((event) => event.kind === 'finished')).toBe(false)
    expect(durableOAuth(row.id)).toBe(false)
    await expect(
      coordinator.login(row.id, () => undefined, { owner: 'owner-a' })
    ).resolves.toMatchObject({ code: 'busy' })

    gate.release.resolve()
    await expect(loginPromise).resolves.toEqual({ success: true })
    expect(durableOAuth(row.id)).toBe(true)
    expect(service.getById(row.id)?.oauthConnected).toBe(1)
    expect(notifications).toBe(1)
    expect(events.filter((event) => event.kind === 'finished')).toHaveLength(1)
    expect(await coordinator.status(row.id)).toMatchObject({ pending: false })
    expect(diagnostics.at(-1)?.operation).toBe('oauth-login')
    expect(diagnostics.at(-1)?.code).toBeUndefined()

    // Write failure: persistence error, no commit/event, finished once.
    await expect(
      createCoordinator(service, real.models, real.store, settings.settings).coordinator.logout(
        row.id
      )
    ).resolves.toBeUndefined()
    notifications = 0
    const failing = createRealModels(service, {
      slug: 'xai',
      portOverride: {
        saveOAuth: async () => {
          throw new Error('raw save failure fake-save-secret')
        }
      }
    })
    const failingCoord = createCoordinator(
      service,
      failing.models,
      failing.store,
      createFakeSettings().settings
    )
    const failEvents: ProviderOAuthUiEvent[] = []
    await expect(
      failingCoord.coordinator.login(row.id, (event) => failEvents.push(event))
    ).resolves.toEqual({
      success: false,
      error: providerOAuthSafeMessage('persistence'),
      code: 'persistence'
    })
    expect(notifications).toBe(0)
    expect(durableOAuth(row.id)).toBe(false)
    expect(failEvents.filter((event) => event.kind === 'finished')).toHaveLength(1)
    expect(JSON.stringify(failingCoord.diagnostics)).not.toContain('fake-save-secret')
    expect(failingCoord.diagnostics.at(-1)).toMatchObject({
      operation: 'oauth-login',
      providerId: row.id,
      slug: 'xai',
      code: 'persistence'
    })
  })

  it('O1-04 post-write readOAuth failure still returns success, durable once, one event', async () => {
    const service = shared!
    const row = builtinRow(service, 'xai')
    const basePort = service.credentialPort()
    let failReadOnce = false
    let readThrew = 0
    const wrappedPort = {
      ...basePort,
      saveOAuth: async (rowId: string, json: string) => {
        await basePort.saveOAuth(rowId, json)
        failReadOnce = true
      },
      readOAuth: (rowId: string) => {
        if (failReadOnce) {
          failReadOnce = false
          readThrew += 1
          throw new Error('post-write read failure fake-read-secret')
        }
        return basePort.readOAuth(rowId)
      }
    }
    const real = createRealModels(service, {
      slug: 'xai',
      portOverride: wrappedPort
    })
    const settings = createFakeSettings()
    const { coordinator, diagnostics } = createCoordinator(
      service,
      real.models,
      real.store,
      settings.settings
    )
    const events: ProviderOAuthUiEvent[] = []
    await expect(coordinator.login(row.id, (event) => events.push(event))).resolves.toEqual({
      success: true
    })
    expect(readThrew).toBeGreaterThanOrEqual(1)
    expect(durableOAuth(row.id)).toBe(true)
    expect(notifications).toBe(1)
    expect(events.filter((event) => event.kind === 'finished')).toHaveLength(1)
    expect(diagnostics.at(-1)?.code).toBeUndefined()
    expect(JSON.stringify(diagnostics)).not.toContain('fake-read-secret')

    await openService(false)
    expect(shared!.readOAuthCredential(row.id)).toBeTruthy()
  })

  it('O1-06a logout during flow phase cancels flow and late resolution never resurrects; API key retained', async () => {
    const service = shared!
    const row = builtinRow(service, 'xai')
    const apiKey = 'fake-flow-logout-api-key'
    await service.updateProviderConfig(row.id, { apiKey })
    notifications = 0
    const entered = deferred<void>()
    const release = deferred<void>()
    const real = createRealModels(service, {
      slug: 'xai',
      flow: async () => {
        entered.resolve()
        await release.promise
        return fakeCredential()
      }
    })
    const settings = createFakeSettings()
    const { coordinator } = createCoordinator(service, real.models, real.store, settings.settings)
    const events: ProviderOAuthUiEvent[] = []
    const loginPromise = coordinator.login(row.id, (event) => events.push(event), {
      owner: 'owner-a'
    })
    await entered.promise
    await expect(coordinator.logout(row.id)).resolves.toBeUndefined()
    await expect(loginPromise).resolves.toMatchObject({
      success: false,
      code: 'cancelled',
      cancelled: true
    })
    expect(events.filter((event) => event.kind === 'finished')).toHaveLength(1)
    expect(durableOAuth(row.id)).toBe(false)
    release.resolve()
    await flushMicrotasks()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(durableOAuth(row.id)).toBe(false)
    expect(service.getById(row.id)).toMatchObject({ apiKey, oauthConnected: 0 })
    expect(notifications).toBe(0)
  })

  it('O1-06b logout waits write-confirmation commit then clears (no late resurrection), API key kept; clear failure fixed persistence retry', async () => {
    const service = shared!
    const row = builtinRow(service, 'xai')
    const apiKey = 'fake-write-logout-api-key'
    await service.updateProviderConfig(row.id, { apiKey })
    notifications = 0
    const gate = { entered: deferred<void>(), release: deferred<void>() }
    const real = createRealModels(service, { slug: 'xai' })
    const settings = createFakeSettings()
    const { coordinator } = createCoordinator(service, real.models, real.store, settings.settings)
    const events: ProviderOAuthUiEvent[] = []
    nextCommitGate = gate
    const loginPromise = coordinator.login(row.id, (event) => events.push(event), {
      owner: 'owner-a'
    })
    await gate.entered.promise
    const logoutPromise = coordinator.logout(row.id)
    expect(await isSettled(logoutPromise)).toBe(false)
    expect(await isSettled(loginPromise)).toBe(false)
    expect(durableOAuth(row.id)).toBe(false)
    gate.release.resolve()
    await expect(loginPromise).resolves.toEqual({ success: true })
    await expect(logoutPromise).resolves.toBeUndefined()
    expect(durableOAuth(row.id)).toBe(false)
    expect(service.getById(row.id)).toMatchObject({ apiKey, oauthConnected: 0 })
    expect(notifications).toBe(2)
    expect(events.filter((event) => event.kind === 'finished')).toHaveLength(1)

    await service.saveOAuthCredential(row.id, fakeFutureJson())
    notifications = 0
    let failClearOnce = true
    const failedClear = createRealModels(service, {
      slug: 'xai',
      portOverride: {
        clearOAuth: async (rowId: string) => {
          if (failClearOnce) {
            failClearOnce = false
            throw new Error('clear failure fake-clear-secret')
          }
          await service.credentialPort().clearOAuth(rowId)
        }
      }
    })
    const failedCoord = createCoordinator(
      service,
      failedClear.models,
      failedClear.store,
      createFakeSettings().settings
    )
    const logoutError = await failedCoord.coordinator.logout(row.id).catch((error) => error)
    expect(logoutError).toBeInstanceOf(ProviderOAuthError)
    expect(logoutError).toMatchObject({
      name: 'ProviderOAuthError',
      code: 'persistence',
      message: providerOAuthSafeMessage('persistence')
    })
    expect((logoutError as { cause?: unknown }).cause).toBeUndefined()
    expect(String(logoutError)).not.toContain('fake-clear-secret')
    expect(JSON.stringify(failedCoord.diagnostics)).not.toContain('fake-clear-secret')
    expect(durableOAuth(row.id)).toBe(true)
    expect(notifications).toBe(0)

    await expect(failedCoord.coordinator.logout(row.id)).resolves.toBeUndefined()
    expect(durableOAuth(row.id)).toBe(false)
    expect(service.getById(row.id)).toMatchObject({ apiKey, oauthConnected: 0 })
    expect(notifications).toBe(1)
  })

  it('O1-07 disposed old coordinator and new Models/store on same service: logout does not bypass in-flight commit; reopen consistent', async () => {
    const service = shared!
    const row = builtinRow(service, 'xai')
    const apiKey = 'fake-dispose-api-key'
    await service.updateProviderConfig(row.id, { apiKey })
    notifications = 0
    const gate = { entered: deferred<void>(), release: deferred<void>() }
    const first = createRealModels(service, { slug: 'xai' })
    const settings1 = createFakeSettings()
    const firstCoord = createCoordinator(service, first.models, first.store, settings1.settings)
    const events: ProviderOAuthUiEvent[] = []
    nextCommitGate = gate
    const loginPromise = firstCoord.coordinator.login(row.id, (event) => events.push(event))
    await gate.entered.promise
    firstCoord.coordinator.dispose()
    expect(await isSettled(loginPromise)).toBe(false)

    const second = createRealModels(service, { slug: 'xai' })
    const settings2 = createFakeSettings()
    const secondCoord = createCoordinator(service, second.models, second.store, settings2.settings)
    const logoutPromise = secondCoord.coordinator.logout(row.id)
    await flushMicrotasks()
    expect(await isSettled(logoutPromise)).toBe(false)
    expect(durableOAuth(row.id)).toBe(false)
    expect(await isSettled(loginPromise)).toBe(false)

    gate.release.resolve()
    await expect(loginPromise).resolves.toEqual({ success: true })
    await expect(logoutPromise).resolves.toBeUndefined()
    expect(durableOAuth(row.id)).toBe(false)
    expect(service.getById(row.id)).toMatchObject({ apiKey, oauthConnected: 0 })
    expect(events.filter((event) => event.kind === 'finished')).toHaveLength(1)

    await openService(false)
    expect(shared!.readOAuthCredential(row.id)).toBeUndefined()
    expect(shared!.getById(row.id)).toMatchObject({ apiKey, oauthConnected: 0 })
  })

  it('O2-01 untrusted ProviderOAuthError free message, flow ModelsError(auth,cause), unresolved row id diagnostics are safe', async () => {
    const service = shared!
    const row = builtinRow(service, 'xai')
    const secret = 'free-message-secret-sentinel'
    const badTyped = createRealModels(service, {
      slug: 'xai',
      flow: async () => {
        throw new ProviderOAuthError('validation', secret)
      }
    })
    const typedCoord = createCoordinator(
      service,
      badTyped.models,
      badTyped.store,
      createFakeSettings().settings
    )
    const typedEvents: ProviderOAuthUiEvent[] = []
    const typedResult = await typedCoord.coordinator.login(row.id, (event) =>
      typedEvents.push(event)
    )
    expect(typedResult).toEqual({
      success: false,
      error: providerOAuthSafeMessage('validation'),
      code: 'validation'
    })
    expect(JSON.stringify(typedResult)).not.toContain(secret)
    expect(JSON.stringify(typedCoord.diagnostics)).not.toContain(secret)
    expect(typedEvents.filter((event) => event.kind === 'finished')).toHaveLength(1)
    expect(durableOAuth(row.id)).toBe(false)
    expect(notifications).toBe(0)
    expect(typedCoord.diagnostics.at(-1)).toMatchObject({
      operation: 'oauth-login',
      providerId: row.id,
      slug: 'xai',
      code: 'validation'
    })

    const upstreamAuth = createRealModels(service, {
      slug: 'xai',
      flow: async () => {
        throw new ModelsError('auth', `flow auth failure ${secret}`, {
          cause: new TypeError(`network cause ${secret}`)
        })
      }
    })
    const authCoord = createCoordinator(
      service,
      upstreamAuth.models,
      upstreamAuth.store,
      createFakeSettings().settings
    )
    const authResult = await authCoord.coordinator.login(row.id, () => undefined)
    expect(authResult).toEqual({
      success: false,
      error: providerOAuthSafeMessage('http'),
      code: 'http'
    })
    expect(JSON.stringify(authResult)).not.toContain(secret)
    expect(JSON.stringify(authCoord.diagnostics)).not.toContain(secret)
    expect(authCoord.diagnostics.at(-1)).toMatchObject({
      operation: 'oauth-login',
      code: 'http'
    })

    const unresolved = 'missing-provider-row-secret'
    await expect(typedCoord.coordinator.login(unresolved, () => undefined)).resolves.toEqual({
      success: false,
      error: providerOAuthSafeMessage('unsupported'),
      code: 'unsupported'
    })
    const unresolvedDiagnostic = typedCoord.diagnostics.at(-1)
    expect(unresolvedDiagnostic).toMatchObject({
      operation: 'oauth-login',
      code: 'unsupported',
      message: providerOAuthSafeMessage('unsupported')
    })
    expect(unresolvedDiagnostic?.providerId).toBeUndefined()
    expect(JSON.stringify(typedCoord.diagnostics)).not.toContain(unresolved)
  })

  it('O2-02 owner default/wrong strictness and synchronous cancel inside notify opens no browser and writes nothing', async () => {
    const service = shared!
    const row = builtinRow(service, 'xai')
    const promptEvents: ProviderOAuthUiEvent[] = []
    const promptAnswer = deferred<string>()
    const promptReal = createRealModels(service, {
      slug: 'xai',
      flow: async (interaction) => {
        const value = await interaction.prompt({ type: 'text', message: 'Enter code' })
        promptAnswer.resolve(value)
        return fakeCredential()
      }
    })
    const promptCoord = createCoordinator(
      service,
      promptReal.models,
      promptReal.store,
      createFakeSettings().settings
    )
    const promptLogin = promptCoord.coordinator.login(row.id, (event) => promptEvents.push(event))
    await vi.waitFor(() => expect(promptEvents.some((event) => event.kind === 'prompt')).toBe(true))
    const promptEvent = promptEvents.find((event) => event.kind === 'prompt')
    if (!promptEvent || promptEvent.kind !== 'prompt') throw new Error('missing prompt')
    expect(
      promptCoord.coordinator.answerPrompt(row.id, promptEvent.promptId, 'wrong', 'other')
    ).toBe(false)
    expect(promptCoord.coordinator.answerPrompt(row.id, promptEvent.promptId, 'default-ok')).toBe(
      true
    )
    await expect(promptLogin).resolves.toEqual({ success: true })
    await expect(promptAnswer.promise).resolves.toBe('default-ok')
    expect(promptCoord.coordinator.answerPrompt(row.id, promptEvent.promptId, 'late')).toBe(false)

    const kimi = builtinRow(service, 'kimi-coding')
    await promptCoord.coordinator.logout(row.id)
    notifications = 0
    let opened = 0
    const cancelEvents: ProviderOAuthUiEvent[] = []
    const cancelReal = createRealModels(service, {
      slug: 'kimi-coding',
      flow: async (interaction) => {
        interaction.notify({ type: 'auth_url', url: 'https://consent.example.test/start' })
        // Deliberately ignore abort and return a valid credential late.
        return fakeCredential()
      }
    })
    const cancelCoord = createCoordinator(
      service,
      cancelReal.models,
      cancelReal.store,
      createFakeSettings().settings,
      {
        openExternal: () => {
          opened += 1
        }
      }
    )
    const result = await cancelCoord.coordinator.login(
      kimi.id,
      (event) => {
        cancelEvents.push(event)
        if (event.kind === 'auth_url') {
          expect(cancelCoord.coordinator.cancelLogin(kimi.id, 'owner-a')).toBe(true)
        }
      },
      {
        owner: 'owner-a',
        openExternal: () => {
          opened += 1
        }
      }
    )
    expect(result).toEqual({
      success: false,
      error: providerOAuthSafeMessage('cancelled'),
      cancelled: true,
      code: 'cancelled'
    })
    expect(opened).toBe(0)
    expect(cancelEvents.filter((event) => event.kind === 'finished')).toHaveLength(1)
    expect(durableOAuth(kimi.id)).toBe(false)
    expect(notifications).toBe(0)
  })

  it('O2-03a OpenAI gating: pending settings blocks flow; cancel/timeout reuse same candidate retry; failure fixed persistence', async () => {
    const service = shared!
    const openai = builtinRow(service, 'openai')
    const gate = deferred<void>()
    const seenIds: string[] = []
    let flowCalls = 0
    const settingsStarted = deferred<void>()
    const settings = createFakeSettings({
      setImpl: async () => {
        settingsStarted.resolve()
        await gate.promise
      }
    })
    const real = createRealModels(service, {
      slug: 'openai',
      flow: async (_interaction, options) => {
        flowCalls += 1
        const id = options?.getDeviceId?.()
        if (id) seenIds.push(id)
        return fakeCredential()
      }
    })
    const { coordinator, diagnostics } = createCoordinator(
      service,
      real.models,
      real.store,
      settings.settings
    )
    const firstEvents: ProviderOAuthUiEvent[] = []
    const first = coordinator.login(openai.id, (event) => firstEvents.push(event), {
      owner: 'owner-a'
    })
    await settingsStarted.promise
    expect(flowCalls).toBe(0)
    expect(settings.get(PROVIDER_OAUTH_DEVICE_ID_KEY)).toBeUndefined()
    expect(settings.map.get(PROVIDER_OAUTH_DEVICE_ID_KEY)).toBeUndefined()
    expect(settings.set).toHaveBeenCalledTimes(1)
    const candidate = String(settings.set.mock.calls[0]?.[1] ?? '')
    expect(candidate).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i)
    expect(coordinator.cancelLogin(openai.id, 'owner-a')).toBe(true)
    await expect(first).resolves.toMatchObject({
      success: false,
      code: 'cancelled',
      cancelled: true
    })
    expect(flowCalls).toBe(0)
    expect(firstEvents.filter((event) => event.kind === 'finished')).toHaveLength(1)

    const retry = coordinator.login(openai.id, () => undefined, { owner: 'owner-a' })
    await flushMicrotasks()
    expect(settings.set).toHaveBeenCalledTimes(1)
    expect(flowCalls).toBe(0)
    gate.resolve()
    await expect(retry).resolves.toEqual({ success: true })
    expect(settings.set).toHaveBeenCalledTimes(1)
    expect(flowCalls).toBe(1)
    expect(seenIds).toEqual([candidate])
    expect(settings.get(PROVIDER_OAUTH_DEVICE_ID_KEY)).toBe(candidate)
    expect(settings.map.get(PROVIDER_OAUTH_DEVICE_ID_KEY)).toBe(candidate)
    expect(durableOAuth(openai.id)).toBe(true)
    expect(notifications).toBe(1)
    expect(diagnostics.at(-1)?.code).toBeUndefined()
    await coordinator.logout(openai.id)

    const failGate = deferred<void>()
    let failOnce = true
    const failedIds: string[] = []
    let failedFlowCalls = 0
    const failedSettings = createFakeSettings({
      setImpl: async () => {
        if (failOnce) {
          failOnce = false
          await failGate.promise
          throw new Error('settings failure fake-device-secret')
        }
      }
    })
    const failedReal = createRealModels(service, {
      slug: 'openai',
      flow: async (_interaction, options) => {
        failedFlowCalls += 1
        const id = options?.getDeviceId?.()
        if (id) failedIds.push(id)
        return fakeCredential()
      }
    })
    const failedCoord = createCoordinator(
      service,
      failedReal.models,
      failedReal.store,
      failedSettings.settings
    )
    const failedPromise = failedCoord.coordinator.login(openai.id, () => undefined)
    await vi.waitFor(() => expect(failedSettings.set).toHaveBeenCalledTimes(1))
    const failedCandidate = String(failedSettings.set.mock.calls[0]?.[1] ?? '')
    failGate.resolve()
    await expect(failedPromise).resolves.toEqual({
      success: false,
      error: providerOAuthSafeMessage('persistence'),
      code: 'persistence'
    })
    expect(failedFlowCalls).toBe(0)
    expect(
      failedCoord.diagnostics.some(
        (entry) => entry.operation === 'oauth-device-id' && entry.code === 'persistence'
      )
    ).toBe(true)
    expect(JSON.stringify(failedCoord.diagnostics)).not.toContain('fake-device-secret')
    await expect(failedCoord.coordinator.login(openai.id, () => undefined)).resolves.toEqual({
      success: true
    })
    expect(failedSettings.set).toHaveBeenCalledTimes(2)
    expect(failedSettings.set.mock.calls[1]?.[1]).toBe(failedCandidate)
    expect(failedIds).toEqual([failedCandidate])
    expect(failedFlowCalls).toBe(1)
  })

  it('O2-03b xai/kimi do not wait for device-ID persistence; historical non-UUID openai value is locally validated and preserved', async () => {
    const service = shared!
    const xai = builtinRow(service, 'xai')
    const kimi = builtinRow(service, 'kimi-coding')
    const gate = deferred<void>()
    let setCalls = 0
    const ids: string[] = []
    const nonOpenAiSettings = createFakeSettings({
      setImpl: async () => {
        setCalls += 1
        await gate.promise
      }
    })
    const xaiReal = createRealModels(service, {
      slug: 'xai',
      flow: async (_interaction, options) => {
        const id = options?.getDeviceId?.()
        if (id) ids.push(id)
        return fakeCredential()
      }
    })
    const xaiCoord = createCoordinator(
      service,
      xaiReal.models,
      xaiReal.store,
      nonOpenAiSettings.settings
    )
    await expect(xaiCoord.coordinator.login(xai.id, () => undefined)).resolves.toEqual({
      success: true
    })
    expect(ids[0]).toBeTruthy()
    expect(setCalls).toBe(1)
    expect(durableOAuth(xai.id)).toBe(true)

    const kimiReal = createRealModels(service, {
      slug: 'kimi-coding',
      flow: async (_interaction, options) => {
        const id = options?.getDeviceId?.()
        if (id) ids.push(id)
        return fakeCredential()
      }
    })
    const kimiCoord = createCoordinator(
      service,
      kimiReal.models,
      kimiReal.store,
      nonOpenAiSettings.settings
    )
    await expect(kimiCoord.coordinator.login(kimi.id, () => undefined)).resolves.toEqual({
      success: true
    })
    expect(ids).toHaveLength(2)
    expect(ids[1]).toBe(ids[0])
    expect(setCalls).toBe(1)
    expect(durableOAuth(kimi.id)).toBe(true)
    gate.resolve()

    const openai = builtinRow(service, 'openai')
    let historyFlowCalls = 0
    const historySettings = createFakeSettings({
      initial: { [PROVIDER_OAUTH_DEVICE_ID_KEY]: 'legacy-non-uuid-value' }
    })
    const historyReal = createRealModels(service, {
      slug: 'openai',
      flow: async () => {
        historyFlowCalls += 1
        return fakeCredential()
      }
    })
    const historyCoord = createCoordinator(
      service,
      historyReal.models,
      historyReal.store,
      historySettings.settings
    )
    await expect(historyCoord.coordinator.login(openai.id, () => undefined)).resolves.toEqual({
      success: false,
      error: 'Sign in with ChatGPT requires a device ID (UUID) for this installation.',
      code: 'validation'
    })
    expect(historyFlowCalls).toBe(0)
    expect(historySettings.set).not.toHaveBeenCalled()
    expect(historySettings.get(PROVIDER_OAUTH_DEVICE_ID_KEY)).toBe('legacy-non-uuid-value')
    expect(historySettings.map.get(PROVIDER_OAUTH_DEVICE_ID_KEY)).toBe('legacy-non-uuid-value')
    expect(durableOAuth(openai.id)).toBe(false)

    const validUuid = '123e4567-e89b-42d3-a456-426614174000'
    let validFlowDeviceId: string | undefined
    const validSettings = createFakeSettings({
      initial: { [PROVIDER_OAUTH_DEVICE_ID_KEY]: validUuid }
    })
    const validReal = createRealModels(service, {
      slug: 'openai',
      flow: async (_interaction, options) => {
        validFlowDeviceId = options?.getDeviceId?.()
        return fakeCredential()
      }
    })
    const validCoord = createCoordinator(
      service,
      validReal.models,
      validReal.store,
      validSettings.settings
    )
    await expect(validCoord.coordinator.login(openai.id, () => undefined)).resolves.toEqual({
      success: true
    })
    expect(validFlowDeviceId).toBe(validUuid)
    expect(validSettings.set).not.toHaveBeenCalled()
    expect(validSettings.map.get(PROVIDER_OAUTH_DEVICE_ID_KEY)).toBe(validUuid)
  })
})
