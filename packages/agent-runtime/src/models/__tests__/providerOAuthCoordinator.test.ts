import { afterEach, describe, expect, it, vi } from 'vitest'
import { ModelsError, type AuthEvent, type AuthPrompt } from '@earendil-works/pi-ai'
import {
  DEFAULT_PROVIDER_OAUTH_SLUGS,
  PROVIDER_OAUTH_DEVICE_ID_KEY,
  ProviderOAuthCoordinator,
  ProviderOAuthError,
  providerOAuthSafeMessage,
  type ProviderOAuthCredentialPort,
  type ProviderOAuthDiagnostic,
  type ProviderOAuthErrorCode,
  type ProviderOAuthModelsPort,
  type ProviderOAuthSettingsPort,
  type ProviderOAuthUiEvent
} from '../providerOAuthCoordinator'
import type { CoordinatedCredentialStore } from '../credentialStore'
import type { ProviderRow } from '../port'

interface Deferred<T> {
  promise: Promise<T>
  resolve: (value: T | PromiseLike<T>) => void
  reject: (reason?: unknown) => void
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function providerRow(id: string, name: string, isBuiltin = true): ProviderRow {
  return {
    id,
    name,
    displayName: name,
    isBuiltin,
    isEnabled: true,
    apiKey: '',
    baseUrl: '',
    apiProtocol: 'openai-completions',
    metadata: '{}'
  }
}

const DEFAULT_ROWS = [
  providerRow('xai', 'xai'),
  providerRow('kimi-coding', 'kimi-coding'),
  providerRow('openai', 'openai'),
  providerRow('legacy-openai-row', 'openai'),
  providerRow('custom-row', 'Custom Provider', false)
]

type LoginReturn = Record<string, unknown>

interface InteractionLike {
  signal: AbortSignal
  notify: (event: AuthEvent) => void
  prompt: (prompt: AuthPrompt) => Promise<string>
}

interface LoginOptionsLike {
  getDeviceId?: () => string
  agentName?: string
}

interface LoginContext {
  slug: string
  interaction: InteractionLike
  options?: LoginOptionsLike
}

interface HarnessOptions {
  rows?: ProviderRow[]
  supportedSlugs?: readonly string[]
  login?: (ctx: LoginContext) => Promise<unknown> | unknown
  logout?: (slug: string) => Promise<void> | void
  checkAuth?: (
    slug: string
  ) =>
    | Promise<{ type: 'oauth' | 'api_key' } | undefined>
    | { type: 'oauth' | 'api_key' }
    | undefined
  readOAuth?: (rowId: string) => string | undefined
  clearOAuth?: (rowId: string) => Promise<void> | void
  settingsInitial?: Record<string, string>
  setSettings?: (key: string, value: string) => Promise<void> | void
  openExternal?: (url: string) => void | Promise<unknown>
  loginTimeoutMs?: number
}

function defaultCredential(): unknown {
  return {
    type: 'oauth',
    access: 'fake-access-token',
    refresh: 'fake-refresh-token',
    expires: Date.now() + 60 * 60 * 1000
  }
}

interface CoordinatorHarness {
  coordinator: ProviderOAuthCoordinator
  models: {
    login: ReturnType<typeof vi.fn>
    logout: ReturnType<typeof vi.fn>
    checkAuth: ReturnType<typeof vi.fn>
    getProvider: ReturnType<typeof vi.fn>
  }
  store: {
    modifyCoordinated: ReturnType<typeof vi.fn>
    delete: ReturnType<typeof vi.fn>
  }
  port: {
    listProviders: ReturnType<typeof vi.fn>
    readOAuth: ReturnType<typeof vi.fn>
    clearOAuth: ReturnType<typeof vi.fn>
  }
  settings: {
    get: ReturnType<typeof vi.fn>
    getOptimistic: ReturnType<typeof vi.fn>
    set: ReturnType<typeof vi.fn>
  }
  values: Map<string, string>
  loginCalls: Array<{
    slug: string
    interaction: InteractionLike
    options?: LoginOptionsLike
  }>
  diagnostics: ProviderOAuthDiagnostic[]
  rows: ProviderRow[]
}

function createHarness(options: HarnessOptions = {}): CoordinatorHarness {
  const rows = options.rows ?? DEFAULT_ROWS
  const values = new Map(Object.entries(options.settingsInitial ?? {}))
  const settings = {
    get: vi.fn((key: string) => values.get(key)),
    getOptimistic: vi.fn((key: string) => values.get(key)),
    set: vi.fn(async (key: string, value: string) => {
      if (options.setSettings) {
        await options.setSettings(key, value)
        values.set(key, value)
        return
      }
      values.set(key, value)
    })
  }
  const loginCalls: Array<{
    slug: string
    interaction: InteractionLike
    options?: LoginOptionsLike
  }> = []
  const flowLogin = vi.fn(
    async (
      slug: string,
      interaction: InteractionLike,
      loginOptions?: LoginOptionsLike
    ): Promise<LoginReturn> => {
      loginCalls.push({ slug, interaction, options: loginOptions })
      if (options.login) {
        const result = await options.login({ slug, interaction, options: loginOptions })
        return (result ?? defaultCredential()) as LoginReturn
      }
      return defaultCredential() as LoginReturn
    }
  )
  const models = {
    login: vi.fn(),
    logout: vi.fn(),
    checkAuth: vi.fn(async (slug: string) => {
      return options.checkAuth ? await options.checkAuth(slug) : undefined
    }),
    getProvider: vi.fn((slug: string) => ({
      id: slug,
      auth: {
        oauth: {
          login: (interaction: InteractionLike, loginOptions?: LoginOptionsLike) =>
            flowLogin(slug, interaction, loginOptions)
        }
      }
    }))
  }
  const store = {
    modifyCoordinated: vi.fn(
      async (
        _providerId: string,
        fn: () => Promise<unknown>,
        modifyOptions?: { signal?: AbortSignal; onAdmitted?: () => void }
      ) => {
        modifyOptions?.onAdmitted?.()
        return await fn()
      }
    ),
    delete: vi.fn(async (credentialId: string) => {
      if (options.logout) {
        await options.logout(credentialId)
        return
      }
      await options.clearOAuth?.(credentialId)
    })
  }
  const port = {
    listProviders: vi.fn(() => rows),
    readOAuth: vi.fn((rowId: string) => (options.readOAuth ? options.readOAuth(rowId) : undefined)),
    clearOAuth: vi.fn(async (rowId: string) => {
      await options.clearOAuth?.(rowId)
    })
  }
  const diagnostics: ProviderOAuthDiagnostic[] = []
  const coordinator = new ProviderOAuthCoordinator({
    models: () => models as unknown as ProviderOAuthModelsPort,
    port: () => port as unknown as ProviderOAuthCredentialPort,
    credentialStore: () => store as unknown as CoordinatedCredentialStore,
    settings: settings as unknown as ProviderOAuthSettingsPort,
    supportedSlugs: options.supportedSlugs,
    openExternal: options.openExternal,
    onDiagnostic: (event) => diagnostics.push(event),
    loginTimeoutMs: options.loginTimeoutMs
  })
  return {
    coordinator,
    models,
    store,
    port,
    settings,
    values,
    loginCalls,
    diagnostics,
    rows
  }
}

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('ProviderOAuthCoordinator · support matrix & status', () => {
  it('OAUTH-SUP-01 desktop default supports xai/kimi-coding/openai incl legacy builtin UUID row; custom/unsupported rejected safely', async () => {
    const h = createHarness({
      readOAuth: (id) =>
        id === 'xai'
          ? JSON.stringify({ type: 'oauth', access: 'a', refresh: 'r', expires: 1234 })
          : undefined,
      checkAuth: async (slug) => (slug === 'xai' ? { type: 'oauth' } : undefined)
    })
    expect(DEFAULT_PROVIDER_OAUTH_SLUGS).toEqual(['xai', 'kimi-coding', 'openai'])
    for (const id of ['xai', 'kimi-coding', 'openai', 'legacy-openai-row']) {
      expect(h.coordinator.supports(id), id).toBe(true)
    }
    expect(h.coordinator.supports('custom-row')).toBe(false)
    expect(h.coordinator.supports('missing-row')).toBe(false)

    const events: ProviderOAuthUiEvent[] = []
    await expect(h.coordinator.login('custom-row', (event) => events.push(event))).resolves.toEqual(
      {
        success: false,
        error: providerOAuthSafeMessage('unsupported'),
        code: 'unsupported'
      }
    )
    expect(h.models.login).not.toHaveBeenCalled()
    expect(events).toEqual([])
    const unsupportedDiagnostic = h.diagnostics.at(-1)
    expect(unsupportedDiagnostic).toMatchObject({
      operation: 'oauth-login',
      code: 'unsupported',
      message: providerOAuthSafeMessage('unsupported')
    })
    expect(unsupportedDiagnostic?.providerId).toBeUndefined()

    await expect(h.coordinator.logout('missing-row')).rejects.toMatchObject({
      name: 'ProviderOAuthError',
      code: 'validation',
      message: 'Provider not found.'
    })
    expect(await h.coordinator.status('custom-row')).toEqual({
      supported: false,
      connected: false,
      expiresAt: null,
      pending: false
    })
    expect(await h.coordinator.status('xai')).toEqual({
      supported: true,
      slug: 'xai',
      connected: true,
      expiresAt: 1234,
      pending: false
    })
  })

  it('OAUTH-SUP-02 iOS whitelist only xai/kimi-coding; normalized/unknown ignored; live status and safe failed status', async () => {
    const checkAuth = vi.fn(async (slug: string) =>
      slug === 'xai' ? ({ type: 'oauth' } as const) : undefined
    )
    const h = createHarness({
      supportedSlugs: ['XAI', ' kimi-coding ', 'not-a-provider'],
      checkAuth,
      readOAuth: (id) =>
        id === 'xai'
          ? JSON.stringify({ type: 'oauth', access: 'a', refresh: 'r', expires: 5555 })
          : undefined
    })
    expect(h.coordinator.supports('xai')).toBe(true)
    expect(h.coordinator.supports('kimi-coding')).toBe(true)
    expect(h.coordinator.supports('openai')).toBe(false)
    expect(h.coordinator.supports('legacy-openai-row')).toBe(false)
    expect(await h.coordinator.status('openai')).toEqual({
      supported: false,
      connected: false,
      expiresAt: null,
      pending: false
    })
    expect(await h.coordinator.status('xai')).toEqual({
      supported: true,
      slug: 'xai',
      connected: true,
      expiresAt: 5555,
      pending: false
    })

    checkAuth.mockResolvedValueOnce(undefined)
    expect(await h.coordinator.status('xai')).toEqual({
      supported: true,
      slug: 'xai',
      connected: false,
      expiresAt: null,
      pending: false
    })

    checkAuth.mockRejectedValueOnce(new Error('raw status failure fake-status-secret'))
    expect(await h.coordinator.status('xai')).toEqual({
      supported: true,
      slug: 'xai',
      connected: false,
      expiresAt: null,
      pending: false
    })
    expect(h.diagnostics.at(-1)).toMatchObject({
      operation: 'oauth-status',
      providerId: 'xai',
      slug: 'xai',
      code: 'failed'
    })
    expect(JSON.stringify(h.diagnostics)).not.toContain('fake-status-secret')
  })
})

describe('ProviderOAuthCoordinator · installation ID', () => {
  it('OAUTH-ID-01 historical setting value wins and is stable without writing settings', async () => {
    const deviceIds: string[] = []
    const h = createHarness({
      settingsInitial: { [PROVIDER_OAUTH_DEVICE_ID_KEY]: 'legacy-device-id' },
      login: async ({ options }) => {
        deviceIds.push(options?.getDeviceId?.() ?? 'missing', options?.getDeviceId?.() ?? 'missing')
        return undefined
      }
    })
    await expect(h.coordinator.login('xai', () => undefined)).resolves.toEqual({ success: true })
    expect(deviceIds).toEqual(['legacy-device-id', 'legacy-device-id'])
    expect(h.settings.set).not.toHaveBeenCalled()
  })

  it('OAUTH-ID-02 concurrent logins share one generated ID/settings write; write failure diagnoses and retries; same process stays stable', async () => {
    const gate = deferred<void>()
    const ids: string[] = []
    let setCalls = 0
    const concurrent = createHarness({
      login: async ({ options }) => {
        const id = options?.getDeviceId?.()
        if (id) ids.push(id)
        return undefined
      },
      setSettings: async () => {
        setCalls += 1
        await gate.promise
      }
    })
    const first = concurrent.coordinator.login('xai', () => undefined)
    const second = concurrent.coordinator.login('kimi-coding', () => undefined)
    await vi.waitFor(() => expect(ids).toHaveLength(2))
    expect(ids[0]).toBeTruthy()
    expect(ids[0]).toBe(ids[1])
    expect(setCalls).toBe(1)
    gate.resolve()
    await expect(first).resolves.toEqual({ success: true })
    await expect(second).resolves.toEqual({ success: true })

    const retryIds: string[] = []
    let failOnce = true
    const retry = createHarness({
      login: async ({ options }) => {
        const id = options?.getDeviceId?.()
        if (id) retryIds.push(id)
        return undefined
      },
      setSettings: async () => {
        if (failOnce) {
          failOnce = false
          throw new Error('settings write failed fake-settings-secret')
        }
      }
    })
    await expect(retry.coordinator.login('xai', () => undefined)).resolves.toEqual({
      success: true
    })
    await vi.waitFor(() => {
      expect(
        retry.diagnostics.some(
          (entry) => entry.operation === 'oauth-device-id' && entry.code === 'persistence'
        )
      ).toBe(true)
    })
    expect(retryIds[0]).toBeTruthy()
    expect(JSON.stringify(retry.diagnostics)).not.toContain('fake-settings-secret')
    expect(retry.settings.set).toHaveBeenCalledTimes(1)

    await expect(retry.coordinator.login('xai', () => undefined)).resolves.toEqual({
      success: true
    })
    await vi.waitFor(() => expect(retry.settings.set).toHaveBeenCalledTimes(2))
    expect(retryIds[1]).toBe(retryIds[0])
    await expect(retry.coordinator.login('xai', () => undefined)).resolves.toEqual({
      success: true
    })
    expect(retryIds[2]).toBe(retryIds[0])
    expect(retry.settings.set).toHaveBeenCalledTimes(2)
  })
})

describe('ProviderOAuthCoordinator · events, prompts, browser opening', () => {
  it('OAUTH-EVT-01 only http(s) consent URLs emit/open; empty messages ignored; open failures isolated and secret-free', async () => {
    const opened: string[] = []
    const diagnostics: ProviderOAuthDiagnostic[] = []
    const h = createHarness({
      openExternal: async (url) => {
        opened.push(url)
        throw new Error(`open failed fake-open-secret ${url}`)
      },
      login: async ({ interaction }) => {
        interaction.notify({
          type: 'auth_url',
          url: 'https://auth.example.test/start?state=fake-state'
        })
        interaction.notify({
          type: 'device_code',
          userCode: 'ABCD',
          verificationUri: 'http://verify.example.test/device',
          expiresInSeconds: 60
        })
        interaction.notify({ type: 'info', message: 'Working' })
        interaction.notify({ type: 'progress', message: '' })
        return undefined
      }
    })
    const events: ProviderOAuthUiEvent[] = []
    await expect(h.coordinator.login('xai', (event) => events.push(event))).resolves.toEqual({
      success: true
    })
    expect(events).toEqual([
      {
        providerId: 'xai',
        kind: 'auth_url',
        url: 'https://auth.example.test/start?state=fake-state'
      },
      {
        providerId: 'xai',
        kind: 'device_code',
        userCode: 'ABCD',
        verificationUri: 'http://verify.example.test/device',
        expiresInSeconds: 60
      },
      { providerId: 'xai', kind: 'message', message: 'Working' },
      { providerId: 'xai', kind: 'finished' }
    ])
    expect(opened).toEqual([
      'https://auth.example.test/start?state=fake-state',
      'http://verify.example.test/device'
    ])
    await vi.waitFor(() =>
      expect(
        h.diagnostics.filter(
          (entry) => entry.operation === 'oauth-external-open' && entry.code === 'failed'
        )
      ).toHaveLength(2)
    )
    expect(JSON.stringify(h.diagnostics)).not.toContain('fake-open-secret')

    const platformOpen = vi.fn()
    const perLoginOpen = vi.fn(async () => {
      throw new Error('per-login open failure fake-login-open-secret')
    })
    const overridden = createHarness({
      openExternal: platformOpen,
      login: async ({ interaction }) => {
        interaction.notify({ type: 'auth_url', url: 'https://example.test/overridden' })
        return undefined
      }
    })
    await expect(
      overridden.coordinator.login('xai', () => undefined, { openExternal: perLoginOpen })
    ).resolves.toEqual({ success: true })
    expect(perLoginOpen).toHaveBeenCalledWith('https://example.test/overridden')
    expect(platformOpen).not.toHaveBeenCalled()
    await vi.waitFor(() =>
      expect(
        overridden.diagnostics.some(
          (entry) => entry.operation === 'oauth-external-open' && entry.code === 'failed'
        )
      ).toBe(true)
    )
    expect(JSON.stringify(overridden.diagnostics)).not.toContain('fake-login-open-secret')

    const invalidOpened: string[] = []
    const invalid = createHarness({
      openExternal: (url) => {
        invalidOpened.push(url)
      },
      login: async ({ interaction }) => {
        interaction.notify({ type: 'auth_url', url: 'javascript:alert(1)' })
        return undefined
      }
    })
    const invalidEvents: ProviderOAuthUiEvent[] = []
    await expect(
      invalid.coordinator.login('xai', (event) => invalidEvents.push(event))
    ).resolves.toEqual({
      success: false,
      error: 'The provider returned an unsupported sign-in link.',
      code: 'validation'
    })
    expect(invalidEvents).toEqual([{ providerId: 'xai', kind: 'finished' }])
    expect(invalidOpened).toEqual([])

    void diagnostics
  })

  it('OAUTH-EVT-02 throwing notify listener never breaks flow/persistence/cleanup', async () => {
    const h = createHarness({
      login: async ({ interaction }) => {
        interaction.notify({ type: 'info', message: 'hello' })
        interaction.notify({ type: 'auth_url', url: 'https://example.test/notify' })
        return undefined
      },
      openExternal: () => {
        throw new Error('sync browser failure fake-browser-secret')
      }
    })
    const notify = vi.fn(() => {
      throw new Error('notify listener failed')
    })
    await expect(h.coordinator.login('xai', notify)).resolves.toEqual({ success: true })
    expect(notify).toHaveBeenCalled()
    expect(await h.coordinator.status('xai')).toMatchObject({ pending: false })
    expect(JSON.stringify(h.diagnostics)).not.toContain('fake-browser-secret')
    expect(h.diagnostics.some((entry) => entry.operation === 'oauth-external-open')).toBe(true)
  })

  it('OAUTH-EVT-03 prompt lifecycle, owner isolation, stale prompt rejection and select prompt validation', async () => {
    let promptResult: string | undefined
    const events: ProviderOAuthUiEvent[] = []
    const h = createHarness({
      login: async ({ interaction }) => {
        const value = await interaction.prompt({
          type: 'text',
          message: 'Enter code',
          placeholder: '123'
        })
        promptResult = value
        return undefined
      }
    })
    const loginPromise = h.coordinator.login('xai', (event) => events.push(event), {
      owner: 'owner-a'
    })
    await vi.waitFor(() => expect(events.some((event) => event.kind === 'prompt')).toBe(true))
    const promptEvent = events.find((event) => event.kind === 'prompt')
    expect(promptEvent).toMatchObject({
      providerId: 'xai',
      kind: 'prompt',
      input: 'text',
      message: 'Enter code',
      placeholder: '123'
    })
    if (!promptEvent || promptEvent.kind !== 'prompt') throw new Error('missing prompt')
    expect(h.coordinator.answerPrompt('xai', promptEvent.promptId, 'wrong', 'owner-b')).toBe(false)
    expect(h.coordinator.answerPrompt('xai', 'stale-prompt-id', 'code', 'owner-a')).toBe(false)
    expect(h.coordinator.cancelLogin('xai', 'owner-b')).toBe(false)
    expect(h.coordinator.answerPrompt('xai', promptEvent.promptId, 'code-123', 'owner-a')).toBe(
      true
    )
    await expect(loginPromise).resolves.toEqual({ success: true })
    expect(promptResult).toBe('code-123')
    expect(events.filter((event) => event.kind === 'prompt_closed')).toEqual([
      { providerId: 'xai', kind: 'prompt_closed', promptId: promptEvent.promptId }
    ])
    expect(events.at(-1)).toEqual({ providerId: 'xai', kind: 'finished' })
    expect(h.coordinator.answerPrompt('xai', promptEvent.promptId, 'late', 'owner-a')).toBe(false)

    const selectEvents: ProviderOAuthUiEvent[] = []
    const select = createHarness({
      login: async ({ interaction }) => {
        await interaction.prompt({
          type: 'select',
          message: 'Pick one',
          options: [{ id: 'a', label: 'A' }]
        })
        return undefined
      }
    })
    await expect(
      select.coordinator.login('xai', (event) => selectEvents.push(event))
    ).resolves.toEqual({
      success: false,
      error: 'This sign-in flow requested an unsupported prompt.',
      code: 'validation'
    })
    expect(selectEvents.some((event) => event.kind === 'prompt')).toBe(false)
    expect(selectEvents.at(-1)).toEqual({ providerId: 'xai', kind: 'finished' })
  })

  it('OAUTH-EVT-04 cancel aborts login/prompt, emits finished once, clears pending and records cancelled diagnostic', async () => {
    const events: ProviderOAuthUiEvent[] = []
    let aborted = false
    const entered = deferred<void>()
    const h = createHarness({
      login: async ({ interaction }) => {
        interaction.notify({ type: 'auth_url', url: 'https://example.test/cancel' })
        entered.resolve()
        await new Promise<void>((_resolve, reject) => {
          interaction.signal.addEventListener('abort', () => {
            aborted = true
            reject(new Error('flow aborted'))
          })
        })
        return undefined
      }
    })
    const promise = h.coordinator.login('xai', (event) => events.push(event), {
      owner: 'owner-a'
    })
    await entered.promise
    expect(h.coordinator.cancelLogin('xai', 'owner-b')).toBe(false)
    expect(h.coordinator.cancelLogin('xai', 'owner-a')).toBe(true)
    await expect(promise).resolves.toEqual({
      success: false,
      error: providerOAuthSafeMessage('cancelled'),
      cancelled: true,
      code: 'cancelled'
    })
    expect(aborted).toBe(true)
    expect(events.filter((event) => event.kind === 'finished')).toHaveLength(1)
    expect(await h.coordinator.status('xai')).toMatchObject({ pending: false })
    expect(h.diagnostics.at(-1)).toMatchObject({
      operation: 'oauth-login',
      providerId: 'xai',
      slug: 'xai',
      code: 'cancelled'
    })
  })

  it('OAUTH-EVT-05 timeout uses fixed timeout category and clears pending', async () => {
    vi.useFakeTimers()
    const events: ProviderOAuthUiEvent[] = []
    let aborted = false
    const entered = deferred<void>()
    const h = createHarness({
      loginTimeoutMs: 1000,
      login: async ({ interaction }) => {
        entered.resolve()
        await new Promise<void>((_resolve, reject) => {
          interaction.signal.addEventListener('abort', () => {
            aborted = true
            reject(new Error('timeout abort'))
          })
        })
        return undefined
      }
    })
    const promise = h.coordinator.login('xai', (event) => events.push(event))
    await entered.promise
    expect(await h.coordinator.status('xai')).toMatchObject({ pending: true })
    await vi.advanceTimersByTimeAsync(1000)
    await expect(promise).resolves.toEqual({
      success: false,
      error: providerOAuthSafeMessage('timeout'),
      code: 'timeout'
    })
    expect(aborted).toBe(true)
    expect(events.filter((event) => event.kind === 'finished')).toHaveLength(1)
    expect(await h.coordinator.status('xai')).toMatchObject({ pending: false })
  })

  it('OAUTH-EVT-06 dispose cancels active prompt/login and rejects later login/logout with disposed', async () => {
    const events: ProviderOAuthUiEvent[] = []
    const entered = deferred<void>()
    const h = createHarness({
      loginTimeoutMs: 60_000,
      login: async ({ interaction }) => {
        entered.resolve()
        await interaction.prompt({ type: 'text', message: 'waiting' })
        return undefined
      }
    })
    const promise = h.coordinator.login('xai', (event) => events.push(event))
    await entered.promise
    await vi.waitFor(() => expect(events.some((event) => event.kind === 'prompt')).toBe(true))
    h.coordinator.dispose()
    await expect(promise).resolves.toEqual({
      success: false,
      error: providerOAuthSafeMessage('cancelled'),
      cancelled: true,
      code: 'cancelled'
    })
    expect(events.filter((event) => event.kind === 'prompt_closed')).toHaveLength(1)
    expect(events.at(-1)).toEqual({ providerId: 'xai', kind: 'finished' })
    expect(await h.coordinator.login('xai', () => undefined)).toEqual({
      success: false,
      error: providerOAuthSafeMessage('disposed'),
      code: 'disposed'
    })
    await expect(h.coordinator.logout('xai')).rejects.toMatchObject({
      name: 'ProviderOAuthError',
      code: 'disposed',
      message: providerOAuthSafeMessage('disposed')
    })
  })
})

describe('ProviderOAuthCoordinator · fixed errors & non-initiator isolation', () => {
  it('OAUTH-ERR-01 fixed error categories strip raw message/cause/URL/key from receipts and diagnostics', async () => {
    const secret = 'fake-oauth-error-secret-sentinel'
    const cases: Array<[ProviderOAuthErrorCode, unknown]> = [
      ['validation', new ProviderOAuthError('validation')],
      [
        'network',
        new TypeError(`network failed ${secret} https://bad.invalid/x?key=${secret}`, {
          cause: new Error(`cause ${secret}`)
        })
      ],
      [
        'http',
        Object.assign(new Error(`HTTP 400 body ${secret} https://bad.invalid/x?key=${secret}`), {
          cause: new Error(`cause ${secret}`),
          extraSecret: secret
        })
      ],
      [
        'http',
        new ModelsError('auth', `store failed ${secret}`, {
          cause: new Error(`cause ${secret}`)
        })
      ]
    ]
    for (const [code, error] of cases) {
      const h = createHarness({
        login: async () => {
          throw error
        }
      })
      const events: ProviderOAuthUiEvent[] = []
      const result = await h.coordinator.login('xai', (event) => events.push(event))
      expect(result, code).toEqual({
        success: false,
        error: providerOAuthSafeMessage(code),
        code
      })
      const serialized = `${JSON.stringify(result)} ${JSON.stringify(events)} ${JSON.stringify(h.diagnostics)}`
      expect(serialized, code).not.toContain(secret)
      expect(serialized, code).not.toContain('cause')
      expect(events.at(-1)).toEqual({ providerId: 'xai', kind: 'finished' })
      expect(h.diagnostics.at(-1)).toMatchObject({
        operation: 'oauth-login',
        providerId: 'xai',
        code
      })
    }

    const logout = createHarness({
      logout: async () => {
        throw new Error(`logout raw ${secret} https://bad.invalid/x?key=${secret}`)
      }
    })
    const logoutError = await logout.coordinator.logout('xai').catch((error) => error)
    expect(logoutError).toBeInstanceOf(ProviderOAuthError)
    expect(logoutError).toMatchObject({
      name: 'ProviderOAuthError',
      code: 'persistence',
      message: providerOAuthSafeMessage('persistence')
    })
    expect((logoutError as { cause?: unknown }).cause).toBeUndefined()
    expect(String(logoutError)).not.toContain(secret)
    expect(JSON.stringify(logout.diagnostics)).not.toContain(secret)
    expect(logout.diagnostics.at(-1)).toMatchObject({
      operation: 'oauth-logout',
      code: 'persistence'
    })
  })

  it('OAUTH-ERR-02 non-initiating parallel owner never receives another login events', async () => {
    const secret = 'fake-cross-owner-secret'
    const xaiEvents: ProviderOAuthUiEvent[] = []
    const kimiEvents: ProviderOAuthUiEvent[] = []
    const h = createHarness({
      login: async ({ slug, interaction }) => {
        if (slug === 'xai') {
          interaction.notify({ type: 'info', message: `xai private ${secret}` })
          interaction.notify({ type: 'auth_url', url: 'https://example.test/xai' })
        } else {
          interaction.notify({ type: 'info', message: 'kimi clean' })
          interaction.notify({ type: 'auth_url', url: 'https://example.test/kimi' })
        }
        return undefined
      }
    })
    const first = h.coordinator.login('xai', (event) => xaiEvents.push(event), {
      owner: 'owner-a'
    })
    const second = h.coordinator.login('kimi-coding', (event) => kimiEvents.push(event), {
      owner: 'owner-b'
    })
    await expect(first).resolves.toEqual({ success: true })
    await expect(second).resolves.toEqual({ success: true })
    expect(JSON.stringify(xaiEvents)).toContain(secret)
    expect(JSON.stringify(kimiEvents)).not.toContain(secret)
    expect(kimiEvents.every((event) => event.providerId === 'kimi-coding')).toBe(true)
  })
})

describe('ProviderOAuthCoordinator · per-slug concurrency & logout race', () => {
  it('OAUTH-PER-RACE-01 same slug busy, different slug parallel, cancelForOwner only cancels owned logins', async () => {
    const enteredXai = deferred<void>()
    const enteredKimi = deferred<void>()
    const h = createHarness({
      login: async ({ slug, interaction }) => {
        if (slug === 'xai') enteredXai.resolve()
        if (slug === 'kimi-coding') enteredKimi.resolve()
        await new Promise<void>((_resolve, reject) => {
          interaction.signal.addEventListener('abort', () => reject(new Error('aborted flow')))
        })
        return undefined
      }
    })
    const xaiEvents: ProviderOAuthUiEvent[] = []
    const kimiEvents: ProviderOAuthUiEvent[] = []
    const xaiLogin = h.coordinator.login('xai', (event) => xaiEvents.push(event), {
      owner: 'owner-a'
    })
    await enteredXai.promise
    await expect(
      h.coordinator.login('xai', () => undefined, { owner: 'owner-a' })
    ).resolves.toEqual({
      success: false,
      error: providerOAuthSafeMessage('busy'),
      code: 'busy'
    })
    const kimiLogin = h.coordinator.login('kimi-coding', (event) => kimiEvents.push(event), {
      owner: 'owner-b'
    })
    await enteredKimi.promise
    expect(await h.coordinator.status('xai')).toMatchObject({ pending: true })
    expect(await h.coordinator.status('kimi-coding')).toMatchObject({ pending: true })
    h.coordinator.cancelForOwner('owner-a')
    await expect(xaiLogin).resolves.toMatchObject({
      success: false,
      code: 'cancelled',
      cancelled: true
    })
    expect(await h.coordinator.status('kimi-coding')).toMatchObject({ pending: true })
    expect(h.coordinator.cancelLogin('kimi-coding', 'owner-a')).toBe(false)
    h.coordinator.cancelForOwner('owner-b')
    await expect(kimiLogin).resolves.toMatchObject({
      success: false,
      code: 'cancelled',
      cancelled: true
    })
    expect(xaiEvents.at(-1)).toEqual({ providerId: 'xai', kind: 'finished' })
    expect(kimiEvents.at(-1)).toEqual({ providerId: 'kimi-coding', kind: 'finished' })
  })

  it('OAUTH-PER-RACE-02 logout cancels and waits login settlement before clear; login during logout is rejected; custom rows clear via port', async () => {
    const loginStarted = deferred<void>()
    const releaseLate = deferred<void>()
    let loginSettled = false
    let clearCalled = false
    const h = createHarness({
      login: async () => {
        loginStarted.resolve()
        await releaseLate.promise
        loginSettled = true
        throw new Error('late flow failure')
      },
      logout: async () => {
        // Flow cancellation is raced before abort; an ignored-abort flow must not delay logout.
        expect(loginSettled).toBe(false)
        clearCalled = true
      }
    })
    const loginPromise = h.coordinator.login('xai', () => undefined)
    await loginStarted.promise
    const logoutPromise = h.coordinator.logout('xai')
    await expect(loginPromise).resolves.toMatchObject({
      success: false,
      code: 'cancelled',
      cancelled: true
    })
    await expect(logoutPromise).resolves.toBeUndefined()
    expect(loginSettled).toBe(false)
    expect(clearCalled).toBe(true)
    expect(h.store.modifyCoordinated).not.toHaveBeenCalled()
    releaseLate.resolve()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(loginSettled).toBe(true)
    expect(h.store.modifyCoordinated).not.toHaveBeenCalled()

    const custom = createHarness({
      rows: [...DEFAULT_ROWS, providerRow('custom-row', 'Custom', false)],
      logout: vi.fn()
    })
    await expect(custom.coordinator.logout('custom-row')).resolves.toBeUndefined()
    expect(custom.store.delete).toHaveBeenCalledWith('custom-row')
    expect(custom.models.logout).not.toHaveBeenCalled()

    const narrowed = createHarness({
      supportedSlugs: ['xai', 'kimi-coding'],
      logout: vi.fn()
    })
    await expect(narrowed.coordinator.logout('openai')).resolves.toBeUndefined()
    expect(narrowed.store.delete).toHaveBeenCalledWith('openai')
    expect(narrowed.models.logout).not.toHaveBeenCalled()

    const pendingLogoutClear = deferred<void>()
    const logoutStarted = deferred<void>()
    const noActive = createHarness({
      logout: async () => {
        logoutStarted.resolve()
        await pendingLogoutClear.promise
      }
    })
    const pendingLogout = noActive.coordinator.logout('xai')
    await logoutStarted.promise
    await expect(noActive.coordinator.login('xai', () => undefined)).resolves.toEqual({
      success: false,
      error: providerOAuthSafeMessage('logout-in-progress'),
      code: 'logout-in-progress'
    })
    pendingLogoutClear.resolve()
    await expect(pendingLogout).resolves.toBeUndefined()
  })
})

describe('ProviderOAuthCoordinator · direct flow, write confirmation & O2 matrix', () => {
  interface DirectHarnessOptions {
    rows?: ProviderRow[]
    supportedSlugs?: readonly string[]
    settingsInitial?: Record<string, string>
    setSettings?: (key: string, value: string) => Promise<void> | void
    loginTimeoutMs?: number
    openExternal?: (url: string) => void | Promise<unknown>
    flow?: (interaction: InteractionLike, options?: LoginOptionsLike) => Promise<unknown> | unknown
    modifyCoordinated?: (
      providerId: string,
      fn: () => Promise<unknown>,
      options?: { signal?: AbortSignal; onAdmitted?: () => void }
    ) => Promise<unknown>
  }

  function createDirectHarness(options: DirectHarnessOptions = {}): {
    coordinator: ProviderOAuthCoordinator
    models: {
      login: ReturnType<typeof vi.fn>
      logout: ReturnType<typeof vi.fn>
      checkAuth: ReturnType<typeof vi.fn>
      getProvider: ReturnType<typeof vi.fn>
      credentials: { modifyCoordinated: ReturnType<typeof vi.fn> }
    }
    port: {
      listProviders: ReturnType<typeof vi.fn>
      readOAuth: ReturnType<typeof vi.fn>
      clearOAuth: ReturnType<typeof vi.fn>
    }
    settings: {
      get: ReturnType<typeof vi.fn>
      getOptimistic: ReturnType<typeof vi.fn>
      set: ReturnType<typeof vi.fn>
    }
    values: Map<string, string>
    flowLogin: ReturnType<typeof vi.fn>
    modifyCoordinated: ReturnType<typeof vi.fn>
    diagnostics: ProviderOAuthDiagnostic[]
  } {
    const rows = options.rows ?? DEFAULT_ROWS
    const values = new Map(Object.entries(options.settingsInitial ?? {}))
    const settings = {
      get: vi.fn((key: string) => values.get(key)),
      getOptimistic: vi.fn((key: string) => values.get(key)),
      set: vi.fn(async (key: string, value: string) => {
        if (options.setSettings) {
          await options.setSettings(key, value)
          values.set(key, value)
          return
        }
        values.set(key, value)
      })
    }
    const diagnostics: ProviderOAuthDiagnostic[] = []
    const flowLogin = vi.fn(
      async (interaction: InteractionLike, loginOptions?: LoginOptionsLike) => {
        const flow = options.flow ?? (async () => defaultCredential())
        return await flow(interaction, loginOptions)
      }
    )
    const modifyCoordinated = vi.fn(
      async (
        _providerId: string,
        fn: () => Promise<unknown>,
        modifyOptions?: { signal?: AbortSignal; onAdmitted?: () => void }
      ) => {
        if (options.modifyCoordinated) {
          return await options.modifyCoordinated(_providerId, fn, modifyOptions)
        }
        modifyOptions?.onAdmitted?.()
        return await fn()
      }
    )
    const store = {
      modifyCoordinated,
      delete: vi.fn(async () => undefined)
    }
    const models = {
      login: vi.fn(async () => defaultCredential()),
      logout: vi.fn(async () => undefined),
      checkAuth: vi.fn(async () => undefined),
      getProvider: vi.fn((slug: string) => ({
        id: slug,
        auth: { oauth: { login: flowLogin } }
      })),
      credentials: store
    }
    const port = {
      listProviders: vi.fn(() => rows),
      readOAuth: vi.fn(() => undefined),
      clearOAuth: vi.fn(async () => undefined)
    }
    const coordinator = new ProviderOAuthCoordinator({
      models: () => models as unknown as ProviderOAuthModelsPort,
      port: () => port as unknown as ProviderOAuthCredentialPort,
      credentialStore: () => store as unknown as CoordinatedCredentialStore,
      settings: settings as unknown as ProviderOAuthSettingsPort,
      supportedSlugs: options.supportedSlugs,
      openExternal: options.openExternal,
      onDiagnostic: (event) => diagnostics.push(event),
      loginTimeoutMs: options.loginTimeoutMs ?? 0
    })
    return {
      coordinator,
      models,
      port,
      settings,
      values,
      flowLogin,
      modifyCoordinated,
      diagnostics
    }
  }

  it('OAUTH-DIRECT-01 ProviderOAuthError free message never reaches receipts/diagnostics; flow ModelsError auth cause is not persistence', async () => {
    const secret = 'free-form-oauth-message-secret'
    const validation = createDirectHarness({
      flow: async () => {
        throw new ProviderOAuthError('validation', secret)
      }
    })
    const validationEvents: ProviderOAuthUiEvent[] = []
    const validationResult = await validation.coordinator.login('xai', (event) =>
      validationEvents.push(event)
    )
    expect(validationResult).toEqual({
      success: false,
      error: providerOAuthSafeMessage('validation'),
      code: 'validation'
    })
    expect(JSON.stringify(validationResult)).not.toContain(secret)
    expect(JSON.stringify(validation.diagnostics)).not.toContain(secret)
    expect(validation.modifyCoordinated).not.toHaveBeenCalled()
    expect(validationEvents.at(-1)).toEqual({ providerId: 'xai', kind: 'finished' })

    const upstreamAuth = createDirectHarness({
      flow: async () => {
        throw new ModelsError('auth', `flow auth failure ${secret}`, {
          cause: new TypeError(`network cause ${secret}`)
        })
      }
    })
    const authResult = await upstreamAuth.coordinator.login('xai', () => undefined)
    expect(authResult).toEqual({
      success: false,
      error: providerOAuthSafeMessage('http'),
      code: 'http'
    })
    expect(JSON.stringify(authResult)).not.toContain(secret)
    expect(JSON.stringify(upstreamAuth.diagnostics)).not.toContain(secret)
    expect(upstreamAuth.diagnostics.at(-1)).toMatchObject({
      operation: 'oauth-login',
      code: 'http'
    })
    expect(upstreamAuth.modifyCoordinated).not.toHaveBeenCalled()

    const unresolvedSecret = 'missing-provider-row-secret'
    await expect(validation.coordinator.login(unresolvedSecret, () => undefined)).resolves.toEqual({
      success: false,
      error: providerOAuthSafeMessage('unsupported'),
      code: 'unsupported'
    })
    const unresolvedDiagnostic = validation.diagnostics.at(-1)
    expect(unresolvedDiagnostic).toMatchObject({
      operation: 'oauth-login',
      code: 'unsupported',
      message: providerOAuthSafeMessage('unsupported')
    })
    expect(unresolvedDiagnostic?.providerId).toBeUndefined()
    expect(JSON.stringify(validation.diagnostics)).not.toContain(unresolvedSecret)
  })

  it('OAUTH-DIRECT-02 synchronous cancel inside notify prevents browser open and late flow success writes nothing', async () => {
    let opened = 0
    const events: ProviderOAuthUiEvent[] = []
    const h = createDirectHarness({
      openExternal: () => {
        opened += 1
      },
      flow: async ({ notify }) => {
        notify({ type: 'auth_url', url: 'https://consent.example.test/start' })
        // Deliberately ignore abort and resolve late with a valid credential.
        return defaultCredential()
      }
    })
    const result = await h.coordinator.login(
      'xai',
      (event) => {
        events.push(event)
        if (event.kind === 'auth_url') {
          expect(h.coordinator.cancelLogin('xai', 'owner-a')).toBe(true)
        }
      },
      {
        owner: 'owner-a',
        openExternal: () => {
          opened += 1
        }
      }
    )
    expect(result).toEqual({
      success: false,
      error: providerOAuthSafeMessage('cancelled'),
      cancelled: true,
      code: 'cancelled'
    })
    expect(opened).toBe(0)
    expect(h.modifyCoordinated).not.toHaveBeenCalled()
    expect(events.filter((event) => event.kind === 'finished')).toHaveLength(1)
    expect(await h.coordinator.status('xai')).toMatchObject({ pending: false })
  })

  it('OAUTH-DIRECT-03 write confirmation gate: cancel keeps pending/no finished until real outcome; busy; write failure persistence', async () => {
    const admitted = deferred<void>()
    const release = deferred<void>()
    let capturedSignal: AbortSignal | undefined
    const h = createDirectHarness({
      flow: async () => defaultCredential(),
      modifyCoordinated: async (_slug, fn, options) => {
        capturedSignal = options?.signal
        options?.onAdmitted?.()
        admitted.resolve()
        await release.promise
        return await fn()
      }
    })
    const events: ProviderOAuthUiEvent[] = []
    const loginPromise = h.coordinator.login('xai', (event) => events.push(event), {
      owner: 'owner-a'
    })
    let settled = false
    void loginPromise.then(
      () => {
        settled = true
      },
      () => {
        settled = true
      }
    )
    await admitted.promise
    expect(settled).toBe(false)
    expect(await h.coordinator.status('xai')).toMatchObject({ pending: true })
    expect(h.coordinator.cancelLogin('xai', 'owner-a')).toBe(true)
    await Promise.resolve()
    expect(settled).toBe(false)
    expect(capturedSignal?.aborted).toBe(false)
    expect(events.some((event) => event.kind === 'finished')).toBe(false)
    expect(await h.coordinator.status('xai')).toMatchObject({ pending: true })
    await expect(
      h.coordinator.login('xai', () => undefined, { owner: 'owner-a' })
    ).resolves.toMatchObject({ code: 'busy' })

    release.resolve()
    await expect(loginPromise).resolves.toEqual({ success: true })
    expect(events.filter((event) => event.kind === 'finished')).toHaveLength(1)
    expect(await h.coordinator.status('xai')).toMatchObject({ pending: false })

    const writeSecret = 'write-failure-secret'
    const failing = createDirectHarness({
      flow: async () => defaultCredential(),
      modifyCoordinated: async (_slug, fn, options) => {
        options?.onAdmitted?.()
        await fn()
        throw new Error(`write failed ${writeSecret}`)
      }
    })
    const failureEvents: ProviderOAuthUiEvent[] = []
    await expect(
      failing.coordinator.login('xai', (event) => failureEvents.push(event))
    ).resolves.toEqual({
      success: false,
      error: providerOAuthSafeMessage('persistence'),
      code: 'persistence'
    })
    expect(failureEvents.filter((event) => event.kind === 'finished')).toHaveLength(1)
    expect(JSON.stringify(failing.diagnostics)).not.toContain(writeSecret)
    expect(failing.diagnostics.at(-1)).toMatchObject({
      operation: 'oauth-login',
      code: 'persistence'
    })
  })

  it('OAUTH-DIRECT-04 owner matrix: default owner and strict owner mismatch for prompt answers', async () => {
    const defaultEvents: ProviderOAuthUiEvent[] = []
    const defaultResolved = deferred<string>()
    const defaultOwner = createDirectHarness({
      flow: async ({ prompt }) => {
        const value = await prompt({ type: 'text', message: 'code' })
        defaultResolved.resolve(value)
        return defaultCredential()
      }
    })
    const defaultLogin = defaultOwner.coordinator.login('xai', (event) => defaultEvents.push(event))
    await vi.waitFor(() =>
      expect(defaultEvents.some((event) => event.kind === 'prompt')).toBe(true)
    )
    const defaultPrompt = defaultEvents.find((event) => event.kind === 'prompt')
    if (!defaultPrompt || defaultPrompt.kind !== 'prompt') throw new Error('missing prompt')
    expect(
      defaultOwner.coordinator.answerPrompt('xai', defaultPrompt.promptId, 'wrong', 'someone')
    ).toBe(false)
    expect(defaultOwner.coordinator.answerPrompt('xai', defaultPrompt.promptId, 'default-ok')).toBe(
      true
    )
    await expect(defaultLogin).resolves.toEqual({ success: true })
    await expect(defaultResolved.promise).resolves.toBe('default-ok')
    expect(defaultOwner.coordinator.answerPrompt('xai', defaultPrompt.promptId, 'late')).toBe(false)

    const ownedEvents: ProviderOAuthUiEvent[] = []
    const ownedResolved = deferred<string>()
    const owned = createDirectHarness({
      flow: async ({ prompt }) => {
        const value = await prompt({ type: 'text', message: 'owned code' })
        ownedResolved.resolve(value)
        return defaultCredential()
      }
    })
    const ownedLogin = owned.coordinator.login('xai', (event) => ownedEvents.push(event), {
      owner: 'owner-a'
    })
    await vi.waitFor(() => expect(ownedEvents.some((event) => event.kind === 'prompt')).toBe(true))
    const ownedPrompt = ownedEvents.find((event) => event.kind === 'prompt')
    if (!ownedPrompt || ownedPrompt.kind !== 'prompt') throw new Error('missing owned prompt')
    expect(owned.coordinator.answerPrompt('xai', ownedPrompt.promptId, 'no-owner')).toBe(false)
    expect(owned.coordinator.answerPrompt('xai', ownedPrompt.promptId, 'wrong', 'owner-b')).toBe(
      false
    )
    expect(owned.coordinator.cancelLogin('xai')).toBe(false)
    expect(owned.coordinator.answerPrompt('xai', ownedPrompt.promptId, 'owned-ok', 'owner-a')).toBe(
      true
    )
    await expect(ownedLogin).resolves.toEqual({ success: true })
    await expect(ownedResolved.promise).resolves.toBe('owned-ok')
  })

  it('OAUTH-DIRECT-05 OpenAI installation-ID gating: failure/cancel reuse candidate, non-UUID local validation, xai/kimi not gated', async () => {
    const pendingSet = deferred<void>()
    const cancelIds: string[] = []
    const cancelHarness = createDirectHarness({
      flow: async (_interaction, options) => {
        const id = options?.getDeviceId?.()
        if (id) cancelIds.push(id)
        return defaultCredential()
      },
      setSettings: async () => {
        await pendingSet.promise
      }
    })
    const events: ProviderOAuthUiEvent[] = []
    const first = cancelHarness.coordinator.login('openai', (event) => events.push(event), {
      owner: 'owner-a'
    })
    await vi.waitFor(() => expect(cancelHarness.settings.set).toHaveBeenCalledTimes(1))
    const candidate = String(cancelHarness.settings.set.mock.calls[0]?.[1] ?? '')
    expect(candidate).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i)
    expect(cancelHarness.flowLogin).not.toHaveBeenCalled()
    expect(cancelHarness.coordinator.cancelLogin('openai', 'owner-a')).toBe(true)
    await expect(first).resolves.toMatchObject({
      success: false,
      code: 'cancelled',
      cancelled: true
    })
    expect(cancelHarness.flowLogin).not.toHaveBeenCalled()

    const retry = cancelHarness.coordinator.login('openai', () => undefined, {
      owner: 'owner-a'
    })
    await Promise.resolve()
    await Promise.resolve()
    expect(cancelHarness.settings.set).toHaveBeenCalledTimes(1)
    expect(cancelHarness.flowLogin).not.toHaveBeenCalled()
    pendingSet.resolve()
    await expect(retry).resolves.toEqual({ success: true })
    expect(cancelHarness.settings.set).toHaveBeenCalledTimes(1)
    expect(cancelIds).toEqual([candidate])
    expect(cancelHarness.values.get(PROVIDER_OAUTH_DEVICE_ID_KEY)).toBe(candidate)

    let failOnce = true
    const failedIds: string[] = []
    const failed = createDirectHarness({
      flow: async (_interaction, options) => {
        const id = options?.getDeviceId?.()
        if (id) failedIds.push(id)
        return defaultCredential()
      },
      setSettings: async () => {
        if (failOnce) {
          failOnce = false
          throw new Error('device id settings failed fake-secret')
        }
      }
    })
    await expect(failed.coordinator.login('openai', () => undefined)).resolves.toEqual({
      success: false,
      error: providerOAuthSafeMessage('persistence'),
      code: 'persistence'
    })
    const failedCandidate = String(failed.settings.set.mock.calls[0]?.[1] ?? '')
    expect(failed.flowLogin).not.toHaveBeenCalled()
    expect(
      failed.diagnostics.some(
        (entry) => entry.operation === 'oauth-device-id' && entry.code === 'persistence'
      )
    ).toBe(true)
    expect(JSON.stringify(failed.diagnostics)).not.toContain('fake-secret')
    await expect(failed.coordinator.login('openai', () => undefined)).resolves.toEqual({
      success: true
    })
    expect(failed.settings.set).toHaveBeenCalledTimes(2)
    expect(failed.settings.set.mock.calls[1]?.[1]).toBe(failedCandidate)
    expect(failedIds).toEqual([failedCandidate])

    const legacy = createDirectHarness({
      settingsInitial: { [PROVIDER_OAUTH_DEVICE_ID_KEY]: 'legacy-non-uuid-value' },
      flow: async () => defaultCredential()
    })
    await expect(legacy.coordinator.login('openai', () => undefined)).resolves.toEqual({
      success: false,
      error: 'Sign in with ChatGPT requires a device ID (UUID) for this installation.',
      code: 'validation'
    })
    expect(legacy.flowLogin).not.toHaveBeenCalled()
    expect(legacy.settings.set).not.toHaveBeenCalled()
    expect(legacy.values.get(PROVIDER_OAUTH_DEVICE_ID_KEY)).toBe('legacy-non-uuid-value')

    const nonOpenAiGate = deferred<void>()
    let nonOpenAiSetCalls = 0
    const nonOpenAi = createDirectHarness({
      flow: async (_interaction, options) => {
        expect(options?.getDeviceId?.()).toBeTruthy()
        return defaultCredential()
      },
      setSettings: async () => {
        nonOpenAiSetCalls += 1
        await nonOpenAiGate.promise
      }
    })
    await expect(nonOpenAi.coordinator.login('xai', () => undefined)).resolves.toEqual({
      success: true
    })
    await expect(nonOpenAi.coordinator.login('kimi-coding', () => undefined)).resolves.toEqual({
      success: true
    })
    expect(nonOpenAi.flowLogin).toHaveBeenCalledTimes(2)
    expect(nonOpenAiSetCalls).toBe(1)
    nonOpenAiGate.resolve()
  })
})
