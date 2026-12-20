import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  ProviderModelFetchError,
  fetchGoogleModels,
  fetchOpenAIModels,
  fetchProviderModels,
  toSafeProviderModelFetchError
} from '@shuvix/chat-protocol/utils/providerModels'
import {
  customProviderLabel,
  parseOAuthCredentialJson,
  piProviderIdOf,
  rowForProviderId
} from '@shuvix/chat-protocol/providerIdentity'
import {
  LiteLLMResolver,
  inferLiteLLMSlugFromBaseUrl,
  liteLLMEntryCapabilities
} from '../providerLiteLLM'
import { resolveDefaultModelSelection } from '../providerDefaults'

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json' }
  })
}

describe('providerModels · remote fetch / safe errors', () => {
  it('OpenAI-compatible and Google fetches normalize, trim, dedupe and sort model ids', async () => {
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.includes('generativelanguage')) {
        return jsonResponse({
          models: [
            { name: 'models/gemini-b' },
            { name: 'models/gemini-a' },
            { name: 'models/gemini-a' },
            { name: 'models/' }
          ]
        })
      }
      expect(init?.headers).toEqual({ Authorization: 'Bearer fake-fetch-key' })
      return jsonResponse({
        data: [{ id: ' model-b ' }, { id: 'model-a' }, { id: 'model-b' }, { id: '' }, {}]
      })
    })
    vi.stubGlobal('fetch', fetchMock)

    await expect(
      fetchProviderModels({
        apiProtocol: 'openai-completions',
        apiKey: 'fake-fetch-key',
        baseUrl: 'https://fake-openai.local/v1/'
      })
    ).resolves.toEqual(['model-a', 'model-b'])
    expect(fetchMock).toHaveBeenCalledWith('https://fake-openai.local/v1/models', {
      method: 'GET',
      headers: { Authorization: 'Bearer fake-fetch-key' }
    })

    await expect(
      fetchProviderModels({
        apiProtocol: 'openai-responses',
        apiKey: 'fake-fetch-key',
        baseUrl: 'https://fake-openai.local/v1'
      })
    ).resolves.toEqual(['model-a', 'model-b'])

    await expect(
      fetchProviderModels({
        apiProtocol: 'google-generative-ai',
        apiKey: 'fake-google-key',
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta/'
      })
    ).resolves.toEqual(['gemini-a', 'gemini-b'])
    const googleUrl = String(
      fetchMock.mock.calls.find(([url]) => String(url).includes('generativelanguage'))?.[0]
    )
    expect(googleUrl).toContain('?key=fake-google-key&pageSize=1000')
  })

  it('401 error messages keep HTTP status/category but never echo API keys, response bodies or query URLs (OpenAI + Google)', async () => {
    const keySentinel = 'fake-key-401-secret'
    const bodySentinel = 'upstream body echoes fake-key-401-secret'
    const fetchMock = vi.fn(async (_url: string) => new Response(bodySentinel, { status: 401 }))
    vi.stubGlobal('fetch', fetchMock)

    for (const [label, call] of [
      [
        'OpenAI',
        () =>
          fetchProviderModels({
            apiProtocol: 'openai-completions',
            apiKey: keySentinel,
            baseUrl: 'https://fake-openai.local/v1'
          })
      ],
      [
        'Google',
        () =>
          fetchProviderModels({
            apiProtocol: 'google-generative-ai',
            apiKey: keySentinel,
            baseUrl: 'https://generativelanguage.googleapis.com'
          })
      ]
    ] as const) {
      const error = await call().catch((reason) => reason)
      expect(error, label).toBeInstanceOf(ProviderModelFetchError)
      expect(error, label).toMatchObject({ code: 'http', status: 401 })
      expect(String(error), label).toContain('HTTP 401')
      expect(String(error), label).toContain(label)
      expect(String(error), label).not.toContain(keySentinel)
      expect(String(error), label).not.toContain(bodySentinel)
      expect(String(error), label).not.toContain('?key=')
      expect(String(error), label).not.toContain('fake-openai.local')
    }
    const googleCallUrl = String(fetchMock.mock.calls[1]?.[0] ?? '')
    expect(googleCallUrl).toContain(keySentinel)
  })

  it('fixed safe error copy ignores arbitrary upstream messages and preserves only category/status', () => {
    const secret = 'fake-copy-secret-sentinel'
    const http = toSafeProviderModelFetchError(
      new ProviderModelFetchError(
        `HTTP 401 body ${secret} https://x.invalid/models?key=${secret}`,
        {
          code: 'http',
          status: 401
        }
      )
    )
    expect(http).toBeInstanceOf(ProviderModelFetchError)
    expect(http).toMatchObject({ code: 'http', status: 401 })
    expect(http.message).toContain('HTTP 401')
    expect(http.message).not.toContain(secret)
    expect(http.message).not.toContain('https://')

    const empty = toSafeProviderModelFetchError(
      new ProviderModelFetchError(`body ${secret}`, { code: 'empty' })
    )
    expect(empty).toMatchObject({ code: 'empty' })
    expect(empty.message).toContain('为空')
    expect(empty.message).not.toContain(secret)

    const network = toSafeProviderModelFetchError(
      new ProviderModelFetchError(`failed ${secret}`, { code: 'network' })
    )
    expect(network).toMatchObject({ code: 'network' })
    expect(network.message).not.toContain(secret)

    const unknown = toSafeProviderModelFetchError(new Error(`arbitrary ${secret}`) as unknown)
    expect(unknown).toBeInstanceOf(ProviderModelFetchError)
    expect(unknown.message).not.toContain(secret)
  })

  it('empty list, invalid JSON, network failure and unsupported protocol produce safe diagnosable errors', async () => {
    const keySentinel = 'fake-key-mode-secret'
    const fetchMock = vi.fn(async () => jsonResponse({ data: [] }))
    vi.stubGlobal('fetch', fetchMock)
    const emptyOpenAI = await fetchProviderModels({
      apiProtocol: 'openai-completions',
      apiKey: keySentinel,
      baseUrl: 'https://fake.local'
    }).catch((error) => error)
    expect(emptyOpenAI).toBeInstanceOf(ProviderModelFetchError)
    expect(emptyOpenAI).toMatchObject({ code: 'empty' })
    expect(String(emptyOpenAI)).toContain('OpenAI')
    expect(String(emptyOpenAI)).toContain('为空')
    expect(String(emptyOpenAI)).not.toContain(keySentinel)

    fetchMock.mockResolvedValueOnce(jsonResponse({ models: [] }))
    const emptyGoogle = await fetchProviderModels({
      apiProtocol: 'google-generative-ai',
      apiKey: keySentinel
    }).catch((error) => error)
    expect(emptyGoogle).toMatchObject({ code: 'empty' })
    expect(String(emptyGoogle)).toContain('Google')

    fetchMock.mockResolvedValueOnce(new Response('not-json', { status: 200 }))
    const invalidJson = await fetchOpenAIModels(keySentinel, 'https://fake.local').catch(
      (error) => error
    )
    expect(invalidJson).toMatchObject({ code: 'invalid-response' })
    expect(String(invalidJson)).not.toContain(keySentinel)

    fetchMock.mockRejectedValueOnce(new Error(`socket failed ${keySentinel}`))
    const network = await fetchGoogleModels(keySentinel, 'https://fake.local').catch(
      (error) => error
    )
    expect(network).toMatchObject({ code: 'network' })
    expect(String(network)).toContain('网络错误')
    expect(String(network)).not.toContain(keySentinel)

    const unsupported = await fetchProviderModels({
      apiProtocol: 'not-a-protocol',
      apiKey: keySentinel
    }).catch((error) => error)
    expect(unsupported).toBeInstanceOf(ProviderModelFetchError)
    expect(unsupported).toMatchObject({ code: 'unsupported' })
    expect(String(unsupported)).not.toContain(keySentinel)
    expect(fetchMock).toHaveBeenCalledTimes(4)
  })
})

