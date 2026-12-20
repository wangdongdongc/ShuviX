/**
 * Desktop OpenAITtsBackend — reads OpenAI provider key/baseUrl through the read-only providerDao
 * view of the same committed SQLite rows, uses fetch with Authorization, writes audio, and keeps
 * remote failures free of response body/key.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({
  providers: [] as Array<Record<string, unknown>>,
  settings: new Map<string, string>(),
  logs: [] as string[],
  writes: [] as Array<{ path: string; bytes: number[] }>
}))

vi.mock('../../dao/providerDao', () => ({
  providerDao: {
    findAll: () => state.providers
  }
}))
vi.mock('../../dao/settingsDao', () => ({
  settingsDao: {
    findByKey: (key: string) => state.settings.get(key)
  }
}))
vi.mock('../../logger', () => ({
  createLogger: () => ({
    info: (line: string) => state.logs.push(String(line)),
    warn: (line: string) => state.logs.push(String(line)),
    error: (line: string) => state.logs.push(String(line)),
    debug: vi.fn()
  })
}))
vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>()
  return {
    ...actual,
    writeFileSync: (path: string, data: Buffer) => {
      state.writes.push({ path, bytes: [...data] })
    }
  }
})

import { OpenAITtsBackend } from '../tts/openaiBackend'

beforeEach(() => {
  state.providers = [
    {
      id: 'openai',
      name: 'openai',
      displayName: 'OpenAI',
      isBuiltin: 1,
      isEnabled: 1,
      apiKey: 'fake-tts-key-sentinel',
      baseUrl: 'https://tts.local/v1/'
    }
  ]
  state.settings = new Map([
    ['voice.tts.openai.voice', 'nova'],
    ['voice.tts.openai.model', 'tts-1-hd'],
    ['voice.tts.openai.speed', '1.25']
  ])
  state.logs.length = 0
  state.writes.length = 0
  vi.unstubAllGlobals()
})

describe('OpenAITtsBackend · shared provider snapshot', () => {
  it('reads key/baseUrl from shared snapshot and sends authorized fetch, then writes audio bytes', async () => {
    const fetchMock = vi.fn(async () => new Response(new Uint8Array([1, 2, 3, 4]), { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)
    const backend = new OpenAITtsBackend()
    await backend.synthesize({ text: 'hello tts', outputPath: '/tmp/fake-tts-output.mp3' })

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe('https://tts.local/v1/audio/speech')
    expect(init.method).toBe('POST')
    expect(init.headers).toEqual({
      Authorization: 'Bearer fake-tts-key-sentinel',
      'Content-Type': 'application/json'
    })
    expect(JSON.parse(String(init.body))).toEqual({
      model: 'tts-1-hd',
      input: 'hello tts',
      voice: 'nova',
      speed: 1.25,
      response_format: 'mp3'
    })
    expect(state.writes).toEqual([{ path: '/tmp/fake-tts-output.mp3', bytes: [1, 2, 3, 4] }])
    expect(state.logs.join('\n')).not.toContain('fake-tts-key-sentinel')
  })

  it('remote failure rejects with HTTP status only; no response body/key/log leak and no file written', async () => {
    const keySentinel = 'fake-tts-key-sentinel'
    const bodySentinel = `upstream echoed ${keySentinel} and internal details`
    const fetchMock = vi.fn(async () => new Response(bodySentinel, { status: 401 }))
    vi.stubGlobal('fetch', fetchMock)
    const backend = new OpenAITtsBackend()
    const error = await backend
      .synthesize({ text: 'hello', outputPath: '/tmp/fake-tts-fail.mp3' })
      .catch((reason) => reason)
    expect(error).toBeInstanceOf(Error)
    expect(String(error)).toBe('Error: TTS API error (HTTP 401)')
    expect(String(error)).not.toContain(keySentinel)
    expect(String(error)).not.toContain(bodySentinel)
    expect((error as Error & { cause?: unknown }).cause).toBeUndefined()
    expect(state.writes).toEqual([])
    expect(state.logs.join('\n')).not.toContain(keySentinel)
    expect(state.logs.join('\n')).not.toContain(bodySentinel)
  })

  it('D4 logs omit baseUrl/query/key sentinels while request still uses the snapshot baseUrl', async () => {
    const querySentinel = 'fake-query-sentinel-987'
    state.providers[0].baseUrl = `https://tts-query.local/v1?token=${querySentinel}`
    const fetchMock = vi.fn(async () => new Response(new Uint8Array([9]), { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)
    const backend = new OpenAITtsBackend()
    await backend.synthesize({ text: 'log check', outputPath: '/tmp/fake-tts-log.mp3' })
    const logs = state.logs.join('\n')
    expect(logs).not.toContain('https://tts-query.local')
    expect(logs).not.toContain(querySentinel)
    expect(logs).not.toContain('token=')
    expect(logs).not.toContain('fake-tts-key-sentinel')
    expect(logs).toContain('voice=nova')
    expect(state.writes).toEqual([{ path: '/tmp/fake-tts-log.mp3', bytes: [9] }])
  })

  it('D4 network reject with cause/extra secret attributes surfaces only safe category, no cause/attrs/secrets', async () => {
    const secret = 'fake-network-secret-sentinel'
    const causeSecret = 'fake-network-cause-sentinel'
    const fetchMock = vi.fn(async () => {
      const error = new Error(`connect failed ${secret}`) as Error & {
        cause?: unknown
        secretExtra?: string
      }
      error.cause = new Error(`inner cause ${causeSecret}`)
      error.secretExtra = 'fake-network-extra-sentinel'
      throw error
    })
    vi.stubGlobal('fetch', fetchMock)
    const backend = new OpenAITtsBackend()
    const error = await backend
      .synthesize({ text: 'network fail', outputPath: '/tmp/fake-tts-network.mp3' })
      .catch((reason) => reason)
    expect(error).toBeInstanceOf(Error)
    expect(String(error)).toBe('Error: TTS API error (network)')
    expect((error as Error & { cause?: unknown }).cause).toBeUndefined()
    expect((error as Error & { secretExtra?: unknown }).secretExtra).toBeUndefined()
    expect(Object.keys(error as object)).not.toContain('cause')
    expect(Object.keys(error as object)).not.toContain('secretExtra')
    const serialized = `${String(error)} ${(error as Error).stack ?? ''} ${JSON.stringify(error)}`
    expect(serialized).not.toContain(secret)
    expect(serialized).not.toContain(causeSecret)
    expect(serialized).not.toContain('fake-network-extra-sentinel')
    expect(state.writes).toEqual([])
    expect(state.logs.join('\n')).not.toContain(secret)
    expect(state.logs.join('\n')).not.toContain(causeSecret)
  })

  it('D4 arrayBuffer read reject is safely wrapped without cause/secret and writes nothing', async () => {
    const readSecret = 'fake-read-secret-sentinel'
    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      arrayBuffer: async () => {
        const error = new Error(`body read failed ${readSecret}`) as Error & {
          cause?: unknown
          extra?: string
        }
        error.cause = new Error('inner read cause')
        error.extra = 'fake-read-extra-sentinel'
        throw error
      }
    }))
    vi.stubGlobal('fetch', fetchMock)
    const backend = new OpenAITtsBackend()
    const error = await backend
      .synthesize({ text: 'read fail', outputPath: '/tmp/fake-tts-read.mp3' })
      .catch((reason) => reason)
    expect(error).toBeInstanceOf(Error)
    expect(String(error)).toBe('Error: TTS API error (invalid response)')
    expect((error as Error & { cause?: unknown }).cause).toBeUndefined()
    expect((error as Error & { extra?: unknown }).extra).toBeUndefined()
    expect(String(error)).not.toContain(readSecret)
    expect(state.writes).toEqual([])
    expect(state.logs.join('\n')).not.toContain(readSecret)
  })

  it('D4 oauthConnected=1 without API key does not use OAuth token and reports missing API key', async () => {
    state.providers[0] = {
      ...state.providers[0],
      apiKey: '',
      oauthConnected: 1
    }
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    const backend = new OpenAITtsBackend()
    await expect(
      backend.synthesize({ text: 'oauth only', outputPath: '/tmp/fake-tts-oauth.mp3' })
    ).rejects.toThrow(/配置 API Key/)
    expect(fetchMock).not.toHaveBeenCalled()
    expect(state.writes).toEqual([])
  })

  it('missing shared OpenAI key/provider fails explicitly without fetch', async () => {
    state.providers[0].apiKey = ''
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    const backend = new OpenAITtsBackend()
    await expect(
      backend.synthesize({ text: 'hello', outputPath: '/tmp/fake-tts-none.mp3' })
    ).rejects.toThrow(/配置 API Key/)
    expect(fetchMock).not.toHaveBeenCalled()
    expect(state.writes).toEqual([])
  })
})
