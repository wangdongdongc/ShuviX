import { getBuiltinModels } from '@earendil-works/pi-ai/providers/all'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AppEvent } from '@shuvix/chat-protocol/appEvents'
import type { ProviderInfo } from '@shuvix/chat-protocol/types/provider'
import type { SandboxStatus } from '../../runtime/iosUnkernelExecDriver'
import type { IosSqliteDatabase } from '../iosSqlite'
import { makeAclEntry, makeState, STATE_FILE } from './support/iosProjectFixtures'
import { NodeSqliteRpcHarness } from './support/iosSqliteHarness'

const IOS_PROVIDERS_FILE = 'ios-providers.json'
const PROVIDER_LEGACY_MIGRATION_KEY = 'provider.iosLegacyMigration.v1'
const KEY_SENTINEL = 'fake-native-provider-key-sentinel'
const OAUTH_ACCESS_SENTINEL = 'fake-native-oauth-access-sentinel'
const OAUTH_REFRESH_SENTINEL = 'fake-native-oauth-refresh-sentinel'
const KEY_B64 = btoa(String.fromCharCode(...Array.from({ length: 32 }, (_, i) => i + 1)))
const WRONG_KEY_B64 = btoa(String.fromCharCode(...Array.from({ length: 32 }, (_, i) => i + 101)))

const mocks = vi.hoisted(() => {
  const files = new Map<string, string>()
  let status: SandboxStatus = { phase: 'idle' }
  const driver = {
    getStatus: vi.fn<() => SandboxStatus>(() => ({ ...status })),
    ensureClient: vi.fn(async () => {
      status = { phase: 'running' }
      return {}
    }),
    stop: vi.fn(async () => {
      status = { phase: 'idle' }
    }),
    sync: vi.fn(async () => undefined),
    onStatusChange: vi.fn(() => () => undefined),
    onLog: vi.fn(() => () => undefined)
  }
  return {
    native: true,
    files,
    driver,
    read: vi.fn(),
    write: vi.fn(),
    idebOpen: vi.fn(),
    idebDelete: vi.fn(),
    registry: undefined as
      | {
          refresh: ReturnType<typeof vi.fn>
          credentialStore: {
            read: (id: string) => Promise<unknown>
            delete: (id: string) => Promise<void>
            modifyCoordinated: (...args: unknown[]) => Promise<unknown>
          }
          models: {
            getModels: ReturnType<typeof vi.fn>
            getProvider: (
              slug: string
            ) =>
              | { auth?: { oauth?: { login: (...args: unknown[]) => Promise<unknown> } } }
              | undefined
            login: ReturnType<typeof vi.fn>
            logout: ReturnType<typeof vi.fn>
            checkAuth: ReturnType<typeof vi.fn>
            getAuth: ReturnType<typeof vi.fn>
          }
        }
      | undefined,
    credentialPort: undefined as
      | {
          listProviders: () => Array<Record<string, unknown>>
          readOAuth: (providerRowId: string) => string | undefined
          saveOAuth: (providerRowId: string, json: string) => Promise<void>
          clearOAuth: (providerRowId: string) => Promise<void>
          saveApiKey: (providerRowId: string, apiKey: string) => Promise<void>
        }
      | undefined,
    failStateWrites: 0,
    failAnyStateWrites: 0,
    failDeleteId: undefined as string | undefined,
    rpc: {
      open: vi.fn(),
      close: vi.fn(),
      exec: vi.fn(),
      run: vi.fn(),
      query: vi.fn(),
      exists: vi.fn(),
      delete: vi.fn(),
      reset: vi.fn(),
      getRedactionKey: vi.fn(),
      getProviderSecretsKey: vi.fn()
    },
    reset() {
      files.clear()
      status = { phase: 'idle' }
      this.registry = undefined
      this.credentialPort = undefined
      this.failStateWrites = 0
      this.failAnyStateWrites = 0
      this.failDeleteId = undefined
      this.read.mockReset()
      this.write.mockReset()
      this.idebOpen.mockReset()
      this.idebDelete.mockReset()
      this.read.mockImplementation(async (path: string) => files.get(path) ?? null)
      this.write.mockImplementation(async (path: string, text: string) => {
        if (path === STATE_FILE && this.failAnyStateWrites > 0) {
          this.failAnyStateWrites -= 1
          throw new Error('disk full while writing state')
        }
        if (path === STATE_FILE && this.failStateWrites > 0 && !text.includes('"providers"')) {
          this.failStateWrites -= 1
          throw new Error('disk full while writing state')
        }
        files.set(path, text)
      })
      this.idebOpen.mockImplementation(async () => ({}))
      this.idebDelete.mockImplementation(async () => undefined)
      for (const fn of Object.values(driver)) fn.mockClear()
    }
  }
})

vi.mock('@capacitor/core', () => ({
  Capacitor: { isNativePlatform: () => mocks.native },
  registerPlugin: () => mocks.rpc
}))

vi.mock('@earendil-works/pi-durable/storage/indexeddb', () => ({
  IndexedDbStorage: { open: mocks.idebOpen, delete: mocks.idebDelete }
}))

vi.mock('../../runtime/iosUnkernelExecDriver', () => ({ iosUnkernelExecDriver: mocks.driver }))

vi.mock('../iosNativeFs', () => ({
  readHostText: mocks.read,
  writeHostText: mocks.write,
  removeHostFile: vi.fn(async (path: string) => {
    mocks.files.delete(path)
  })
}))

vi.mock('../iosStreamFetch', () => ({ installIosNativeFetch: vi.fn() }))
vi.mock('../iosLayoutMetrics', () => ({ notifyIosAppReady: vi.fn() }))

vi.mock('@shuvix/agent-runtime', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@shuvix/agent-runtime')>()
  return {
    ...actual,
    createModelRegistry: vi.fn((options: Parameters<typeof actual.createModelRegistry>[0]) => {
      const registry = actual.createModelRegistry(options)
      mocks.credentialPort = options.port as unknown as typeof mocks.credentialPort
      mocks.registry = registry as unknown as typeof mocks.registry
      return registry
    }),
    createSessionHost: vi.fn((deps: Parameters<typeof actual.createSessionHost>[0]) => {
      const host = actual.createSessionHost(deps)
      const originalDelete = host.delete.bind(host)
      vi.spyOn(host, 'delete').mockImplementation(async (sessionId: string) => {
        if (sessionId === mocks.failDeleteId) throw new Error('recovery blocked')
        return originalDelete(sessionId)
      })
      return host
    })
  }
})

let harness: NodeSqliteRpcHarness

function installNodeBackend(current: NodeSqliteRpcHarness): void {
  mocks.rpc.open.mockImplementation((options) => current.open(options))
  mocks.rpc.close.mockImplementation((options) => current.close(options))
  mocks.rpc.exec.mockImplementation((options) => current.exec(options))
  mocks.rpc.run.mockImplementation((options) => current.run(options))
  mocks.rpc.query.mockImplementation((options) => current.query(options))
  mocks.rpc.exists.mockImplementation((options) => current.exists(options))
  mocks.rpc.delete.mockImplementation((options) => current.delete(options))
  mocks.rpc.reset.mockImplementation(async () => undefined)
  mocks.rpc.getRedactionKey.mockResolvedValue({ keyBase64: btoa('\0'.repeat(32)) })
  mocks.rpc.getProviderSecretsKey.mockResolvedValue({ keyBase64: KEY_B64 })
}

async function createApi(): Promise<ShuviXAPI> {
  const { createIosWindowApi } = await import('../iosApiBridge')
  return (await createIosWindowApi()) as unknown as ShuviXAPI
}

async function openAppDatabase(): Promise<IosSqliteDatabase> {
  const { openIosAppDatabase } = await import('../iosAppDatabase')
  return await openIosAppDatabase()
}

