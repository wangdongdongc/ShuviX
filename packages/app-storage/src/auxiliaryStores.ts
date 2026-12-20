/**
 * Shared auxiliary SQLite stores (`web_search_keys`, `classifier_logs`, `http_logs`).
 *
 * Used by both desktop synchronous DAOs and iOS asynchronous SQLite / InMemory adapters.
 */
import type { SqliteDatabase, SqliteValue } from '@earendil-works/chord/sqlite'

export interface SyncAuxSqlite {
  query<T>(sql: string, params?: readonly unknown[]): T[]
  run(sql: string, params?: readonly unknown[]): { changes: number }
}

export interface SecretBoxCodec {
  encrypt(plaintext: string): string
  decryptOrEmpty(stored: string): string
}

const PASS_THROUGH_CODEC: SecretBoxCodec = {
  encrypt: (v) => v,
  decryptOrEmpty: (v) => v
}

// ─── web_search_keys ─────────────────────────────────────────────────────────

export const WEB_SEARCH_KEY_SQL = {
  find: 'SELECT apiKey FROM web_search_keys WHERE provider = ?',
  set: `INSERT INTO web_search_keys (provider, apiKey, updatedAt) VALUES (?, ?, ?)
       ON CONFLICT(provider) DO UPDATE SET apiKey = excluded.apiKey, updatedAt = excluded.updatedAt`,
  delete: 'DELETE FROM web_search_keys WHERE provider = ?'
} as const

export class WebSearchKeySqliteDao {
  constructor(
    private readonly db: SyncAuxSqlite,
    private readonly codec: SecretBoxCodec
  ) {}

  find(provider: string): string {
    const row = this.db.query<{ apiKey: string }>(WEB_SEARCH_KEY_SQL.find, [provider])[0]
    return row ? this.codec.decryptOrEmpty(row.apiKey) : ''
  }

  set(provider: string, apiKey: string): void {
    this.db.run(WEB_SEARCH_KEY_SQL.set, [provider, this.codec.encrypt(apiKey), Date.now()])
  }

  delete(provider: string): void {
    this.db.run(WEB_SEARCH_KEY_SQL.delete, [provider])
  }
}

export interface AsyncWebSearchKeyStore {
  find(provider: string): Promise<string>
  set(provider: string, apiKey: string): Promise<void>
  delete(provider: string): Promise<void>
}

export class AsyncWebSearchKeySqliteDao implements AsyncWebSearchKeyStore {
  constructor(
    private readonly db: SqliteDatabase,
    private readonly codec: SecretBoxCodec = PASS_THROUGH_CODEC
  ) {}

  async find(provider: string): Promise<string> {
    const row = await this.db.get<{ apiKey: string }>(WEB_SEARCH_KEY_SQL.find, provider)
    return row ? this.codec.decryptOrEmpty(row.apiKey) : ''
  }

  async set(provider: string, apiKey: string): Promise<void> {
    await this.db.run(WEB_SEARCH_KEY_SQL.set, provider, this.codec.encrypt(apiKey), Date.now())
  }

  async delete(provider: string): Promise<void> {
    await this.db.run(WEB_SEARCH_KEY_SQL.delete, provider)
  }
}

export class InMemoryWebSearchKeyDao implements AsyncWebSearchKeyStore {
  private readonly keys = new Map<string, string>()

  async find(provider: string): Promise<string> {
    return this.keys.get(provider) ?? ''
  }

  async set(provider: string, apiKey: string): Promise<void> {
    this.keys.set(provider, apiKey)
  }

  async delete(provider: string): Promise<void> {
    this.keys.delete(provider)
  }
}

// ─── classifier_logs ─────────────────────────────────────────────────────────

export interface ClassifierLogRecord {
  id: string
  createdAt: number
  scene: string
  sessionId: string
  toolCallId: string
  subject: string
  provider: string
  model: string
  request: string
  response: string
  status: string
  error: string
  ms: number
  inputTokens: number
}

export interface ClassifierLogSummaryRecord {
  id: string
  createdAt: number
  scene: string
  sessionId: string
  sessionTitle: string
  toolCallId: string
  subject: string
  provider: string
  model: string
  response: string
  status: string
  error: string
  ms: number
  inputTokens: number
}

