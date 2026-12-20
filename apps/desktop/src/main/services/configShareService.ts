import { isReservedMcpServerName } from '@shuvix/chat-protocol/widgetServers'
import { app } from 'electron'
import { v7 as uuidv7 } from 'uuid'
import { providerService } from './providerService'
import { mcpDao } from '../dao/mcpDao'
import { mcpService } from './mcpService'
import { createLogger } from '../logger'
import {
  type ConfigSharePayload,
  type ExportedMcpServer,
  type ExportedProvider,
  type ExportOptions,
  type ExportSnapshot,
  type ImportPlan,
  type ImportResult,
  type ImportSelection
} from '@shuvix/chat-protocol/types/configShare'
import {
  builtinNothingToImport,
  encodeConfigSharePayload,
  parseConfigSharePayload,
  planConfigImport
} from '@shuvix/chat-protocol/configShareCore'
import type { McpServer } from '../dao/types'

const log = createLogger('ConfigShare')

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

/**
 * 配置分享服务 — 导出/导入 Provider + MCP 配置为可粘贴的字符串
 */
class ConfigShareService {
  /** 构建 Dialog 渲染用的"已开启候选集" */
  buildExportSnapshot(): ExportSnapshot {
    const enabledProviders = providerService.listEnabled()
    const providers = enabledProviders.map((p) => {
      const enabledModels = providerService.listEnabledModels(p.id)
      return {
        name: p.name,
        displayName: p.displayName || p.name,
        isBuiltin: p.isBuiltin === 1,
        models: enabledModels.map((m) => ({ modelId: m.modelId }))
      }
    })
    // 内置能力服务器（inproc：ssh / browser）没有任何可迁移的配置 —— 每个安装自己种 —— 不进导出候选
    const mcpServers = mcpDao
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
    for (const provider of providerService.listEnabled()) {
      const sel = providerSelections.get(provider.name)
      if (!sel) continue

      const allModels = providerService.listEnabledModels(provider.id)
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
    for (const server of mcpDao.findEnabled()) {
      // 与导出候选同一条规则：内置能力服务器（inproc）没有可迁移的配置
      if (server.type === 'inproc') continue
      const sel = mcpSelections.get(server.name)
      if (!sel) continue

      const envObj = safeJsonParse<Record<string, string>>(server.env, {})
      const headersObj = safeJsonParse<Record<string, string>>(server.headers, {})
      const sensitiveStripped = !sel.includeSensitive
      const isBuiltin = server.isBuiltin === 1

      if (isBuiltin) {
        // 内置 server 只导出 env（结构字段由接收端的同名内置项提供）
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
      exportedAt: new Date().toISOString(),
      appVersion: app.getVersion(),
      providers: exportedProviders.length > 0 ? exportedProviders : undefined,
      mcpServers: exportedMcpServers.length > 0 ? exportedMcpServers : undefined
    }

    return encodeConfigSharePayload(payload)
  }

  /** 解码并校验 payload，失败抛带可读 message 的 Error（复用共享内核） */
  parseImportPayload(encoded: string): ConfigSharePayload {
    return parseConfigSharePayload(encoded)
  }

  /** 预计算每项将执行的动作（复用共享判定，注入本端 DAO 查询） */
  planImport(payload: ConfigSharePayload): ImportPlan {
    const providerByName = new Map(providerService.listAll().map((p) => [p.name, p]))
    return planConfigImport(payload, {
      findProvider: (name) => {
        const p = providerByName.get(name)
        return p ? { isBuiltin: p.isBuiltin === 1 } : undefined
      },
      findMcp: (name) => {
        // 留给组件的名字导入时会被拒（applyMcpServer）：预览按「跳过」说，和结果一致
        if (isReservedMcpServerName(name.trim())) return { isBuiltin: true, inproc: true }
        const s = mcpDao.findByName(name)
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

    const providerResults = await providerService.importProviderConfigs(
      payload.providers ?? [],
      providerNameSet,
      modelKeySet
    )
    for (const result of providerResults) {
      if (!result.ok) {
        log.error(`import provider "${result.name}" failed: ${result.error ?? 'unknown error'}`)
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
        log.error(`import mcp "${exported.name}" failed: ${msg}`)
        mcpResults.push({ name: exported.name, ok: false, error: msg })
      }
    }

    return { providers: providerResults, mcpServers: mcpResults }
  }

  private async applyMcpServer(exported: ExportedMcpServer): Promise<void> {
    // 这个前缀留给组件（工具卡片只凭前缀认组件），导入不能绕过添加时的同一条检查
    if (isReservedMcpServerName(exported.name.trim())) {
      throw new Error(`"${exported.name}": names starting with "widget-" are kept for widgets`)
    }
    const existing = mcpDao.findByName(exported.name)

    // 0. 本端同名项是进程内的内置能力服务器（ssh / browser）→ 没有可导入的配置；启停是本机的
    //    选择，不能被导入顺手打开（预览里是 skipBuiltin）
    if (existing?.isBuiltin === 1 && existing.type === 'inproc') {
      throw new Error(builtinNothingToImport(exported.name))
    }

    // 1. 导出端标记为内置但本端不存在对应内置 → 跳过，避免以内置 payload 的残缺字段污染本端
    if (exported.isBuiltin && existing?.isBuiltin !== 1) {
      throw new Error(
        `Built-in "${exported.name}" is not available on this install — skipped to avoid corrupting config`
      )
    }

    // 2. 本端是内置 → 仅合并 env（只接受有值的 key，空值不覆盖已有 key），保留 url/command 等结构字段
    if (existing?.isBuiltin === 1) {
      const existingEnv = safeJsonParse<Record<string, string>>(existing.env, {})
      const merged: Record<string, string> = { ...existingEnv }
      const incomingEnv = exported.env ?? {}
      for (const [k, v] of Object.entries(incomingEnv)) {
        if (typeof v === 'string' && v.trim().length > 0) merged[k] = v
      }
      // 断开旧连接即可：新配置等哪条会话用到它时自然连上（惰性启动）
      await mcpService.disconnect(existing.id)
      mcpDao.update(existing.id, {
        env: JSON.stringify(merged),
        isEnabled: 1
      })
      return
    }

    // 3. 非内置：create / overwrite（原有行为）
    const now = Date.now()
    const record: McpServer = {
      id: existing?.id ?? uuidv7(),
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
      await mcpService.disconnect(existing.id)
      mcpDao.update(existing.id, {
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
      mcpDao.insert(record)
    }
  }
}

export const configShareService = new ConfigShareService()
