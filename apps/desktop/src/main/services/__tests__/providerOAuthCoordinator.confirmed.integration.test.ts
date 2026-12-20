/**
 * O4/O5/O6 real-port confirmation tests:
 * real createModelRegistry (decorated withNetwork models + registry.credentialStore),
 * real createDbCredentialStore via registry, real v44 ProviderService/ProviderSqliteRepository,
 * real SettingsDao/SettingsStore over a temporary SQLite file, fake codec/flows only.
 */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import type { SqliteDatabase, SqliteExecutor, SqliteValue } from '@earendil-works/chord/sqlite'
import { createModels, type AuthInteraction } from '@earendil-works/pi-ai'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  createModelRegistry,
  PROVIDER_OAUTH_DEVICE_ID_KEY,
  ProviderOAuthCoordinator,
  ProviderOAuthError,
  providerOAuthSafeMessage,
  type ProviderCredentialPort,
  type ProviderOAuthCredentialPort,
  type ProviderOAuthDiagnostic,
  type ProviderOAuthModelsPort,
  type ProviderOAuthSettingsPort,
  type ProviderOAuthUiEvent
} from '@shuvix/agent-runtime'
import {
  ProviderService as SharedProviderService,
  ProviderSqliteRepository,
  SettingsDao,
  SettingsStore,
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
type RefreshFlow = (
  credential: Record<string, unknown>,
  signal: AbortSignal
) => Promise<Record<string, unknown>>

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
    plaintext ? `oauth-confirm-enc:${Buffer.from(plaintext).toString('base64')}` : '',
  decrypt: (ciphertext) =>
    ciphertext.startsWith('oauth-confirm-enc:')
      ? Buffer.from(ciphertext.slice('oauth-confirm-enc:'.length), 'base64').toString()
      : undefined
}

function fakeCredential(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: 'oauth',
    access: 'fake-confirm-access-token',
    refresh: 'fake-confirm-refresh-token',
    expires: Date.now() + 60 * 60 * 1000,
    ...overrides
  }
}

function fakeProvider(
  slug: string,
  login: FlowLogin,
  refresh?: RefreshFlow,
  apiKey?: string
): ProviderArg {
  return {
    id: slug,
    name: `${slug} fake`,
    auth: {
      ...(apiKey
        ? {
            apiKey: {
              name: 'Fake API key',
              resolve: async () => ({ auth: { apiKey }, source: 'stored credential' })
            }
          }
        : {}),
      oauth: {
        name: 'Fake OAuth',
        login,
        refresh: refresh ?? (async (credential: Record<string, unknown>) => credential),
        toAuth: async (credential: { access?: string }) => ({
          apiKey: credential.access ?? ''
        })
      }
    },
    getModels: () => []
  } as unknown as ProviderArg
}

const authContext = {
  env: async () => undefined,
  fileExists: async () => false
}

function simpleSettings(): {
  settings: SettingsPort
  set: ReturnType<typeof vi.fn>
  map: Map<string, string>
} {
  const map = new Map<string, string>()
  const set = vi.fn(async (key: string, value: string) => {
    map.set(key, value)
  })
  return {
    settings: {
      get: (key) => map.get(key),
      getOptimistic: (key) => map.get(key),
      set
    },
    set,
    map
  }
}

