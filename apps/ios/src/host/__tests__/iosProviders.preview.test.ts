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
          models: {
            getModels: ReturnType<typeof vi.fn>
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

describe('iOS provider · preview 旧 state 导入与清理', () => {
  it('PV-PRV-01 导入 providers/models/oauthRecords，保留内置历史协议与改名规则，同事务写 marker，清理仅剥三键', async () => {
    seedState(legacyState())
    const api = await createApi()

    const providers = await api.provider.listAll()
    const byId = new Map(providers.map((provider) => [provider.id, provider]))
    expect(byId.get('legacy-custom-1')?.name).toBe('Acme Local')
    expect(byId.get('legacy-custom-1')?.apiKey).toBe(KEY_SENTINEL)
    expect(byId.get('legacy-custom-2')?.name).toBe('Acme Local (2)')
    expect(byId.get('legacy-custom-builtin-name')?.name).toBe('openai (2)')
    expect(byId.get('openai')).toMatchObject({
      name: 'openai',
      isBuiltin: 1,
      apiProtocol: 'openai-responses'
    })
    expect(byId.get('anthropic')).toMatchObject({
      name: 'anthropic',
      isBuiltin: 1,
      apiProtocol: 'anthropic-messages'
    })
    expect(providers.some((provider) => provider.name === 'configShare')).toBe(false)
    expect(providers.some((provider) => provider.name === 'mcp')).toBe(false)
    expect(providers.some((provider) => provider.name === 'tts')).toBe(false)

    const models = await api.provider.listModels('legacy-custom-1')
    expect(models).toMatchObject([
      {
        id: 'legacy-model-1',
        modelId: 'legacy-model',
        isEnabled: 1,
        capabilities: '{"vision":true}'
      }
    ])
    expect((await api.provider.listModels('openai')).map((model) => model.modelId)).toContain(
      'gpt-legacy'
    )

    const openai = byId.get('openai')!
    expect(openai.oauthConnected).toBe(1)
    const stored = parseProvidersFile()
    expect(stored.settings[PROVIDER_LEGACY_MIGRATION_KEY]).toBe('done')
    expect(stored.providers.find((row) => row.id === 'legacy-custom-1')?.apiKey).not.toContain(
      KEY_SENTINEL
    )
    expect(stored.providers.find((row) => row.id === 'openai')?.apiKey).toBe('')
    expect(JSON.stringify(stored)).not.toContain(KEY_SENTINEL)
    expect(JSON.stringify(stored)).not.toContain(OAUTH_ACCESS_SENTINEL)
    expect(JSON.stringify(stored)).not.toContain(OAUTH_REFRESH_SENTINEL)

    const rawState = mocks.files.get(STATE_FILE)
    expect(rawState).toBeTruthy()
    const state = JSON.parse(rawState!) as Record<string, unknown>
    expect(state).not.toHaveProperty('providers')
    expect(state).not.toHaveProperty('models')
    expect(state).not.toHaveProperty('oauthRecords')
    expect(state.unreadSessionIds).toEqual(['unread-keep'])
    expect(state.aclEntries).toEqual([makeAclEntry('session-keep', 1)])
    expect(state.unknownField).toEqual({ keep: 'yes' })
    expect(rawState).not.toContain(KEY_SENTINEL)
    expect(rawState).not.toContain(OAUTH_ACCESS_SENTINEL)
    expect(mocks.files.has(IOS_PROVIDERS_FILE)).toBe(true)
  })

  it('PV-PRV-02 marker 已存在时再次出现旧三键不重导、不覆盖已修改数据', async () => {
    seedState(legacyState())
    const api = await createApi()
    const created = await api.provider.add({
      name: 'Extra Local',
      baseUrl: 'https://extra.local/v1',
      apiKey: '',
      apiProtocol: 'openai-completions'
    })
    await api.provider.updateConfig({ id: created.id, name: 'Renamed After Import' })
    const before = await api.provider.listAll()
    const storedBefore = parseProvidersFile()

    seedState(legacyState({ providers: [legacyProvider({ name: 'Should Not Import' })] }))
    vi.resetModules()
    const reloaded = await createApi()
    const after = await reloaded.provider.listAll()

    expect(after.map((provider) => provider.id).sort()).toEqual(
      before.map((provider) => provider.id).sort()
    )
    expect(after.find((provider) => provider.id === created.id)?.name).toBe('Renamed After Import')
    expect(after.some((provider) => provider.name === 'Should Not Import')).toBe(false)
    expect(parseProvidersFile()).toEqual(storedBefore)
    expect(JSON.parse(mocks.files.get(STATE_FILE)!).providers).toBeUndefined()
  })

  it('PV-PRV-03 pending 时 state 写合并旧三键并确认落盘；写失败不得 success/改盘；恢复清理成功且不重导/回滚', async () => {
    seedState(legacyState())
    mocks.failStateWrites = 1

    const api = await createApi()
    const originalLegacy = legacyState()
    const initial = JSON.parse(mocks.files.get(STATE_FILE)!) as Record<string, unknown>
    expect(initial.providers).toEqual(originalLegacy.providers)
    expect(initial.models).toEqual(originalLegacy.models)
    expect(initial.oauthRecords).toEqual(originalLegacy.oauthRecords)
    const storedAfterImport = parseProvidersFile()
    expect(storedAfterImport.settings[PROVIDER_LEGACY_MIGRATION_KEY]).toBe('done')

    const sessionA = await api.session.create({ title: 'pending-merge-a' })
    await expect(api.session.markUnread(sessionA.id)).resolves.toEqual({ success: true })
    await expect(
      api.session.grantAcl({
        id: sessionA.id,
        target: '/granted/pending-merge',
        access: 'read'
      })
    ).resolves.toMatchObject({ success: true })
    const merged = JSON.parse(mocks.files.get(STATE_FILE)!) as Record<string, unknown>
    expect(merged.providers).toEqual(originalLegacy.providers)
    expect(merged.models).toEqual(originalLegacy.models)
    expect(merged.oauthRecords).toEqual(originalLegacy.oauthRecords)
    expect(merged.unreadSessionIds).toEqual(['unread-keep', sessionA.id])
    expect(merged.aclEntries).toEqual([
      makeAclEntry('session-keep', 1),
      expect.objectContaining({
        sessionId: sessionA.id,
        target: '/granted/pending-merge',
        access: 'read'
      })
    ])

    const beforeFailure = mocks.files.get(STATE_FILE)!
    const sessionB = await api.session.create({ title: 'pending-fail-b' })
    mocks.failAnyStateWrites = 1
    await expect(api.session.markUnread(sessionB.id)).resolves.toEqual({ success: false })
    expect(mocks.files.get(STATE_FILE)).toBe(beforeFailure)
    mocks.failAnyStateWrites = 1
    await expect(
      api.session.grantAcl({ id: sessionB.id, target: '/granted/denied', access: 'read' })
    ).resolves.toMatchObject({ success: false, entry: null })
    expect(mocks.files.get(STATE_FILE)).toBe(beforeFailure)
    mocks.failAnyStateWrites = 1
    await expect(api.session.delete(sessionB.id)).rejects.toThrow('disk full while writing state')
    expect(mocks.files.get(STATE_FILE)).toBe(beforeFailure)
    expect(await api.session.getById(sessionB.id)).not.toBeNull()

    await expect(api.session.delete(sessionB.id)).resolves.toEqual({ success: true })
    expect(await api.session.getById(sessionB.id)).toBeNull()

    mocks.failDeleteId = sessionA.id
    await expect(api.session.delete(sessionA.id)).rejects.toThrow('recovery blocked')
    const journalState = JSON.parse(mocks.files.get(STATE_FILE)!) as Record<string, unknown>
    expect(journalState.providers).toEqual(originalLegacy.providers)
    expect(journalState.models).toEqual(originalLegacy.models)
    expect(journalState.oauthRecords).toEqual(originalLegacy.oauthRecords)
    expect(journalState.pendingSessionDeletions).toEqual([
      expect.objectContaining({ sessionIds: [sessionA.id] })
    ])
    mocks.failDeleteId = undefined
    await expect(api.session.delete(sessionA.id)).resolves.toEqual({ success: true })
    const afterDelete = JSON.parse(mocks.files.get(STATE_FILE)!) as Record<string, unknown>
    expect(afterDelete.providers).toEqual(originalLegacy.providers)
    expect(afterDelete).not.toHaveProperty('pendingSessionDeletions')

    await api.provider.listAll()
    const cleaned = JSON.parse(mocks.files.get(STATE_FILE)!) as Record<string, unknown>
    expect(cleaned).not.toHaveProperty('providers')
    expect(cleaned).not.toHaveProperty('models')
    expect(cleaned).not.toHaveProperty('oauthRecords')
    expect(cleaned.unreadSessionIds).toEqual(['unread-keep'])
    expect(cleaned.aclEntries).toEqual([makeAclEntry('session-keep', 1)])

    const providers = await api.provider.listAll()
    expect(providers.filter((provider) => provider.id === 'legacy-custom-1')).toHaveLength(1)
    expect(parseProvidersFile()).toEqual(storedAfterImport)
    expect(providers.find((provider) => provider.id === 'legacy-custom-1')?.apiKey).toBe(
      KEY_SENTINEL
    )
    expect(parseProvidersFile().providers.find((p) => p.id === 'legacy-custom-1')?.name).toBe(
      'Acme Local'
    )
  })

  it('PV-PRV-03b 清理写保留未恢复成功的 pendingSessionDeletions 与未知字段', async () => {
    seedState(
      legacyState({
        pendingSessionDeletions: [
          { sessionIds: ['pending-keep'], scopeProjectId: null, createdAt: 1000 }
        ]
      })
    )
    mocks.files.set(
      'ios-sessions.json',
      JSON.stringify([
        {
          id: 'pending-keep',
          title: 'Pending Keep',
          projectId: null,
          parentId: null,
          storageKind: 'durable-sqlite-1',
          settings: {},
          createdAt: 1,
          updatedAt: 1,
          lastActiveAt: 1
        }
      ])
    )
    mocks.failDeleteId = 'pending-keep'
    const api = await createApi()
    await api.provider.listAll()
    const state = JSON.parse(mocks.files.get(STATE_FILE)!) as Record<string, unknown>
    expect(state).not.toHaveProperty('providers')
    expect(state).not.toHaveProperty('models')
    expect(state).not.toHaveProperty('oauthRecords')
    expect(state.pendingSessionDeletions).toEqual([
      { sessionIds: ['pending-keep'], scopeProjectId: null, createdAt: 1000 }
    ])
    expect(state.unreadSessionIds).toEqual(['unread-keep'])
    expect(state.aclEntries).toEqual([makeAclEntry('session-keep', 1)])
    expect(state.unknownField).toEqual({ keep: 'yes' })
    expect(mocks.files.get(STATE_FILE)).not.toContain('"providers"')
  })

  it('PV-PRV-04 坏 ios-state.json / 坏 providers 结构 fail-closed，不覆盖原文件', async () => {
    mocks.files.set(STATE_FILE, '{bad json')
    await expect(createApi()).rejects.toThrow('Invalid iOS state storage')
    expect(mocks.files.get(STATE_FILE)).toBe('{bad json')
    expect(mocks.files.has(IOS_PROVIDERS_FILE)).toBe(false)

    vi.resetModules()
    mocks.reset()
    const badProviders = JSON.stringify({
      providers: 'not-an-array',
      models: [],
      oauthRecords: {},
      unreadSessionIds: ['keep'],
      unknownField: 'keep'
    })
    mocks.files.set(STATE_FILE, badProviders)
    await expect(createApi()).rejects.toThrow()
    expect(mocks.files.get(STATE_FILE)).toBe(badProviders)
    expect(mocks.files.has(IOS_PROVIDERS_FILE)).toBe(false)

    vi.resetModules()
    mocks.reset()
    const badOauth = JSON.stringify({
      providers: [legacyProvider()],
      models: [],
      oauthRecords: { 'missing-provider': JSON.stringify({ access: 'a', refresh: 'r' }) },
      unreadSessionIds: ['keep']
    })
    mocks.files.set(STATE_FILE, badOauth)
    await expect(createApi()).rejects.toThrow()
    expect(mocks.files.has(IOS_PROVIDERS_FILE)).toBe(false)
    expect(mocks.files.get(STATE_FILE)).toBe(badOauth)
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

  it('PV-PRV-09 listClassifierModels 恒空，listAvailableModels 不出现 configShare/MCP/TTS 假条目', async () => {
    seedState(makeState())
    const api = await createApi()
    const provider = await addCustomProvider(api)
    await api.provider.addModel({ providerId: provider.id, modelId: 'custom-model' })

    const classifier = await (
      api.provider as unknown as {
        listClassifierModels: () => Promise<unknown[]>
      }
    ).listClassifierModels()
    expect(classifier).toEqual([])

    const available = await api.provider.listAvailableModels()
    expect(available).toHaveLength(1)
    expect(available[0]).toMatchObject({
      providerId: provider.id,
      modelId: 'custom-model',
      providerName: 'Acme Local'
    })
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
    const openai = (await api.provider.listAll()).find((row) => row.id === 'openai')!
    expect(openai).toBeTruthy()
    const modelsBefore = parseProvidersFile().models.filter(
      (model) => model.providerId === openai.id
    )
    const events: AppEvent[] = []
    const off = api.events.subscribe((event) => events.push(event))
    const login = vi.spyOn(mocks.registry!.models, 'login').mockImplementation(async () => {
      await mocks.credentialPort!.saveOAuth(
        openai.id,
        JSON.stringify({
          type: 'oauth',
          access: OAUTH_ACCESS_SENTINEL,
          refresh: OAUTH_REFRESH_SENTINEL,
          expires: 9_999_999_999_999
        })
      )
      return {
        type: 'oauth',
        access: OAUTH_ACCESS_SENTINEL,
        refresh: OAUTH_REFRESH_SENTINEL,
        expires: 9_999_999_999_999
      }
    })

    await expect(api.provider.oauthLogin(openai.id)).resolves.toMatchObject({ success: true })
    expect(login).toHaveBeenCalledTimes(1)
    expect(providerEvents(events)).toHaveLength(1)
    const after = await api.provider.getById(openai.id)
    expect(after?.isEnabled).toBe(openai.isEnabled)
    expect(after?.apiKey).toBe(openai.apiKey)
    const stored = parseProvidersFile()
    expect(stored.providers.find((row) => row.id === openai.id)?.isEnabled).toBe(openai.isEnabled)
    expect(stored.models.filter((model) => model.providerId === openai.id)).toEqual(modelsBefore)
    const storedOpenai = stored.providers.find((row) => row.id === openai.id) as unknown as {
      oauth?: string
    }
    expect(storedOpenai?.oauth?.toLowerCase() ?? '').not.toContain(OAUTH_ACCESS_SENTINEL)

    await expect(api.provider.oauthStatus(openai.id)).resolves.toMatchObject({
      supported: true,
      connected: true,
      pending: false
    })
    const status = await api.provider.oauthStatus(openai.id)
    expect(status.expiresAt).toBe(9_999_999_999_999)
    const stateRaw = mocks.files.get(STATE_FILE)
    expect(stateRaw).toBeTruthy()
    const state = JSON.parse(stateRaw!) as Record<string, unknown>
    expect(state).not.toHaveProperty('providers')
    expect(state).not.toHaveProperty('oauthRecords')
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
      .spyOn(mocks.registry!.models, 'logout')
      .mockRejectedValueOnce(new Error('keychain clear failed'))

    await expect(api.provider.oauthLogout(provider.id)).rejects.toThrow('OAuth logout failed')
    expect(providerEvents(events)).toEqual([])
    expect((await api.provider.getById(provider.id))?.apiKey).toBe(KEY_SENTINEL)

    logout.mockImplementationOnce(async () => {
      await mocks.credentialPort!.clearOAuth(provider.id)
    })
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
  it('PV-PRV-13 非空非 done marker fail-closed：拒绝初始化，不导入不清理，原 state 与 provider JSON 原样保留', async () => {
    const providersRaw = JSON.stringify(
      {
        providers: [],
        models: [],
        settings: { [PROVIDER_LEGACY_MIGRATION_KEY]: 'stale-marker' }
      },
      null,
      2
    )
    const stateRaw = JSON.stringify(legacyState(), null, 2)
    mocks.files.set(IOS_PROVIDERS_FILE, providersRaw)
    mocks.files.set(STATE_FILE, stateRaw)

    await expect(createApi()).rejects.toThrow('Invalid provider legacy migration marker')

    expect(mocks.files.get(IOS_PROVIDERS_FILE)).toBe(providersRaw)
    expect(mocks.files.get(STATE_FILE)).toBe(stateRaw)
    expect(JSON.parse(mocks.files.get(IOS_PROVIDERS_FILE)!).providers).toEqual([])
    expect(JSON.parse(mocks.files.get(STATE_FILE)!).providers).toBeDefined()
  })

  it('PV-PRV-14 零字节 ios-state.json fail-closed：保持零字节，不建 marker/不写 provider 存储', async () => {
    mocks.files.set(STATE_FILE, '')
    await expect(createApi()).rejects.toThrow('Invalid iOS state storage')
    expect(mocks.files.get(STATE_FILE)).toBe('')
    expect(mocks.files.has(IOS_PROVIDERS_FILE)).toBe(false)
  })

  it('PV-PRV-15 缺文件 fresh 正常 seed 并立 marker，不写 ios-state', async () => {
    const api = await createApi()
    const providers = await api.provider.listAll()
    expect(providers.some((provider) => provider.isBuiltin === 1)).toBe(true)
    const stored = parseProvidersFile()
    expect(stored.settings[PROVIDER_LEGACY_MIGRATION_KEY]).toBe('done')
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

describe('iOS provider · preview I5/I6 坏凭据隔离、保留三键与同进程修复', () => {
  it('PV-PRV-19 I5-01 清理完成后的单行坏密文只隔离该字段，状态写/重开正常，坏密文原样保留且无明文', async () => {
    seedState(legacyState())
    const first = await createApi()
    expect(JSON.parse(mocks.files.get(STATE_FILE)!)).not.toHaveProperty('providers')
    const other = await first.provider.add({
      name: 'Other Isolated',
      baseUrl: 'https://other-isolated.local/v1',
      apiKey: 'fake-other-key-sentinel',
      apiProtocol: 'openai-completions'
    })
    updatePreviewProviderField('legacy-custom-1', 'apiKey', 'corrupt-preview-api-key')
    const corruptRaw = mocks.files.get(IOS_PROVIDERS_FILE)!

    vi.resetModules()
    const broken = await createApi()
    expect((await broken.provider.getById('legacy-custom-1'))?.apiKey).toBe('')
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

    const stateRaw = mocks.files.get(STATE_FILE)!
    const state = JSON.parse(stateRaw) as Record<string, unknown>
    expect(state).not.toHaveProperty('providers')
    expect(state).not.toHaveProperty('models')
    expect(state).not.toHaveProperty('oauthRecords')
    expect(state.unreadSessionIds).toContain(s1.id)
    expect(state.aclEntries).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ sessionId: s1.id, target: '/granted/i5-01', access: 'read' }),
        expect.objectContaining({
          sessionId: s2.id,
          target: '/granted/i5-01-remove',
          access: 'write'
        })
      ])
    )
    expect(stateRaw).not.toContain(KEY_SENTINEL)
    expect(mocks.files.get(IOS_PROVIDERS_FILE)).toBe(corruptRaw)
    expect(previewProviderRaw('legacy-custom-1').apiKey).toBe('corrupt-preview-api-key')
    expect(mocks.files.get(IOS_PROVIDERS_FILE)).not.toContain(KEY_SENTINEL)
    expect(mocks.files.get(IOS_PROVIDERS_FILE)).not.toContain('fake-other-key-sentinel')

    vi.resetModules()
    const reopened = await createApi()
    const reopenedState = JSON.parse(mocks.files.get(STATE_FILE)!) as Record<string, unknown>
    expect(reopenedState.unreadSessionIds).toContain(s1.id)
    expect(reopenedState.aclEntries).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ sessionId: s1.id, target: '/granted/i5-01' }),
        expect.objectContaining({ sessionId: s2.id, target: '/granted/i5-01-remove' })
      ])
    )
    expect((await reopened.provider.getById('legacy-custom-1'))?.apiKey).toBe('')
    expect((await reopened.provider.getById(other.id))?.apiKey).toBe('fake-other-key-sentinel')
    expect(previewProviderRaw('legacy-custom-1').apiKey).toBe('corrupt-preview-api-key')
    expect(mocks.files.has(IOS_PROVIDERS_FILE)).toBe(true)
  })

  it('PV-PRV-20 I5-02 旧三键待清时 state 写合并保留原三键并确认落盘；写失败不得 success/改盘，delete 可重试', async () => {
    seedState(legacyState())
    const initial = await createApi()
    expect(JSON.parse(mocks.files.get(STATE_FILE)!)).not.toHaveProperty('providers')
    updatePreviewProviderField('legacy-custom-1', 'apiKey', 'corrupt-preview-i502')
    const legacyCopy = legacyState()
    seedState(legacyCopy)
    const beforeOpen = mocks.files.get(STATE_FILE)!

    vi.resetModules()
    const api = await createApi()
    expect(mocks.files.get(STATE_FILE)).toBe(beforeOpen)
    expect(JSON.parse(mocks.files.get(STATE_FILE)!).providers).toEqual(legacyCopy.providers)

    const sessionA = await api.session.create({ title: 'i5-02-a' })
    await expect(api.session.markUnread(sessionA.id)).resolves.toEqual({ success: true })
    await expect(
      api.session.grantAcl({ id: sessionA.id, target: '/granted/i5-02', access: 'read' })
    ).resolves.toMatchObject({ success: true })
    const merged = JSON.parse(mocks.files.get(STATE_FILE)!) as Record<string, unknown>
    expect(merged.providers).toEqual(legacyCopy.providers)
    expect(merged.models).toEqual(legacyCopy.models)
    expect(merged.oauthRecords).toEqual(legacyCopy.oauthRecords)
    expect(merged.unreadSessionIds).toEqual(['unread-keep', sessionA.id])
    expect(merged.aclEntries).toEqual([
      makeAclEntry('session-keep', 1),
      expect.objectContaining({ sessionId: sessionA.id, target: '/granted/i5-02' })
    ])

    const beforeFailure = mocks.files.get(STATE_FILE)!
    const sessionB = await api.session.create({ title: 'i5-02-b' })
    mocks.failAnyStateWrites = 1
    await expect(api.session.markUnread(sessionB.id)).resolves.toEqual({ success: false })
    expect(mocks.files.get(STATE_FILE)).toBe(beforeFailure)
    mocks.failAnyStateWrites = 1
    await expect(
      api.session.grantAcl({ id: sessionB.id, target: '/granted/i5-02-fail', access: 'read' })
    ).resolves.toMatchObject({ success: false, entry: null })
    expect(mocks.files.get(STATE_FILE)).toBe(beforeFailure)
    mocks.failAnyStateWrites = 1
    await expect(api.session.delete(sessionB.id)).rejects.toThrow('disk full while writing state')
    expect(mocks.files.get(STATE_FILE)).toBe(beforeFailure)
    expect(await api.session.getById(sessionB.id)).not.toBeNull()
    await expect(api.session.delete(sessionB.id)).resolves.toEqual({ success: true })

    const sessionC = await api.session.create({ title: 'i5-02-journal' })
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

  it('PV-PRV-21 I6-01 同进程 updateConfig 新 key 修复后只剥三键并保留其他 state；不重放/不重导/无旧凭据明文，重开一致', async () => {
    seedState(legacyState())
    const initial = await createApi()
    expect(JSON.parse(mocks.files.get(STATE_FILE)!)).not.toHaveProperty('providers')
    updatePreviewProviderField('legacy-custom-1', 'apiKey', 'corrupt-preview-i601')
    seedState(legacyState())
    vi.resetModules()

    const api = await createApi()
    const storedBefore = parseProvidersFile()
    const events: AppEvent[] = []
    const off = api.events.subscribe((event) => events.push(event))

    await expect(
      api.provider.updateConfig({
        id: 'legacy-custom-1',
        apiKey: 'new-preview-key-sentinel'
      })
    ).resolves.toEqual({ success: true })
    expect((await api.provider.getById('legacy-custom-1'))?.apiKey).toBe('new-preview-key-sentinel')
    const state = JSON.parse(mocks.files.get(STATE_FILE)!) as Record<string, unknown>
    expect(state).not.toHaveProperty('providers')
    expect(state).not.toHaveProperty('models')
    expect(state).not.toHaveProperty('oauthRecords')
    expect(state.unreadSessionIds).toEqual(['unread-keep'])
    expect(state.aclEntries).toEqual([makeAclEntry('session-keep', 1)])
    expect(state.unknownField).toEqual({ keep: 'yes' })
    expect(providerEvents(events)).toHaveLength(1)
    expect(parseProvidersFile().providers).toHaveLength(storedBefore.providers.length)
    expect(parseProvidersFile().settings[PROVIDER_LEGACY_MIGRATION_KEY]).toBe('done')
    expect(mocks.files.get(IOS_PROVIDERS_FILE)).not.toContain(KEY_SENTINEL)
    expect(mocks.files.get(IOS_PROVIDERS_FILE)).not.toContain('new-preview-key-sentinel')
    expect(mocks.files.get(STATE_FILE)).not.toContain(KEY_SENTINEL)
    expect(mocks.files.get(STATE_FILE)).not.toContain('new-preview-key-sentinel')
    expect(previewProviderRaw('legacy-custom-1').apiKey).not.toBe('corrupt-preview-i601')
    off()

    vi.resetModules()
    const reopened = await createApi()
    const reopenedEvents: AppEvent[] = []
    const offReopened = reopened.events.subscribe((event) => reopenedEvents.push(event))
    expect((await reopened.provider.getById('legacy-custom-1'))?.apiKey).toBe(
      'new-preview-key-sentinel'
    )
    expect(parseProvidersFile().providers).toHaveLength(storedBefore.providers.length)
    expect(parseProvidersFile().settings[PROVIDER_LEGACY_MIGRATION_KEY]).toBe('done')
    expect(JSON.parse(mocks.files.get(STATE_FILE)!)).not.toHaveProperty('providers')
    expect(providerEvents(reopenedEvents)).toEqual([])
    offReopened()
  })

  it('PV-PRV-21b I6-02/03 两处坏字段只修一处不清理；写失败不假成功；OAuth logout 失败不提前剥三键，成功后同进程清理', async () => {
    seedState(legacyState())
    const initial = await createApi()
    expect(JSON.parse(mocks.files.get(STATE_FILE)!)).not.toHaveProperty('providers')
    updatePreviewProviderField('legacy-custom-1', 'apiKey', 'corrupt-preview-i602-key')
    updatePreviewProviderField('openai', 'oauth', 'corrupt-preview-i602-oauth')
    const legacyCopy = legacyState()
    seedState(legacyCopy)
    vi.resetModules()

    const api = await createApi()
    const storedBefore = parseProvidersFile()
    const events: AppEvent[] = []
    const off = api.events.subscribe((event) => events.push(event))
    expect(mocks.files.get(STATE_FILE)).toBe(JSON.stringify(legacyCopy, null, 2))
    expect((await api.provider.getById('legacy-custom-1'))?.apiKey).toBe('')

    const providersRawBefore = mocks.files.get(IOS_PROVIDERS_FILE)!
    const originalWrite = mocks.write.getMockImplementation()!
    mocks.write.mockImplementation(async (path: string, text: string) => {
      if (path === IOS_PROVIDERS_FILE) throw new Error('preview provider write denied')
      return originalWrite(path, text)
    })
    await expect(
      api.provider.updateConfig({ id: 'legacy-custom-1', apiKey: 'failed-repair-key' })
    ).rejects.toThrow('preview provider write denied')
    expect(mocks.files.get(IOS_PROVIDERS_FILE)).toBe(providersRawBefore)
    expect(JSON.parse(mocks.files.get(STATE_FILE)!).providers).toEqual(legacyCopy.providers)
    expect(providerEvents(events)).toEqual([])
    mocks.write.mockImplementation(originalWrite)

    await expect(
      api.provider.updateConfig({ id: 'legacy-custom-1', apiKey: 'repaired-preview-key' })
    ).resolves.toEqual({ success: true })
    expect(providerEvents(events)).toHaveLength(1)
    const afterPartial = JSON.parse(mocks.files.get(STATE_FILE)!) as Record<string, unknown>
    expect(afterPartial.providers).toEqual(legacyCopy.providers)
    expect(afterPartial.models).toEqual(legacyCopy.models)
    expect(afterPartial.oauthRecords).toEqual(legacyCopy.oauthRecords)
    expect(previewProviderRaw('openai').oauth).toBe('corrupt-preview-i602-oauth')
    expect((await api.provider.getById('legacy-custom-1'))?.apiKey).toBe('repaired-preview-key')

    const logout = vi
      .spyOn(mocks.registry!.models, 'logout')
      .mockRejectedValueOnce(new Error('logout clear failed'))
    await expect(api.provider.oauthLogout('openai')).rejects.toThrow('OAuth logout failed')
    expect(providerEvents(events)).toHaveLength(1)
    expect(JSON.parse(mocks.files.get(STATE_FILE)!).providers).toEqual(legacyCopy.providers)
    expect(previewProviderRaw('openai').oauth).toBe('corrupt-preview-i602-oauth')

    logout.mockImplementationOnce(async () => {
      await mocks.credentialPort!.clearOAuth('openai')
    })
    await expect(api.provider.oauthLogout('openai')).resolves.toEqual({ success: true })
    expect(providerEvents(events)).toHaveLength(2)
    const cleanedState = JSON.parse(mocks.files.get(STATE_FILE)!) as Record<string, unknown>
    expect(cleanedState).not.toHaveProperty('providers')
    expect(cleanedState).not.toHaveProperty('models')
    expect(cleanedState).not.toHaveProperty('oauthRecords')
    expect(cleanedState.unreadSessionIds).toEqual(['unread-keep'])
    expect(cleanedState.aclEntries).toEqual([makeAclEntry('session-keep', 1)])
    expect(cleanedState.unknownField).toEqual({ keep: 'yes' })
    expect(parseProvidersFile().providers).toHaveLength(storedBefore.providers.length)
    expect(parseProvidersFile().settings[PROVIDER_LEGACY_MIGRATION_KEY]).toBe('done')
    expect(previewProviderRaw('openai').oauth).toBe('')
    expect(mocks.files.get(IOS_PROVIDERS_FILE)).not.toContain(OAUTH_ACCESS_SENTINEL)
    expect(mocks.files.get(STATE_FILE)).not.toContain(OAUTH_ACCESS_SENTINEL)
    expect((await api.provider.getById('openai'))?.oauthConnected).toBe(0)
    expect(mocks.credentialPort!.readOAuth('openai')).toBeUndefined()
    off()

    vi.resetModules()
    const reopened = await createApi()
    expect((await reopened.provider.getById('legacy-custom-1'))?.apiKey).toBe(
      'repaired-preview-key'
    )
    expect((await reopened.provider.getById('openai'))?.oauthConnected).toBe(0)
    expect(parseProvidersFile().settings[PROVIDER_LEGACY_MIGRATION_KEY]).toBe('done')
    expect(parseProvidersFile().providers).toHaveLength(storedBefore.providers.length)
    expect(JSON.parse(mocks.files.get(STATE_FILE)!)).not.toHaveProperty('providers')
  })

  it('PV-PRV-22 I6a 仅一个双字段坏 custom provider 删除后同宿主/重开只剥三键保留其他 state，不重导/不重播，事件一次', async () => {
    const base = legacyState()
    const oauthRecords = {
      'legacy-custom-1': JSON.stringify({
        access: 'fake-pv22-custom-oauth-access',
        refresh: 'fake-pv22-custom-oauth-refresh',
        expires: 1234
      }),
      ...(base.oauthRecords as Record<string, string>)
    }
    seedState(legacyState({ oauthRecords }))
    const initial = await createApi()
    const pendingSessionId = (await initial.session.create({ title: 'pv22-pending' })).id
    updatePreviewProviderField('legacy-custom-1', 'apiKey', 'corrupt-pv22-key')
    updatePreviewProviderField('legacy-custom-1', 'oauth', 'corrupt-pv22-oauth')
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
    const providerCountBefore = parseProvidersFile().providers.length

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
    expect(parseProvidersFile().providers).toHaveLength(providerCountBefore - 1)
    expect(
      parseProvidersFile().providers.some((provider) => provider.id === 'legacy-custom-1')
    ).toBe(false)
    expect(parseProvidersFile().settings[PROVIDER_LEGACY_MIGRATION_KEY]).toBe('done')

    await api.provider.listAll()
    expect(providerEvents(events)).toHaveLength(1)
    expect(parseProvidersFile().providers).toHaveLength(providerCountBefore - 1)
    off()

    vi.resetModules()
    const reopened = await createApi()
    expect(await reopened.provider.getById('legacy-custom-1')).toBeUndefined()
    expect(parseProvidersFile().providers).toHaveLength(providerCountBefore - 1)
    expect(parseProvidersFile().settings[PROVIDER_LEGACY_MIGRATION_KEY]).toBe('done')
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

  it('PV-PRV-23 I6a 仍有坏 provider/删除挂起失败/0 行/内置拒删时不提前收回三键；删除期间并发 unread/ACL 不丢', async () => {
    const base = legacyState()
    const oauthRecords = {
      'legacy-custom-1': JSON.stringify({
        access: 'fake-pv23-custom-oauth-access',
        refresh: 'fake-pv23-custom-oauth-refresh',
        expires: 1234
      }),
      ...(base.oauthRecords as Record<string, string>)
    }
    seedState(legacyState({ oauthRecords }))
    const initial = await createApi()
    const pendingSessionId = (await initial.session.create({ title: 'pv23-pending' })).id
    updatePreviewProviderField('legacy-custom-1', 'apiKey', 'corrupt-pv23-key-1')
    updatePreviewProviderField('legacy-custom-1', 'oauth', 'corrupt-pv23-oauth-1')
    updatePreviewProviderField('legacy-custom-2', 'apiKey', 'corrupt-pv23-key-2')
    updatePreviewProviderField('openai', 'oauth', 'corrupt-pv23-openai-oauth')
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
    const session = await api.session.create({ title: 'pv23-session' })

    const deleting = api.provider.delete({ id: 'legacy-custom-1' })
    const marking = api.session.markUnread(session.id)
    const granting = api.session.grantAcl({
      id: session.id,
      target: '/granted/pv23',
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
      expect.objectContaining({ sessionId: session.id, target: '/granted/pv23' })
    ])
    expect(merged.pendingSessionDeletions).toEqual([
      { sessionIds: [pendingSessionId], scopeProjectId: null, createdAt: 1000 }
    ])

    const baseWrite = mocks.write.getMockImplementation()!
    const deleteStarted = deferred<void>()
    const deleteGate = deferred<void>()
    let holdDelete = true
    mocks.write.mockImplementation(async (path: string, text: string) => {
      if (path === IOS_PROVIDERS_FILE && holdDelete) {
        holdDelete = false
        deleteStarted.resolve()
        await deleteGate.promise
        throw new Error('provider delete write failed')
      }
      await baseWrite(path, text)
    })
    const failingDelete = api.provider.delete({ id: 'legacy-custom-2' })
    await deleteStarted.promise
    expect(await isSettled(failingDelete)).toBe(false)
    expect(JSON.parse(mocks.files.get(STATE_FILE)!).providers).toEqual(fullState.providers)
    expect(previewProviderRaw('legacy-custom-2')).toBeTruthy()
    deleteGate.reject(new Error('provider delete write failed'))
    await expect(failingDelete).rejects.toThrow('provider delete write failed')
    expect(JSON.parse(mocks.files.get(STATE_FILE)!).providers).toEqual(fullState.providers)
    mocks.write.mockImplementation(baseWrite)

    const rawFile = JSON.parse(mocks.files.get(IOS_PROVIDERS_FILE)!) as {
      providers: Array<{ id?: string }>
      models: unknown[]
      settings: Record<string, string>
    }
    rawFile.providers = rawFile.providers.filter((provider) => provider.id !== 'legacy-custom-2')
    mocks.files.set(IOS_PROVIDERS_FILE, JSON.stringify(rawFile, null, 2))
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
        (entry) => entry.sessionId === session.id && entry.target === '/granted/pv23'
      )
    ).toBe(true)
    off()
  })
})
