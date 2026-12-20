/**
 * Desktop litellmService bundled resource + providerService.fillAllMissingCapabilities:
 * remote fetch stub fails (offline) -> loads real bundled apps/desktop/resources/litellm-models.json,
 * matching shared resolver rules; fillAllMissingCapabilities only fills empty capabilities.
 */
import { fileURLToPath } from 'node:url'
import { resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import type { SqliteDatabase, SqliteExecutor, SqliteValue } from '@earendil-works/chord/sqlite'
import { ProviderSqliteRepository, type ProviderSecretCodec } from '@shuvix/app-storage'
import { migrations } from '../../dao/migrations'

type Db = Parameters<(typeof migrations)[number]['up']>[0]

const desktopRoot = resolve(fileURLToPath(new URL('../../../../', import.meta.url)))

const state = vi.hoisted(() => ({
  db: null as unknown as DatabaseSync,
  published: [] as unknown[],
  warns: [] as string[]
}))

vi.mock('electron', () => ({
  app: {
    getAppPath: () => desktopRoot,
    getPath: () => '/nonexistent/shuvix-unit',
    isPackaged: false
  }
}))
vi.mock('@electron-toolkit/utils', () => ({ is: { dev: true } }))
vi.mock('../../utils/paths', () => ({
  getDataDir: () => '/nonexistent/shuvix-litellm-cache-dir'
}))
vi.mock('../../logger', () => ({
  createLogger: () => ({
    info: vi.fn(),
    warn: (line: string) => state.warns.push(String(line)),
    error: vi.fn(),
    debug: vi.fn()
  })
}))
vi.mock('../../dao/database', () => ({
  databaseManager: {
    getSharedBusinessExecutor: () => {
      throw new Error('tests inject repository')
    }
  }
}))
vi.mock('../../utils/crypto', () => ({
  encrypt: (value: string) => (value ? `lite-enc:${Buffer.from(value).toString('base64')}` : ''),
  decrypt: (value: string) =>
    value.startsWith('lite-enc:')
      ? Buffer.from(value.slice('lite-enc:'.length), 'base64').toString()
      : ''
}))
vi.mock('../../utils/appEventBus', () => ({
  appEventBus: { publish: (event: unknown) => state.published.push(event) }
}))

import { litellmService } from '../litellmService'
import { ProviderService } from '../providerService'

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
    plaintext ? `lite-enc:${Buffer.from(plaintext).toString('base64')}` : '',
  decrypt: (ciphertext) =>
    ciphertext.startsWith('lite-enc:')
      ? Buffer.from(ciphertext.slice('lite-enc:'.length), 'base64').toString()
      : undefined
}

beforeEach(() => {
  vi.unstubAllGlobals()
  state.published.length = 0
  state.warns.length = 0
  state.db = new DatabaseSync(':memory:')
  for (const migration of migrations) migration.up(state.db as unknown as Db)
})

afterEach(() => {
  if (state.db?.isOpen) state.db.close()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('desktop litellmService + provider capabilities fill', () => {
  it('loads the real bundled resource offline and matches shared resolver capabilities', async () => {
    const fetchMock = vi.fn(async () => {
      throw new Error('offline fake network')
    })
    vi.stubGlobal('fetch', fetchMock)
    await litellmService.init()
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(litellmService.isReady()).toBe(true)

    const caps = litellmService.getModelCapabilities(
      'gpt-4o-mini',
      'openai',
      'https://api.openai.com/v1'
    )
    expect(caps).toMatchObject({
      vision: true,
      functionCalling: true,
      maxInputTokens: 128000,
      maxOutputTokens: 16384
    })
    // Base-url inference and provider prefix both use the same shared resolver.
    expect(
      litellmService.getModelCapabilities('gpt-4o-mini', 'other', 'https://api.openai.com/v1')
    ).toEqual(caps)
    expect(litellmService.getModelCapabilities('not-a-real-model-id-xyz')).toBeNull()
  })

  it('providerService.fillAllMissingCapabilities fills only empty capabilities and preserves existing values', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new Error('offline fake network')
      })
    )
    await litellmService.init()
    const notifications: unknown[] = []
    const service = new ProviderService({
      repository: new ProviderSqliteRepository(new NodeSqliteDb(state.db)),
      codec,
      now: () => 1000,
      notifyChanged: () => notifications.push({ type: 'providers.changed' }),
      capabilityResolver: litellmService,
      getBuiltinModels: () => []
    })
    await service.initialize()
    const provider = await service.addCustomProvider({
      name: 'bundled-fill',
      baseUrl: 'https://api.openai.com/v1',
      apiKey: '',
      apiProtocol: 'openai-completions'
    })
    state.db
      .prepare(
        'INSERT INTO provider_models (id, providerId, modelId, isEnabled, sortOrder, capabilities) VALUES (?, ?, ?, 1, 0, ?)'
      )
      .run('m-fill', provider.id, 'gpt-4o-mini', '{}')
    state.db
      .prepare(
        'INSERT INTO provider_models (id, providerId, modelId, isEnabled, sortOrder, capabilities) VALUES (?, ?, ?, 1, 1, ?)'
      )
      .run('m-keep', provider.id, 'existing-model', '{"vision":false,"custom":true}')
    notifications.length = 0

    await expect(service.fillAllMissingCapabilities()).resolves.toBe(1)
    const rows = state.db
      .prepare('SELECT id, capabilities FROM provider_models WHERE providerId = ? ORDER BY id')
      .all(provider.id) as Array<{ id: string; capabilities: string }>
    expect(JSON.parse(rows.find((r) => r.id === 'm-fill')!.capabilities)).toMatchObject({
      vision: true,
      maxInputTokens: 128000,
      maxOutputTokens: 16384
    })
    expect(JSON.parse(rows.find((r) => r.id === 'm-keep')!.capabilities)).toEqual({
      vision: false,
      custom: true
    })
    expect(notifications).toHaveLength(1)
    notifications.length = 0
    await expect(service.fillAllMissingCapabilities()).resolves.toBe(0)
    expect(notifications).toEqual([])
  })
})
