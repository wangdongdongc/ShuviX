import Database from 'better-sqlite3'
import type { SqliteDatabase, SqliteExecutor, SqliteValue } from '@earendil-works/chord/sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ProviderModelFetchError } from '@shuvix/chat-protocol/utils/providerModels'
import {
  LiteLLMResolver,
  ProviderService,
  ProviderSqliteRepository,
  ProviderSyncConflictError,
  ProviderValidationError,
  ProviderWriteNotAppliedError,
  type ProviderServiceOptions
} from '../index'
import { ProviderStateConflictError, type ProviderSecretCodec } from '../providerCatalogCore'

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
  readonly statements: string[] = []

  constructor(public readonly db: Database.Database) {}

  async exec(sql: string): Promise<void> {
    this.statements.push(sql)
    this.db.exec(sql)
  }

  async run(sql: string, ...params: SqliteValue[]): Promise<void> {
    this.statements.push(sql)
    this.db.prepare(sql).run(...params)
  }

  async runCounted(sql: string, ...params: SqliteValue[]): Promise<number> {
    this.statements.push(sql)
    return Number(this.db.prepare(sql).run(...params).changes)
  }

  async get<T extends object>(sql: string, ...params: SqliteValue[]): Promise<T | undefined> {
    this.statements.push(sql)
    return this.db.prepare(sql).get(...params) as T | undefined
  }

  async all<T extends object>(sql: string, ...params: SqliteValue[]): Promise<T[]> {
    this.statements.push(sql)
    return this.db.prepare(sql).all(...params) as T[]
  }

  async close(): Promise<void> {
    if (this.db.open) this.db.close()
  }

  async transaction<T>(callback: (transaction: SqliteExecutor) => Promise<T>): Promise<T> {
    this.statements.push('BEGIN IMMEDIATE')
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const result = await callback(this as SqliteExecutor)
      this.statements.push('COMMIT')
      this.db.exec('COMMIT')
      return result
    } catch (error) {
      this.statements.push('ROLLBACK')
      this.db.exec('ROLLBACK')
      throw error
    }
  }
}

function makeCodec(overrides: Partial<ProviderSecretCodec> = {}): ProviderSecretCodec & {
  encrypt: ReturnType<typeof vi.fn>
  decrypt: ReturnType<typeof vi.fn>
} {
  const encrypt = vi.fn(async (plain: string) => {
    if (!plain) return ''
    return `fake-enc:${Buffer.from(plain, 'utf8').toString('base64')}`
  })
  const decrypt = vi.fn(async (cipher: string) => {
    if (!cipher) return ''
    if (!cipher.startsWith('fake-enc:')) throw new Error('bad ciphertext')
    return Buffer.from(cipher.slice('fake-enc:'.length), 'base64').toString('utf8')
  })
  if (overrides.encrypt) encrypt.mockImplementation(overrides.encrypt as never)
  if (overrides.decrypt) decrypt.mockImplementation(overrides.decrypt as never)
  return { encrypt, decrypt }
}

interface HarnessOptions {
  raw?: Database.Database
  codec?: ProviderSecretCodec
  now?: number
  options?: Partial<ProviderServiceOptions>
}

interface Harness {
  raw: Database.Database
  sql: TestSqliteDatabase
  repository: ProviderSqliteRepository
  codec: ProviderSecretCodec
  notifyChanged: ReturnType<typeof vi.fn>
  refreshRegistry: ReturnType<typeof vi.fn>
  onDiagnostic: ReturnType<typeof vi.fn>
  service: ProviderService
  now: () => number
  setNow: (value: number) => void
  close: () => void
}

function createHarness(input: HarnessOptions = {}): Harness {
  const raw = input.raw ?? new Database(':memory:')
  if (!input.raw) raw.exec(SCHEMA)
  const sql = new TestSqliteDatabase(raw)
  const repository = new ProviderSqliteRepository(sql)
  const codec = input.codec ?? makeCodec()
  const notifyChanged = vi.fn()
  const refreshRegistry = vi.fn(async () => undefined)
  const onDiagnostic = vi.fn()
  let clock = input.now ?? 1000
  const service = new ProviderService({
    repository,
    codec,
    now: () => clock,
    notifyChanged,
    refreshRegistry,
    onDiagnostic,
    ...input.options
  })
  return {
    raw,
    sql,
    repository,
    codec,
    notifyChanged,
    refreshRegistry,
    onDiagnostic,
    service,
    now: () => clock,
    setNow: (value: number) => {
      clock = value
    },
    close: () => {
      if (raw.open) raw.close()
    }
  }
}

interface ServiceHandle {
  service: ProviderService
  notifyChanged: ReturnType<typeof vi.fn>
  refreshRegistry: ReturnType<typeof vi.fn>
  onDiagnostic: ReturnType<typeof vi.fn>
  setNow: (value: number) => void
}

function serviceOn(
  raw: Database.Database,
  codec: ProviderSecretCodec,
  options: Omit<Partial<ProviderServiceOptions>, 'now'> & { now?: number } = {}
): ServiceHandle {
  const { now: initialClock, ...serviceOptions } = options
  const notifyChanged = vi.fn()
  const refreshRegistry = vi.fn(async () => undefined)
  const onDiagnostic = vi.fn()
  let clock = initialClock ?? 1000
  const service = new ProviderService({
    repository: new ProviderSqliteRepository(new TestSqliteDatabase(raw)),
    codec,
    now: () => clock,
    notifyChanged,
    refreshRegistry,
    onDiagnostic,
    ...serviceOptions
  })
  return {
    service,
    notifyChanged,
    refreshRegistry,
    onDiagnostic,
    setNow: (value: number) => {
      clock = value
    }
  }
}

const UUID_V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

function rawProvider(raw: Database.Database, id: string): Record<string, unknown> | undefined {
  return raw.prepare('SELECT * FROM providers WHERE id = ?').get(id) as
    | Record<string, unknown>
    | undefined
}

function rawProviders(raw: Database.Database): Array<Record<string, unknown>> {
  return raw.prepare('SELECT * FROM providers ORDER BY id').all() as Array<Record<string, unknown>>
}

function rawModels(raw: Database.Database, providerId?: string): Array<Record<string, unknown>> {
  return (
    providerId
      ? raw
          .prepare('SELECT * FROM provider_models WHERE providerId = ? ORDER BY id')
          .all(providerId)
      : raw.prepare('SELECT * FROM provider_models ORDER BY id').all()
  ) as Array<Record<string, unknown>>
}

function triggers(raw: Database.Database): string[] {
  return (
    raw.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger'").all() as Array<{
      name: string
    }>
  ).map((row) => row.name)
}

function dropAllTriggers(raw: Database.Database): void {
  for (const name of triggers(raw)) raw.exec(`DROP TRIGGER IF EXISTS "${name}"`)
}

const VALID_OAUTH_1 = JSON.stringify({
  access: 'fake-access-one',
  refresh: 'fake-refresh-one',
  expires: 111_000
})
const VALID_OAUTH_2 = JSON.stringify({
  type: 'oauth',
  access: 'fake-access-two',
  refresh: 'fake-refresh-two',
  expires: 222_000
})

let harness: ReturnType<typeof createHarness> | undefined

beforeEach(() => {
  harness = createHarness()
})

