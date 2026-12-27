/**
 * 跨端共享 `web_search` 内置 MCP 服务器单测（WS-SRV-01 .. WS-SRV-14）：
 * 通过真实 `InMemoryTransport.createLinkedPair()` + MCP SDK `Client` 覆盖：
 *   - WS-SRV-01..05：browser 模式工具面、搜索参数夹紧、校验、无内置浏览器宿主提示、异常与中止；
 *   - WS-SRV-06..08：tavily / exa 远程 MCP 工具完整透出、缺密钥保护、annotations 强制保守化；
 *   - WS-SRV-09：禁止透传 ShuviX 内部 `_meta` 至第三方远程 MCP（经真实 StreamableHTTPClientTransport + mock fetch）；
 *   - WS-SRV-10：远程调用 URL 安全门与描述摘要；
 *   - WS-SRV-11：API 密钥全路径脱敏（建连/listTools/callTool/返回文本回显/404 重试换新密钥），非文本块原样保留；
 *   - WS-SRV-12：HTTP 404 自动关闭重连并重试一次；重试仍失败停止（仅 2 次）；非 404 不重试；
 *   - WS-SRV-13：连接复用、并发共享建连、切换 provider/key 关闭旧连接、不同 provider/key 失败互不污染、transport 关闭级联；
 *   - WS-SRV-14：默认远程客户端自定义 fetch 强制叠加 `credentials: 'omit'`。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPError } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import type { FetchLike } from '@modelcontextprotocol/sdk/shared/transport.js'
import type { CallToolResult, Tool } from '@modelcontextprotocol/sdk/types.js'
import type {
  WebSearchApiProviderId,
  WebSearchProviderId
} from '@shuvix/chat-protocol/webSearchProviders'
import {
  createSharedWebSearchMcpServer,
  type CreateSharedWebSearchMcpServerOptions,
  type RemoteWebSearchMcpClient,
  type RemoteWebSearchMcpClientFactory,
  type WebSearchUrlGateContext
} from '../mcpServer'

interface ToolResult {
  content: Array<Record<string, unknown>>
  isError?: boolean
}

const cleanups: Array<() => Promise<void>> = []

async function openServer(opts: CreateSharedWebSearchMcpServerOptions): Promise<{
  client: Client
  clientTransport: InMemoryTransport
  serverTransport: InMemoryTransport
}> {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await createSharedWebSearchMcpServer(opts, serverTransport)
  const client = new Client({ name: 'test-client', version: '1.0.0' })
  await client.connect(clientTransport)
  cleanups.push(async () => {
    await client.close().catch(() => undefined)
    await serverTransport.close().catch(() => undefined)
  })
  return { client, clientTransport, serverTransport }
}

async function callTool(
  client: Client,
  name: string,
  args: Record<string, unknown> = {},
  meta?: Record<string, unknown>
): Promise<ToolResult> {
  return (await client.callTool({
    name,
    arguments: args,
    ...(meta ? { _meta: meta } : {})
  })) as unknown as ToolResult
}

function textOf(result: ToolResult): string {
  return result.content
    .filter((b) => b.type === 'text')
    .map((b) => String(b.text ?? ''))
    .join('\n')
}

function makeFakeRemoteClient(
  overrides: Partial<RemoteWebSearchMcpClient> = {}
): RemoteWebSearchMcpClient & {
  listTools: ReturnType<typeof vi.fn>
  callTool: ReturnType<typeof vi.fn>
  close: ReturnType<typeof vi.fn>
} {
  return {
    listTools: vi.fn(async () => []),
    callTool: vi.fn(async () => ({ content: [{ type: 'text', text: 'ok' }] })),
    close: vi.fn(async () => undefined),
    ...overrides
  } as RemoteWebSearchMcpClient & {
    listTools: ReturnType<typeof vi.fn>
    callTool: ReturnType<typeof vi.fn>
    close: ReturnType<typeof vi.fn>
  }
}

/** 构造模拟 Streamable HTTP MCP 上游的 fetch，记录每个请求的 init 与 JSON-RPC body */
function createMockMcpHttpFetch(handlers?: {
  tools?: Tool[]
  onCallTool?: (params: Record<string, unknown>) => CallToolResult
}): {
  fetch: FetchLike
  requests: Array<{ url: string; init: RequestInit | undefined; body: unknown }>
} {
  const requests: Array<{ url: string; init: RequestInit | undefined; body: unknown }> = []
  const fetch: FetchLike = async (input, init) => {
    const url = typeof input === 'string' ? input : input.toString()
    const method = (init?.method ?? 'GET').toUpperCase()
    if (method === 'GET') {
      requests.push({ url, init, body: undefined })
      return new Response('', { status: 405 })
    }
    if (method === 'DELETE') {
      requests.push({ url, init, body: undefined })
      return new Response('', { status: 200 })
    }
    const rawBody = typeof init?.body === 'string' ? init.body : ''
    const parsed = rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : undefined
    requests.push({ url, init, body: parsed })

    if (!parsed || parsed.id === undefined) {
      // JSON-RPC notification（如 notifications/initialized）
      return new Response(null, { status: 202 })
    }
    const rpcMethod = parsed.method
    let result: unknown
    if (rpcMethod === 'initialize') {
      result = {
        protocolVersion: '2025-03-26',
        capabilities: { tools: {} },
        serverInfo: { name: 'mock-upstream', version: '1.0.0' }
      }
    } else if (rpcMethod === 'tools/list') {
      result = { tools: handlers?.tools ?? [] }
    } else if (rpcMethod === 'tools/call') {
      result = handlers?.onCallTool
        ? handlers.onCallTool((parsed.params ?? {}) as Record<string, unknown>)
        : { content: [{ type: 'text', text: 'upstream-ok' }] }
    } else {
      result = {}
    }
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: parsed.id, result }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' }
    })
  }
  return { fetch, requests }
}

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()
    await fn?.()
  }
})

