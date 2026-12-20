import Database from 'better-sqlite3'
import type { SqliteDatabase, SqliteExecutor, SqliteValue } from '@earendil-works/chord/sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  PROVIDER_LEGACY_MIGRATION_KEY,
  ProviderLegacyMigrationConflictError,
  ProviderLegacyMigrationError,
  ProviderService,
  ProviderSqliteRepository,
  ProviderWriteNotAppliedError,
  planLegacyProviderImport
} from '../index'
import type { ProviderSecretCodec } from '../providerCatalogCore'

const SCHEMA = `
CREATE TABLE providers (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  displayName TEXT NOT NULL DEFAULT '',
  apiKey TEXT DEFAULT '',
  baseUrl TEXT DEFAULT '',
  apiProtocol TEXT NOT NULL DEFAULT 'openai-completions',
  metadata TEXT NOT NULL DEFAULT '{}',
  isBuiltin INTEGER NOT NULL DEFAULT 0,
  isEnabled INTEGER NOT NULL DEFAULT 1,
  sortOrder INTEGER NOT NULL DEFAULT 0,
  createdAt INTEGER NOT NULL,
  updatedAt INTEGER NOT NULL,
  oauth TEXT NOT NULL DEFAULT ''
);
CREATE TABLE provider_models (
  id TEXT PRIMARY KEY,
  providerId TEXT NOT NULL,
  modelId TEXT NOT NULL,
  isEnabled INTEGER DEFAULT 0,
  sortOrder INTEGER DEFAULT 0,
  capabilities TEXT DEFAULT '{}'
);
CREATE TABLE settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);`

class TestSqliteDatabase implements SqliteDatabase {
  constructor(public readonly db: Database.Database) {}

  async exec(sql: string): Promise<void> {
    this.db.exec(sql)
  }
  async run(sql: string, ...params: SqliteValue[]): Promise<void> {
    this.db.prepare(sql).run(...params)
  }
  async runCounted(sql: string, ...params: SqliteValue[]): Promise<number> {
    return Number(this.db.prepare(sql).run(...params).changes)
  }
  async get<T extends object>(sql: string, ...params: SqliteValue[]): Promise<T | undefined> {
    return this.db.prepare(sql).get(...params) as T | undefined
  }
  async all<T extends object>(sql: string, ...params: SqliteValue[]): Promise<T[]> {
    return this.db.prepare(sql).all(...params) as T[]
  }
  async close(): Promise<void> {
    if (this.db.open) this.db.close()
  }
  async transaction<T>(callback: (transaction: SqliteExecutor) => Promise<T>): Promise<T> {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const result = await callback(this as SqliteExecutor)
      this.db.exec('COMMIT')
      return result
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }
}

const codec: ProviderSecretCodec = {
  encrypt: async (plain) => (plain ? `enc:${Buffer.from(plain, 'utf8').toString('base64')}` : ''),
  decrypt: async (cipher) => (cipher ? Buffer.from(cipher.slice(4), 'base64').toString('utf8') : '')
}

const VALID_OAUTH_OLD = JSON.stringify({
  access: 'fake-legacy-access',
  refresh: 'fake-legacy-refresh',
  expires: 1234
})

interface OpenOptions {
  legacyImport?: { input: unknown } | null
  now?: number
  raw?: Database.Database
  serviceCodec?: ProviderSecretCodec
}

interface ServiceHarness {
  raw: Database.Database
  service: ProviderService
  notifyChanged: ReturnType<typeof vi.fn>
  onDiagnostic: ReturnType<typeof vi.fn>
  setNow: (value: number) => void
}

function openService(options: OpenOptions = {}): ServiceHarness {
  const raw = options.raw ?? new Database(':memory:')
  if (!options.raw) raw.exec(SCHEMA)
  const repository = new ProviderSqliteRepository(new TestSqliteDatabase(raw))
  const notifyChanged = vi.fn()
  const onDiagnostic = vi.fn()
  let clock = options.now ?? 5000
  const service = new ProviderService({
    repository,
    codec: options.serviceCodec ?? codec,
    now: () => clock,
    notifyChanged,
    onDiagnostic,
    ...(options.legacyImport ? { legacyImport: options.legacyImport } : {})
  })
  return {
    raw,
    service,
    notifyChanged,
    onDiagnostic,
    setNow(value: number) {
      clock = value
    }
  }
}

