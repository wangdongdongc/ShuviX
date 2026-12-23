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

describe('iOS provider · native 存储来源与旧 state 三键隔离', () => {
  it('NAT-PRV-00 旧 ios-state.json 的 provider 三键不再导入或剥键；native ProviderService 直接加密落 SQLite', async () => {
    const legacy = legacyState()
    seedState(legacy)
    const api = await createApi()

    const rows = providerRows()
    expect(rows.some((r) => r.id === 'legacy-custom-1')).toBe(false)
    const state = JSON.parse(mocks.files.get(STATE_FILE)!)
    expect(state.providers).toEqual(legacy.providers)
    expect(state.models).toEqual(legacy.models)
    expect(state.oauthRecords).toEqual(legacy.oauthRecords)

    const added = await addCustomProvider(api)
    expect((await api.provider.getById(added.id))?.apiKey).toBe(KEY_SENTINEL)
    const addedRow = providerRows().find((r) => r.id === added.id)!
    expect(String(addedRow.apiKey)).toMatch(/^\$SHUVIX_ENC\$v1\$/)
    expect(safeJson(providerRows())).not.toContain(KEY_SENTINEL)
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

describe('iOS provider · native 坏凭据隔离与修复回归', () => {
  it('NAT-PRV-11 单行坏密文只隔离凭据面：会话读写/重开正常（native 未读走 session_unread 持久化），坏密文不改写且无明文', async () => {
    const first = await createApi()
    const target = await first.provider.add({
      name: 'Native Corrupt Target',
      baseUrl: 'https://native-corrupt.local/v1',
      apiKey: KEY_SENTINEL,
      apiProtocol: 'openai-completions'
    })
    const other = await first.provider.add({
      name: 'Native Other Isolated',
      baseUrl: 'https://other-isolated-native.local/v1',
      apiKey: 'fake-other-native-key-sentinel',
      apiProtocol: 'openai-completions'
    })
    const db = await openAppDatabase()
    await db.run(
      'UPDATE providers SET apiKey = ? WHERE id = ?',
      'corrupt-native-i501-cipher',
      target.id
    )
    const corruptRows = safeJson(providerRows())

    vi.resetModules()
    const broken = await createApi()
    expect((await broken.provider.getById(target.id))?.apiKey).toBe('')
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

    expect(Object.keys(await broken.session.unread())).toContain(s1.id)
    expect(await broken.session.listAcl(s1.id)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ target: '/granted/native-i5-01', access: 'read' })
      ])
    )
    expect(safeJson(providerRows())).toBe(corruptRows)
    expect(safeJson(providerRows())).not.toContain(KEY_SENTINEL)
    expect(safeJson(providerRows())).not.toContain('fake-other-native-key-sentinel')

    vi.resetModules()
    const reopened = await createApi()
    expect(Object.keys(await reopened.session.unread())).toContain(s1.id)
    expect(await reopened.session.listAcl(s1.id)).toEqual(
      expect.arrayContaining([expect.objectContaining({ target: '/granted/native-i5-01' })])
    )
    expect((await reopened.provider.getById(target.id))?.apiKey).toBe('')
    expect((await reopened.provider.getById(other.id))?.apiKey).toBe(
      'fake-other-native-key-sentinel'
    )
    expect(safeJson(providerRows())).toBe(corruptRows)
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

  it('NAT-PRV-14 行局部坏密文与根 Keychain 不可用区分：坏行可开且不改盘，根 Key 不可用拒绝初始化', async () => {
    const initial = await createApi()
    const target = await initial.provider.add({
      name: 'Native Row Bad',
      baseUrl: 'https://native-row-bad.local/v1',
      apiKey: KEY_SENTINEL,
      apiProtocol: 'openai-completions'
    })
    const db = await openAppDatabase()
    await db.run('UPDATE providers SET apiKey = ? WHERE id = ?', 'corrupt-native-i503', target.id)
    const rowsCorrupt = safeJson(providerRows())

    vi.resetModules()
    const rowBad = await createApi()
    expect((await rowBad.provider.getById(target.id))?.apiKey).toBe('')
    expect(safeJson(providerRows())).toBe(rowsCorrupt)

    vi.resetModules()
    mocks.rpc.getProviderSecretsKey.mockRejectedValueOnce(new Error('keychain locked'))
    await expect(createApi()).rejects.toThrow('Keychain provider secret key is unavailable')
    expect(safeJson(providerRows())).toBe(rowsCorrupt)
  })

  it('NAT-PRV-15 同进程 updateConfig 新 key 修复坏密文：加密写回 SQLite、不落明文、事件一次、重开一致', async () => {
    const initial = await createApi()
    const target = await initial.provider.add({
      name: 'Native Repair Target',
      baseUrl: 'https://native-repair.local/v1',
      apiKey: KEY_SENTINEL,
      apiProtocol: 'openai-completions'
    })
    const db = await openAppDatabase()
    await db.run('UPDATE providers SET apiKey = ? WHERE id = ?', 'corrupt-native-i601', target.id)

    vi.resetModules()
    const api = await createApi()
    expect((await api.provider.getById(target.id))?.apiKey).toBe('')
    const providerCountBefore = providerRows().length
    const modelCountBefore = modelRows().length
    const events: AppEvent[] = []
    const off = api.events.subscribe((event) => events.push(event))

    await expect(
      api.provider.updateConfig({ id: target.id, apiKey: 'new-native-key-sentinel' })
    ).resolves.toEqual({ success: true })
    expect((await api.provider.getById(target.id))?.apiKey).toBe('new-native-key-sentinel')
    expect(providerEvents(events)).toHaveLength(1)
    expect(providerRows()).toHaveLength(providerCountBefore)
    expect(modelRows()).toHaveLength(modelCountBefore)
    const repairedRow = providerRows().find((row) => row.id === target.id)!
    expect(String(repairedRow.apiKey)).toMatch(/^\$SHUVIX_ENC\$v1\$/)
    expect(safeJson(providerRows())).not.toContain(KEY_SENTINEL)
    expect(safeJson(providerRows())).not.toContain('new-native-key-sentinel')
    off()

    vi.resetModules()
    const reopened = await createApi()
    expect((await reopened.provider.getById(target.id))?.apiKey).toBe('new-native-key-sentinel')
    expect(safeJson(providerRows())).not.toContain('new-native-key-sentinel')
  })
})
