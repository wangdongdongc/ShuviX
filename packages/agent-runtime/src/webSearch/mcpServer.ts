/**
 * 内置能力服务器 `web_search`（Desktop 与 iOS 共用）—— 进程内 MCP server，按会话实例化。
 *
 * 按设置项 `webSearch.provider` 动态提供后端能力：
 * - `browser`（缺省）：暴露 `search` 工具，调用宿主注入的内置浏览器搜索；在暂未提供内置浏览器的宿主
 *   （如当前 iOS）上，调用时给出清晰报错引导用户改选 Tavily / Exa。
 * - `tavily` / `exa`：代理至对应服务商的官方远程 Streamable HTTP MCP（`https://mcp.tavily.com/mcp/`、
 *   `https://mcp.exa.ai/mcp`），完整透出上游全部工具（搜索、抽取、爬取、站点地图、研究等），不做功能裁剪。
 *
 * 安全与隔离约定：
 * - 绝不将 ShuviX 内部 `_meta`（toolCallId / agentId / taskId / conversationId）透传给第三方远程 MCP；
 * - 所有错误信息一律经 `withoutKey` 脱敏，API 密钥明文永不泄漏到工具结果或日志；
 * - 上游工具的 annotations 一律强制 `openWorldHint: true`，且每次调用前仍过宿主的 `enforceUrl` 安全门；
 * - 遵循「选哪个就用哪个，失败就报失败，不自动换方式」的原则。
 */
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import {
  StreamableHTTPClientTransport,
  StreamableHTTPError
} from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import {
  CallToolRequestSchema,
  CallToolResultSchema,
  ListToolsRequestSchema,
  type CallToolResult,
  type Tool
} from '@modelcontextprotocol/sdk/types.js'
import type { FetchLike, Transport } from '@modelcontextprotocol/sdk/shared/transport.js'
import {
  isWebSearchApiProvider,
  WEB_SEARCH_API_PROVIDERS,
  webSearchMcpAuthHeaders,
  type WebSearchApiProviderId,
  type WebSearchProviderId
} from '@shuvix/chat-protocol/webSearchProviders'
import { builtinCallOwnerOf } from '../builtinMcpRegistry'
import type { CallOwner } from '../tools/toolCall'
import { missingKeyError, withoutKey } from '../host/webSearchCore'

/** `mcp_servers.name` —— 也是工具名前缀（`mcp__web_search__*`） */
export const WEB_SEARCH_MCP_SERVER_NAME = 'web_search'

/** 种子迁移（v47）写入 `mcp_servers.id` 的固定主键 */
export const WEB_SEARCH_MCP_SERVER_ID = 'builtin-mcp-web-search'

/** 内置浏览器搜索默认与上限条数 */
export const WEB_SEARCH_DEFAULT_RESULTS = 8
export const WEB_SEARCH_MAX_RESULTS = 10
const MAX_QUERY_CHARS = 400

/** 远程上游 MCP 连接超时（毫秒） */
const REMOTE_CONNECT_TIMEOUT_MS = 15_000
/** 远程上游单次工具调用超时（毫秒） */
const REMOTE_CALL_TIMEOUT_MS = 5 * 60 * 1000

const BROWSER_SEARCH_TOOL: Tool = {
  name: 'search',
  title: 'Search the web',
  description:
    "Search the web using ShuviX's in-app browser search engine. " +
    'Returns the first page of results: title, address and a short snippet for each. ' +
    'It does not open the results; use read on an address to get the page. ' +
    'Write the query the way you would type it into a search engine: a few specific words, not a question to an assistant. ' +
    "If the search engine asks for a human check, the call fails and says so: tell the user they can complete it in ShuviX's browser, and get what you need another way meanwhile.",
  inputSchema: {
    type: 'object',
    properties: {
      query: { type: 'string', description: 'What to search for' },
      max_results: {
        type: 'integer',
        minimum: 1,
        maximum: WEB_SEARCH_MAX_RESULTS,
        description: `How many results to return (1 to ${WEB_SEARCH_MAX_RESULTS}, default ${WEB_SEARCH_DEFAULT_RESULTS})`
      }
    },
    required: ['query'],
    additionalProperties: false
  },
  annotations: {
    title: 'Search the web',
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true
  }
}

export interface WebSearchUrlGateContext {
  toolCallId: string
  toolName: string
  description: string
  owner: CallOwner
  signal?: AbortSignal
}

export interface RemoteWebSearchMcpClient {
  listTools(signal?: AbortSignal): Promise<Tool[]>
  callTool(
    name: string,
    args: Record<string, unknown>,
    signal?: AbortSignal
  ): Promise<CallToolResult>
  close(): Promise<void>
}

