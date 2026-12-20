/**
 * OAuth 1B shared coordinator integration over a temporary real v44 Node SQLite file:
 * real 1A SharedProviderService + ProviderSqliteRepository + fake codec + createDbCredentialStore,
 * explicit credentialStore seam, getProvider official flow and store.delete logout.
 */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import type { SqliteDatabase, SqliteExecutor, SqliteValue } from '@earendil-works/chord/sqlite'
import { ModelsError, type AuthInteraction } from '@earendil-works/pi-ai'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  createDbCredentialStore,
  PROVIDER_OAUTH_DEVICE_ID_KEY,
  ProviderOAuthCoordinator,
  ProviderOAuthError,
  providerOAuthSafeMessage,
  type ProviderCredentialPort,
  type ProviderOAuthCredentialPort,
  type ProviderOAuthDiagnostic,
  type ProviderOAuthErrorCode,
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
    plaintext ? `oauth-int-enc:${Buffer.from(plaintext).toString('base64')}` : '',
  decrypt: (ciphertext) =>
    ciphertext.startsWith('oauth-int-enc:')
      ? Buffer.from(ciphertext.slice('oauth-int-enc:'.length), 'base64').toString()
      : undefined
}

const FUTURE_OAUTH = JSON.stringify({
  type: 'oauth',
  access: 'fake-int-access-token',
  refresh: 'fake-int-refresh-token',
  expires: Date.now() + 60 * 60 * 1000
})

let tempDir = ''
let dbPath = ''
let db: DatabaseSync | undefined
let shared: SharedProviderService | undefined
let notifications = 0

