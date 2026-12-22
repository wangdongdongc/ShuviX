/**
 * iOS MCP Runtime — wires `@shuvix/agent-runtime`'s shared `McpManager` over `@shuvix/app-storage`'s
 * `AsyncMcpServerStore` (`shuvix.db.mcp_servers` on native, `InMemoryMcpServerDao` on preview).
 *
 * Supports remote Streamable HTTP and legacy HTTP+SSE transports natively in WKWebView (`fetch` /
 * `EventSource`). Local `stdio` subprocesses are honestly rejected as desktop-only.
 */
import { Capacitor } from '@capacitor/core'
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import type { ToolRegistration } from '@earendil-works/pi-durable'
import {
  BuiltinMcpRegistry,
  McpManager,
  mcpNamespaceDescription,
  resolveCodemodeMcpCallers,
  type BuiltinMcpFactory,
  type BuiltinMcpScope,
  type McpToolDeclaration
} from '@shuvix/agent-runtime'
import {
  AsyncMcpServerSqliteDao,
  InMemoryMcpServerDao,
  type AsyncMcpServerStore,
  type McpServerUpdateFields
} from '@shuvix/app-storage'
import type { McpServer, McpServerInfo, McpToolInfo } from '@shuvix/chat-protocol/types/mcp'
import { openIosAppDatabase } from './iosAppDatabase'

function parseHeaders(json: string): Record<string, string> {
  try {
    const parsed: unknown = JSON.parse(json || '{}')
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, string>
    }
  } catch {
    // ignore malformed headers JSON
  }
  return {}
}

export class IosMcpRuntime {
  private readonly cache = new Map<string, McpServer>()
  private readonly builtinRegistry = new BuiltinMcpRegistry<BuiltinMcpScope>()
  readonly manager: McpManager

  constructor(private readonly store: AsyncMcpServerStore) {
    this.manager = new McpManager({
      store: {
        findById: (id) => this.cache.get(id),
        findEnabled: () =>
          [...this.cache.values()]
            .filter((s) => s.isEnabled === 1)
            .sort((a, b) => a.createdAt - b.createdAt),
        findAll: () => [...this.cache.values()].sort((a, b) => a.createdAt - b.createdAt),
        updateCachedTools: (id, toolsJson) => {
          const row = this.cache.get(id)
          if (row) row.cachedTools = toolsJson
          if (!id.startsWith('builtin-')) {
            void this.store.updateCachedTools(id, toolsJson).catch(() => undefined)
          }
        },
        rememberTransport: (id, transport) => {
          if (!id.startsWith('builtin-')) {
            void this.store.update(id, { metadata: { transport } }).catch(() => undefined)
          }
        }
      },
      createTransport: (server, scope, opts) => {
        if (server.type === 'inproc') {
          if (!scope) {
            throw new Error(`Builtin MCP server "${server.name}" requires session scope`)
          }
          return this.builtinRegistry.createClientTransport(server.name, scope)
        }
        if (server.type !== 'http') {
          throw new Error(
            `MCP transport "${server.type}" requires a local process and is only supported on desktop`
          )
        }
        const headers = parseHeaders(server.headers)
        const url = new URL(server.url)
        return opts?.sse
          ? new SSEClientTransport(url, { requestInit: { headers } })
          : new StreamableHTTPClientTransport(url, { requestInit: { headers } })
      },
      legacySse: true
    })
  }

  /** 注册进程内内置能力服务器（如 `ssh`），若缓存尚无同名内置行则补种一条虚拟内置行 */
  registerBuiltin(name: string, factory: BuiltinMcpFactory<BuiltinMcpScope>): void {
    this.builtinRegistry.register(name, factory)
    const exists = [...this.cache.values()].some((r) => r.name === name && r.isBuiltin === 1)
    if (!exists) {
      const now = Date.now()
      this.cache.set(`builtin-${name}`, {
        id: `builtin-${name}`,
        name,
        type: 'inproc',
        command: '',
        args: '[]',
        env: '{}',
        url: '',
        headers: '{}',
        isEnabled: 1,
        isBuiltin: 1,
        cachedTools: '[]',
        metadata: '{}',
        createdAt: now,
        updatedAt: now
      })
    }
  }

  async closeSession(sessionId: string): Promise<void> {
    await this.manager.closeSession(sessionId).catch(() => undefined)
  }

  async initialize(): Promise<void> {
    this.cache.clear()
    for (const row of await this.store.findAll()) {
      this.cache.set(row.id, row)
    }
  }