function legacyProvider(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'legacy-custom-1',
    name: 'Acme Local',
    displayName: 'Acme Local Display',
    apiKey: KEY_SENTINEL,
    baseUrl: 'https://acme.local/v1',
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

function legacyModel(overrides: Record<string, unknown> = {}): Record<string, unknown> {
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

function legacyState(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    providers: [
      legacyProvider(),
      legacyProvider({ id: 'legacy-custom-2', name: 'Acme Local', apiKey: '', sortOrder: 8 }),
      {
        id: 'openai',
        name: 'openai',
        displayName: 'OpenAI',
        apiKey: '',
        baseUrl: '',
        apiProtocol: 'openai-responses',
        metadata: '{}',
        isBuiltin: 1,
        isEnabled: 1,
        sortOrder: 0,
        createdAt: 50,
        updatedAt: 60
      }
    ],
    models: [
      legacyModel(),
      legacyModel({
        id: 'legacy-model-builtin',
        providerId: 'openai',
        modelId: 'gpt-legacy',
        isEnabled: 1,
        sortOrder: 1
      })
    ],
    oauthRecords: {
      openai: JSON.stringify({
        access: OAUTH_ACCESS_SENTINEL,
        refresh: OAUTH_REFRESH_SENTINEL,
        expires: 1234
      })
    },
    unreadSessionIds: ['unread-keep'],
    aclEntries: [makeAclEntry('session-keep', 1)],
    unknownField: { keep: 'yes' },
    ...extra
  }
}

function seedState(state: Record<string, unknown>): void {
  mocks.files.set(STATE_FILE, JSON.stringify(state, null, 2))
}

function safeJson(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) =>
    typeof item === 'bigint' ? item.toString() : item
  )
}

function providerRows(): Array<Record<string, unknown>> {
  return harness
    .readRows(
      'shuvix.db',
      'SELECT id, name, apiKey, baseUrl, apiProtocol, isBuiltin, isEnabled, oauth FROM providers ORDER BY id'
    )
    .map((row) => ({
      ...row,
      isBuiltin: Number(row.isBuiltin),
      isEnabled: Number(row.isEnabled)
    }))
}

function modelRows(): Array<Record<string, unknown>> {
  return harness
    .readRows(
      'shuvix.db',
      'SELECT id, providerId, modelId, isEnabled, sortOrder, capabilities FROM provider_models ORDER BY id'
    )
    .map((row) => ({
      ...row,
      isEnabled: Number(row.isEnabled),
      sortOrder: Number(row.sortOrder)
    }))
}

function markerValue(): unknown {
  return harness.readRows(
    'shuvix.db',
    `SELECT value FROM settings WHERE key = '${PROVIDER_LEGACY_MIGRATION_KEY}'`
  )[0]?.value
}

function providerEvents(events: AppEvent[]): AppEvent[] {
  return events.filter((event) => event.type === 'providers.changed')
}

async function addCustomProvider(api: ShuviXAPI): Promise<ProviderInfo> {
  return api.provider.add({
    name: 'Native Custom',
    baseUrl: 'https://native.local/v1',
    apiKey: KEY_SENTINEL,
    apiProtocol: 'openai-completions',
    metadata: '{}'
  })
}

beforeEach(async () => {
  vi.resetModules()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  mocks.reset()
  for (const method of Object.values(mocks.rpc)) method.mockReset()
  harness = await NodeSqliteRpcHarness.create()
  installNodeBackend(harness)
})

afterEach(async () => {
  await harness.dispose()
})