async function openService(applyMigrations: boolean): Promise<SharedProviderService> {
  if (db?.isOpen) db.close()
  db = new DatabaseSync(dbPath)
  if (applyMigrations) {
    db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON')
    for (const migration of migrations) migration.up(db as unknown as Db)
  } else {
    db.exec('PRAGMA foreign_keys = ON')
  }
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

function createSettings(
  options: {
    initial?: Record<string, string>
    failSetOnce?: boolean
  } = {}
): {
  settings: ProviderOAuthSettingsPort
  map: Map<string, string>
  set: ReturnType<typeof vi.fn>
  get: (key: string) => string | undefined
} {
  const map = new Map(Object.entries(options.initial ?? {}))
  let failOnce = options.failSetOnce ?? false
  const set = vi.fn(async (key: string, value: string) => {
    if (failOnce) {
      failOnce = false
      throw new Error('settings write failed fake-settings-secret')
    }
    map.set(key, value)
  })
  const get = vi.fn((key: string) => map.get(key))
  const settings = {
    get,
    getOptimistic: get,
    set
  } as unknown as ProviderOAuthSettingsPort
  return { settings, map, set, get }
}

function createFakeModels(
  service: SharedProviderService,
  flow?: (ctx: {
    slug: string
    row: ProviderListRow
    interaction: AuthInteraction
    options?: { getDeviceId?: () => string; agentName?: string }
  }) => Promise<unknown>
): {
  models: {
    getProvider: ReturnType<typeof vi.fn>
    checkAuth: ReturnType<typeof vi.fn>
    login: ReturnType<typeof vi.fn>
  }
  login: ReturnType<typeof vi.fn>
} {
  const login = vi.fn()
  const checkAuth = vi.fn(async (slug: string) => {
    const row = builtinRow(service, slug)
    return service.getById(row.id)?.oauthConnected === 1 ? { type: 'oauth' as const } : undefined
  })
  const getProvider = vi.fn((slug: string) => ({
    id: slug,
    auth: {
      oauth: {
        login: async (
          interaction: AuthInteraction,
          options?: { getDeviceId?: () => string; agentName?: string }
        ) => {
          const row = builtinRow(service, slug)
          if (flow) return await flow({ slug, row, interaction, options })
          return JSON.parse(FUTURE_OAUTH)
        }
      }
    }
  }))
  return { models: { getProvider, checkAuth, login }, login }
}

function createCoordinator(
  service: SharedProviderService,
  models: ReturnType<typeof createFakeModels>['models'],
  settings: ProviderOAuthSettingsPort,
  portOverride?: Partial<ProviderCredentialPort>,
  options: {
    supportedSlugs?: readonly string[]
    openExternal?: (url: string) => void | Promise<unknown>
    loginTimeoutMs?: number
  } = {}
): {
  coordinator: ProviderOAuthCoordinator
  diagnostics: ProviderOAuthDiagnostic[]
  store: ReturnType<typeof createDbCredentialStore>
  port: ProviderCredentialPort
} {
  const basePort = service.credentialPort()
  const port = { ...basePort, ...portOverride } as ProviderCredentialPort
  const store = createDbCredentialStore(port)
  const diagnostics: ProviderOAuthDiagnostic[] = []
  const coordinator = new ProviderOAuthCoordinator({
    models: () => models as unknown as ProviderOAuthModelsPort,
    port: () => port as unknown as ProviderOAuthCredentialPort,
    credentialStore: () => store,
    settings,
    supportedSlugs: options.supportedSlugs,
    openExternal: options.openExternal,
    onDiagnostic: (event) => diagnostics.push(event),
    loginTimeoutMs: options.loginTimeoutMs
  })
  return { coordinator, diagnostics, store, port }
}

beforeEach(async () => {
  tempDir = await mkdtemp(join(tmpdir(), 'shuvix-oauth-int-'))
  dbPath = join(tempDir, 'shuvix.db')
  shared = undefined
  await openService(true)
})

afterEach(async () => {
  if (db?.isOpen) db.close()
  db = undefined
  shared = undefined
  nextCommitGate = undefined
  if (tempDir) {
    await rm(tempDir, { recursive: true, force: true })
    tempDir = ''
  }
  vi.restoreAllMocks()
})

describe('ProviderOAuthCoordinator · real 1A provider service integration', () => {
  it('INT-OAUTH-01 login awaits real saveOAuth commit; save failure is fixed persistence/no event; success writes once/one event and reopen reads back without auto-enable', async () => {
    const service = shared!
    const row = builtinRow(service, 'xai')
    const apiKeyBefore = 'fake-xai-api-key-sentinel'
    await service.updateProviderConfig(row.id, { apiKey: apiKeyBefore })
    notifications = 0
    const modelsBefore = JSON.stringify(service.listModels(row.id))
    const enabledBefore = service.getById(row.id)?.isEnabled

    const saveGate = deferred<void>()
    let saveStarted = false
    const events: ProviderOAuthUiEvent[] = []
    const fake = createFakeModels(service, async ({ interaction }) => {
      interaction.notify({
        type: 'auth_url',
        url: 'https://auth.example.test/oauth?state=fake-state-secret'
      })
      saveStarted = true
      await saveGate.promise
      return JSON.parse(FUTURE_OAUTH)
    })
    const { coordinator, diagnostics } = createCoordinator(
      service,
      fake.models,
      createSettings().settings
    )
    const loginPromise = coordinator.login(row.id, (event) => events.push(event))
    await vi.waitFor(() => expect(saveStarted).toBe(true))
    expect(await isSettled(loginPromise)).toBe(false)
    expect(service.getById(row.id)?.oauthConnected).toBe(0)
    expect(notifications).toBe(0)
    expect(events.some((event) => event.kind === 'finished')).toBe(false)

    saveGate.resolve()
    await expect(loginPromise).resolves.toEqual({ success: true })
    expect(fake.login).not.toHaveBeenCalled()
    expect(notifications).toBe(1)
    expect(service.getById(row.id)).toMatchObject({
      apiKey: apiKeyBefore,
      oauthConnected: 1,
      isEnabled: enabledBefore
    })
    expect(JSON.stringify(service.listModels(row.id))).toBe(modelsBefore)
    expect(events.map((event) => event.kind)).toEqual(['auth_url', 'finished'])
    expect(JSON.stringify(events)).not.toContain('fake-int-access-token')
    expect(JSON.stringify(events)).not.toContain('fake-int-refresh-token')
    expect(JSON.stringify(diagnostics)).not.toContain('fake-state-secret')
    expect(JSON.stringify(diagnostics)).not.toContain('fake-int-access-token')
    expect(diagnostics.at(-1)).toMatchObject({
      operation: 'oauth-login',
      providerId: row.id,
      slug: 'xai'
    })
    expect(diagnostics.at(-1)?.code).toBeUndefined()

    // SQL write failure: real ProviderService update ignored by trigger -> persistence, no event.
    notifications = 0
    const failureEvents: ProviderOAuthUiEvent[] = []
    const failing = createFakeModels(service, async () => ({
      ...JSON.parse(FUTURE_OAUTH),
      access: 'fake-int-access-token-update-fails'
    }))
    const failingCoord = createCoordinator(service, failing.models, createSettings().settings)
    db!.exec(
      'CREATE TRIGGER test_ignore_oauth_update BEFORE UPDATE ON providers BEGIN SELECT RAISE(IGNORE); END'
    )
    await expect(
      failingCoord.coordinator.login(row.id, (event) => failureEvents.push(event))
    ).resolves.toEqual({
      success: false,
      error: providerOAuthSafeMessage('persistence'),
      code: 'persistence'
    })
    db!.exec('DROP TRIGGER test_ignore_oauth_update')
    expect(notifications).toBe(0)
    expect(service.getById(row.id)).toMatchObject({
      apiKey: apiKeyBefore,
      oauthConnected: 1,
      isEnabled: enabledBefore
    })
    expect(failureEvents.filter((event) => event.kind === 'finished')).toHaveLength(1)
    expect(JSON.stringify(failingCoord.diagnostics)).not.toContain(
      'fake-int-access-token-update-fails'
    )
    expect(failingCoord.diagnostics.at(-1)).toMatchObject({
      operation: 'oauth-login',
      providerId: row.id,
      slug: 'xai',
      code: 'persistence'
    })

    const savedJson = service.readOAuthCredential(row.id)
    expect(savedJson).toBeTruthy()
    await openService(false)
    expect(shared!.readOAuthCredential(row.id)).toBe(savedJson)
    expect(shared!.getById(row.id)).toMatchObject({
      apiKey: apiKeyBefore,
      oauthConnected: 1,
      isEnabled: enabledBefore
    })
  })

  it('INT-OAUTH-02 logout cancels flow-phase login and waits write-confirmation settlement before store.delete clear; no late resurrection; API key kept; failure fixed persistence/retry; custom residual cleared; reopen state', async () => {
    const service = shared!
    const row = builtinRow(service, 'xai')
    const apiKey = 'fake-logout-api-key-sentinel'
    await service.updateProviderConfig(row.id, { apiKey })
    notifications = 0

    // Flow-phase logout: late flow resolution after abort writes nothing.
    const flowEntered = deferred<void>()
    const flowRelease = deferred<void>()
    const flowFake = createFakeModels(service, async () => {
      flowEntered.resolve()
      await flowRelease.promise
      return JSON.parse(FUTURE_OAUTH)
    })
    const flowCoord = createCoordinator(service, flowFake.models, createSettings().settings)
    const flowEvents: ProviderOAuthUiEvent[] = []
    const flowLogin = flowCoord.coordinator.login(row.id, (event) => flowEvents.push(event), {
      owner: 'owner-a'
    })
    await flowEntered.promise
    await expect(flowCoord.coordinator.logout(row.id)).resolves.toBeUndefined()
    await expect(flowLogin).resolves.toMatchObject({
      success: false,
      code: 'cancelled',
      cancelled: true
    })
    flowRelease.resolve()
    await flushMicrotasks()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(flowEvents.filter((event) => event.kind === 'finished')).toHaveLength(1)
    expect(service.readOAuthCredential(row.id)).toBeUndefined()
    expect(notifications).toBe(0)

    // Write-confirmation logout: waits SQL commit, clears after, cannot resurrect.
    const gate = { entered: deferred<void>(), release: deferred<void>() }
    const writeFake = createFakeModels(service)
    const writeCoord = createCoordinator(service, writeFake.models, createSettings().settings)
    const writeEvents: ProviderOAuthUiEvent[] = []
    nextCommitGate = gate
    const writeLogin = writeCoord.coordinator.login(row.id, (event) => writeEvents.push(event))
    await gate.entered.promise
    const logoutPromise = writeCoord.coordinator.logout(row.id)
    expect(await isSettled(logoutPromise)).toBe(false)
    expect(await isSettled(writeLogin)).toBe(false)
    gate.release.resolve()
    await expect(writeLogin).resolves.toEqual({ success: true })
    await expect(logoutPromise).resolves.toBeUndefined()
    expect(service.readOAuthCredential(row.id)).toBeUndefined()
    expect(service.getById(row.id)).toMatchObject({
      apiKey,
      oauthConnected: 0
    })
    expect(notifications).toBe(2)
    expect(writeEvents.filter((event) => event.kind === 'finished')).toHaveLength(1)

    // Clear failure fixed safe persistence, credential kept, retry succeeds.
    await service.saveOAuthCredential(row.id, FUTURE_OAUTH)
    notifications = 0
    let failClearOnce = true
    const retryFake = createFakeModels(service)
    const retryCoord = createCoordinator(service, retryFake.models, createSettings().settings, {
      clearOAuth: async (rowId: string) => {
        if (failClearOnce) {
          failClearOnce = false
          throw new Error(
            'logout raw failure fake-logout-secret https://provider.invalid/x?key=fake-logout-secret'
          )
        }
        await service.credentialPort().clearOAuth(rowId)
      }
    })
    const logoutError = await retryCoord.coordinator.logout(row.id).catch((error) => error)
    expect(logoutError).toBeInstanceOf(ProviderOAuthError)
    expect(logoutError).toMatchObject({
      name: 'ProviderOAuthError',
      code: 'persistence',
      message: providerOAuthSafeMessage('persistence')
    })
    expect((logoutError as { cause?: unknown }).cause).toBeUndefined()
    expect(String(logoutError)).not.toContain('fake-logout-secret')
    expect(JSON.stringify(retryCoord.diagnostics)).not.toContain('fake-logout-secret')
    expect(retryCoord.diagnostics.at(-1)).toMatchObject({
      operation: 'oauth-logout',
      providerId: row.id,
      slug: 'xai',
      code: 'persistence'
    })
    expect(service.readOAuthCredential(row.id)).toBeDefined()
    expect(service.getById(row.id)?.oauthConnected).toBe(1)
    expect(notifications).toBe(0)

    await expect(retryCoord.coordinator.logout(row.id)).resolves.toBeUndefined()
    expect(service.readOAuthCredential(row.id)).toBeUndefined()
    expect(service.getById(row.id)).toMatchObject({ apiKey, oauthConnected: 0 })
    expect(notifications).toBe(1)

    // Custom residual OAuth clears through store.delete (no models.logout).
    const custom = await service.addProvider({
      name: 'Residual OAuth Custom',
      baseUrl: 'https://residual.local',
      apiKey: 'fake-custom-api-key-sentinel',
      apiProtocol: 'openai-completions'
    })
    await service.saveOAuthCredential(custom.id, FUTURE_OAUTH)
    notifications = 0
    const customFake = createFakeModels(service)
    const customCoord = createCoordinator(
      service,
      customFake.models,
      createSettings().settings
    ).coordinator
    await expect(customCoord.logout(custom.id)).resolves.toBeUndefined()
    expect(customFake.login).not.toHaveBeenCalled()
    expect(service.readOAuthCredential(custom.id)).toBeUndefined()
    expect(service.getById(custom.id)).toMatchObject({
      apiKey: 'fake-custom-api-key-sentinel',
      oauthConnected: 0
    })
    expect(notifications).toBe(1)

    await openService(false)
    expect(shared!.readOAuthCredential(row.id)).toBeUndefined()
    expect(shared!.getById(row.id)).toMatchObject({ apiKey, oauthConnected: 0 })
    expect(shared!.readOAuthCredential(custom.id)).toBeUndefined()
    expect(shared!.getById(custom.id)?.apiKey).toBe('fake-custom-api-key-sentinel')
  })

  it('INT-OAUTH-03 fixed error categories/diagnostics hide raw secrets; device id persistence failure diagnoses and retries stably', async () => {
    const service = shared!
    const row = builtinRow(service, 'xai')
    notifications = 0

    const settings = createSettings({ failSetOnce: true })
    const deviceIds: string[] = []
    const deviceFake = createFakeModels(service, async ({ options }) => {
      const first = options?.getDeviceId?.()
      const second = options?.getDeviceId?.()
      if (first) deviceIds.push(first)
      if (second) deviceIds.push(second)
      return JSON.parse(FUTURE_OAUTH)
    })
    const device = createCoordinator(service, deviceFake.models, settings.settings)
    await expect(device.coordinator.login(row.id, () => undefined)).resolves.toEqual({
      success: true
    })
    await vi.waitFor(() =>
      expect(
        device.diagnostics.some(
          (entry) => entry.operation === 'oauth-device-id' && entry.code === 'persistence'
        )
      ).toBe(true)
    )
    expect(deviceIds[0]).toBeTruthy()
    expect(deviceIds[1]).toBe(deviceIds[0])
    expect(settings.set).toHaveBeenCalledTimes(1)
    expect(settings.map.get(PROVIDER_OAUTH_DEVICE_ID_KEY)).toBeUndefined()
    expect(JSON.stringify(device.diagnostics)).not.toContain('fake-settings-secret')

    await expect(device.coordinator.login(row.id, () => undefined)).resolves.toEqual({
      success: true
    })
    await vi.waitFor(() =>
      expect(settings.map.get(PROVIDER_OAUTH_DEVICE_ID_KEY)).toBe(deviceIds[0])
    )
    expect(settings.set).toHaveBeenCalledTimes(2)
    await expect(device.coordinator.login(row.id, () => undefined)).resolves.toEqual({
      success: true
    })
    expect(deviceIds.slice(-2)).toEqual([deviceIds[0], deviceIds[0]])
    expect(settings.set).toHaveBeenCalledTimes(2)
    expect(settings.get(PROVIDER_OAUTH_DEVICE_ID_KEY)).toBe(deviceIds[0])

    const secret = 'fake-error-secret-sentinel'
    const failures: Array<[ProviderOAuthErrorCode, unknown]> = [
      [
        'network',
        new TypeError(`network failed ${secret} https://bad.invalid/x?key=${secret}`, {
          cause: new Error(`cause ${secret}`)
        })
      ],
      ['http', new Error(`HTTP 500 body ${secret} https://bad.invalid/x?key=${secret}`)],
      [
        'http',
        new ModelsError('auth', `store failed ${secret}`, {
          cause: new Error(`cause ${secret}`)
        })
      ]
    ]
    for (const [code, error] of failures) {
      notifications = 0
      const failingFake = createFakeModels(service, async () => {
        throw error
      })
      const failing = createCoordinator(service, failingFake.models, createSettings().settings)
      const result = await failing.coordinator.login(row.id, () => undefined)
      expect(result, code).toEqual({
        success: false,
        error: providerOAuthSafeMessage(code),
        code
      })
      const serialized = `${JSON.stringify(result)} ${JSON.stringify(failing.diagnostics)}`
      expect(serialized, code).not.toContain(secret)
      expect(serialized, code).not.toContain('cause')
      expect(notifications, code).toBe(0)
      expect(failing.diagnostics.at(-1), code).toMatchObject({
        operation: 'oauth-login',
        providerId: row.id,
        slug: 'xai',
        code
      })
    }
  })
})