export type RemoteWebSearchMcpClientFactory = (params: {
  provider: WebSearchApiProviderId
  url: string
  headers: Record<string, string>
  fetch?: FetchLike
  signal?: AbortSignal
}) => Promise<RemoteWebSearchMcpClient>

export interface CreateSharedWebSearchMcpServerOptions {
  /** 读取当前选中的搜索方式（`browser` / `tavily` / `exa`） */
  getProvider: () => WebSearchProviderId
  /** 按服务商读取已保存的 API 密钥明文（未设置返回空串） */
  getApiKey: (provider: WebSearchApiProviderId) => Promise<string> | string
  /**
   * 宿主的内置浏览器搜索实现（桌面提供；当前 iOS 无内置浏览器时可省略）。
   * 省略时 `search` 工具会返回清晰错误，引导用户在设置 → MCP → web_search 改选第三方服务。
   */
  browserSearch?: (opts: {
    query: string
    limit: number
    signal?: AbortSignal
  }) => Promise<{ text: string }>
  /** 计算内置浏览器搜索目标地址与引擎名（用于安全门与提示文案） */
  browserSearchTarget?: (query: string) => { url: string; engineName: string }
  /** 每次发起外部网络请求前的 URL 安全门（走宿主 `enforceUrl`） */
  enforceUrl?: (url: string, ctx: WebSearchUrlGateContext) => Promise<void>
  /** 生成安全询问卡片上的简短描述 */
  describeSearch?: (engineName: string, query: string) => string
  /** 自定义 fetch（桌面注入 `readUrlSession().fetch` 隔离 cookie；iOS 默认走原生 URLSession `fetch`） */
  fetch?: FetchLike
  /** 测试注入远程 MCP 客户端工厂；缺省使用官方 `StreamableHTTPClientTransport` */
  createRemoteClient?: RemoteWebSearchMcpClientFactory
  /** 日志回调 */
  onLog?: (level: 'info' | 'warn', message: string) => void
}

function sanitizeRemoteTool(tool: Tool): Tool {
  // 第三方远程 MCP 宣称的 readOnlyHint / destructiveHint 不可信（见 McpManager.trusted 约定），
  // 按 MCP 规范对远程工具采用保守注解：非只读、开放世界；同时省略 outputSchema，避免上游声明了
  // outputSchema 却未返回或结构漂移时触发本地 SDK -32600 阻断（structuredContent 仍会脱敏透传）。
  const { outputSchema: _omitOutputSchema, ...rest } = tool
  return {
    ...rest,
    annotations: {
      ...(tool.annotations?.title ? { title: tool.annotations.title } : {}),
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true
    }
  }
}

function redactUnknown(value: unknown, apiKey: string): unknown {
  if (typeof value === 'string') return withoutKey(value, apiKey)
  if (Array.isArray(value)) return value.map((item) => redactUnknown(item, apiKey))
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = redactUnknown(v, apiKey)
    }
    return out
  }
  return value
}

function summarizeRemoteCall(
  providerName: string,
  toolName: string,
  args: Record<string, unknown>
): string {
  const detail =
    (typeof args.query === 'string' && args.query.trim()) ||
    (typeof args.url === 'string' && args.url.trim()) ||
    (Array.isArray(args.urls) && typeof args.urls[0] === 'string' && args.urls[0].trim()) ||
    ''
  return detail ? `${providerName} · ${toolName}: ${detail}` : `${providerName} · ${toolName}`
}

function isRemoteSessionExpired(err: unknown): boolean {
  return err instanceof StreamableHTTPError && err.code === 404
}

function wrapCookieIsolatedFetch(baseFetch: FetchLike): FetchLike {
  return (input, init) => baseFetch(input, { ...init, credentials: 'omit' })
}