function allProviders(raw: Database.Database): Array<Record<string, unknown>> {
  return raw.prepare('SELECT * FROM providers ORDER BY id').all() as Array<Record<string, unknown>>
}

function allModels(raw: Database.Database): Array<Record<string, unknown>> {
  return raw.prepare('SELECT * FROM provider_models ORDER BY id').all() as Array<
    Record<string, unknown>
  >
}

function markerOf(raw: Database.Database): string | undefined {
  const row = raw
    .prepare('SELECT value FROM settings WHERE key = ?')
    .get(PROVIDER_LEGACY_MIGRATION_KEY) as { value: string } | undefined
  return row?.value
}

function providerInput(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'legacy-custom-1',
    name: 'Legacy Custom',
    displayName: 'Legacy Custom Display',
    apiKey: 'fake-legacy-api-key',
    baseUrl: 'https://legacy-custom.local/v1',
    apiProtocol: 'openai-completions',
    metadata: '{"legacy":true}',
    isBuiltin: 0,
    isEnabled: 1,
    sortOrder: 7,
    createdAt: 100,
    updatedAt: 200,
    ...overrides
  }
}

function modelInput(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'legacy-model-1',
    providerId: 'legacy-custom-1',
    modelId: 'legacy-model',
    isEnabled: 1,
    sortOrder: 3,
    capabilities: '{"vision":true}',
    ...overrides
  }
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('ProviderService · legacy migration marker (R1)', () => {
  it('R1 marker INSERT ignored by trigger rejects initialize and rolls back providers/models/marker; retry succeeds', async () => {
    const h = openService({
      legacyImport: {
        input: {
          providers: [providerInput()],
          models: [modelInput()],
          oauthRecords: {}
        }
      }
    })
    h.raw.exec(
      `CREATE TRIGGER ignore_marker BEFORE INSERT ON settings WHEN NEW.key = '${PROVIDER_LEGACY_MIGRATION_KEY}' BEGIN SELECT RAISE(IGNORE); END`
    )

    await expect(h.service.initialize()).rejects.toBeInstanceOf(ProviderWriteNotAppliedError)
    expect(h.service.isReady()).toBe(false)
    expect(allProviders(h.raw)).toEqual([])
    expect(allModels(h.raw)).toEqual([])
    expect(markerOf(h.raw)).toBeUndefined()
    expect(h.notifyChanged).not.toHaveBeenCalled()

    h.raw.exec('DROP TRIGGER ignore_marker')
    await expect(h.service.initialize()).resolves.toBeUndefined()
    expect(h.service.isReady()).toBe(true)
    expect(markerOf(h.raw)).toBe('done')
    expect(h.service.getById('legacy-custom-1')).toMatchObject({
      id: 'legacy-custom-1',
      name: 'Legacy Custom',
      apiKey: 'fake-legacy-api-key'
    })
    expect(h.service.listModels('legacy-custom-1')).toMatchObject([
      {
        id: 'legacy-model-1',
        modelId: 'legacy-model',
        isEnabled: 1,
        capabilities: '{"vision":true}'
      }
    ])
    expect(h.notifyChanged).not.toHaveBeenCalled()
    expect(h.raw.prepare('SELECT COUNT(*) AS n FROM providers').get()).toMatchObject({
      n: expect.any(Number)
    })
  })

  it('marker present on restart skips reimport and never duplicates or reverts existing rows', async () => {
    const input = {
      providers: [providerInput()],
      models: [modelInput()],
      oauthRecords: {}
    }
    const first = openService({ legacyImport: { input } })
    await first.service.initialize()
    const countAfterFirst = allProviders(first.raw).length
    const modelCountAfterFirst = allModels(first.raw).length
    first.setNow(9000)
    await expect(
      first.service.updateProviderConfig('legacy-custom-1', { name: 'Renamed After Import' })
    ).resolves.toEqual({ success: true, changed: true })
    expect(first.service.getById('legacy-custom-1')?.name).toBe('Renamed After Import')

    const restarted = openService({ raw: first.raw, legacyImport: { input }, now: 9999 })
    await restarted.service.initialize()
    expect(allProviders(first.raw)).toHaveLength(countAfterFirst)
    expect(allModels(first.raw)).toHaveLength(modelCountAfterFirst)
    expect(restarted.service.getById('legacy-custom-1')?.name).toBe('Renamed After Import')
    expect(markerOf(first.raw)).toBe('done')
    expect(allProviders(first.raw).filter((p) => p.name === 'Legacy Custom')).toEqual([])
    expect(restarted.notifyChanged).not.toHaveBeenCalled()
  })
})

