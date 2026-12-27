/**
 * `webSearchCore` —— 商业搜索 API（Tavily / Exa）的请求拼装、回包解析、脱敏与配置服务核心（桌面与 iOS 单一真源）。
 *
 * 用户裁定：API 失败就报失败，不换方式。所有错误信息都自动抹去密钥明文（`withoutKey`）。
 */
import {
  isWebSearchApiProvider,
  keyLast4,
  WEB_SEARCH_API_PROVIDER_IDS,
  WEB_SEARCH_API_PROVIDERS,
  WEB_SEARCH_PROVIDER_SETTING,
  webSearchProviderOf,
  type WebSearchApiProviderId,
  type WebSearchConfig,
  type WebSearchKeyState,
  type WebSearchProviderId,
  type WebSearchTestResult
} from '@shuvix/chat-protocol/webSearchProviders'

export interface ApiSearchResult {
  title: string
  url: string
  snippet: string
}

export interface ApiSearchRequest {
  url: string
  init: { method: 'POST'; headers: Record<string, string>; body: string }
}

export type WebSearchFetch = (url: string, init: RequestInit) => Promise<Response>

const API_TIMEOUT_MS = 20_000
const TEST_QUERY = 'ShuviX'
const TEST_RESULTS = 5

/** 写给模型的失败（消息就是工具结果）；`kind` 给设置页的「测试」与单测用 */
export class WebSearchApiError extends Error {
  constructor(
    readonly provider: WebSearchApiProviderId,
    readonly kind: 'no-key' | 'bad-key' | 'quota' | 'rate-limit' | 'http' | 'network' | 'shape',
    readonly reason: string
  ) {
    super(
      `${reason} The user chose ${WEB_SEARCH_API_PROVIDERS[provider].name} for web search in ShuviX's settings (Settings → MCP → web_search), and ShuviX does not switch to another search method on its own. ` +
        `Tell the user, do not call web_search again this turn, and get what you need another way if you can.`
    )
    this.name = 'WebSearchApiError'
  }
}

export function missingKeyError(provider: WebSearchApiProviderId): WebSearchApiError {
  const name = WEB_SEARCH_API_PROVIDERS[provider].name
  return new WebSearchApiError(
    provider,
    'no-key',
    `No API key is saved for ${name}, so nothing was searched.`
  )
}

export function buildApiSearchRequest(
  provider: WebSearchApiProviderId,
  query: string,
  limit: number,
  apiKey: string
): ApiSearchRequest {
  const url = WEB_SEARCH_API_PROVIDERS[provider].endpoint
  const json = { 'Content-Type': 'application/json', Accept: 'application/json' }
  if (provider === 'tavily') {
    return {
      url,
      init: {
        method: 'POST',
        headers: { ...json, Authorization: `Bearer ${apiKey}` },
        body: JSON.stringify({ query, max_results: limit, search_depth: 'basic' })
      }
    }
  }
  return {
    url,
    init: {
      method: 'POST',
      headers: { ...json, 'x-api-key': apiKey },
      body: JSON.stringify({
        query,
        numResults: limit,
        type: 'auto',
        contents: { highlights: true }
      })
    }
  }
}