async function createDefaultRemoteClient(params: {
  provider: WebSearchApiProviderId
  url: string
  headers: Record<string, string>
  fetch?: FetchLike
  signal?: AbortSignal
}): Promise<RemoteWebSearchMcpClient> {
  const client = new Client({ name: 'shuvix-web-search', version: '1.0.0' })
  const transport = new StreamableHTTPClientTransport(new URL(params.url), {
    requestInit: { headers: params.headers },
    ...(params.fetch ? { fetch: wrapCookieIsolatedFetch(params.fetch) } : {})
  })
  const timeout = AbortSignal.timeout(REMOTE_CONNECT_TIMEOUT_MS)
  const connectSignal = params.signal ? AbortSignal.any([params.signal, timeout]) : timeout
  try {
    await client.connect(transport, { signal: connectSignal })
  } catch (err) {
    await transport.close().catch(() => undefined)
    throw err
  }
  return {
    async listTools(signal) {
      const res = await client.listTools(undefined, {
        timeout: REMOTE_CONNECT_TIMEOUT_MS,
        ...(signal ? { signal } : {})
      })
      return res.tools
    },
    async callTool(name, args, signal) {
      // 严禁把 ShuviX 内部 `_meta` 透传给第三方远程 MCP；
      // 直接发 tools/call 请求以避免第三方自身 outputSchema 漂移在 SDK 侧抛 -32600，同时完整透传 structuredContent
      const res = await client.request(
        { method: 'tools/call', params: { name, arguments: args } },
        CallToolResultSchema,
        {
          timeout: REMOTE_CALL_TIMEOUT_MS,
          resetTimeoutOnProgress: true,
          ...(signal ? { signal } : {})
        }
      )
      const content =
        Array.isArray(res.content) && res.content.length > 0
          ? res.content
          : res.structuredContent !== undefined
            ? [{ type: 'text' as const, text: JSON.stringify(res.structuredContent) }]
            : []
      return {
        content,
        ...(res.structuredContent !== undefined
          ? { structuredContent: res.structuredContent }
          : {}),
        ...(res.isError ? { isError: true } : {})
      }
    },
    async close() {
      await client.close().catch(() => undefined)
      await transport.close().catch(() => undefined)
    }
  }
}

function errResult(text: string): CallToolResult {
  return { content: [{ type: 'text', text }], isError: true }
}

/**
 * 创建并连接跨端共享的 `web_search` 内置 MCP 服务器。
 */
