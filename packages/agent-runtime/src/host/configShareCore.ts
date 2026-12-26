/**
 * `ConfigShareCore` —— 配置分享导出/导入编排核心（桌面与 iOS 单一真源）。
 *
 * 编码/解码/导入计划纯函数复用 `@shuvix/chat-protocol/configShareCore`；本核心统一处理：
 * - 导出候选快照（已开启 Provider + 模型 + 非 `inproc` 已开启 MCP）
 * - 按勾选打包（内置 MCP 仅导出 env，可选剥离敏感值）
 * - 导入预计算（含保留 `widget-*` 前缀与 `inproc` 内置跳过判定）
 * - 导入应用（委托 `ProviderService.importProviderConfigs` + MCP 内置合并 env / 外部新建或覆盖）
 */
import { v7 as uuidv7 } from 'uuid'
import { isReservedMcpServerName } from '@shuvix/chat-protocol/widgetServers'
import {
  builtinNothingToImport,
  encodeConfigSharePayload,
  parseConfigSharePayload,
  planConfigImport
} from '@shuvix/chat-protocol/configShareCore'
import type {
  ConfigSharePayload,
  ExportedMcpServer,
  ExportedProvider,
  ExportOptions,
  ExportSnapshot,
  ImportPlan,
  ImportResult,
  ImportSelection
} from '@shuvix/chat-protocol/types/configShare'
import type { McpServer } from '@shuvix/chat-protocol/types/mcp'
import type { ApiProtocol } from '@shuvix/chat-protocol/types/provider'

export interface ConfigShareProviderRow {
  readonly id: string
  readonly name: string
  readonly displayName: string
  readonly apiProtocol: ApiProtocol
  readonly baseUrl: string
  readonly apiKey: string
  readonly metadata: string
  readonly isBuiltin: number
}

export interface ConfigShareModelRow {
  readonly modelId: string
  readonly capabilities: string
}

export interface ConfigShareMcpUpdatePatch {
  name?: string
  type?: 'stdio' | 'http' | 'inproc'
  command?: string
  args?: string
  env?: string
  url?: string
  headers?: string
  isEnabled?: number
}

export interface ConfigSharePorts {
  appVersion: () => string
  providers: {
    listAll: () => readonly ConfigShareProviderRow[]
    listEnabled: () => readonly ConfigShareProviderRow[]
    listEnabledModels: (providerId: string) => readonly ConfigShareModelRow[]
    importProviderConfigs: (
      exportedProviders: ExportedProvider[],
      providerNames: Set<string>,
      modelKeys: Set<string>
    ) => Promise<ImportResult['providers']>
  }
  mcp: {
    findEnabled: () => readonly McpServer[]
    findByName: (name: string) => McpServer | undefined
    insert: (server: McpServer) => Promise<void> | void
    update: (id: string, patch: ConfigShareMcpUpdatePatch) => Promise<void> | void
    disconnect: (id: string) => Promise<void> | void
  }
  createId?: () => string
  now?: () => number
  onError?: (message: string) => void
}

function safeJsonParse<T>(text: string | undefined | null, fallback: T): T {
  if (!text) return fallback
  try {
    return JSON.parse(text) as T
  } catch {
    return fallback
  }
}

function stripRecordValues<V>(record: Record<string, V>): Record<string, string> {
  const out: Record<string, string> = {}
  for (const key of Object.keys(record)) out[key] = ''
  return out
}

export class ConfigShareCore {
  constructor(private readonly ports: ConfigSharePorts) {}

  /** 构建 Dialog 渲染用的"已开启候选集" */
  buildExportSnapshot(): ExportSnapshot {
    const enabledProviders = this.ports.providers.listEnabled()
    const providers = enabledProviders.map((p) => {
      const enabledModels = this.ports.providers.listEnabledModels(p.id)
      return {
        name: p.name,
        displayName: p.displayName || p.name,
        isBuiltin: p.isBuiltin === 1,
        models: enabledModels.map((m) => ({ modelId: m.modelId }))
      }
    })
    const mcpServers = this.ports.mcp
      .findEnabled()
      .filter((s) => s.type !== 'inproc')
      .map((s) => ({
        name: s.name,
        type: s.type as 'stdio' | 'http',
        isBuiltin: s.isBuiltin === 1
      }))
    return { providers, mcpServers }
  }

