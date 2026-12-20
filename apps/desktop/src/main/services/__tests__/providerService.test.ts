/**
 * Desktop providerService facade over the shared ProviderService — real pi-ai catalog, real
 * in-memory SQLite v44 tables, fake network only. Preserves PS-1..PS-6 behavior assertions:
 *
 *   PS-1 syncAll builtin rows; typesafe writes nothing; openai gets pi ids
 *   PS-2 typesafe single sync → {total:0, added:0}, nothing written
 *   PS-3 builtin openai OAuth sync uses pi catalog, keeps out-of-catalog rows, publishes once
 *   PS-4 xai / kimi-coding OAuth sync uses catalog without fetching
 *   PS-5 non-OAuth builtin/custom fetches /models, dedupes/sorts, writes models and publishes
 *   PS-6 empty remote list rejects, writes/publishes nothing
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import type { SqliteDatabase, SqliteExecutor, SqliteValue } from '@earendil-works/chord/sqlite'
import { getBuiltinModels } from '@earendil-works/pi-ai/providers/all'
import { BUILTIN_PROVIDERS } from '@shuvix/chat-protocol/providerCatalog'
import { ProviderSqliteRepository, type ProviderSecretCodec } from '@shuvix/app-storage'

const hoisted = vi.hoisted(() => ({
  infoLines: [] as string[],
  published: [] as unknown[]
}))

vi.mock('electron', () => ({ app: { getPath: () => '/nonexistent/shuvix-unit' } }))
vi.mock('../../dao/database', () => ({
  databaseManager: {
    getSharedBusinessExecutor: () => {
      throw new Error('tests inject a node:sqlite repository')
    }
  }
}))
vi.mock('../../utils/crypto', () => ({
  encrypt: (value: string) => value,
  decrypt: (value: string) => value
}))
vi.mock('../../utils/appEventBus', () => ({
  appEventBus: { publish: (event: unknown) => void hoisted.published.push(event) }
}))
vi.mock('../litellmService', () => ({
  litellmService: { isReady: () => false, getModelCapabilities: () => undefined }
}))
vi.mock('../../logger', () => ({
  createLogger: () => ({
    info: (line: string) => void hoisted.infoLines.push(String(line)),
    warn: () => {},
    error: () => {},
    debug: () => {}
  })
}))

import { ProviderService } from '../providerService'

const codec: ProviderSecretCodec = {
  encrypt: (value) => value,
  decrypt: (value) => value || undefined
}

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

const SCHEMA = `CREATE TABLE providers (
  id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, displayName TEXT NOT NULL DEFAULT '',
  apiKey TEXT DEFAULT '', baseUrl TEXT DEFAULT '', apiProtocol TEXT NOT NULL DEFAULT 'openai-completions',
  isBuiltin INTEGER NOT NULL DEFAULT 1, isEnabled INTEGER NOT NULL DEFAULT 1, sortOrder INTEGER NOT NULL DEFAULT 0,
  createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL, metadata TEXT NOT NULL DEFAULT '{}', oauth TEXT NOT NULL DEFAULT ''
);
CREATE TABLE provider_models (
  id TEXT PRIMARY KEY, providerId TEXT NOT NULL, modelId TEXT NOT NULL, isEnabled INTEGER DEFAULT 0,
  sortOrder INTEGER DEFAULT 0, capabilities TEXT DEFAULT '{}'
);
CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);`

let db: DatabaseSync

function insertProvider(row: {
  id: string
  name: string
  displayName?: string
  apiKey?: string
  baseUrl?: string
  apiProtocol?: string
  metadata?: string
  oauth?: string
  isBuiltin?: number
  isEnabled?: number
  sortOrder?: number
}): void {
  db.prepare(
    `INSERT INTO providers (id, name, displayName, apiKey, baseUrl, apiProtocol, metadata, oauth, isBuiltin, isEnabled, sortOrder, createdAt, updatedAt)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 1)`
  ).run(
    row.id,
    row.name,
    row.displayName ?? '',
    row.apiKey ?? '',
    row.baseUrl ?? '',
    row.apiProtocol ?? 'openai-completions',
    row.metadata ?? '{}',
    row.oauth ?? '',
    row.isBuiltin ?? 1,
    row.isEnabled ?? 0,
    row.sortOrder ?? 0
  )
}

function seedBuiltins(): void {
  BUILTIN_PROVIDERS.forEach((entry, index) => {
    insertProvider({
      id: entry.name,
      name: entry.name,
      displayName: entry.displayName,
      baseUrl: entry.baseUrl,
      sortOrder: index
    })
  })
}

function insertModel(
  id: string,
  providerId: string,
  modelId: string,
  options: { isEnabled?: number; sortOrder?: number; capabilities?: string } = {}
): void {
  db.prepare(
    'INSERT INTO provider_models (id, providerId, modelId, isEnabled, sortOrder, capabilities) VALUES (?, ?, ?, ?, ?, ?)'
  ).run(
    id,
    providerId,
    modelId,
    options.isEnabled ?? 0,
    options.sortOrder ?? 0,
    options.capabilities ?? '{}'
  )
}

function modelIds(providerId: string): string[] {
  return (
    db
      .prepare('SELECT modelId FROM provider_models WHERE providerId = ? ORDER BY sortOrder ASC')
      .all(providerId) as Array<{ modelId: string }>
  ).map((row) => row.modelId)
}

function makeService(
  options: {
    modelsAuth?: {
      getAuth: (providerId: string) => Promise<{ auth?: { apiKey?: string } } | undefined>
    }
  } = {}
): ProviderService {
  return new ProviderService({
    repository: new ProviderSqliteRepository(new NodeSqliteDb(db)),
    codec,
    capabilityResolver: null,
    getBuiltinModels: (slug) => getBuiltinModels(slug as Parameters<typeof getBuiltinModels>[0]),
    modelsAuth: options.modelsAuth ?? { getAuth: async () => undefined },
    notifyChanged: () => hoisted.published.push({ type: 'providers.changed' })
  })
}

function catalogIds(slug: string): string[] {
  return getBuiltinModels(slug as Parameters<typeof getBuiltinModels>[0]).map((model) => model.id)
}

beforeEach(() => {
  db = new DatabaseSync(':memory:')
  db.exec(SCHEMA)
  seedBuiltins()
  hoisted.infoLines.length = 0
  hoisted.published.length = 0
  vi.restoreAllMocks()
})

afterEach(() => {
  db.close()
  vi.unstubAllGlobals()
})

describe('syncAllBuiltinModels', () => {
  it('PS-1 writes no model rows for typesafe and never logs it; openai gets exactly pi’s ids', async () => {
    const service = makeService()
    await service.initialize()
    await service.syncAllBuiltinModels()

    expect(modelIds('typesafe')).toEqual([])
    expect(hoisted.infoLines.filter((line) => /typesafe/i.test(line))).toEqual([])
    expect(modelIds('openai')).toEqual(catalogIds('openai'))
    expect(hoisted.infoLines.length).toBeGreaterThan(0)
  })
})

describe('syncBuiltinModels', () => {
  it('PS-2 typesafe → {total:0, added:0}, nothing written', async () => {
    const service = makeService()
    await service.initialize()
    await expect(service.syncBuiltinModels('typesafe', 'typesafe')).resolves.toEqual({
      total: 0,
      added: 0
    })
    expect(db.prepare('SELECT COUNT(*) AS count FROM provider_models').get()).toEqual({ count: 0 })
  })
})

describe('syncModelsFromProvider', () => {
  it('PS-3 openai signed in with a subscription syncs from pi’s catalog and never fetches', async () => {
    db.prepare(
      `UPDATE providers SET oauth = ?, apiProtocol = ?, baseUrl = ? WHERE id = 'openai'`
    ).run(
      '{"type":"oauth","access":"a","refresh":"r","expires":1}',
      'openai-responses',
      'https://api.openai.com/v1'
    )
    const ids = catalogIds('openai')
    expect(ids.length).toBeGreaterThan(1)
    insertModel('openai:first', 'openai', ids[0], { isEnabled: 1, sortOrder: 0 })
    insertModel('openai:legacy', 'openai', 'legacy-model', { isEnabled: 1, sortOrder: 1 })
    const modelsAuth = { getAuth: vi.fn(async () => ({ auth: { apiKey: 'oauth-access-token' } })) }
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ data: [] }), { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)

    const service = makeService({ modelsAuth })
    await service.initialize()
    await expect(service.syncModelsFromProvider('openai')).resolves.toEqual({
      providerId: 'openai',
      total: ids.length,
      added: ids.length - 1
    })

    expect(fetchMock).not.toHaveBeenCalled()
    expect(hoisted.published).toContainEqual({ type: 'providers.changed' })
    const rows = db
      .prepare('SELECT modelId, capabilities, isEnabled FROM provider_models WHERE providerId = ?')
      .all('openai') as Array<{ modelId: string; capabilities: string; isEnabled: number }>
    expect(rows.map((row) => row.modelId)).toEqual(expect.arrayContaining([...ids, 'legacy-model']))
    for (const id of ids) {
      const row = rows.find((candidate) => candidate.modelId === id)
      expect(row?.capabilities).toContain('reasoning')
    }
    expect(rows.find((row) => row.modelId === 'legacy-model')).toMatchObject({ capabilities: '{}' })
  })

  it.each(['xai', 'kimi-coding'])(
    'PS-4 %s signed in with a subscription syncs from pi’s catalog and never fetches',
    async (slug) => {
      const entry = BUILTIN_PROVIDERS.find((provider) => provider.name === slug)
      expect(entry).toBeDefined()
      db.prepare('UPDATE providers SET oauth = ?, apiProtocol = ?, isEnabled = 1 WHERE id = ?').run(
        '{"type":"oauth","access":"a","refresh":"r","expires":1}',
        entry!.defaultApi,
        slug
      )
      const ids = catalogIds(slug)
      expect(ids.length).toBeGreaterThan(0)
      const fetchMock = vi.fn(
        async () => new Response(JSON.stringify({ data: [] }), { status: 200 })
      )
      vi.stubGlobal('fetch', fetchMock)

      const service = makeService()
      await service.initialize()
      await expect(service.syncModelsFromProvider(slug)).resolves.toEqual({
        providerId: slug,
        total: ids.length,
        added: ids.length
      })
      expect(fetchMock).not.toHaveBeenCalled()
      expect(modelIds(slug)).toEqual(ids)
      expect(hoisted.published).toContainEqual({ type: 'providers.changed' })
    }
  )

  it.each([
    {
      label: 'builtin openai without a subscription',
      row: {
        id: 'openai',
        name: 'openai',
        displayName: 'OpenAI',
        isBuiltin: 1,
        isEnabled: 1,
        apiKey: 'sk-test',
        baseUrl: '',
        apiProtocol: 'openai-completions'
      },
      key: 'sk-test' as string | undefined,
      url: 'https://api.openai.com/v1/models',
      auth: 'Bearer sk-test'
    },
    {
      label: 'custom provider (oauthConnected=1 does not count: the rule is builtin-only)',
      row: {
        id: 'custom-1',
        name: 'My Relay',
        displayName: '',
        isBuiltin: 0,
        isEnabled: 1,
        apiKey: 'sk-relay',
        baseUrl: 'https://relay.example/v1/',
        apiProtocol: 'openai-completions',
        oauth: '{"type":"oauth","access":"a","refresh":"r","expires":1}'
      },
      key: undefined as string | undefined,
      url: 'https://relay.example/v1/models',
      auth: 'Bearer sk-relay'
    }
  ])('PS-5 $label still fetches /models', async ({ row, key, url, auth }) => {
    if (row.id === 'custom-1') {
      insertProvider({ ...row, sortOrder: 50 })
    } else {
      db.prepare(
        `UPDATE providers SET isEnabled = 1, apiKey = ?, baseUrl = ?, apiProtocol = ? WHERE id = 'openai'`
      ).run(row.apiKey, row.baseUrl, row.apiProtocol)
    }
    const fetchMock = vi.fn(
      async () =>
        new Response(JSON.stringify({ data: [{ id: 'm-b' }, { id: 'm-a' }, { id: 'm-a' }] }), {
          status: 200
        })
    )
    vi.stubGlobal('fetch', fetchMock)
    const service = makeService({
      modelsAuth: { getAuth: async () => (key ? { auth: { apiKey: key } } : undefined) }
    })
    await service.initialize()

    await expect(service.syncModelsFromProvider(row.id)).resolves.toEqual({
      providerId: row.id,
      total: 2,
      added: 2
    })

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [calledUrl, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    expect(calledUrl).toBe(url)
    expect((init.headers as Record<string, string>).Authorization).toBe(auth)
    expect(modelIds(row.id)).toEqual(['m-a', 'm-b'])
    expect(hoisted.published).toContainEqual({ type: 'providers.changed' })
  })

  it('PS-6 without a subscription an empty remote list still throws; nothing written or published', async () => {
    db.prepare(`UPDATE providers SET isEnabled = 1, apiKey = 'sk-test' WHERE id = 'openai'`).run()
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ data: [] }), { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)
    const service = makeService({
      modelsAuth: { getAuth: async () => ({ auth: { apiKey: 'sk-test' } }) }
    })
    await service.initialize()

    await expect(service.syncModelsFromProvider('openai')).rejects.toThrow(/模型列表为空/)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(modelIds('openai')).toEqual([])
    expect(hoisted.published).toEqual([])
  })
})