describe('ProviderService · legacy iOS import', () => {
  it('preserves builtin rows with real defaultApi protocols and IDs, accepts old OAuth without type, keeps model/oauth references', async () => {
    const input = {
      providers: [
        providerInput({
          id: 'legacy-openai-id',
          name: 'openai',
          displayName: 'Legacy OpenAI',
          apiKey: 'fake-openai-key',
          baseUrl: 'https://legacy-openai.local',
          apiProtocol: 'openai-responses',
          isBuiltin: 1,
          isEnabled: 1,
          sortOrder: 0
        }),
        providerInput({
          id: 'legacy-mistral-id',
          name: 'mistral',
          displayName: 'Legacy Mistral',
          apiProtocol: 'mistral-conversations',
          isBuiltin: 1,
          sortOrder: 1
        }),
        providerInput({
          id: 'legacy-radius-id',
          name: 'radius',
          displayName: 'Legacy Radius',
          apiProtocol: 'pi-messages',
          isBuiltin: 1,
          sortOrder: 2
        }),
        providerInput({
          id: 'legacy-typesafe-id',
          name: 'typesafe',
          displayName: 'Legacy TypeSafe',
          apiProtocol: 'typesafe-system-one',
          isBuiltin: 1,
          sortOrder: 3
        })
      ],
      models: [
        modelInput({ id: 'legacy-model-mistral', providerId: 'legacy-mistral-id', modelId: 'm1' }),
        modelInput({
          id: 'legacy-model-typesafe',
          providerId: 'legacy-typesafe-id',
          modelId: 'safe-model'
        })
      ],
      oauthRecords: {
        'legacy-openai-id': VALID_OAUTH_OLD
      }
    }
    const h = openService({ legacyImport: { input } })
    await h.service.initialize()

    expect(allProviders(h.raw).filter((row) => row.name === 'openai')).toHaveLength(1)
    expect(allProviders(h.raw).some((row) => row.id === 'openai')).toBe(false)
    const openai = h.service.getById('legacy-openai-id')!
    expect(openai).toMatchObject({
      id: 'legacy-openai-id',
      name: 'openai',
      displayName: 'Legacy OpenAI',
      apiKey: 'fake-openai-key',
      baseUrl: 'https://legacy-openai.local',
      apiProtocol: 'openai-responses',
      isBuiltin: 1,
      isEnabled: 1,
      oauthConnected: 1
    })
    expect(h.service.readOAuthCredential('legacy-openai-id')).toBe(VALID_OAUTH_OLD)
    expect(JSON.stringify(h.service.getById('legacy-openai-id'))).not.toContain(
      'fake-legacy-access'
    )
    expect(rawProviderProtocol(h.raw, 'legacy-mistral-id')).toBe('mistral-conversations')
    expect(rawProviderProtocol(h.raw, 'legacy-radius-id')).toBe('pi-messages')
    expect(rawProviderProtocol(h.raw, 'legacy-typesafe-id')).toBe('typesafe-system-one')
    expect(h.service.listModels('legacy-mistral-id')).toMatchObject([
      { id: 'legacy-model-mistral', providerId: 'legacy-mistral-id', modelId: 'm1' }
    ])
    expect(h.service.listModels('legacy-typesafe-id')).toMatchObject([
      { id: 'legacy-model-typesafe', providerId: 'legacy-typesafe-id', modelId: 'safe-model' }
    ])
    // OAuth ciphertext is stored encrypted, not plaintext JSON.
    const row = allProviders(h.raw).find((candidate) => candidate.id === 'legacy-openai-id')!
    expect(row.oauth).not.toBe(VALID_OAUTH_OLD)
    expect(row.apiKey).not.toBe('fake-openai-key')
  })

  it('R5 custom duplicate names Local / Local / Local (2) are disambiguated in stable order while preserving IDs, display names, models and oauth references', async () => {
    const input = {
      providers: [
        providerInput({ id: 'local-1', name: 'Local', displayName: 'Local First' }),
        providerInput({ id: 'local-2', name: 'Local', displayName: 'Local Second' }),
        providerInput({ id: 'local-3', name: 'Local (2)', displayName: 'Local Third' }),
        providerInput({
          id: 'custom-openai-id',
          name: 'openai',
          displayName: 'My Custom OpenAI'
        })
      ],
      models: [
        modelInput({ id: 'local-model-1', providerId: 'local-1', modelId: 'm1' }),
        modelInput({ id: 'local-model-2', providerId: 'local-2', modelId: 'm2' }),
        modelInput({ id: 'local-model-3', providerId: 'local-3', modelId: 'm3' }),
        modelInput({ id: 'custom-openai-model', providerId: 'custom-openai-id', modelId: 'mo' })
      ],
      oauthRecords: {
        'local-2': VALID_OAUTH_OLD,
        'local-3': JSON.stringify({
          type: 'oauth',
          access: 'fake-local-access',
          refresh: 'fake-local-refresh',
          expires: 99
        })
      }
    }
    const h = openService({ legacyImport: { input } })
    await h.service.initialize()

    expect(h.service.getById('local-1')?.name).toBe('Local')
    expect(h.service.getById('local-2')?.name).toBe('Local (3)')
    expect(h.service.getById('local-3')?.name).toBe('Local (2)')
    expect(h.service.getById('local-1')?.displayName).toBe('Local First')
    expect(h.service.getById('local-2')?.displayName).toBe('Local Second')
    expect(h.service.getById('local-3')?.displayName).toBe('Local Third')
    expect(h.service.getById('local-2')?.oauthConnected).toBe(1)
    expect(h.service.readOAuthCredential('local-2')).toBe(VALID_OAUTH_OLD)
    expect(h.service.readOAuthCredential('local-3')).toContain('fake-local-access')
    expect(h.service.listModels('local-1').map((m) => m.id)).toEqual(['local-model-1'])
    expect(h.service.listModels('local-2').map((m) => m.id)).toEqual(['local-model-2'])
    expect(h.service.listModels('local-3').map((m) => m.id)).toEqual(['local-model-3'])

    // Builtin slug wins; custom same-name keeps stable suffix and display name.
    expect(h.service.getById('openai')?.name).toBe('openai')
    expect(h.service.getById('openai')?.isBuiltin).toBe(1)
    expect(h.service.getById('custom-openai-id')).toMatchObject({
      name: 'openai (2)',
      displayName: 'My Custom OpenAI',
      isBuiltin: 0
    })

    // Renaming later is not blocked by old disambiguation aliases.
    h.setNow(6000)
    await expect(h.service.deleteProvider('local-1')).resolves.toBe(true)
    await expect(h.service.updateProviderConfig('local-2', { name: 'Local' })).resolves.toEqual({
      success: true,
      changed: true
    })
    await expect(h.service.updateProviderConfig('local-3', { name: 'Local (3)' })).resolves.toEqual(
      { success: true, changed: true }
    )
    expect(h.service.getById('local-2')?.name).toBe('Local')
    expect(h.service.getById('local-3')?.name).toBe('Local (3)')
    expect(h.service.getById('local-2')?.displayName).toBe('Local Second')
  })

  it('rejects corrupt payloads, orphan references, duplicates, bad capabilities/oauth and unsupported custom protocol before any write', () => {
    const now = 1234
    const cases: Array<[string, unknown, new (...args: never[]) => Error]> = [
      ['root array', [], ProviderLegacyMigrationError],
      ['providers not array', { providers: {} }, ProviderLegacyMigrationError],
      ['models not array', { models: 'x' }, ProviderLegacyMigrationError],
      ['oauth not object', { oauthRecords: [] }, ProviderLegacyMigrationError],
      ['missing provider id', { providers: [{ name: 'x' }] }, ProviderLegacyMigrationError],
      [
        'missing provider name',
        { providers: [{ id: 'x', name: '' }] },
        ProviderLegacyMigrationError
      ],
      [
        'custom unsupported protocol',
        {
          providers: [
            providerInput({
              id: 'bad-proto',
              name: 'Bad Proto',
              apiProtocol: 'mistral-conversations'
            })
          ]
        },
        ProviderLegacyMigrationError
      ],
      [
        'duplicate provider id',
        {
          providers: [providerInput(), providerInput({ name: 'Other' })]
        },
        ProviderLegacyMigrationConflictError
      ],
      [
        'duplicate builtin name',
        {
          providers: [
            providerInput({ id: 'b1', name: 'openai', isBuiltin: 1 }),
            providerInput({ id: 'b2', name: 'openai', isBuiltin: 1 })
          ]
        },
        ProviderLegacyMigrationConflictError
      ],
      [
        'orphan model provider',
        {
          providers: [providerInput()],
          models: [modelInput({ id: 'm-orphan', providerId: 'missing-provider' })]
        },
        ProviderLegacyMigrationConflictError
      ],
      [
        'duplicate model id',
        {
          providers: [providerInput()],
          models: [modelInput(), modelInput({ modelId: 'other-model' })]
        },
        ProviderLegacyMigrationConflictError
      ],
      [
        'duplicate provider/model pair',
        {
          providers: [providerInput()],
          models: [modelInput(), modelInput({ id: 'legacy-model-2' })]
        },
        ProviderLegacyMigrationConflictError
      ],
      [
        'invalid capabilities json',
        {
          providers: [providerInput()],
          models: [modelInput({ capabilities: '{broken' })]
        },
        ProviderLegacyMigrationError
      ],
      [
        'capabilities array',
        {
          providers: [providerInput()],
          models: [modelInput({ capabilities: '[]' })]
        },
        ProviderLegacyMigrationError
      ],
      [
        'orphan oauth',
        {
          providers: [providerInput()],
          oauthRecords: { 'missing-provider': VALID_OAUTH_OLD }
        },
        ProviderLegacyMigrationConflictError
      ],
      [
        'non-string oauth record',
        {
          providers: [providerInput()],
          oauthRecords: { 'legacy-custom-1': { access: 'a' } }
        },
        ProviderLegacyMigrationError
      ],
      [
        'invalid oauth credential',
        {
          providers: [providerInput()],
          oauthRecords: { 'legacy-custom-1': '{"access":"only-access"}' }
        },
        ProviderLegacyMigrationError
      ],
      [
        'builtin seed id conflict',
        {
          providers: [providerInput({ id: 'openai', name: 'Some Custom' })]
        },
        ProviderLegacyMigrationConflictError
      ]
    ]
    for (const [label, input, ErrorClass] of cases) {
      expect(() => planLegacyProviderImport(input, { now }), label).toThrowError(ErrorClass)
    }
  })

  it('invalid legacy payload rejects initialize and leaves providers/models/marker empty', async () => {
    const h = openService({
      legacyImport: {
        input: {
          providers: [providerInput()],
          models: [modelInput({ capabilities: '{broken' })],
          oauthRecords: {}
        }
      }
    })
    await expect(h.service.initialize()).rejects.toBeInstanceOf(ProviderLegacyMigrationError)
    expect(allProviders(h.raw)).toEqual([])
    expect(allModels(h.raw)).toEqual([])
    expect(markerOf(h.raw)).toBeUndefined()
    expect(h.notifyChanged).not.toHaveBeenCalled()
  })
})

function rawProviderProtocol(raw: Database.Database, id: string): unknown {
  return (
    raw.prepare('SELECT apiProtocol FROM providers WHERE id = ?').get(id) as
      | { apiProtocol: string }
      | undefined
  )?.apiProtocol
}