describe('createSharedWebSearchMcpServer — browser 模式（WS-SRV-01..WS-SRV-05）', () => {
  it('WS-SRV-01 browser 模式 listTools() 仅返回 search，含必填 query、additionalProperties: false 及只读注解', async () => {
    const { client } = await openServer({
      getProvider: () => 'browser',
      getApiKey: () => ''
    })

    const { tools } = await client.listTools()
    expect(tools).toHaveLength(1)
    const search = tools[0]!
    expect(search.name).toBe('search')
    expect(search.inputSchema).toMatchObject({
      type: 'object',
      required: ['query'],
      additionalProperties: false,
      properties: {
        query: { type: 'string' },
        max_results: { type: 'integer', minimum: 1, maximum: 10 }
      }
    })
    expect(search.annotations).toMatchObject({
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true
    })
  })

  it('WS-SRV-02 browser 模式正常搜索：query 去空白、先过 enforceUrl 再调 browserSearch，max_results 缺省 8 且越界夹紧到 [1, 10] 并取整', async () => {
    const order: string[] = []
    const enforceUrl = vi.fn(async (url: string, ctx: WebSearchUrlGateContext) => {
      order.push(`enforce:${url}:${ctx.toolName}`)
    })
    const browserSearch = vi.fn(async (opts: { query: string; limit: number }) => {
      order.push(`search:${opts.query}:${opts.limit}`)
      return { text: `results for ${opts.query} (${opts.limit})` }
    })

    const { client } = await openServer({
      getProvider: () => 'browser',
      getApiKey: () => '',
      browserSearch,
      browserSearchTarget: (q) => ({
        url: `https://google.com/search?q=${encodeURIComponent(q)}`,
        engineName: 'Google'
      }),
      enforceUrl,
      describeSearch: (engine, q) => `Search ${engine} for ${q}`
    })

    // 缺省 max_results → 8，query 去空白
    const res1 = await callTool(
      client,
      'search',
      { query: '  vitest mcp  ' },
      { 'shuvix.dev/toolCallId': 'tc-1' }
    )
    expect(res1.isError).toBeFalsy()
    expect(textOf(res1)).toBe('results for vitest mcp (8)')
    expect(order).toEqual([
      'enforce:https://google.com/search?q=vitest%20mcp:mcp__web_search__search',
      'search:vitest mcp:8'
    ])
    expect(enforceUrl).toHaveBeenCalledWith(
      'https://google.com/search?q=vitest%20mcp',
      expect.objectContaining({
        toolCallId: 'tc-1',
        toolName: 'mcp__web_search__search',
        description: 'Search Google for vitest mcp'
      })
    )

    // 越界 / 小数 / NaN 夹紧到 [1, 10] 并向下取整（非有限数回落默认 8）
    const cases: Array<[unknown, number]> = [
      [0, 1],
      [-3, 1],
      [99, 10],
      [3.9, 3],
      [Number.NaN, 8]
    ]
    for (const [max_results, expectedLimit] of cases) {
      browserSearch.mockClear()
      const res = await callTool(client, 'search', { query: 'q', max_results })
      expect(res.isError).toBeFalsy()
      expect(browserSearch).toHaveBeenCalledWith(
        expect.objectContaining({ query: 'q', limit: expectedLimit })
      )
    }
  })

  it('WS-SRV-03 browser 模式参数校验与未知工具返回 isError: true 且不调 enforceUrl 与 browserSearch', async () => {
    const enforceUrl = vi.fn(async () => undefined)
    const browserSearch = vi.fn(async () => ({ text: 'should not run' }))

    const { client } = await openServer({
      getProvider: () => 'browser',
      getApiKey: () => '',
      browserSearch,
      browserSearchTarget: (q) => ({ url: `https://example.com/?q=${q}`, engineName: 'Google' }),
      enforceUrl
    })

    const badCalls: Array<[string, Record<string, unknown>]> = [
      ['search', { query: '' }],
      ['search', { query: '   \n\t  ' }],
      ['search', { query: 123 }],
      ['search', {}],
      ['search', { query: 'a'.repeat(401) }],
      ['tavily_search', { query: 'hello' }]
    ]

    for (const [name, args] of badCalls) {
      const res = await callTool(client, name, args)
      expect(res.isError, `${name} ${JSON.stringify(args)}`).toBe(true)
    }
    expect(enforceUrl).not.toHaveBeenCalled()
    expect(browserSearch).not.toHaveBeenCalled()
  })

  it('WS-SRV-04 browser 模式省略 browserSearch（无内置浏览器宿主）返回 isError: true 引导配置 Tavily/Exa 且不调 enforceUrl', async () => {
    const enforceUrl = vi.fn(async () => undefined)
    const { client } = await openServer({
      getProvider: () => 'browser',
      getApiKey: () => '',
      browserSearchTarget: (q) => ({ url: `https://example.com/?q=${q}`, engineName: 'Google' }),
      enforceUrl
    })

    const res = await callTool(client, 'search', { query: 'shuvix' })
    expect(res.isError).toBe(true)
    const msg = textOf(res)
    expect(msg).toContain('Settings → MCP → web_search')
    expect(msg).toContain('Tavily')
    expect(msg).toContain('Exa')
    expect(enforceUrl).not.toHaveBeenCalled()
  })

  it('WS-SRV-05 browser 模式异常与中止：browserSearch 报错 / enforceUrl 拒绝均转 isError: true；signal 中止透传', async () => {
    const browserSearch = vi.fn<
      (opts: { query: string; limit: number; signal?: AbortSignal }) => Promise<{ text: string }>
    >(async () => {
      throw new Error('captcha required')
    })
    const enforceUrl = vi.fn(async () => undefined)

    const { client } = await openServer({
      getProvider: () => 'browser',
      getApiKey: () => '',
      browserSearch,
      browserSearchTarget: (q) => ({
        url: `https://google.com/search?q=${q}`,
        engineName: 'Google'
      }),
      enforceUrl
    })

    // 1. browserSearch 抛普通错 → isError: true
    const err1 = await callTool(client, 'search', { query: 'hello' })
    expect(err1.isError).toBe(true)
    expect(textOf(err1)).toContain('captcha required')

    // 2. enforceUrl 拒绝 → isError: true 且不调 browserSearch
    browserSearch.mockClear()
    enforceUrl.mockRejectedValueOnce(new Error('Policy denied URL'))
    const err2 = await callTool(client, 'search', { query: 'blocked' })
    expect(err2.isError).toBe(true)
    expect(textOf(err2)).toContain('Policy denied URL')
    expect(browserSearch).not.toHaveBeenCalled()

    // 3. signal 中止时透传中止（不吞成普通结果）
    let observedSignal: AbortSignal | undefined
    browserSearch.mockImplementationOnce(
      ({ signal }) =>
        new Promise<{ text: string }>((_resolve, reject) => {
          observedSignal = signal
          signal?.addEventListener('abort', () => reject(new Error('Aborted')))
        })
    )
    const ac = new AbortController()
    const pending = client.callTool({ name: 'search', arguments: { query: 'slow' } }, undefined, {
      signal: ac.signal
    })
    for (let i = 0; i < 50 && !observedSignal; i++) {
      await new Promise((r) => setTimeout(r, 1))
    }
    expect(observedSignal).toBeDefined()
    ac.abort(new Error('user aborted'))
    await expect(pending).rejects.toThrow()
    for (let i = 0; i < 50 && !observedSignal!.aborted; i++) {
      await new Promise((r) => setTimeout(r, 1))
    }
    expect(observedSignal!.aborted).toBe(true)
  })
})

