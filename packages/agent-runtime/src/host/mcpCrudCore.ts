/**
 * `McpCrudCore` —— MCP 服务器增删改查校验与编排核心（桌面与移动宿主单一真源）。
 *
 * 统一约束：
 * - 名称去首尾空白、不能为空、禁止含 `__`（防止伪造工具前缀）、禁止 `widget-*` 保留前缀
 * - 名称不可重名（按宿主提供的 `findByName` 判定）
 * - 工作目录 `cwd` 可选校验必须为绝对路径
 * - 内置服务器（`isBuiltin === 1`）禁止删除，更新时仅允许修改 `env` / `headers` / `isEnabled`
 * - 外部服务器变更 `url` 或 `type` 时自动清除记忆的 `metadata.transport`
 * - 更新与删除后均先 `disconnect` 释放旧连接
 */
import { v7 as uuidv7 } from 'uuid'
import { isReservedMcpServerName } from '@shuvix/chat-protocol/widgetServers'
import type {
  McpServer,
  McpServerAddParams,
  McpServerInfo,
  McpServerUpdateParams,
  McpServerStatus
} from '@shuvix/chat-protocol/types/mcp'

export interface McpCrudMetadataPatch {
  cwd?: string
  transport?: 'streamable-http' | 'sse' | undefined
  [key: string]: unknown
}

export interface McpCrudUpdateFields {
  name?: string
  type?: 'stdio' | 'http' | 'inproc'
  command?: string
  args?: string
  env?: string
  url?: string
  headers?: string
  isEnabled?: number
  metadata?: McpCrudMetadataPatch
}

export interface McpCrudExistingRow {
  readonly name?: string
  readonly type?: 'stdio' | 'http' | 'inproc'
  readonly url?: string
  readonly isBuiltin: number
}

export interface McpCrudPorts {
  listAll: () => readonly McpServer[]
  findById: (id: string) => McpCrudExistingRow | undefined
  findByName: (name: string) => McpServer | undefined
  getStatus: (id: string) => McpServerStatus
  getError: (id: string) => string | undefined
  insert: (server: McpServer) => Promise<void> | void
  update: (id: string, fields: McpCrudUpdateFields) => Promise<void> | void
  deleteById: (id: string) => Promise<void> | void
  disconnect: (id: string) => Promise<void> | void
  /** 可选：校验 `cwd` 必须为绝对路径（桌面传 `node:path.isAbsolute`；省略则仅做 trim） */
  isAbsolutePath?: (p: string) => boolean
  /** 允许添加/更新的传输类型白名单；省略默认 `['stdio', 'http']` */
  allowedTransports?: readonly string[]
  createId?: () => string
  now?: () => number
}

const DEFAULT_ALLOWED_TRANSPORTS: readonly string[] = ['stdio', 'http']

export class McpCrudCore {
  constructor(private readonly ports: McpCrudPorts) {}

  listInfo(): McpServerInfo[] {
    return this.ports.listAll().map((s) => {
      let toolCount = 0
      try {
        const parsed: unknown = JSON.parse(s.cachedTools || '[]')
        toolCount = Array.isArray(parsed) ? parsed.length : 0
      } catch {
        toolCount = 0
      }
      return {
        ...s,
        status: this.ports.getStatus(s.id),
        error: this.ports.getError(s.id),
        toolCount
      }
    })
  }

  private validateName(name: string, selfId?: string): string | undefined {
    const trimmed = name.trim()
    if (!trimmed) return 'An MCP server needs a name'
    if (trimmed.includes('__')) return 'An MCP server name cannot contain "__"'
    if (isReservedMcpServerName(trimmed)) {
      return 'Names starting with "widget-" are kept for widgets'
    }
    const existing = this.ports.findByName(trimmed)
    if (existing && existing.id !== selfId) {
      return `An MCP server named "${trimmed}" already exists`
    }
    return undefined
  }

  private validateCwd(raw: string): { cwd: string } | { error: string } {
    const cwd = raw.trim()
    if (cwd && this.ports.isAbsolutePath && !this.ports.isAbsolutePath(cwd)) {
      return { error: `The working directory must be an absolute path, got "${cwd}"` }
    }
    return { cwd }
  }