describe('iOS provider · native SQLite/Keychain 旧 state 导入', () => {
  it('NAT-PRV-01 导入真实 v44 shuvix.db 表：AES-GCM 密文、marker 同事务、无明文、清理仅剥三键、重连读回', async () => {
    seedState(legacyState())
    const api = await createApi()

    const schemaVersion = harness.readRows('shuvix.db', 'PRAGMA user_version')[0]?.user_version
    expect(Number(schemaVersion)).toBe(44)
    expect(markerValue()).toBe('done')
    const providers = providerRows()
    expect(providers.find((row) => row.id === 'legacy-custom-1')).toMatchObject({
      name: 'Acme Local',
      apiProtocol: 'openai-completions',
      isBuiltin: 0,
      isEnabled: 1
    })
    expect(providers.find((row) => row.id === 'legacy-custom-2')).toMatchObject({
      name: 'Acme Local (2)'
    })
    expect(providers.find((row) => row.id === 'openai')).toMatchObject({
      name: 'openai',
      isBuiltin: 1,
      apiProtocol: 'openai-responses'
    })
    const customRow = providers.find((row) => row.id === 'legacy-custom-1')!
    expect(String(customRow.apiKey)).toMatch(/^\$SHUVIX_ENC\$v1\$/)
    expect(String(customRow.apiKey)).not.toContain(KEY_SENTINEL)
    const openaiRow = providers.find((row) => row.id === 'openai')!
    expect(String(openaiRow.oauth)).toMatch(/^\$SHUVIX_ENC\$v1\$/)
    expect(String(openaiRow.oauth)).not.toContain(OAUTH_ACCESS_SENTINEL)
    expect(safeJson(providers)).not.toContain(KEY_SENTINEL)
    expect(safeJson(providers)).not.toContain(OAUTH_ACCESS_SENTINEL)
    expect(safeJson(providers)).not.toContain(OAUTH_REFRESH_SENTINEL)
    expect(safeJson(modelRows())).not.toContain(KEY_SENTINEL)
    expect(mocks.rpc.getProviderSecretsKey).toHaveBeenCalledTimes(1)

    const models = await api.provider.listModels('legacy-custom-1')
    expect(models).toMatchObject([
      {
        id: 'legacy-model-1',
        modelId: 'legacy-model',
        isEnabled: 1,
        capabilities: '{"vision":true}'
      }
    ])
    expect((await api.provider.getById('legacy-custom-1'))?.apiKey).toBe(KEY_SENTINEL)
    expect((await api.provider.getById('openai'))?.oauthConnected).toBe(1)
    // iOS only supports browser-compatible device-code OAuth flows (xai, kimi-coding);
    // OpenAI loopback HTTP OAuth is honestly reported as unsupported on iOS.
    await expect(api.provider.oauthStatus('openai')).resolves.toMatchObject({
      supported: false,
      connected: false
    })
    await expect(api.provider.oauthStatus('xai')).resolves.toMatchObject({
      supported: true,
      slug: 'xai',
      connected: false
    })

    // 真实 ModelRegistry 经共享凭据端口拿到同一明文密钥
    expect(
      mocks.credentialPort!.listProviders().find((row) => row.id === 'legacy-custom-1')?.apiKey
    ).toBe(KEY_SENTINEL)
    const getAuth = mocks.registry!.models.getAuth as unknown as (
      id: string
    ) => Promise<{ auth?: { apiKey?: string } } | undefined>
    expect(await getAuth('legacy-custom-1')).toMatchObject({ auth: { apiKey: KEY_SENTINEL } })

    const rawState = mocks.files.get(STATE_FILE)!
    const state = JSON.parse(rawState) as Record<string, unknown>
    expect(state).not.toHaveProperty('providers')
    expect(state).not.toHaveProperty('models')
    expect(state).not.toHaveProperty('oauthRecords')
    expect(state.unreadSessionIds).toEqual(['unread-keep'])
    expect(state.aclEntries).toEqual([makeAclEntry('session-keep', 1)])
    expect(state.unknownField).toEqual({ keep: 'yes' })
    expect(rawState).not.toContain(KEY_SENTINEL)
    expect(rawState).not.toContain(OAUTH_ACCESS_SENTINEL)
    expect(mocks.files.has(IOS_PROVIDERS_FILE)).toBe(false)
    const logs = await api.appLog.tail(null)
    expect(logs.text).not.toContain(KEY_SENTINEL)
    expect(logs.text).not.toContain(OAUTH_ACCESS_SENTINEL)

    // 新连接/新 host 重读同一 shuvix.db，marker 阻止重导，仍能用 Keychain 解出原密钥
    vi.resetModules()
    const reloaded = await createApi()
    const reloadedProvider = await reloaded.provider.getById('legacy-custom-1')
    expect(reloadedProvider?.apiKey).toBe(KEY_SENTINEL)
    expect(reloadedProvider?.name).toBe('Acme Local')
    expect(markerValue()).toBe('done')
    expect(providerRows().filter((row) => row.id === 'legacy-custom-1')).toHaveLength(1)
    expect(modelRows().filter((row) => row.id === 'legacy-model-1')).toHaveLength(1)
    expect(mocks.rpc.getProviderSecretsKey.mock.calls.length).toBeGreaterThanOrEqual(2)

    await expect(
      reloaded.provider.updateConfig({ id: 'legacy-custom-1', name: 'Renamed Native' })
    ).resolves.toEqual({ success: true })
    expect(providerRows().find((row) => row.id === 'legacy-custom-1')?.name).toBe('Renamed Native')
    expect(mocks.files.has(IOS_PROVIDERS_FILE)).toBe(false)
  })

  it('NAT-PRV-02 Keychain 密钥读取/长度失败拒绝初始化，无部分行/明文/清理，恢复后重试成功', async () => {
    seedState(legacyState())
    mocks.rpc.getProviderSecretsKey.mockRejectedValueOnce(new Error('keychain locked'))

    await expect(createApi()).rejects.toThrow('provider API key encryption failed')
    expect(providerRows()).toEqual([])
    expect(modelRows()).toEqual([])
    expect(markerValue()).toBeUndefined()
    const rawState = mocks.files.get(STATE_FILE)!
    expect(JSON.parse(rawState).providers).toBeDefined()
    expect(rawState).toContain(KEY_SENTINEL)
    expect(safeJson(providerRows())).not.toContain(KEY_SENTINEL)
    expect(safeJson(providerRows())).not.toContain('$SHUVIX_ENC$v1$')

    vi.resetModules()
    mocks.rpc.getProviderSecretsKey.mockResolvedValueOnce({
      keyBase64: btoa('short')
    })
    await expect(createApi()).rejects.toThrow('provider API key encryption failed')
    expect(providerRows()).toEqual([])
    expect(markerValue()).toBeUndefined()
    expect(mocks.files.get(STATE_FILE)).toBe(rawState)

    vi.resetModules()
    mocks.rpc.getProviderSecretsKey.mockResolvedValue({ keyBase64: KEY_B64 })
    const api = await createApi()
    expect((await api.provider.getById('legacy-custom-1'))?.apiKey).toBe(KEY_SENTINEL)
    expect(markerValue()).toBe('done')
    expect(JSON.parse(mocks.files.get(STATE_FILE)!)).not.toHaveProperty('providers')
  })

  it('NAT-PRV-03 marker 写入未落盘时整事务回滚且不清理 state；去掉故障后重试成功', async () => {
    seedState(legacyState())
    const db = await openAppDatabase()
    await db.exec(
      `CREATE TRIGGER test_ignore_marker BEFORE INSERT ON settings WHEN NEW.key = '${PROVIDER_LEGACY_MIGRATION_KEY}' BEGIN SELECT RAISE(IGNORE); END`
    )

    await expect(createApi()).rejects.toThrow()
    expect(providerRows()).toEqual([])
    expect(modelRows()).toEqual([])
    expect(markerValue()).toBeUndefined()
    expect(JSON.parse(mocks.files.get(STATE_FILE)!).providers).toBeDefined()

    await db.exec('DROP TRIGGER test_ignore_marker')
    const api = await createApi()
    expect(markerValue()).toBe('done')
    expect((await api.provider.getById('legacy-custom-1'))?.apiKey).toBe(KEY_SENTINEL)
    expect(JSON.parse(mocks.files.get(STATE_FILE)!)).not.toHaveProperty('providers')
  })

  it('NAT-PRV-04 错误 Keychain 密钥/损坏密文不覆盖密文也不明文落盘：读回空密钥，正确密钥重连恢复', async () => {
    seedState(legacyState())
    const api = await createApi()
    const storedBefore = safeJson(providerRows())
    const stateBefore = mocks.files.get(STATE_FILE)

    vi.resetModules()
    mocks.rpc.getProviderSecretsKey.mockResolvedValue({ keyBase64: WRONG_KEY_B64 })
    const wrongKeyApi = await createApi()
    const wrongKeyProvider = await wrongKeyApi.provider.getById('legacy-custom-1')
    expect(wrongKeyProvider?.apiKey).toBe('')
    expect((await wrongKeyApi.provider.oauthStatus('openai')).connected).toBe(false)
    expect(safeJson(providerRows())).toBe(storedBefore)
    expect(mocks.files.get(STATE_FILE)).toBe(stateBefore)
    expect(safeJson(providerRows())).not.toContain(KEY_SENTINEL)
    expect(safeJson(providerRows())).not.toContain(OAUTH_ACCESS_SENTINEL)

    vi.resetModules()
    mocks.rpc.getProviderSecretsKey.mockResolvedValue({ keyBase64: KEY_B64 })
    const restored = await createApi()
    expect((await restored.provider.getById('legacy-custom-1'))?.apiKey).toBe(KEY_SENTINEL)
    expect((await restored.provider.getById('openai'))?.oauthConnected).toBe(1)
    expect(safeJson(providerRows())).toBe(storedBefore)
  })

  it('NAT-PRV-05 清理写失败 pending，重试成功保留其他 state 字段且不重复导入/回滚', async () => {
    seedState(legacyState())
    mocks.failStateWrites = 2
    const api = await createApi()
    expect(markerValue()).toBe('done')
    expect(JSON.parse(mocks.files.get(STATE_FILE)!.toString()).providers).toBeDefined()

    await api.provider.listAll()
    expect(JSON.parse(mocks.files.get(STATE_FILE)!).providers).toBeDefined()

    mocks.failStateWrites = 0
    await api.provider.listAll()
    const cleaned = JSON.parse(mocks.files.get(STATE_FILE)!) as Record<string, unknown>
    expect(cleaned).not.toHaveProperty('providers')
    expect(cleaned).not.toHaveProperty('models')
    expect(cleaned).not.toHaveProperty('oauthRecords')
    expect(cleaned.unreadSessionIds).toEqual(['unread-keep'])
    expect(cleaned.aclEntries).toEqual([makeAclEntry('session-keep', 1)])
    expect(cleaned.unknownField).toEqual({ keep: 'yes' })
    expect(providerRows().filter((row) => row.id === 'legacy-custom-1')).toHaveLength(1)
    expect((await api.provider.getById('legacy-custom-1'))?.apiKey).toBe(KEY_SENTINEL)
    expect(markerValue()).toBe('done')
  })
})

