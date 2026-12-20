/**
 * Real desktop ProviderOAuthService default deps + real shared ProviderService credential port
 * over v44 SQLite. Fake models/login only persist through the same credential port, so the shared
 * ProviderService remains the sole owner of providers.changed (no double publish from OAuth).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import type { SqliteDatabase, SqliteExecutor, SqliteValue } from '@earendil-works/chord/sqlite'
import {
  ProviderService as SharedProviderService,
  ProviderSqliteRepository,
  type ProviderSecretCodec
} from '@shuvix/app-storage'
import { migrations } from '../../dao/migrations'

type Db = Parameters<(typeof migrations)[number]['up']>[0]

interface OAuthTestState {
  port: {
    listProviders: () => ReturnType<
      SharedProviderService['credentialPort']
    >['listProviders'] extends () => infer R
      ? R
      : never
    readOAuth: (id: string) => string | undefined
    clearOAuth: (id: string) => Promise<void> | void
    saveOAuth?: (id: string, json: string) => Promise<void> | void
  } | null
  models: {
    login: ReturnType<typeof vi.fn>
    logout: ReturnType<typeof vi.fn>
    checkAuth: ReturnType<typeof vi.fn>
  } | null
}

const state = vi.hoisted(() => ({
  oauth: {} as OAuthTestState,
  warnings: [] as string[]
}))

vi.mock('../../dao/settingsDao', () => ({
  settingsDao: {
    findByKey: () => undefined,
    findOptimistic: () => 'test-device-id',
    upsert: vi.fn(async () => undefined)
  }
}))
vi.mock('../models', () => ({
  getModelRegistry: () => ({ models: state.oauth.models }),
  providerCredentialPort: {
    listProviders: () => state.oauth.port!.listProviders(),
    readOAuth: (id: string) => state.oauth.port!.readOAuth(id),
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

function defaultOAuthService(models: OAuthTestState['models']): ProviderOAuthService {
  state.oauth.models = models
  return new ProviderOAuthService()
}

beforeEach(async () => {
  await setupShared()
  state.oauth.port = shared.credentialPort()
  state.warnings.length = 0
})

afterEach(() => {
  if (db?.isOpen) db.close()
  vi.restoreAllMocks()
})

describe('ProviderOAuthService · real shared credential port', () => {
  it('login success persists via shared store and publishes providers.changed exactly once (no double publish)', async () => {
    const models: OAuthTestState['models'] = {
      login: vi.fn(async (slug: string) => {
        await state.oauth.port!.saveOAuth!(slug, FUTURE_OAUTH)
        return JSON.parse(FUTURE_OAUTH)
      }),
      logout: vi.fn(async (slug: string) => {
        await state.oauth.port!.clearOAuth(slug)
      }),
      checkAuth: vi.fn(async () => ({ type: 'oauth' }))
    }
    const oauth = defaultOAuthService(models)
    const events: unknown[] = []
    await expect(oauth.login('xai', (event) => events.push(event))).resolves.toEqual({
      success: true
    })
    expect(models.login).toHaveBeenCalledWith(
      'xai',
      'oauth',
      expect.objectContaining({
        signal: expect.any(AbortSignal),
        notify: expect.any(Function),
        prompt: expect.any(Function)
      }),
      expect.objectContaining({ agentName: 'ShuviX', getDeviceId: expect.any(Function) })
    )
    expect(shared.readOAuthCredential('xai')).toBe(FUTURE_OAUTH)
    expect(notifications).toBe(1)
    expect(events).toEqual([])
  })

  it('logout success clears OAuth only, keeps API key, awaits the shared store and publishes once', async () => {
    await shared.saveOAuthCredential('xai', FUTURE_OAUTH)
    notifications = 0
    const models: OAuthTestState['models'] = {
      login: vi.fn(),
      logout: vi.fn(async (slug: string) => {
        await state.oauth.port!.clearOAuth(slug)
      }),
      checkAuth: vi.fn(async () => undefined)
    }
    const oauth = defaultOAuthService(models)
    await expect(oauth.logout('xai')).resolves.toBeUndefined()
    expect(models.logout).toHaveBeenCalledWith('xai')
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
    const models: OAuthTestState['models'] = {
      login: vi.fn(),
      logout: vi.fn(),
      checkAuth: vi.fn(async () => undefined)
    }

    // Pending clearOAuth must hold logout until it resolves.
    let releaseClear!: () => void
    const gate = new Promise<void>((resolve) => {
      releaseClear = resolve
    })
    let clearStarted = false
    state.oauth.port = {
      listProviders: () => realPort.listProviders(),
      readOAuth: (id) => realPort.readOAuth(id),
      clearOAuth: async (id) => {
        clearStarted = true
        await gate
        await realPort.clearOAuth(id)
      }
    }
    const oauth = defaultOAuthService(models)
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

    // Re-seed OAuth, then reject clearOAuth: logout rejects, keeps credential, no event.
    await shared.saveOAuthCredential(custom.id, FUTURE_OAUTH)
    notifications = 0
    state.oauth.port = {
      listProviders: () => realPort.listProviders(),
      readOAuth: (id) => realPort.readOAuth(id),
      clearOAuth: async () => {
        throw new Error('clear failed fake-clear-secret')
      }
    }
    const failing = defaultOAuthService({
      login: vi.fn(),
      logout: vi.fn(),
      checkAuth: vi.fn(async () => undefined)
    })
    await expect(failing.logout(custom.id)).rejects.toThrow('clear failed fake-clear-secret')
    expect(shared.readOAuthCredential(custom.id)).toBe(FUTURE_OAUTH)
    expect(shared.getById(custom.id)?.oauthConnected).toBe(1)
    expect(notifications).toBe(0)
  })
})