function str(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function flatten(text: string): string {
  return text.replace(/\s+/g, ' ').trim()
}

export function withoutKey(text: string, apiKey: string | undefined): string {
  return apiKey && apiKey.length >= 4 ? text.split(apiKey).join('[key]') : text
}

function errorDetail(body: unknown, apiKey: string | undefined): string {
  if (typeof body !== 'object' || body === null) return ''
  const o = body as Record<string, unknown>
  const detail = o.detail
  const nested =
    typeof detail === 'object' && detail !== null
      ? str((detail as Record<string, unknown>).error)
      : str(detail)
  const text = nested || str(o.error) || str(o.message)
  return withoutKey(text, apiKey).replace(/\s+/g, ' ').trim().slice(0, 200)
}

export function parseApiSearchResponse(
  provider: WebSearchApiProviderId,
  status: number,
  body: unknown,
  limit: number,
  apiKey?: string
): ApiSearchResult[] {
  const name = WEB_SEARCH_API_PROVIDERS[provider].name
  if (status < 200 || status >= 300) {
    const detail = errorDetail(body, apiKey)
    const tail = detail ? `: ${detail}` : '.'
    if (status === 401 || status === 403) {
      throw new WebSearchApiError(
        provider,
        'bad-key',
        `${name} rejected the API key (${status})${tail}`
      )
    }
    if (status === 402 || status === 432 || status === 433) {
      throw new WebSearchApiError(
        provider,
        'quota',
        `${name} refused the request because the plan's credits or limit are used up (${status})${tail}`
      )
    }
    if (status === 429) {
      throw new WebSearchApiError(
        provider,
        'rate-limit',
        `${name} is rate limiting requests (429)${tail}`
      )
    }
    throw new WebSearchApiError(provider, 'http', `${name} answered ${status}${tail}`)
  }
  const list =
    typeof body === 'object' && body !== null
      ? (body as Record<string, unknown>).results
      : undefined
  if (!Array.isArray(list)) {
    throw new WebSearchApiError(provider, 'shape', `${name} answered without a list of results.`)
  }
  const seen = new Set<string>()
  const out: ApiSearchResult[] = []
  for (const item of list as unknown[]) {
    if (typeof item !== 'object' || item === null) continue
    const o = item as Record<string, unknown>
    const url = str(o.url).trim()
    if (!/^https?:\/\//i.test(url) || seen.has(url)) continue
    const highlights = Array.isArray(o.highlights)
      ? (o.highlights as unknown[]).filter((h): h is string => typeof h === 'string').join(' … ')
      : ''
    const snippet = flatten(str(o.content) || highlights || str(o.summary) || str(o.text))
    seen.add(url)
    out.push({ title: str(o.title).trim() || url, url, snippet })
    if (out.length >= limit) break
  }
  return out
}

export function networkError(
  provider: WebSearchApiProviderId,
  error: unknown,
  apiKey?: string
): WebSearchApiError {
  const name = WEB_SEARCH_API_PROVIDERS[provider].name
  const text = withoutKey(error instanceof Error ? error.message : String(error), apiKey)
  return new WebSearchApiError(
    provider,
    'network',
    `The request to ${name} did not get an answer (${text.replace(/\s+/g, ' ').slice(0, 160)}).`
  )
}

export interface WebSearchCorePorts {
  getSetting: (key: string) => string | undefined | null
  browserEngineName: () => string
  browserSupported?: boolean
  findKey: (provider: WebSearchApiProviderId) => Promise<string> | string
  setKey: (provider: WebSearchApiProviderId, key: string) => Promise<void> | void
  deleteKey: (provider: WebSearchApiProviderId) => Promise<void> | void
  defaultFetch: WebSearchFetch
  onInfo?: (message: string) => void
  timeoutMs?: number
}

function assertWebSearchProvider(provider: unknown): asserts provider is WebSearchApiProviderId {
  if (!isWebSearchApiProvider(provider)) throw new Error(`Unknown search API: ${String(provider)}`)
}

export class WebSearchApiCore {
  constructor(private readonly ports: WebSearchCorePorts) {}

  configuredProvider(): WebSearchProviderId {
    return webSearchProviderOf(this.ports.getSetting(WEB_SEARCH_PROVIDER_SETTING))
  }

  async config(): Promise<WebSearchConfig> {
    const entries = await Promise.all(
      WEB_SEARCH_API_PROVIDER_IDS.map(
        async (id): Promise<[WebSearchApiProviderId, WebSearchKeyState]> => {
          const key = await this.ports.findKey(id)
          return [id, { saved: key !== '', last4: keyLast4(key) }]
        }
      )
    )
    return {
      provider: this.configuredProvider(),
      browserEngine: this.ports.browserEngineName(),
      browserSupported: this.ports.browserSupported ?? true,
      keys: Object.fromEntries(entries) as WebSearchConfig['keys']
    }
  }

  async setKey(provider: unknown, apiKey: unknown): Promise<WebSearchConfig> {
    assertWebSearchProvider(provider)
    const key = typeof apiKey === 'string' ? apiKey.trim() : ''
    if (key === '') throw new Error('The API key is empty')
    await this.ports.setKey(provider, key)
    return this.config()
  }

  async deleteKey(provider: unknown): Promise<WebSearchConfig> {
    assertWebSearchProvider(provider)
    await this.ports.deleteKey(provider)
    return this.config()
  }

  async searchWithApi(
    provider: WebSearchApiProviderId,
    query: string,
    limit: number,
    opts: { signal?: AbortSignal; fetch?: WebSearchFetch } = {}
  ): Promise<ApiSearchResult[]> {
    const apiKey = await this.ports.findKey(provider)
    if (apiKey === '') throw missingKeyError(provider)
    const request = buildApiSearchRequest(provider, query, limit, apiKey)
    const doFetch = opts.fetch ?? this.ports.defaultFetch
    const timeout = AbortSignal.timeout(this.ports.timeoutMs ?? API_TIMEOUT_MS)
    const signal = opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout
    let status: number
    let body: unknown
    try {
      const response = await doFetch(request.url, { ...request.init, signal, credentials: 'omit' })
      status = response.status
      body = await response.json().catch(() => undefined)
    } catch (error) {
      if (opts.signal?.aborted) throw opts.signal.reason
      const failure = networkError(provider, error, apiKey)
      this.ports.onInfo?.(`${provider} request failed: ${failure.reason}`)
      throw failure
    }
    return parseApiSearchResponse(provider, status, body, limit, apiKey)
  }

  async testProvider(
    provider: unknown,
    opts?: { fetch?: WebSearchFetch }
  ): Promise<WebSearchTestResult> {
    assertWebSearchProvider(provider)
    const started = Date.now()
    try {
      const results = await this.searchWithApi(provider, TEST_QUERY, TEST_RESULTS, opts)
      return { ok: true, count: results.length, ms: Date.now() - started }
    } catch (error) {
      if (error instanceof WebSearchApiError) return { ok: false, error: error.reason }
      const text = error instanceof Error ? error.message : String(error)
      const storedKey = await this.ports.findKey(provider)
      return { ok: false, error: withoutKey(text, storedKey) }
    }
  }
}