describe('iOS provider · native CRUD/默认模型/同步/事件/重试', () => {
  it('NAT-PRV-06 native CRUD 加密落盘、内置保护/级联、默认模型不回退、事件一次', async () => {
    seedState(makeState())
    const api = await createApi()
    const events: AppEvent[] = []
    const off = api.events.subscribe((event) => events.push(event))

    const all = await api.provider.listAll()
    const builtin = all.find((provider) => provider.isBuiltin === 1)!
    await expect(api.provider.delete({ id: builtin.id })).resolves.toEqual({ success: false })
    expect(providerEvents(events)).toEqual([])

    const added = await addCustomProvider(api)
    expect(providerEvents(events)).toHaveLength(1)
    const newRow = providerRows().find((row) => row.id === added.id)!
    expect(String(newRow.apiKey)).toMatch(/^\$SHUVIX_ENC\$v1\$/)
    expect(safeJson(providerRows())).not.toContain(KEY_SENTINEL)

    await expect(
      api.provider.addModel({ providerId: added.id, modelId: 'gpt-4o-mini' })
    ).resolves.toEqual({ success: true })
    expect(providerEvents(events)).toHaveLength(2)
    const models = await api.provider.listModels(added.id)
    expect(
      Object.keys(JSON.parse(models[0].capabilities) as Record<string, unknown>).length
    ).toBeGreaterThan(0)
    await expect(
      api.provider.addModel({ providerId: added.id, modelId: 'second' })
    ).resolves.toEqual({
      success: true
    })
    expect(providerEvents(events)).toHaveLength(3)

    await api.settings.set({ key: 'general.defaultProvider', value: added.id })
    await api.settings.set({ key: 'general.defaultModel', value: 'gpt-4o-mini' })
    await expect(api.agent.newSessionDefaults({})).resolves.toMatchObject({
      provider: added.id,
      model: 'gpt-4o-mini'
    })
    await api.provider.toggleModelEnabled({ id: models[0].id, isEnabled: false })
    const disabledModel = await api.agent.newSessionDefaults({})
    expect(disabledModel.provider).toBe('')
    expect(disabledModel.model).toBe('')
    await api.provider.toggleModelEnabled({ id: models[0].id, isEnabled: true })
    await api.provider.toggleEnabled({ id: added.id, isEnabled: false })
    const disabledProvider = await api.agent.newSessionDefaults({})
    expect(disabledProvider.provider).toBe('')
    expect(disabledProvider.model).toBe('')
    const eventsAfterUpdates = providerEvents(events).length

    await expect(api.provider.delete({ id: added.id })).resolves.toEqual({ success: true })
    expect(providerRows().some((row) => row.id === added.id)).toBe(false)
    expect(modelRows().some((row) => row.providerId === added.id)).toBe(false)
    expect(providerEvents(events)).toHaveLength(eventsAfterUpdates + 1)
    off()
  })

  it('NAT-PRV-07 native sync 401 安全错误不写库不泄露；成功同步入库；注册表刷新失败重试无二次事件', async () => {
    seedState(makeState())
    const api = await createApi()
    const provider = await addCustomProvider(api)
    const events: AppEvent[] = []
    const off = api.events.subscribe((event) => events.push(event))
    const bodySentinel = `native upstream ${KEY_SENTINEL}`
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: RequestInit) => {
        expect(safeJson(init?.headers ?? {})).toContain(KEY_SENTINEL)
        return new Response(bodySentinel, { status: 401 })
      })
    )
    const dbBefore = safeJson(providerRows()) + safeJson(modelRows())
    const error = (await api.provider
      .syncModels({ providerId: provider.id })
      .catch((reason) => reason)) as Error & { code?: string; status?: number }
    expect(String(error)).toContain('HTTP 401')
    expect(String(error)).not.toContain(KEY_SENTINEL)
    expect(String(error)).not.toContain(bodySentinel)
    expect(String(error)).not.toContain('native.local')
    expect(error).toMatchObject({ code: 'http', status: 401 })
    expect(await api.provider.listModels(provider.id)).toEqual([])
    expect(safeJson(providerRows()) + safeJson(modelRows())).toBe(dbBefore)
    expect(providerEvents(events)).toEqual([])

    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () => new Response(JSON.stringify({ data: [{ id: 'remote-a' }] }), { status: 200 })
      )
    )
    await expect(api.provider.syncModels({ providerId: provider.id })).resolves.toEqual({
      providerId: provider.id,
      total: 1,
      added: 1
    })
    expect(modelRows().map((row) => row.modelId)).toContain('remote-a')
    expect(providerEvents(events)).toHaveLength(1)

    const refresh = vi
      .spyOn(mocks.registry!, 'refresh')
      .mockRejectedValueOnce(new Error('native registry offline'))
    await expect(
      api.provider.updateConfig({ id: provider.id, baseUrl: 'https://native.local/v2' })
    ).resolves.toEqual({ success: true })
    expect(refresh).toHaveBeenCalledTimes(1)
    expect(providerEvents(events)).toHaveLength(2)
    const dbAfterWrite = safeJson(providerRows()) + safeJson(modelRows())

    refresh.mockResolvedValue(undefined)
    const listed = await api.provider.listAll()
    expect(listed.find((row) => row.id === provider.id)?.baseUrl).toBe('https://native.local/v2')
    expect(refresh).toHaveBeenCalledTimes(2)
    expect(providerEvents(events)).toHaveLength(2)
    expect(safeJson(providerRows()) + safeJson(modelRows())).toBe(dbAfterWrite)
    off()
  })
})

