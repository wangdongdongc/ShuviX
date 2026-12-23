import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { getBuiltinModels } from '@earendil-works/pi-ai/providers/all'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { AppEvent } from '@shuvix/chat-protocol/appEvents'
import type { ProviderInfo, ProviderModelInfo } from '@shuvix/chat-protocol/types/provider'
import type { SandboxStatus } from '../../runtime/iosUnkernelExecDriver'
import {
  isSettled,
  makeAclEntry,
  makeState,
  readStateFile,
  STATE_FILE
} from './support/iosProjectFixtures'
import { deferred } from './support/iosSqliteHarness'

const IOS_PROVIDERS_FILE = 'ios-providers.json'
const PROVIDER_LEGACY_MIGRATION_KEY = 'provider.iosLegacyMigration.v1'
const KEY_SENTINEL = 'fake-preview-provider-key-sentinel'
const OAUTH_ACCESS_SENTINEL = 'fake-preview-oauth-access-sentinel'
const OAUTH_REFRESH_SENTINEL = 'fake-preview-oauth-refresh-sentinel'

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
    native: false,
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
          saveOAuth: (providerRowId: string, json: string) => Promise<void>
          clearOAuth: (providerRowId: string) => Promise<void>
          saveApiKey: (providerRowId: string, apiKey: string) => Promise<void>
          readOAuth: (providerRowId: string) => string | undefined
        }
      | undefined,
    failStateWrites: 0,
    failAnyStateWrites: 0,
    codecRootUnavailable: false,
    failDeleteId: undefined as string | undefined,
    reset() {
      files.clear()
      status = { phase: 'idle' }
      this.registry = undefined
      this.credentialPort = undefined
      this.failStateWrites = 0
      this.failAnyStateWrites = 0
      this.codecRootUnavailable = false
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
  registerPlugin: () => ({ openExternal: vi.fn(async () => ({ success: true })) })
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

vi.mock('../iosProviderSecrets', async () => {
  const throwRootUnavailable = async (): Promise<never> => {
    const { ProviderSecretUnavailableError } = await import('@shuvix/app-storage')
    throw new ProviderSecretUnavailableError('preview root key unavailable')
  }
  const codec = {
    encrypt: async (plaintext: string) => {
      if (mocks.codecRootUnavailable) await throwRootUnavailable()
      return plaintext ? `fake-enc:${btoa(plaintext)}` : ''
    },
    decrypt: async (ciphertext: string) => {
      if (mocks.codecRootUnavailable) await throwRootUnavailable()
      if (!ciphertext) return undefined
      if (!ciphertext.startsWith('fake-enc:')) throw new Error('corrupt preview ciphertext')
      try {
        return atob(ciphertext.slice('fake-enc:'.length)) || undefined
      } catch {
        throw new Error('corrupt preview ciphertext')
      }
    }
  }
  return {
    createPreviewProviderSecretCodec: () => codec,
    createNativeProviderSecretCodec: () => codec,
    createIosProviderSecretCodec: () => codec
  }
})

vi.mock('@shuvix/agent-runtime', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@shuvix/agent-runtime')>()
  return {
    ...actual,
    createModelRegistry: vi.fn((options: Parameters<typeof actual.createModelRegistry>[0]) => {
      const registry = actual.createModelRegistry(options)
      mocks.credentialPort = options.port as typeof mocks.credentialPort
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

async function createApi(): Promise<ShuviXAPI> {
  const { createIosWindowApi } = await import('../iosApiBridge')
  return (await createIosWindowApi()) as unknown as ShuviXAPI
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
      legacyProvider({
        id: 'legacy-custom-builtin-name',
        name: 'openai',
        apiKey: '',
        sortOrder: 9
      }),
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
      },
      {
        id: 'anthropic',
        name: 'anthropic',
        displayName: 'Anthropic',
        apiKey: '',
        baseUrl: '',
        apiProtocol: 'anthropic-messages',
        metadata: '{}',
        isBuiltin: 1,
        isEnabled: 0,
        sortOrder: 1,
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

function parseProvidersFile(): {
  providers: ProviderInfo[]
  models: ProviderModelInfo[]
  settings: Record<string, string>
} {
  const raw = mocks.files.get(IOS_PROVIDERS_FILE)
  expect(raw).toBeTruthy()
  return JSON.parse(raw!) as {
    providers: ProviderInfo[]
    models: ProviderModelInfo[]
    settings: Record<string, string>
  }
}

function providerEvents(events: AppEvent[]): AppEvent[] {
  return events.filter((event) => event.type === 'providers.changed')
}

function updatePreviewProviderField(
  providerId: string,
  field: 'apiKey' | 'oauth',
  value: string
): void {
  const raw = JSON.parse(mocks.files.get(IOS_PROVIDERS_FILE)!) as {
    providers: Array<Record<string, unknown>>
    models: unknown[]
    settings: Record<string, string>
  }
  const row = raw.providers.find((provider) => provider.id === providerId)
  expect(row).toBeTruthy()
  row![field] = value
  mocks.files.set(IOS_PROVIDERS_FILE, JSON.stringify(raw, null, 2))
}

function previewProviderRaw(providerId: string): Record<string, unknown> {
  const raw = JSON.parse(mocks.files.get(IOS_PROVIDERS_FILE)!) as {
    providers: Array<Record<string, unknown>>
  }
  const row = raw.providers.find((provider) => provider.id === providerId)
  expect(row).toBeTruthy()
  return row!
}

async function addCustomProvider(api: ShuviXAPI): Promise<ProviderInfo> {
  return api.provider.add({
    name: 'Acme Local',
    baseUrl: 'https://acme.local/v1',
    apiKey: KEY_SENTINEL,
    apiProtocol: 'openai-completions',
    metadata: '{}'
  })
}

beforeEach(() => {
  vi.resetModules()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  mocks.reset()
})

describe('iOS provider · preview 存储来源与旧 state 三键隔离', () => {
  it('PV-PRV-00 旧 ios-state.json 的 providers/models/oauthRecords 不再导入也不剥键，ProviderService 只读写 ios-providers.json', async () => {
    const legacy = legacyState()
    seedState(legacy)
    const api = await createApi()

    const all = await api.provider.listAll()
    expect(all.some((p) => p.id === 'legacy-custom-1')).toBe(false)
    // 文件里的旧三键原样保留（不当作配置源，也不做迁移剥离），其余 state 字段照常可用
    const state = JSON.parse(mocks.files.get(STATE_FILE)!)
    expect(state.providers).toEqual(legacy.providers)
    expect(state.models).toEqual(legacy.models)
    expect(state.oauthRecords).toEqual(legacy.oauthRecords)
    expect(state.unknownField).toEqual({ keep: 'yes' })

    const added = await addCustomProvider(api)
    expect((await api.provider.getById(added.id))?.apiKey).toBe(KEY_SENTINEL)
    expect(mocks.files.get(IOS_PROVIDERS_FILE)).toContain(added.id)
  })

  it('PV-PRV-05 坏 ios-providers.json fail-closed，不覆盖旧 state 与坏 provider 文件', async () => {
    const state = legacyState()
    seedState(state)
    mocks.files.set(IOS_PROVIDERS_FILE, '{broken providers')
    await expect(createApi()).rejects.toThrow('Invalid preview provider storage')

    expect(mocks.files.get(IOS_PROVIDERS_FILE)).toBe('{broken providers')
    const rawState = JSON.parse(mocks.files.get(STATE_FILE)!) as Record<string, unknown>
    expect(rawState.providers).toBeDefined()
    expect(rawState.models).toBeDefined()
    expect(rawState.oauthRecords).toBeDefined()
  })
})

describe('iOS provider · preview CRUD、能力、默认模型与同步', () => {
  it('PV-PRV-06 CRUD/内置保护/级联删除/真实 LiteLLM 能力/事件只发一次', async () => {
    seedState(makeState())
    const api = await createApi()
    const events: AppEvent[] = []
    const off = api.events.subscribe((event) => events.push(event))

    const all = await api.provider.listAll()
    const builtin = all.find((provider) => provider.isBuiltin === 1)!
    expect(builtin).toBeTruthy()
    const eventsBefore = providerEvents(events).length

    await expect(api.provider.delete({ id: builtin.id })).resolves.toEqual({ success: false })
    expect(providerEvents(events)).toHaveLength(eventsBefore)

    const added = await addCustomProvider(api)
    expect(added).toMatchObject({
      name: 'Acme Local',
      apiKey: KEY_SENTINEL,
      isBuiltin: 0,
      isEnabled: 1
    })
    expect(providerEvents(events)).toHaveLength(eventsBefore + 1)

    await expect(
      api.provider.updateConfig({ id: added.id, name: 'Acme Renamed', apiProtocol: undefined })
    ).resolves.toEqual({ success: true })
    expect(providerEvents(events)).toHaveLength(eventsBefore + 2)

    await expect(api.provider.toggleEnabled({ id: added.id, isEnabled: false })).resolves.toEqual({
      success: true
    })
    expect((await api.provider.getById(added.id))?.isEnabled).toBe(0)
    expect(providerEvents(events)).toHaveLength(eventsBefore + 3)

    await expect(api.provider.toggleEnabled({ id: added.id, isEnabled: true })).resolves.toEqual({
      success: true
    })
    expect(providerEvents(events)).toHaveLength(eventsBefore + 4)

    await expect(
      api.provider.addModel({ providerId: added.id, modelId: 'gpt-4o-mini' })
    ).resolves.toEqual({ success: true })
    expect(providerEvents(events)).toHaveLength(eventsBefore + 5)
    const models = await api.provider.listModels(added.id)
    expect(models).toHaveLength(1)
    const caps = JSON.parse(models[0].capabilities) as Record<string, unknown>
    expect(Object.keys(caps).length).toBeGreaterThan(0)
    expect(caps).toMatchObject({ maxInputTokens: expect.any(Number) })

    await expect(
      api.provider.updateModelCapabilities({
        id: models[0].id,
        capabilities: { vision: true, maxOutputTokens: 4096 }
      })
    ).resolves.toEqual({ success: true })
    const patchedCaps = JSON.parse((await api.provider.listModels(added.id))[0].capabilities)
    expect(patchedCaps).toMatchObject({ maxOutputTokens: 4096 })
    expect(providerEvents(events)).toHaveLength(eventsBefore + 6)

    await expect(
      api.provider.addModel({ providerId: added.id, modelId: 'second-model' })
    ).resolves.toEqual({ success: true })
    expect(providerEvents(events)).toHaveLength(eventsBefore + 7)

    await expect(api.provider.delete({ id: added.id })).resolves.toEqual({ success: true })
    expect(await api.provider.getById(added.id)).toBeUndefined()
    expect(await api.provider.listModels(added.id)).toEqual([])
    expect(parseProvidersFile().models.some((model) => model.providerId === added.id)).toBe(false)
    expect(providerEvents(events)).toHaveLength(eventsBefore + 8)

    await expect(api.provider.delete({ id: 'missing' })).resolves.toEqual({ success: false })
    expect(providerEvents(events)).toHaveLength(eventsBefore + 8)
    off()
  })

  it('PV-PRV-07 默认模型只使用已配置且启用/存在模型的 provider+model，缺失/禁用不回退首个可用模型', async () => {
    seedState(makeState())
    const api = await createApi()
    const provider = await addCustomProvider(api)
    await api.provider.addModel({ providerId: provider.id, modelId: 'configured-model' })
    const other = await api.provider.add({
      name: 'Other Local',
      baseUrl: 'https://other.local/v1',
      apiKey: '',
      apiProtocol: 'openai-completions'
    })
    await api.provider.addModel({ providerId: other.id, modelId: 'first-available-model' })
    const model = (await api.provider.listModels(provider.id))[0]

    await api.settings.set({ key: 'general.defaultProvider', value: provider.id })
    await api.settings.set({ key: 'general.defaultModel', value: 'configured-model' })
    await expect(api.agent.newSessionDefaults({})).resolves.toMatchObject({
      provider: provider.id,
      model: 'configured-model'
    })

    await api.provider.toggleModelEnabled({ id: model.id, isEnabled: false })
    const disabledModel = await api.agent.newSessionDefaults({})
    expect(disabledModel.provider).toBe('')
    expect(disabledModel.model).toBe('')

    await api.provider.toggleModelEnabled({ id: model.id, isEnabled: true })
    await api.provider.toggleEnabled({ id: provider.id, isEnabled: false })
    const disabledProvider = await api.agent.newSessionDefaults({})
    expect(disabledProvider.provider).toBe('')
    expect(disabledProvider.model).toBe('')

    await api.provider.toggleEnabled({ id: provider.id, isEnabled: true })
    await api.settings.set({ key: 'general.defaultModel', value: 'missing-model' })
    const missingModel = await api.agent.newSessionDefaults({})
    expect(missingModel.provider).toBe('')
    expect(missingModel.model).toBe('')
  })

  it('PV-PRV-08 sync 401/auth 错误安全：不泄露 key、响应体、URL，且不写模型/不发事件', async () => {
    seedState(makeState())
    const api = await createApi()
    const provider = await addCustomProvider(api)
    const events: AppEvent[] = []
    const off = api.events.subscribe((event) => events.push(event))
    const bodySentinel = `upstream echoes ${KEY_SENTINEL} and bearer`
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: RequestInit) => {
        expect(JSON.stringify(init?.headers ?? {})).toContain(KEY_SENTINEL)
        return new Response(bodySentinel, { status: 401 })
      })
    )
    const writeBefore = mocks.files.get(IOS_PROVIDERS_FILE)

    const error = (await api.provider
      .syncModels({ providerId: provider.id })
      .catch((reason) => reason)) as Error & { code?: string; status?: number }
    expect(error).toBeTruthy()
    expect(String(error)).toContain('HTTP 401')
    expect(String(error)).not.toContain(KEY_SENTINEL)
    expect(String(error)).not.toContain(bodySentinel)
    expect(String(error)).not.toContain('acme.local')
    expect(error.status).toBe(401)
    expect(error.code).toBe('http')
    expect(await api.provider.listModels(provider.id)).toEqual([])
    expect(mocks.files.get(IOS_PROVIDERS_FILE)).toBe(writeBefore)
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
    expect((await api.provider.listModels(provider.id)).map((model) => model.modelId)).toEqual([
      'remote-a'
    ])
    expect(providerEvents(events)).toHaveLength(1)
    off()
  })

  it('PV-PRV-09 listClassifierModels 与 listAvailableModels 一致，且不出现 configShare/MCP/TTS 假条目', async () => {
    seedState(makeState())
    const api = await createApi()
    const provider = await addCustomProvider(api)
    await api.provider.addModel({ providerId: provider.id, modelId: 'custom-model' })

    const classifier = await (
      api.provider as unknown as {
        listClassifierModels: () => Promise<unknown[]>
      }
    ).listClassifierModels()

    const available = await api.provider.listAvailableModels()
    expect(available).toHaveLength(1)
    expect(available[0]).toMatchObject({
      providerId: provider.id,
      modelId: 'custom-model',
      providerName: 'Acme Local'
    })
    expect(classifier).toEqual(available)
    const labels = available.map((row) => `${row.providerName} ${row.modelId}`.toLowerCase())
    expect(labels.some((label) => label.includes('configshare'))).toBe(false)
    expect(labels.some((label) => label.includes('mcp'))).toBe(false)
    expect(labels.some((label) => label.includes('tts'))).toBe(false)
    const all = await api.provider.listAll()
    expect(all.some((row) => row.name.toLowerCase().includes('configshare'))).toBe(false)
    expect(all.some((row) => row.name.toLowerCase().includes('mcp'))).toBe(false)
    expect(all.some((row) => row.name.toLowerCase().includes('tts'))).toBe(false)
  })

  it('PV-PRV-10 注册表刷新失败进入 pending，经 provider 读取重试不二次事件/写入', async () => {
    seedState(makeState())
    const api = await createApi()
    const provider = await addCustomProvider(api)
    const registry = mocks.registry!
    const refresh = vi
      .spyOn(registry, 'refresh')
      .mockRejectedValueOnce(new Error('registry offline refresh'))
    const events: AppEvent[] = []
    const off = api.events.subscribe((event) => events.push(event))

    await expect(
      api.provider.updateConfig({ id: provider.id, baseUrl: 'https://acme.local/v2' })
    ).resolves.toEqual({ success: true })
    expect(refresh).toHaveBeenCalledTimes(1)
    expect(providerEvents(events)).toHaveLength(1)
    const fileAfterWrite = mocks.files.get(IOS_PROVIDERS_FILE)
    const logs = await api.appLog.tail(null)
    expect(logs.text).toContain('refresh-registry')
    expect(logs.text).not.toContain(KEY_SENTINEL)

    refresh.mockResolvedValue(undefined)
    const list = await api.provider.listAll()
    expect(list.find((row) => row.id === provider.id)?.baseUrl).toBe('https://acme.local/v2')
    expect(refresh).toHaveBeenCalledTimes(2)
    expect(providerEvents(events)).toHaveLength(1)
    expect(mocks.files.get(IOS_PROVIDERS_FILE)).toBe(fileAfterWrite)

    await api.provider.getById(provider.id)
    expect(refresh).toHaveBeenCalledTimes(2)
    expect(providerEvents(events)).toHaveLength(1)
    off()
  })
})

describe('iOS provider · preview OAuth 与凭据所有权', () => {
  it('PV-PRV-11 OAuth 登录只经共享端口写凭据、不自动启用/不二次写、事件恰好一次', async () => {
    seedState(makeState())
    const api = await createApi()
    const xai = (await api.provider.listAll()).find((row) => row.id === 'xai')!
    expect(xai).toBeTruthy()
    const modelsBefore = parseProvidersFile().models.filter((model) => model.providerId === xai.id)
    const events: AppEvent[] = []
    const off = api.events.subscribe((event) => events.push(event))
    const xaiFlow = mocks.registry!.models.getProvider('xai')!.auth!.oauth!
    const login = vi.spyOn(xaiFlow, 'login').mockResolvedValueOnce({
      type: 'oauth',
      access: OAUTH_ACCESS_SENTINEL,
      refresh: OAUTH_REFRESH_SENTINEL,
      expires: 9_999_999_999_999
    })

    await expect(api.provider.oauthLogin(xai.id)).resolves.toMatchObject({ success: true })
    expect(login).toHaveBeenCalledTimes(1)
    expect(providerEvents(events)).toHaveLength(1)
    const after = await api.provider.getById(xai.id)
    expect(after?.isEnabled).toBe(xai.isEnabled)
    expect(after?.apiKey).toBe(xai.apiKey)
    const stored = parseProvidersFile()
    expect(stored.providers.find((row) => row.id === xai.id)?.isEnabled).toBe(xai.isEnabled)
    expect(stored.models.filter((model) => model.providerId === xai.id)).toEqual(modelsBefore)
    const storedXai = stored.providers.find((row) => row.id === xai.id) as unknown as {
      oauth?: string
    }
    expect(storedXai?.oauth?.toLowerCase() ?? '').not.toContain(OAUTH_ACCESS_SENTINEL)

    await expect(api.provider.oauthStatus(xai.id)).resolves.toMatchObject({
      supported: true,
      connected: true,
      pending: false
    })
    const status = await api.provider.oauthStatus(xai.id)
    expect(status.expiresAt).toBe(9_999_999_999_999)
    const stateRaw = mocks.files.get(STATE_FILE)
    expect(stateRaw).toBeTruthy()
    const state = JSON.parse(stateRaw!) as Record<string, unknown>
    expect(stateRaw).not.toContain(OAUTH_ACCESS_SENTINEL)
    off()
  })

  it('PV-PRV-12 OAuth 登出清理失败拒绝且零事件；成功登出清除凭据但保留 API key', async () => {
    seedState(makeState())
    const api = await createApi()
    const provider = (await api.provider.getById('openai'))!
    await mocks.credentialPort!.saveApiKey(provider.id, KEY_SENTINEL)
    await mocks.credentialPort!.saveOAuth(
      provider.id,
      JSON.stringify({
        type: 'oauth',
        access: OAUTH_ACCESS_SENTINEL,
        refresh: OAUTH_REFRESH_SENTINEL,
        expires: 9_999_999_999_999
      })
    )
    const events: AppEvent[] = []
    const off = api.events.subscribe((event) => events.push(event))
    const logout = vi
      .spyOn(mocks.registry!.credentialStore, 'delete')
      .mockRejectedValueOnce(new Error('keychain clear failed'))

    await expect(api.provider.oauthLogout(provider.id)).rejects.toThrow()
    expect(providerEvents(events)).toEqual([])
    expect((await api.provider.getById(provider.id))?.apiKey).toBe(KEY_SENTINEL)

    logout.mockRestore()
    await expect(api.provider.oauthLogout(provider.id)).resolves.toEqual({ success: true })
    expect(providerEvents(events)).toHaveLength(1)
    const afterLogout = await api.provider.getById(provider.id)
    expect(afterLogout?.apiKey).toBe(KEY_SENTINEL)
    expect(afterLogout?.oauthConnected).toBe(0)
    const stored = parseProvidersFile().providers.find((row) => row.id === provider.id)!
    expect(stored.apiKey).not.toBe(KEY_SENTINEL)
    expect((stored as unknown as { oauth?: string }).oauth).toBe('')
    off()
  })
})

describe('iOS provider · I1/I2/I3/I4 回归', () => {
  it('PV-PRV-15 缺 provider 文件 fresh 启动正常 seed 内置 provider 并落 ios-providers.json，不写 ios-state.json', async () => {
    const api = await createApi()
    const all = await api.provider.listAll()
    expect(all.some((row) => row.isBuiltin === 1)).toBe(true)
    expect(parseProvidersFile().providers.length).toBeGreaterThan(0)
    expect(mocks.files.has(STATE_FILE)).toBe(false)
  })

  it('PV-PRV-16 I3 无变化 toggle/update/未知 ID 在 JSON 写被拒绝时成功且零 JSON 写', async () => {
    seedState(makeState())
    const api = await createApi()
    const all = await api.provider.listAll()
    const provider = all.find((row) => row.isBuiltin === 0) ?? all[0]
    const models = await api.provider.listModels(provider.id)
    const model = models[0]
    const existing = parseProvidersFile()
    const fileBefore = mocks.files.get(IOS_PROVIDERS_FILE)
    const writeCallsBefore = mocks.write.mock.calls.filter(
      ([path]) => path === IOS_PROVIDERS_FILE
    ).length
    const originalWrite = mocks.write.getMockImplementation()!
    mocks.write.mockImplementation(async (path: string, text: string) => {
      if (path === IOS_PROVIDERS_FILE) throw new Error('preview provider JSON write denied')
      return originalWrite(path, text)
    })

    await expect(
      api.provider.toggleEnabled({ id: provider.id, isEnabled: provider.isEnabled === 1 })
    ).resolves.toEqual({ success: true })
    await expect(
      api.provider.updateConfig({
        id: provider.id,
        name: provider.name,
        baseUrl: provider.baseUrl,
        apiKey: provider.apiKey,
        apiProtocol: provider.apiProtocol,
        metadata: provider.metadata
      })
    ).resolves.toEqual({ success: true })
    await expect(
      api.provider.updateConfig({ id: 'missing-provider', name: 'No Such' })
    ).resolves.toEqual({ success: false })
    await expect(
      api.provider.toggleEnabled({ id: 'missing-provider', isEnabled: true })
    ).resolves.toEqual({ success: false })
    await expect(api.provider.delete({ id: 'missing-provider' })).resolves.toEqual({
      success: false
    })
    await expect(
      api.provider.addModel({ providerId: 'missing-provider', modelId: 'm' })
    ).resolves.toEqual({ success: false })
    if (model) {
      await expect(
        api.provider.toggleModelEnabled({ id: model.id, isEnabled: model.isEnabled === 1 })
      ).resolves.toEqual({ success: true })
      await expect(
        api.provider.toggleModelEnabled({ id: 'missing-model', isEnabled: true })
      ).resolves.toEqual({ success: false })
      await expect(api.provider.deleteModel('missing-model')).resolves.toEqual({ success: false })
      await expect(
        api.provider.updateModelCapabilities({
          id: model.id,
          capabilities: JSON.parse(model.capabilities || '{}')
        })
      ).resolves.toEqual({ success: true })
    }

    expect(mocks.write.mock.calls.filter(([path]) => path === IOS_PROVIDERS_FILE).length).toBe(
      writeCallsBefore
    )
    expect(mocks.files.get(IOS_PROVIDERS_FILE)).toBe(fileBefore)
    expect(parseProvidersFile()).toEqual(existing)
    mocks.write.mockImplementation(originalWrite)
  })

  it('PV-PRV-17 I3 重建/无变更初始化在 provider JSON 写被拒绝时成功且不重写', async () => {
    seedState(makeState())
    const first = await createApi()
    await first.provider.listAll()
    const fileBefore = mocks.files.get(IOS_PROVIDERS_FILE)
    const writeCallsBefore = mocks.write.mock.calls.filter(
      ([path]) => path === IOS_PROVIDERS_FILE
    ).length
    const originalWrite = mocks.write.getMockImplementation()!
    mocks.write.mockImplementation(async (path: string, text: string) => {
      if (path === IOS_PROVIDERS_FILE) throw new Error('no-op init write denied')
      return originalWrite(path, text)
    })
    vi.resetModules()
    const second = await createApi()
    await second.provider.listAll()
    expect(mocks.files.get(IOS_PROVIDERS_FILE)).toBe(fileBefore)
    expect(mocks.write.mock.calls.filter(([path]) => path === IOS_PROVIDERS_FILE).length).toBe(
      writeCallsBefore
    )
    mocks.write.mockImplementation(originalWrite)
  })

  it('PV-PRV-18 I3 已存在但零字节 ios-providers.json fail-closed，不覆盖也不清理 state', async () => {
    const stateRaw = JSON.stringify(legacyState(), null, 2)
    mocks.files.set(STATE_FILE, stateRaw)
    mocks.files.set(IOS_PROVIDERS_FILE, '')
    await expect(createApi()).rejects.toThrow('Invalid preview provider storage')
    expect(mocks.files.get(IOS_PROVIDERS_FILE)).toBe('')
    expect(mocks.files.get(STATE_FILE)).toBe(stateRaw)
  })

  it('PV-PRV-13b I2 真实 ModelRegistry 路径使用 pi canonical 目录，目录外旧用户模型 ID/capabilities/sortOrder 保持', async () => {
    const canonical = getBuiltinModels(
      'openai' as Parameters<typeof getBuiltinModels>[0]
    ) as unknown as Array<{ id: string }>
    expect(canonical.length).toBeGreaterThan(0)
    const canonicalIds = canonical.map((model) => model.id)
    const oldModel = {
      id: 'old-user-outside-model-id',
      providerId: 'openai',
      modelId: 'outside-pi-catalog-model-v1',
      isEnabled: 1,
      sortOrder: 77,
      capabilities: '{"vision":true,"maxInputTokens":4321}'
    }
    mocks.files.set(
      IOS_PROVIDERS_FILE,
      JSON.stringify(
        {
          providers: [
            {
              id: 'openai',
              name: 'openai',
              displayName: 'OpenAI',
              apiKey: '',
              baseUrl: '',
              apiProtocol: 'openai-responses',
              metadata: '{}',
              isBuiltin: 1,
              isEnabled: 0,
              sortOrder: 0,
              createdAt: 50,
              updatedAt: 60,
              oauth: ''
            }
          ],
          models: [oldModel],
          settings: { [PROVIDER_LEGACY_MIGRATION_KEY]: 'done' }
        },
        null,
        2
      )
    )
    mocks.files.set(STATE_FILE, JSON.stringify({ unreadSessionIds: [] }))

    const api = await createApi()
    const models = await api.provider.listModels('openai')
    expect(models.find((model) => model.id === oldModel.id)).toMatchObject(oldModel)
    const ids = new Set(models.map((model) => model.modelId))
    expect(canonicalIds.every((id) => ids.has(id))).toBe(true)
    // 目录外模型没有被移除或改写，canonical 模型按 pi 输入新增为停用行。
    expect(
      models
        .filter((model) => canonicalIds.includes(model.modelId))
        .every((model) => model.isEnabled === 0)
    ).toBe(true)
    expect(models).toHaveLength(canonicalIds.length + 1)
    expect(models.find((model) => model.modelId === oldModel.modelId)).toMatchObject({
      id: oldModel.id,
      capabilities: oldModel.capabilities,
      sortOrder: 77,
      isEnabled: 1
    })
  })

  it('PV-PRV-13c I4 capacitor 源配置与已同步配置均禁用日志，SceneDelegate 关闭 CAPLog', () => {
    const sourcePath = fileURLToPath(new URL('../../../capacitor.config.ts', import.meta.url))
    const source = readFileSync(sourcePath, 'utf8')
    expect(source).toMatch(/loggingBehavior:\s*'none'/)
    const syncedPath = fileURLToPath(
      new URL('../../../ios/App/App/capacitor.config.json', import.meta.url)
    )
    if (existsSync(syncedPath)) {
      const synced = JSON.parse(readFileSync(syncedPath, 'utf8')) as Record<string, unknown>
      expect(synced.loggingBehavior).toBe('none')
    }
    const scenePath = fileURLToPath(
      new URL('../../../ios/App/App/SceneDelegate.swift', import.meta.url)
    )
    expect(readFileSync(scenePath, 'utf8')).toContain('CAPLog.enableLogging = false')
  })
})

describe('iOS provider · preview 坏凭据隔离与同进程修复', () => {
  it('PV-PRV-19 单行坏密文只隔离该字段，状态写/重开正常，坏密文原样保留且不落明文', async () => {
    const first = await createApi()
    const target = await first.provider.add({
      name: 'Corrupt Target',
      baseUrl: 'https://corrupt-target.local/v1',
      apiKey: KEY_SENTINEL,
      apiProtocol: 'openai-completions'
    })
    const other = await first.provider.add({
      name: 'Other Isolated',
      baseUrl: 'https://other-isolated.local/v1',
      apiKey: 'fake-other-key-sentinel',
      apiProtocol: 'openai-completions'
    })
    updatePreviewProviderField(target.id, 'apiKey', 'corrupt-preview-api-key')
    const corruptRaw = mocks.files.get(IOS_PROVIDERS_FILE)!

    vi.resetModules()
    const broken = await createApi()
    expect((await broken.provider.getById(target.id))?.apiKey).toBe('')
    expect((await broken.provider.getById(other.id))?.apiKey).toBe('fake-other-key-sentinel')
    const logs = await broken.appLog.tail(null)
    expect(logs.text).toContain('decrypt-apiKey')
    expect(logs.text).not.toContain(KEY_SENTINEL)

    const s1 = await broken.session.create({ title: 'i5-01-a' })
    const s2 = await broken.session.create({ title: 'i5-01-b' })
    const s3 = await broken.session.create({ title: 'i5-01-c' })
    await expect(broken.session.markUnread(s1.id)).resolves.toEqual({ success: true })
    await expect(broken.session.markRead(s1.id)).resolves.toEqual({ success: true })
    await expect(broken.session.markUnread(s1.id)).resolves.toEqual({ success: true })
    await expect(
      broken.session.grantAcl({ id: s1.id, target: '/granted/i5-01', access: 'read' })
    ).resolves.toMatchObject({ success: true })
    await expect(
      broken.session.grantAcl({ id: s2.id, target: '/granted/i5-01-remove', access: 'write' })
    ).resolves.toMatchObject({ success: true })
    await expect(broken.session.delete(s3.id)).resolves.toEqual({ success: true })
    expect(await broken.session.getById(s3.id)).toBeNull()

    expect(Object.keys(await broken.session.unread())).toContain(s1.id)
    expect(await broken.session.listAcl(s1.id)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ target: '/granted/i5-01', access: 'read' })
      ])
    )
    expect(mocks.files.get(IOS_PROVIDERS_FILE)).toBe(corruptRaw)
    expect(mocks.files.get(IOS_PROVIDERS_FILE)).not.toContain(KEY_SENTINEL)
    expect(mocks.files.get(IOS_PROVIDERS_FILE)).not.toContain('fake-other-key-sentinel')

    vi.resetModules()
    const reopened = await createApi()
    expect(await reopened.session.listAcl(s1.id)).toEqual(
      expect.arrayContaining([expect.objectContaining({ target: '/granted/i5-01' })])
    )
    expect((await reopened.provider.getById(target.id))?.apiKey).toBe('')
    expect((await reopened.provider.getById(other.id))?.apiKey).toBe('fake-other-key-sentinel')
    expect(mocks.files.get(IOS_PROVIDERS_FILE)).toBe(corruptRaw)
  })

  it('PV-PRV-20b I5-03 root Keychain 不可用 fail-closed：拒绝重开并保留旧三键/原 provider 存储', async () => {
    seedState(makeState())
    const base = await createApi()
    await base.provider.add({
      name: 'Root Fail Provider',
      baseUrl: 'https://root-fail.local/v1',
      apiKey: KEY_SENTINEL,
      apiProtocol: 'openai-completions'
    })
    const providersRaw = mocks.files.get(IOS_PROVIDERS_FILE)!
    const legacyRaw = JSON.stringify(legacyState(), null, 2)
    mocks.files.set(STATE_FILE, legacyRaw)
    mocks.codecRootUnavailable = true

    vi.resetModules()
    await expect(createApi()).rejects.toThrow('preview root key unavailable')
    expect(mocks.files.get(STATE_FILE)).toBe(legacyRaw)
    expect(mocks.files.get(IOS_PROVIDERS_FILE)).toBe(providersRaw)
    expect(JSON.parse(providersRaw).providers.length).toBeGreaterThan(0)
  })

  it('PV-PRV-21 同进程 updateConfig 新 key 修复坏密文：不落明文、事件一次、重开一致', async () => {
    const base = await createApi()
    const target = await base.provider.add({
      name: 'Repair Target',
      baseUrl: 'https://repair.local/v1',
      apiKey: KEY_SENTINEL,
      apiProtocol: 'openai-completions'
    })
    updatePreviewProviderField(target.id, 'apiKey', 'corrupt-preview-i601')

    vi.resetModules()
    const api = await createApi()
    expect((await api.provider.getById(target.id))?.apiKey).toBe('')
    const before = parseProvidersFile()
    const events: AppEvent[] = []
    const off = api.events.subscribe((event) => events.push(event))

    await expect(
      api.provider.updateConfig({ id: target.id, apiKey: 'new-preview-key-sentinel' })
    ).resolves.toEqual({ success: true })
    expect((await api.provider.getById(target.id))?.apiKey).toBe('new-preview-key-sentinel')
    expect(providerEvents(events)).toHaveLength(1)
    expect(parseProvidersFile().providers).toHaveLength(before.providers.length)
    expect(previewProviderRaw(target.id).apiKey).not.toBe('corrupt-preview-i601')
    expect(mocks.files.get(IOS_PROVIDERS_FILE)).not.toContain(KEY_SENTINEL)
    expect(mocks.files.get(IOS_PROVIDERS_FILE)).not.toContain('new-preview-key-sentinel')
    off()

    vi.resetModules()
    const reopened = await createApi()
    expect((await reopened.provider.getById(target.id))?.apiKey).toBe('new-preview-key-sentinel')
  })

  it('PV-PRV-21b 修复坏 key 时 provider 文件写失败：拒绝、不改盘、不发事件；重试成功', async () => {
    const base = await createApi()
    const target = await base.provider.add({
      name: 'Atomic Repair Target',
      baseUrl: 'https://atomic-repair.local/v1',
      apiKey: KEY_SENTINEL,
      apiProtocol: 'openai-completions'
    })
    updatePreviewProviderField(target.id, 'apiKey', 'corrupt-preview-i602-key')
    const api = await createApi()
    const rawBefore = mocks.files.get(IOS_PROVIDERS_FILE)!
    const events: AppEvent[] = []
    const off = api.events.subscribe((event) => events.push(event))

    const originalWrite = mocks.write.getMockImplementation()!
    mocks.write.mockImplementation(async (path: string, text: string) => {
      if (path === IOS_PROVIDERS_FILE) throw new Error('preview provider write denied')
      return originalWrite(path, text)
    })
    await expect(
      api.provider.updateConfig({ id: target.id, apiKey: 'failed-repair-key' })
    ).rejects.toThrow('preview provider write denied')
    expect(mocks.files.get(IOS_PROVIDERS_FILE)).toBe(rawBefore)
    expect(providerEvents(events)).toEqual([])
    mocks.write.mockImplementation(originalWrite)

    await expect(
      api.provider.updateConfig({ id: target.id, apiKey: 'repaired-preview-key' })
    ).resolves.toEqual({ success: true })
    expect(providerEvents(events)).toHaveLength(1)
    expect((await api.provider.getById(target.id))?.apiKey).toBe('repaired-preview-key')
    off()
  })
})
