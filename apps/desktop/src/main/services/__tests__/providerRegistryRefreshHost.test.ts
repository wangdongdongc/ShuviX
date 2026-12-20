/**
 * D3 production singleton: ProviderService confirmed write drives the one registry refresh
 * side effect (not the old appEventBus subscription); refresh failure stays committed, exposes
 * safe diagnostics and pending state, retry recovers without a second write or event.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import type { SqliteDatabase, SqliteExecutor, SqliteValue } from '@earendil-works/chord/sqlite'
import { migrations } from '../../dao/migrations'

type Db = Parameters<(typeof migrations)[number]['up']>[0]

const state = vi.hoisted(() => ({
  db: null as unknown as DatabaseSync,
  executor: null as unknown as SqliteDatabase,
  logs: [] as string[]
}))

vi.mock('electron', () => ({
  app: { getPath: () => '/nonexistent/shuvix-unit', isPackaged: false }
}))
vi.mock('../../dao/database', () => ({
  databaseManager: {
    getSharedBusinessExecutor: () => state.executor
  }
}))
vi.mock('../../utils/crypto', () => ({
  encrypt: (value: string) => (value ? `d3-enc:${Buffer.from(value).toString('base64')}` : ''),
  decrypt: (value: string) =>
    value.startsWith('d3-enc:')
      ? Buffer.from(value.slice('d3-enc:'.length), 'base64').toString()
      : '',
  decryptOrEmpty: (value: string) =>
    value.startsWith('d3-enc:')
      ? Buffer.from(value.slice('d3-enc:'.length), 'base64').toString()
      : ''
}))
vi.mock('../../logger', () => ({
  createLogger: () => ({
    info: vi.fn(),
    warn: (line: string) => state.logs.push(String(line)),
    error: (line: string) => state.logs.push(String(line)),
    debug: vi.fn()
  })
}))
vi.mock('../litellmService', () => ({
  litellmService: { isReady: () => false, getModelCapabilities: () => null }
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

interface Host {
  providerService: typeof import('../providerService').providerService
  registry: ReturnType<typeof import('../models').getModelRegistry>
  appEventBus: typeof import('../../utils/appEventBus').appEventBus
  resetModelRegistry: typeof import('../models').resetModelRegistry
}

async function setupHost(): Promise<Host> {
  vi.resetModules()
  state.db = new DatabaseSync(':memory:')
  for (const migration of migrations) migration.up(state.db as unknown as Db)
  state.executor = new NodeSqliteDb(state.db)
  state.logs.length = 0
  const { seedBuiltinProviders } = await import('@shuvix/app-storage')
  await seedBuiltinProviders(state.executor)
  const { providerService } = await import('../providerService')
  await providerService.initialize()
  const models = await import('../models')
  const registry = models.getModelRegistry()
  const { appEventBus } = await import('../../utils/appEventBus')
  return { providerService, registry, appEventBus, resetModelRegistry: models.resetModelRegistry }
}

function providerCount(): number {
  return Number((state.db.prepare('SELECT COUNT(*) AS n FROM providers').get() as { n: number }).n)
}

beforeEach(() => {
  vi.clearAllMocks()
})

afterEach(() => {
  if (state.db?.isOpen) state.db.close()
  vi.restoreAllMocks()
})

describe('D3 production registry refresh / compensation', () => {
  it('write commits with one event and pending refresh on failure; retry clears pending, refreshes registry, no second event/write', async () => {
    const { providerService, registry, appEventBus, resetModelRegistry } = await setupHost()
    const events: unknown[] = []
    const unsubscribe = appEventBus.subscribe((event) => events.push(event))
    const originalPort = providerService.shared.credentialPort.bind(providerService.shared)
    let failNextPort = true
    vi.spyOn(providerService.shared, 'credentialPort').mockImplementation(() => {
      if (failNextPort) {
        failNextPort = false
        throw new Error('registry port down fake-d3-secret')
      }
      return originalPort()
    })

    const beforeCount = providerCount()
    const added = await providerService.addCustomProvider({
      name: 'D3 Refresh Failure',
      baseUrl: 'https://d3-fail.local/v1',
      apiKey: 'fake-d3-api-key-secret',
      apiProtocol: 'openai-completions'
    })
    expect(providerCount()).toBe(beforeCount + 1)
    expect(providerService.getById(added.id)).toMatchObject({ name: 'D3 Refresh Failure' })
    expect(providerService.hasPendingSideEffects()).toBe(true)
    expect(
      events.filter((event) => (event as { type?: string }).type === 'providers.changed')
    ).toHaveLength(1)
    expect(registry.models.getProviders().some((p) => p.id === added.id)).toBe(false)
    const logs = state.logs.join('\n')
    expect(logs).toContain('refresh-registry')
    expect(logs).not.toContain('fake-d3-secret')
    expect(logs).not.toContain('fake-d3-api-key-secret')

    await expect(providerService.retryPendingSideEffects()).resolves.toBeUndefined()
    expect(providerService.hasPendingSideEffects()).toBe(false)
    expect(registry.models.getProviders().some((p) => p.id === added.id)).toBe(true)
    expect(providerCount()).toBe(beforeCount + 1)
    expect(
      events.filter((event) => (event as { type?: string }).type === 'providers.changed')
    ).toHaveLength(1)
    await providerService.retryPendingSideEffects()
    expect(
      events.filter((event) => (event as { type?: string }).type === 'providers.changed')
    ).toHaveLength(1)
    unsubscribe()
    resetModelRegistry()
  })

  it('production provider read getter triggers pending retry without manual call; no second write or event', async () => {
    const { providerService, registry, appEventBus, resetModelRegistry } = await setupHost()
    const events: unknown[] = []
    const unsubscribe = appEventBus.subscribe((event) => events.push(event))
    const originalPort = providerService.shared.credentialPort.bind(providerService.shared)
    let failNextPort = true
    vi.spyOn(providerService.shared, 'credentialPort').mockImplementation(() => {
      if (failNextPort) {
        failNextPort = false
        throw new Error('registry port down getter-triggered fake-secret')
      }
      return originalPort()
    })
    const refreshSpy = vi.spyOn(registry, 'refresh')
    const beforeCount = providerCount()
    const added = await providerService.addCustomProvider({
      name: 'D3 Getter Retry',
      baseUrl: 'https://d3-getter.local/v1',
      apiKey: 'fake-getter-secret',
      apiProtocol: 'openai-completions'
    })
    expect(providerCount()).toBe(beforeCount + 1)
    expect(providerService.hasPendingSideEffects()).toBe(true)
    expect(
      events.filter((event) => (event as { type?: string }).type === 'providers.changed')
    ).toHaveLength(1)
    expect(registry.models.getProviders().some((p) => p.id === added.id)).toBe(false)
    expect(refreshSpy).toHaveBeenCalledTimes(1)

    // Real production read getter: no manual retryPendingSideEffects call.
    const listed = providerService.listAll()
    expect(listed.some((provider) => provider.id === added.id)).toBe(true)
    await vi.waitFor(() => expect(providerService.hasPendingSideEffects()).toBe(false))
    expect(registry.models.getProviders().some((p) => p.id === added.id)).toBe(true)
    expect(refreshSpy).toHaveBeenCalledTimes(2)
    expect(providerCount()).toBe(beforeCount + 1)
    expect(
      events.filter((event) => (event as { type?: string }).type === 'providers.changed')
    ).toHaveLength(1)

    providerService.getById(added.id)
    providerService.listEnabled()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(refreshSpy).toHaveBeenCalledTimes(2)
    expect(providerCount()).toBe(beforeCount + 1)
    expect(
      events.filter((event) => (event as { type?: string }).type === 'providers.changed')
    ).toHaveLength(1)
    unsubscribe()
    resetModelRegistry()
  })

  it('a normal confirmed write triggers exactly one registry refresh (no legacy bus subscription double refresh)', async () => {
    const { providerService, appEventBus, resetModelRegistry } = await setupHost()
    const events: unknown[] = []
    const unsubscribe = appEventBus.subscribe((event) => events.push(event))
    const realPort = providerService.shared.credentialPort()
    let listProvidersCalls = 0
    const countingPort = {
      ...realPort,
      listProviders: () => {
        listProvidersCalls += 1
        return realPort.listProviders()
      }
    }
    vi.spyOn(providerService.shared, 'credentialPort').mockReturnValue(countingPort)

    await providerService.addCustomProvider({
      name: 'D3 Single Refresh',
      baseUrl: 'https://d3-single.local/v1',
      apiKey: 'fake-d3-single-key',
      apiProtocol: 'openai-completions'
    })
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(listProvidersCalls).toBe(1)
    expect(
      events.filter((event) => (event as { type?: string }).type === 'providers.changed')
    ).toHaveLength(1)
    expect(providerService.hasPendingSideEffects()).toBe(false)
    unsubscribe()
    resetModelRegistry()
  })
})
