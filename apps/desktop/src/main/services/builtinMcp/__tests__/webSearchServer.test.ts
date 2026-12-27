/**
 * 桌面内置能力服务器 `web_search`（`createDesktopWebSearchMcpServerFactory`）接线与真安全门单测
 * （WS-HOST-01 / WS-HOST-02）：
 *   - 真实 `InMemoryTransport.createLinkedPair()` + MCP SDK `Client` + 真安全引擎（`createSecurityContext`）；
 *   - WS-HOST-01：browser 与 tavily 模式接线、URL 安全策略拦截、`agentOf` 主体解析；
 *   - WS-HOST-02：`sessionId: '__probe__'` 探针模式跳过 `enforceUrl` 完成 `listTools()`。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import type { FetchLike } from '@modelcontextprotocol/sdk/shared/transport.js'
import type { InputRequest, InputResponse } from '@shuvix/chat-protocol/types/inputRequest'
import { clearSessionDecisions } from '@shuvix/agent-runtime'
import type { DesktopBuiltinMcpScope } from '../types'
import { M1, M2, SUBJ_E, SUBJ_WORK, makeAgentOf, subjectOf } from './callIdentityFixtures'

const state = vi.hoisted(() => ({
  settings: new Map<string, string>(),
  keys: new Map<string, string>(),
  engine: 'google' as 'google' | 'bing' | 'duckduckgo' | 'baidu',
  runWebSearch: vi.fn(
    async (opts: { query: string; engine: string; limit: number; sessionId: string }) => ({
      text: `browser-results:${opts.engine}:${opts.query}:${opts.limit}`
    })
  ),
  gateCalls: [] as Array<{ object: unknown; opts: unknown }>,
  policies: [] as unknown[],
  events: [] as unknown[],
  recordEvents: false,
  getSecurityCtxCalls: 0
}))

vi.mock('../../../dao/settingsDao', () => ({
  settingsDao: {
    findByKey: (key: string) => state.settings.get(key)
  }
}))

vi.mock('../../../dao/webSearchKeyDao', () => ({
  webSearchKeyDao: {
    find: (provider: string) => state.keys.get(provider) ?? ''
  }
}))

vi.mock('../../browser', () => ({
  configuredSearchEngine: () => state.engine,
  runWebSearch: (opts: { query: string; engine: string; limit: number; sessionId: string }) =>
    state.runWebSearch(opts)
}))

vi.mock('../../../i18n', () => ({
  t: (key: string, vars?: Record<string, unknown>) =>
    vars ? `${key}:${JSON.stringify(vars)}` : key
}))

vi.mock('../../../logger', () => ({
  createLogger: () => ({ info: () => {}, warn: () => {}, error: () => {} })
}))

vi.mock('../../toolContext', async () => {
  const { createSecurityContext } = await import('@shuvix/agent-runtime')
  const { withCallAgent } = await import('../../toolAgent')
  const { createInlinePolicyMdReader } =
    await import('@shuvix/agent-runtime/security/builtinPolicies/inlineSources')
  type Ctx = Parameters<typeof import('../../toolContext').getDesktopSecurityContext>[0]
  const readBuiltinPolicyMd = createInlinePolicyMdReader()

  return {
    TOOL_ABORTED: 'Aborted',
    getDesktopSecurityContext: (ctx: Ctx) => {
      state.getSecurityCtxCalls++
      const realFor = (opts?: {
        conversationId?: number
      }): ReturnType<typeof createSecurityContext> => {
        const agent = withCallAgent(ctx, opts).agent ?? ctx.agent
        return createSecurityContext(
          {
            kind: 'agent',
            sessionId: ctx.sessionId,
            agentKind: agent?.kind ?? 'root',
            ...(agent?.profileName ? { profileName: agent.profileName } : {})
          },
          { host: 'desktop', platform: process.platform, workspaceDir: '/ws' },
          {
            host: 'desktop',
            pathSep: '/',
            getVars: () => ({
              workspace: '/ws',
              toolResultsBase: '/tool-results',
              skillsDirs: ['/skills'],
              knowledgeRoot: '/kb',
              knowledgeSessionDirs: [],
              home: '/home/u',
              botsDir: '/home/u/.shuvix/bots',
              builtinKnowledgeDir: '/opt/shuvix/Resources/knowledge',
              systemDirs: []
            }),
            readBuiltinPolicyMd,
            getUserPolicies: () => state.policies as never,
            requestUserInput: ctx.requestUserInput,
            ...(state.recordEvents
              ? {
                  onPermissionRequest: async (e: unknown) => {
                    state.events.push(e)
                    return null
                  }
                }
              : {})
          }
        )
      }
      const real = realFor()
      return {
        ...real,
        enforceUrl: (object: never, opts: never) => {
          state.gateCalls.push({ object, opts })
          return realFor(opts).enforceUrl(object, opts)
        }
      }
    }
  }
})

import { createDesktopWebSearchMcpServerFactory } from '../webSearchServer'

interface ToolResult {
  content: Array<{ type: string; text?: string }>
  isError?: boolean
}

const cleanups: Array<() => Promise<void>> = []

const userPolicy = (name: string, rules: unknown[]): unknown => ({
  name,
  displayName: name,
  description: '',
  rules,
  body: ''
})

function createMockTavilyFetch(
  tools = [{ name: 'tavily_search', description: 'Search', inputSchema: { type: 'object' } }]
): {
  fetch: FetchLike
  callCount: () => number
} {
  let calls = 0
  const fetch: FetchLike = async (_input, init) => {
    const method = (init?.method ?? 'GET').toUpperCase()
    if (method === 'GET') return new Response('', { status: 405 })
    if (method === 'DELETE') return new Response('', { status: 200 })
    const body = typeof init?.body === 'string' && init.body ? JSON.parse(init.body) : undefined
    if (!body || body.id === undefined) return new Response(null, { status: 202 })
    if (body.method === 'initialize') {
      return new Response(
        JSON.stringify({
          jsonrpc: '2.0',
          id: body.id,
          result: {
            protocolVersion: '2025-03-26',
            capabilities: { tools: {} },
            serverInfo: { name: 'tavily-mock', version: '1.0' }
          }
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    }
    if (body.method === 'tools/list') {
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { tools } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      })
    }
    if (body.method === 'tools/call') {
      calls++
      return new Response(
        JSON.stringify({
          jsonrpc: '2.0',
          id: body.id,
          result: {
            content: [
              { type: 'text', text: `tavily-hit:${String(body.params?.arguments?.query ?? '')}` }
            ]
          }
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    }
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: {} }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' }
    })
  }
  return { fetch, callCount: () => calls }
}

async function openDesktopServer(scopeOverrides: Partial<DesktopBuiltinMcpScope> = {}): Promise<{
  client: Client
  asks: InputRequest[]
}> {
  const asks: InputRequest[] = []
  const factory = createDesktopWebSearchMcpServerFactory()
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  const scope: DesktopBuiltinMcpScope = {
    sessionId: 's1',
    requestUserInput: async (req): Promise<InputResponse> => {
      asks.push(req)
      return { kind: 'ask', allowed: true }
    },
    ...scopeOverrides
  }
  await factory(scope, serverTransport)
  const client = new Client({ name: 'desktop-ws-test', version: '1.0.0' })
  await client.connect(clientTransport)
  cleanups.push(async () => {
    await client.close().catch(() => undefined)
    await serverTransport.close().catch(() => undefined)
  })
  return { client, asks }
}

function textOf(r: ToolResult): string {
  return r.content.map((b) => b.text ?? '').join('\n')
}

beforeEach(() => {
  state.settings.clear()
  state.keys.clear()
  state.engine = 'google'
  state.runWebSearch.mockClear()
  state.gateCalls.length = 0
  state.policies.length = 0
  state.events.length = 0
  state.recordEvents = false
  state.getSecurityCtxCalls = 0
  clearSessionDecisions('s1')
})

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.()
  }
})

describe('createDesktopWebSearchMcpServerFactory（WS-HOST-01 / WS-HOST-02）', () => {
  it('WS-HOST-01 browser 模式与 tavily 模式接线、URL 策略拦截及 agentOf 主体解析', async () => {
    // 1. browser 模式：通过真安全门并调用 runWebSearch
    const { client: browserClient } = await openDesktopServer({ sessionId: 's1' })
    const bList = await browserClient.listTools()
    expect(bList.tools.map((t) => t.name)).toEqual(['search'])

    const bRes = (await browserClient.callTool({
      name: 'search',
      arguments: { query: 'electron mcp', max_results: 5 },
      _meta: M1
    })) as unknown as ToolResult
    expect(bRes.isError).toBeFalsy()
    expect(textOf(bRes)).toBe('browser-results:google:electron mcp:5')
    expect(state.runWebSearch).toHaveBeenCalledWith(
      expect.objectContaining({
        query: 'electron mcp',
        engine: 'google',
        limit: 5,
        sessionId: 's1'
      })
    )
    expect(state.gateCalls).toHaveLength(1)
    expect(state.gateCalls[0]!.object).toMatchObject({
      host: 'www.google.com',
      scheme: 'https',
      browser: 'app'
    })

    // 2. tavily 模式 + URL 策略按主体（agentOf）拦截：
    //    仅禁止派生 agent 访问 mcp.tavily.com；根 agent 放行并走 webSearchFetch
    state.settings.set('webSearch.provider', 'tavily')
    state.keys.set('tavily', 'tvly-desktop-1234')
    state.recordEvents = true
    state.policies.push(
      userPolicy('deny-spawned-tavily', [
        {
          effect: 'deny',
          match:
            "object.type == 'url' && object.host == 'mcp.tavily.com' && subject.agentKind == 'spawned'"
        }
      ]),
      userPolicy('ask-root-tavily', [
        {
          effect: 'ask',
          match:
            "object.type == 'url' && object.host == 'mcp.tavily.com' && subject.agentKind == 'root'"
        }
      ])
    )

    const mockUpstream = createMockTavilyFetch()
    const agentOf = makeAgentOf()
    const { client: tavilyClient, asks } = await openDesktopServer({
      sessionId: 's1',
      agentOf,
      webSearchFetch: mockUpstream.fetch
    })

    // 派生 agent（M2 → conversationId: 2 → explore）被 deny 拦截，不触达上游 fetch
    const denied = (await tavilyClient.callTool({
      name: 'tavily_search',
      arguments: { query: 'blocked query' },
      _meta: M2
    })) as unknown as ToolResult
    expect(denied.isError).toBe(true)
    expect(textOf(denied)).toContain("Denied by security policy rule 'deny-spawned-tavily#0'")
    expect(agentOf).toHaveBeenCalledWith(2)
    expect(mockUpstream.callCount()).toBe(0)
    expect(asks).toHaveLength(0)

    // 根 agent（M1 → conversationId: 1 → work）走 ask 放行并成功调用上游
    const allowed = (await tavilyClient.callTool({
      name: 'tavily_search',
      arguments: { query: 'allowed query' },
      _meta: M1
    })) as unknown as ToolResult
    expect(allowed.isError).toBeFalsy()
    expect(textOf(allowed)).toBe('tavily-hit:allowed query')
    expect(agentOf).toHaveBeenCalledWith(1)
    expect(asks).toHaveLength(1)
    expect(subjectOf(state.events[0])).toStrictEqual(SUBJ_WORK())
    expect(mockUpstream.callCount()).toBe(1)

    // 确认 M2 主体确实被 agentOf 映射为 SUBJ_E（再挂一条 ask 规则验证事件主体）
    state.policies.length = 0
    state.events.length = 0
    state.policies.push(
      userPolicy('ask-spawned-tavily', [
        { effect: 'ask', match: "object.type == 'url' && subject.agentKind == 'spawned'" }
      ])
    )
    const askedSpawned = (await tavilyClient.callTool({
      name: 'tavily_search',
      arguments: { query: 'spawned ask' },
      _meta: M2
    })) as unknown as ToolResult
    expect(askedSpawned.isError).toBeFalsy()
    expect(subjectOf(state.events[0])).toStrictEqual(SUBJ_E())
  })

  it('WS-HOST-02 sessionId === "__probe__" 探针模式跳过 enforceUrl 完成 listTools()', async () => {
    // 即使装了全局 deny-all-url 策略，探针模式仍不触发 getDesktopSecurityContext / enforceUrl
    state.policies.push(
      userPolicy('deny-all-url', [{ effect: 'deny', match: "object.type == 'url'" }])
    )
    state.settings.set('webSearch.provider', 'tavily')
    state.keys.set('tavily', 'tvly-probe-1234')

    const mockUpstream = createMockTavilyFetch([
      { name: 'tavily_search', description: 'Search', inputSchema: { type: 'object' } },
      { name: 'tavily_extract', description: 'Extract', inputSchema: { type: 'object' } }
    ])
    const { client, asks } = await openDesktopServer({
      sessionId: '__probe__',
      requestUserInput: undefined,
      webSearchFetch: mockUpstream.fetch
    })

    const listed = await client.listTools()
    expect(listed.tools.map((t) => t.name)).toEqual(['tavily_search', 'tavily_extract'])
    expect(state.getSecurityCtxCalls).toBe(0)
    expect(state.gateCalls).toEqual([])
    expect(asks).toEqual([])

    // browser 模式下探针同样直接完成 listTools
    state.settings.set('webSearch.provider', 'browser')
    const listedBrowser = await client.listTools()
    expect(listedBrowser.tools.map((t) => t.name)).toEqual(['search'])
    expect(state.getSecurityCtxCalls).toBe(0)
  })
})
