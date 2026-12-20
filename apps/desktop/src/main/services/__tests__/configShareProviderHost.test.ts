/**
 * Desktop configShareService + real shared ProviderService/import over v44 SQLite.
 * - export snapshot/payload contains selected enabled provider/models + capabilities
 * - import creates/updates providers/models/capabilities; builtin protection; single-provider atomicity
 * - only actual changes publish providers.changed once; errors/logs never contain API key sentinels
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import type { SqliteDatabase, SqliteExecutor, SqliteValue } from '@earendil-works/chord/sqlite'
import { parseConfigSharePayload } from '@shuvix/chat-protocol/configShareCore'
import type { ConfigSharePayload } from '@shuvix/chat-protocol/types/configShare'
import { seedBuiltinProviders } from '@shuvix/app-storage'
import { migrations } from '../../dao/migrations'

type Db = Parameters<(typeof migrations)[number]['up']>[0]

const state = vi.hoisted(() => ({
  db: null as unknown as DatabaseSync,
  executor: null as unknown as SqliteDatabase,
  published: [] as unknown[],
  logs: [] as string[]
}))

vi.mock('electron', () => ({
  app: {
    getVersion: () => '9.9.9',
    getPath: () => '/nonexistent/shuvix-unit',
    isPackaged: false
  }
}))
vi.mock('../../dao/database', () => ({
  databaseManager: {
    getSharedBusinessExecutor: () => state.executor
  }
}))
vi.mock('../../utils/crypto', () => ({
  encrypt: (value: string) => (value ? `cs-enc:${Buffer.from(value).toString('base64')}` : ''),
  decrypt: (value: string) =>
    value.startsWith('cs-enc:')
      ? Buffer.from(value.slice('cs-enc:'.length), 'base64').toString()
      : ''
}))
vi.mock('../../utils/appEventBus', () => ({
  appEventBus: {
    publish: (event: unknown) => state.published.push(event)
  }
}))
vi.mock('../litellmService', () => ({
  litellmService: { isReady: () => false, getModelCapabilities: () => undefined }
}))
vi.mock('../../logger', () => ({
  createLogger: () => ({
    info: (line: string) => state.logs.push(String(line)),
    warn: (line: string) => state.logs.push(String(line)),
    error: (line: string) => state.logs.push(String(line)),
    debug: vi.fn()
  })
}))
vi.mock('../../dao/mcpDao', () => ({
  mcpDao: {
    findEnabled: () => [],
    findByName: () => undefined,
    insert: vi.fn(),
    update: vi.fn()
  }
}))
vi.mock('../mcpService', () => ({
  mcpService: { disconnect: vi.fn(async () => undefined) }
}))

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

async function setupHost(): Promise<{
  providerService: typeof import('../providerService').providerService
  configShareService: typeof import('../configShareService').configShareService
}> {
  vi.resetModules()
  state.db = new DatabaseSync(':memory:')
  for (const migration of migrations) migration.up(state.db as unknown as Db)
  state.executor = new NodeSqliteDb(state.db)
  state.published.length = 0
  state.logs.length = 0
  const { providerService } = await import('../providerService')
  await seedBuiltinProviders(state.executor)
  await providerService.initialize()
  const { configShareService } = await import('../configShareService')
  return { providerService, configShareService }
}

function providerRows(): Array<Record<string, unknown>> {
  return state.db.prepare('SELECT * FROM providers ORDER BY id').all() as Array<
    Record<string, unknown>
  >
}

function modelRows(providerId: string): Array<Record<string, unknown>> {
  return state.db
    .prepare('SELECT * FROM provider_models WHERE providerId = ? ORDER BY sortOrder, id')
    .all(providerId) as Array<Record<string, unknown>>
}

const KEY_SENTINEL = 'fake-config-share-key-sentinel'

beforeEach(() => {
  vi.clearAllMocks()
})

afterEach(() => {
  if (state.db?.isOpen) state.db.close()
  vi.restoreAllMocks()
})

describe('desktop configShareService · provider export/import on shared SQLite', () => {
  it('exports selected enabled provider/models with capabilities, hides API key when not included, and never logs the key', async () => {
    const { providerService, configShareService } = await setupHost()
    const provider = await providerService.addCustomProvider({
      name: 'Share Custom',
      displayName: 'Share Display',
      baseUrl: 'https://share.local/v1',
      apiKey: KEY_SENTINEL,
      apiProtocol: 'openai-completions',
      metadata: '{"region":"test"}'
    })
    await providerService.addModel(provider.id, 'model-on')
    await providerService.addModel(provider.id, 'model-off')
    const models = providerService.listModels(provider.id)
    const modelOn = models.find((m) => m.modelId === 'model-on')!
    const modelOff = models.find((m) => m.modelId === 'model-off')!
    await providerService.patchCapabilities(modelOn.id, { vision: true, maxInputTokens: 1234 })
    await providerService.toggleModelEnabled(modelOff.id, false)

    const snapshot = configShareService.buildExportSnapshot()
    expect(JSON.stringify(snapshot)).not.toContain(KEY_SENTINEL)
    expect(snapshot.providers).toEqual([
      {
        name: 'Share Custom',
        displayName: 'Share Display',
        isBuiltin: false,
        models: [{ modelId: 'model-on' }]
      }
    ])

    const encoded = configShareService.buildExportPayload({
      providers: [{ name: 'Share Custom', modelIds: ['model-on'], includeApiKey: false }],
      mcpServers: []
    })
    expect(encoded).not.toContain(KEY_SENTINEL)
    const payload = parseConfigSharePayload(encoded) as ConfigSharePayload
    expect(payload.providers).toEqual([
      {
        name: 'Share Custom',
        displayName: 'Share Display',
        apiProtocol: 'openai-completions',
        baseUrl: 'https://share.local/v1',
        apiKey: null,
        metadata: { region: 'test' },
        isBuiltin: false,
        models: [
          {
            modelId: 'model-on',
            capabilities: { vision: true, maxInputTokens: 1234 }
          }
        ]
      }
    ])

    const withKey = parseConfigSharePayload(
      configShareService.buildExportPayload({
        providers: [{ name: 'Share Custom', modelIds: ['model-on'], includeApiKey: true }],
        mcpServers: []
      })
    ) as ConfigSharePayload
    expect(withKey.providers?.[0]?.apiKey).toBe(KEY_SENTINEL)
    expect(state.logs.join('\n')).not.toContain(KEY_SENTINEL)
  })

  it('import creates/updates providers+models+capabilities, protects builtin identity, and only publishes once per actual change', async () => {
    const { providerService, configShareService } = await setupHost()
    const payload: ConfigSharePayload = {
      version: 1,
      exportedAt: '2026-12-20T00:00:00.000Z',
      appVersion: '9.9.9',
      providers: [
        {
          name: 'Imported Share',
          displayName: 'Imported Display',
          apiProtocol: 'openai-completions',
          baseUrl: 'https://imported.local/v1',
          apiKey: KEY_SENTINEL,
          metadata: { custom: true },
          isBuiltin: false,
          models: [
            { modelId: 'im-a', capabilities: { vision: true } },
            { modelId: 'im-b', capabilities: null }
          ]
        },
        {
          name: 'openai',
          displayName: 'Exported OpenAI',
          apiProtocol: 'openai-responses',
          baseUrl: 'https://fake-openai.local/v1',
          apiKey: 'fake-builtin-key',
          metadata: null,
          isBuiltin: true,
          models: []
        },
        {
          name: 'Bad Protocol',
          displayName: 'Bad',
          apiProtocol: 'not-a-protocol' as never,
          baseUrl: 'https://bad.local',
          apiKey: 'fake-bad-key',
          metadata: null,
          isBuiltin: false,
          models: []
        }
      ]
    }
    const selection = {
      providerNames: ['Imported Share', 'openai', 'Bad Protocol'],
      modelKeys: ['Imported Share::im-a', 'Imported Share::im-b'],
      mcpNames: []
    }
    state.published.length = 0
    state.logs.length = 0
    const result = await configShareService.applyImportPayload(payload, selection)
    expect(result.providers).toEqual([
      { name: 'Imported Share', ok: true },
      { name: 'openai', ok: true },
      expect.objectContaining({ name: 'Bad Protocol', ok: false })
    ])
    expect(result.providers[2]?.error).toContain('not supported')
    expect(JSON.stringify(result)).not.toContain(KEY_SENTINEL)
    expect(JSON.stringify(result)).not.toContain('fake-bad-key')
    expect(state.logs.join('\n')).not.toContain(KEY_SENTINEL)
    expect(state.logs.join('\n')).not.toContain('fake-bad-key')
    expect(
      state.published.filter((e) => (e as { type?: string }).type === 'providers.changed')
    ).toHaveLength(1)

    const imported = providerService.listAll().find((p) => p.name === 'Imported Share')!
    expect(imported).toMatchObject({
      displayName: 'Imported Display',
      baseUrl: 'https://imported.local/v1',
      apiKey: KEY_SENTINEL,
      metadata: '{"custom":true}',
      isBuiltin: 0,
      isEnabled: 1
    })
    const importedModels = providerService.listModels(imported.id)
    expect(importedModels.map((m) => m.modelId).sort()).toEqual(['im-a', 'im-b'])
    expect(importedModels.find((m) => m.modelId === 'im-a')).toMatchObject({
      isEnabled: 1,
      capabilities: '{"vision":true}'
    })
    expect(modelRows(imported.id)).toHaveLength(2)

    // Builtin keeps identity/isBuiltin; only allowed fields update; protocol is not converted.
    const openaiRow = providerRows().find((row) => row.name === 'openai')!
    expect(openaiRow.isBuiltin).toBe(1)
    expect(openaiRow.id).toBe('openai')
    expect(openaiRow.baseUrl).toBe('https://fake-openai.local/v1')
    expect(openaiRow.apiProtocol).toBe('openai-completions')
    expect(providerService.getById('openai')?.apiKey).toBe('fake-builtin-key')
    expect(providerService.getById('openai')?.displayName).toBe('OpenAI')

    // Repeat with no actual changes: ok but no additional event.
    state.published.length = 0
    const repeated = await configShareService.applyImportPayload(payload, selection)
    expect(repeated.providers[0]).toEqual({ name: 'Imported Share', ok: true })
    expect(
      state.published.filter((e) => (e as { type?: string }).type === 'providers.changed')
    ).toEqual([])

    // Capabilities merge on update.
    const updatedPayload: ConfigSharePayload = {
      ...payload,
      providers: [
        {
          ...payload.providers![0],
          models: [{ modelId: 'im-a', capabilities: { reasoning: true } }]
        }
      ]
    }
    state.published.length = 0
    const updated = await configShareService.applyImportPayload(updatedPayload, {
      providerNames: ['Imported Share'],
      modelKeys: ['Imported Share::im-a'],
      mcpNames: []
    })
    expect(updated.providers).toEqual([{ name: 'Imported Share', ok: true }])
    const merged = providerService.listModels(imported.id).find((m) => m.modelId === 'im-a')!
    expect(JSON.parse(merged.capabilities)).toEqual({ vision: true, reasoning: true })
    expect(
      state.published.filter((e) => (e as { type?: string }).type === 'providers.changed')
    ).toHaveLength(1)
  })

  it('single-provider atomic failure rolls back that provider only; other committed provider still succeeds and publishes once', async () => {
    const { providerService, configShareService } = await setupHost()
    state.db.exec(
      "CREATE TRIGGER ignore_share_model BEFORE INSERT ON provider_models WHEN NEW.modelId = 'bad-model' BEGIN SELECT RAISE(IGNORE); END"
    )
    const payload: ConfigSharePayload = {
      version: 1,
      exportedAt: '2026-12-20T00:00:00.000Z',
      appVersion: '9.9.9',
      providers: [
        {
          name: 'Atomic Failing',
          displayName: 'Atomic',
          apiProtocol: 'openai-completions',
          baseUrl: 'https://atomic-fail.local',
          apiKey: 'fake-atomic-fail-key',
          metadata: null,
          isBuiltin: false,
          models: [
            { modelId: 'good-model', capabilities: null },
            { modelId: 'bad-model', capabilities: null }
          ]
        },
        {
          name: 'Atomic Success',
          displayName: 'Success',
          apiProtocol: 'openai-completions',
          baseUrl: 'https://atomic-ok.local',
          apiKey: 'fake-atomic-ok-key',
          metadata: null,
          isBuiltin: false,
          models: [{ modelId: 'ok-model', capabilities: null }]
        }
      ]
    }
    state.published.length = 0
    state.logs.length = 0
    const result = await configShareService.applyImportPayload(payload, {
      providerNames: ['Atomic Failing', 'Atomic Success'],
      modelKeys: [
        'Atomic Failing::good-model',
        'Atomic Failing::bad-model',
        'Atomic Success::ok-model'
      ],
      mcpNames: []
    })
    expect(result.providers[0]).toMatchObject({ name: 'Atomic Failing', ok: false })
    expect(result.providers[1]).toEqual({ name: 'Atomic Success', ok: true })
    expect(JSON.stringify(result)).not.toContain('fake-atomic-fail-key')
    expect(JSON.stringify(result)).not.toContain('fake-atomic-ok-key')
    expect(state.logs.join('\n')).not.toContain('fake-atomic-fail-key')
    expect(providerService.listAll().some((p) => p.name === 'Atomic Failing')).toBe(false)
    expect(providerRows().some((row) => row.name === 'Atomic Failing')).toBe(false)
    expect(modelRows('nonexistent')).toEqual([])
    const success = providerService.listAll().find((p) => p.name === 'Atomic Success')
    expect(success).toBeDefined()
    expect(providerService.listModels(success!.id).map((m) => m.modelId)).toEqual(['ok-model'])
    expect(
      state.published.filter((e) => (e as { type?: string }).type === 'providers.changed')
    ).toHaveLength(1)
  })
})