export interface ClassifierLogQueryParams {
  scene?: string
  sessionId?: string
  status?: string
  limit?: number
}

export const CLASSIFIER_LOG_SQL = {
  insert: `INSERT INTO classifier_logs (id, createdAt, scene, sessionId, toolCallId, subject, provider, model,
         request, response, status, error, ms, inputTokens)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  getById: `SELECT id, createdAt, scene, sessionId, toolCallId, subject, provider, model,
              request, response, status, error, ms, inputTokens
       FROM classifier_logs WHERE id = ?`,
  scenes: 'SELECT DISTINCT scene FROM classifier_logs ORDER BY scene',
  clear: 'DELETE FROM classifier_logs',
  prune: `DELETE FROM classifier_logs WHERE id NOT IN
         (SELECT id FROM classifier_logs ORDER BY createdAt DESC, id DESC LIMIT ?)`
} as const

function buildClassifierListQuery(params: ClassifierLogQueryParams = {}): {
  sql: string
  values: SqliteValue[]
} {
  const conditions: string[] = []
  const values: SqliteValue[] = []
  if (params.scene) {
    conditions.push('c.scene = ?')
    values.push(params.scene)
  }
  if (params.sessionId) {
    conditions.push('c.sessionId = ?')
    values.push(params.sessionId)
  }
  if (params.status) {
    conditions.push('c.status = ?')
    values.push(params.status)
  }
  const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : ''
  values.push(params.limit ?? 200)
  return {
    sql: `SELECT c.id, c.createdAt, c.scene, c.sessionId, COALESCE(s.title, '') AS sessionTitle,
                c.toolCallId, c.subject, c.provider, c.model, c.response, c.status, c.error, c.ms,
                c.inputTokens
         FROM classifier_logs c
         LEFT JOIN sessions s ON c.sessionId = s.id
         ${where}
         ORDER BY c.createdAt DESC, c.id DESC LIMIT ?`,
    values
  }
}

export class ClassifierLogSqliteDao {
  constructor(private readonly db: SyncAuxSqlite) {}

  insert(log: ClassifierLogRecord): void {
    this.db.run(CLASSIFIER_LOG_SQL.insert, [
      log.id,
      log.createdAt,
      log.scene,
      log.sessionId,
      log.toolCallId,
      log.subject,
      log.provider,
      log.model,
      log.request,
      log.response,
      log.status,
      log.error,
      log.ms,
      log.inputTokens
    ])
  }

  list(params: ClassifierLogQueryParams = {}): ClassifierLogSummaryRecord[] {
    const { sql, values } = buildClassifierListQuery(params)
    return this.db.query<ClassifierLogSummaryRecord>(sql, values)
  }

  getById(id: string): ClassifierLogRecord | undefined {
    return this.db.query<ClassifierLogRecord>(CLASSIFIER_LOG_SQL.getById, [id])[0]
  }

  scenes(): string[] {
    return this.db.query<{ scene: string }>(CLASSIFIER_LOG_SQL.scenes).map((r) => r.scene)
  }

  clear(): void {
    this.db.run(CLASSIFIER_LOG_SQL.clear)
  }

  prune(keep: number): void {
    this.db.run(CLASSIFIER_LOG_SQL.prune, [keep])
  }
}

export interface AsyncClassifierLogStore {
  list(params?: ClassifierLogQueryParams): Promise<ClassifierLogSummaryRecord[]>
  getById(id: string): Promise<ClassifierLogRecord | undefined>
  scenes(): Promise<string[]>
  clear(): Promise<void>
}

export class AsyncClassifierLogSqliteDao implements AsyncClassifierLogStore {
  constructor(private readonly db: SqliteDatabase) {}

  async list(params: ClassifierLogQueryParams = {}): Promise<ClassifierLogSummaryRecord[]> {
    const { sql, values } = buildClassifierListQuery(params)
    return this.db.all<ClassifierLogSummaryRecord>(sql, ...values)
  }

  async getById(id: string): Promise<ClassifierLogRecord | undefined> {
    return this.db.get<ClassifierLogRecord>(CLASSIFIER_LOG_SQL.getById, id)
  }

  async scenes(): Promise<string[]> {
    const rows = await this.db.all<{ scene: string }>(CLASSIFIER_LOG_SQL.scenes)
    return rows.map((r) => r.scene)
  }

  async clear(): Promise<void> {
    await this.db.run(CLASSIFIER_LOG_SQL.clear)
  }
}

export class InMemoryClassifierLogDao implements AsyncClassifierLogStore {
  private rows: ClassifierLogRecord[] = []

  async list(params: ClassifierLogQueryParams = {}): Promise<ClassifierLogSummaryRecord[]> {
    return this.rows
      .filter((r) => {
        if (params.scene && r.scene !== params.scene) return false
        if (params.sessionId && r.sessionId !== params.sessionId) return false
        if (params.status && r.status !== params.status) return false
        return true
      })
      .sort((a, b) =>
        b.createdAt !== a.createdAt ? b.createdAt - a.createdAt : b.id.localeCompare(a.id)
      )
      .slice(0, params.limit ?? 200)
      .map(({ request: _req, ...rest }) => ({ ...rest, sessionTitle: '' }))
  }

  async getById(id: string): Promise<ClassifierLogRecord | undefined> {
    return this.rows.find((r) => r.id === id)
  }

  async scenes(): Promise<string[]> {
    return [...new Set(this.rows.map((r) => r.scene))].sort()
  }

  async clear(): Promise<void> {
    this.rows = []
  }

  async deleteBySessionId(sessionId: string): Promise<void> {
    this.rows = this.rows.filter((r) => r.sessionId !== sessionId)
  }
}

// ─── http_logs ───────────────────────────────────────────────────────────────

export interface HttpLogRecord {
  id: string
  sessionId: string
  provider: string
  model: string
  payload: string
  response: string
  inputTokens: number
  outputTokens: number
  totalTokens: number
  createdAt: number
}

export interface HttpLogSummaryRecord {
  id: string
  sessionId: string
  sessionTitle: string
  provider: string
  providerName: string
  model: string
  inputTokens: number
  outputTokens: number
  totalTokens: number
  payloadBytes: number
  createdAt: number
}

export interface HttpLogQueryParams {
  sessionId?: string
  provider?: string
  model?: string
  limit?: number
}

export const HTTP_LOG_SQL = {
  insert:
    'INSERT INTO http_logs (id, sessionId, provider, model, payload, inputTokens, outputTokens, totalTokens, createdAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
  getById:
    'SELECT id, sessionId, provider, model, payload, response, inputTokens, outputTokens, totalTokens, createdAt FROM http_logs WHERE id = ?',
  updateUsageWithResponse:
    'UPDATE http_logs SET inputTokens = ?, outputTokens = ?, totalTokens = ?, response = ? WHERE id = ?',
  updateUsage:
    'UPDATE http_logs SET inputTokens = ?, outputTokens = ?, totalTokens = ? WHERE id = ?',
  clear: 'DELETE FROM http_logs',
  deleteById: 'DELETE FROM http_logs WHERE id = ?',
  deleteBySessionId: 'DELETE FROM http_logs WHERE sessionId = ?'
} as const

function buildHttpLogListQuery(params: HttpLogQueryParams = {}): {
  sql: string
  values: SqliteValue[]
} {
  const conditions: string[] = []
  const values: SqliteValue[] = []
  if (params.sessionId) {
    conditions.push('h.sessionId = ?')
    values.push(params.sessionId)
  }
  if (params.provider) {
    conditions.push('h.provider = ?')
    values.push(params.provider)
  }
  if (params.model) {
    conditions.push('h.model = ?')
    values.push(params.model)
  }
  const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : ''
  values.push(params.limit ?? 200)
  return {
    sql: `SELECT h.id, h.sessionId, COALESCE(s.title, '') AS sessionTitle,
                h.provider, COALESCE(p.name, h.provider) AS providerName, h.model,
                h.inputTokens, h.outputTokens, h.totalTokens,
                LENGTH(CAST(h.payload AS BLOB)) AS payloadBytes, h.createdAt
         FROM http_logs h
         LEFT JOIN sessions s ON h.sessionId = s.id
         LEFT JOIN providers p ON h.provider = p.id
         ${where}
         ORDER BY h.createdAt DESC LIMIT ?`,
    values
  }
}

export class HttpLogSqliteDao {
  constructor(private readonly db: SyncAuxSqlite) {}

  insert(log: HttpLogRecord): void {
    this.db.run(HTTP_LOG_SQL.insert, [
      log.id,
      log.sessionId,
      log.provider,
      log.model,
      log.payload,
      log.inputTokens,
      log.outputTokens,
      log.totalTokens,
      log.createdAt
    ])
  }

  list(params: HttpLogQueryParams = {}): HttpLogSummaryRecord[] {
    const { sql, values } = buildHttpLogListQuery(params)
    return this.db.query<HttpLogSummaryRecord>(sql, values)
  }

  getById(id: string): HttpLogRecord | undefined {
    return this.db.query<HttpLogRecord>(HTTP_LOG_SQL.getById, [id])[0]
  }

  updateUsage(
    id: string,
    inputTokens: number,
    outputTokens: number,
    totalTokens: number,
    response?: string
  ): void {
    if (response) {
      this.db.run(HTTP_LOG_SQL.updateUsageWithResponse, [
        inputTokens,
        outputTokens,
        totalTokens,
        response,
        id
      ])
    } else {
      this.db.run(HTTP_LOG_SQL.updateUsage, [inputTokens, outputTokens, totalTokens, id])
    }
  }

  clear(): void {
    this.db.run(HTTP_LOG_SQL.clear)
  }

  deleteById(id: string): void {
    this.db.run(HTTP_LOG_SQL.deleteById, [id])
  }

  deleteBySessionId(sessionId: string): void {
    this.db.run(HTTP_LOG_SQL.deleteBySessionId, [sessionId])
  }
}

export interface AsyncHttpLogStore {
  list(params?: HttpLogQueryParams): Promise<HttpLogSummaryRecord[]>
  getById(id: string): Promise<HttpLogRecord | undefined>
  clear(): Promise<void>
  deleteBySessionId(sessionId: string): Promise<void>
}

export class AsyncHttpLogSqliteDao implements AsyncHttpLogStore {
  constructor(private readonly db: SqliteDatabase) {}

  async list(params: HttpLogQueryParams = {}): Promise<HttpLogSummaryRecord[]> {
    const { sql, values } = buildHttpLogListQuery(params)
    return this.db.all<HttpLogSummaryRecord>(sql, ...values)
  }

  async getById(id: string): Promise<HttpLogRecord | undefined> {
    return this.db.get<HttpLogRecord>(HTTP_LOG_SQL.getById, id)
  }

  async clear(): Promise<void> {
    await this.db.run(HTTP_LOG_SQL.clear)
  }

  async deleteBySessionId(sessionId: string): Promise<void> {
    await this.db.run(HTTP_LOG_SQL.deleteBySessionId, sessionId)
  }
}

export class InMemoryHttpLogDao implements AsyncHttpLogStore {
  private rows: HttpLogRecord[] = []

  async list(params: HttpLogQueryParams = {}): Promise<HttpLogSummaryRecord[]> {
    return this.rows
      .filter((r) => {
        if (params.sessionId && r.sessionId !== params.sessionId) return false
        if (params.provider && r.provider !== params.provider) return false
        if (params.model && r.model !== params.model) return false
        return true
      })
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, params.limit ?? 200)
      .map((r) => ({
        id: r.id,
        sessionId: r.sessionId,
        sessionTitle: '',
        provider: r.provider,
        providerName: r.provider,
        model: r.model,
        inputTokens: r.inputTokens,
        outputTokens: r.outputTokens,
        totalTokens: r.totalTokens,
        payloadBytes: r.payload.length,
        createdAt: r.createdAt
      }))
  }

  async getById(id: string): Promise<HttpLogRecord | undefined> {
    return this.rows.find((r) => r.id === id)
  }

  async clear(): Promise<void> {
    this.rows = []
  }

  async deleteBySessionId(sessionId: string): Promise<void> {
    this.rows = this.rows.filter((r) => r.sessionId !== sessionId)
  }
}
