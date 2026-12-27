/**
 * `web_search` 内置 MCP 用哪种方式搜（设置 → MCP → web_search）：内置浏览器（缺省），或第三方搜索官方远程 MCP（Tavily / Exa）。
 *
 * 用户裁定（2026-11-16）：选哪个就用哪个，第三方搜索失败就报失败，不自动换方式。
 * 纯数据 + 纯函数，桌面主进程、iOS 宿主与渲染端共用。
 * 密钥不在这里、也不在 settings 表里（那张表是明文，智能体与远程访问都读得到）。
 */

export type WebSearchApiProviderId = 'tavily' | 'exa'
export type WebSearchProviderId = 'browser' | WebSearchApiProviderId

export const WEB_SEARCH_PROVIDER_SETTING = 'webSearch.provider'
export const DEFAULT_WEB_SEARCH_PROVIDER: WebSearchProviderId = 'browser'

/** 名字是品牌名，不翻译；`endpoint` 用于 REST 测试 / 兼容，`mcpUrl` 用于直连官方远程 MCP 透出完整工具集 */
export const WEB_SEARCH_API_PROVIDERS: Record<
  WebSearchApiProviderId,
  { name: string; endpoint: string; mcpUrl: string }
> = {
  tavily: {
    name: 'Tavily',
    endpoint: 'https://api.tavily.com/search',
    mcpUrl: 'https://mcp.tavily.com/mcp/'
  },
  exa: {
    name: 'Exa',
    endpoint: 'https://api.exa.ai/search',
    mcpUrl: 'https://mcp.exa.ai/mcp'
  }
}

/** 构造连接第三方官方远程 MCP 时的认证请求头 */
export function webSearchMcpAuthHeaders(
  provider: WebSearchApiProviderId,
  apiKey: string
): Record<string, string> {
  if (provider === 'tavily') {
    return { Authorization: `Bearer ${apiKey}` }
  }
  return { 'x-api-key': apiKey }
}

export const WEB_SEARCH_API_PROVIDER_IDS = Object.keys(
  WEB_SEARCH_API_PROVIDERS
) as WebSearchApiProviderId[]

export function isWebSearchApiProvider(value: unknown): value is WebSearchApiProviderId {
  return typeof value === 'string' && Object.hasOwn(WEB_SEARCH_API_PROVIDERS, value)
}

/** 设置里存的值 → 搜索方式（没设过、或是不认识的值都回缺省：内置浏览器） */
export function webSearchProviderOf(value: string | undefined | null): WebSearchProviderId {
  return isWebSearchApiProvider(value) ? value : DEFAULT_WEB_SEARCH_PROVIDER
}

/** 一家 API 的密钥状态：存没存、末四位（只为让人认出是哪一把；明文从不出宿主） */
export interface WebSearchKeyState {
  saved: boolean
  last4: string
}

/** 设置页要的那一份 */
export interface WebSearchConfig {
  provider: WebSearchProviderId
  /** 浏览器方式此刻用的搜索引擎的名字（地址栏那项设置） */
  browserEngine: string
  /** 当前宿主是否支持内置浏览器搜索（桌面 true；iOS 暂未实现内置浏览器时为 false） */
  browserSupported?: boolean
  keys: Record<WebSearchApiProviderId, WebSearchKeyState>
}

/** 「测试」的结果：真的搜一次 */
export type WebSearchTestResult =
  | { ok: true; count: number; ms: number }
  | { ok: false; error: string }

/** 密钥的末四位（不足八位的一位都不露） */
export function keyLast4(key: string): string {
  const trimmed = key.trim()
  return trimmed.length >= 8 ? trimmed.slice(-4) : ''
}