describe('iOS provider · native I1/I2 回归', () => {
  it('NAT-PRV-08 非空非 done marker fail-closed：拒绝初始化，不导入不清理，SQL 与 state 原样', async () => {
    seedState(legacyState())
    const db = await openAppDatabase()
    await db.run(
      'INSERT INTO settings (key, value) VALUES (?, ?)',
      PROVIDER_LEGACY_MIGRATION_KEY,
      'not-done-marker'
    )
    const stateRaw = mocks.files.get(STATE_FILE)!
    const markerRowsBefore = safeJson(
      harness.readRows('shuvix.db', 'SELECT key, value FROM settings ORDER BY key')
    )

    await expect(createApi()).rejects.toThrow('Invalid provider legacy migration marker')

    expect(providerRows()).toEqual([])
    expect(modelRows()).toEqual([])
    expect(markerValue()).toBe('not-done-marker')
    expect(
      safeJson(harness.readRows('shuvix.db', 'SELECT key, value FROM settings ORDER BY key'))
    ).toBe(markerRowsBefore)
    expect(mocks.files.get(STATE_FILE)).toBe(stateRaw)
    expect(JSON.parse(stateRaw).providers).toBeDefined()
    expect(mocks.files.has(IOS_PROVIDERS_FILE)).toBe(false)
  })

  it('NAT-PRV-09 零字节 ios-state.json fail-closed：保持零字节，不立 marker/不写 provider 表', async () => {
    mocks.files.set(STATE_FILE, '')
    await expect(createApi()).rejects.toThrow('Invalid iOS state storage')
    expect(mocks.files.get(STATE_FILE)).toBe('')
    expect(markerValue()).toBeUndefined()
    expect(providerRows()).toEqual([])
    expect(modelRows()).toEqual([])
    expect(mocks.files.has(IOS_PROVIDERS_FILE)).toBe(false)
  })

  it('NAT-PRV-10 清理 pending 后重启 Keychain 不可用：主机拒绝、旧 JSON 三键保留、SQL 密文不改；恢复后仅剥三键不重导', async () => {
    seedState(legacyState())
    mocks.failStateWrites = 1
    const first = await createApi()
    expect(markerValue()).toBe('done')
    expect(String(providerRows().find((row) => row.id === 'legacy-custom-1')?.apiKey)).toMatch(
      /^\$SHUVIX_ENC\$v1\$/
    )
    const stateWithLegacy = mocks.files.get(STATE_FILE)!
    expect(JSON.parse(stateWithLegacy).providers).toBeDefined()
    expect(JSON.parse(stateWithLegacy).models).toBeDefined()
    expect(JSON.parse(stateWithLegacy).oauthRecords).toBeDefined()
    const rowsBeforeRestart = safeJson(providerRows())
    const modelsBeforeRestart = safeJson(modelRows())
    const cipherBeforeRestart = String(
      providerRows().find((row) => row.id === 'legacy-custom-1')?.apiKey
    )

    vi.resetModules()
    mocks.rpc.getProviderSecretsKey.mockRejectedValueOnce(new Error('keychain locked'))
    await expect(createApi()).rejects.toThrow('Keychain provider secret key is unavailable')
    expect(markerValue()).toBe('done')
    expect(safeJson(providerRows())).toBe(rowsBeforeRestart)
    expect(safeJson(modelRows())).toBe(modelsBeforeRestart)
    expect(String(providerRows().find((row) => row.id === 'legacy-custom-1')?.apiKey)).toBe(
      cipherBeforeRestart
    )
    expect(mocks.files.get(STATE_FILE)).toBe(stateWithLegacy)
    expect(JSON.parse(stateWithLegacy).providers).toBeDefined()

    vi.resetModules()
    mocks.rpc.getProviderSecretsKey.mockResolvedValue({ keyBase64: KEY_B64 })
    const recovered = await createApi()
    expect((await recovered.provider.getById('legacy-custom-1'))?.apiKey).toBe(KEY_SENTINEL)
    const cleaned = JSON.parse(mocks.files.get(STATE_FILE)!) as Record<string, unknown>
    expect(cleaned).not.toHaveProperty('providers')
    expect(cleaned).not.toHaveProperty('models')
    expect(cleaned).not.toHaveProperty('oauthRecords')
    expect(cleaned.unreadSessionIds).toEqual(['unread-keep'])
    expect(cleaned.aclEntries).toEqual([makeAclEntry('session-keep', 1)])
    expect(cleaned.unknownField).toEqual({ keep: 'yes' })
    expect(providerRows().filter((row) => row.id === 'legacy-custom-1')).toHaveLength(1)
    expect(markerValue()).toBe('done')
  })

  it('NAT-PRV-11 I5-01 清理完成后单行坏密文只隔离凭据面：状态写/重开可读，坏密文原样保留且无明文', async () => {
    seedState(legacyState())
    const first = await createApi()
    expect(JSON.parse(mocks.files.get(STATE_FILE)!)).not.toHaveProperty('providers')
    const other = await first.provider.add({
      name: 'Other Isolated Native',
      baseUrl: 'https://other-isolated-native.local/v1',
      apiKey: 'fake-other-native-key-sentinel',
      apiProtocol: 'openai-completions'
    })
    const db = await openAppDatabase()
    await db.run(
      'UPDATE providers SET apiKey = ? WHERE id = ?',
      'corrupt-native-i501-cipher',
      'legacy-custom-1'
    )
    const corruptRows = safeJson(providerRows())

    vi.resetModules()
    const broken = await createApi()
    expect((await broken.provider.getById('legacy-custom-1'))?.apiKey).toBe('')
    expect((await broken.provider.getById(other.id))?.apiKey).toBe('fake-other-native-key-sentinel')
    expect(safeJson(providerRows())).toBe(corruptRows)
    const logs = await broken.appLog.tail(null)
    expect(logs.text).toContain('decrypt-apiKey')
    expect(logs.text).not.toContain(KEY_SENTINEL)
    expect(logs.text).not.toContain('fake-other-native-key-sentinel')

    const s1 = await broken.session.create({ title: 'native-i5-01-a' })
    const s2 = await broken.session.create({ title: 'native-i5-01-b' })
    const s3 = await broken.session.create({ title: 'native-i5-01-c' })
    await expect(broken.session.markUnread(s1.id)).resolves.toEqual({ success: true })
    await expect(broken.session.markRead(s1.id)).resolves.toEqual({ success: true })
    await expect(broken.session.markUnread(s1.id)).resolves.toEqual({ success: true })
    await expect(
      broken.session.grantAcl({ id: s1.id, target: '/granted/native-i5-01', access: 'read' })
    ).resolves.toMatchObject({ success: true })
    await expect(
      broken.session.grantAcl({ id: s2.id, target: '/granted/native-i5-01-b', access: 'write' })
    ).resolves.toMatchObject({ success: true })
    await expect(broken.session.delete(s3.id)).resolves.toEqual({ success: true })
    expect(await broken.session.getById(s3.id)).toBeNull()

    const stateRaw = mocks.files.get(STATE_FILE)!
    const state = JSON.parse(stateRaw) as Record<string, unknown>
    expect(state).not.toHaveProperty('providers')
    expect(state).not.toHaveProperty('models')
    expect(state).not.toHaveProperty('oauthRecords')
    expect(state.unreadSessionIds).toContain(s1.id)
    expect(state.aclEntries).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ sessionId: s1.id, target: '/granted/native-i5-01' }),
        expect.objectContaining({ sessionId: s2.id, target: '/granted/native-i5-01-b' })
      ])
    )
    expect(stateRaw).not.toContain(KEY_SENTINEL)
    expect(safeJson(providerRows())).toBe(corruptRows)
    expect(safeJson(providerRows())).not.toContain(KEY_SENTINEL)
    expect(safeJson(providerRows())).not.toContain('fake-other-native-key-sentinel')

    vi.resetModules()
    const reopened = await createApi()
    const reopenedState = JSON.parse(mocks.files.get(STATE_FILE)!) as Record<string, unknown>
    expect(reopenedState.unreadSessionIds).toContain(s1.id)
    expect(reopenedState.aclEntries).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ sessionId: s1.id, target: '/granted/native-i5-01' }),
        expect.objectContaining({ sessionId: s2.id, target: '/granted/native-i5-01-b' })
      ])
    )
    expect((await reopened.provider.getById('legacy-custom-1'))?.apiKey).toBe('')
    expect((await reopened.provider.getById(other.id))?.apiKey).toBe(
      'fake-other-native-key-sentinel'
    )
    expect(safeJson(providerRows())).toBe(corruptRows)
    expect(markerValue()).toBe('done')
  })

  it('NAT-PRV-12 I2 真实 ModelRegistry 路径使用 pi canonical 目录，目录外旧用户模型 ID/capabilities/sortOrder 保持', async () => {
    const canonical = getBuiltinModels(
      'openai' as Parameters<typeof getBuiltinModels>[0]
    ) as unknown as Array<{ id: string }>
    expect(canonical.length).toBeGreaterThan(0)
    const canonicalIds = canonical.map((model) => model.id)
    const db = await openAppDatabase()
    await db.run(
      `INSERT INTO providers (id, name, displayName, apiKey, baseUrl, apiProtocol, metadata, isBuiltin, isEnabled, sortOrder, createdAt, updatedAt, oauth)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      'openai',
      'openai',
      'OpenAI',
      '',
      '',
      'openai-responses',
      '{}',
      1,
      0,
      0,
      50,
      60,
      ''
    )
    await db.run(
      `INSERT INTO provider_models (id, providerId, modelId, isEnabled, sortOrder, capabilities)
       VALUES (?, ?, ?, ?, ?, ?)`,
      'old-native-outside-model-id',
      'openai',
      'outside-pi-catalog-native-v1',
      1,
      77,
      '{"vision":true,"maxInputTokens":4321}'
    )
    await db.run(
      'INSERT INTO settings (key, value) VALUES (?, ?)',
      PROVIDER_LEGACY_MIGRATION_KEY,
      'done'
    )
    mocks.files.set(STATE_FILE, JSON.stringify({ unreadSessionIds: [] }))

    const api = await createApi()
    const models = await api.provider.listModels('openai')
    expect(models).toHaveLength(canonicalIds.length + 1)
    expect(models.find((model) => model.id === 'old-native-outside-model-id')).toMatchObject({
      id: 'old-native-outside-model-id',
      modelId: 'outside-pi-catalog-native-v1',
      isEnabled: 1,
      sortOrder: 77,
      capabilities: '{"vision":true,"maxInputTokens":4321}'
    })
    const ids = new Set(models.map((model) => model.modelId))
    expect(canonicalIds.every((id) => ids.has(id))).toBe(true)
    expect(
      models
        .filter((model) => canonicalIds.includes(model.modelId))
        .every((model) => model.isEnabled === 0)
    ).toBe(true)
  })

  it('NAT-PRV-13 I5-02 旧三键待清时 state 写合并保留原三键并确认落盘；写失败不得 success/改盘，delete 可重试/journal 保留', async () => {
    seedState(legacyState())
    const initial = await createApi()
    expect(JSON.parse(mocks.files.get(STATE_FILE)!)).not.toHaveProperty('providers')
    const db = await openAppDatabase()
    await db.run(
      'UPDATE providers SET apiKey = ? WHERE id = ?',
      'corrupt-native-i502',
      'legacy-custom-1'
    )
    const legacyCopy = legacyState()
    seedState(legacyCopy)
    const beforeOpen = mocks.files.get(STATE_FILE)!

    vi.resetModules()
    const api = await createApi()
    expect(mocks.files.get(STATE_FILE)).toBe(beforeOpen)
    expect(JSON.parse(mocks.files.get(STATE_FILE)!).providers).toEqual(legacyCopy.providers)
    expect((await api.provider.getById('legacy-custom-1'))?.apiKey).toBe('')
    expect(mocks.files.get(STATE_FILE)).toBe(beforeOpen)

    const sessionA = await api.session.create({ title: 'native-i5-02-a' })
    await expect(api.session.markUnread(sessionA.id)).resolves.toEqual({ success: true })
    await expect(
      api.session.grantAcl({
        id: sessionA.id,
        target: '/granted/native-i5-02',
        access: 'read'
      })
    ).resolves.toMatchObject({ success: true })
    const merged = JSON.parse(mocks.files.get(STATE_FILE)!) as Record<string, unknown>
    expect(merged.providers).toEqual(legacyCopy.providers)
    expect(merged.models).toEqual(legacyCopy.models)
    expect(merged.oauthRecords).toEqual(legacyCopy.oauthRecords)
    expect(merged.unreadSessionIds).toEqual(['unread-keep', sessionA.id])
    expect(merged.aclEntries).toEqual([
      makeAclEntry('session-keep', 1),
      expect.objectContaining({
        sessionId: sessionA.id,
        target: '/granted/native-i5-02'
      })
    ])

    const beforeFailure = mocks.files.get(STATE_FILE)!
    const sessionB = await api.session.create({ title: 'native-i5-02-b' })
    mocks.failAnyStateWrites = 1
    await expect(api.session.markUnread(sessionB.id)).resolves.toEqual({ success: false })
    expect(mocks.files.get(STATE_FILE)).toBe(beforeFailure)
    mocks.failAnyStateWrites = 1
    await expect(
      api.session.grantAcl({
        id: sessionB.id,
        target: '/granted/native-i5-02-fail',
        access: 'read'
      })
    ).resolves.toMatchObject({ success: false, entry: null })
    expect(mocks.files.get(STATE_FILE)).toBe(beforeFailure)
    mocks.failAnyStateWrites = 1
    await expect(api.session.delete(sessionB.id)).rejects.toThrow('disk full while writing state')
    expect(mocks.files.get(STATE_FILE)).toBe(beforeFailure)
    expect(await api.session.getById(sessionB.id)).not.toBeNull()
    await expect(api.session.delete(sessionB.id)).resolves.toEqual({ success: true })

    const sessionC = await api.session.create({ title: 'native-i5-02-journal' })
    mocks.failDeleteId = sessionC.id
    await expect(api.session.delete(sessionC.id)).rejects.toThrow('recovery blocked')
    const journal = JSON.parse(mocks.files.get(STATE_FILE)!) as Record<string, unknown>
    expect(journal.providers).toEqual(legacyCopy.providers)
    expect(journal.models).toEqual(legacyCopy.models)
    expect(journal.oauthRecords).toEqual(legacyCopy.oauthRecords)
    expect(journal.pendingSessionDeletions).toEqual([
      expect.objectContaining({ sessionIds: [sessionC.id] })
    ])
    mocks.failDeleteId = undefined
    await expect(api.session.delete(sessionC.id)).resolves.toEqual({ success: true })
    const afterJournal = JSON.parse(mocks.files.get(STATE_FILE)!) as Record<string, unknown>
    expect(afterJournal.providers).toEqual(legacyCopy.providers)
    expect(afterJournal).not.toHaveProperty('pendingSessionDeletions')
  })

  it('NAT-PRV-14 I5-03 行局部坏密文与根 Keychain 不可用区分：坏行可开且保留三键，根不可用拒绝且不改盘', async () => {
    seedState(legacyState())
    const initial = await createApi()
    expect(JSON.parse(mocks.files.get(STATE_FILE)!)).not.toHaveProperty('providers')
    const db = await openAppDatabase()
    await db.run(
      'UPDATE providers SET apiKey = ? WHERE id = ?',
      'corrupt-native-i503',
      'legacy-custom-1'
    )
    seedState(legacyState())
    const carrierRaw = mocks.files.get(STATE_FILE)!
    const rowsCorrupt = safeJson(providerRows())

    vi.resetModules()
    const rowBad = await createApi()
    expect((await rowBad.provider.getById('legacy-custom-1'))?.apiKey).toBe('')
    expect(mocks.files.get(STATE_FILE)).toBe(carrierRaw)
    expect(safeJson(providerRows())).toBe(rowsCorrupt)
    expect(markerValue()).toBe('done')

    vi.resetModules()
    mocks.rpc.getProviderSecretsKey.mockRejectedValueOnce(new Error('keychain locked'))
    await expect(createApi()).rejects.toThrow('Keychain provider secret key is unavailable')
    expect(mocks.files.get(STATE_FILE)).toBe(carrierRaw)
    expect(safeJson(providerRows())).toBe(rowsCorrupt)
    expect(markerValue()).toBe('done')
    expect(JSON.parse(carrierRaw).providers).toBeDefined()
  })

  it('NAT-PRV-15 I6-01 同进程 updateConfig 修复坏 key 后只剥三键保留其他 state；不重放/不重导/无旧凭据明文；重开一致', async () => {
    seedState(legacyState())
    const initial = await createApi()
    expect(JSON.parse(mocks.files.get(STATE_FILE)!)).not.toHaveProperty('providers')
    const db = await openAppDatabase()
    await db.run(
      'UPDATE providers SET apiKey = ? WHERE id = ?',
      'corrupt-native-i601',
      'legacy-custom-1'
    )
    seedState(legacyState())

    vi.resetModules()
    const api = await createApi()
    const providerCountBefore = providerRows().length
    const modelCountBefore = modelRows().length
    const events: AppEvent[] = []
    const off = api.events.subscribe((event) => events.push(event))
    const keyCallsBefore = mocks.rpc.getProviderSecretsKey.mock.calls.length

    await expect(
      api.provider.updateConfig({
        id: 'legacy-custom-1',
        apiKey: 'new-native-key-sentinel'
      })
    ).resolves.toEqual({ success: true })
    expect((await api.provider.getById('legacy-custom-1'))?.apiKey).toBe('new-native-key-sentinel')
    expect(mocks.rpc.getProviderSecretsKey.mock.calls.length).toBe(keyCallsBefore)

    const state = JSON.parse(mocks.files.get(STATE_FILE)!) as Record<string, unknown>
    expect(state).not.toHaveProperty('providers')
    expect(state).not.toHaveProperty('models')
    expect(state).not.toHaveProperty('oauthRecords')
    expect(state.unreadSessionIds).toEqual(['unread-keep'])
    expect(state.aclEntries).toEqual([makeAclEntry('session-keep', 1)])
    expect(state.unknownField).toEqual({ keep: 'yes' })
    expect(providerEvents(events)).toHaveLength(1)
    expect(providerRows()).toHaveLength(providerCountBefore)
    expect(modelRows()).toHaveLength(modelCountBefore)
    expect(markerValue()).toBe('done')
    expect(safeJson(providerRows())).not.toContain(KEY_SENTINEL)
    expect(safeJson(providerRows())).not.toContain('new-native-key-sentinel')
    expect(mocks.files.get(STATE_FILE)).not.toContain(KEY_SENTINEL)
    expect(mocks.files.get(STATE_FILE)).not.toContain('new-native-key-sentinel')
    const repairedRow = providerRows().find((row) => row.id === 'legacy-custom-1')!
    expect(String(repairedRow.apiKey)).toMatch(/^\$SHUVIX_ENC\$v1\$/)
    expect(
      mocks.credentialPort!.listProviders().find((row) => row.id === 'legacy-custom-1')?.apiKey
    ).toBe('new-native-key-sentinel')
    off()

    vi.resetModules()
    const reopened = await createApi()
    expect((await reopened.provider.getById('legacy-custom-1'))?.apiKey).toBe(
      'new-native-key-sentinel'
    )
    expect(providerRows()).toHaveLength(providerCountBefore)
    expect(modelRows()).toHaveLength(modelCountBefore)
    expect(markerValue()).toBe('done')
    expect(JSON.parse(mocks.files.get(STATE_FILE)!)).not.toHaveProperty('providers')
    expect(safeJson(providerRows())).not.toContain(KEY_SENTINEL)
  })

  it('NAT-PRV-16 I6-02/03/04 两处坏字段只修一处不清理；修复写失败/0 行不假成功；OAuth logout 失败不提前剥三键，成功后同进程清理', async () => {
    seedState(legacyState())
    const initial = await createApi()
    expect(JSON.parse(mocks.files.get(STATE_FILE)!)).not.toHaveProperty('providers')
    const db = await openAppDatabase()
    await db.run(
      'UPDATE providers SET apiKey = ? WHERE id = ?',
      'corrupt-native-i6-key',
      'legacy-custom-1'
    )
    await db.run('UPDATE providers SET oauth = ? WHERE id = ?', 'corrupt-native-i6-oauth', 'openai')
    const legacyCopy = legacyState()
    seedState(legacyCopy)
    const carrierRaw = mocks.files.get(STATE_FILE)!
    const rowsCorrupt = safeJson(providerRows())

    vi.resetModules()
    const api = await createApi()
    expect(mocks.files.get(STATE_FILE)).toBe(carrierRaw)
    expect((await api.provider.getById('legacy-custom-1'))?.apiKey).toBe('')
    const initialLogs = await api.appLog.tail(null)
    expect(initialLogs.text).toContain('decrypt-apiKey')
    expect(initialLogs.text).toContain('decrypt-oauth')
    expect(initialLogs.text).not.toContain(OAUTH_ACCESS_SENTINEL)
    expect(mocks.credentialPort!.readOAuth('openai')).toBeUndefined()

    const events: AppEvent[] = []
    const off = api.events.subscribe((event) => events.push(event))
    const providerCountBefore = providerRows().length
    const modelCountBefore = modelRows().length

    await db.exec(
      'CREATE TRIGGER test_ignore_provider_update BEFORE UPDATE ON providers BEGIN SELECT RAISE(IGNORE); END'
    )
    await expect(
      api.provider.updateConfig({ id: 'legacy-custom-1', apiKey: 'should-not-apply' })
    ).rejects.toThrow()
    expect(mocks.files.get(STATE_FILE)).toBe(carrierRaw)
    expect(safeJson(providerRows())).toBe(rowsCorrupt)
    expect(providerEvents(events)).toEqual([])
    await db.exec('DROP TRIGGER test_ignore_provider_update')

    await expect(
      api.provider.updateConfig({ id: 'legacy-custom-1', apiKey: 'repaired-native-key' })
    ).resolves.toEqual({ success: true })
    expect(providerEvents(events)).toHaveLength(1)
    expect(mocks.files.get(STATE_FILE)).toBe(carrierRaw)
    expect((await api.provider.getById('legacy-custom-1'))?.apiKey).toBe('repaired-native-key')
    expect(String(providerRows().find((row) => row.id === 'openai')?.oauth)).toBe(
      'corrupt-native-i6-oauth'
    )
    expect(mocks.credentialPort!.readOAuth('openai')).toBeUndefined()

    const logout = vi
      .spyOn(mocks.registry!.credentialStore, 'delete')
      .mockRejectedValueOnce(new Error('logout clear failed'))
    await expect(api.provider.oauthLogout('openai')).rejects.toThrow()
    expect(providerEvents(events)).toHaveLength(1)
    expect(mocks.files.get(STATE_FILE)).toBe(carrierRaw)
    expect(String(providerRows().find((row) => row.id === 'openai')?.oauth)).toBe(
      'corrupt-native-i6-oauth'
    )
    expect(mocks.credentialPort!.readOAuth('openai')).toBeUndefined()

    logout.mockRestore()
    await expect(api.provider.oauthLogout('openai')).resolves.toEqual({ success: true })
    expect(providerEvents(events)).toHaveLength(2)
    const cleanedState = JSON.parse(mocks.files.get(STATE_FILE)!) as Record<string, unknown>
    expect(cleanedState).not.toHaveProperty('providers')
    expect(cleanedState).not.toHaveProperty('models')
    expect(cleanedState).not.toHaveProperty('oauthRecords')
    expect(cleanedState.unreadSessionIds).toEqual(['unread-keep'])
    expect(cleanedState.aclEntries).toEqual([makeAclEntry('session-keep', 1)])
    expect(cleanedState.unknownField).toEqual({ keep: 'yes' })
    expect(providerRows()).toHaveLength(providerCountBefore)
    expect(modelRows()).toHaveLength(modelCountBefore)
    expect(markerValue()).toBe('done')
    expect(String(providerRows().find((row) => row.id === 'openai')?.oauth)).toBe('')
    expect((await api.provider.getById('openai'))?.oauthConnected).toBe(0)
    expect(mocks.credentialPort!.readOAuth('openai')).toBeUndefined()
    expect(safeJson(providerRows())).not.toContain(OAUTH_ACCESS_SENTINEL)
    expect(mocks.files.get(STATE_FILE)).not.toContain(OAUTH_ACCESS_SENTINEL)
    expect((await api.provider.getById('legacy-custom-1'))?.apiKey).toBe('repaired-native-key')
    off()

    vi.resetModules()
    const reopened = await createApi()
    expect((await reopened.provider.getById('legacy-custom-1'))?.apiKey).toBe('repaired-native-key')
    expect((await reopened.provider.getById('openai'))?.oauthConnected).toBe(0)
    expect(providerRows()).toHaveLength(providerCountBefore)
    expect(markerValue()).toBe('done')
    expect(JSON.parse(mocks.files.get(STATE_FILE)!)).not.toHaveProperty('providers')
    expect(mocks.credentialPort!.readOAuth('openai')).toBeUndefined()
  })

  it('NAT-PRV-17 I6a 仅一个双字段坏 custom provider 删除后同宿主/重开只剥三键保留其他 state，不重导/不重播，事件一次', async () => {
    const base = legacyState()
    const oauthRecords = {
      'legacy-custom-1': JSON.stringify({
        access: 'fake-nat17-custom-oauth-access',
        refresh: 'fake-nat17-custom-oauth-refresh',
        expires: 1234
      }),
      ...(base.oauthRecords as Record<string, string>)
    }
    seedState(legacyState({ oauthRecords }))
    const initial = await createApi()
    const pendingSessionId = (await initial.session.create({ title: 'nat17-pending' })).id
    const db = await openAppDatabase()
    await db.run(
      'UPDATE providers SET apiKey = ?, oauth = ? WHERE id = ?',
      'corrupt-nat17-key',
      'corrupt-nat17-oauth',
      'legacy-custom-1'
    )
    const fullState = legacyState({
      oauthRecords,
      pendingSessionDeletions: [
        { sessionIds: [pendingSessionId], scopeProjectId: null, createdAt: 1000 }
      ]
    })
    seedState(fullState)
    mocks.failDeleteId = pendingSessionId
    vi.resetModules()

    const api = await createApi()
    expect((await api.provider.getById('legacy-custom-1'))?.apiKey).toBe('')
    expect(JSON.parse(mocks.files.get(STATE_FILE)!).providers).toEqual(fullState.providers)
    const events: AppEvent[] = []
    const off = api.events.subscribe((event) => events.push(event))
    const providerCountBefore = providerRows().length

    await expect(api.provider.delete({ id: 'legacy-custom-1' })).resolves.toEqual({
      success: true
    })
    expect(providerEvents(events)).toHaveLength(1)
    const state = JSON.parse(mocks.files.get(STATE_FILE)!) as Record<string, unknown>
    expect(state).not.toHaveProperty('providers')
    expect(state).not.toHaveProperty('models')
    expect(state).not.toHaveProperty('oauthRecords')
    expect(state.unreadSessionIds).toEqual(['unread-keep'])
    expect(state.aclEntries).toEqual([makeAclEntry('session-keep', 1)])
    expect(state.unknownField).toEqual({ keep: 'yes' })
    expect(state.pendingSessionDeletions).toEqual([
      { sessionIds: [pendingSessionId], scopeProjectId: null, createdAt: 1000 }
    ])
    expect(providerRows()).toHaveLength(providerCountBefore - 1)
    expect(providerRows().some((row) => row.id === 'legacy-custom-1')).toBe(false)
    expect(markerValue()).toBe('done')

    await api.provider.listAll()
    expect(providerEvents(events)).toHaveLength(1)
    expect(providerRows()).toHaveLength(providerCountBefore - 1)
    off()

    vi.resetModules()
    const reopened = await createApi()
    expect(await reopened.provider.getById('legacy-custom-1')).toBeUndefined()
    expect(providerRows()).toHaveLength(providerCountBefore - 1)
    expect(markerValue()).toBe('done')
    const reopenedState = JSON.parse(mocks.files.get(STATE_FILE)!) as Record<string, unknown>
    expect(reopenedState).not.toHaveProperty('providers')
    expect(reopenedState).not.toHaveProperty('models')
    expect(reopenedState).not.toHaveProperty('oauthRecords')
    expect(reopenedState.unreadSessionIds).toEqual(['unread-keep'])
    expect(reopenedState.aclEntries).toEqual([makeAclEntry('session-keep', 1)])
    expect(reopenedState.unknownField).toEqual({ keep: 'yes' })
    expect(reopenedState.pendingSessionDeletions).toEqual([
      { sessionIds: [pendingSessionId], scopeProjectId: null, createdAt: 1000 }
    ])
  })

  it('NAT-PRV-18 I6a 仍有坏 provider/删除失败/0 行/内置拒删时不提前收回三键；删除期间并发 unread/ACL 不丢', async () => {
    const base = legacyState()
    const oauthRecords = {
      'legacy-custom-1': JSON.stringify({
        access: 'fake-nat18-custom-oauth-access',
        refresh: 'fake-nat18-custom-oauth-refresh',
        expires: 1234
      }),
      ...(base.oauthRecords as Record<string, string>)
    }
    seedState(legacyState({ oauthRecords }))
    const initial = await createApi()
    const pendingSessionId = (await initial.session.create({ title: 'nat18-pending' })).id
    const db = await openAppDatabase()
    await db.run(
      'UPDATE providers SET apiKey = ?, oauth = ? WHERE id = ?',
      'corrupt-nat18-key-1',
      'corrupt-nat18-oauth-1',
      'legacy-custom-1'
    )
    await db.run(
      'UPDATE providers SET apiKey = ? WHERE id = ?',
      'corrupt-nat18-key-2',
      'legacy-custom-2'
    )
    await db.run(
      'UPDATE providers SET oauth = ? WHERE id = ?',
      'corrupt-nat18-openai-oauth',
      'openai'
    )
    const fullState = legacyState({
      oauthRecords,
      pendingSessionDeletions: [
        { sessionIds: [pendingSessionId], scopeProjectId: null, createdAt: 1000 }
      ]
    })
    seedState(fullState)
    mocks.failDeleteId = pendingSessionId
    vi.resetModules()

    const api = await createApi()
    expect((await api.provider.getById('legacy-custom-1'))?.apiKey).toBe('')
    const events: AppEvent[] = []
    const off = api.events.subscribe((event) => events.push(event))
    const session = await api.session.create({ title: 'nat18-session' })

    const deleting = api.provider.delete({ id: 'legacy-custom-1' })
    const marking = api.session.markUnread(session.id)
    const granting = api.session.grantAcl({
      id: session.id,
      target: '/granted/nat18',
      access: 'read'
    })
    await expect(deleting).resolves.toEqual({ success: true })
    await expect(marking).resolves.toEqual({ success: true })
    await expect(granting).resolves.toMatchObject({ success: true })
    expect(providerEvents(events)).toHaveLength(1)
    const merged = JSON.parse(mocks.files.get(STATE_FILE)!) as Record<string, unknown>
    expect(merged.providers).toEqual(fullState.providers)
    expect(merged.models).toEqual(fullState.models)
    expect(merged.oauthRecords).toEqual(fullState.oauthRecords)
    expect(merged.unreadSessionIds).toEqual(['unread-keep', session.id])
    expect(merged.aclEntries).toEqual([
      makeAclEntry('session-keep', 1),
      expect.objectContaining({ sessionId: session.id, target: '/granted/nat18' })
    ])
    expect(merged.pendingSessionDeletions).toEqual([
      { sessionIds: [pendingSessionId], scopeProjectId: null, createdAt: 1000 }
    ])

    await db.exec(
      'CREATE TRIGGER test_ignore_provider_delete BEFORE DELETE ON providers BEGIN SELECT RAISE(IGNORE); END'
    )
    await expect(api.provider.delete({ id: 'legacy-custom-2' })).rejects.toThrow()
    expect(JSON.parse(mocks.files.get(STATE_FILE)!).providers).toEqual(fullState.providers)
    expect(providerRows().some((row) => row.id === 'legacy-custom-2')).toBe(true)
    await db.exec('DROP TRIGGER test_ignore_provider_delete')

    await db.run('DELETE FROM providers WHERE id = ?', 'legacy-custom-2')
    await expect(api.provider.delete({ id: 'legacy-custom-2' })).resolves.toEqual({
      success: false
    })
    await expect(api.provider.delete({ id: 'openai' })).resolves.toEqual({ success: false })
    expect(providerEvents(events)).toHaveLength(1)
    const afterFailures = JSON.parse(mocks.files.get(STATE_FILE)!) as Record<string, unknown>
    expect(afterFailures.providers).toEqual(fullState.providers)
    expect(afterFailures.models).toEqual(fullState.models)
    expect(afterFailures.oauthRecords).toEqual(fullState.oauthRecords)
    expect(afterFailures.unreadSessionIds).toContain(session.id)
    expect(
      (afterFailures.aclEntries as Array<{ sessionId?: string; target?: string }>).some(
        (entry) => entry.sessionId === session.id && entry.target === '/granted/nat18'
      )
    ).toBe(true)
    expect(afterFailures.pendingSessionDeletions).toEqual([
      { sessionIds: [pendingSessionId], scopeProjectId: null, createdAt: 1000 }
    ])
    off()
  })
})