  listInfo(): McpServerInfo[] {
    return [...this.cache.values()]
      .sort((a, b) => a.createdAt - b.createdAt)
      .map((row) => ({
        ...row,
        status: this.manager.getStatus(row.id),
        error: this.manager.getError(row.id),
        toolCount: this.manager.getServerToolInfos(row.id).length
      }))
  }

  findById(id: string): McpServer | undefined {
    return this.cache.get(id)
  }

  findByName(name: string): McpServer | undefined {
    return [...this.cache.values()].find((r) => r.name === name)
  }

  async insert(server: McpServer): Promise<void> {
    await this.store.insert(server)
    this.cache.set(server.id, { ...server })
  }

  async update(id: string, fields: McpServerUpdateFields): Promise<void> {
    await this.store.update(id, fields)
    const refreshed = await this.store.findById(id)
    if (refreshed) this.cache.set(id, refreshed)
  }

  async deleteById(id: string): Promise<void> {
    await this.manager.disconnect(id).catch(() => undefined)
    this.manager.retireServer(id)
    await this.store.deleteById(id)
    this.cache.delete(id)
  }

  async connect(id: string): Promise<{ success: boolean; error?: string }> {
    try {
      await this.manager.connect(id)
      return { success: true }
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : String(error)
      }
    }
  }

  async disconnect(id: string): Promise<{ success: boolean }> {
    await this.manager.disconnect(id).catch(() => undefined)
    return { success: true }
  }

  getTools(id: string): McpToolInfo[] {
    return this.manager.getServerToolInfos(id)
  }

  async resolveServersForOverlay(
    enabledTools: readonly string[],
    mcpCallers?: ToolRegistration['callers'],
    sessionId?: string,
    codemodeActive?: boolean
  ): Promise<
    {
      readonly server: string
      readonly description?: string
      readonly declarations: readonly McpToolDeclaration[]
      readonly tools: readonly ToolRegistration[]
    }[]
  > {
    const serverNames = new Set<string>()
    const specificTools = new Set<string>()
    for (const item of enabledTools) {
      if (item.startsWith('mcp:')) {
        serverNames.add(item.slice(4))
      } else if (item.startsWith('mcp__')) {
        const rest = item.slice(5)
        const sep = rest.indexOf('__')
        if (sep > 0) {
          serverNames.add(rest.slice(0, sep))
          specificTools.add(item)
        }
      }
    }
    if (serverNames.size === 0) return []
    const out: {
      readonly server: string
      readonly description?: string
      readonly declarations: readonly McpToolDeclaration[]
      readonly tools: readonly ToolRegistration[]
    }[] = []
    for (const serverName of serverNames) {
      const scope = sessionId ? { sessionId } : undefined
      const res = await this.manager
        .ensureServerByName(serverName, scope)
        .catch(() => ({ ok: false as const }))
      if (!res.ok) continue
      const regs = this.manager.getRegistrationsByServerName(serverName, sessionId)
      const allDecls = this.manager.declarationsOf(serverName, sessionId)
      const declByName = new Map<string, McpToolDeclaration>()
      for (const d of allDecls) {
        declByName.set(d.name, d)
        const prefixed = `mcp__${serverName}__${d.name}`
        if (!d.name.startsWith(`mcp__${serverName}__`)) {
          declByName.set(prefixed, d)
        }
      }
      const wantAll = enabledTools.includes(`mcp:${serverName}`)
      const effectiveCallers = resolveCodemodeMcpCallers(serverName, {
        codemodeActive,
        mcpCallers
      })
      const tools: ToolRegistration[] = []
      const declarations: McpToolDeclaration[] = []
      for (const reg of regs) {
        if (!wantAll && !specificTools.has(reg.name)) continue
        const base = reg as unknown as ToolRegistration
        tools.push(effectiveCallers === undefined ? base : { ...base, callers: effectiveCallers })
        const decl = declByName.get(reg.name)
        if (decl) declarations.push(decl)
      }
      if (tools.length > 0) {
        const description = mcpNamespaceDescription(serverName)
        out.push({
          server: serverName,
          ...(description ? { description } : {}),
          declarations,
          tools
        })
      }
    }
    return out
  }

  async resolveToolsForOverlay(enabledTools: readonly string[]): Promise<ToolRegistration[]> {
    const servers = await this.resolveServersForOverlay(enabledTools)
    return servers.flatMap((s) => [...s.tools])
  }
}

export async function createIosMcpRuntime(): Promise<IosMcpRuntime> {
  const store: AsyncMcpServerStore = Capacitor.isNativePlatform()
    ? new AsyncMcpServerSqliteDao(await openIosAppDatabase())
    : new InMemoryMcpServerDao()
  const runtime = new IosMcpRuntime(store)
  await runtime.initialize()
  return runtime
}
