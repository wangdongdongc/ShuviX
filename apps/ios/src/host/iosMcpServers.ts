/**
 * iOS MCP Runtime — wires `@shuvix/agent-runtime`'s shared `McpManager` over `@shuvix/app-storage`'s
 * `AsyncMcpServerStore` (`shuvix.db.mcp_servers` on native, `InMemoryMcpServerDao` on preview).
 *
 * External MCP servers (`stdio` and `http`) execute inside the runtime environment's `shuvix-execd`
 * with on-demand config delivery; `inproc` builtins (such as `ssh`) stay in-process.
 */
import { Capacitor } from '@capacitor/core'
import type { ToolRegistration } from '@earendil-works/pi-durable'
import {
  BuiltinMcpRegistry,
  McpManager,
  mcpNamespaceDescription,
  resolveCodemodeMcpCallers,
  WEB_SEARCH_MCP_SERVER_NAME,
  type BuiltinMcpFactory,
  type BuiltinMcpScope,
  type ExecMcpClientPort,
  type McpToolDeclaration
} from '@shuvix/agent-runtime'
import {
  AsyncMcpServerSqliteDao,
  InMemoryMcpServerDao,
  mergeMcpMetadataJson,
  type AsyncMcpServerStore,
  type McpServerUpdateFields
} from '@shuvix/app-storage'
import type { McpServer, McpServerInfo, McpToolInfo } from '@shuvix/chat-protocol/types/mcp'
import { optedOutTools } from '@shuvix/chat-protocol/toolSelection'
import { iosUnkernelExecDriver } from '../runtime/iosUnkernelExecDriver'
import { openIosAppDatabase } from './iosAppDatabase'

export interface IosMcpRuntimeOptions {
  /** 可选自定义 `shuvix-execd` 客户端工厂（单测注入用）；缺省走 `iosUnkernelExecDriver.ensureClient()` */
  getExecClient?: () => Promise<ExecMcpClientPort>
}

export class IosMcpRuntime {
  private readonly cache = new Map<string, McpServer>()
  private readonly virtualBuiltinIds = new Set<string>()
  private readonly builtinRegistry = new BuiltinMcpRegistry<BuiltinMcpScope>()
  readonly manager: McpManager