  /** 按用户勾选构建并编码 payload */
  buildExportPayload(options: ExportOptions): string {
    const providerSelections = new Map(options.providers.map((p) => [p.name, p]))
    const mcpSelections = new Map(options.mcpServers.map((s) => [s.name, s]))

    const exportedProviders: ExportedProvider[] = []
    for (const provider of this.ports.providers.listEnabled()) {
      const sel = providerSelections.get(provider.name)
      if (!sel) continue

      const allModels = this.ports.providers.listEnabledModels(provider.id)
      const modelIdSet = new Set(sel.modelIds)
      const pickedModels = allModels
        .filter((m) => modelIdSet.has(m.modelId))
        .map((m) => ({
          modelId: m.modelId,
          capabilities: safeJsonParse<Record<string, unknown> | null>(m.capabilities, null)
        }))

      exportedProviders.push({
        name: provider.name,
        displayName: provider.displayName,
        apiProtocol: provider.apiProtocol,
        baseUrl: provider.baseUrl || null,
        apiKey: sel.includeApiKey && provider.apiKey ? provider.apiKey : null,
        metadata: safeJsonParse<Record<string, unknown> | null>(provider.metadata, null),
        isBuiltin: provider.isBuiltin === 1,
        models: pickedModels
      })
    }

    const exportedMcpServers: ExportedMcpServer[] = []
    for (const server of this.ports.mcp.findEnabled()) {
      if (server.type === 'inproc') continue
      const sel = mcpSelections.get(server.name)
      if (!sel) continue

      const envObj = safeJsonParse<Record<string, string>>(server.env, {})
      const headersObj = safeJsonParse<Record<string, string>>(server.headers, {})
      const sensitiveStripped = !sel.includeSensitive
      const isBuiltin = server.isBuiltin === 1

      if (isBuiltin) {
        exportedMcpServers.push({
          name: server.name,
          type: server.type as 'stdio' | 'http',
          command: null,
          args: null,
          env: sensitiveStripped ? stripRecordValues(envObj) : envObj,
          url: null,
          headers: null,
          metadata: null,
          sensitiveStripped,
          isBuiltin: true
        })
      } else {
        exportedMcpServers.push({
          name: server.name,
          type: server.type as 'stdio' | 'http',
          command: server.command || null,
          args: safeJsonParse<string[]>(server.args, []),
          env: sensitiveStripped ? stripRecordValues(envObj) : envObj,
          url: server.url || null,
          headers: sensitiveStripped ? stripRecordValues(headersObj) : headersObj,
          metadata: safeJsonParse<Record<string, unknown> | null>(server.metadata, null),
          sensitiveStripped,
          isBuiltin: false
        })
      }
    }

    const payload: ConfigSharePayload = {
      version: 1,
      exportedAt: new Date(this.ports.now ? this.ports.now() : Date.now()).toISOString(),
      appVersion: this.ports.appVersion(),
      providers: exportedProviders.length > 0 ? exportedProviders : undefined,
      mcpServers: exportedMcpServers.length > 0 ? exportedMcpServers : undefined
    }

    return encodeConfigSharePayload(payload)
  }

  /** 解码并校验 payload，失败抛带可读 message 的 Error */
  parseImportPayload(encoded: string): ConfigSharePayload {
    return parseConfigSharePayload(encoded)
  }

