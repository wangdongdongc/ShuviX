import { describe, expect, it, vi } from 'vitest'
import { WEB_SEARCH_PROVIDER_SETTING } from '@shuvix/chat-protocol/webSearchProviders'
import {
  fetchTelegramBotIdentity,
  validateTelegramBotToken,
  type TelegramFetch
} from '../telegramBotRegistry'
import {
  buildApiSearchRequest,
  parseApiSearchResponse,
  WebSearchApiCore,
  WebSearchApiError,
  withoutKey,
  type WebSearchFetch
} from '../webSearchCore'

function makeWebSearchCore(
  opts: {
    providerSetting?: string | undefined
    initialKeys?: Partial<Record<'tavily' | 'exa', string>>
    fetch?: WebSearchFetch
    onInfo?: (msg: string) => void
  } = {}
): {
  core: WebSearchApiCore
  keys: Map<'tavily' | 'exa', string>
  setProviderSetting: (val: string | undefined) => void
} {
  let providerSetting = opts.providerSetting
  const keys = new Map<'tavily' | 'exa', string>(
    Object.entries(opts.initialKeys ?? {}) as Array<['tavily' | 'exa', string]>
  )
  const defaultFetch: WebSearchFetch =
    opts.fetch ??
    (async () =>
      new Response(JSON.stringify({ results: [] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      }))

  const core = new WebSearchApiCore({
    getSetting: (k) => (k === WEB_SEARCH_PROVIDER_SETTING ? providerSetting : undefined),
    browserEngineName: () => 'Google',
    findKey: (p) => keys.get(p) ?? '',
    setKey: (p, v) => {
      keys.set(p, v)
    },
    deleteKey: (p) => {
      keys.delete(p)
    },
    defaultFetch,
    onInfo: opts.onInfo
  })

  return {
    core,
    keys,
    setProviderSetting(val: string | undefined) {
      providerSetting = val
    }
  }
}

describe('host/webSearchCore', () => {
  it('WS-C-01 WebSearchApiCore 配置回落、last4 脱敏与 setKey/deleteKey 校验', async () => {
    const { core, keys, setProviderSetting } = makeWebSearchCore({
      providerSetting: 'invalid-provider',
      initialKeys: {
        tavily: 'short77', // <8 位不暴露末四位
        exa: 'exa-live-key-9876' // >=8 位暴露末四位
      }
    })

    // 未知 provider 设置回落 browser；绝不返回明文密钥
    const cfg = await core.config()
    expect(cfg).toEqual({
      provider: 'browser',
      browserEngine: 'Google',
      browserSupported: true,
      keys: {
        tavily: { saved: true, last4: '' },
        exa: { saved: true, last4: '9876' }
      }
    })
    expect(JSON.stringify(cfg)).not.toContain('short77')
    expect(JSON.stringify(cfg)).not.toContain('exa-live-key-9876')

    // 合法 provider 设置
    setProviderSetting('tavily')
    expect((await core.config()).provider).toBe('tavily')

    // setKey 校验非法 provider 与空密钥
    await expect(core.setKey('unknown', 'tvly-12345678')).rejects.toThrow(/Unknown search API/)
    await expect(core.setKey('tavily', '')).rejects.toThrow('The API key is empty')
    await expect(core.setKey('tavily', '   ')).rejects.toThrow('The API key is empty')
    await expect(core.setKey('tavily', null)).rejects.toThrow('The API key is empty')

    // setKey trim 后落盘并返回最新 config
    const afterSet = await core.setKey('tavily', '  tvly-prod-4321  ')
    expect(keys.get('tavily')).toBe('tvly-prod-4321')
    expect(afterSet.keys.tavily).toEqual({ saved: true, last4: '4321' })

    // deleteKey 校验非法 provider 并清空密钥
    await expect(core.deleteKey('browser')).rejects.toThrow(/Unknown search API/)
    const afterDel = await core.deleteKey('tavily')
    expect(keys.has('tavily')).toBe(false)
    expect(afterDel.keys.tavily).toEqual({ saved: false, last4: '' })
  })

  it('WS-HOST-05 WebSearchApiCore 在 browserSupported: false 时 config() 返回 browserSupported: false', async () => {
    const core = new WebSearchApiCore({
      getSetting: () => undefined,
      browserEngineName: () => 'Google',
      browserSupported: false,
      findKey: () => '',
      setKey: () => undefined,
      deleteKey: () => undefined,
      defaultFetch: async () => new Response(JSON.stringify({ results: [] }), { status: 200 })
    })

    const cfg = await core.config()
    expect(cfg.browserSupported).toBe(false)
    expect(cfg.provider).toBe('browser')
  })

  it('WS-C-02 buildApiSearchRequest 与 parseApiSearchResponse 请求格式、错误分类、过滤去重与 snippet 回落链', () => {
    // 1. Tavily 请求格式
    const tavilyReq = buildApiSearchRequest('tavily', 'ShuviX docs', 6, 'tvly-key')
    expect(tavilyReq.url).toBe('https://api.tavily.com/search')
    expect(tavilyReq.init.method).toBe('POST')
    expect(tavilyReq.init.headers).toMatchObject({
      'Content-Type': 'application/json',
      Accept: 'application/json',
      Authorization: 'Bearer tvly-key'
    })
    expect(JSON.parse(tavilyReq.init.body)).toEqual({
      query: 'ShuviX docs',
      max_results: 6,
      search_depth: 'basic'
    })

    // 2. Exa 请求格式
    const exaReq = buildApiSearchRequest('exa', 'ShuviX docs', 4, 'exa-key')
    expect(exaReq.url).toBe('https://api.exa.ai/search')
    expect(exaReq.init.headers).toMatchObject({
      'Content-Type': 'application/json',
      Accept: 'application/json',
      'x-api-key': 'exa-key'
    })
    expect(JSON.parse(exaReq.init.body)).toEqual({
      query: 'ShuviX docs',
      numResults: 4,
      type: 'auto',
      contents: { highlights: true }
    })

    // 3. 状态码分类与错误体密钥脱敏
    const secret = 'tvly-secret-7777'
    const statusExpectations: Array<[number, WebSearchApiError['kind'], unknown]> = [
      [401, 'bad-key', { detail: { error: `Invalid key ${secret}` } }],
      [403, 'bad-key', { error: `Forbidden for ${secret}` }],
      [402, 'quota', { detail: 'No credits' }],
      [432, 'quota', { message: 'Plan limit' }],
      [433, 'quota', null],
      [429, 'rate-limit', { error: 'Too many requests' }],
      [500, 'http', { message: 'Internal failure' }]
    ]
    for (const [status, expectedKind, body] of statusExpectations) {
      let caught: unknown
      try {
        parseApiSearchResponse('tavily', status, body, 5, secret)
      } catch (e) {
        caught = e
      }
      expect(caught, `status ${status}`).toBeInstanceOf(WebSearchApiError)
      const err = caught as WebSearchApiError
      expect(err.kind, `status ${status}`).toBe(expectedKind)
      expect(err.reason).not.toContain(secret)
      expect(err.message).not.toContain(secret)
    }

    // shape 错误（非数组 results）
    let shapeErr: unknown
    try {
      parseApiSearchResponse('exa', 200, { results: 'not-an-array' }, 5)
    } catch (e) {
      shapeErr = e
    }
    expect(shapeErr).toBeInstanceOf(WebSearchApiError)
    expect((shapeErr as WebSearchApiError).kind).toBe('shape')

    // 4. URL 过滤、去重、snippet 回落链（content > highlights > summary > text）、title 回落 url、limit 截断
    const parsed = parseApiSearchResponse(
      'exa',
      200,
      {
        results: [
          null,
          { url: 'ftp://ignored.example.com', title: 'FTP', content: 'skip' },
          { url: 'javascript:alert(1)', title: 'XSS', content: 'skip' },
          {
            url: 'https://a.example.com/1',
            title: '  First  ',
            content: '  content\n\t wins  ',
            highlights: ['hl'],
            summary: 'sum',
            text: 'txt'
          },
          // 重复 URL 被去重
          {
            url: 'https://a.example.com/1',
            title: 'Duplicate',
            content: 'dup'
          },
          // 无 content → highlights；无 title → url
          {
            url: 'https://b.example.com/2',
            title: '   ',
            highlights: ['part 1', 123, 'part 2'],
            summary: 'sum',
            text: 'txt'
          },
          // 无 content/highlights → summary
          {
            url: 'https://c.example.com/3',
            title: 'Third',
            summary: 'summary\nline',
            text: 'txt'
          },
          // 无 content/highlights/summary → text
          {
            url: 'https://d.example.com/4',
            title: 'Fourth',
            text: 'plain   text'
          },
          // 超出 limit=4 被截断
          {
            url: 'https://e.example.com/5',
            title: 'Fifth',
            content: 'truncated'
          }
        ]
      },
      4
    )

    expect(parsed).toEqual([
      { title: 'First', url: 'https://a.example.com/1', snippet: 'content wins' },
      {
        title: 'https://b.example.com/2',
        url: 'https://b.example.com/2',
        snippet: 'part 1 … part 2'
      },
      { title: 'Third', url: 'https://c.example.com/3', snippet: 'summary line' },
      { title: 'Fourth', url: 'https://d.example.com/4', snippet: 'plain text' }
    ])
  })

  it('WS-C-03 searchWithApi 与 testProvider 脱敏、短密钥保护、AbortSignal 重抛与非 WebSearchApiError 脱敏', async () => {
    // 1. withoutKey 对 <4 位密钥不误替换，>=4 位全量替换
    expect(withoutKey('error abc in abc', 'abc')).toBe('error abc in abc')
    expect(withoutKey('error abcd in abcd', 'abcd')).toBe('error [key] in [key]')

    // 2. 无密钥抛出 no-key
    const noKeyRig = makeWebSearchCore()
    await expect(noKeyRig.core.searchWithApi('tavily', 'q', 5)).rejects.toMatchObject({
      name: 'WebSearchApiError',
      kind: 'no-key'
    })

    // 3. 网络异常脱敏错误消息与 onInfo 日志
    const secret = 'tvly-super-secret-9999'
    const infos: string[] = []
    const netRig = makeWebSearchCore({
      initialKeys: { tavily: secret },
      fetch: async () => {
        throw new Error(`connect failed using ${secret}`)
      },
      onInfo: (m) => infos.push(m)
    })
    let netErr: unknown
    try {
      await netRig.core.searchWithApi('tavily', 'q', 5)
    } catch (e) {
      netErr = e
    }
    expect(netErr).toBeInstanceOf(WebSearchApiError)
    expect((netErr as WebSearchApiError).kind).toBe('network')
    expect((netErr as WebSearchApiError).reason).toContain('[key]')
    expect((netErr as WebSearchApiError).reason).not.toContain(secret)
    expect(infos).toHaveLength(1)
    expect(infos[0]).not.toContain(secret)

    // 4. AbortSignal 触发时原样重抛 signal.reason 且不记 onInfo
    const abortInfos: string[] = []
    const controller = new AbortController()
    const abortReason = new Error('user cancelled search')
    const abortRig = makeWebSearchCore({
      initialKeys: { tavily: secret },
      fetch: async () => {
        controller.abort(abortReason)
        throw new Error('aborted by fetch')
      },
      onInfo: (m) => abortInfos.push(m)
    })
    await expect(
      abortRig.core.searchWithApi('tavily', 'q', 5, { signal: controller.signal })
    ).rejects.toBe(abortReason)
    expect(abortInfos).toHaveLength(0)

    // 5. testProvider 成功与 API 失败
    const okRig = makeWebSearchCore({
      initialKeys: { exa: 'exa-valid-key-1111' },
      fetch: async () =>
        new Response(
          JSON.stringify({
            results: [{ title: 'ShuviX', url: 'https://shuvix.dev', content: 'docs' }]
          }),
          { status: 200 }
        )
    })
    const okRes = await okRig.core.testProvider('exa')
    expect(okRes).toMatchObject({ ok: true, count: 1 })
    if (okRes.ok) expect(okRes.ms).toBeGreaterThanOrEqual(0)

    const badRes = await netRig.core.testProvider('tavily')
    expect(badRes.ok).toBe(false)
    if (!badRes.ok) {
      expect(badRes.error).toContain('[key]')
      expect(badRes.error).not.toContain(secret)
    }

    // 6. testProvider 遇到非 WebSearchApiError 同样脱敏存储密钥
    const leakedKey = 'exa-vault-secret-8888'
    let findCalls = 0
    const nonApiErrCore = new WebSearchApiCore({
      getSetting: () => 'exa',
      browserEngineName: () => 'Google',
      findKey: async () => {
        findCalls++
        if (findCalls === 1) throw new Error(`keychain error for ${leakedKey}`)
        return leakedKey
      },
      setKey: () => undefined,
      deleteKey: () => undefined,
      defaultFetch: vi.fn()
    })
    const nonApiRes = await nonApiErrCore.testProvider('exa')
    expect(nonApiRes).toEqual({ ok: false, error: 'keychain error for [key]' })
  })
})

describe('host/telegramBotRegistry', () => {
  it('TG-C-01 fetchTelegramBotIdentity 成功、URL 编码 token、各类失败回落与 token 双形式脱敏', async () => {
    const token = '123456:AAH_secret+token/xyz'
    const encoded = encodeURIComponent(token)
    const calledUrls: string[] = []

    // 1. 成功 + URL 编码校验
    const okFetch: TelegramFetch = async (url) => {
      calledUrls.push(url)
      return {
        status: 200,
        json: async () => ({
          ok: true,
          result: { id: 42, first_name: 'ShuviX Bot', username: 'shuvix_bot' }
        })
      }
    }
    expect(await fetchTelegramBotIdentity(token, okFetch)).toEqual({
      id: 42,
      first_name: 'ShuviX Bot',
      username: 'shuvix_bot'
    })
    expect(calledUrls).toEqual([`https://api.telegram.org/bot${encoded}/getMe`])

    // 2. API 失败带 description（含原文与编码形式，均脱敏为 [token]）
    const descErrFetch: TelegramFetch = async () => ({
      status: 401,
      json: async () => ({
        ok: false,
        description: `Unauthorized raw=${token} enc=${encoded}`
      })
    })
    await expect(fetchTelegramBotIdentity(token, descErrFetch)).rejects.toThrow(
      'Unauthorized raw=[token] enc=[token]'
    )

    // 3. API 失败无 description → 回落 status
    const noDescFetch: TelegramFetch = async () => ({
      status: 403,
      json: async () => ({ ok: false })
    })
    await expect(fetchTelegramBotIdentity(token, noDescFetch)).rejects.toThrow(
      'Telegram API returned 403'
    )

    // 4. 非 JSON 响应 → 回落 Telegram API returned <status>（缺陷 #2 回归验证）
    const nonJsonFetch: TelegramFetch = async () => ({
      status: 502,
      json: async () => {
        throw new SyntaxError('Unexpected token < in JSON')
      }
    })
    await expect(fetchTelegramBotIdentity(token, nonJsonFetch)).rejects.toThrow(
      'Telegram API returned 502'
    )

    // 5. ok: true 但缺少 result → 回落 status
    const missingResultFetch: TelegramFetch = async () => ({
      status: 200,
      json: async () => ({ ok: true })
    })
    await expect(fetchTelegramBotIdentity(token, missingResultFetch)).rejects.toThrow(
      'Telegram API returned 200'
    )

    // 6. fetch 抛网络异常且包含 token 原文与 URL 编码 → 脱敏为 [token]（缺陷 #2 回归验证）
    const netThrowFetch: TelegramFetch = async (url) => {
      throw new Error(`request to ${url} failed for ${token}`)
    }
    let caughtNet: Error | undefined
    try {
      await fetchTelegramBotIdentity(token, netThrowFetch)
    } catch (e) {
      caughtNet = e as Error
    }
    expect(caughtNet).toBeInstanceOf(Error)
    expect(caughtNet!.message).toContain('[token]')
    expect(caughtNet!.message).not.toContain(token)
    expect(caughtNet!.message).not.toContain(encoded)
  })

  it('TG-C-02 validateTelegramBotToken 不抛错契约与错误脱敏', async () => {
    const token = '987654:BB_secret:token'
    const encoded = encodeURIComponent(token)

    // 成功
    expect(
      await validateTelegramBotToken(token, async () => ({
        status: 200,
        json: async () => ({
          ok: true,
          result: { id: 99, first_name: 'Helper', username: 'helper_bot' }
        })
      }))
    ).toEqual({ valid: true, id: 99, username: 'helper_bot' })

    // API 失败
    const apiFail = await validateTelegramBotToken(token, async () => ({
      status: 401,
      json: async () => ({ ok: false, description: `Bad token ${token} (${encoded})` })
    }))
    expect(apiFail).toEqual({ valid: false, error: 'Bad token [token] ([token])' })

    // 非 JSON 响应
    const nonJsonFail = await validateTelegramBotToken(token, async () => ({
      status: 503,
      json: async () => {
        throw new SyntaxError('not json')
      }
    }))
    expect(nonJsonFail).toEqual({ valid: false, error: 'Telegram API returned 503' })

    // 网络错误
    const netFail = await validateTelegramBotToken(token, async (url) => {
      throw new Error(`ECONNREFUSED ${url} ${token}`)
    })
    expect(netFail.valid).toBe(false)
    if (!netFail.valid) {
      expect(netFail.error).toContain('[token]')
      expect(netFail.error).not.toContain(token)
      expect(netFail.error).not.toContain(encoded)
    }
  })
})
