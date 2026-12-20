/**
 * Real desktop ModelRegistry + shared ProviderCredentialPort + real ProviderService/v44 SQLite,
 * offline via global fetch stub. Covers:
 * - actual custom-provider request uses current API key; updating key reaches the next request;
 * - old request fails, next request succeeds;
 * - disabling provider/model after the model is locked still lets the locked model request run;
 * - default model selection does not fall back to the first item;
 * - real model-layer getAuth refresh failure propagates safely through syncModelsFromProvider
 *   without falling back to API key, fetching, writing or publishing.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import type { Context } from '@earendil-works/pi-ai'
import type { SqliteDatabase, SqliteExecutor, SqliteValue } from '@earendil-works/chord/sqlite'
import {
  ProviderService as SharedProviderService,
  ProviderSqliteRepository,
  resolveDefaultModelSelection,
  type ProviderSecretCodec
} from '@shuvix/app-storage'
import { migrations } from '../../dao/migrations'

type Db = Parameters<(typeof migrations)[number]['up']>[0]

const state = vi.hoisted(() => ({
  db: null as unknown as DatabaseSync,
  published: [] as unknown[],
  warns: [] as string[]
}))

vi.mock('electron', () => ({
  app: { getPath: () => '/nonexistent/shuvix-unit', isPackaged: false }
}))
vi.mock('../../logger', () => ({
  createLogger: () => ({
    info: vi.fn(),
    warn: (line: string) => state.warns.push(String(line)),
    error: vi.fn(),
    debug: vi.fn()
  })
}))
vi.mock('../../utils/appEventBus', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../utils/appEventBus')>()
  return {
    appEventBus: {
      ...actual.appEventBus,
      publish: (event: unknown) => {
        state.published.push(event)
        actual.appEventBus.publish(event as never)
      }
    }
  }
})

import {
  createDesktopModelRegistry,
  resolveModelSelection,
  resolveRequestApiKey
} from '../models/modelRegistry'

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
const CTX: Context = {
  systemPrompt: 'SYS',
  messages: [{ role: 'user', content: 'hi', timestamp: 1 }]
}

function makeService(
  options: {
    modelsAuth?: {
      getAuth: (providerId: string) => Promise<{ auth?: { apiKey?: string } } | undefined>
    }
    fetchModels?: (params: {
      apiProtocol: string
      apiKey: string
      baseUrl?: string
    }) => Promise<string[]>
    notifyChanged?: () => void
    onDiagnostic?: (event: { operation: string; providerId?: string; message: string }) => void
  } = {}
): SharedProviderService {
  return new SharedProviderService({
    repository: new ProviderSqliteRepository(new NodeSqliteDb(state.db)),
    codec,
    now: () => 1000,
    notifyChanged:
      options.notifyChanged ?? (() => state.published.push({ type: 'providers.changed' })),
    capabilityResolver: null,
    getBuiltinModels: () => [],
    modelsAuth: options.modelsAuth,
    fetchModels: options.fetchModels,
    onDiagnostic: options.onDiagnostic
  })
}

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json' }
  })
}

function sseOkResponse(text: string): Response {
  const chunks = [
    JSON.stringify({
      id: 'chatcmpl-offline',
      object: 'chat.completion.chunk',
      created: 1,
      model: 'offline-model',
      choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }]
    }),
    JSON.stringify({
      id: 'chatcmpl-offline',
      object: 'chat.completion.chunk',
      created: 1,
      model: 'offline-model',
      choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 }
    })
  ]
  return new Response(`${chunks.map((chunk) => `data: ${chunk}\n\n`).join('')}data: [DONE]\n\n`, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' }
  })
}

interface FetchCall {
  url: string
  headers: Headers
  body?: string
}

function stubFetch(handler: (call: FetchCall, index: number) => Response | Promise<Response>): {
  fetchMock: ReturnType<typeof vi.fn>
  calls: FetchCall[]
} {
  const calls: FetchCall[] = []
  const fetchMock = vi.fn(async (input: unknown, init?: RequestInit) => {
    const url =
      input instanceof Request ? input.url : input instanceof URL ? input.href : String(input)
    const headers = new Headers(
      input instanceof Request ? input.headers : new Headers(init?.headers)
    )
    const body = typeof init?.body === 'string' ? init.body : undefined
    const call = { url, headers, body }
    calls.push(call)
    return await handler(call, calls.length - 1)
  })
  vi.stubGlobal('fetch', fetchMock)
  return { fetchMock, calls }
}

beforeEach(() => {
  state.db = new DatabaseSync(':memory:')
  for (const migration of migrations) migration.up(state.db as unknown as Db)
  state.published.length = 0
  state.warns.length = 0
})

afterEach(() => {
  if (state.db.isOpen) state.db.close()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('desktop real ModelRegistry + shared credential port', () => {
  it('real custom-provider request uses the current API key; updating key reaches the next request (old fails/new succeeds)', async () => {
    const service = makeService()
    await service.initialize()
    const provider = await service.addProvider({
      name: 'Offline Custom',
      baseUrl: 'http://offline-provider.local/v1',
      apiKey: 'fake-key-first',
      apiProtocol: 'openai-completions'
    })
    expect(provider.id).toMatch(UUID_V7)
    await service.addProviderModel(provider.id, 'offline-model')
    const registry = createDesktopModelRegistry({ port: service.credentialPort() })
    const model = registry.models.getModel(provider.id, 'offline-model')
    expect(model).toBeDefined()

    const stub = stubFetch((_call, index) => {
      if (index === 0) {
        return jsonResponse({ error: 'unauthorized' }, 401)
      }
      return sseOkResponse('offline-ok')
    })

    const first = await registry.models.streamSimple(model!, CTX).result()
    expect(first.stopReason).toBe('error')
    expect(String(first.errorMessage)).not.toContain('fake-key-first')
    expect(stub.calls).toHaveLength(1)
    expect(stub.calls[0].url).toBe('http://offline-provider.local/v1/chat/completions')
    expect(stub.calls[0].headers.get('authorization')).toBe('Bearer fake-key-first')

    await expect(
      service.updateProviderConfig(provider.id, { apiKey: 'fake-key-second' })
    ).resolves.toEqual({ success: true, changed: true })

    const second = await registry.models.streamSimple(model!, CTX).result()
    expect(second.stopReason).toBe('stop')
    expect(JSON.stringify(second.content)).toContain('offline-ok')
    expect(stub.calls).toHaveLength(2)
    expect(stub.calls[1].url).toBe('http://offline-provider.local/v1/chat/completions')
    expect(stub.calls[1].headers.get('authorization')).toBe('Bearer fake-key-second')
    expect(stub.calls[1].body).not.toContain('fake-key-first')
    registry.dispose()
  })

  it('disabling provider and model after lock still allows the locked model request; default selection becomes empty and never falls back', async () => {
    const service = makeService()
    await service.initialize()
    const provider = await service.addProvider({
      name: 'Locked Provider',
      baseUrl: 'http://locked-provider.local/v1',
      apiKey: 'fake-locked-key',
      apiProtocol: 'openai-completions'
    })
    await service.addProviderModel(provider.id, 'locked-model')
    const registry = createDesktopModelRegistry({ port: service.credentialPort() })
    const selection = resolveModelSelection(registry, {
      provider: provider.id,
      modelId: 'locked-model'
    })
    expect(selection?.model).toBeDefined()

    const modelRow = service.listModels(provider.id)[0]
    await service.setProviderEnabled(provider.id, false)
    await service.setProviderModelEnabled(modelRow.id, false)
    expect(service.getById(provider.id)?.isEnabled).toBe(0)
    expect(service.listAvailableModels()).toEqual([])
    expect(
      resolveDefaultModelSelection({
        configuredProvider: provider.id,
        configuredModel: 'locked-model',
        providers: service.listAll(),
        models: service.listAll().flatMap((p) => service.listModels(p.id))
      })
    ).toEqual({ providerId: '', modelId: '' })

    const stub = stubFetch(() => sseOkResponse('locked-ok'))
    const result = await registry.models.streamSimple(selection!.model!, CTX).result()
    expect(result.stopReason).toBe('stop')
    expect(JSON.stringify(result.content)).toContain('locked-ok')
    expect(stub.calls).toHaveLength(1)
    expect(stub.calls[0].headers.get('authorization')).toBe('Bearer fake-locked-key')
    registry.dispose()
  })

  it('real model-layer getAuth refresh failure propagates safely through syncModelsFromProvider without API-key fallback, fetch, write or event', async () => {
    const baseService = makeService()
    await baseService.initialize()
    await baseService.updateProviderConfig('xai', { apiKey: 'fake-stored-api-key' })
    await baseService.saveOAuthCredential(
      'xai',
      JSON.stringify({
        type: 'oauth',
        access: 'fake-expired-access',
        refresh: 'fake-invalid-refresh',
        expires: Date.now() - 60_000
      })
    )
    const provider = await baseService.addProvider({
      name: 'OAuth Sync Target',
      baseUrl: 'http://oauth-sync.local/v1',
      apiKey: 'fake-target-api-key',
      apiProtocol: 'openai-completions'
    })
    const realRegistry = createDesktopModelRegistry({ port: baseService.credentialPort() })
    const fetchModels = vi.fn(async () => ['never-fetched'])
    const diagnostics: unknown[] = []
    const syncService = makeService({
      // Sync target is a remote provider, while credential resolution goes through the real
      // model layer + real DB credential store for the xai OAuth record (expired → refresh fails).
      modelsAuth: { getAuth: () => realRegistry.models.getAuth('xai') },
      fetchModels,
      onDiagnostic: (event) => diagnostics.push(event)
    })
    await syncService.initialize()
    state.published.length = 0

    const oauthFetch = stubFetch(() => jsonResponse({ error: 'invalid_grant' }, 400))
    const syncError = await syncService.syncModelsFromProvider(provider.id).catch((error) => error)
    expect(syncError).toBeInstanceOf(Error)
    expect(String(syncError)).not.toContain('fake-stored-api-key')
    expect(String(syncError)).not.toContain('fake-target-api-key')
    expect(String(syncError)).not.toContain('fake-expired-access')
    expect(String(syncError)).not.toContain('fake-invalid-refresh')
    expect((syncError as Error & { cause?: unknown }).cause).toBeUndefined()
    expect(fetchModels).not.toHaveBeenCalled()
    expect(syncService.listModels(provider.id)).toEqual([])
    expect(
      state.published.filter((event) => (event as { type?: string }).type === 'providers.changed')
    ).toEqual([])
    for (const event of diagnostics) {
      expect(JSON.stringify(event)).not.toContain('fake-stored-api-key')
      expect(JSON.stringify(event)).not.toContain('fake-invalid-refresh')
    }
    // The OAuth refresh hit only our local fetch stub, never a remote model list endpoint.
    expect(oauthFetch.calls.every((call) => !call.url.includes('/models'))).toBe(true)
    realRegistry.dispose()
  })

  it('D4 resolveRequestApiKey wraps getAuth rejection with safe category and strips cause/extra props/secrets', async () => {
    const accessSecret = 'fake-oauth-access-secret'
    const refreshSecret = 'fake-oauth-refresh-secret'
    const apiKeySecret = 'fake-row-api-key-secret'
    const row = {
      id: 'custom-d4',
      name: 'D4 Provider',
      displayName: '',
      isBuiltin: false,
      isEnabled: true,
      apiKey: apiKeySecret,
      baseUrl: 'http://d4.local/v1',
      apiProtocol: 'openai-completions',
      metadata: ''
    }
    const oauthJson = JSON.stringify({
      type: 'oauth',
      access: accessSecret,
      refresh: refreshSecret,
      expires: 1
    })
    const original = new Error(`refresh failed ${accessSecret}`) as Error & {
      cause?: unknown
      code?: string
      extraSecret?: string
    }
    original.name = 'ModelsError'
    original.code = 'oauth'
    original.cause = new Error(`cause ${refreshSecret}`)
    original.extraSecret = 'fake-extra-prop-secret'
    const registry = {
      models: { getAuth: vi.fn(async () => Promise.reject(original)) }
    } as never
    const port = {
      listProviders: () => [row],
      readOAuth: () => oauthJson
    }
    const error = await resolveRequestApiKey('custom-d4', registry, port).catch((reason) => reason)
    expect(error).toBeInstanceOf(Error)
    expect((error as Error).name).toBe('ProviderAuthError')
    expect((error as Error).message).toBe('Provider OAuth credential refresh failed')
    expect((error as Error & { code?: string }).code).toBe('oauth')
    expect((error as Error & { cause?: unknown }).cause).toBeUndefined()
    expect((error as Error & { extraSecret?: unknown }).extraSecret).toBeUndefined()
    const serialized = `${(error as Error).message} ${(error as Error).stack ?? ''} ${JSON.stringify(error)}`
    for (const secret of [accessSecret, refreshSecret, apiKeySecret, 'fake-extra-prop-secret']) {
      expect(serialized).not.toContain(secret)
    }
  })

  it('provider write still succeeds when real ModelRegistry refresh fails after providers.changed', async () => {
    const { appEventBus } = await import('../../utils/appEventBus')
    const service = makeService({
      notifyChanged: () => {
        appEventBus.publish({ type: 'providers.changed' })
      }
    })
    await service.initialize()
    const basePort = service.credentialPort()
    let failList = false
    const flakyPort = {
      ...basePort,
      listProviders: () => {
        if (failList) throw new Error('registry port unavailable')
        return basePort.listProviders()
      }
    }
    const registry = createDesktopModelRegistry({ port: flakyPort, events: appEventBus })
    failList = true
    state.published.length = 0
    state.warns.length = 0
    const added = await service.addProvider({
      name: 'Registry Refresh Failure',
      baseUrl: 'http://registry-fail.local/v1',
      apiKey: 'fake-registry-fail-key',
      apiProtocol: 'openai-completions'
    })
    expect(added).toMatchObject({ name: 'Registry Refresh Failure' })
    expect(service.getById(added.id)).toMatchObject({ name: 'Registry Refresh Failure' })
    const row = state.db.prepare('SELECT name FROM providers WHERE id = ?').get(added.id) as
      | { name: string }
      | undefined
    expect(row?.name).toBe('Registry Refresh Failure')
    expect(
      state.published.filter((event) => (event as { type?: string }).type === 'providers.changed')
    ).toHaveLength(1)
    await vi.waitFor(() => {
      expect(state.warns.join('\n')).toContain('刷新模型注册表失败')
    })
    expect(service.getById(added.id)?.apiKey).toBe('fake-registry-fail-key')
    registry.dispose()
  })

  it('desktop sync public error is safe: 401 body/key echo/query are stripped from the thrown error and diagnostics', async () => {
    const keySentinel = 'fake-host-sync-key-sentinel'
    const diagnostics: unknown[] = []
    const service = makeService({
      onDiagnostic: (event) => diagnostics.push(event)
    })
    await service.initialize()
    const provider = await service.addProvider({
      name: 'Sync Error Provider',
      baseUrl: 'http://sync-error.local/v1',
      apiKey: keySentinel,
      apiProtocol: 'openai-completions'
    })
    state.published.length = 0
    const stub = stubFetch(() => jsonResponse({ error: `upstream echoes ${keySentinel}` }, 401))
    const error = await service.syncModelsFromProvider(provider.id).catch((reason) => reason)
    expect(error).toMatchObject({ name: 'ProviderModelFetchError', code: 'http', status: 401 })
    expect(String(error)).toContain('HTTP 401')
    expect(String(error)).not.toContain(keySentinel)
    expect(String(error)).not.toContain('upstream echoes')
    expect(String(error)).not.toContain('?key=')
    expect((error as Error & { cause?: unknown }).cause).toBeUndefined()
    expect(stub.calls).toHaveLength(1)
    for (const event of diagnostics) {
      expect(JSON.stringify(event)).not.toContain(keySentinel)
      expect(JSON.stringify(event)).not.toContain('upstream echoes')
    }
    expect(service.listModels(provider.id)).toEqual([])
    expect(
      state.published.filter((event) => (event as { type?: string }).type === 'providers.changed')
    ).toEqual([])
  })
})
