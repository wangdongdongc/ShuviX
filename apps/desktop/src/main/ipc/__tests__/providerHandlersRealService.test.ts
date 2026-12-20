/**
 * Real provider IPC handlers + real desktop ProviderService singleton backed by shared v44 SQLite
 * and the shared ProviderService implementation. Electron/ipcMain are the only transport stand-ins.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import type { SqliteDatabase, SqliteExecutor, SqliteValue } from '@earendil-works/chord/sqlite'
import { seedBuiltinProviders } from '@shuvix/app-storage'
import { migrations } from '../../dao/migrations'

type Db = Parameters<(typeof migrations)[number]['up']>[0]
type Handler = (event: unknown, ...args: unknown[]) => unknown

const state = vi.hoisted(() => ({
  handlers: new Map<string, Handler>(),
  db: null as unknown as DatabaseSync,
  executor: null as unknown as SqliteDatabase,
  published: [] as unknown[],
  logs: [] as string[],
  failPublish: false
}))

vi.mock('electron', () => ({
  app: { getPath: () => '/nonexistent/shuvix-unit', isPackaged: false },
  ipcMain: {
    handle: (channel: string, handler: Handler) => {
      state.handlers.set(channel, handler)
    },
    on: vi.fn()
  },
  BrowserWindow: { fromWebContents: () => null, getAllWindows: () => [] },
  webContents: { fromId: () => undefined }
}))
vi.mock('../../dao/database', () => {
  class BaseDao {
    protected get db(): DatabaseSync {
      return state.db
    }
    protected stmt(sql: string): ReturnType<DatabaseSync['prepare']> {
      return state.db.prepare(sql)
    }
  }
  return {
    BaseDao,
    databaseManager: {
      getSharedBusinessExecutor: () => state.executor
    }
  }
})
vi.mock('../../utils/crypto', () => ({
  encrypt: (value: string) => (value ? `ipc-enc:${Buffer.from(value).toString('base64')}` : ''),
  decrypt: (value: string) =>
    value.startsWith('ipc-enc:')
      ? Buffer.from(value.slice('ipc-enc:'.length), 'base64').toString()
      : '',
  decryptOrEmpty: (value: string) =>
    value.startsWith('ipc-enc:')
      ? Buffer.from(value.slice('ipc-enc:'.length), 'base64').toString()
      : ''
}))
vi.mock('../../utils/appEventBus', () => ({
  appEventBus: {
    publish: (event: unknown) => {
      if (state.failPublish) throw new Error('event subscriber exploded fake-ipc-secret')
      state.published.push(event)
    }
  }
}))
vi.mock('../../services/litellmService', () => ({
  litellmService: { isReady: () => false, getModelCapabilities: () => undefined }
}))
vi.mock('../../logger', () => ({
  createLogger: () => ({
    info: vi.fn(),
    warn: (line: string) => state.logs.push(String(line)),
    error: (line: string) => state.logs.push(String(line)),
    debug: vi.fn()
  })
}))
vi.mock('../../services/providerOAuthService', () => ({
  providerOAuthService: {
    status: vi.fn(),
    login: vi.fn(),
    answerPrompt: vi.fn(),
    cancelLogin: vi.fn(),
    logout: vi.fn()
  }
}))
vi.mock('../../services/commandClassifier', () => ({
  commandClassifier: { listModels: vi.fn(() => []), classify: vi.fn(async () => null) }
}))
vi.mock('../../services/externalOpen', () => ({
  routeExternalUrl: vi.fn(async () => true)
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
    return this.raw.prepare(sql).all(...(params as SqliteValue[])) as T[]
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
  providerService: typeof import('../../services/providerService').providerService
  providerDao: typeof import('../../dao/providerDao').providerDao
}> {
  vi.resetModules()
  state.handlers.clear()
  state.db = new DatabaseSync(':memory:')
  for (const migration of migrations) migration.up(state.db as unknown as Db)
  state.executor = new NodeSqliteDb(state.db)
  state.published.length = 0
  state.logs.length = 0
  state.failPublish = false
  const { providerService } = await import('../../services/providerService')
  await seedBuiltinProviders(state.executor)
  await providerService.initialize()
  const { providerDao } = await import('../../dao/providerDao')
  const { attachIpcAdapter } = await import('../ipcAdapter')
  const { registerProviderHandlers } = await import('../providerHandlers')
  attachIpcAdapter()
  registerProviderHandlers()
  return { providerService, providerDao }
}

function invoke(channel: string, ...args: unknown[]): unknown {
  const handler = state.handlers.get(channel)
  if (!handler) throw new Error(`no handler for ${channel}`)
  const sender = {
    id: 1,
    isDestroyed: () => false,
    send: () => undefined,
    once: () => undefined,
    removeListener: () => undefined
  }
  return handler({ sender }, ...args)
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
  vi.clearAllMocks()
})

afterEach(() => {
  if (state.db?.isOpen) state.db.close()
  vi.restoreAllMocks()
})

describe('provider IPC handlers · real ProviderService + SQLite + ProviderDao', () => {
  it('reads/writes provider and model IPC over real tables; unknown IDs and failures are explicit; errors hide secrets', async () => {
    const { providerService, providerDao } = await setupHost()
    const all = (await invoke('provider:listAll')) as Array<{ id: string; name: string }>
    expect(all.some((p) => p.name === 'openai')).toBe(true)
    expect(await invoke('provider:listEnabled')).toEqual([])
    expect(await invoke('provider:getById', 'openai')).toMatchObject({ id: 'openai', isBuiltin: 1 })
    expect(await invoke('provider:listModels', 'openai')).toEqual([])
    expect(await invoke('provider:listAvailableModels')).toEqual([])

    const added = (await invoke('provider:add', {
      name: 'IPC Custom',
      displayName: 'IPC Display',
      baseUrl: 'https://ipc.local/v1/',
      apiKey: 'fake-ipc-key-sentinel',
      apiProtocol: 'openai-completions',
      metadata: '{"x":1}'
    })) as { id: string; name: string; baseUrl: string }
    expect(added.name).toBe('IPC Custom')
    expect(added.baseUrl).toBe('https://ipc.local/v1')
    expect(providerRow(added.id)?.apiKey).toMatch(/^ipc-enc:/)
    expect(state.logs.join('\n')).not.toContain('fake-ipc-key-sentinel')

    await expect(
      invoke('provider:updateConfig', {
        id: added.id,
        name: 'IPC Renamed',
        apiKey: 'fake-ipc-key-2',
        baseUrl: 'https://ipc2.local'
      })
    ).resolves.toEqual({ success: true })
    expect(providerService.getById(added.id)).toMatchObject({
      name: 'IPC Renamed',
      apiKey: 'fake-ipc-key-2',
      baseUrl: 'https://ipc2.local'
    })
    await expect(
      invoke('provider:toggleEnabled', { id: added.id, isEnabled: false })
    ).resolves.toEqual({ success: true })
    expect(await invoke('provider:listEnabled')).toEqual([])
    await expect(
      invoke('provider:toggleEnabled', { id: added.id, isEnabled: true })
    ).resolves.toEqual({ success: true })
    expect(
      ((await invoke('provider:listEnabled')) as Array<{ id: string }>).some(
        (p) => p.id === added.id
      )
    ).toBe(true)

    await expect(
      invoke('provider:addModel', { providerId: added.id, modelId: 'ipc-model' })
    ).resolves.toEqual({ success: true })
    const models = (await invoke('provider:listModels', added.id)) as Array<{
      id: string
      modelId: string
    }>
    expect(models.map((m) => m.modelId)).toEqual(['ipc-model'])
    expect(await invoke('provider:listAvailableModels')).toEqual([
      expect.objectContaining({ modelId: 'ipc-model', providerName: 'IPC Display' })
    ])
    await expect(
      invoke('provider:updateModelCapabilities', {
        id: models[0].id,
        capabilities: { vision: true }
      })
    ).resolves.toEqual({ success: true })
    expect(JSON.parse(String(modelRows(added.id)[0]?.capabilities))).toEqual({ vision: true })
    await expect(
      invoke('provider:toggleModelEnabled', { id: models[0].id, isEnabled: false })
    ).resolves.toEqual({ success: true })
    expect(await invoke('provider:listAvailableModels')).toEqual([])
    await expect(invoke('provider:deleteModel', models[0].id)).resolves.toEqual({ success: true })
    expect(modelRows(added.id)).toEqual([])

    // Builtin cannot be deleted; its model remains and no fake success is returned.
    await expect(
      invoke('provider:addModel', { providerId: 'openai', modelId: 'builtin-ipc-model' })
    ).resolves.toEqual({ success: true })
    await expect(invoke('provider:delete', { id: 'openai' })).resolves.toEqual({ success: false })
    expect(await invoke('provider:listModels', 'openai')).toHaveLength(1)
    await expect(invoke('provider:delete', { id: added.id })).resolves.toEqual({ success: true })
    expect(providerRow(added.id)).toBeUndefined()

    // Unknown IDs return explicit failure/undefined without throwing or writing.
    await expect(
      invoke('provider:updateConfig', { id: 'missing', name: 'X', apiKey: 'fake-missing-key' })
    ).resolves.toEqual({ success: false })
    await expect(
      invoke('provider:toggleEnabled', { id: 'missing', isEnabled: true })
    ).resolves.toEqual({ success: false })
    await expect(invoke('provider:delete', { id: 'missing' })).resolves.toEqual({ success: false })
    await expect(
      invoke('provider:addModel', { providerId: 'missing', modelId: 'm' })
    ).resolves.toEqual({ success: false })
    await expect(invoke('provider:deleteModel', 'missing')).resolves.toEqual({ success: false })
    await expect(
      invoke('provider:updateModelCapabilities', { id: 'missing', capabilities: { vision: true } })
    ).resolves.toEqual({ success: false })

    // Invalid protocol rejection is safe and does not echo the request secret.
    const secret = 'fake-invalid-secret-sentinel'
    const protocolTarget = (await invoke('provider:add', {
      name: 'Protocol Target',
      baseUrl: 'https://protocol.local',
      apiKey: 'fake-protocol-key',
      apiProtocol: 'openai-completions'
    })) as { id: string }
    await expect(
      invoke('provider:updateConfig', {
        id: protocolTarget.id,
        apiProtocol: 'not-a-protocol',
        apiKey: secret
      })
    ).rejects.toThrow(/apiProtocol is not supported/)
    expect(providerService.getById(protocolTarget.id)?.apiKey).toBe('fake-protocol-key')
    let rejected: unknown
    try {
      await invoke('provider:add', {
        name: 'Invalid Protocol',
        baseUrl: 'https://invalid.local',
        apiKey: secret,
        apiProtocol: 'not-a-protocol'
      })
    } catch (error) {
      rejected = error
    }
    expect(rejected).toBeInstanceOf(Error)
    expect(String((rejected as Error).message)).not.toContain(secret)
    expect(providerService.listAll().some((p) => p.name === 'Invalid Protocol')).toBe(false)

    // ProviderDao reads the same committed shared snapshot; it exposes no write surface.
    expect(providerDao.findAll()).toEqual(providerService.listAll())
    expect(providerDao.findEnabled()).toEqual(providerService.listEnabled())
    expect(providerDao.findById('openai')).toEqual(providerService.getById('openai'))
    expect(providerDao.pick('openai', ['id', 'name'])).toEqual(
      expect.objectContaining({ id: 'openai', name: 'openai' })
    )
    expect(providerDao.findModelsByProvider('openai')).toEqual(providerService.listModels('openai'))
    expect(providerDao.findAllEnabledModels()).toEqual(providerService.listAvailableModels())
    expect(providerDao.findAllModels()).toEqual(
      providerService
        .listAll()
        .flatMap((p) => providerService.listModels(p.id))
        .sort((a, b) => a.sortOrder - b.sortOrder || a.id.localeCompare(b.id))
    )
    for (const method of ['addCustomProvider', 'updateConfig', 'deleteProvider', 'addModel']) {
      expect(Object.prototype.hasOwnProperty.call(providerDao, method)).toBe(false)
    }
  })

  it('committed provider writes still succeed when providers.changed publish throws; diagnostics hide secrets', async () => {
    const { providerService } = await setupHost()
    state.published.length = 0
    state.logs.length = 0
    state.failPublish = true
    await expect(
      invoke('provider:add', {
        name: 'Publish Failure',
        displayName: 'Publish Failure',
        baseUrl: 'https://publish-fail.local',
        apiKey: 'fake-publish-key-secret',
        apiProtocol: 'openai-completions'
      })
    ).resolves.toMatchObject({ name: 'Publish Failure' })
    const added = providerService.listAll().find((p) => p.name === 'Publish Failure')!
    expect(added).toBeDefined()
    expect(providerRow(added.id)?.name).toBe('Publish Failure')
    expect(state.logs.join('\n')).not.toContain('fake-publish-key-secret')
    expect(state.logs.join('\n')).not.toContain('fake-ipc-secret')
    expect(state.published).toEqual([])

    state.failPublish = false
    await expect(
      invoke('provider:updateConfig', { id: added.id, name: 'Publish Recovered' })
    ).resolves.toEqual({ success: true })
    expect(state.published).toEqual([{ type: 'providers.changed' }])
    expect(providerService.getById(added.id)?.name).toBe('Publish Recovered')
  })
})
