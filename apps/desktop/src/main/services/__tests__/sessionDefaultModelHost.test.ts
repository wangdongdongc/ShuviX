/**
 * D2 desktop default-model shared path + single startup seed:
 * - sessionService.newSessionDefaults / resolveRunConfig / initAgent use shared
 *   resolveDefaultModelSelection semantics (valid configured pair, missing/disabled provider/model
 *   → empty, no fallback to first item); explicit session/profile model wins; locked disabled
 *   model still uses the lock.
 * - seedBuiltinProviders inserts once in one shared transaction; desktop production-style
 *   ProviderService({ seedBuiltins: false }) does not seed again.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import type { SqliteDatabase, SqliteExecutor, SqliteValue } from '@earendil-works/chord/sqlite'
import { BUILTIN_PROVIDERS } from '@shuvix/chat-protocol/providerCatalog'
import {
  ProviderSqliteRepository,
  seedBuiltinProviders,
  type ProviderSecretCodec
} from '@shuvix/app-storage'
import { migrations } from '../../dao/migrations'
import { fakeHost, lockRecord, resetFakeHost } from './support/fakeSessionHost'

type Db = Parameters<(typeof migrations)[number]['up']>[0]

const mocks = vi.hoisted(() => ({
  daoPick: vi.fn<(id: string, cols: string[]) => unknown>(),
  daoPickSettings: vi.fn<(id: string, keys: string[]) => unknown>(),
  daoUpdateSettings: vi.fn(),
  readSessionRunConfig: vi.fn(),
  findModelsByProvider: vi.fn<(providerId: string) => unknown[]>(),
  findEnabled: vi.fn<() => unknown[]>(),
  findEnabledModels: vi.fn<(providerId: string) => unknown[]>(),
  findByKey: vi.fn<(key: string) => string | undefined>(),
  projectPick: vi.fn(),
  getProfile: vi.fn<(name: string) => unknown>(),
  resolveProfileModelSpec: vi.fn<(spec: string) => unknown>(),
  credentialRows: [] as Array<Record<string, unknown>>,
  getAuth: vi.fn()
}))

vi.mock('../../dao/sessionDao', () => ({
  sessionDao: {
    pick: mocks.daoPick,
    pickSettings: mocks.daoPickSettings,
    updateSettings: mocks.daoUpdateSettings,
    insert: vi.fn(),
    deleteById: vi.fn(),
    findChildren: vi.fn(() => []),
    updateProjectId: vi.fn(),
    updateTitle: vi.fn()
  }
}))
vi.mock('../../dao/sessionDayPromptDao', () => ({
  sessionDayPromptDao: { deleteBySessionId: vi.fn() }
}))
vi.mock('../../dao/httpLogDao', () => ({ httpLogDao: { deleteBySessionId: vi.fn() } }))
vi.mock('../../dao/providerDao', () => ({
  providerDao: {
    findModelsByProvider: mocks.findModelsByProvider,
    findEnabled: mocks.findEnabled,
    findEnabledModels: mocks.findEnabledModels
  }
}))
vi.mock('../../dao/projectDao', () => ({ projectDao: { pick: mocks.projectPick } }))
vi.mock('../../dao/settingsDao', () => ({ settingsDao: { findByKey: mocks.findByKey } }))
vi.mock('../messageService', () => ({ messageService: { clear: vi.fn() } }))
vi.mock('../sessionStorage', () => ({
  isDurableSession: () => true,
  readSessionRunConfig: mocks.readSessionRunConfig,
  recordSessionModel: vi.fn(),
  recordSessionThinkingLevel: vi.fn()
}))
vi.mock('../../i18n', () => ({ t: (key: string) => key }))
vi.mock('../../utils/paths', () => ({
  getTempWorkspace: (sid: string) => `/nonexistent/shuvix-unit/tmp/${sid}`,
  getToolsBase: () => '/nonexistent/shuvix-unit/tools',
  getToolResultsBase: () => '/nonexistent/shuvix-unit/tool-results',
  getUserConfigDir: () => '/nonexistent/shuvix-unit/config'
}))
vi.mock('../mcpService', () => ({ mcpService: { closeSession: vi.fn() } }))
vi.mock('../toolAggregator', () => ({
  filterAvailableTools: vi.fn((tools: string[]) => tools)
}))
vi.mock('../acl', () => ({ sessionAcl: { initialize: vi.fn(), deleteSession: vi.fn() } }))
vi.mock('../agentService', () => ({ agentService: { getProfile: mocks.getProfile } }))
vi.mock('../sessionHost', async () =>
  (await import('./support/fakeSessionHost')).sessionHostModuleMock()
)
vi.mock('../agentSession', async () =>
  (await import('./support/fakeSessionHost')).agentSessionModuleMock()
)
vi.mock('../bgTaskService', () => ({ killBySession: vi.fn(), setBgTaskNotifier: vi.fn() }))
vi.mock('../../agents/agentHost', () => ({
  resolveProfileModelSpec: mocks.resolveProfileModelSpec
}))
vi.mock('../../utils/sessionConfigBroadcast', () => ({
  broadcastSessionConfigChanged: vi.fn(),
  broadcastSessionListChanged: vi.fn(),
  broadcastSessionTitleChanged: vi.fn()
}))
vi.mock('../../frontend/core/ChatFrontendRegistry', () => ({
  chatFrontendRegistry: { broadcast: vi.fn() }
}))
vi.mock('../userInputBroker', () => ({ registerUserInputParticipant: vi.fn() }))
vi.mock('../../logger', () => ({
  createLogger: () => ({ info: () => {}, warn: () => {}, error: () => {}, debug: () => {} })
}))
vi.mock('../models', () => ({
  getModelRegistry: () => ({
    models: { getAuth: mocks.getAuth }
  }),
  providerCredentialPort: {
    listProviders: () => mocks.credentialRows,
    listModels: () => [],
    readOAuth: () => undefined,
    saveOAuth: vi.fn(),
    clearOAuth: vi.fn()
  }
}))
vi.mock('../../dao/database', () => ({
  BaseDao: class {},
  databaseManager: {
    getSharedBusinessExecutor: () => {
      throw new Error('tests inject SQLite repository')
    }
  }
}))
vi.mock('../../utils/crypto', () => ({
  encrypt: (value: string) => value,
  decrypt: (value: string) => value,
  decryptOrEmpty: (value: string) => value
}))
vi.mock('../litellmService', () => ({
  litellmService: { isReady: () => false, getModelCapabilities: () => null }
}))

import { ProviderService as DesktopProviderService } from '../providerService'

let sessionService: (typeof import('../sessionService'))['sessionService']

beforeAll(async () => {
  ;({ sessionService } = await import('../sessionService'))
})

const SID = 'd2-session'

function tree(written: { provider?: string; model?: string; thinkingLevel?: string }): void {
  mocks.readSessionRunConfig.mockResolvedValue({
    provider: null,
    model: null,
    thinkingLevel: null,
    ...written
  })
}

function catalog(providerId: string, modelId: string, capabilities: object): void {
  mocks.findModelsByProvider.mockImplementation((p) =>
    p === providerId ? [{ modelId, capabilities: JSON.stringify(capabilities) }] : []
  )
}

function settingsTable(values: Record<string, string>): void {
  mocks.findByKey.mockImplementation((key) => values[key])
}

beforeEach(() => {
  for (const fn of Object.values(mocks)) {
    if (typeof fn === 'function' && 'mockReset' in fn) (fn as { mockReset(): void }).mockReset()
  }
  resetFakeHost()
  mocks.credentialRows = []
  const settings = { enabledTools: [] }
  mocks.daoPick.mockReturnValue({ projectId: null, parentId: null, settings })
  mocks.daoPickSettings.mockReturnValue(settings)
  tree({})
  mocks.findModelsByProvider.mockReturnValue([])
  mocks.findEnabled.mockReturnValue([])
  mocks.findEnabledModels.mockReturnValue([])
  mocks.findByKey.mockReturnValue(undefined)
  mocks.projectPick.mockReturnValue(undefined)
  mocks.getProfile.mockReturnValue(undefined)
  mocks.resolveProfileModelSpec.mockReturnValue(null)
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('D2 default model shared path', () => {
  it('uses configured provider/model when valid; explicit session or profile model takes precedence', async () => {
    settingsTable({
      'general.defaultProvider': 'p-default',
      'general.defaultModel': 'm-default',
      'general.defaultThinkingLevel': 'high'
    })
    mocks.findEnabled.mockReturnValue([{ id: 'p-default', isEnabled: 1 }])
    mocks.findEnabledModels.mockImplementation((p) =>
      p === 'p-default' ? [{ providerId: 'p-default', modelId: 'm-default', isEnabled: 1 }] : []
    )
    catalog('p-default', 'm-default', { reasoning: true })

    expect(sessionService.newSessionDefaults({ projectId: null })).toEqual({
      provider: 'p-default',
      model: 'm-default',
      capabilities: { reasoning: true },
      modelMetadata: { thinkingLevel: 'high' }
    })
    expect(await sessionService.resolveRunConfig(SID)).toEqual({
      model: { provider: 'p-default', model: 'm-default', capabilities: { reasoning: true } },
      thinkingLevel: 'high'
    })

    // Explicit session model wins even when the configured default is valid elsewhere.
    tree({ provider: 'p-own', model: 'm-own', thinkingLevel: 'low' })
    catalog('p-own', 'm-own', { vision: true })
    expect(await sessionService.resolveRunConfig(SID)).toEqual({
      model: { provider: 'p-own', model: 'm-own', capabilities: { vision: true } },
      thinkingLevel: 'low'
    })

    // Profile-declared model wins for a not-yet-created session.
    tree({})
    mocks.getProfile.mockImplementation((name) =>
      name === 'chat' ? { name, model: 'p-prof/m-prof', thinkingLevel: 'high' } : undefined
    )
    mocks.resolveProfileModelSpec.mockImplementation((spec) =>
      spec === 'p-prof/m-prof'
        ? { provider: 'p-prof', model: 'm-prof', capabilities: { reasoning: true } }
        : null
    )
    catalog('p-prof', 'm-prof', { reasoning: true })
    expect(sessionService.newSessionDefaults({ projectId: null })).toMatchObject({
      provider: 'p-prof',
      model: 'm-prof'
    })
  })

  it('missing or disabled configured provider/model resolves empty and never falls back to the first enabled item', async () => {
    settingsTable({
      'general.defaultProvider': 'p-missing',
      'general.defaultModel': 'm-missing'
    })
    // The first enabled provider/model exists but must never be selected as fallback.
    mocks.findEnabled.mockReturnValue([{ id: 'p-first' }])
    mocks.findEnabledModels.mockImplementation((p) =>
      p === 'p-first' ? [{ modelId: 'm-first' }] : []
    )
    expect(sessionService.newSessionDefaults({ projectId: null })).toMatchObject({
      provider: '',
      model: ''
    })
    expect((await sessionService.resolveRunConfig(SID))?.model).toBeNull()

    // Disabled provider: configured provider absent from enabled providers.
    settingsTable({
      'general.defaultProvider': 'p-disabled',
      'general.defaultModel': 'm-disabled'
    })
    mocks.findEnabled.mockReturnValue([{ id: 'p-first' }])
    expect(sessionService.newSessionDefaults({ projectId: null })).toMatchObject({
      provider: '',
      model: ''
    })

    // Provider enabled but configured model missing/disabled in enabled models.
    settingsTable({
      'general.defaultProvider': 'p-first',
      'general.defaultModel': 'm-disabled'
    })
    mocks.findEnabled.mockReturnValue([{ id: 'p-first' }])
    mocks.findEnabledModels.mockImplementation((p) =>
      p === 'p-first' ? [{ modelId: 'm-enabled' }] : []
    )
    expect(sessionService.newSessionDefaults({ projectId: null })).toMatchObject({
      provider: '',
      model: ''
    })
    expect((await sessionService.resolveRunConfig(SID))?.model).toBeNull()
  })

  it('already locked model still resolves/uses the lock even when provider and model are disabled; default fallback is not used', async () => {
    mocks.getProfile.mockReturnValue(undefined)
    fakeHost.put(SID, {
      lock: lockRecord({
        profileName: 'work',
        model: { provider: 'p-off', modelId: 'm-off' },
        thinkingLevel: 'high'
      }),
      thinkingLevel: 'high'
    })
    mocks.credentialRows = [
      {
        id: 'p-off',
        name: 'Off Provider',
        displayName: '',
        isBuiltin: false,
        isEnabled: false,
        apiKey: 'fake-off-key',
        baseUrl: 'http://off.local/v1',
        apiProtocol: 'openai-completions',
        metadata: '{}'
      }
    ]
    catalog('p-off', 'm-off', { functionCalling: true })
    // Global default points at another provider; locked config must win.
    settingsTable({
      'general.defaultProvider': 'p-default',
      'general.defaultModel': 'm-default'
    })
    mocks.findEnabled.mockReturnValue([{ id: 'p-default' }])
    mocks.findEnabledModels.mockReturnValue([{ modelId: 'm-default' }])

    const init = await sessionService.initAgent(SID)
    expect(init).toMatchObject({
      success: true,
      created: true,
      provider: 'p-off',
      model: 'm-off',
      capabilities: { functionCalling: true },
      modelMetadata: { thinkingLevel: 'high' }
    })
  })
})

class NodeSqliteDb implements SqliteDatabase {
  readonly runSql: string[] = []
  transactions = 0
  constructor(private readonly raw: DatabaseSync) {}
  async exec(sql: string): Promise<void> {
    this.raw.exec(sql)
  }
  async run(sql: string, ...params: SqliteValue[]): Promise<void> {
    this.runSql.push(sql)
    this.raw.prepare(sql).run(...(params as SQLInputValue[]))
  }
  async runCounted(sql: string, ...params: SqliteValue[]): Promise<number> {
    this.runSql.push(sql)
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
    this.transactions += 1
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

describe('D2 startup seed single shared transaction', () => {
  it('seedBuiltinProviders seeds all builtins once in one transaction; desktop ProviderService(seedBuiltins:false) adds no second seed', async () => {
    const raw = new DatabaseSync(':memory:')
    try {
      for (const migration of migrations) migration.up(raw as unknown as Db)
      const executor = new NodeSqliteDb(raw)
      const first = await seedBuiltinProviders(executor)
      expect(first.inserted).toBe(BUILTIN_PROVIDERS.length)
      expect(first.ids).toEqual(BUILTIN_PROVIDERS.map((provider) => provider.name))
      expect(executor.transactions).toBe(1)
      const countAfterSeed = Number(
        (raw.prepare('SELECT COUNT(*) AS n FROM providers').get() as { n: number }).n
      )
      expect(countAfterSeed).toBe(BUILTIN_PROVIDERS.length)

      const second = await seedBuiltinProviders(executor)
      expect(second).toEqual({ inserted: 0, ids: [] })
      expect(
        Number((raw.prepare('SELECT COUNT(*) AS n FROM providers').get() as { n: number }).n)
      ).toBe(countAfterSeed)

      const codec: ProviderSecretCodec = {
        encrypt: (value) => value,
        decrypt: (value) => value || undefined
      }
      const service = new DesktopProviderService({
        repository: new ProviderSqliteRepository(executor),
        codec,
        seedBuiltins: false,
        getBuiltinModels: () => [],
        capabilityResolver: null
      })
      executor.runSql.length = 0
      await service.initialize()
      expect(executor.runSql.filter((sql) => /^\s*INSERT\s+INTO\s+providers/i.test(sql))).toEqual(
        []
      )
      expect(service.listAll()).toHaveLength(BUILTIN_PROVIDERS.length)
    } finally {
      raw.close()
    }
  })
})
