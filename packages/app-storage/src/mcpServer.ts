/**
 * Shared MCP Server persistence (`mcp_servers`).
 *
 * Shares SQL, metadata-merge semantics, and unreadable-ciphertext preservation across
 * desktop (`McpDao`) and iOS (`iosMcpServers`).
 */
import type { SqliteDatabase, SqliteValue } from '@earendil-works/chord/sqlite'
import { parseMcpServerMetadata, type McpServer } from '@shuvix/chat-protocol/types/mcp'

export type McpMetadataPatch = Record<string, unknown>

export interface McpSecretCodec {
  encrypt(plaintext: string): string
  decryptOrEmpty(stored: string): string
  isEncrypted(stored: string): boolean
}

export interface SyncMcpServerSqlite {
  query<T>(sql: string, params?: readonly unknown[]): T[]
  run(sql: string, params?: readonly unknown[]): { changes: number }
}

const EMPTY_JSON = '{}'

export function mergeMcpMetadataJson(stored: string | undefined, patch: McpMetadataPatch): string {
  const next: Record<string, unknown> = { ...parseMcpServerMetadata(stored) }
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) delete next[key]
    else next[key] = value
  }
  return JSON.stringify(next)
}

export const MCP_SERVER_SQL = {
  findAll: 'SELECT * FROM mcp_servers ORDER BY createdAt ASC',
  findEnabled: 'SELECT * FROM mcp_servers WHERE isEnabled = 1 ORDER BY createdAt ASC',
  findById: 'SELECT * FROM mcp_servers WHERE id = ?',
  findByName: 'SELECT * FROM mcp_servers WHERE name = ?',
  insert: `INSERT INTO mcp_servers (id, name, type, command, args, env, url, headers, metadata, isEnabled, cachedTools, createdAt, updatedAt)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  storedMetadata: 'SELECT metadata FROM mcp_servers WHERE id = ?',
  updateMetadata: 'UPDATE mcp_servers SET metadata = ? WHERE id = ?',
  updateCachedTools: 'UPDATE mcp_servers SET cachedTools = ? WHERE id = ?',
  deleteById: 'DELETE FROM mcp_servers WHERE id = ? AND isBuiltin = 0'
} as const

function sealSecret(codec: McpSecretCodec, json: string): string {
  return json === EMPTY_JSON ? json : codec.encrypt(json)
}

function openSecret(codec: McpSecretCodec, stored: string): string {
  return codec.decryptOrEmpty(stored) || EMPTY_JSON
}

function openRow<T extends Partial<Pick<McpServer, 'env' | 'headers'>>>(
  codec: McpSecretCodec,
  row: T
): T {
  return {
    ...row,
    ...(row.env !== undefined ? { env: openSecret(codec, row.env) } : {}),
    ...(row.headers !== undefined ? { headers: openSecret(codec, row.headers) } : {})
  }
}

export type McpServerUpdateFields = Partial<
  Pick<McpServer, 'name' | 'type' | 'command' | 'args' | 'env' | 'url' | 'headers' | 'isEnabled'>
> & { metadata?: McpMetadataPatch }

/** Synchronous SQLite DAO for desktop (`better-sqlite3` / `node:sqlite`). */
export class McpServerSqliteDao {
  constructor(
    private readonly db: SyncMcpServerSqlite,
    private readonly codec: McpSecretCodec
  ) {}

  findAll(): McpServer[] {
    return this.db.query<McpServer>(MCP_SERVER_SQL.findAll).map((r) => openRow(this.codec, r))
  }

  findEnabled(): McpServer[] {
    return this.db.query<McpServer>(MCP_SERVER_SQL.findEnabled).map((r) => openRow(this.codec, r))
  }

  findById(id: string): McpServer | undefined {
    const row = this.db.query<McpServer>(MCP_SERVER_SQL.findById, [id])[0]
    return row && openRow(this.codec, row)
  }

  findByName(name: string): McpServer | undefined {
    const row = this.db.query<McpServer>(MCP_SERVER_SQL.findByName, [name])[0]
    return row && openRow(this.codec, row)
  }

  pick<K extends keyof McpServer>(id: string, fields: K[]): Pick<McpServer, K> | undefined {
    const columns = fields.map((f) => String(f)).join(', ')
    const row = this.db.query<Pick<McpServer, K>>(
      `SELECT ${columns} FROM mcp_servers WHERE id = ?`,
      [id]
    )[0]
    return row && openRow(this.codec, row)
  }

  insert(server: McpServer): void {
    this.db.run(MCP_SERVER_SQL.insert, [
      server.id,
      server.name,
      server.type,
      server.command,
      server.args,
      sealSecret(this.codec, server.env),
      server.url,
      sealSecret(this.codec, server.headers),
      server.metadata || EMPTY_JSON,
      server.isEnabled,
      server.cachedTools || '[]',
      server.createdAt,
      server.updatedAt
    ])
  }

  update(id: string, fields: McpServerUpdateFields): void {
    const sets: string[] = []
    const values: unknown[] = []
    if (fields.name !== undefined) {
      sets.push('name = ?')
      values.push(fields.name)
    }
    if (fields.type !== undefined) {
      sets.push('type = ?')
      values.push(fields.type)
    }
    if (fields.command !== undefined) {
      sets.push('command = ?')
      values.push(fields.command)
    }
    if (fields.args !== undefined) {
      sets.push('args = ?')
      values.push(fields.args)
    }
    if (fields.env !== undefined && !this.wouldEraseUnreadable(id, 'env', fields.env)) {
      sets.push('env = ?')
      values.push(sealSecret(this.codec, fields.env))
    }
    if (fields.url !== undefined) {
      sets.push('url = ?')
      values.push(fields.url)
    }
    if (fields.headers !== undefined && !this.wouldEraseUnreadable(id, 'headers', fields.headers)) {
      sets.push('headers = ?')
      values.push(sealSecret(this.codec, fields.headers))
    }
    if (fields.isEnabled !== undefined) {
      sets.push('isEnabled = ?')
      values.push(fields.isEnabled)
    }
    if (fields.metadata !== undefined && Object.keys(fields.metadata).length > 0) {
      sets.push('metadata = ?')
      values.push(mergeMcpMetadataJson(this.storedMetadata(id), fields.metadata))
    }
    if (sets.length === 0) return
    sets.push('updatedAt = ?')
    values.push(Date.now())
    values.push(id)
    this.db.run(`UPDATE mcp_servers SET ${sets.join(', ')} WHERE id = ?`, values)
  }

  private wouldEraseUnreadable(id: string, column: 'env' | 'headers', next: string): boolean {
    if (next !== EMPTY_JSON) return false
    const row = this.db.query<{ value: string }>(
      `SELECT ${column} AS value FROM mcp_servers WHERE id = ?`,
      [id]
    )[0]
    return !!row && this.codec.isEncrypted(row.value) && this.codec.decryptOrEmpty(row.value) === ''
  }

  mergeMetadata(id: string, patch: McpMetadataPatch): void {
    const stored = this.storedMetadata(id)
    if (stored === undefined) return
    this.db.run(MCP_SERVER_SQL.updateMetadata, [mergeMcpMetadataJson(stored, patch), id])
  }

  private storedMetadata(id: string): string | undefined {
    const row = this.db.query<{ metadata: string | null }>(MCP_SERVER_SQL.storedMetadata, [id])[0]
    return row ? (row.metadata ?? EMPTY_JSON) : undefined
  }

  updateCachedTools(id: string, tools: string): void {
    this.db.run(MCP_SERVER_SQL.updateCachedTools, [tools, id])
  }

  deleteById(id: string): void {
    this.db.run(MCP_SERVER_SQL.deleteById, [id])
  }
}

export interface AsyncMcpServerStore {
  findAll(): Promise<McpServer[]>
  findById(id: string): Promise<McpServer | undefined>
  findByName(name: string): Promise<McpServer | undefined>
  insert(server: McpServer): Promise<void>
  update(id: string, fields: McpServerUpdateFields): Promise<void>
  updateCachedTools(id: string, toolsJson: string): Promise<void>
  deleteById(id: string): Promise<void>
}

const IDENTITY_CODEC: McpSecretCodec = {
  encrypt: (v) => v,
  decryptOrEmpty: (v) => v,
  isEncrypted: () => false
}

/** Asynchronous SQLite DAO for iOS native `shuvix.db`. */
export class AsyncMcpServerSqliteDao implements AsyncMcpServerStore {
  constructor(
    private readonly db: SqliteDatabase,
    private readonly codec: McpSecretCodec = IDENTITY_CODEC
  ) {}

  async findAll(): Promise<McpServer[]> {
    const rows = await this.db.all<McpServer>(MCP_SERVER_SQL.findAll)
    return rows.map((r) => openRow(this.codec, r))
  }

  async findById(id: string): Promise<McpServer | undefined> {
    const row = await this.db.get<McpServer>(MCP_SERVER_SQL.findById, id)
    return row && openRow(this.codec, row)
  }

  async findByName(name: string): Promise<McpServer | undefined> {
    const row = await this.db.get<McpServer>(MCP_SERVER_SQL.findByName, name)
    return row && openRow(this.codec, row)
  }

  async insert(server: McpServer): Promise<void> {
    await this.db.run(
      MCP_SERVER_SQL.insert,
      server.id,
      server.name,
      server.type,
      server.command,
      server.args,
      sealSecret(this.codec, server.env),
      server.url,
      sealSecret(this.codec, server.headers),
      server.metadata || EMPTY_JSON,
      server.isEnabled,
      server.cachedTools || '[]',
      server.createdAt,
      server.updatedAt
    )
  }

  async update(id: string, fields: McpServerUpdateFields): Promise<void> {
    const sets: string[] = []
    const values: SqliteValue[] = []
    if (fields.name !== undefined) {
      sets.push('name = ?')
      values.push(fields.name)
    }
    if (fields.type !== undefined) {
      sets.push('type = ?')
      values.push(fields.type)
    }
    if (fields.command !== undefined) {
      sets.push('command = ?')
      values.push(fields.command)
    }
    if (fields.args !== undefined) {
      sets.push('args = ?')
      values.push(fields.args)
    }
    if (fields.env !== undefined) {
      sets.push('env = ?')
      values.push(sealSecret(this.codec, fields.env))
    }
    if (fields.url !== undefined) {
      sets.push('url = ?')
      values.push(fields.url)
    }
    if (fields.headers !== undefined) {
      sets.push('headers = ?')
      values.push(sealSecret(this.codec, fields.headers))
    }
    if (fields.isEnabled !== undefined) {
      sets.push('isEnabled = ?')
      values.push(fields.isEnabled)
    }
    if (fields.metadata !== undefined && Object.keys(fields.metadata).length > 0) {
      const existing = await this.db.get<{ metadata: string | null }>(
        MCP_SERVER_SQL.storedMetadata,
        id
      )
      sets.push('metadata = ?')
      values.push(mergeMcpMetadataJson(existing?.metadata ?? EMPTY_JSON, fields.metadata))
    }
    if (sets.length === 0) return
    sets.push('updatedAt = ?')
    values.push(Date.now())
    values.push(id)
    await this.db.run(`UPDATE mcp_servers SET ${sets.join(', ')} WHERE id = ?`, ...values)
  }

  async updateCachedTools(id: string, toolsJson: string): Promise<void> {
    await this.db.run(MCP_SERVER_SQL.updateCachedTools, toolsJson, id)
  }

  async deleteById(id: string): Promise<void> {
    await this.db.run(MCP_SERVER_SQL.deleteById, id)
  }
}

/** In-memory MCP Server store for iOS preview / unit tests. */
export class InMemoryMcpServerDao implements AsyncMcpServerStore {
  private readonly rows = new Map<string, McpServer>()

  async findAll(): Promise<McpServer[]> {
    return [...this.rows.values()].sort((a, b) => a.createdAt - b.createdAt)
  }

  async findById(id: string): Promise<McpServer | undefined> {
    return this.rows.get(id)
  }

  async findByName(name: string): Promise<McpServer | undefined> {
    return [...this.rows.values()].find((r) => r.name === name)
  }

  async insert(server: McpServer): Promise<void> {
    this.rows.set(server.id, { ...server })
  }

  async update(id: string, fields: McpServerUpdateFields): Promise<void> {
    const existing = this.rows.get(id)
    if (!existing) return
    const next: McpServer = {
      ...existing,
      ...(fields.name !== undefined ? { name: fields.name } : {}),
      ...(fields.type !== undefined ? { type: fields.type } : {}),
      ...(fields.command !== undefined ? { command: fields.command } : {}),
      ...(fields.args !== undefined ? { args: fields.args } : {}),
      ...(fields.env !== undefined ? { env: fields.env } : {}),
      ...(fields.url !== undefined ? { url: fields.url } : {}),
      ...(fields.headers !== undefined ? { headers: fields.headers } : {}),
      ...(fields.isEnabled !== undefined ? { isEnabled: fields.isEnabled } : {}),
      ...(fields.metadata !== undefined && Object.keys(fields.metadata).length > 0
        ? { metadata: mergeMcpMetadataJson(existing.metadata, fields.metadata) }
        : {}),
      updatedAt: Date.now()
    }
    this.rows.set(id, next)
  }

  async updateCachedTools(id: string, toolsJson: string): Promise<void> {
    const existing = this.rows.get(id)
    if (existing) existing.cachedTools = toolsJson
  }

  async deleteById(id: string): Promise<void> {
    const existing = this.rows.get(id)
    if (existing && existing.isBuiltin === 0) this.rows.delete(id)
  }
}