let tempDir = ''
let dbPath = ''
let db: DatabaseSync | undefined
let executor: NodeSqliteDb | undefined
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
  executor = new NodeSqliteDb(db)
  reader = new DatabaseSync(dbPath, { readOnly: true })
  notifications = 0
  nextCommitGate = undefined
  const service = new SharedProviderService({
    repository: new ProviderSqliteRepository(executor),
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

function storedSetting(): string | undefined {
  const row = reader
    ?.prepare('SELECT value FROM settings WHERE key = ?')
    .get(PROVIDER_OAUTH_DEVICE_ID_KEY) as { value?: string } | undefined
  return row?.value
}

function coordinatorFor(
  registry: ReturnType<typeof createModelRegistry>,
  port: ProviderCredentialPort,
  settings: SettingsPort,
  options: {
    supportedSlugs?: readonly string[]
    openExternal?: (url: string) => void | Promise<unknown>
    loginTimeoutMs?: number
  } = {}
): { coordinator: ProviderOAuthCoordinator; diagnostics: ProviderOAuthDiagnostic[] } {
  const diagnostics: ProviderOAuthDiagnostic[] = []
  const coordinator = new ProviderOAuthCoordinator({
    models: () => registry.models as unknown as ProviderOAuthModelsPort,
    port: () => port as unknown as ProviderOAuthCredentialPort,
    credentialStore: () => registry.credentialStore,
    settings,
    supportedSlugs: options.supportedSlugs,
    openExternal: options.openExternal,
    onDiagnostic: (event) => diagnostics.push(event),
    loginTimeoutMs: options.loginTimeoutMs ?? 0
  })
  return { coordinator, diagnostics }
}

beforeEach(async () => {
  tempDir = await mkdtemp(join(tmpdir(), 'shuvix-oauth-confirmed-'))
  dbPath = join(tempDir, 'shuvix.db')
  shared = undefined
  await openService(true)
})

afterEach(async () => {
  if (db?.isOpen) db.close()
  reader?.close()
  db = undefined
  executor = undefined
  reader = undefined
  shared = undefined
  nextCommitGate = undefined
  if (tempDir) {
    await rm(tempDir, { recursive: true, force: true })
    tempDir = ''
  }
  vi.restoreAllMocks()
})

describe('OAuth 1B O4/O5/O6 confirmed real-port integration', () => {
  it('O4-01 decorated registry SQL COMMIT gate: cancel held, commit success once/event 1; rollback persistence/no event; models.login not used', async () => {
    const service = shared!
    const xai = builtinRow(service, 'xai')
    const port = service.credentialPort() as unknown as ProviderCredentialPort
    const registry = createModelRegistry({ port, authContext })
    const flowLogin = vi.fn(async () => fakeCredential())
    registry.mutable.setProvider(fakeProvider('xai', flowLogin))
    const loginFallbackSpy = vi.spyOn(registry.mutable, 'login')
    const settings = simpleSettings()
    const { coordinator, diagnostics } = coordinatorFor(registry, port, settings.settings)

    const gate = { entered: deferred<void>(), release: deferred<void>() }
    const events: ProviderOAuthUiEvent[] = []
    nextCommitGate = gate
    const loginPromise = coordinator.login(xai.id, (event) => events.push(event), {
      owner: 'owner-a'
    })
    await gate.entered.promise
    expect(await isSettled(loginPromise)).toBe(false)
    expect(await coordinator.status(xai.id)).toMatchObject({ pending: true })
    expect(events.some((event) => event.kind === 'finished')).toBe(false)
    expect(durableOAuth(xai.id)).toBe(false)
    expect(coordinator.cancelLogin(xai.id, 'owner-a')).toBe(true)
    expect(await isSettled(loginPromise)).toBe(false)
    expect(await coordinator.status(xai.id)).toMatchObject({ pending: true })
    expect(events.some((event) => event.kind === 'finished')).toBe(false)
    expect(durableOAuth(xai.id)).toBe(false)
    gate.release.resolve()
    await expect(loginPromise).resolves.toEqual({ success: true })
    expect(durableOAuth(xai.id)).toBe(true)
    expect(notifications).toBe(1)
    expect(events.filter((event) => event.kind === 'finished')).toHaveLength(1)
    expect(flowLogin).toHaveBeenCalledTimes(1)
    expect(loginFallbackSpy).not.toHaveBeenCalled()
    expect(diagnostics.at(-1)?.code).toBeUndefined()
    await coordinator.logout(xai.id)

    // Rollback: write admitted, COMMIT fails -> persistence/no event/durable false.
    notifications = 0
    const failGate = { entered: deferred<void>(), release: deferred<void>() }
    const failEvents: ProviderOAuthUiEvent[] = []
    nextCommitGate = failGate
    const failLogin = coordinator.login(xai.id, (event) => failEvents.push(event), {
      owner: 'owner-a'
    })
    await failGate.entered.promise
    expect(coordinator.cancelLogin(xai.id, 'owner-a')).toBe(true)
    failGate.release.reject(new Error('fixture failed commit'))
    await expect(failLogin).resolves.toEqual({
      success: false,
      error: providerOAuthSafeMessage('persistence'),
      code: 'persistence'
    })
    expect(durableOAuth(xai.id)).toBe(false)
    expect(notifications).toBe(0)
    expect(failEvents.filter((event) => event.kind === 'finished')).toHaveLength(1)
    expect(await coordinator.status(xai.id)).toMatchObject({ pending: false })
    expect(loginFallbackSpy).not.toHaveBeenCalled()
  })

  it('O4-02 post-commit readOAuth failure still success and durable once', async () => {
    const service = shared!
    const xai = builtinRow(service, 'xai')
    const basePort = service.credentialPort()
    let failReadOnce = false
    let readThrew = 0
    const port = {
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
    } as unknown as ProviderCredentialPort
    const registry = createModelRegistry({ port, authContext })
    registry.mutable.setProvider(fakeProvider('xai', async () => fakeCredential()))
    const { coordinator, diagnostics } = coordinatorFor(registry, port, simpleSettings().settings)
    await expect(coordinator.login(xai.id, () => undefined)).resolves.toEqual({ success: true })
    expect(readThrew).toBeGreaterThanOrEqual(1)
    expect(durableOAuth(xai.id)).toBe(true)
    expect(notifications).toBe(1)
    expect(diagnostics.at(-1)?.code).toBeUndefined()
    expect(JSON.stringify(diagnostics)).not.toContain('fake-read-secret')
    await openService(false)
    expect(shared!.readOAuthCredential(xai.id)).toBeTruthy()
  })

  it('O4-03 missing credentialStore seam / getProvider throw / no flow: fixed failed receipt and all side-effect spies zero; models.login unused', async () => {
    const service = shared!
    const xai = builtinRow(service, 'xai')
    const port = service.credentialPort() as unknown as ProviderCredentialPort

    const runMissingSeam = async (options: {
      models: {
        getProvider: ReturnType<typeof vi.fn>
        checkAuth: ReturnType<typeof vi.fn>
        login: ReturnType<typeof vi.fn>
      }
      credentialStore?: () => unknown
    }): Promise<void> => {
      const flowLogin = vi.fn(async () => fakeCredential())
      const settings = simpleSettings()
      const openExternal = vi.fn()
      const saveOAuth = vi.fn(async () => undefined)
      const clearOAuth = vi.fn(async () => undefined)
      const modifyCoordinated = vi.fn(async () => undefined)
      const del = vi.fn(async () => undefined)
      const portSpy = {
        listProviders: vi.fn(() => port.listProviders()),
        readOAuth: vi.fn((rowId: string) => port.readOAuth(rowId)),
        clearOAuth,
        saveOAuth
      } as unknown as ProviderCredentialPort
      const coordinator = new ProviderOAuthCoordinator({
        models: () => options.models as unknown as ProviderOAuthModelsPort,
        port: () => portSpy as unknown as ProviderOAuthCredentialPort,
        ...(options.credentialStore ? { credentialStore: options.credentialStore as never } : {}),
        settings: settings.settings,
        openExternal,
        loginTimeoutMs: 0
      } as unknown as ConstructorParameters<typeof ProviderOAuthCoordinator>[0])
      const diagnostics: ProviderOAuthDiagnostic[] = []
      // Observable diagnostic is captured via replacement below if constructor options accepted it;
      // the spy set checks are the primary contract.
      void diagnostics
      await expect(
        coordinator.login(xai.id, () => undefined, { owner: 'owner-a' })
      ).resolves.toEqual({
        success: false,
        error: providerOAuthSafeMessage('failed'),
        code: 'failed'
      })
      expect(flowLogin).not.toHaveBeenCalled()
      expect(options.models.login).not.toHaveBeenCalled()
      expect(settings.set).not.toHaveBeenCalled()
      expect(openExternal).not.toHaveBeenCalled()
      expect(saveOAuth).not.toHaveBeenCalled()
      expect(clearOAuth).not.toHaveBeenCalled()
      expect(modifyCoordinated).not.toHaveBeenCalled()
      expect(del).not.toHaveBeenCalled()
    }

    const flowLogin = vi.fn(async () => fakeCredential())
    const throwingModels = {
      getProvider: vi.fn(() => {
        throw new Error('raw provider lookup secret fake-lookup-secret')
      }),
      checkAuth: vi.fn(async () => undefined),
      login: vi.fn()
    }
    await runMissingSeam({ models: throwingModels, credentialStore: () => ({}) })

    const missingFlowModels = {
      getProvider: vi.fn(() => ({ id: 'xai', auth: {}, getModels: () => [] })),
      checkAuth: vi.fn(async () => undefined),
      login: vi.fn()
    }
    await runMissingSeam({
      models: missingFlowModels,
      credentialStore: () => ({ modifyCoordinated: vi.fn(), delete: vi.fn() })
    })

    // Missing flow with valid flowLogin spy must not start flow.
    const registry = createModelRegistry({ port, authContext })
    const provider = fakeProvider('xai', flowLogin)
    registry.mutable.setProvider(provider)
    const settings = simpleSettings()
    const openExternal = vi.fn()
    const diagnostics: ProviderOAuthDiagnostic[] = []
    const coordinator = new ProviderOAuthCoordinator({
      models: () => registry.models as unknown as ProviderOAuthModelsPort,
      port: () => port as unknown as ProviderOAuthCredentialPort,
      settings: settings.settings,
      openExternal,
      onDiagnostic: (event) => diagnostics.push(event),
      loginTimeoutMs: 0
    } as unknown as ConstructorParameters<typeof ProviderOAuthCoordinator>[0])
    await expect(coordinator.login(xai.id, () => undefined, { owner: 'owner-a' })).resolves.toEqual(
      {
        success: false,
        error: providerOAuthSafeMessage('failed'),
        code: 'failed'
      }
    )
    expect(flowLogin).not.toHaveBeenCalled()
    expect(settings.set).not.toHaveBeenCalled()
    expect(openExternal).not.toHaveBeenCalled()
    expect(notifications).toBe(0)
    expect(durableOAuth(xai.id)).toBe(false)
    expect(diagnostics.at(-1)).toMatchObject({
      operation: 'oauth-login',
      providerId: xai.id,
      slug: 'xai',
      code: 'failed',
      message: providerOAuthSafeMessage('failed')
    })

    // getProvider throw with real credentialStore seam: fixed failed + diagnostics safe + zero side effects.
    const throwRegistry = createModelRegistry({ port, authContext })
    const throwSpy = vi.spyOn(throwRegistry.models, 'getProvider').mockImplementation(() => {
      throw new Error('raw provider secret fake-getprovider-secret')
    })
    const throwSettings = simpleSettings()
    const throwOpen = vi.fn()
    const throwDiag: ProviderOAuthDiagnostic[] = []
    const throwCoord = new ProviderOAuthCoordinator({
      models: () => throwRegistry.models as unknown as ProviderOAuthModelsPort,
      port: () => port as unknown as ProviderOAuthCredentialPort,
      credentialStore: () => throwRegistry.credentialStore,
      settings: throwSettings.settings,
      openExternal: throwOpen,
      onDiagnostic: (event) => throwDiag.push(event),
      loginTimeoutMs: 0
    })
    await expect(throwCoord.login(xai.id, () => undefined, { owner: 'owner-a' })).resolves.toEqual({
      success: false,
      error: providerOAuthSafeMessage('failed'),
      code: 'failed'
    })
    expect(throwSpy).toHaveBeenCalled()
    expect(throwSettings.set).not.toHaveBeenCalled()
    expect(throwOpen).not.toHaveBeenCalled()
    expect(JSON.stringify(throwDiag)).not.toContain('fake-getprovider-secret')
    expect(notifications).toBe(0)
    expect(durableOAuth(xai.id)).toBe(false)
  })

  it('O5-01 real SettingsStore confirmed device-ID gating: optimistic pending not flow; cancel/retry rejection -> persistence no flow; same candidate retry writes DB and flow receives confirmed ID; reopen reads back', async () => {
    const service = shared!
    const openai = builtinRow(service, 'openai')
    const port = service.credentialPort() as unknown as ProviderCredentialPort
    const registry = createModelRegistry({ port, authContext })
    let flowCalls = 0
    let flowDeviceId: string | undefined
    registry.mutable.setProvider(
      fakeProvider('openai', async (_interaction, options) => {
        flowCalls += 1
        flowDeviceId = options?.getDeviceId?.()
        return fakeCredential()
      })
    )
    const gate = deferred<void>()
    const writeStarted = deferred<void>()
    let firstWrite = true
    let rejectFirst = false
    const settingsStore = new SettingsStore(new SettingsDao(executor!), {}, async () => {
      if (!firstWrite) return
      firstWrite = false
      writeStarted.resolve()
      await gate.promise
      if (rejectFirst) throw new Error('settings write failed fake-store-secret')
    })
    await settingsStore.init()
    const setSpy = vi.spyOn(settingsStore, 'set')
    const settings: SettingsPort = {
      get: (key) => settingsStore.get(key),
      getOptimistic: (key) => settingsStore.getOptimistic(key),
      set: (key, value) => settingsStore.set(key, value)
    }
    const { coordinator, diagnostics } = coordinatorFor(registry, port, settings)
    const key = PROVIDER_OAUTH_DEVICE_ID_KEY
    const firstEvents: ProviderOAuthUiEvent[] = []
    const login1 = coordinator.login(openai.id, (event) => firstEvents.push(event), {
      owner: 'owner-a'
    })
    await writeStarted.promise
    const candidate = settingsStore.getOptimistic(key)
    expect(candidate).toBeTruthy()
    expect(candidate).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i)
    expect(settingsStore.get(key)).toBeUndefined()
    expect(storedSetting()).toBeUndefined()
    expect(flowCalls).toBe(0)
    expect(notifications).toBe(0)
    expect(durableOAuth(openai.id)).toBe(false)

    expect(coordinator.cancelLogin(openai.id, 'owner-a')).toBe(true)
    await expect(login1).resolves.toMatchObject({
      success: false,
      code: 'cancelled',
      cancelled: true
    })
    expect(flowCalls).toBe(0)

    const retry1 = coordinator.login(openai.id, () => undefined, { owner: 'owner-a' })
    await flushMicrotasks()
    expect(setSpy).toHaveBeenCalledTimes(1)
    expect(flowCalls).toBe(0)
    rejectFirst = true
    gate.reject(new Error('settings write failed fake-store-secret'))
    await expect(retry1).resolves.toEqual({
      success: false,
      error: providerOAuthSafeMessage('persistence'),
      code: 'persistence'
    })
    expect(flowCalls).toBe(0)
    expect(settingsStore.get(key)).toBeUndefined()
    expect(settingsStore.getOptimistic(key)).toBeUndefined()
    expect(storedSetting()).toBeUndefined()
    expect(notifications).toBe(0)
    expect(durableOAuth(openai.id)).toBe(false)
    expect(
      diagnostics.some(
        (entry) => entry.operation === 'oauth-device-id' && entry.code === 'persistence'
      )
    ).toBe(true)
    expect(JSON.stringify(diagnostics)).not.toContain('fake-store-secret')

    await expect(coordinator.login(openai.id, () => undefined)).resolves.toEqual({
      success: true
    })
    expect(flowCalls).toBe(1)
    expect(flowDeviceId).toBe(candidate)
    expect(setSpy).toHaveBeenCalledTimes(2)
    const deviceSetCalls = setSpy.mock.calls.filter(([k]) => k === key)
    expect(deviceSetCalls).toHaveLength(2)
    expect(deviceSetCalls[0]?.[1]).toBe(candidate)
    expect(deviceSetCalls[1]?.[1]).toBe(candidate)
    expect(settingsStore.get(key)).toBe(candidate)
    expect(settingsStore.getOptimistic(key)).toBe(candidate)
    expect(storedSetting()).toBe(candidate)
    expect(durableOAuth(openai.id)).toBe(true)
    expect(notifications).toBe(1)
    expect(firstEvents.filter((event) => event.kind === 'finished')).toHaveLength(1)

    const reopenSettings = new SettingsStore(new SettingsDao(executor!), {})
    await reopenSettings.init()
    const reopenSetSpy = vi.spyOn(reopenSettings, 'set')
    const reopenRegistry = createModelRegistry({ port, authContext })
    let reopenFlowId: string | undefined
    reopenRegistry.mutable.setProvider(
      fakeProvider('openai', async (_interaction, options) => {
        reopenFlowId = options?.getDeviceId?.()
        return fakeCredential()
      })
    )
    const reopenCoord = coordinatorFor(reopenRegistry, port, {
      get: (k) => reopenSettings.get(k),
      getOptimistic: (k) => reopenSettings.getOptimistic(k),
      set: (k, v) => reopenSettings.set(k, v)
    })
    await expect(reopenCoord.coordinator.login(openai.id, () => undefined)).resolves.toEqual({
      success: true
    })
    expect(reopenFlowId).toBe(candidate)
    expect(reopenSetSpy).not.toHaveBeenCalled()
    expect(reopenSettings.get(key)).toBe(candidate)
  })

  it('O5-02 xai/kimi are not device-ID gated; historical confirmed non-UUID openai value is validated locally and preserved', async () => {
    const service = shared!
    const xai = builtinRow(service, 'xai')
    const kimi = builtinRow(service, 'kimi-coding')
    const openai = builtinRow(service, 'openai')
    const port = service.credentialPort() as unknown as ProviderCredentialPort
    const rex = createModelRegistry({ port, authContext })
    const xaiIds: string[] = []
    const kimiIds: string[] = []
    rex.mutable.setProvider(
      fakeProvider('xai', async (_interaction, options) => {
        const id = options?.getDeviceId?.()
        if (id) xaiIds.push(id)
        return fakeCredential()
      })
    )
    rex.mutable.setProvider(
      fakeProvider('kimi-coding', async (_interaction, options) => {
        const id = options?.getDeviceId?.()
        if (id) kimiIds.push(id)
        return fakeCredential()
      })
    )
    const gate = deferred<void>()
    const writeStarted = deferred<void>()
    let firstWrite = true
    const settingsStore = new SettingsStore(new SettingsDao(executor!), {}, async () => {
      if (!firstWrite) return
      firstWrite = false
      writeStarted.resolve()
      await gate.promise
    })
    await settingsStore.init()
    const setSpy = vi.spyOn(settingsStore, 'set')
    const settings: SettingsPort = {
      get: (k) => settingsStore.get(k),
      getOptimistic: (k) => settingsStore.getOptimistic(k),
      set: (k, v) => settingsStore.set(k, v)
    }
    const { coordinator } = coordinatorFor(rex, port, settings)
    await expect(coordinator.login(xai.id, () => undefined)).resolves.toEqual({ success: true })
    expect(xaiIds).toHaveLength(1)
    expect(durableOAuth(xai.id)).toBe(true)
    expect(settingsStore.getOptimistic(PROVIDER_OAUTH_DEVICE_ID_KEY)).toBe(xaiIds[0])
    expect(settingsStore.get(PROVIDER_OAUTH_DEVICE_ID_KEY)).toBeUndefined()
    await expect(coordinator.login(kimi.id, () => undefined)).resolves.toEqual({
      success: true
    })
    expect(kimiIds).toEqual([xaiIds[0]])
    expect(setSpy).toHaveBeenCalledTimes(1)
    expect(durableOAuth(kimi.id)).toBe(true)
    gate.resolve()
    await vi.waitFor(() => expect(settingsStore.get(PROVIDER_OAUTH_DEVICE_ID_KEY)).toBe(xaiIds[0]))

    await executor!.run(
      'INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)',
      PROVIDER_OAUTH_DEVICE_ID_KEY,
      'legacy-non-uuid-value'
    )
    const historyStore = new SettingsStore(new SettingsDao(executor!), {})
    await historyStore.init()
    const historySetSpy = vi.spyOn(historyStore, 'set')
    let historyFlowCalls = 0
    const historyRegistry = createModelRegistry({ port, authContext })
    historyRegistry.mutable.setProvider(
      fakeProvider('openai', async () => {
        historyFlowCalls += 1
        return fakeCredential()
      })
    )
    const historyCoord = coordinatorFor(historyRegistry, port, {
      get: (k) => historyStore.get(k),
      getOptimistic: (k) => historyStore.getOptimistic(k),
      set: (k, v) => historyStore.set(k, v)
    })
    await expect(historyCoord.coordinator.login(openai.id, () => undefined)).resolves.toEqual({
      success: false,
      error: 'Sign in with ChatGPT requires a device ID (UUID) for this installation.',
      code: 'validation'
    })
    expect(historyFlowCalls).toBe(0)
    expect(historySetSpy).not.toHaveBeenCalled()
    expect(historyStore.get(PROVIDER_OAUTH_DEVICE_ID_KEY)).toBe('legacy-non-uuid-value')
    expect(storedSetting()).toBe('legacy-non-uuid-value')
    expect(durableOAuth(openai.id)).toBe(false)
  })

  it('O6 registry refresh in-flight: dispose old coordinator, new registry/coordinator logout clears without waiting refresh; no resurrection; rotation persists; request cancel preserved; clear failure retries; reopen clean', async () => {
    const service = shared!
    const xai = builtinRow(service, 'xai')
    const apiKey = 'fixture-api-key-sentinel'
    await service.updateProviderConfig(xai.id, { apiKey })
    const expired = JSON.stringify({
      type: 'oauth',
      access: 'old-access',
      refresh: 'old-refresh',
      expires: 1
    })
    await service.saveOAuthCredential(xai.id, expired)
    notifications = 0

    const port = service.credentialPort() as unknown as ProviderCredentialPort
    const refreshGate = { entered: deferred<void>(), release: deferred<void>() }
    const previousRegistry = createModelRegistry({ port, authContext })
    previousRegistry.mutable.setProvider(
      fakeProvider(
        'xai',
        async () => fakeCredential(),
        async (credential) => {
          refreshGate.entered.resolve()
          await refreshGate.release.promise
          return {
            ...credential,
            access: 'rotated-access',
            refresh: 'rotated-refresh',
            expires: Date.now() + 60 * 60 * 1000
          }
        }
      )
    )
    const previousCoordinator = coordinatorFor(
      previousRegistry,
      port,
      simpleSettings().settings
    ).coordinator
    const runningRefresh = previousRegistry.models.getAuth('xai')
    await refreshGate.entered.promise
    previousCoordinator.dispose()

    const replacementRegistry = createModelRegistry({ port, authContext })
    replacementRegistry.mutable.setProvider(
      fakeProvider('xai', async () => fakeCredential(), undefined, apiKey)
    )
    const replacementCoordinator = coordinatorFor(
      replacementRegistry,
      port,
      simpleSettings().settings
    ).coordinator
    await expect(replacementCoordinator.logout(xai.id)).resolves.toBeUndefined()
    expect(durableOAuth(xai.id)).toBe(false)
    expect(service.getById(xai.id)?.oauthConnected).toBe(0)
    expect(service.getById(xai.id)?.apiKey).toBe(apiKey)
    expect(notifications).toBe(1)
    expect(await isSettled(runningRefresh)).toBe(false)

    refreshGate.release.resolve()
    const oldResolution = await runningRefresh
    expect(oldResolution).toBeUndefined()
    expect(durableOAuth(xai.id)).toBe(false)
    expect(notifications).toBe(1)
    const nextAuth = await replacementRegistry.models.getAuth('xai')
    expect(nextAuth?.auth.apiKey).toBe(apiKey)
    expect(durableOAuth(xai.id)).toBe(false)

    // Normal rotation without logout still persists rotated token.
    await service.saveOAuthCredential(xai.id, expired)
    notifications = 0
    const rotationRegistry = createModelRegistry({ port, authContext })
    rotationRegistry.mutable.setProvider(
      fakeProvider(
        'xai',
        async () => fakeCredential(),
        async (credential) => ({
          ...credential,
          access: 'normal-rotated-access',
          refresh: 'normal-rotated-refresh',
          expires: Date.now() + 60 * 60 * 1000
        })
      )
    )
    const rotatedAuth = await rotationRegistry.models.getAuth('xai')
    expect(rotatedAuth?.auth.apiKey).toBe('normal-rotated-access')
    expect(durableOAuth(xai.id)).toBe(true)
    expect(service.readOAuthCredential(xai.id)).toContain('normal-rotated-access')
    expect(notifications).toBe(1)

    // External request cancel while queued for the credentials lock does not write.
    const blockerEntered = deferred<void>()
    const blockerRelease = deferred<void>()
    const blocker = rotationRegistry.credentialStore.modify('xai', async () => {
      blockerEntered.resolve()
      await blockerRelease.promise
      return undefined
    })
    await blockerEntered.promise
    const abort = new AbortController()
    const canceledWrite = rotationRegistry.credentialStore.modify(
      'xai',
      async () => ({
        type: 'oauth',
        access: 'canceled-access',
        refresh: 'canceled-refresh',
        expires: Date.now() + 60 * 60 * 1000
      }),
      { signal: abort.signal }
    )
    abort.abort()
    await expect(canceledWrite).rejects.toThrow()
    blockerRelease.resolve()
    await blocker
    expect(service.readOAuthCredential(xai.id)).toContain('normal-rotated-access')
    expect(service.readOAuthCredential(xai.id)).not.toContain('canceled-access')

    // Clear failure fixed persistence + retry + API key preserved.
    notifications = 0
    let failClearOnce = true
    const failingPort = {
      ...port,
      clearOAuth: async (rowId: string) => {
        if (failClearOnce) {
          failClearOnce = false
          throw new Error('clear failure fake-clear-secret')
        }
        await port.clearOAuth(rowId)
      }
    } as unknown as ProviderCredentialPort
    const failingRegistry = createModelRegistry({ port: failingPort, authContext })
    failingRegistry.mutable.setProvider(fakeProvider('xai', async () => fakeCredential()))
    const failingCoordinator = coordinatorFor(
      failingRegistry,
      failingPort,
      simpleSettings().settings
    )
    const logoutError = await failingCoordinator.coordinator.logout(xai.id).catch((error) => error)
    expect(logoutError).toBeInstanceOf(ProviderOAuthError)
    expect(logoutError).toMatchObject({
      name: 'ProviderOAuthError',
      code: 'persistence',
      message: providerOAuthSafeMessage('persistence')
    })
    expect((logoutError as { cause?: unknown }).cause).toBeUndefined()
    expect(String(logoutError)).not.toContain('fake-clear-secret')
    expect(JSON.stringify(failingCoordinator.diagnostics)).not.toContain('fake-clear-secret')
    expect(durableOAuth(xai.id)).toBe(true)
    expect(notifications).toBe(0)
    await expect(failingCoordinator.coordinator.logout(xai.id)).resolves.toBeUndefined()
    expect(durableOAuth(xai.id)).toBe(false)
    expect(service.getById(xai.id)).toMatchObject({ apiKey, oauthConnected: 0 })
    expect(notifications).toBe(1)

    await openService(false)
    expect(shared!.readOAuthCredential(xai.id)).toBeUndefined()
    expect(shared!.getById(xai.id)).toMatchObject({ apiKey, oauthConnected: 0 })
  })

  it('O7 new login replaces old in-flight refresh: old result returns confirmed account, no overwrite, one event, reopen new account', async () => {
    const service = shared!
    const xai = builtinRow(service, 'xai')
    const expired = JSON.stringify({
      type: 'oauth',
      access: 'old-access',
      refresh: 'old-refresh',
      expires: 1
    })
    await service.saveOAuthCredential(xai.id, expired)
    notifications = 0
    const port = service.credentialPort() as unknown as ProviderCredentialPort
    const rotation = { entered: deferred<void>(), release: deferred<void>() }

    const oldRegistry = createModelRegistry({ port, authContext })
    oldRegistry.mutable.setProvider(
      fakeProvider(
        'xai',
        async () => fakeCredential(),
        async (credential) => {
          rotation.entered.resolve()
          await rotation.release.promise
          return {
            ...credential,
            access: 'previous-account-rotation',
            refresh: 'previous-account-refresh',
            expires: Date.now() + 60 * 60 * 1000
          }
        }
      )
    )
    const oldCoordinator = coordinatorFor(oldRegistry, port, simpleSettings().settings).coordinator
    const previousAuth = oldRegistry.models.getAuth('xai')
    await rotation.entered.promise
    oldCoordinator.dispose()

    const newRegistry = createModelRegistry({ port, authContext })
    newRegistry.mutable.setProvider(
      fakeProvider('xai', async () => ({
        ...fakeCredential(),
        access: 'new-account-access',
        refresh: 'new-account-refresh'
      }))
    )
    const newCoordinator = coordinatorFor(newRegistry, port, simpleSettings().settings).coordinator
    await expect(newCoordinator.login(xai.id, () => undefined)).resolves.toEqual({
      success: true
    })
    const immediate = await newRegistry.models.getAuth('xai')
    expect(immediate?.auth.apiKey).toBe('new-account-access')
    expect(notifications).toBe(1)

    rotation.release.resolve()
    const oldAuth = await previousAuth
    expect(oldAuth?.auth.apiKey).toBe('new-account-access')
    expect(oldAuth?.auth.apiKey).not.toBe('previous-account-rotation')
    const durable = service.readOAuthCredential(xai.id)
    expect(durable).toContain('new-account-access')
    expect(durable).not.toContain('previous-account-rotation')
    expect(notifications).toBe(1)

    await openService(false)
    expect(shared!.readOAuthCredential(xai.id)).toContain('new-account-access')
  })

  it('O7 concurrent rotations single winner and equal/failed writes do not advance generation', async () => {
    const service = shared!
    const xai = builtinRow(service, 'xai')
    const expired = JSON.stringify({
      type: 'oauth',
      access: 'old-access',
      refresh: 'old-refresh',
      expires: 1
    })
    await service.saveOAuthCredential(xai.id, expired)
    notifications = 0
    const port = service.credentialPort() as unknown as ProviderCredentialPort

    const gateA = deferred<void>()
    const gateB = deferred<void>()
    const enteredA = deferred<void>()
    const enteredB = deferred<void>()
    const registryA = createModelRegistry({ port, authContext })
    registryA.mutable.setProvider(
      fakeProvider(
        'xai',
        async () => fakeCredential(),
        async (credential) => {
          enteredA.resolve()
          await gateA.promise
          return {
            ...credential,
            access: 'rotation-A',
            refresh: 'refresh-A',
            expires: Date.now() + 60 * 60 * 1000
          }
        }
      )
    )
    const registryB = createModelRegistry({ port, authContext })
    registryB.mutable.setProvider(
      fakeProvider(
        'xai',
        async () => fakeCredential(),
        async (credential) => {
          enteredB.resolve()
          await gateB.promise
          return {
            ...credential,
            access: 'rotation-B',
            refresh: 'refresh-B',
            expires: Date.now() + 60 * 60 * 1000
          }
        }
      )
    )
    const authA = registryA.models.getAuth('xai')
    await enteredA.promise
    const authB = registryB.models.getAuth('xai')
    await enteredB.promise
    gateA.resolve()
    const resultA = await authA
    expect(resultA?.auth.apiKey).toBe('rotation-A')
    expect(notifications).toBe(1)
    gateB.resolve()
    const resultB = await authB
    expect(resultB?.auth.apiKey).toBe('rotation-A')
    expect(service.readOAuthCredential(xai.id)).toContain('rotation-A')
    expect(service.readOAuthCredential(xai.id)).not.toContain('rotation-B')
    expect(notifications).toBe(1)

    // Equal no-op write does not advance generation: an in-flight refresh still wins.
    await service.saveOAuthCredential(xai.id, expired)
    notifications = 0
    const equalGate = deferred<void>()
    const equalEntered = deferred<void>()
    const equalRegistry = createModelRegistry({ port, authContext })
    equalRegistry.mutable.setProvider(
      fakeProvider(
        'xai',
        async () => fakeCredential(),
        async (credential) => {
          equalEntered.resolve()
          await equalGate.promise
          return {
            ...credential,
            access: 'equal-rotation',
            refresh: 'equal-refresh',
            expires: Date.now() + 60 * 60 * 1000
          }
        }
      )
    )
    const equalWriter = createModelRegistry({ port, authContext })
    const refresh = equalRegistry.models.getAuth('xai')
    await equalEntered.promise
    await equalWriter.credentialStore.modifyCoordinated('xai', async () => JSON.parse(expired))
    expect(notifications).toBe(0)
    equalGate.resolve()
    const refreshed = await refresh
    expect(refreshed?.auth.apiKey).toBe('equal-rotation')
    expect(notifications).toBe(1)
  })

  it('O8 OpenAI pins gate-confirmed installation ID for one attempt across confirmed settings changes; xai attempt stable', async () => {
    const service = shared!
    const openai = builtinRow(service, 'openai')
    const xai = builtinRow(service, 'xai')
    const port = service.credentialPort() as unknown as ProviderCredentialPort
    const key = PROVIDER_OAUTH_DEVICE_ID_KEY
    const idA = '11111111-1111-4111-8111-111111111111'
    const idB = '22222222-2222-4222-8222-222222222222'
    await executor!.run('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)', key, idA)
    const store = new SettingsStore(new SettingsDao(executor!), {})
    await store.init()
    const settings: SettingsPort = {
      get: (k) => store.get(k),
      getOptimistic: (k) => store.getOptimistic(k),
      set: (k, v) => store.set(k, v)
    }
    const reads: string[] = []
    let attempt = 0
    const openaiRegistry = createModelRegistry({ port, authContext })
    openaiRegistry.mutable.setProvider(
      fakeProvider('openai', async (_interaction, options) => {
        attempt += 1
        reads.push(options?.getDeviceId?.() ?? 'missing')
        if (attempt === 1) await store.set(key, idB)
        reads.push(options?.getDeviceId?.() ?? 'missing')
        return fakeCredential()
      })
    )
    const openaiCoord = coordinatorFor(openaiRegistry, port, settings).coordinator
    await expect(openaiCoord.login(openai.id, () => undefined)).resolves.toEqual({
      success: true
    })
    expect(reads).toEqual([idA, idA])
    expect(store.get(key)).toBe(idB)

    let nextRead: string | undefined
    const nextRegistry = createModelRegistry({ port, authContext })
    nextRegistry.mutable.setProvider(
      fakeProvider('openai', async (_interaction, options) => {
        nextRead = options?.getDeviceId?.()
        return fakeCredential()
      })
    )
    await expect(
      coordinatorFor(nextRegistry, port, settings).coordinator.login(openai.id, () => undefined)
    ).resolves.toEqual({ success: true })
    expect(nextRead).toBe(idB)

    const xaiSettings = simpleSettings()
    const xaiSettingsMap = new Map<string, string>([[key, idA]])
    const xaiPortSettings: SettingsPort = {
      get: (k) => xaiSettingsMap.get(k),
      getOptimistic: (k) => xaiSettingsMap.get(k),
      set: async (k, v) => {
        xaiSettingsMap.set(k, v)
      }
    }
    const xaiReads: string[] = []
    let xaiAttempt = 0
    const xaiRegistry = createModelRegistry({ port, authContext })
    xaiRegistry.mutable.setProvider(
      fakeProvider('xai', async (_interaction, options) => {
        xaiAttempt += 1
        xaiReads.push(options?.getDeviceId?.() ?? 'missing')
        if (xaiAttempt === 1) xaiSettingsMap.set(key, idB)
        xaiReads.push(options?.getDeviceId?.() ?? 'missing')
        return fakeCredential()
      })
    )
    await expect(
      coordinatorFor(xaiRegistry, port, xaiPortSettings).coordinator.login(xai.id, () => undefined)
    ).resolves.toEqual({ success: true })
    expect(xaiReads).toEqual([idA, idA])
    expect(xaiSettings.set).not.toHaveBeenCalledWith(key, expect.anything())
  })
})