describe('LiteLLMResolver · shared matching and capabilities fill rules', () => {
  const raw = JSON.stringify({
    sample_spec: { mode: 'chat', supports_vision: true },
    'direct-model': {
      mode: 'chat',
      supports_vision: true,
      supports_function_calling: true,
      supports_reasoning: true,
      supports_audio_input: true,
      supports_audio_output: true,
      supports_pdf_input: true,
      supported_output_modalities: ['text', 'image'],
      max_input_tokens: 128000,
      max_output_tokens: 4096,
      max_tokens: 1024
    },
    'acme/slug-model': {
      mode: 'chat',
      supports_vision: false,
      max_tokens: 2048
    },
    'openai/slug-model': {
      mode: 'chat',
      supports_reasoning: true
    },
    'openai/base-model': {
      mode: 'chat',
      supports_vision: true,
      max_input_tokens: 8000
    },
    'vendor/bare-model': {
      mode: 'chat',
      supports_function_calling: true
    },
    'embed/model-embed': {
      mode: 'embedding',
      supports_vision: true
    }
  })

  it('four-level lookup: direct, provider slug, baseUrl inference, reverse bare id', () => {
    const resolver = new LiteLLMResolver()
    expect(resolver.isReady()).toBe(false)
    resolver.loadRaw(raw)
    expect(resolver.isReady()).toBe(true)

    expect(
      resolver.getModelCapabilities('direct-model', 'acme', 'https://api.openai.com/v1')
    ).toEqual({
      vision: true,
      functionCalling: true,
      reasoning: true,
      audioInput: true,
      audioOutput: true,
      pdfInput: true,
      imageOutput: true,
      maxInputTokens: 128000,
      maxOutputTokens: 4096
    })
    expect(resolver.getModelCapabilities('slug-model', 'acme')).toEqual({
      vision: false,
      maxOutputTokens: 2048
    })
    expect(
      resolver.getModelCapabilities('slug-model', 'other', 'https://api.openai.com/v1')
    ).toEqual({
      reasoning: true
    })
    expect(
      resolver.getModelCapabilities('base-model', 'other', 'https://api.openai.com/v1')
    ).toEqual({
      vision: true,
      maxInputTokens: 8000
    })
    expect(resolver.getModelCapabilities('bare-model')).toEqual({ functionCalling: true })
    expect(resolver.getModelCapabilities('model-embed')).toBeNull()
    expect(resolver.getModelCapabilities('unknown-model')).toBeNull()
  })

  it('capabilities mapping omits absent flags and resolves baseUrl slug inference', () => {
    expect(inferLiteLLMSlugFromBaseUrl('https://api.openai.com/v1')).toBe('openai')
    expect(inferLiteLLMSlugFromBaseUrl('https://api.mistral.ai/v1')).toBe('mistral')
    expect(inferLiteLLMSlugFromBaseUrl('https://unknown.invalid')).toBeNull()
    expect(inferLiteLLMSlugFromBaseUrl('not a url')).toBeNull()

    expect(
      liteLLMEntryCapabilities({
        mode: 'chat',
        supports_vision: false,
        max_tokens: 100,
        supported_output_modalities: ['text']
      })
    ).toEqual({ vision: false, maxOutputTokens: 100 })
    expect(liteLLMEntryCapabilities({ mode: 'chat' })).toEqual({})
    expect(
      liteLLMEntryCapabilities({
        mode: 'chat',
        max_input_tokens: 10,
        max_output_tokens: 20,
        max_tokens: 30
      })
    ).toEqual({ maxInputTokens: 10, maxOutputTokens: 20 })
  })
})