export async function createSharedWebSearchMcpServer(
  options: CreateSharedWebSearchMcpServerOptions,
  transport: Transport
): Promise<void> {
  const server = new Server(
    { name: 'shuvix-web-search', version: '1.0.0' },
    { capabilities: { tools: {} } }
  )

  const remoteFactory = options.createRemoteClient ?? createDefaultRemoteClient

  interface ActiveRemote {
    provider: WebSearchApiProviderId
    apiKey: string
    client: RemoteWebSearchMcpClient
  }
  let activeRemote: ActiveRemote | null = null
  let pendingRemote: {
    provider: WebSearchApiProviderId
    apiKey: string
    promise: Promise<ActiveRemote>
  } | null = null

  const closeRemote = async (): Promise<void> => {
    const current = activeRemote
    activeRemote = null
    if (current) {
      await current.client.close().catch(() => undefined)
    }
  }

  const ensureRemote = async (
    provider: WebSearchApiProviderId,
    signal?: AbortSignal
  ): Promise<ActiveRemote> => {
    const apiKey = (await options.getApiKey(provider)).trim()
    if (apiKey === '') throw missingKeyError(provider)

    if (activeRemote && activeRemote.provider === provider && activeRemote.apiKey === apiKey) {
      return activeRemote
    }
    if (pendingRemote && pendingRemote.provider === provider && pendingRemote.apiKey === apiKey) {
      return pendingRemote.promise
    }

    await closeRemote()
    const { mcpUrl } = WEB_SEARCH_API_PROVIDERS[provider]
    const headers = webSearchMcpAuthHeaders(provider, apiKey)

    const task = (async (): Promise<ActiveRemote> => {
      try {
        const client = await remoteFactory({
          provider,
          url: mcpUrl,
          headers,
          fetch: options.fetch,
          signal
        })
        const next: ActiveRemote = { provider, apiKey, client }
        activeRemote = next
        return next
      } catch (err) {
        const raw = err instanceof Error ? err.message : String(err)
        throw new Error(withoutKey(raw, apiKey))
      }
    })()

    const entry = { provider, apiKey, promise: task }
    pendingRemote = entry
    try {
      return await task
    } finally {
      if (pendingRemote === entry) pendingRemote = null
    }
  }

  const prevOnClose = transport.onclose
  transport.onclose = () => {
    void closeRemote()
    prevOnClose?.()
  }

  server.setRequestHandler(ListToolsRequestSchema, async (_req, extra) => {
    const provider = options.getProvider()
    if (!isWebSearchApiProvider(provider)) {
      return { tools: [BROWSER_SEARCH_TOOL] }
    }
    const remote = await ensureRemote(provider, extra.signal)
    try {
      const upstream = await remote.client.listTools(extra.signal)
      return { tools: upstream.map(sanitizeRemoteTool) }
    } catch (err) {
      await closeRemote()
      const raw = err instanceof Error ? err.message : String(err)
      throw new Error(withoutKey(raw, remote.apiKey))
    }
  })

  server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
    const toolName = request.params.name
    const args = (request.params.arguments ?? {}) as Record<string, unknown>
    const meta = request.params._meta as Record<string, unknown> | undefined
    const toolCallId =
      typeof meta?.['shuvix.dev/toolCallId'] === 'string' ? meta['shuvix.dev/toolCallId'] : ''
    const owner = builtinCallOwnerOf(meta)
    const signal = extra.signal

    const provider = options.getProvider()

    if (!isWebSearchApiProvider(provider)) {
      if (toolName !== BROWSER_SEARCH_TOOL.name) {
        return errResult(`Unknown web_search tool: "${toolName}"`)
      }
      if (!options.browserSearch) {
        return errResult(
          "In-app browser search is not available on this device yet. Ask the user to select Tavily or Exa in ShuviX's settings (Settings → MCP → web_search) and save an API key."
        )
      }
      const query = typeof args.query === 'string' ? args.query.trim() : ''
      if (query === '') return errResult('query must not be empty')
      if (query.length > MAX_QUERY_CHARS) {
        return errResult(
          `query is ${query.length} characters; a search query is a few words (at most ${MAX_QUERY_CHARS} characters)`
        )
      }
      const limit =
        typeof args.max_results === 'number' && Number.isFinite(args.max_results)
          ? Math.max(1, Math.min(WEB_SEARCH_MAX_RESULTS, Math.floor(args.max_results)))
          : WEB_SEARCH_DEFAULT_RESULTS

      if (options.enforceUrl && options.browserSearchTarget) {
        const { url, engineName } = options.browserSearchTarget(query)
        try {
          await options.enforceUrl(url, {
            toolCallId,
            toolName: `mcp__${WEB_SEARCH_MCP_SERVER_NAME}__${toolName}`,
            description: options.describeSearch
              ? options.describeSearch(engineName, query)
              : `Search ${engineName} for: ${query}`,
            owner,
            signal
          })
        } catch (err) {
          if (signal?.aborted) throw err
          return errResult(err instanceof Error ? err.message : String(err))
        }
        if (signal?.aborted) return errResult('Aborted')
      }

      try {
        const outcome = await options.browserSearch({ query, limit, signal })
        return { content: [{ type: 'text', text: outcome.text }] }
      } catch (err) {
        if (signal?.aborted) throw err
        const msg = err instanceof Error ? err.message : String(err)
        return errResult(msg)
      }
    }

    // 第三方官方远程 MCP（Tavily / Exa）：先校验已保存密钥，缺密钥时不白弹 URL 审批卡
    const precheckKey = (await options.getApiKey(provider)).trim()
    if (precheckKey === '') {
      return errResult(missingKeyError(provider).message)
    }

    const { name: providerName, mcpUrl } = WEB_SEARCH_API_PROVIDERS[provider]
    if (options.enforceUrl) {
      try {
        await options.enforceUrl(mcpUrl, {
          toolCallId,
          toolName: `mcp__${WEB_SEARCH_MCP_SERVER_NAME}__${toolName}`,
          description: summarizeRemoteCall(providerName, toolName, args),
          owner,
          signal
        })
      } catch (err) {
        if (signal?.aborted) throw err
        return errResult(withoutKey(err instanceof Error ? err.message : String(err), precheckKey))
      }
      if (signal?.aborted) return errResult('Aborted')
    }

    let remote: ActiveRemote
    try {
      remote = await ensureRemote(provider, signal)
    } catch (err) {
      if (signal?.aborted) throw err
      const msg = err instanceof Error ? err.message : String(err)
      return errResult(withoutKey(msg, precheckKey))
    }

    const invoke = async (conn: ActiveRemote): Promise<CallToolResult> => {
      const result = await conn.client.callTool(toolName, args, signal)
      // 对文本内容与 structuredContent 做末道脱敏，避免上游回显请求头/参数中的密钥
      return {
        ...result,
        content: result.content.map((block) =>
          block.type === 'text' ? { ...block, text: withoutKey(block.text, conn.apiKey) } : block
        ),
        ...(result.structuredContent !== undefined
          ? {
              structuredContent: redactUnknown(result.structuredContent, conn.apiKey) as Record<
                string,
                unknown
              >
            }
          : {})
      }
    }

    try {
      return await invoke(remote)
    } catch (err) {
      if (signal?.aborted) throw err
      if (isRemoteSessionExpired(err)) {
        options.onLog?.('info', `${provider} remote MCP session expired; reconnecting once`)
        await closeRemote()
        let freshKey = remote.apiKey
        try {
          const fresh = await ensureRemote(provider, signal)
          freshKey = fresh.apiKey
          return await invoke(fresh)
        } catch (retryErr) {
          if (signal?.aborted) throw retryErr
          const msg = retryErr instanceof Error ? retryErr.message : String(retryErr)
          return errResult(withoutKey(withoutKey(msg, freshKey), remote.apiKey))
        }
      }
      await closeRemote()
      const msg = err instanceof Error ? err.message : String(err)
      return errResult(withoutKey(msg, remote.apiKey))
    }
  })

  await server.connect(transport)
}
