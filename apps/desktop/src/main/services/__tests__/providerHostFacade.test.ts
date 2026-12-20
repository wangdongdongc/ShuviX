/**
 * Desktop ProviderService facade + real v44 SQLite:
 * - seed / CRUD / multi-field / toggle / sort / builtin delete protection / cascade / model capabilities
 * - committed writes survive notify/refresh failures; registry refresh retry stays pending and recovers
 * - 0-row trigger writes reject without snapshot/event changes
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import type { SqliteDatabase, SqliteExecutor, SqliteValue } from '@earendil-works/chord/sqlite'
import { ProviderSqliteRepository, type ProviderSecretCodec } from '@shuvix/app-storage'
import { LiteLLMResolver } from '@shuvix/app-storage'
import { migrations } from '../../dao/migrations'

type Db = Parameters<(typeof migrations)[number]['up']>[0]

const state = vi.hoisted(() => ({
  published: [] as unknown[],
  warns: [] as string[],
  db: null as unknown as DatabaseSync
}))

vi.mock('electron', () => ({
  app: { getPath: () => '/nonexistent/shuvix-unit', isPackaged: false }
}))
vi.mock('../../dao/database', () => ({
  databaseManager: {
    getSharedBusinessExecutor: () => {
      throw new Error('tests inject a repository')
    }
  }
}))
vi.mock('../../utils/crypto', () => ({
  encrypt: (value: string) => (value ? `host-enc:${Buffer.from(value).toString('base64')}` : ''),
  decrypt: (value: string) =>
    value.startsWith('host-enc:')
      ? Buffer.from(value.slice('host-enc:'.length), 'base64').toString()
      : ''
}))
vi.mock('../../utils/appEventBus', () => ({
  appEventBus: {
    publish: (event: unknown) => {
      state.published.push(event)
    }
  }
}))
vi.mock('../litellmService', () => ({
  litellmService: { isReady: () => false, getModelCapabilities: () => undefined }
}))
vi.mock('../../logger', () => ({
  createLogger: () => ({
    info: vi.fn(),
    warn: (line: string) => state.warns.push(line),
    error: vi.fn(),
    debug: vi.fn()
  })
}))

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
    plaintext ? `host-enc:${Buffer.from(plaintext).toString('base64')}` : '',
  decrypt: (ciphertext) =>
    ciphertext.startsWith('host-enc:')
      ? Buffer.from(ciphertext.slice('host-enc:'.length), 'base64').toString()
      : undefined
}

const UUID_V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

interface MakeOptions {
  notifyChanged?: () => void
  refreshRegistry?: () => Promise<void> | void
  onDiagnostic?: (event: { operation: string; providerId?: string; message: string }) => void
  resolver?: LiteLLMResolver
}

interface ServiceHarness {
  service: ProviderService
  notifyChanged: ReturnType<typeof vi.fn>
  refreshRegistry: ReturnType<typeof vi.fn>
  onDiagnostic: ReturnType<typeof vi.fn>
  now: () => number
  setNow: (value: number) => void
}

function makeService(options: MakeOptions = {}): ServiceHarness {
  let clock = 1000
  const notifyChanged = vi.fn(
    options.notifyChanged ?? (() => state.published.push({ type: 'providers.changed' }))
  )
  const refreshRegistry = vi.fn(options.refreshRegistry ?? (() => undefined))
  const onDiagnostic = vi.fn(options.onDiagnostic ?? (() => undefined))
  const service = new ProviderService({
    repository: new ProviderSqliteRepository(new NodeSqliteDb(state.db)),
    codec,
    now: () => clock,
    notifyChanged,
    refreshRegistry,
    onDiagnostic,
    capabilityResolver: options.resolver ?? null,
    getBuiltinModels: () => [],
    modelsAuth: { getAuth: async () => undefined }
  })
  return {
    service,
    notifyChanged,
    refreshRegistry,
    onDiagnostic,
    now: () => clock,
    setNow: (value: number) => {
      clock = value
    }
  }
}

function providerRow(id: string): Record<string, unknown> | undefined {
  return state.db.prepare('SELECT * FROM providers WHERE id = ?').get(id) as
    | Record<string, unknown>
    | undefined
}

function modelRows(providerId: string): Array<Record<string, unknown>> {
  return state.db
    .prepare('SELECT * FROM provider_models WHERE providerId = ? ORDER BY sortOrder, id')
    .all(providerId) as Array<Record<string, unknown>>
}

beforeEach(() => {
  state.db = new DatabaseSync(':memory:')
  for (const migration of migrations) migration.up(state.db as unknown as Db)
  state.published.length = 0
  state.warns.length = 0
})

afterEach(() => {
  if (state.db.isOpen) state.db.close()
  vi.restoreAllMocks()
})

describe('desktop ProviderService facade · real v44 tables', () => {
  it('initializes seed rows, reads snapshot, and writes CRUD/models/capabilities through the shared service', async () => {
    const resolver = new LiteLLMResolver()
    resolver.loadRaw(
      JSON.stringify({
        'acme/fill-model': { mode: 'chat', supports_vision: true, max_input_tokens: 4096 }
      })
    )
    const h = makeService({ resolver })
    await h.service.initialize()
    const seeded = h.service.listAll()
    expect(seeded.find((p) => p.name === 'openai')).toMatchObject({
      id: 'openai',
      isBuiltin: 1,
      isEnabled: 0
    })
    expect(providerRow('openai')).toBeDefined()

    h.setNow(2000)
    const added = await h.service.addCustomProvider({
      name: 'acme',
      displayName: 'Acme',
      baseUrl: 'https://acme.local/v1/',
      apiKey: 'fake-host-key',
      apiProtocol: 'openai-completions'
    })
    expect(added.id).toMatch(UUID_V7)
    expect(added).toMatchObject({
      name: 'acme',
      displayName: 'Acme',
      baseUrl: 'https://acme.local/v1',
      apiKey: 'fake-host-key',
      isBuiltin: 0,
      isEnabled: 1,
      createdAt: 2000,
      updatedAt: 2000
    })
    expect(providerRow(added.id)?.apiKey).not.toBe('fake-host-key')
    expect(
      state.db.prepare('SELECT apiKey FROM providers WHERE id = ?').get(added.id)
    ).toMatchObject({
      apiKey: expect.stringMatching(/^host-enc:/)
    })

    h.setNow(3000)
    await expect(
      h.service.updateConfig(added.id, {
        name: 'acme-renamed',
        apiKey: 'fake-host-key-2',
        baseUrl: 'https://acme2.local',
        metadata: '{"customHeaders":{"X-Test":"1"}}'
      })
    ).resolves.toEqual({ success: true, changed: true })
    expect(h.service.getById(added.id)).toMatchObject({
      name: 'acme-renamed',
      apiKey: 'fake-host-key-2',
      baseUrl: 'https://acme2.local',
      metadata: '{"customHeaders":{"X-Test":"1"}}',
      updatedAt: 3000
    })
    expect(await h.service.toggleEnabled(added.id, false)).toEqual({ success: true, changed: true })
    expect(h.service.getById(added.id)?.isEnabled).toBe(0)
    expect(h.service.listEnabled().some((p) => p.id === added.id)).toBe(false)

    expect(await h.service.addModel(added.id, 'fill-model')).toEqual({
      success: true,
      changed: true
    })
    expect(await h.service.addModel(added.id, 'empty-model')).toEqual({
      success: true,
      changed: true
    })
    const models = h.service.listModels(added.id)
    expect(models.find((m) => m.modelId === 'fill-model')).toMatchObject({
      capabilities: JSON.stringify({ vision: true, maxInputTokens: 4096 }),
      isEnabled: 1
    })
    expect(models.find((m) => m.modelId === 'empty-model')).toMatchObject({
      capabilities: '{}'
    })
    await expect(h.service.patchCapabilities(models[0].id, { reasoning: true })).resolves.toBe(true)
    expect(
      h.service.listModels(added.id).find((m) => m.id === models[0].id)?.capabilities
    ).toContain('"reasoning":true')

    // Builtin cannot be deleted; custom deletion cascades its models.
    expect(await h.service.deleteProvider('openai')).toBe(false)
    expect(await h.service.deleteProvider(added.id)).toBe(true)
    expect(providerRow(added.id)).toBeUndefined()
    expect(modelRows(added.id)).toEqual([])
    expect(h.service.getById('openai')).toBeDefined()
  })

  it('committed writes still succeed when notify or registry refresh fails; diagnostics stay safe and retry clears pending refresh', async () => {
    let failNotify = false
    let failRefresh = false
    const h = makeService({
      notifyChanged: () => {
        if (failNotify) throw new Error('subscriber exploded fake-notify-secret')
        state.published.push({ type: 'providers.changed' })
      },
      refreshRegistry: async () => {
        if (failRefresh) throw new Error('registry unavailable fake-refresh-secret')
      }
    })
    await h.service.initialize()
    const added = await h.service.addCustomProvider({
      name: 'Side Effect Host',
      baseUrl: 'https://side.local',
      apiKey: 'fake-side-key',
      apiProtocol: 'openai-completions'
    })
    await h.service.addModel(added.id, 'side-model')
    h.notifyChanged.mockClear()
    h.refreshRegistry.mockClear()
    h.onDiagnostic.mockClear()

    failNotify = true
    failRefresh = true
    await expect(
      h.service.updateConfig(added.id, { name: 'Side Effect Renamed', apiKey: 'fake-side-key-2' })
    ).resolves.toEqual({ success: true, changed: true })
    expect(h.service.getById(added.id)).toMatchObject({
      name: 'Side Effect Renamed',
      apiKey: 'fake-side-key-2'
    })
    expect(providerRow(added.id)?.name).toBe('Side Effect Renamed')
    expect(h.service.shared.hasPendingSideEffects()).toBe(true)
    const diagnostics = h.onDiagnostic.mock.calls.map(([event]) => JSON.stringify(event))
    expect(diagnostics.length).toBeGreaterThanOrEqual(2)
    for (const line of diagnostics) {
      expect(line).not.toContain('fake-notify-secret')
      expect(line).not.toContain('fake-refresh-secret')
    }
    expect(h.service.listAll().find((p) => p.id === added.id)?.apiKey).toBe('fake-side-key-2')

    failRefresh = false
    await expect(h.service.shared.retryPendingSideEffects()).resolves.toBeUndefined()
    expect(h.service.shared.hasPendingSideEffects()).toBe(false)
    failNotify = false
    expect(await h.service.toggleEnabled(added.id, false)).toEqual({ success: true, changed: true })
  })

  it('0-row writes reject with no snapshot/event change through the desktop facade', async () => {
    const h = makeService()
    await h.service.initialize()
    const added = await h.service.addCustomProvider({
      name: 'Trigger Host',
      baseUrl: 'https://trigger.local',
      apiKey: 'fake-trigger-key',
      apiProtocol: 'openai-completions'
    })
    h.notifyChanged.mockClear()
    state.db.exec(
      `CREATE TRIGGER ignore_provider_update BEFORE UPDATE ON providers WHEN OLD.id = '${added.id}' BEGIN SELECT RAISE(IGNORE); END`
    )
    await expect(
      h.service.updateConfig(added.id, { name: 'Blocked Rename', apiKey: 'fake-new-key' })
    ).rejects.toMatchObject({ name: 'ProviderWriteNotAppliedError' })
    expect(h.service.getById(added.id)).toMatchObject({
      name: 'Trigger Host',
      apiKey: 'fake-trigger-key'
    })
    expect(providerRow(added.id)?.name).toBe('Trigger Host')
    expect(h.notifyChanged).not.toHaveBeenCalled()
  })
})
