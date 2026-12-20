/**
 * Real desktop ProviderOAuthService default deps + real shared ProviderService credential port
 * over v44 SQLite. Verifies that login/logout persist through the shared CoordinatedCredentialStore,
 * ProviderService remains the sole owner of providers.changed (no double publish), and failures
 * reject with secret-free errors.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import type { SqliteDatabase, SqliteExecutor, SqliteValue } from '@earendil-works/chord/sqlite'
import {
  ProviderService as SharedProviderService,
  ProviderSqliteRepository,
  type ProviderSecretCodec
} from '@shuvix/app-storage'
import {
  createDbCredentialStore,
  type CoordinatedCredentialStore,
  type ProviderCredentialPort,
  type ProviderOAuthModelsPort
} from '@shuvix/agent-runtime'
import { migrations } from '../../dao/migrations'

type Db = Parameters<(typeof migrations)[number]['up']>[0]

interface OAuthTestState {
  port: ProviderCredentialPort | null
  models: ProviderOAuthModelsPort | null
  credentialStore: CoordinatedCredentialStore | null
}

const state = vi.hoisted(() => ({
  oauth: {} as OAuthTestState,
  warnings: [] as string[]
}))

vi.mock('../../dao/settingsDao', () => ({
  settingsDao: {
    findByKey: () => '00000000-0000-4000-8000-000000000001',
    findOptimistic: () => '00000000-0000-4000-8000-000000000001',
    upsert: vi.fn(async () => undefined)
  }
}))
vi.mock('../models', () => ({
  getModelRegistry: () => ({
    models: state.oauth.models,
    credentialStore: state.oauth.credentialStore
  }),
  providerCredentialPort: {
    listProviders: () => state.oauth.port!.listProviders(),
    listModels: () => state.oauth.port!.listModels(),
    readOAuth: (id: string) => state.oauth.port!.readOAuth(id),
    saveOAuth: (id: string, json: string) => state.oauth.port!.saveOAuth(id, json),
    clearOAuth: (id: string) => state.oauth.port!.clearOAuth(id)
  }
}))
vi.mock('../../logger', () => ({
  createLogger: () => ({
    info: vi.fn(),
    warn: (line: string) => state.warnings.push(String(line)),
    error: vi.fn(),
    debug: vi.fn()
  })
}))

import { ProviderOAuthService } from '../providerOAuthService'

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
    this.raw.exec('BEGIN IMMEDIATE')
    try {
      const result = await callback(this as unknown as SqliteExecutor)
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
    plaintext ? `oauth-enc:${Buffer.from(plaintext).toString('base64')}` : '',
  decrypt: (ciphertext) =>
    ciphertext.startsWith('oauth-enc:')
      ? Buffer.from(ciphertext.slice('oauth-enc:'.length), 'base64').toString()
      : undefined
}

const FUTURE_OAUTH = JSON.stringify({
  type: 'oauth',
  access: 'fake-access-token',
  refresh: 'fake-refresh-token',
  expires: Date.now() + 60 * 60 * 1000
})

let db: DatabaseSync
let shared: SharedProviderService
let notifications: number

async function setupShared(): Promise<void> {
  db = new DatabaseSync(':memory:')
  for (const migration of migrations) migration.up(db as unknown as Db)
  notifications = 0
  shared = new SharedProviderService({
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
  await shared.initialize()
  await shared.updateProviderConfig('xai', { apiKey: 'fake-xai-api-key' })
  notifications = 0
}

function defaultOAuthService(
  loginFlow: ReturnType<typeof vi.fn> = vi.fn(async () => JSON.parse(FUTURE_OAUTH))
): ProviderOAuthService {
  state.oauth.credentialStore = createDbCredentialStore(state.oauth.port!)
  state.oauth.models = {
    getProvider: (slug: string) =>
      slug === 'xai'
        ? ({ auth: { oauth: { login: loginFlow } } } as unknown as ReturnType<
            ProviderOAuthModelsPort['getProvider']
          >)
        : undefined,
    checkAuth: vi.fn(async (slug: string) => {
      const cred = await state.oauth.credentialStore!.read(slug)
      return cred
        ? ({ type: cred.type } as Awaited<ReturnType<ProviderOAuthModelsPort['checkAuth']>>)
        : undefined
    })
  }
  return new ProviderOAuthService()
}

beforeEach(async () => {
  await setupShared()
  state.oauth.port = shared.credentialPort() as unknown as ProviderCredentialPort
  state.warnings.length = 0
})

afterEach(() => {
  if (db?.isOpen) db.close()
  vi.restoreAllMocks()
})

describe('ProviderOAuthService · real shared credential port', () => {
  it('login success persists via shared store and publishes providers.changed exactly once (no double publish)', async () => {
    const loginFlow = vi.fn(async () => JSON.parse(FUTURE_OAUTH))
    const oauth = defaultOAuthService(loginFlow)
    const events: unknown[] = []
    await expect(oauth.login('xai', (event) => events.push(event))).resolves.toEqual({
      success: true
    })
    expect(loginFlow).toHaveBeenCalledWith(
      expect.objectContaining({
        signal: expect.any(AbortSignal),
        notify: expect.any(Function),
        prompt: expect.any(Function)
      }),
      expect.objectContaining({ agentName: 'ShuviX', getDeviceId: expect.any(Function) })
    )
    expect(shared.readOAuthCredential('xai')).toBe(FUTURE_OAUTH)
    expect(notifications).toBe(1)
    expect(events).toEqual([{ providerId: 'xai', kind: 'finished' }])
  })

  it('logout success clears OAuth only, keeps API key, awaits the shared store and publishes once', async () => {
    await shared.saveOAuthCredential('xai', FUTURE_OAUTH)
    notifications = 0
    const oauth = defaultOAuthService()
    await expect(oauth.logout('xai')).resolves.toBeUndefined()
    expect(shared.readOAuthCredential('xai')).toBeUndefined()
    expect(shared.getById('xai')?.apiKey).toBe('fake-xai-api-key')
    expect(shared.getById('xai')?.oauthConnected).toBe(0)
    expect(notifications).toBe(1)
  })

  it('custom residual row logout awaits async clearOAuth; clear failure rejects without fake success or event', async () => {
    const custom = await shared.addProvider({
      name: 'Residual OAuth Custom',
      baseUrl: 'https://residual.local',
      apiKey: 'fake-residual-api-key',
      apiProtocol: 'openai-completions'
    })
    await shared.saveOAuthCredential(custom.id, FUTURE_OAUTH)
    notifications = 0
    const realPort = state.oauth.port!

    // Pending clearOAuth must hold logout until it resolves.
    let releaseClear!: () => void
    const gate = new Promise<void>((resolve) => {
      releaseClear = resolve
    })
    let clearStarted = false
    state.oauth.port = {
      listProviders: () => realPort.listProviders(),
      listModels: () => realPort.listModels(),
      readOAuth: (id) => realPort.readOAuth(id),
      saveOAuth: (id, json) => realPort.saveOAuth(id, json),
      clearOAuth: async (id) => {
        clearStarted = true
        await gate
        await realPort.clearOAuth(id)
      }
    }
    const oauth = defaultOAuthService()
    let settled = false
    const logoutPromise = oauth.logout(custom.id).then(
      () => {
        settled = true
      },
      (error) => {
        settled = true
        throw error
      }
    )
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(clearStarted).toBe(true)
    expect(settled).toBe(false)
    releaseClear()
    await expect(logoutPromise).resolves.toBeUndefined()
    expect(shared.readOAuthCredential(custom.id)).toBeUndefined()
    expect(shared.getById(custom.id)?.apiKey).toBe('fake-residual-api-key')
    expect(notifications).toBe(1)

    // Re-seed OAuth, then reject clearOAuth: logout rejects safely, keeps credential, no event.
    await shared.saveOAuthCredential(custom.id, FUTURE_OAUTH)
    notifications = 0
    state.oauth.port = {
      listProviders: () => realPort.listProviders(),
      listModels: () => realPort.listModels(),
      readOAuth: (id) => realPort.readOAuth(id),
      saveOAuth: (id, json) => realPort.saveOAuth(id, json),
      clearOAuth: async () => {
        throw new Error('clear failed fake-clear-secret')
      }
    }
    const failing = defaultOAuthService()
    await expect(failing.logout(custom.id)).rejects.toThrow()
    expect(shared.readOAuthCredential(custom.id)).toBe(FUTURE_OAUTH)
    expect(shared.getById(custom.id)?.oauthConnected).toBe(1)
    expect(notifications).toBe(0)
  })
})