describe('provider defaults / identity / OAuth record parsing', () => {
  const providers = [
    { id: 'p-enabled', isEnabled: 1 },
    { id: 'p-bool', isEnabled: true },
    { id: 'p-disabled', isEnabled: 0 },
    { id: 'p-first', isEnabled: 1 }
  ]
  const models = [
    { providerId: 'p-enabled', modelId: 'm-enabled', isEnabled: 1 },
    { providerId: 'p-enabled', modelId: 'm-bool', isEnabled: true },
    { providerId: 'p-enabled', modelId: 'm-disabled', isEnabled: 0 },
    { providerId: 'p-bool', modelId: 'bool-model', isEnabled: 1 },
    { providerId: 'p-first', modelId: 'first-model', isEnabled: 1 }
  ]

  it('default model returns empty unless configured provider+model both exist and are enabled; never falls back to first list item', () => {
    expect(
      resolveDefaultModelSelection({
        configuredProvider: undefined,
        configuredModel: undefined,
        providers,
        models
      })
    ).toEqual({ providerId: '', modelId: '' })
    expect(
      resolveDefaultModelSelection({
        configuredProvider: 'missing',
        configuredModel: 'first-model',
        providers,
        models
      })
    ).toEqual({ providerId: '', modelId: '' })
    expect(
      resolveDefaultModelSelection({
        configuredProvider: 'p-disabled',
        configuredModel: 'first-model',
        providers,
        models
      })
    ).toEqual({ providerId: '', modelId: '' })
    expect(
      resolveDefaultModelSelection({
        configuredProvider: 'p-enabled',
        configuredModel: 'missing-model',
        providers,
        models
      })
    ).toEqual({ providerId: '', modelId: '' })
    expect(
      resolveDefaultModelSelection({
        configuredProvider: 'p-enabled',
        configuredModel: 'm-disabled',
        providers,
        models
      })
    ).toEqual({ providerId: '', modelId: '' })
    expect(
      resolveDefaultModelSelection({
        configuredProvider: 'p-enabled',
        configuredModel: 'm-enabled',
        providers,
        models
      })
    ).toEqual({ providerId: 'p-enabled', modelId: 'm-enabled' })
    expect(
      resolveDefaultModelSelection({
        configuredProvider: ' p-bool ',
        configuredModel: ' bool-model ',
        providers,
        models
      })
    ).toEqual({ providerId: 'p-bool', modelId: 'bool-model' })
  })

  it('provider identity maps builtin slug vs custom id and builtin row wins for duplicate id', () => {
    expect(piProviderIdOf({ id: 'legacy-uuid', name: ' OpenAI ', isBuiltin: true })).toBe('openai')
    expect(piProviderIdOf({ id: 'custom-id', name: 'Any Name', isBuiltin: false })).toBe(
      'custom-id'
    )
    expect(piProviderIdOf({ id: 'empty', name: '   ', isBuiltin: true })).toBeUndefined()
    const rows = [
      { id: 'openai', name: 'custom shadow', isBuiltin: false },
      { id: 'legacy-openai', name: 'OpenAI', isBuiltin: true },
      { id: 'custom', name: 'Custom', isBuiltin: false }
    ]
    expect(rowForProviderId(rows, 'openai')).toBe(rows[1])
    expect(rowForProviderId(rows, 'custom')).toBe(rows[2])
    expect(rowForProviderId(rows, 'missing')).toBeUndefined()
    expect(customProviderLabel({ name: ' fallback ', displayName: ' Display ' })).toBe('Display')
    expect(customProviderLabel({ name: ' fallback ', displayName: '  ' })).toBe('fallback')
  })

  it('stored OAuth JSON accepts legacy records without type, normalizes missing/invalid expiry and rejects corrupt ones', () => {
    expect(
      parseOAuthCredentialJson(
        JSON.stringify({
          access: 'fake-a',
          refresh: 'fake-r',
          expires: 42,
          extra: { nested: true }
        })
      )
    ).toEqual({
      type: 'oauth',
      access: 'fake-a',
      refresh: 'fake-r',
      expires: 42,
      extra: { nested: true }
    })
    expect(parseOAuthCredentialJson('{"access":"a","refresh":"r"}')).toEqual({
      type: 'oauth',
      access: 'a',
      refresh: 'r',
      expires: 0
    })
    expect(parseOAuthCredentialJson('{"access":"a","refresh":"r","expires":"bad"}')).toMatchObject({
      expires: 0
    })
    expect(parseOAuthCredentialJson(undefined)).toBeUndefined()
    expect(parseOAuthCredentialJson('{broken')).toBeUndefined()
    expect(parseOAuthCredentialJson('[]')).toBeUndefined()
    expect(
      parseOAuthCredentialJson('{"type":"api_key","access":"a","refresh":"r"}')
    ).toBeUndefined()
    expect(parseOAuthCredentialJson('{"access":"only"}')).toBeUndefined()
  })
})