afterEach(() => {
  dropAllTriggers(harness!.raw)
  harness?.close()
  harness = undefined
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('ProviderService · shared CRUD / seed / sorting / ids', () => {
  it('seeds builtin rows once with deterministic ids/order and no events; unknown operations fail without writes', async () => {
    const h = harness!
    await h.service.initialize()
    expect(h.service.isReady()).toBe(true)
    expect(h.notifyChanged).not.toHaveBeenCalled()
    const initial = h.service.listAll()
    const openai = initial.find((provider) => provider.name === 'openai')
    expect(openai).toMatchObject({
      id: 'openai',
      name: 'openai',
      displayName: 'OpenAI',
      isBuiltin: 1,
      isEnabled: 0,
      apiKey: '',
      oauthConnected: 0
    })
    expect(initial.every((provider) => provider.isBuiltin === 1)).toBe(true)
    expect(initial.map((provider) => provider.id)).toEqual(
      [...initial]
        .sort((a, b) => a.sortOrder - b.sortOrder || a.id.localeCompare(b.id))
        .map((p) => p.id)
    )
    const count = rawProviders(h.raw).length

    await h.service.initialize()
    expect(h.service.listAll()).toHaveLength(count)
    expect(h.notifyChanged).not.toHaveBeenCalled()

    expect(await h.service.updateProviderConfig('missing', { name: 'X' })).toEqual({
      success: false,
      changed: false
    })
    expect(await h.service.setProviderEnabled('missing', false)).toEqual({
      success: false,
      changed: false
    })
    expect(await h.service.deleteProvider('missing')).toBe(false)
    expect(await h.service.addProviderModel('missing', 'm')).toEqual({
      success: false,
      changed: false
    })
    expect(await h.service.addProviderModel('openai', '   ')).toEqual({
      success: false,
      changed: false
    })
    expect(await h.service.deleteProviderModel('missing')).toBe(false)
    expect(await h.service.setProviderModelEnabled('missing', true)).toEqual({
      success: false,
      changed: false
    })
    expect(
      await h.service.batchSetProviderModelsEnabled([{ id: 'missing', isEnabled: true }])
    ).toEqual({ success: false, changed: false })
    expect(await h.service.patchProviderModelCapabilities('missing', { vision: true })).toBe(false)
    expect(h.notifyChanged).not.toHaveBeenCalled()
    expect(rawModels(h.raw)).toEqual([])
    expect(rawProviders(h.raw)).toHaveLength(count)
  })

  it('custom add/update/enable/delete: UUIDv7 id, encrypted storage, atomic multi-field update, idempotent no-op, cascade delete', async () => {
    const h = harness!
    await h.service.initialize()
    h.setNow(2000)
    const added = await h.service.addProvider({
      name: '  Custom A  ',
      displayName: 'Display A',
      baseUrl: 'https://fake.local/v1/',
      apiKey: 'fake-key-a',
      apiProtocol: 'openai-completions',
      metadata: '{"x":1}'
    })
    expect(added).toMatchObject({
      name: 'Custom A',
      displayName: 'Display A',
      baseUrl: 'https://fake.local/v1',
      apiKey: 'fake-key-a',
      apiProtocol: 'openai-completions',
      metadata: '{"x":1}',
      isBuiltin: 0,
      isEnabled: 1,
      createdAt: 2000,
      updatedAt: 2000,
      oauthConnected: 0
    })
    expect(added.id).toMatch(UUID_V7)
    expect(h.notifyChanged).toHaveBeenCalledTimes(1)
    expect(h.refreshRegistry).toHaveBeenCalledTimes(1)
    const stored = rawProvider(h.raw, added.id)!
    expect(stored.apiKey).not.toBe('fake-key-a')
    expect(stored.apiKey).toMatch(/^fake-enc:/)
    await expect(h.codec.decrypt(stored.apiKey as string)).resolves.toBe('fake-key-a')

    h.setNow(3000)
    const updated = await h.service.updateProviderConfig(added.id, {
      name: 'Custom B',
      displayName: 'Display B',
      apiKey: 'fake-key-b',
      baseUrl: 'https://b.local',
      apiProtocol: 'anthropic-messages',
      metadata: '{"y":2}',
      isEnabled: 0,
      sortOrder: 5
    })
    expect(updated).toEqual({ success: true, changed: true })
    expect(h.service.getById(added.id)).toMatchObject({
      name: 'Custom B',
      displayName: 'Display B',
      apiKey: 'fake-key-b',
      baseUrl: 'https://b.local',
      apiProtocol: 'anthropic-messages',
      metadata: '{"y":2}',
      isEnabled: 0,
      sortOrder: 5,
      updatedAt: 3000
    })
    expect(h.notifyChanged).toHaveBeenCalledTimes(2)
    const storedAfter = rawProvider(h.raw, added.id)!
    expect(storedAfter.updatedAt).toBe(3000)
    expect(storedAfter.apiKey).toMatch(/^fake-enc:/)

    // Same-value no-op: no write, no event, no timestamp bump.
    h.setNow(4000)
    expect(
      await h.service.updateProviderConfig(added.id, {
        name: 'Custom B',
        displayName: 'Display B',
        apiKey: 'fake-key-b',
        baseUrl: 'https://b.local',
        apiProtocol: 'anthropic-messages',
        metadata: '{"y":2}',
        isEnabled: 0,
        sortOrder: 5
      })
    ).toEqual({ success: true, changed: false })
    expect(rawProvider(h.raw, added.id)?.updatedAt).toBe(3000)
    expect(h.notifyChanged).toHaveBeenCalledTimes(2)
    expect(await h.service.setProviderEnabled(added.id, false)).toEqual({
      success: true,
      changed: false
    })
    expect(await h.service.setProviderEnabled(added.id, true)).toEqual({
      success: true,
      changed: true
    })
    expect(h.service.getById(added.id)?.isEnabled).toBe(1)
    expect(h.notifyChanged).toHaveBeenCalledTimes(3)

    // Custom model rows and cascade delete keeps another provider/model intact.
    expect(await h.service.addProviderModel(added.id, 'model-a')).toEqual({
      success: true,
      changed: true
    })
    const other = await h.service.addProvider({
      name: 'Other Custom',
      baseUrl: 'https://other.local',
      apiKey: 'fake-key-other',
      apiProtocol: 'openai-responses'
    })
    expect(other.id).toMatch(UUID_V7)
    expect(await h.service.addProviderModel(other.id, 'other-model')).toEqual({
      success: true,
      changed: true
    })
    h.notifyChanged.mockClear()
    expect(await h.service.deleteProvider(added.id)).toBe(true)
    expect(h.service.getById(added.id)).toBeUndefined()
    expect(rawProvider(h.raw, added.id)).toBeUndefined()
    expect(h.service.listModels(added.id)).toEqual([])
    expect(rawModels(h.raw, added.id)).toEqual([])
    expect(h.service.getById(other.id)).toBeDefined()
    expect(h.service.listModels(other.id).map((model) => model.modelId)).toEqual(['other-model'])
    expect(h.notifyChanged).toHaveBeenCalledTimes(1)
  })

  it('builtin provider cannot be deleted; its models/rows survive and no event fires', async () => {
    const h = harness!
    await h.service.initialize()
    expect(await h.service.addProviderModel('openai', 'gpt-fake')).toEqual({
      success: true,
      changed: true
    })
    const beforeProvider = rawProvider(h.raw, 'openai')
    const beforeModels = rawModels(h.raw, 'openai')
    h.notifyChanged.mockClear()

    expect(await h.service.deleteProvider('openai')).toBe(false)
    expect(rawProvider(h.raw, 'openai')).toEqual(beforeProvider)
    expect(rawModels(h.raw, 'openai')).toEqual(beforeModels)
    expect(h.service.listModels('openai').map((model) => model.modelId)).toEqual(['gpt-fake'])
    expect(h.notifyChanged).not.toHaveBeenCalled()
  })

  it('sorting is deterministic with builtin/custom groups and tie-break by id; models tie-break by id', async () => {
    const h = harness!
    await h.service.initialize()
    const a = await h.service.addProvider({
      name: 'Sorter A',
      baseUrl: 'https://a.local',
      apiKey: '',
      apiProtocol: 'openai-completions'
    })
    const b = await h.service.addProvider({
      name: 'Sorter B',
      baseUrl: 'https://b.local',
      apiKey: '',
      apiProtocol: 'openai-completions'
    })
    await h.service.updateProviderConfig(a.id, { sortOrder: 2 })
    await h.service.updateProviderConfig(b.id, { sortOrder: 2 })
    const list = h.service.listAll()
    const tie = list.filter((provider) => provider.sortOrder === 2 && provider.isBuiltin === 0)
    expect(tie.map((provider) => provider.id)).toEqual(
      [a.id, b.id].sort((x, y) => x.localeCompare(y))
    )
    // Custom (isBuiltin=0) always precedes builtin (isBuiltin=1) in shared sorting.
    expect(list.slice(0, 2).every((provider) => provider.isBuiltin === 0)).toBe(true)

    await h.service.addProviderModel(a.id, 'model-a')
    await h.service.addProviderModel(a.id, 'model-b')
    const models = h.service.listModels(a.id)
    h.raw.prepare('UPDATE provider_models SET sortOrder = 4 WHERE providerId = ?').run(a.id)
    const tiedModels = h.service.listModels(a.id)
    expect(tiedModels.map((model) => model.id)).toEqual(
      models.map((model) => model.id).sort((x, y) => x.localeCompare(y))
    )
  })

  it('model add/duplicate/enable/batch/patch capabilities: no-op and unknown semantics; bad capabilities row rejects patch', async () => {
    const h = harness!
    await h.service.initialize()
    const provider = await h.service.addProvider({
      name: 'Model Owner',
      baseUrl: 'https://owner.local',
      apiKey: '',
      apiProtocol: 'openai-completions'
    })
    h.notifyChanged.mockClear()
    expect(await h.service.addProviderModel(provider.id, '  model-one  ')).toEqual({
      success: true,
      changed: true
    })
    const models = h.service.listModels(provider.id)
    expect(models).toHaveLength(1)
    expect(models[0]).toMatchObject({
      modelId: 'model-one',
      isEnabled: 1,
      sortOrder: 0,
      capabilities: '{}'
    })
    expect(models[0].id).toMatch(UUID_V7)
    expect(h.notifyChanged).toHaveBeenCalledTimes(1)
    expect(await h.service.addProviderModel(provider.id, 'model-one')).toEqual({
      success: true,
      changed: false
    })
    expect(h.notifyChanged).toHaveBeenCalledTimes(1)

    const modelOne = models[0]
    expect(await h.service.setProviderModelEnabled(modelOne.id, true)).toEqual({
      success: true,
      changed: false
    })
    expect(await h.service.setProviderModelEnabled(modelOne.id, false)).toEqual({
      success: true,
      changed: true
    })
    expect(h.notifyChanged).toHaveBeenCalledTimes(2)
    await h.service.addProviderModel(provider.id, 'model-two')
    const modelTwo = h.service.listModels(provider.id).find((m) => m.modelId === 'model-two')!
    h.notifyChanged.mockClear()
    expect(
      await h.service.batchSetProviderModelsEnabled([
        { id: modelOne.id, isEnabled: false },
        { id: modelTwo.id, isEnabled: true }
      ])
    ).toEqual({ success: true, changed: false })
    expect(h.notifyChanged).not.toHaveBeenCalled()
    expect(
      await h.service.batchSetProviderModelsEnabled([
        { id: modelOne.id, isEnabled: true },
        { id: modelTwo.id, isEnabled: false }
      ])
    ).toEqual({ success: true, changed: true })
    expect(h.notifyChanged).toHaveBeenCalledTimes(1)

    expect(await h.service.patchProviderModelCapabilities(modelOne.id, { vision: true })).toBe(true)
    expect(h.service.getModelById(modelOne.id)?.capabilities).toBe('{"vision":true}')
    expect(await h.service.patchProviderModelCapabilities(modelOne.id, { vision: true })).toBe(true)
    expect(h.notifyChanged).toHaveBeenCalledTimes(2)
    expect(await h.service.deleteProviderModel(modelTwo.id)).toBe(true)
    expect(h.service.getModelById(modelTwo.id)).toBeUndefined()
    expect(h.notifyChanged).toHaveBeenCalledTimes(3)

    // Corrupt stored capabilities row rejects patch and leaves snapshot/disk untouched.
    h.raw
      .prepare('UPDATE provider_models SET capabilities = ? WHERE id = ?')
      .run('{broken', modelOne.id)
    const restarted = serviceOn(h.raw, h.codec, { now: h.now() })
    await restarted.service.initialize()
    await expect(
      restarted.service.patchProviderModelCapabilities(modelOne.id, { vision: true })
    ).rejects.toBeInstanceOf(ProviderValidationError)
    expect(rawModels(h.raw, provider.id).find((row) => row.id === modelOne.id)?.capabilities).toBe(
      '{broken'
    )
    expect(restarted.notifyChanged).not.toHaveBeenCalled()
  })
})

describe('ProviderService · write confirmation and rollback', () => {
  it('RAISE(IGNORE) on provider INSERT/UPDATE/DELETE rejects, rolls back, keeps snapshot and emits nothing', async () => {
    const h = harness!
    await h.service.initialize()
    const custom = await h.service.addProvider({
      name: 'Atomic Provider',
      baseUrl: 'https://atomic.local',
      apiKey: 'fake-key-atomic',
      apiProtocol: 'openai-completions'
    })
    await h.service.addProviderModel(custom.id, 'model-a')
    h.notifyChanged.mockClear()
    h.refreshRegistry.mockClear()

    h.raw.exec(
      "CREATE TRIGGER ignore_provider_insert BEFORE INSERT ON providers WHEN NEW.name = 'Blocked Name' BEGIN SELECT RAISE(IGNORE); END"
    )
    await expect(
      h.service.addProvider({
        name: 'Blocked Name',
        baseUrl: 'https://blocked.local',
        apiKey: 'fake-blocked-key',
        apiProtocol: 'openai-completions'
      })
    ).rejects.toBeInstanceOf(ProviderWriteNotAppliedError)
    expect(h.service.listAll().some((provider) => provider.name === 'Blocked Name')).toBe(false)
    expect(rawProviders(h.raw).some((provider) => provider.name === 'Blocked Name')).toBe(false)
    expect(h.notifyChanged).not.toHaveBeenCalled()
    expect(h.refreshRegistry).not.toHaveBeenCalled()
    dropAllTriggers(h.raw)

    h.raw.exec(
      `CREATE TRIGGER ignore_provider_update BEFORE UPDATE ON providers WHEN OLD.id = '${custom.id}' BEGIN SELECT RAISE(IGNORE); END`
    )
    await expect(
      h.service.updateProviderConfig(custom.id, {
        name: 'Changed Name',
        displayName: 'Changed Display',
        apiKey: 'changed-key'
      })
    ).rejects.toBeInstanceOf(ProviderWriteNotAppliedError)
    expect(h.service.getById(custom.id)).toMatchObject({
      name: 'Atomic Provider',
      displayName: '',
      apiKey: 'fake-key-atomic'
    })
    expect(rawProvider(h.raw, custom.id)).toMatchObject({
      name: 'Atomic Provider',
      displayName: '',
      updatedAt: custom.updatedAt
    })
    expect(h.notifyChanged).not.toHaveBeenCalled()
    dropAllTriggers(h.raw)

    h.raw.exec(
      `CREATE TRIGGER ignore_provider_delete BEFORE DELETE ON providers WHEN OLD.id = '${custom.id}' BEGIN SELECT RAISE(IGNORE); END`
    )
    await expect(h.service.deleteProvider(custom.id)).rejects.toBeInstanceOf(
      ProviderWriteNotAppliedError
    )
    expect(rawProvider(h.raw, custom.id)).toBeDefined()
    expect(rawModels(h.raw, custom.id)).toHaveLength(1)
    expect(h.service.getById(custom.id)).toBeDefined()
    expect(h.service.listModels(custom.id)).toHaveLength(1)
    expect(h.notifyChanged).not.toHaveBeenCalled()
  })

  it('RAISE(IGNORE) on model INSERT/UPDATE/DELETE and mid-cascade model delete rolls back the whole transaction', async () => {
    const h = harness!
    await h.service.initialize()
    const custom = await h.service.addProvider({
      name: 'Cascade Provider',
      baseUrl: 'https://cascade.local',
      apiKey: '',
      apiProtocol: 'openai-completions'
    })
    await h.service.addProviderModel(custom.id, 'model-1')
    await h.service.addProviderModel(custom.id, 'model-2')
    const [m1, m2] = h.service.listModels(custom.id)
    h.notifyChanged.mockClear()

    h.raw.exec(
      "CREATE TRIGGER ignore_model_insert BEFORE INSERT ON provider_models WHEN NEW.modelId = 'blocked-model' BEGIN SELECT RAISE(IGNORE); END"
    )
    await expect(h.service.addProviderModel(custom.id, 'blocked-model')).rejects.toBeInstanceOf(
      ProviderWriteNotAppliedError
    )
    expect(h.service.listModels(custom.id)).toHaveLength(2)
    expect(rawModels(h.raw, custom.id)).toHaveLength(2)
    expect(h.notifyChanged).not.toHaveBeenCalled()
    dropAllTriggers(h.raw)

    h.raw.exec(
      `CREATE TRIGGER ignore_model_update BEFORE UPDATE ON provider_models WHEN OLD.id = '${m1.id}' BEGIN SELECT RAISE(IGNORE); END`
    )
    await expect(h.service.setProviderModelEnabled(m1.id, false)).rejects.toBeInstanceOf(
      ProviderWriteNotAppliedError
    )
    expect(h.service.getModelById(m1.id)?.isEnabled).toBe(1)
    expect(h.notifyChanged).not.toHaveBeenCalled()
    // Batch fails on the second row and rolls back the first update too.
    h.raw.exec(
      `CREATE TRIGGER ignore_model_update_2 BEFORE UPDATE ON provider_models WHEN OLD.id = '${m2.id}' BEGIN SELECT RAISE(IGNORE); END`
    )
    await expect(
      h.service.batchSetProviderModelsEnabled([
        { id: m1.id, isEnabled: false },
        { id: m2.id, isEnabled: false }
      ])
    ).rejects.toBeInstanceOf(ProviderWriteNotAppliedError)
    expect(h.service.getModelById(m1.id)?.isEnabled).toBe(1)
    expect(h.service.getModelById(m2.id)?.isEnabled).toBe(1)
    expect(rawModels(h.raw, custom.id).map((row) => row.isEnabled)).toEqual([1, 1])
    expect(h.notifyChanged).not.toHaveBeenCalled()
    dropAllTriggers(h.raw)

    h.raw.exec(
      `CREATE TRIGGER ignore_model_delete BEFORE DELETE ON provider_models WHEN OLD.id = '${m2.id}' BEGIN SELECT RAISE(IGNORE); END`
    )
    await expect(h.service.deleteProviderModel(m2.id)).rejects.toBeInstanceOf(
      ProviderWriteNotAppliedError
    )
    expect(h.service.getModelById(m2.id)).toBeDefined()
    expect(h.notifyChanged).not.toHaveBeenCalled()
    // Deleting the provider deletes its first model, then fails on the second: whole transaction rolls back.
    await expect(h.service.deleteProvider(custom.id)).rejects.toBeInstanceOf(
      ProviderWriteNotAppliedError
    )
    expect(h.service.getById(custom.id)).toBeDefined()
    expect(h.service.listModels(custom.id)).toHaveLength(2)
    expect(rawProvider(h.raw, custom.id)).toBeDefined()
    expect(rawModels(h.raw, custom.id)).toHaveLength(2)
    expect(h.notifyChanged).not.toHaveBeenCalled()
  })

  it('encryption failure aborts add/update with no row/snapshot/event change', async () => {
    const h = harness!
    await h.service.initialize()
    const failing = makeCodec({
      encrypt: async () => {
        throw new Error('codec exploded fake-key-secret')
      }
    })
    const guarded = serviceOn(h.raw, failing, { now: h.now() })
    await guarded.service.initialize()
    guarded.notifyChanged.mockClear()

    await expect(
      guarded.service.addProvider({
        name: 'Encrypted Fail',
        baseUrl: 'https://fail.local',
        apiKey: 'fake-key-secret',
        apiProtocol: 'openai-completions'
      })
    ).rejects.toBeInstanceOf(ProviderValidationError)
    expect(guarded.service.listAll().some((provider) => provider.name === 'Encrypted Fail')).toBe(
      false
    )
    expect(guarded.notifyChanged).not.toHaveBeenCalled()

    const existing = await guarded.service.addProvider({
      name: 'Existing Safe',
      baseUrl: 'https://safe.local',
      apiKey: '',
      apiProtocol: 'openai-completions'
    })
    guarded.notifyChanged.mockClear()
    await expect(
      guarded.service.updateProviderConfig(existing.id, {
        name: 'Renamed Should Not Commit',
        apiKey: 'fake-key-secret'
      })
    ).rejects.toBeInstanceOf(ProviderValidationError)
    expect(guarded.service.getById(existing.id)).toMatchObject({
      name: 'Existing Safe',
      apiKey: ''
    })
    expect(rawProvider(h.raw, existing.id)).toMatchObject({
      name: 'Existing Safe',
      updatedAt: existing.updatedAt
    })
    expect(guarded.notifyChanged).not.toHaveBeenCalled()
  })
})

describe('ProviderService · OAuth credential writes', () => {
  it('save/clear await confirmation, validate JSON, keep apiKey, expose only oauthConnected bit, and reject 0-row writes without snapshot change', async () => {
    const h = harness!
    await h.service.initialize()
    const provider = await h.service.addProvider({
      name: 'OAuth Provider',
      displayName: 'OAuth Display',
      baseUrl: 'https://oauth.local',
      apiKey: 'fake-api-key-visible',
      apiProtocol: 'openai-completions'
    })
    h.notifyChanged.mockClear()

    await expect(
      h.service.saveOAuthCredential(provider.id, '{"access":"bad"}')
    ).rejects.toBeInstanceOf(ProviderValidationError)
    expect(h.service.getById(provider.id)?.oauthConnected).toBe(0)

    await h.service.saveOAuthCredential(provider.id, VALID_OAUTH_1)
    expect(h.service.getById(provider.id)?.oauthConnected).toBe(1)
    expect(h.service.readOAuthCredential(provider.id)).toBe(VALID_OAUTH_1)
    const viewJson = JSON.stringify([h.service.getById(provider.id), h.service.listAll()])
    expect(viewJson).not.toContain('fake-access-one')
    expect(viewJson).not.toContain('fake-refresh-one')
    expect(h.service.getById(provider.id)?.apiKey).toBe('fake-api-key-visible')
    expect(rawProvider(h.raw, provider.id)?.oauth).not.toBe(VALID_OAUTH_1)
    await expect(h.codec.decrypt(rawProvider(h.raw, provider.id)?.oauth as string)).resolves.toBe(
      VALID_OAUTH_1
    )

    // Non-empty refresh accepted by the public view; old records without type also parse.
    await h.service.saveOAuthCredential(provider.id, VALID_OAUTH_2)
    expect(h.service.readOAuthCredential(provider.id)).toBe(VALID_OAUTH_2)
    await h.service.saveOAuthCredential(provider.id, VALID_OAUTH_2)
    expect(h.service.getById(provider.id)?.oauthConnected).toBe(1)

    await h.service.clearOAuthCredential(provider.id)
    expect(h.service.getById(provider.id)?.oauthConnected).toBe(0)
    expect(h.service.readOAuthCredential(provider.id)).toBeUndefined()
    expect(h.service.getById(provider.id)?.apiKey).toBe('fake-api-key-visible')

    // Restore OAuth then force UPDATE 0 rows: reject and keep snapshot/read value unchanged.
    await h.service.saveOAuthCredential(provider.id, VALID_OAUTH_1)
    h.raw.exec(
      `CREATE TRIGGER ignore_oauth_update BEFORE UPDATE ON providers WHEN OLD.id = '${provider.id}' AND NEW.oauth <> OLD.oauth BEGIN SELECT RAISE(IGNORE); END`
    )
    await expect(h.service.saveOAuthCredential(provider.id, VALID_OAUTH_2)).rejects.toBeInstanceOf(
      ProviderWriteNotAppliedError
    )
    expect(h.service.readOAuthCredential(provider.id)).toBe(VALID_OAUTH_1)
    expect(h.service.getById(provider.id)?.oauthConnected).toBe(1)
    await expect(h.service.clearOAuthCredential(provider.id)).rejects.toBeInstanceOf(
      ProviderWriteNotAppliedError
    )
    expect(h.service.readOAuthCredential(provider.id)).toBe(VALID_OAUTH_1)
    expect(h.service.getById(provider.id)?.oauthConnected).toBe(1)
  })

  it('credential events follow actual changes (save/clear/saveApiKey)', async () => {
    const h = harness!
    await h.service.initialize()
    const provider = await h.service.addProvider({
      name: 'Credential Events',
      baseUrl: 'https://cred.local',
      apiKey: '',
      apiProtocol: 'openai-completions'
    })
    h.notifyChanged.mockClear()
    await h.service.saveOAuthCredential(provider.id, VALID_OAUTH_1)
    expect(h.notifyChanged).toHaveBeenCalledTimes(1)
    await h.service.saveOAuthCredential(provider.id, VALID_OAUTH_1)
    expect(h.notifyChanged).toHaveBeenCalledTimes(1)
    await h.service.clearOAuthCredential(provider.id)
    expect(h.notifyChanged).toHaveBeenCalledTimes(2)
    await h.service.clearOAuthCredential(provider.id)
    expect(h.notifyChanged).toHaveBeenCalledTimes(2)
    await h.service.saveApiKeyCredential(provider.id, 'fake-key-written')
    expect(h.notifyChanged).toHaveBeenCalledTimes(3)
    await h.service.saveApiKeyCredential(provider.id, 'fake-key-written')
    expect(h.notifyChanged).toHaveBeenCalledTimes(3)
  })
})

function deferred<T>(): {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (error: unknown) => void
} {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

describe('ProviderService · model sync CAS / credentials / error safety', () => {
  it.each([
    ['config change with same updatedAt', { baseUrl: 'https://changed.local' }],
    ['API key change with same updatedAt', { apiKey: 'fake-key-external' }]
  ] as const)(
    'PRV-CAS-01 external %s during fetch rejects without model write or event',
    async (_label, externalPatch) => {
      const fetchStarted = deferred<void>()
      const fetchRelease = deferred<string[]>()
      const fetchModels = vi.fn(async () => {
        fetchStarted.resolve()
        return await fetchRelease.promise
      })
      harness?.close()
      const h = createHarness({ options: { fetchModels }, now: 1000 })
      harness = h
      await h.service.initialize()
      const provider = await h.service.addProvider({
        name: 'CAS Provider',
        baseUrl: 'https://cas.local',
        apiKey: 'fake-key-cas',
        apiProtocol: 'openai-completions'
      })
      h.notifyChanged.mockClear()
      const sync = h.service.syncModelsFromProvider(provider.id)
      await fetchStarted.promise

      const external = serviceOn(h.raw, h.codec, { now: 1000 })
      await external.service.initialize()
      await expect(
        external.service.updateProviderConfig(provider.id, externalPatch)
      ).resolves.toEqual({ success: true, changed: true })

      fetchRelease.resolve(['model-new'])
      await expect(sync).rejects.toBeInstanceOf(ProviderSyncConflictError)
      expect(rawModels(h.raw, provider.id)).toEqual([])
      expect(h.service.listModels(provider.id)).toEqual([])
      expect(h.notifyChanged).not.toHaveBeenCalled()
    }
  )

  it('PRV-CAS-02 concurrent model row change during fetch rejects; concurrent other-provider write is not blocked', async () => {
    const fetchStarted = deferred<void>()
    const fetchRelease = deferred<string[]>()
    const fetchModels = vi.fn(async () => {
      fetchStarted.resolve()
      return await fetchRelease.promise
    })
    harness?.close()
    const h = createHarness({ options: { fetchModels }, now: 1000 })
    harness = h
    await h.service.initialize()
    const provider = await h.service.addProvider({
      name: 'Model CAS Provider',
      baseUrl: 'https://model-cas.local',
      apiKey: 'fake-key-model-cas',
      apiProtocol: 'openai-completions'
    })
    h.notifyChanged.mockClear()
    const sync = h.service.syncModelsFromProvider(provider.id)
    await fetchStarted.promise

    // Another provider write completes while fetch is still waiting (no DB lock held).
    const other = await h.service.addProvider({
      name: 'Other Provider During Fetch',
      baseUrl: 'https://other-during.local',
      apiKey: '',
      apiProtocol: 'openai-completions'
    })
    expect(other.name).toBe('Other Provider During Fetch')
    expect(h.notifyChanged).toHaveBeenCalledTimes(1)

    // Concurrent model insert on the same provider also finishes before fetch release.
    expect(await h.service.addProviderModel(provider.id, 'concurrent-model')).toEqual({
      success: true,
      changed: true
    })
    expect(h.notifyChanged).toHaveBeenCalledTimes(2)
    h.notifyChanged.mockClear()
    fetchRelease.resolve(['fetched-model'])
    await expect(sync).rejects.toBeInstanceOf(ProviderSyncConflictError)
    expect(h.service.listModels(provider.id).map((model) => model.modelId)).toEqual([
      'concurrent-model'
    ])
    expect(h.service.listModels(provider.id).some((m) => m.modelId === 'fetched-model')).toBe(false)
    expect(h.notifyChanged).not.toHaveBeenCalled()
  })

  it('PRV-CAS-03 builtin catalog wait: external or same-service OAuth changes conflict; no model write and no sync event', async () => {
    async function runScenario(
      label: string,
      action: (h: Harness) => Promise<void>,
      expectedCredentialEvents: number
    ): Promise<void> {
      const catalogStarted = deferred<void>()
      const catalogRelease = deferred<Array<{ id: string; reasoning?: boolean }>>()
      const getBuiltinModels = vi.fn(async (slug: string) => {
        if (slug !== 'openai') return []
        catalogStarted.resolve()
        return await catalogRelease.promise
      })
      harness?.close()
      const h = createHarness({ options: { getBuiltinModels }, now: 1000 })
      harness = h
      await h.service.initialize()
      await h.service.saveOAuthCredential('openai', VALID_OAUTH_1)
      h.notifyChanged.mockClear()
      const sync = h.service.syncModelsFromProvider('openai')
      await catalogStarted.promise

      await action(h)
      expect(h.notifyChanged, `${label}: credential event count`).toHaveBeenCalledTimes(
        expectedCredentialEvents
      )
      h.notifyChanged.mockClear()
      catalogRelease.resolve([{ id: 'gpt-catalog' }])
      await expect(sync, label).rejects.toBeInstanceOf(ProviderSyncConflictError)
      expect(rawModels(h.raw, 'openai'), label).toEqual([])
      expect(h.service.listModels('openai'), label).toEqual([])
      expect(h.notifyChanged, `${label}: no sync event`).not.toHaveBeenCalled()
    }

    await runScenario(
      'external replacement',
      async (h) => {
        const external = serviceOn(h.raw, h.codec, { now: 1000 })
        await external.service.initialize()
        await external.service.saveOAuthCredential('openai', VALID_OAUTH_2)
      },
      0
    )
    await runScenario(
      'same-service re-login (non-empty -> non-empty)',
      async (h) => {
        await h.service.saveOAuthCredential('openai', VALID_OAUTH_2)
      },
      1
    )
    await runScenario(
      'same-service logout then login',
      async (h) => {
        await h.service.clearOAuthCredential('openai')
        await h.service.saveOAuthCredential('openai', VALID_OAUTH_2)
      },
      2
    )
  })

  it('PRV-CAS-04 true in-request OAuth refresh confirmed inside getAuth uses the new access token and succeeds', async () => {
    let providerRowId = ''
    let fetchApiKey: string | undefined
    const serviceRef: { current?: ProviderService } = {}
    const fetchModels = vi.fn(async (params: { apiKey: string }) => {
      fetchApiKey = params.apiKey
      return ['refreshed-model']
    })
    const getAuth = vi.fn(async () => {
      const access = JSON.parse(VALID_OAUTH_2).access as string
      await serviceRef.current!.credentialPort().saveOAuth(providerRowId, VALID_OAUTH_2)
      return { auth: { apiKey: access } }
    })
    harness?.close()
    const h = createHarness({ options: { modelsAuth: { getAuth }, fetchModels }, now: 1000 })
    harness = h
    await h.service.initialize()
    const provider = await h.service.addProvider({
      name: 'Refresh Provider',
      baseUrl: 'https://refresh.local',
      apiKey: 'fake-old-api-key',
      apiProtocol: 'openai-completions'
    })
    providerRowId = provider.id
    serviceRef.current = h.service
    await h.service.saveOAuthCredential(provider.id, VALID_OAUTH_1)
    h.notifyChanged.mockClear()

    await expect(h.service.syncModelsFromProvider(provider.id)).resolves.toMatchObject({
      providerId: provider.id,
      total: 1,
      added: 1
    })
    expect(getAuth).toHaveBeenCalledWith(provider.id)
    expect(fetchModels).toHaveBeenCalledTimes(1)
    expect(fetchApiKey).toBe(JSON.parse(VALID_OAUTH_2).access)
    expect(h.service.readOAuthCredential(provider.id)).toBe(VALID_OAUTH_2)
    expect(h.service.listModels(provider.id)).toMatchObject([
      { modelId: 'refreshed-model', isEnabled: 0 }
    ])
    // One credential-save event and one sync event.
    expect(h.notifyChanged).toHaveBeenCalledTimes(2)
  })

  it.each([
    [
      'API key change',
      async (h: Harness, providerId: string): Promise<number> => {
        await h.service.saveApiKeyCredential(providerId, 'fake-key-new')
        return 1
      }
    ],
    [
      'OAuth replacement',
      async (h: Harness, providerId: string): Promise<number> => {
        await h.service.saveOAuthCredential(providerId, VALID_OAUTH_2)
        return 1
      }
    ],
    [
      'OAuth clear then save',
      async (h: Harness, providerId: string): Promise<number> => {
        await h.service.clearOAuthCredential(providerId)
        await h.service.saveOAuthCredential(providerId, VALID_OAUTH_2)
        return 2
      }
    ]
  ] as const)(
    'PRV-CAS-05 remote fetch with old credential: %s during response wait conflicts without model write or sync event',
    async (_label, action) => {
      const fetchStarted = deferred<void>()
      const fetchRelease = deferred<string[]>()
      const fetchModels = vi.fn(async () => {
        fetchStarted.resolve()
        return await fetchRelease.promise
      })
      harness?.close()
      const h = createHarness({ options: { fetchModels }, now: 1000 })
      harness = h
      await h.service.initialize()
      const provider = await h.service.addProvider({
        name: 'Fetch Wait Provider',
        baseUrl: 'https://fetch-wait.local',
        apiKey: 'fake-key-old',
        apiProtocol: 'openai-completions'
      })
      await h.service.saveOAuthCredential(provider.id, VALID_OAUTH_1)
      h.notifyChanged.mockClear()
      const sync = h.service.syncModelsFromProvider(provider.id)
      await fetchStarted.promise
      expect(fetchModels).toHaveBeenCalledWith({
        apiProtocol: 'openai-completions',
        apiKey: 'fake-key-old',
        baseUrl: 'https://fetch-wait.local'
      })

      const credentialEvents = await action(h, provider.id)
      expect(h.notifyChanged).toHaveBeenCalledTimes(credentialEvents)
      h.notifyChanged.mockClear()
      fetchRelease.resolve(['late-model'])
      await expect(sync).rejects.toBeInstanceOf(ProviderSyncConflictError)
      expect(rawModels(h.raw, provider.id)).toEqual([])
      expect(h.service.listModels(provider.id)).toEqual([])
      expect(h.notifyChanged).not.toHaveBeenCalled()
    }
  )

  it('PRV-AUTH-01 getAuth reject propagates without falling back to stored API key, fetch, write or event', async () => {
    const getAuth = vi.fn()
    const fetchModels = vi.fn(async () => ['auth-model'])
    harness?.close()
    const h = createHarness({ options: { modelsAuth: { getAuth }, fetchModels }, now: 1000 })
    harness = h
    await h.service.initialize()
    const provider = await h.service.addProvider({
      name: 'Auth Provider',
      baseUrl: 'https://auth.local',
      apiKey: 'fake-stored-api-key',
      apiProtocol: 'openai-completions'
    })
    h.notifyChanged.mockClear()

    getAuth.mockRejectedValueOnce(new Error('refresh failed for fake-stored-api-key'))
    let caught: unknown
    try {
      await h.service.syncModelsFromProvider(provider.id)
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(Error)
    expect(String((caught as Error).message)).not.toContain('fake-stored-api-key')
    expect(fetchModels).not.toHaveBeenCalled()
    expect(rawModels(h.raw, provider.id)).toEqual([])
    expect(h.notifyChanged).not.toHaveBeenCalled()
    expect(h.onDiagnostic).not.toHaveBeenCalled()

    getAuth.mockResolvedValueOnce(undefined)
    await expect(h.service.syncModelsFromProvider(provider.id)).resolves.toMatchObject({
      total: 1,
      added: 1
    })
    expect(fetchModels).toHaveBeenCalledWith({
      apiProtocol: 'openai-completions',
      apiKey: 'fake-stored-api-key',
      baseUrl: 'https://auth.local'
    })
    expect(h.notifyChanged).toHaveBeenCalledTimes(1)

    getAuth.mockResolvedValueOnce({ auth: { apiKey: 'fake-resolved-key' } })
    fetchModels.mockResolvedValueOnce(['resolved-model'])
    await expect(h.service.syncModelsFromProvider(provider.id)).resolves.toMatchObject({
      total: 1,
      added: 1
    })
    expect(fetchModels).toHaveBeenLastCalledWith({
      apiProtocol: 'openai-completions',
      apiKey: 'fake-resolved-key',
      baseUrl: 'https://auth.local'
    })
  })

  it('PRV-AUTH-02 getAuth error cause/extra secret properties are not retained in the safe thrown error', async () => {
    const getAuth = vi.fn()
    const fetchModels = vi.fn(async () => ['never-used'])
    harness?.close()
    const h = createHarness({ options: { modelsAuth: { getAuth }, fetchModels }, now: 1000 })
    harness = h
    await h.service.initialize()
    const provider = await h.service.addProvider({
      name: 'Auth Error Object',
      baseUrl: 'https://auth-error.local',
      apiKey: 'fake-stored-key',
      apiProtocol: 'openai-completions'
    })
    h.notifyChanged.mockClear()
    const causeSecret = 'fake-cause-secret-sentinel'
    const extraSecret = 'fake-extra-attr-secret-sentinel'
    const original = new Error('refresh failed safely') as Error & {
      cause?: unknown
      code?: string
      secretExtra?: string
    }
    original.name = 'ModelsError'
    original.code = 'oauth'
    original.cause = new Error(`inner provider failure ${causeSecret}`)
    original.secretExtra = extraSecret
    getAuth.mockRejectedValueOnce(original)

    let caught: unknown
    try {
      await h.service.syncModelsFromProvider(provider.id)
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(Error)
    const error = caught as Error & { cause?: unknown; code?: string; secretExtra?: string }
    expect(error.message).toBe('Provider OAuth credential refresh failed')
    expect(error.name).toBe('ProviderAuthError')
    expect(error.code).toBe('oauth')
    expect(error.cause).toBeUndefined()
    expect(error.secretExtra).toBeUndefined()
    expect(Object.keys(error)).not.toContain('cause')
    expect(Object.keys(error)).not.toContain('secretExtra')
    const serialized = `${error.message} ${error.stack ?? ''} ${JSON.stringify(error)}`
    expect(serialized).not.toContain(causeSecret)
    expect(serialized).not.toContain(extraSecret)
    expect(fetchModels).not.toHaveBeenCalled()
    expect(rawModels(h.raw, provider.id)).toEqual([])
    expect(h.notifyChanged).not.toHaveBeenCalled()
    expect(h.onDiagnostic).not.toHaveBeenCalled()
  })

  it('PRV-AUTH-03 fixed auth category: arbitrary original message/code/cause/extra props collapse to ProviderAuthError only', async () => {
    const getAuth = vi.fn()
    const fetchModels = vi.fn(async () => ['never-used'])
    harness?.close()
    const h = createHarness({ options: { modelsAuth: { getAuth }, fetchModels }, now: 1000 })
    harness = h
    await h.service.initialize()
    const provider = await h.service.addProvider({
      name: 'Fixed Auth Category',
      baseUrl: 'https://fixed-auth.local',
      apiKey: 'fake-fixed-auth-key',
      apiProtocol: 'openai-completions'
    })
    h.notifyChanged.mockClear()

    for (const [label, original] of [
      ['missing-code', new Error('raw upstream text fake-auth-secret-1')],
      [
        'different-code',
        Object.assign(new Error('another fake message fake-auth-secret-2'), { code: 'weird' })
      ],
      [
        'arbitrary-attrs',
        Object.assign(new Error('third fake message fake-auth-secret-3'), {
          code: undefined,
          cause: new Error('inner fake-auth-cause-secret'),
          extraSecret: 'fake-auth-extra-secret',
          url: 'https://upstream.invalid/v1?key=fake-auth-url-secret'
        })
      ]
    ] as const) {
      const errorObject = original as Error & {
        cause?: unknown
        extraSecret?: string
        url?: string
      }
      errorObject.name = 'ModelsErrorWithArbitraryName'
      getAuth.mockRejectedValueOnce(errorObject)

      const caught = await h.service.syncModelsFromProvider(provider.id).catch((error) => error)
      expect(caught, label).toBeInstanceOf(Error)
      const safe = caught as Error & {
        cause?: unknown
        extraSecret?: unknown
        url?: unknown
        code?: string
      }
      expect(safe.name, label).toBe('ProviderAuthError')
      expect(safe.message, label).toBe('Provider credential resolution failed')
      expect(safe.code, label).toBe('auth')
      expect(safe.cause, label).toBeUndefined()
      expect(safe.extraSecret, label).toBeUndefined()
      expect(safe.url, label).toBeUndefined()
      expect(Object.keys(safe), label).not.toContain('cause')
      expect(Object.keys(safe), label).not.toContain('extraSecret')
      expect(Object.keys(safe), label).not.toContain('url')
      const serialized = `${safe.message} ${safe.stack ?? ''} ${JSON.stringify(safe)}`
      for (const secret of [
        'fake-auth-secret-1',
        'fake-auth-secret-2',
        'fake-auth-secret-3',
        'fake-auth-cause-secret',
        'fake-auth-extra-secret',
        'fake-auth-url-secret'
      ]) {
        expect(serialized, label).not.toContain(secret)
      }
    }
    expect(fetchModels).not.toHaveBeenCalled()
    expect(h.notifyChanged).not.toHaveBeenCalled()
  })

  it('PRV-SEC-01 upstream 401 key echo is redacted from error, diagnostics, and events; empty list stays safely diagnosable', async () => {
    const keySentinel = 'fake-key-upstream-401-sentinel'
    harness?.close()
    const h = createHarness({ now: 1000 })
    harness = h
    await h.service.initialize()
    const provider = await h.service.addProvider({
      name: 'Upstream Error',
      baseUrl: 'https://upstream.invalid/v1',
      apiKey: keySentinel,
      apiProtocol: 'openai-completions'
    })
    h.notifyChanged.mockClear()
    const fetchMock = vi.fn(
      async () =>
        new Response(
          `invalid authorization ${keySentinel} at https://upstream.invalid/v1/models?key=${keySentinel}`,
          {
            status: 401
          }
        )
    )
    vi.stubGlobal('fetch', fetchMock)

    await expect(h.service.syncModelsFromProvider(provider.id)).rejects.toMatchObject({
      name: 'ProviderModelFetchError',
      code: 'http',
      status: 401
    })
    const failure = await h.service.syncModelsFromProvider(provider.id).catch((error) => error)
    expect(String(failure)).toContain('401')
    expect(String(failure)).not.toContain(keySentinel)
    expect(String(failure)).not.toContain('invalid authorization')
    expect(String(failure)).not.toContain('?key=')
    expect(h.onDiagnostic).toHaveBeenCalled()
    for (const call of h.onDiagnostic.mock.calls) {
      expect(JSON.stringify(call)).not.toContain(keySentinel)
      expect(JSON.stringify(call)).not.toContain('invalid authorization')
    }
    expect(h.notifyChanged).not.toHaveBeenCalled()
    expect(rawModels(h.raw, provider.id)).toEqual([])

    // Empty list response still errors with a safe diagnosable category.
    fetchMock.mockImplementationOnce(
      async () => new Response(JSON.stringify({ data: [] }), { status: 200 })
    )
    const emptyFailure = await h.service.syncModelsFromProvider(provider.id).catch((error) => error)
    expect(emptyFailure).toBeInstanceOf(ProviderModelFetchError)
    expect(emptyFailure).toMatchObject({ code: 'empty' })
    expect(String(emptyFailure)).toContain('为空')
    expect(String(emptyFailure)).not.toContain(keySentinel)
  })
})

describe('ProviderService · incremental sync / builtin catalog / capabilities / imports', () => {
  it('PRV-SYNC-01 incremental sync adds new disabled models, dedupes ids, and preserves out-of-catalog models and enabled bits', async () => {
    const fetchModels = vi.fn(async () => ['m1', 'm2', 'm2', '   ', ''])
    harness?.close()
    const h = createHarness({ options: { fetchModels }, now: 1000 })
    harness = h
    await h.service.initialize()
    const provider = await h.service.addProvider({
      name: 'Incremental Provider',
      baseUrl: 'https://inc.local',
      apiKey: 'fake-inc-key',
      apiProtocol: 'openai-completions'
    })
    await h.service.addProviderModel(provider.id, 'm1')
    await h.service.addProviderModel(provider.id, 'history-model')
    const m1 = h.service.listModels(provider.id).find((m) => m.modelId === 'm1')!
    await h.service.setProviderModelEnabled(m1.id, false)
    h.notifyChanged.mockClear()

    await expect(h.service.syncModelsFromProvider(provider.id)).resolves.toEqual({
      providerId: provider.id,
      total: 2,
      added: 1
    })
    const models = h.service.listModels(provider.id)
    expect(models.map((model) => model.modelId).sort()).toEqual(['history-model', 'm1', 'm2'])
    expect(models.find((model) => model.modelId === 'history-model')).toMatchObject({
      isEnabled: 1
    })
    expect(models.find((model) => model.modelId === 'm1')).toMatchObject({
      isEnabled: 0,
      sortOrder: 0
    })
    expect(models.find((model) => model.modelId === 'm2')).toMatchObject({
      isEnabled: 0,
      sortOrder: 1
    })
    expect(models).toHaveLength(3)
    expect(h.notifyChanged).toHaveBeenCalledTimes(1)

    h.notifyChanged.mockClear()
    await expect(h.service.syncModelsFromProvider(provider.id)).resolves.toEqual({
      providerId: provider.id,
      total: 2,
      added: 0
    })
    expect(h.notifyChanged).not.toHaveBeenCalled()
    expect(h.service.listModels(provider.id)).toHaveLength(3)
  })

  it('PRV-SYNC-02 builtin catalog sync adds disabled models, preserves extras, dedupes ids, and emits one event per actual batch', async () => {
    const getBuiltinModels = vi.fn(async (slug: string) => {
      if (slug === 'openai') {
        return [
          { id: 'b1', reasoning: true },
          { id: 'b2', input: ['text', 'image'], contextWindow: 1000, maxTokens: 200 },
          { id: 'b1', reasoning: false }
        ]
      }
      if (slug === 'anthropic') return [{ id: 'c1' }]
      return []
    })
    harness?.close()
    const h = createHarness({ options: { getBuiltinModels }, now: 1000 })
    harness = h
    await h.service.initialize()
    await h.service.addProviderModel('openai', 'extra-model')
    const extraBefore = h.service.listModels('openai')[0]
    h.notifyChanged.mockClear()

    await expect(h.service.syncBuiltinProviderModels('openai', 'openai')).resolves.toEqual({
      total: 2,
      added: 2
    })
    const openaiModels = h.service.listModels('openai')
    expect(openaiModels.map((m) => m.modelId).sort()).toEqual(['b1', 'b2', 'extra-model'])
    expect(openaiModels.find((m) => m.modelId === 'extra-model')).toEqual(extraBefore)
    expect(openaiModels.find((m) => m.modelId === 'b1')).toMatchObject({ isEnabled: 0 })
    expect(JSON.parse(openaiModels.find((m) => m.modelId === 'b1')!.capabilities)).toMatchObject({
      reasoning: true,
      vision: false
    })
    expect(JSON.parse(openaiModels.find((m) => m.modelId === 'b2')!.capabilities)).toMatchObject({
      reasoning: false,
      vision: true,
      maxInputTokens: 1000,
      maxOutputTokens: 200
    })
    expect(h.notifyChanged).toHaveBeenCalledTimes(1)

    h.notifyChanged.mockClear()
    await expect(h.service.syncBuiltinProviderModels('openai', 'openai')).resolves.toEqual({
      total: 2,
      added: 0
    })
    expect(h.notifyChanged).not.toHaveBeenCalled()

    const all = await h.service.syncAllBuiltinModels()
    expect(all.find((entry) => entry.providerId === 'anthropic')).toMatchObject({
      total: 1,
      added: 1
    })
    expect(h.service.listModels('anthropic').map((m) => m.modelId)).toEqual(['c1'])
    expect(h.notifyChanged).toHaveBeenCalledTimes(1)
    h.notifyChanged.mockClear()
    await h.service.syncAllBuiltinModels()
    expect(h.notifyChanged).not.toHaveBeenCalled()
  })

  it('PRV-SYNC-03 preserves manual limits across catalog sync and clears stored limits on null', async () => {
    const catalog = [{ id: 'gpt-5', contextWindow: 400000, maxTokens: 128000 }]
    const getBuiltinModels = async (): Promise<typeof catalog> => catalog
    harness?.close()
    const h = createHarness({ options: { getBuiltinModels } })
    harness = h
    await h.service.initialize()
    await h.service.syncBuiltinProviderModels('openai', 'openai')
    const [{ id }] = h.service.listModels('openai')
    const readCaps = (): Record<string, unknown> =>
      JSON.parse(h.service.getModelById(id)!.capabilities)
    const manual = { manualTokenLimits: true, maxInputTokens: 500000, maxOutputTokens: 500000 }
    await h.service.patchProviderModelCapabilities(id, manual)
    await h.service.syncBuiltinProviderModels('openai', 'openai')
    expect(readCaps()).toMatchObject(manual)

    await h.service.patchProviderModelCapabilities(id, { maxOutputTokens: null })
    expect(readCaps()).not.toHaveProperty('maxOutputTokens')
    expect(readCaps()).toMatchObject({ manualTokenLimits: true, maxInputTokens: 500000 })
    await h.service.patchProviderModelCapabilities(id, { maxInputTokens: null })
    expect(readCaps()).not.toHaveProperty('maxInputTokens')
    expect(readCaps()).not.toHaveProperty('manualTokenLimits')
  })

  it('PRV-FILL-01 capability resolver fills only empty capabilities and never overwrites existing values; add uses resolver', async () => {
    const resolver = new LiteLLMResolver()
    resolver.loadRaw(
      JSON.stringify({
        sample_spec: { mode: 'chat', supports_vision: true },
        'acme/fill-model': {
          mode: 'chat',
          supports_vision: true,
          supports_reasoning: true,
          max_input_tokens: 2048,
          max_tokens: 512
        },
        'acme/existing-model': { mode: 'chat', supports_vision: true, max_input_tokens: 9999 },
        'acme/fill-model-2': { mode: 'chat', supports_vision: true }
      })
    )
    resolver.markReady(false)
    harness?.close()
    const h = createHarness({ options: { capabilityResolver: resolver }, now: 1000 })
    harness = h
    await h.service.initialize()
    const provider = await h.service.addProvider({
      name: 'acme',
      baseUrl: 'https://fill.invalid',
      apiKey: '',
      apiProtocol: 'openai-completions'
    })
    await h.service.addProviderModel(provider.id, 'fill-model')
    await h.service.addProviderModel(provider.id, 'existing-model')
    const existing = h.service.listModels(provider.id).find((m) => m.modelId === 'existing-model')!
    await h.service.patchProviderModelCapabilities(existing.id, {
      vision: false,
      customFlag: true
    })
    const beforeExisting = h.service.getModelById(existing.id)!.capabilities
    h.notifyChanged.mockClear()

    resolver.markReady(true)
    await expect(h.service.fillMissingCapabilitiesForProvider(provider.id, 'acme')).resolves.toBe(1)
    expect(
      JSON.parse(
        h.service.listModels(provider.id).find((m) => m.modelId === 'fill-model')!.capabilities
      )
    ).toEqual({
      vision: true,
      reasoning: true,
      maxInputTokens: 2048,
      maxOutputTokens: 512
    })
    expect(h.service.getModelById(existing.id)!.capabilities).toBe(beforeExisting)
    expect(h.notifyChanged).toHaveBeenCalledTimes(1)

    h.notifyChanged.mockClear()
    await expect(h.service.fillMissingCapabilitiesForProvider(provider.id, 'acme')).resolves.toBe(0)
    expect(h.notifyChanged).not.toHaveBeenCalled()
    expect(await h.service.fillAllMissingCapabilities()).toBe(0)
    expect(h.notifyChanged).not.toHaveBeenCalled()

    // Newly added model resolves capabilities at creation through the shared resolver.
    await h.service.addProviderModel(provider.id, 'fill-model-2')
    const added = h.service.listModels(provider.id).find((m) => m.modelId === 'fill-model-2')!
    expect(added.capabilities).toBe('{"vision":true}')
    expect(h.notifyChanged).toHaveBeenCalledTimes(1)
  })

  it('PRV-IMPORT-01 config-share import is atomic per provider, fails independently, redacts secrets, and notifies once for actual changes', async () => {
    const h = harness!
    await h.service.initialize()
    const exportedGood = {
      name: 'Imported Good',
      displayName: 'Good Display',
      apiProtocol: 'openai-completions',
      baseUrl: 'https://good.local',
      apiKey: 'fake-import-key-good',
      metadata: { a: 1 },
      isBuiltin: false,
      models: [
        { modelId: 'im1', capabilities: { vision: true } },
        { modelId: 'im2', capabilities: null }
      ]
    }
    const exportedBad = {
      name: 'Imported Bad',
      displayName: 'Bad',
      apiProtocol: 'bad-protocol',
      baseUrl: 'https://bad.local',
      apiKey: 'fake-import-key-bad-secret',
      metadata: null,
      isBuiltin: false,
      models: []
    }
    const exportedUnselected = {
      name: 'Imported Unselected',
      displayName: 'Unselected',
      apiProtocol: 'openai-completions',
      baseUrl: 'https://unselected.local',
      apiKey: 'fake-import-key-unselected',
      metadata: null,
      isBuiltin: false,
      models: []
    }
    const selectedModels = ['Imported Good::im1', 'Imported Good::im2', 'Imported Bad::x']
    h.notifyChanged.mockClear()
    const results = await h.service.importProviderConfigs(
      [exportedGood, exportedBad, exportedUnselected],
      ['Imported Good', 'Imported Bad'],
      selectedModels
    )
    expect(results[0]).toEqual({ name: 'Imported Good', ok: true })
    expect(results[1]).toMatchObject({ name: 'Imported Bad', ok: false })
    expect(results[1].error).toContain('not supported')
    expect(JSON.stringify(results)).not.toContain('fake-import-key-bad-secret')
    expect(h.notifyChanged).toHaveBeenCalledTimes(1)
    const good = h.service.listAll().find((p) => p.name === 'Imported Good')!
    expect(good.id).toMatch(UUID_V7)
    expect(good).toMatchObject({
      displayName: 'Good Display',
      baseUrl: 'https://good.local',
      apiKey: 'fake-import-key-good',
      metadata: '{"a":1}',
      isBuiltin: 0,
      isEnabled: 1
    })
    expect(rawProvider(h.raw, good.id)?.apiKey).toMatch(/^fake-enc:/)
    expect(h.service.listModels(good.id)).toMatchObject([
      { modelId: 'im1', isEnabled: 1, capabilities: '{"vision":true}' },
      { modelId: 'im2', isEnabled: 1, capabilities: '{}' }
    ])
    expect(h.service.listAll().some((p) => p.name === 'Imported Bad')).toBe(false)
    expect(h.service.listAll().some((p) => p.name === 'Imported Unselected')).toBe(false)

    // Repeat with no changes: ok but no extra event/write.
    const repeated = await h.service.importProviderConfigs(
      [exportedGood, exportedBad, exportedUnselected],
      ['Imported Good', 'Imported Bad'],
      selectedModels
    )
    expect(repeated[0]).toEqual({ name: 'Imported Good', ok: true })
    expect(h.notifyChanged).toHaveBeenCalledTimes(1)

    // Mid-provider failure rolls back that provider only; other provider still commits.
    h.raw.exec(
      "CREATE TRIGGER ignore_import_model BEFORE INSERT ON provider_models WHEN NEW.modelId = 'atomic-bad-model' BEGIN SELECT RAISE(IGNORE); END"
    )
    const atomicExport = {
      name: 'Atomic Import',
      displayName: 'Atomic',
      apiProtocol: 'openai-completions',
      baseUrl: 'https://atomic-import.local',
      apiKey: 'fake-atomic-key',
      metadata: null,
      isBuiltin: false,
      models: [
        { modelId: 'atomic-ok-model', capabilities: null },
        { modelId: 'atomic-bad-model', capabilities: null }
      ]
    }
    const afterExport = {
      name: 'After Atomic',
      displayName: 'After',
      apiProtocol: 'openai-completions',
      baseUrl: 'https://after-atomic.local',
      apiKey: 'fake-after-key',
      metadata: null,
      isBuiltin: false,
      models: [{ modelId: 'after-model', capabilities: null }]
    }
    h.notifyChanged.mockClear()
    const atomicResults = await h.service.importProviderConfigs(
      [atomicExport, afterExport],
      ['Atomic Import', 'After Atomic'],
      [
        'Atomic Import::atomic-ok-model',
        'Atomic Import::atomic-bad-model',
        'After Atomic::after-model'
      ]
    )
    expect(atomicResults[0]).toMatchObject({ name: 'Atomic Import', ok: false })
    expect(atomicResults[1]).toEqual({ name: 'After Atomic', ok: true })
    expect(h.service.listAll().some((p) => p.name === 'Atomic Import')).toBe(false)
    expect(rawProviders(h.raw).some((p) => p.name === 'Atomic Import')).toBe(false)
    const after = h.service.listAll().find((p) => p.name === 'After Atomic')
    expect(after).toBeDefined()
    expect(h.service.listModels(after!.id).map((m) => m.modelId)).toEqual(['after-model'])
    expect(h.notifyChanged).toHaveBeenCalledTimes(1)
  })
})

describe('ProviderService · R6 shared DB consistent snapshot', () => {
  it('R6-01 other instance changes API key: stale instance OAuth save/clear and API key save (including no-op) reject; DB stays valid and a fresh init sees current state', async () => {
    const h = harness!
    await h.service.initialize()
    const provider = await h.service.addProvider({
      name: 'R6 API Key',
      baseUrl: 'https://r6-key.local',
      apiKey: 'fake-key-initial',
      apiProtocol: 'openai-completions'
    })
    await h.service.saveOAuthCredential(provider.id, VALID_OAUTH_1)
    const other = serviceOn(h.raw, h.codec, { now: 2000 })
    await other.service.initialize()
    other.notifyChanged.mockClear()
    await expect(
      other.service.saveApiKeyCredential(provider.id, 'fake-key-from-b')
    ).resolves.toBeUndefined()
    expect(other.notifyChanged).toHaveBeenCalledTimes(1)

    // A still holds the old consistent row; DB holds B's new encrypted API key.
    expect(h.service.getById(provider.id)).toMatchObject({
      apiKey: 'fake-key-initial',
      oauthConnected: 1
    })
    const stalePort = h.service.credentialPort()
    const staleRow = stalePort.listProviders().find((row) => row.id === provider.id)!
    expect(staleRow.apiKey).toBe('fake-key-initial')
    expect(stalePort.readOAuth(provider.id)).toBe(VALID_OAUTH_1)
    await expect(h.codec.decrypt(rawProvider(h.raw, provider.id)?.apiKey as string)).resolves.toBe(
      'fake-key-from-b'
    )
    await expect(h.codec.decrypt(rawProvider(h.raw, provider.id)?.oauth as string)).resolves.toBe(
      VALID_OAUTH_1
    )

    h.notifyChanged.mockClear()
    await expect(h.service.saveOAuthCredential(provider.id, VALID_OAUTH_2)).rejects.toBeInstanceOf(
      ProviderStateConflictError
    )
    await expect(h.service.clearOAuthCredential(provider.id)).rejects.toBeInstanceOf(
      ProviderStateConflictError
    )
    // Same-value no-op is also rejected before equality because the snapshot row is stale.
    await expect(
      h.service.saveApiKeyCredential(provider.id, 'fake-key-initial')
    ).rejects.toBeInstanceOf(ProviderStateConflictError)
    await expect(
      h.service.saveApiKeyCredential(provider.id, 'fake-key-from-a')
    ).rejects.toBeInstanceOf(ProviderStateConflictError)
    expect(h.notifyChanged).not.toHaveBeenCalled()

    // DB is untouched; A snapshot remains internally consistent (old row + old decrypted values).
    await expect(h.codec.decrypt(rawProvider(h.raw, provider.id)?.apiKey as string)).resolves.toBe(
      'fake-key-from-b'
    )
    await expect(h.codec.decrypt(rawProvider(h.raw, provider.id)?.oauth as string)).resolves.toBe(
      VALID_OAUTH_1
    )
    expect(h.service.getById(provider.id)).toMatchObject({
      apiKey: 'fake-key-initial',
      oauthConnected: 1
    })
    const stalePortAfter = h.service.credentialPort()
    const staleRowAfter = stalePortAfter.listProviders().find((row) => row.id === provider.id)!
    expect(staleRowAfter.apiKey).toBe('fake-key-initial')
    expect(stalePortAfter.readOAuth(provider.id)).toBe(VALID_OAUTH_1)
    expect(JSON.stringify(staleRowAfter)).not.toContain('fake-key-from-b')

    // Re-initializing a fresh instance reads the consistent current values and may write.
    const fresh = serviceOn(h.raw, h.codec, { now: 3000 })
    await fresh.service.initialize()
    expect(fresh.service.getById(provider.id)).toMatchObject({
      apiKey: 'fake-key-from-b',
      oauthConnected: 1
    })
    const freshRow = fresh.service
      .credentialPort()
      .listProviders()
      .find((row) => row.id === provider.id)!
    expect(freshRow.apiKey).toBe('fake-key-from-b')
    expect(fresh.service.credentialPort().readOAuth(provider.id)).toBe(VALID_OAUTH_1)
    fresh.notifyChanged.mockClear()
    await expect(
      fresh.service.saveOAuthCredential(provider.id, VALID_OAUTH_2)
    ).resolves.toBeUndefined()
    expect(fresh.service.readOAuthCredential(provider.id)).toBe(VALID_OAUTH_2)
    expect(fresh.notifyChanged).toHaveBeenCalledTimes(1)
  })

  it('R6-02 other instance changes OAuth: stale instance API key save (same/new/clear) and OAuth clear reject; DB stays valid and fresh init is consistent', async () => {
    const h = harness!
    await h.service.initialize()
    const provider = await h.service.addProvider({
      name: 'R6 OAuth',
      baseUrl: 'https://r6-oauth.local',
      apiKey: 'fake-key-initial',
      apiProtocol: 'openai-completions'
    })
    await h.service.saveOAuthCredential(provider.id, VALID_OAUTH_1)
    const other = serviceOn(h.raw, h.codec, { now: 2000 })
    await other.service.initialize()
    other.notifyChanged.mockClear()
    await expect(
      other.service.saveOAuthCredential(provider.id, VALID_OAUTH_2)
    ).resolves.toBeUndefined()
    expect(other.notifyChanged).toHaveBeenCalledTimes(1)

    await expect(h.codec.decrypt(rawProvider(h.raw, provider.id)?.oauth as string)).resolves.toBe(
      VALID_OAUTH_2
    )
    expect(h.service.readOAuthCredential(provider.id)).toBe(VALID_OAUTH_1)
    h.notifyChanged.mockClear()
    await expect(
      h.service.saveApiKeyCredential(provider.id, 'fake-key-initial')
    ).rejects.toBeInstanceOf(ProviderStateConflictError)
    await expect(
      h.service.saveApiKeyCredential(provider.id, 'fake-key-a-new')
    ).rejects.toBeInstanceOf(ProviderStateConflictError)
    await expect(h.service.saveApiKeyCredential(provider.id, '')).rejects.toBeInstanceOf(
      ProviderStateConflictError
    )
    await expect(h.service.clearOAuthCredential(provider.id)).rejects.toBeInstanceOf(
      ProviderStateConflictError
    )
    expect(h.notifyChanged).not.toHaveBeenCalled()

    await expect(h.codec.decrypt(rawProvider(h.raw, provider.id)?.oauth as string)).resolves.toBe(
      VALID_OAUTH_2
    )
    await expect(h.codec.decrypt(rawProvider(h.raw, provider.id)?.apiKey as string)).resolves.toBe(
      'fake-key-initial'
    )
    const stalePort = h.service.credentialPort()
    const staleRow = stalePort.listProviders().find((row) => row.id === provider.id)!
    expect(staleRow.apiKey).toBe('fake-key-initial')
    expect(stalePort.readOAuth(provider.id)).toBe(VALID_OAUTH_1)
    expect(JSON.stringify(staleRow)).not.toContain('fake-access-two')

    const fresh = serviceOn(h.raw, h.codec, { now: 3000 })
    await fresh.service.initialize()
    expect(fresh.service.getById(provider.id)).toMatchObject({
      apiKey: 'fake-key-initial',
      oauthConnected: 1
    })
    expect(fresh.service.credentialPort().readOAuth(provider.id)).toBe(VALID_OAUTH_2)
    fresh.notifyChanged.mockClear()
    await expect(
      fresh.service.saveApiKeyCredential(provider.id, 'fake-key-fresh')
    ).resolves.toBeUndefined()
    expect(fresh.service.getById(provider.id)?.apiKey).toBe('fake-key-fresh')
    expect(fresh.notifyChanged).toHaveBeenCalledTimes(1)
  })
})