  /** 预计算每项将执行的动作 */
  planImport(payload: ConfigSharePayload): ImportPlan {
    const providerByName = new Map(this.ports.providers.listAll().map((p) => [p.name, p]))
    return planConfigImport(payload, {
      findProvider: (name) => {
        const p = providerByName.get(name)
        return p ? { isBuiltin: p.isBuiltin === 1 } : undefined
      },
      findMcp: (name) => {
        if (isReservedMcpServerName(name.trim())) return { isBuiltin: true, inproc: true }
        const s = this.ports.mcp.findByName(name)
        return s ? { isBuiltin: s.isBuiltin === 1, inproc: s.type === 'inproc' } : undefined
      }
    })
  }

  /** 按用户勾选执行导入，逐项收集成败 */
  async applyImportPayload(
    payload: ConfigSharePayload,
    selection: ImportSelection
  ): Promise<ImportResult> {
    const providerNameSet = new Set(selection.providerNames)
    const modelKeySet = new Set(selection.modelKeys)
    const mcpNameSet = new Set(selection.mcpNames)

    const providerResults = await this.ports.providers.importProviderConfigs(
      payload.providers ?? [],
      providerNameSet,
      modelKeySet
    )
    for (const result of providerResults) {
      if (!result.ok) {
        this.ports.onError?.(
          `import provider "${result.name}" failed: ${result.error ?? 'unknown error'}`
        )
      }
    }

    const mcpResults: ImportResult['mcpServers'] = []
    for (const exported of payload.mcpServers ?? []) {
      if (!mcpNameSet.has(exported.name)) continue
      try {
        await this.applyMcpServer(exported)
        mcpResults.push({ name: exported.name, ok: true })
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        this.ports.onError?.(`import mcp "${exported.name}" failed: ${msg}`)
        mcpResults.push({ name: exported.name, ok: false, error: msg })
      }
    }

    return { providers: providerResults, mcpServers: mcpResults }
  }

  private async applyMcpServer(exported: ExportedMcpServer): Promise<void> {
    if (isReservedMcpServerName(exported.name.trim())) {
      throw new Error(`"${exported.name}": names starting with "widget-" are kept for widgets`)
    }
    const existing = this.ports.mcp.findByName(exported.name)

    if (existing?.isBuiltin === 1 && existing.type === 'inproc') {
      throw new Error(builtinNothingToImport(exported.name))
    }

    if (exported.isBuiltin && existing?.isBuiltin !== 1) {
      throw new Error(
        `Built-in "${exported.name}" is not available on this install — skipped to avoid corrupting config`
      )
    }

    if (existing?.isBuiltin === 1) {
      const existingEnv = safeJsonParse<Record<string, string>>(existing.env, {})
      const merged: Record<string, string> = { ...existingEnv }
      const incomingEnv = exported.env ?? {}
      for (const [k, v] of Object.entries(incomingEnv)) {
        if (typeof v === 'string' && v.trim().length > 0) merged[k] = v
      }
      await this.ports.mcp.disconnect(existing.id)
      await this.ports.mcp.update(existing.id, {
        env: JSON.stringify(merged),
        isEnabled: 1
      })
      return
    }

    const now = this.ports.now ? this.ports.now() : Date.now()
    const record: McpServer = {
      id: existing?.id ?? (this.ports.createId ? this.ports.createId() : uuidv7()),
      name: exported.name,
      type: exported.type,
      command: exported.command ?? '',
      args: JSON.stringify(exported.args ?? []),
      env: JSON.stringify(exported.env ?? {}),
      url: exported.url ?? '',
      headers: JSON.stringify(exported.headers ?? {}),
      metadata: JSON.stringify(exported.metadata ?? {}),
      isEnabled: 1,
      isBuiltin: 0,
      cachedTools: '[]',
      createdAt: existing?.createdAt ?? now,
      updatedAt: now
    }

    if (existing) {
      await this.ports.mcp.disconnect(existing.id)
      await this.ports.mcp.update(existing.id, {
        name: record.name,
        type: record.type,
        command: record.command,
        args: record.args,
        env: record.env,
        url: record.url,
        headers: record.headers,
        isEnabled: 1
      })
    } else {
      await this.ports.mcp.insert(record)
    }
  }
}
