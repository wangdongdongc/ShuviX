/**
 * 共享数据库迁移 v47（种子内置 `web_search` MCP 服务器）单测（WS-DB-01 .. WS-DB-04）：
 *   - WS-DB-01：全新库迁移至 v47，`mcp_servers` 含内置 `builtin-mcp-web-search` 行；
 *   - WS-DB-02：v46 → v47 无冲突升级：插入内置行并保留既有自定义行；
 *   - WS-DB-03：v46 → v47 撞名让位：`web_search` → `web_search-custom`；若后者也已被占 → `web_search-custom-<id>`，原配置字段完好保留；
 *   - WS-DB-04：v47 幂等：重复执行 `migration.up` 不抛错、不重复插入、不误改其他行。
 */
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import type { SqliteDatabase, SqliteExecutor, SqliteValue } from '@earendil-works/chord/sqlite'
import { describe, expect, it } from 'vitest'
import {
  APP_SCHEMA_BASELINE,
  APP_SCHEMA_MIGRATIONS,
  APP_SCHEMA_VERSION,
  migrateAppDatabase
} from '../index'

class NodeSqliteDb implements SqliteDatabase {
  constructor(private readonly raw: DatabaseSync) {}
  async exec(sql: string): Promise<void> {
    this.raw.exec(sql)
  }
  async run(sql: string, ...params: SqliteValue[]): Promise<void> {
    this.raw.prepare(sql).run(...(params as SQLInputValue[]))
  }
  async runCounted(sql: string, ...params: SqliteValue[]): Promise<number> {
    return Number(this.raw.prepare(sql).run(...(params as SQLInputValue[])).changes)
  }
  async get<T extends object>(sql: string, ...params: SqliteValue[]): Promise<T | undefined> {
    return this.raw.prepare(sql).get(...(params as SQLInputValue[])) as T | undefined
  }
  async all<T extends object>(sql: string, ...params: SqliteValue[]): Promise<T[]> {
    return this.raw.prepare(sql).all(...(params as SQLInputValue[])) as T[]
  }
  async transaction<T>(fn: (tx: SqliteExecutor) => Promise<T>): Promise<T> {
    this.raw.exec('BEGIN')
    try {
      const res = await fn(this)
      this.raw.exec('COMMIT')
      return res
    } catch (err) {
      this.raw.exec('ROLLBACK')
      throw err
    }
  }
  async close(): Promise<void> {
    if (this.raw.isOpen) this.raw.close()
  }
}

interface McpServerRow {
  id: string
  name: string
  type: string
  command: string
  args: string
  env: string
  url: string
  headers: string
  isEnabled: number
  isBuiltin: number
  cachedTools: string
  metadata: string
  createdAt: number
  updatedAt: number
}

/** 构造停在 v46 的内存库（baseline v44 + v45 + v46） */
async function createV46Database(): Promise<{ raw: DatabaseSync; db: NodeSqliteDb }> {
  const raw = new DatabaseSync(':memory:')
  const db = new NodeSqliteDb(raw)
  for (const stmt of APP_SCHEMA_BASELINE) {
    await db.exec(stmt)
  }
  await db.exec(`PRAGMA user_version = ${APP_SCHEMA_VERSION}`)
  for (const m of APP_SCHEMA_MIGRATIONS) {
    if (m.version <= 46) {
      await m.up(db)
      await db.exec(`PRAGMA user_version = ${m.version}`)
    }
  }
  return { raw, db }
}

function insertCustomMcpRow(
  raw: DatabaseSync,
  row: {
    id: string
    name: string
    type?: string
    url?: string
    headers?: string
    env?: string
    metadata?: string
    isEnabled?: number
    cachedTools?: string
  }
): void {
  raw
    .prepare(
      `INSERT INTO mcp_servers
        (id, name, type, command, args, env, url, headers, isEnabled, isBuiltin, cachedTools, metadata, createdAt, updatedAt)
       VALUES (?, ?, ?, '', '[]', ?, ?, ?, ?, 0, ?, ?, 1000, 1000)`
    )
    .run(
      row.id,
      row.name,
      row.type ?? 'http',
      row.env ?? '{}',
      row.url ?? 'https://custom.example/mcp',
      row.headers ?? '{"Authorization":"Bearer tok"}',
      row.isEnabled ?? 1,
      row.cachedTools ?? '[{"name":"search"}]',
      row.metadata ?? '{"transport":"streamable-http"}'
    )
}

function readAllMcp(raw: DatabaseSync): McpServerRow[] {
  return raw.prepare('SELECT * FROM mcp_servers ORDER BY id').all() as unknown as McpServerRow[]
}