  private isAllowedTransport(type: string): boolean {
    const allowed = this.ports.allowedTransports ?? DEFAULT_ALLOWED_TRANSPORTS
    return allowed.includes(type)
  }

  async add(
    params: McpServerAddParams,
    meta?: { addedBy?: { sessionId: string; at?: number } }
  ): Promise<{ success: true; id: string } | { success: false; error: string }> {
    if (!this.isAllowedTransport(params.type)) {
      return {
        success: false,
        error: `Unsupported MCP transport "${params.type}"`
      }
    }
    const problem = this.validateName(params.name)
    if (problem) return { success: false, error: problem }

    const dir = this.validateCwd(params.cwd ?? '')
    if ('error' in dir) return { success: false, error: dir.error }

    const now = this.ports.now ? this.ports.now() : Date.now()
    const id = this.ports.createId ? this.ports.createId() : uuidv7()
    const server: McpServer = {
      id,
      name: params.name.trim(),
      type: params.type,
      command: params.command ?? '',
      args: JSON.stringify(params.args ?? []),
      env: JSON.stringify(params.env ?? {}),
      url: params.url ?? '',
      headers: JSON.stringify(params.headers ?? {}),
      metadata: JSON.stringify({
        ...(dir.cwd ? { cwd: dir.cwd } : {}),
        ...(meta?.addedBy
          ? { addedBy: { sessionId: meta.addedBy.sessionId, at: meta.addedBy.at ?? now } }
          : {})
      }),
      isEnabled: 1,
      isBuiltin: 0,
      cachedTools: '[]',
      createdAt: now,
      updatedAt: now
    }
    await this.ports.insert(server)
    return { success: true, id }
  }

  async update(
    params: McpServerUpdateParams,
    opts?: { requireExisting?: boolean }
  ): Promise<{ success: true } | { success: false; error: string }> {
    const existing = this.ports.findById(params.id)
    if (opts?.requireExisting && !existing) {
      return { success: false, error: 'MCP server not found' }
    }
    const isBuiltin = existing?.isBuiltin === 1

    const fields: McpCrudUpdateFields = {}
    const metadata: McpCrudMetadataPatch = {}
    if (!isBuiltin) {
      if (params.type !== undefined && !this.isAllowedTransport(params.type)) {
        return { success: false, error: `Unsupported MCP transport "${params.type}"` }
      }
      if (params.name !== undefined) {
        const problem = this.validateName(params.name, params.id)
        if (problem) return { success: false, error: problem }
        fields.name = params.name.trim()
      }
      if (params.cwd !== undefined) {
        const dir = this.validateCwd(params.cwd)
        if ('error' in dir) return { success: false, error: dir.error }
        metadata.cwd = dir.cwd || undefined
      }
      if (params.type !== undefined) fields.type = params.type
      if (params.command !== undefined) fields.command = params.command
      if (params.args !== undefined) fields.args = JSON.stringify(params.args)
      if (params.url !== undefined) fields.url = params.url
      const moved =
        (params.url !== undefined && params.url !== existing?.url) ||
        (params.type !== undefined && params.type !== existing?.type)
      if (moved) metadata.transport = undefined
    }
    if (params.env !== undefined) fields.env = JSON.stringify(params.env)
    if (params.headers !== undefined) fields.headers = JSON.stringify(params.headers)
    if (params.isEnabled !== undefined) fields.isEnabled = params.isEnabled ? 1 : 0
    if (Object.keys(metadata).length > 0) fields.metadata = metadata

    await this.ports.update(params.id, fields)
    await this.ports.disconnect(params.id)
    return { success: true }
  }

  async delete(id: string): Promise<{ success: true } | { success: false; error: string }> {
    const existing = this.ports.findById(id)
    if (existing?.isBuiltin === 1) {
      return {
        success: false,
        error: `Built-in MCP server "${existing.name}" cannot be deleted`
      }
    }
    await this.ports.disconnect(id)
    await this.ports.deleteById(id)
    return { success: true }
  }
}