  constructor(
    private readonly store: AsyncMcpServerStore,
    options: IosMcpRuntimeOptions = {}
  ) {
    const getExecClient = options.getExecClient ?? (() => iosUnkernelExecDriver.ensureClient())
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
          if (!this.virtualBuiltinIds.has(id)) {
            void this.store.updateCachedTools(id, toolsJson).catch(() => undefined)
          }
        },
        rememberTransport: (id, transport) => {
          const row = this.cache.get(id)
          if (row) {
            row.metadata = mergeMcpMetadataJson(row.metadata, { transport })
          }
          if (!this.virtualBuiltinIds.has(id)) {
            void this.store.update(id, { metadata: { transport } }).catch(() => undefined)
          }
        }
      },
      createTransport: (server, scope) => {
        if (server.type === 'inproc') {
          if (!scope && server.name !== WEB_SEARCH_MCP_SERVER_NAME) {
            throw new Error(`Builtin MCP server "${server.name}" requires session scope`)
          }
          return this.builtinRegistry.createClientTransport(
            server.name,
            scope ?? { sessionId: '__probe__' }
          )
        }
        throw new Error(`Unexpected direct transport creation for external MCP "${server.name}"`)
      },
      getExecClient: () => getExecClient()
    })
  }

  /** 注册进程内内置能力服务器（如 `ssh` / `web_search`），若缓存尚无同名内置行则补种一条虚拟内置行 */
  registerBuiltin(name: string, factory: BuiltinMcpFactory<BuiltinMcpScope>): void {
    this.builtinRegistry.register(name, factory)
    const exists = [...this.cache.values()].some((r) => r.name === name && r.isBuiltin === 1)
    if (!exists) {
      const now = Date.now()
      const id = `builtin-${name}`
      this.virtualBuiltinIds.add(id)
      this.cache.set(id, {
        id,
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

  /** 断开指定内置服务器的所有连接并清空旧工具缓存（如切换 web_search 服务商或更新密钥后） */
  async resetBuiltin(name: string): Promise<void> {
    const row = [...this.cache.values()].find((r) => r.name === name && r.isBuiltin === 1)
    if (!row) return
    await this.manager.disconnect(row.id).catch(() => undefined)
    row.cachedTools = '[]'
    if (!this.virtualBuiltinIds.has(row.id)) {
      await this.store.updateCachedTools(row.id, '[]').catch(() => undefined)
    }
  }

  async closeSession(sessionId: string): Promise<void> {
    await this.manager.closeSession(sessionId).catch(() => undefined)
  }

  async initialize(): Promise<void> {
    this.cache.clear()
    this.virtualBuiltinIds.clear()
    for (const row of await this.store.findAll()) {
      this.cache.set(row.id, row)
    }
  }

  listInfo(): McpServerInfo[] {
    return [...this.cache.values()]
      .sort((a, b) => a.createdAt - b.createdAt)
      .map((row) => {
        // 工具数优先取 cachedTools（上次连上时发现的），避免惰性未连接时一直显示 0
        let toolCount = 0
        try {
          const parsed: unknown = JSON.parse(row.cachedTools || '[]')
          toolCount = Array.isArray(parsed) ? parsed.length : 0
        } catch {
          toolCount = 0
        }
        return {
          ...row,
          status: this.manager.getStatus(row.id),
          error: this.manager.getError(row.id),
          toolCount
        }
      })
  }

  getAllToolInfos(): McpToolInfo[] {
    return this.manager.getAllToolInfos()
  }

  findById(id: string): McpServer | undefined {
    return this.cache.get(id)
  }

  findEnabled(): McpServer[] {
    return [...this.cache.values()]
      .filter((s) => s.isEnabled === 1)
      .sort((a, b) => a.createdAt - b.createdAt)
  }

  findByName(name: string): McpServer | undefined {
    const lower = name.toLowerCase()
    return [...this.cache.values()].find((r) => r.name.toLowerCase() === lower)
  }

  async insert(server: McpServer): Promise<void> {
    await this.store.insert(server)
    this.cache.set(server.id, { ...server })
  }

  async update(id: string, fields: McpServerUpdateFields): Promise<void> {
    if (this.virtualBuiltinIds.has(id)) {
      const existing = this.cache.get(id)
      if (existing) {
        this.cache.set(id, {
          ...existing,
          ...(fields.env !== undefined ? { env: fields.env } : {}),
          ...(fields.headers !== undefined ? { headers: fields.headers } : {}),
          ...(fields.isEnabled !== undefined ? { isEnabled: fields.isEnabled } : {}),
          updatedAt: Date.now()
        })
      }
      await this.manager.disconnect(id).catch(() => undefined)
      return
    }
    await this.store.update(id, fields)
    const refreshed = await this.store.findById(id)
    if (refreshed) this.cache.set(id, refreshed)
    await this.manager.disconnect(id).catch(() => undefined)
  }

  async deleteById(id: string): Promise<void> {
    await this.manager.disconnect(id).catch(() => undefined)
    this.manager.retireServer(id)
    await this.store.deleteById(id)
    this.cache.delete(id)
  }

  async connect(id: string): Promise<{ success: boolean; error?: string }> {
    try {
      const row = this.cache.get(id)
      const isWebSearchProbe = row?.type === 'inproc' && row.name === WEB_SEARCH_MCP_SERVER_NAME
      const res = isWebSearchProbe
        ? await this.manager.connect(id, { sessionId: '__probe__' })
        : await this.manager.connect(id)
      if (isWebSearchProbe) {
        await this.manager.disconnect(id, '__probe__').catch(() => undefined)
      }
      if (!res.ok) {
        return {
          success: false,
          error: res.error ?? this.manager.getError(id) ?? 'Failed to connect MCP server'
        }
      }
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
    const optedOut = optedOutTools(enabledTools)
    for (const item of enabledTools) {
      if (item.startsWith('mcp:')) {
        if (!optedOut.has(item)) serverNames.add(item.slice(4))
      } else if (item.startsWith('mcp__')) {
        const rest = item.slice(5)
        const sep = rest.indexOf('__')
        if (sep > 0) {
          const srv = rest.slice(0, sep)
          if (!optedOut.has(`mcp:${srv}`)) {
            serverNames.add(srv)
            specificTools.add(item)
          }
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
        codemodeActive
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

export async function createIosMcpRuntime(
  options: IosMcpRuntimeOptions = {}
): Promise<IosMcpRuntime> {
  const store: AsyncMcpServerStore = Capacitor.isNativePlatform()
    ? new AsyncMcpServerSqliteDao(await openIosAppDatabase())
    : new InMemoryMcpServerDao()
  const runtime = new IosMcpRuntime(store, options)
  await runtime.initialize()
  return runtime
}
