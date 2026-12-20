/**
 * Desktop `ProviderOAuthService` facade tests over the shared `ProviderOAuthCoordinator`.
 *
 * Core coordinator rules (concurrency, write admission, generation invalidation, prompt
 * ownership, error redaction) are covered in `providerOAuthCoordinator*.test.ts`. This suite
 * verifies the desktop host wiring (`getModelRegistry`, `providerCredentialPort`, `settingsDao`,
 * `logger`) plus end-to-end flows against real `createModelRegistry` and an in-process fake
 * Kimi OAuth host (RR-1 / RR-2 / RR-3).
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  createModelRegistry,
  type ModelRegistry,
  type ProviderCredentialPort,
  type ProviderRow
} from '@shuvix/agent-runtime'

const hoisted = vi.hoisted(() => ({
  settings: new Map<string, string>(),
  confirmedSettings: new Map<string, string>(),
  persist: undefined as unknown as (key: string, value: string) => Promise<void>,
  warnings: [] as string[],
  upserts: [] as Array<[string, string]>,
  registry: undefined as unknown as ModelRegistry,
  port: undefined as unknown as ProviderCredentialPort
}))

vi.mock('electron', () => ({
  app: { getPath: () => '/nonexistent/shuvix-unit/user-data', isPackaged: false }
}))
vi.mock('../../dao/providerDao', () => ({ providerDao: {} }))
vi.mock('../../dao/settingsDao', () => ({
  settingsDao: {
    findByKey: (key: string) => hoisted.confirmedSettings.get(key),
    findOptimistic: (key: string) => hoisted.settings.get(key),
    upsert: (key: string, value: string) => {
      hoisted.upserts.push([key, value])
      const hadConfirmed = hoisted.confirmedSettings.has(key)
      const confirmed = hoisted.confirmedSettings.get(key)
      hoisted.settings.set(key, value)
      return Promise.resolve()
        .then(() => hoisted.persist(key, value))
        .then(
          () => {
            hoisted.confirmedSettings.set(key, value)
          },
          (error) => {
            if (hadConfirmed) hoisted.settings.set(key, confirmed!)
            else hoisted.settings.delete(key)
            throw error
          }
        )
    }
  }
}))
vi.mock('../models', () => ({
  getModelRegistry: () => hoisted.registry,
  providerCredentialPort: {
    listProviders: () => hoisted.port.listProviders(),
    listModels: () => hoisted.port.listModels(),
    readOAuth: (id: string) => hoisted.port.readOAuth(id),
    saveOAuth: (id: string, json: string) => hoisted.port.saveOAuth(id, json),
    clearOAuth: (id: string) => hoisted.port.clearOAuth(id)
  }
}))
vi.mock('../../logger', () => ({
  createLogger: () => ({
    info: () => {},
    warn: (message: string) => hoisted.warnings.push(message),
    error: () => {},
    debug: () => {}
  })
}))

import { ProviderOAuthService, type ProviderOAuthUiEvent } from '../providerOAuthService'

const XAI_UUID = '0193a7c2-0000-7000-8000-0000000000a1'
const KIMI_UUID = '0193a7c2-0000-7000-8000-0000000000b1'
const CUSTOM_UUID = '0193a7c2-0000-7000-8000-0000000000c1'

interface FakePort extends ProviderCredentialPort {
  rows: ProviderRow[]
  oauth: Map<string, string>
  clearOAuth: ReturnType<typeof vi.fn<(id: string) => void>>
}

function makePort(): FakePort {
  const oauth = new Map<string, string>()
  const rows: ProviderRow[] = [
    {
      id: XAI_UUID,
      name: 'xai',
      isBuiltin: true,
      isEnabled: true,
      apiKey: 'sk-xai',
      baseUrl: '',
      apiProtocol: '',
      metadata: '{}'
    },
    {
      id: KIMI_UUID,
      name: 'kimi-coding',
      isBuiltin: true,
      isEnabled: true,
      apiKey: 'sk-kimi',
      baseUrl: '',
      apiProtocol: '',
      metadata: '{}'
    },
    {
      id: 'openai',
      name: 'openai',
      isBuiltin: true,
      isEnabled: true,
      apiKey: 'sk-openai',
      baseUrl: '',
      apiProtocol: '',
      metadata: '{}'
    },
    {
      id: 'anthropic',
      name: 'anthropic',
      isBuiltin: true,
      isEnabled: true,
      apiKey: 'sk-ant',
      baseUrl: '',
      apiProtocol: '',
      metadata: '{}'
    },
    {
      id: CUSTOM_UUID,
      name: 'xai',
      isBuiltin: false,
      isEnabled: true,
      apiKey: 'sk-custom',
      baseUrl: 'https://custom.local/v1',
      apiProtocol: 'openai-completions',
      metadata: '{}'
    }
  ]
  return {
    rows,
    oauth,
    listProviders: () => rows,
    listModels: () => [],
    readOAuth: (id) => oauth.get(id),
    saveOAuth: (id, json) => {
      oauth.set(id, json)
    },
    clearOAuth: vi.fn((id: string) => {
      oauth.delete(id)
    })
  }
}

let port: FakePort

beforeEach(() => {
  hoisted.settings.clear()
  hoisted.confirmedSettings.clear()
  hoisted.persist = async () => {}
  hoisted.warnings.length = 0
  hoisted.upserts.length = 0
  port = makePort()
  hoisted.port = port
  hoisted.registry = createModelRegistry({ port })
})

afterEach(() => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

describe('Desktop ProviderOAuthService · real model registry wiring', () => {
  it('supports built-in xai/kimi-coding/openai (including UUID rows) and rejects anthropic/custom', () => {
    const svc = new ProviderOAuthService()
    expect(svc.supports(XAI_UUID)).toBe(true)
    expect(svc.supports(KIMI_UUID)).toBe(true)
    expect(svc.supports('openai')).toBe(true)
    expect(svc.supports('anthropic')).toBe(false)
    expect(svc.supports(CUSTOM_UUID)).toBe(false)
    expect(svc.supports('missing')).toBe(false)
  })

  it('status reads the uuid builtin row through the slug; a corrupt record reads as signed out', async () => {
    const svc = new ProviderOAuthService()
    expect((await svc.status(XAI_UUID)).connected).toBe(false)

    const expires = Date.now() + 3_600_000
    port.oauth.set(XAI_UUID, JSON.stringify({ access: 'a', refresh: 'r', expires }))
    expect(await svc.status(XAI_UUID)).toEqual({
      supported: true,
      slug: 'xai',
      connected: true,
      expiresAt: expires,
      pending: false
    })

    port.oauth.set(XAI_UUID, '{not json')
    expect(await svc.status(XAI_UUID)).toMatchObject({ connected: false, expiresAt: null })
  })

  it('logout clears the builtin row record by its row id and keeps the API key', async () => {
    const svc = new ProviderOAuthService()
    port.oauth.set(
      XAI_UUID,
      JSON.stringify({ access: 'a', refresh: 'r', expires: Date.now() + 1e6 })
    )
    port.oauth.set(CUSTOM_UUID, JSON.stringify({ access: 'c', refresh: 'c', expires: 1 }))

    await svc.logout(XAI_UUID)

    expect(port.clearOAuth).toHaveBeenCalledWith(XAI_UUID)
    expect(port.oauth.has(XAI_UUID)).toBe(false)
    expect(port.oauth.has(CUSTOM_UUID)).toBe(true)
    expect(port.rows.find((r) => r.id === XAI_UUID)?.apiKey).toBe('sk-xai')
    expect((await svc.status(XAI_UUID)).connected).toBe(false)
  })

  it('RR-1 an invalid confirmed device ID fails OpenAI locally before opening any port', async () => {
    hoisted.confirmedSettings.set('provider.oauthDeviceId', 'not-a-uuid')
    hoisted.settings.set('provider.oauthDeviceId', 'not-a-uuid')
    const svc = new ProviderOAuthService()
    const events: ProviderOAuthUiEvent[] = []

    const result = await svc.login('openai', (event) => events.push(event))

    expect(result.success).toBe(false)
    expect(result.cancelled).toBeUndefined()
    expect(result.error).toMatch(/requires a device ID/)
    expect(events).toEqual([{ providerId: 'openai', kind: 'finished' }])
    expect(port.oauth.has('openai')).toBe(false)
  })
})

interface FakeKimiAuth {
  base: string
  deviceRequests: number
  polls: number
  answer: (poll: number) => { status: number; body: Record<string, unknown> }
  close: () => Promise<void>
}

const KIMI_USER_CODE = 'KIMI-7788'
const KIMI_EXPIRES_IN = 3600

async function startFakeKimiAuth(): Promise<FakeKimiAuth> {
  const state: FakeKimiAuth = {
    base: '',
    deviceRequests: 0,
    polls: 0,
    answer: (poll: number) =>
      poll < 2
        ? { status: 400, body: { error: 'authorization_pending' } }
        : {
            status: 200,
            body: {
              access_token: 'kimi-access',
              refresh_token: 'kimi-refresh',
              expires_in: KIMI_EXPIRES_IN,
              token_type: 'Bearer'
            }
          },
    close: async () => {}
  }
  const reply = (res: ServerResponse, status: number, body: unknown): void => {
    res.writeHead(status, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify(body))
  }
  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    req.resume()
    req.on('end', () => {
      if (req.method === 'POST' && req.url === '/api/oauth/device_authorization') {
        state.deviceRequests += 1
        reply(res, 200, {
          device_code: 'kimi-device-code',
          user_code: KIMI_USER_CODE,
          verification_uri: `${state.base}/device`,
          verification_uri_complete: `${state.base}/device?user_code=${KIMI_USER_CODE}`,
          interval: 1,
          expires_in: 600
        })
        return
      }
      if (req.method === 'POST' && req.url === '/api/oauth/token') {
        state.polls += 1
        const { status, body } = state.answer(state.polls)
        reply(res, status, body)
        return
      }
      reply(res, 404, { error: 'not_found' })
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  state.base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  state.close = () =>
    new Promise<void>((resolve) => {
      server.closeAllConnections()
      server.close(() => resolve())
    })
  return state
}

describe('RR against the real registry and pi’s real Kimi device flow (in-process fake auth host)', () => {
  let fake: FakeKimiAuth

  beforeEach(async () => {
    fake = await startFakeKimiAuth()
    vi.stubEnv('KIMI_CODE_OAUTH_HOST', fake.base)
  })

  afterEach(async () => {
    await fake.close()
  })

  it('RR-2 signs in end to end: device code shown, credential stored, status connected, logout keeps the key', async () => {
    const svc = new ProviderOAuthService()
    const events: ProviderOAuthUiEvent[] = []

    const before = Date.now()
    const result = await svc.login(KIMI_UUID, (event) => events.push(event))
    const after = Date.now()

    expect(result).toEqual({ success: true })
    const device = events.find((e) => e.kind === 'device_code')
    expect(device).toMatchObject({
      providerId: KIMI_UUID,
      kind: 'device_code',
      userCode: KIMI_USER_CODE,
      verificationUri: `${fake.base}/device?user_code=${KIMI_USER_CODE}`
    })
    expect(events.at(-1)).toEqual({ providerId: KIMI_UUID, kind: 'finished' })
    expect(fake.deviceRequests).toBe(1)
    expect(fake.polls).toBe(2)
    expect([...port.oauth.keys()]).toEqual([KIMI_UUID])

    const status = await svc.status(KIMI_UUID)
    expect(status).toMatchObject({
      supported: true,
      slug: 'kimi-coding',
      connected: true,
      pending: false
    })
    expect(status.expiresAt).toBeGreaterThanOrEqual(before + KIMI_EXPIRES_IN * 1000)
    expect(status.expiresAt).toBeLessThanOrEqual(after + KIMI_EXPIRES_IN * 1000)

    await svc.logout(KIMI_UUID)
    expect((await svc.status(KIMI_UUID)).connected).toBe(false)
    expect(port.oauth.has(KIMI_UUID)).toBe(false)
    expect(port.rows.find((r) => r.id === KIMI_UUID)?.apiKey).toBe('sk-kimi')
  }, 15_000)

  it('RR-3 a denied authorization fails safely and stores nothing', async () => {
    fake.answer = () => ({ status: 400, body: { error: 'access_denied' } })
    const svc = new ProviderOAuthService()

    const result = await svc.login(KIMI_UUID, () => {})

    expect(result.success).toBe(false)
    expect(result.cancelled).toBeUndefined()
    expect(port.oauth.size).toBe(0)
    expect((await svc.status(KIMI_UUID)).connected).toBe(false)
  }, 15_000)

  it('RR-3 cancelling while polling ends the login as cancelled and stops polling', async () => {
    fake.answer = () => ({ status: 400, body: { error: 'authorization_pending' } })
    const svc = new ProviderOAuthService()

    const login = svc.login(KIMI_UUID, () => {})
    await vi.waitFor(() => expect(fake.polls).toBeGreaterThanOrEqual(1), { timeout: 5000 })
    svc.cancelLogin(KIMI_UUID)
    const result = await login
    const pollsAtCancel = fake.polls

    expect(result.success).toBe(false)
    expect(result.cancelled).toBe(true)
    expect(port.oauth.size).toBe(0)
    await new Promise((resolve) => setTimeout(resolve, 1500))
    expect(fake.polls).toBe(pollsAtCancel)
  }, 15_000)
})