describe('migrateAppDatabase — v47 web_search 内置 MCP 种子迁移（WS-DB-01..WS-DB-04）', () => {
  it('WS-DB-01 全新库推进至 v47，mcp_servers 含内置 builtin-mcp-web-search 行', async () => {
    const raw = new DatabaseSync(':memory:')
    const db = new NodeSqliteDb(raw)
    try {
      const version = await migrateAppDatabase(db)
      expect(version).toBe(47)
      const uv = raw.prepare('PRAGMA user_version').get() as { user_version: number }
      expect(Number(uv.user_version)).toBe(47)

      const builtin = raw
        .prepare('SELECT * FROM mcp_servers WHERE id = ?')
        .get('builtin-mcp-web-search') as McpServerRow | undefined
      expect(builtin).toMatchObject({
        id: 'builtin-mcp-web-search',
        name: 'web_search',
        type: 'inproc',
        isEnabled: 1,
        isBuiltin: 1,
        cachedTools: '[]'
      })
    } finally {
      await db.close()
    }
  })

  it('WS-DB-02 v46 → v47 无冲突升级：插入 builtin-mcp-web-search 并保留既有自定义 MCP 行', async () => {
    const { raw, db } = await createV46Database()
    try {
      insertCustomMcpRow(raw, {
        id: 'custom-docs',
        name: 'docs',
        url: 'https://docs.example/mcp',
        headers: '{"X-Api":"1"}'
      })

      const version = await migrateAppDatabase(db)
      expect(version).toBe(47)

      const rows = readAllMcp(raw)
      expect(rows.map((r) => r.id)).toEqual(['builtin-mcp-web-search', 'custom-docs'])
      expect(rows.find((r) => r.id === 'custom-docs')).toMatchObject({
        name: 'docs',
        url: 'https://docs.example/mcp',
        headers: '{"X-Api":"1"}',
        isBuiltin: 0
      })
      expect(rows.find((r) => r.id === 'builtin-mcp-web-search')).toMatchObject({
        name: 'web_search',
        type: 'inproc',
        isEnabled: 1,
        isBuiltin: 1,
        cachedTools: '[]'
      })
    } finally {
      await db.close()
    }
  })

  it('WS-DB-03 v46 → v47 撞名让位：web_search → web_search-custom；后者也已被占时改名为 web_search-custom-<id> 且原配置完好保留', async () => {
    // 场景 1：仅 web_search 被占 → 改名为 web_search-custom
    const first = await createV46Database()
    try {
      insertCustomMcpRow(first.raw, {
        id: 'u-ws',
        name: 'web_search',
        url: 'https://my-search.example/mcp',
        headers: '{"Authorization":"Bearer keep-me"}',
        env: '{"FOO":"bar"}',
        metadata: '{"cwd":"/tmp"}',
        isEnabled: 0,
        cachedTools: '[{"name":"custom_tool"}]'
      })

      expect(await migrateAppDatabase(first.db)).toBe(47)
      const rows = readAllMcp(first.raw)
      const renamed = rows.find((r) => r.id === 'u-ws')
      expect(renamed).toMatchObject({
        id: 'u-ws',
        name: 'web_search-custom',
        type: 'http',
        url: 'https://my-search.example/mcp',
        headers: '{"Authorization":"Bearer keep-me"}',
        env: '{"FOO":"bar"}',
        metadata: '{"cwd":"/tmp"}',
        isEnabled: 0,
        isBuiltin: 0,
        cachedTools: '[{"name":"custom_tool"}]'
      })
      expect(rows.find((r) => r.id === 'builtin-mcp-web-search')).toMatchObject({
        name: 'web_search',
        type: 'inproc',
        isBuiltin: 1,
        isEnabled: 1
      })
    } finally {
      await first.db.close()
    }

    // 场景 2：web_search 与 web_search-custom 同时被占 → 原 web_search 改名为 web_search-custom-<id>
    const second = await createV46Database()
    try {
      insertCustomMcpRow(second.raw, {
        id: 'u-1',
        name: 'web_search',
        url: 'https://one.example/mcp',
        headers: '{"X-Key":"one"}',
        isEnabled: 0
      })
      insertCustomMcpRow(second.raw, {
        id: 'u-2',
        name: 'web_search-custom',
        url: 'https://two.example/mcp',
        headers: '{"X-Key":"two"}'
      })

      expect(await migrateAppDatabase(second.db)).toBe(47)
      const rows = readAllMcp(second.raw)
      expect(rows.find((r) => r.id === 'u-1')).toMatchObject({
        name: 'web_search-custom-u-1',
        url: 'https://one.example/mcp',
        headers: '{"X-Key":"one"}',
        isEnabled: 0,
        isBuiltin: 0
      })
      expect(rows.find((r) => r.id === 'u-2')).toMatchObject({
        name: 'web_search-custom',
        url: 'https://two.example/mcp',
        headers: '{"X-Key":"two"}',
        isBuiltin: 0
      })
      expect(rows.find((r) => r.id === 'builtin-mcp-web-search')).toMatchObject({
        name: 'web_search',
        type: 'inproc',
        isBuiltin: 1,
        isEnabled: 1
      })
    } finally {
      await second.db.close()
    }
  })

  it('WS-DB-04 v47 幂等：重复执行 migration.up 不抛错、不重复插入、不误改其他行', async () => {
    const { raw, db } = await createV46Database()
    try {
      insertCustomMcpRow(raw, {
        id: 'u-keep',
        name: 'other',
        url: 'https://other.example/mcp'
      })
      await migrateAppDatabase(db)

      const v47 = APP_SCHEMA_MIGRATIONS.find((m) => m.version === 47)
      expect(v47).toBeDefined()

      const before = readAllMcp(raw)
      await expect(v47!.up(db)).resolves.toBeUndefined()
      await expect(v47!.up(db)).resolves.toBeUndefined()
      const after = readAllMcp(raw)

      expect(after).toEqual(before)
      expect(after.filter((r) => r.id === 'builtin-mcp-web-search')).toHaveLength(1)
    } finally {
      await db.close()
    }
  })
})