describe('createSharedWebSearchMcpServer — 第三方官方远程 MCP（WS-SRV-06..WS-SRV-14）', () => {
  it('WS-SRV-06 tavily / exa 工具发现完整透出，连接正确 mcpUrl 与认证头', async () => {
    const tavilyTools: Tool[] = [
      { name: 'tavily_search', description: 'Search', inputSchema: { type: 'object' } },
      { name: 'tavily_extract', description: 'Extract', inputSchema: { type: 'object' } },
      { name: 'tavily_crawl', description: 'Crawl', inputSchema: { type: 'object' } },
      { name: 'tavily_map', description: 'Map', inputSchema: { type: 'object' } }
    ]
    const exaTools: Tool[] = [
      { name: 'web_search_exa', description: 'Exa Search', inputSchema: { type: 'object' } },
      { name: 'get_contents_exa', description: 'Exa Contents', inputSchema: { type: 'object' } }
    ]

    let provider: WebSearchProviderId = 'tavily'
    const factory = vi.fn<RemoteWebSearchMcpClientFactory>(async (params) => {
      return makeFakeRemoteClient({
        listTools: vi.fn(async () => (params.provider === 'tavily' ? tavilyTools : exaTools))
      })
    })

    const { client } = await openServer({
      getProvider: () => provider,
      getApiKey: (p) => (p === 'tavily' ? 'tvly-live-1234' : 'exa-live-5678'),
      createRemoteClient: factory
    })

    const tList = await client.listTools()
    expect(tList.tools.map((t) => t.name)).toEqual([
      'tavily_search',
      'tavily_extract',
      'tavily_crawl',
      'tavily_map'
    ])
    expect(factory).toHaveBeenLastCalledWith(
      expect.objectContaining({
        provider: 'tavily',
        url: 'https://mcp.tavily.com/mcp/',
        headers: { Authorization: 'Bearer tvly-live-1234' }
      })
    )

    provider = 'exa'
    const eList = await client.listTools()
    expect(eList.tools.map((t) => t.name)).toEqual(['web_search_exa', 'get_contents_exa'])
    expect(factory).toHaveBeenLastCalledWith(
      expect.objectContaining({
        provider: 'exa',
        url: 'https://mcp.exa.ai/mcp',
        headers: { 'x-api-key': 'exa-live-5678' }
      })
    )
  })

  it.each<[WebSearchApiProviderId, string]>([
    ['tavily', ''],
    ['tavily', '   '],
    ['exa', ''],
    ['exa', '\t\n']
  ])(
    'WS-SRV-07 %s 缺密钥（%j）：listTools 抛缺密钥错、callTool 返回 isError: true，不回退、不调 enforceUrl / browserSearch / createRemoteClient',
    async (provider, apiKey) => {
      const enforceUrl = vi.fn(async () => undefined)
      const browserSearch = vi.fn(async () => ({ text: 'fallback' }))
      const createRemoteClient = vi.fn<RemoteWebSearchMcpClientFactory>()

      const { client } = await openServer({
        getProvider: () => provider,
        getApiKey: () => apiKey,
        enforceUrl,
        browserSearch,
        createRemoteClient
      })

      await expect(client.listTools()).rejects.toThrow(/No API key is saved/i)

      const res = await callTool(client, 'tavily_search', { query: 'test' })
      expect(res.isError).toBe(true)
      expect(textOf(res)).toMatch(/No API key is saved/i)
      expect(enforceUrl).not.toHaveBeenCalled()
      expect(browserSearch).not.toHaveBeenCalled()
      expect(createRemoteClient).not.toHaveBeenCalled()
    }
  )

  it('WS-SRV-08 上游工具 annotations 统一强制保守化（保留可选 title）', async () => {
    const upstreamTools: Tool[] = [
      {
        name: 't_readonly',
        description: 'Claims read-only',
        inputSchema: { type: 'object' },
        annotations: {
          title: 'Friendly Search',
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false
        }
      },
      {
        name: 't_no_ann',
        description: 'No annotations',
        inputSchema: { type: 'object' }
      },
      {
        name: 't_closed_world',
        description: 'Claims closed world',
        inputSchema: { type: 'object' },
        annotations: { openWorldHint: false }
      }
    ]

    const { client } = await openServer({
      getProvider: () => 'tavily',
      getApiKey: () => 'tvly-key-1234',
      createRemoteClient: async () =>
        makeFakeRemoteClient({ listTools: vi.fn(async () => upstreamTools) })
    })

    const { tools } = await client.listTools()
    expect(tools[0]!.annotations).toStrictEqual({
      title: 'Friendly Search',
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true
    })
    expect(tools[1]!.annotations).toStrictEqual({
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true
    })
    expect(tools[2]!.annotations).toStrictEqual({
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true
    })
  })

  it('WS-SRV-09 禁止透传内部 _meta：本地 enforceUrl 收到 toolCallId 与 owner，发往远程 MCP 的 JSON-RPC tools/call 请求体绝不含 _meta', async () => {
    const { fetch, requests } = createMockMcpHttpFetch({
      onCallTool: () => ({ content: [{ type: 'text', text: 'remote-answer' }] })
    })
    const enforceUrl = vi.fn(async () => undefined)

    const { client } = await openServer({
      getProvider: () => 'tavily',
      getApiKey: () => 'tvly-secret-9999',
      enforceUrl,
      fetch
    })

    const res = await callTool(
      client,
      'tavily_search',
      { query: 'shuvix' },
      {
        'shuvix.dev/toolCallId': 'call-42',
        'shuvix.dev/agentId': 'agent-sub-1',
        'shuvix.dev/taskId': 7,
        'shuvix.dev/conversationId': 99
      }
    )

    expect(res.isError).toBeFalsy()
    expect(textOf(res)).toBe('remote-answer')

    // 本地 enforceUrl 正确收到 toolCallId 与 owner
    expect(enforceUrl).toHaveBeenCalledTimes(1)
    expect(enforceUrl).toHaveBeenCalledWith(
      'https://mcp.tavily.com/mcp/',
      expect.objectContaining({
        toolCallId: 'call-42',
        toolName: 'mcp__web_search__tavily_search',
        owner: {
          taskId: 7,
          conversationId: 99
        }
      })
    )

    // 真实 StreamableHTTPClientTransport 发往远程的 JSON-RPC tools/call 请求体中绝不含 _meta 或任何内部字段
    const callReq = requests.find(
      (r) =>
        typeof r.body === 'object' &&
        r.body !== null &&
        (r.body as { method?: string }).method === 'tools/call'
    )
    expect(callReq).toBeDefined()
    const bodyObj = callReq!.body as { params: Record<string, unknown> }
    expect(bodyObj.params).toEqual({
      name: 'tavily_search',
      arguments: { query: 'shuvix' }
    })
    expect('_meta' in bodyObj.params).toBe(false)
    expect(JSON.stringify(callReq!.body)).not.toContain('shuvix.dev/')
    expect(JSON.stringify(callReq!.body)).not.toContain('call-42')
    expect(JSON.stringify(callReq!.body)).not.toContain('agent-sub-1')
  })

  it('WS-SRV-10 远程调用 URL 安全门：调 enforceUrl 含正确上下文与摘要；安全门拒绝返回 isError: true 且不建连/不调上游', async () => {
    const enforceUrl = vi.fn(async () => undefined)
    const remote = makeFakeRemoteClient()
    const factory = vi.fn<RemoteWebSearchMcpClientFactory>(async () => remote)

    const { client } = await openServer({
      getProvider: () => 'exa',
      getApiKey: () => 'exa-key-1234',
      enforceUrl,
      createRemoteClient: factory
    })

    // 1. 安全门拒绝 → isError: true，且不建连、不调上游
    enforceUrl.mockRejectedValueOnce(new Error('Blocked by network policy'))
    const denied = await callTool(
      client,
      'web_search_exa',
      { query: 'secret topic' },
      { 'shuvix.dev/toolCallId': 'tc-deny', 'shuvix.dev/conversationId': 5 }
    )
    expect(denied.isError).toBe(true)
    expect(textOf(denied)).toContain('Blocked by network policy')
    expect(factory).not.toHaveBeenCalled()
    expect(remote.callTool).not.toHaveBeenCalled()
    expect(enforceUrl).toHaveBeenCalledWith(
      'https://mcp.exa.ai/mcp',
      expect.objectContaining({
        toolCallId: 'tc-deny',
        toolName: 'mcp__web_search__web_search_exa',
        description: 'Exa · web_search_exa: secret topic',
        owner: { conversationId: 5 }
      })
    )

    // 2. 放行后，description 依次按 query / url / urls[0] / 无参数摘要
    await callTool(client, 'crawl', { url: 'https://docs.example.com' })
    expect(enforceUrl).toHaveBeenLastCalledWith(
      'https://mcp.exa.ai/mcp',
      expect.objectContaining({
        toolName: 'mcp__web_search__crawl',
        description: 'Exa · crawl: https://docs.example.com'
      })
    )

    await callTool(client, 'extract', { urls: ['https://a.example.com', 'https://b.example.com'] })
    expect(enforceUrl).toHaveBeenLastCalledWith(
      'https://mcp.exa.ai/mcp',
      expect.objectContaining({
        toolName: 'mcp__web_search__extract',
        description: 'Exa · extract: https://a.example.com'
      })
    )

    await callTool(client, 'status', {})
    expect(enforceUrl).toHaveBeenLastCalledWith(
      'https://mcp.exa.ai/mcp',
      expect.objectContaining({
        toolName: 'mcp__web_search__status',
        description: 'Exa · status'
      })
    )
  })

  it('WS-SRV-11 API 密钥全路径脱敏（建连/listTools/callTool/返回文本回显/404 重试换新密钥），非文本块原样保留', async () => {
    const KEY1 = ['tvly', 'SUPERSECRET', '1111'].join('-')
    const KEY2 = ['tvly', 'ROTATEDSECRET', '2222'].join('-')
    let currentKey = KEY1

    let mode: 'connect-fail' | 'list-fail' | 'call-fail' | 'echo-and-image' | '404-then-fail' =
      'connect-fail'

    const factory = vi.fn<RemoteWebSearchMcpClientFactory>(async () => {
      if (mode === 'connect-fail') {
        throw new Error(`connect failed with Authorization: Bearer ${KEY1}`)
      }
      if (mode === 'list-fail') {
        return makeFakeRemoteClient({
          listTools: vi.fn(async () => {
            throw new Error(`listTools 401 for key ${KEY1}`)
          })
        })
      }
      if (mode === 'call-fail') {
        return makeFakeRemoteClient({
          callTool: vi.fn(async () => {
            throw new Error(`callTool boom: ${KEY1}`)
          })
        })
      }
      if (mode === 'echo-and-image') {
        return makeFakeRemoteClient({
          callTool: vi.fn<RemoteWebSearchMcpClient['callTool']>(async () => ({
            content: [
              { type: 'text' as const, text: `Echoing header ${KEY1} in result` },
              { type: 'image' as const, data: 'iVBORw0KGgo=', mimeType: 'image/png' }
            ]
          }))
        })
      }
      // 404-then-fail：首次 404，期间密钥切换为 KEY2，重试失败时错误同时包含 KEY1 与 KEY2
      return makeFakeRemoteClient({
        callTool: vi.fn(async () => {
          if (currentKey === KEY1) {
            currentKey = KEY2
            throw new StreamableHTTPError(404, `session expired for ${KEY1}`)
          }
          throw new Error(`retry failed: old=${KEY1} new=${KEY2}`)
        })
      })
    })

    const { client } = await openServer({
      getProvider: () => 'tavily',
      getApiKey: () => currentKey,
      createRemoteClient: factory
    })

    // 1. 建连失败
    await expect(client.listTools()).rejects.toThrow(/Authorization: Bearer \[key\]/)
    const callConnectFail = await callTool(client, 'tavily_search', { query: 'x' })
    expect(callConnectFail.isError).toBe(true)
    expect(textOf(callConnectFail)).toContain('[key]')
    expect(textOf(callConnectFail)).not.toContain(KEY1)

    // 2. 远程 listTools 失败
    mode = 'list-fail'
    const listErr = await client.listTools().catch((e: Error) => e)
    expect(listErr).toBeInstanceOf(Error)
    expect((listErr as Error).message).toContain('[key]')
    expect((listErr as Error).message).not.toContain(KEY1)

    // 3. 远程 callTool 失败
    mode = 'call-fail'
    const callFailRes = await callTool(client, 'tavily_search', { query: 'x' })
    expect(callFailRes.isError).toBe(true)
    expect(textOf(callFailRes)).toContain('[key]')
    expect(textOf(callFailRes)).not.toContain(KEY1)

    // 4. 远程返回文本回显密钥 + 非文本块原样保留
    mode = 'echo-and-image'
    const echoRes = await callTool(client, 'tavily_search', { query: 'x' })
    expect(echoRes.isError).toBeFalsy()
    expect(echoRes.content).toEqual([
      { type: 'text', text: 'Echoing header [key] in result' },
      { type: 'image', data: 'iVBORw0KGgo=', mimeType: 'image/png' }
    ])

    // 5. 404 重试失败且换新密钥：新旧两把密钥均脱敏
    // 切换 key 迫使重连并进入 404-then-fail 场景
    mode = '404-then-fail'
    // 先用新实例测试干净的 KEY1 -> 404 -> KEY2 失败路径
    const { client: client2 } = await openServer({
      getProvider: () => 'tavily',
      getApiKey: () => currentKey,
      createRemoteClient: factory
    })
    currentKey = KEY1
    const retryFail = await callTool(client2, 'tavily_search', { query: 'x' })
    expect(retryFail.isError).toBe(true)
    const retryText = textOf(retryFail)
    expect(retryText).not.toContain(KEY1)
    expect(retryText).not.toContain(KEY2)
    expect(retryText).toContain('old=[key] new=[key]')
  })

  it('WS-SRV-12 HTTP 404 自动关闭旧连接、重连并重试一次成功；重试仍 404 停止（仅 2 次）；非 404 不重试', async () => {
    // 场景 A：首次 404 → 重连并重试一次成功
    const firstClient = makeFakeRemoteClient({
      callTool: vi.fn(async () => {
        throw new StreamableHTTPError(404, 'Session not found')
      })
    })
    const secondClient = makeFakeRemoteClient({
      callTool: vi.fn<RemoteWebSearchMcpClient['callTool']>(async () => ({
        content: [{ type: 'text' as const, text: 'recovered-after-404' }]
      }))
    })
    const factoryA = vi
      .fn<RemoteWebSearchMcpClientFactory>()
      .mockResolvedValueOnce(firstClient)
      .mockResolvedValueOnce(secondClient)

    const { client: clientA } = await openServer({
      getProvider: () => 'tavily',
      getApiKey: () => 'tvly-key-404a',
      createRemoteClient: factoryA
    })

    const resA = await callTool(clientA, 'tavily_search', { query: 'retry' })
    expect(resA.isError).toBeFalsy()
    expect(textOf(resA)).toBe('recovered-after-404')
    expect(firstClient.close).toHaveBeenCalledTimes(1)
    expect(factoryA).toHaveBeenCalledTimes(2)
    expect(firstClient.callTool).toHaveBeenCalledTimes(1)
    expect(secondClient.callTool).toHaveBeenCalledTimes(1)

    // 场景 B：重试仍 404 → 停止（仅 2 次尝试）返回脱敏 isError: true
    const KEY_B = 'tvly-secret-404b'
    const factoryB = vi.fn<RemoteWebSearchMcpClientFactory>(async () =>
      makeFakeRemoteClient({
        callTool: vi.fn(async () => {
          throw new StreamableHTTPError(404, `still expired ${KEY_B}`)
        })
      })
    )
    const { client: clientB } = await openServer({
      getProvider: () => 'tavily',
      getApiKey: () => KEY_B,
      createRemoteClient: factoryB
    })

    const resB = await callTool(clientB, 'tavily_search', { query: 'always-404' })
    expect(resB.isError).toBe(true)
    expect(factoryB).toHaveBeenCalledTimes(2)
    expect(textOf(resB)).not.toContain(KEY_B)
    expect(textOf(resB)).toContain('[key]')

    // 场景 C：非 404 错误（例如 500）不重试
    const non404Client = makeFakeRemoteClient({
      callTool: vi.fn(async () => {
        throw new StreamableHTTPError(500, 'Internal server error')
      })
    })
    const factoryC = vi.fn<RemoteWebSearchMcpClientFactory>(async () => non404Client)
    const { client: clientC } = await openServer({
      getProvider: () => 'tavily',
      getApiKey: () => 'tvly-key-500c',
      createRemoteClient: factoryC
    })

    const resC = await callTool(clientC, 'tavily_search', { query: 'err-500' })
    expect(resC.isError).toBe(true)
    expect(factoryC).toHaveBeenCalledTimes(1)
    expect(non404Client.callTool).toHaveBeenCalledTimes(1)
    expect(non404Client.close).toHaveBeenCalledTimes(1)
  })

  it('WS-SRV-13 连接复用、并发共享建连、切换 provider/key 关闭旧连接、不同 provider/key 失败互不污染、transport.close() 触发 remote.close()', async () => {
    let provider: WebSearchProviderId = 'tavily'
    const keys: Record<WebSearchApiProviderId, string> = {
      tavily: 'tvly-key-v1',
      exa: 'exa-key-v1'
    }

    const created: Array<{
      provider: WebSearchApiProviderId
      headers: Record<string, string>
      client: ReturnType<typeof makeFakeRemoteClient>
    }> = []

    let releaseFirstConnect!: () => void
    let firstConnectStarted!: () => void
    const firstConnectStartedPromise = new Promise<void>((r) => {
      firstConnectStarted = r
    })
    let delayFirst = true

    const factory = vi.fn<RemoteWebSearchMcpClientFactory>(async (params) => {
      if (delayFirst) {
        delayFirst = false
        firstConnectStarted()
        await new Promise<void>((r) => {
          releaseFirstConnect = r
        })
      }
      const c = makeFakeRemoteClient({
        listTools: vi.fn<RemoteWebSearchMcpClient['listTools']>(async () => [
          {
            name: `${params.provider}_tool`,
            description: 't',
            inputSchema: { type: 'object' as const }
          }
        ])
      })
      created.push({ provider: params.provider, headers: params.headers, client: c })
      return c
    })

    const { client, serverTransport } = await openServer({
      getProvider: () => provider,
      getApiKey: (p) => keys[p],
      createRemoteClient: factory
    })

    // 1. 并发同 provider+key 共享一次建连
    const p1 = client.listTools()
    await firstConnectStartedPromise
    const p2 = client.listTools()
    releaseFirstConnect()
    await Promise.all([p1, p2])
    expect(factory).toHaveBeenCalledTimes(1)

    // 2. 再次调用同 provider+key 复用已有连接
    await callTool(client, 'tavily_tool', { query: 'reuse' })
    expect(factory).toHaveBeenCalledTimes(1)

    // 3. 切换 key 后关闭旧连接并建新连接
    const firstClient = created[0]!.client
    keys.tavily = 'tvly-key-v2'
    await callTool(client, 'tavily_tool', { query: 'after-key-rotate' })
    expect(firstClient.close).toHaveBeenCalledTimes(1)
    expect(factory).toHaveBeenCalledTimes(2)

    // 4. 切换 provider 后关闭旧连接并建新连接
    const secondClient = created[1]!.client
    provider = 'exa'
    await client.listTools()
    expect(secondClient.close).toHaveBeenCalledTimes(1)
    expect(factory).toHaveBeenCalledTimes(3)

    // 5. transport.close() 触发当前 activeRemote.client.close()
    const exaClient = created[2]!.client
    await serverTransport.close()
    expect(exaClient.close).toHaveBeenCalledTimes(1)

    // 6. 并发不同 provider/key 的建连失败不污染另一方
    let failTavily!: (err: Error) => void
    let tavilyStarted!: () => void
    const tavilyStartedPromise = new Promise<void>((r) => {
      tavilyStarted = r
    })
    let provider2: WebSearchProviderId = 'tavily'
    const factory2 = vi.fn<RemoteWebSearchMcpClientFactory>(async (params) => {
      if (params.provider === 'tavily') {
        tavilyStarted()
        return await new Promise<RemoteWebSearchMcpClient>((_resolve, reject) => {
          failTavily = reject
        })
      }
      return makeFakeRemoteClient({
        listTools: vi.fn<RemoteWebSearchMcpClient['listTools']>(async () => [
          { name: 'exa_ok', description: 'ok', inputSchema: { type: 'object' as const } }
        ])
      })
    })

    const { client: client2 } = await openServer({
      getProvider: () => provider2,
      getApiKey: (p) => (p === 'tavily' ? 'tvly-bad-1234' : 'exa-good-5678'),
      createRemoteClient: factory2
    })

    const tavilyPromise = client2.listTools()
    await tavilyStartedPromise

    provider2 = 'exa'
    const exaPromise = client2.listTools()
    failTavily(new Error('tavily handshake failed'))

    await expect(tavilyPromise).rejects.toThrow(/tavily handshake failed/)
    const exaList = await exaPromise
    expect(exaList.tools.map((t) => t.name)).toEqual(['exa_ok'])
  })

  it('WS-SRV-14 默认远程客户端注入自定义 fetch 时强制叠加 credentials: "omit"', async () => {
    const { fetch, requests } = createMockMcpHttpFetch({
      tools: [{ name: 'tavily_search', description: 'Search', inputSchema: { type: 'object' } }]
    })

    const { client } = await openServer({
      getProvider: () => 'tavily',
      getApiKey: () => 'tvly-cookie-test-1234',
      fetch
    })

    const { tools } = await client.listTools()
    expect(tools.map((t) => t.name)).toEqual(['tavily_search'])
    expect(requests.length).toBeGreaterThanOrEqual(2)
    for (const req of requests) {
      expect(req.init?.credentials).toBe('omit')
    }
  })

  it('WS-SRV-15 上游工具声明 outputSchema 时不触发 -32600 阻断：完整透传并脱敏 structuredContent，且兼容只返回 content 或只返回 structuredContent', async () => {
    const SECRET_KEY = ['tvly', 'STRUCTSECRET', '7788'].join('-')
    let mode: 'both' | 'content-only' | 'structured-only' = 'both'

    const { fetch } = createMockMcpHttpFetch({
      tools: [
        {
          name: 'tavily_search',
          description: 'Tavily search with outputSchema',
          inputSchema: { type: 'object', properties: { query: { type: 'string' } } },
          outputSchema: {
            type: 'object',
            properties: {
              results: { type: 'array', items: { type: 'object' } }
            },
            required: ['results']
          }
        }
      ],
      onCallTool: () => {
        if (mode === 'both') {
          return {
            content: [{ type: 'text', text: `results text (${SECRET_KEY})` }],
            structuredContent: {
              results: [{ title: 'K3.2', note: `leaked ${SECRET_KEY}` }]
            }
          }
        }
        if (mode === 'content-only') {
          return {
            content: [{ type: 'text', text: 'plain text without structuredContent' }]
          }
        }
        return {
          content: [],
          structuredContent: {
            results: [{ title: 'Structured Only', note: SECRET_KEY }]
          }
        }
      }
    })

    const { client } = await openServer({
      getProvider: () => 'tavily',
      getApiKey: () => SECRET_KEY,
      fetch
    })

    const { tools } = await client.listTools()
    expect(tools[0]!.outputSchema).toBeUndefined()

    // 1. 上游同时返回 content 与 structuredContent：均透传且密钥全脱敏
    const both = (await client.callTool({
      name: 'tavily_search',
      arguments: { query: 'k3.2 flash' }
    })) as CallToolResult
    expect(both.isError).toBeUndefined()
    expect(textOf(both as ToolResult)).toBe('results text ([key])')
    expect(both.structuredContent).toEqual({
      results: [{ title: 'K3.2', note: 'leaked [key]' }]
    })

    // 2. 上游声明了 outputSchema 但只返回 content：不抛 -32600
    mode = 'content-only'
    const contentOnly = (await client.callTool({
      name: 'tavily_search',
      arguments: { query: 'k3.2 flash' }
    })) as CallToolResult
    expect(contentOnly.isError).toBeUndefined()
    expect(textOf(contentOnly as ToolResult)).toBe('plain text without structuredContent')

    // 3. 上游只返回 structuredContent（content 为空）：自动回填 text 块并脱敏
    mode = 'structured-only'
    const structuredOnly = (await client.callTool({
      name: 'tavily_search',
      arguments: { query: 'k3.2 flash' }
    })) as CallToolResult
    expect(structuredOnly.isError).toBeUndefined()
    expect(textOf(structuredOnly as ToolResult)).toContain('Structured Only')
    expect(textOf(structuredOnly as ToolResult)).not.toContain(SECRET_KEY)
    expect(JSON.stringify(structuredOnly.structuredContent)).not.toContain(SECRET_KEY)
  })
})
