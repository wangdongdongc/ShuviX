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

export interface AsyncSecretBoxCodec {
  encrypt(plaintext: string): Promise<string> | string
  decryptOrEmpty(stored: string): Promise<string> | string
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
    private readonly codec: SecretBoxCodec | AsyncSecretBoxCodec = PASS_THROUGH_CODEC
  ) {}

  async find(provider: string): Promise<string> {
    const row = await this.db.get<{ apiKey: string }>(WEB_SEARCH_KEY_SQL.find, provider)
    return row ? await this.codec.decryptOrEmpty(row.apiKey) : ''
  }

  async set(provider: string, apiKey: string): Promise<void> {
    await this.db.run(
      WEB_SEARCH_KEY_SQL.set,
      provider,
      await this.codec.encrypt(apiKey),
      Date.now()
    )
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

// ─── db_credentials ──────────────────────────────────────────────────────────

export interface DbCredentialRecord {
  id: string
  name: string
  dbType: string
  host: string
  port: number
  username: string
  password: string
  database: string
  authType: string
  token: string
  connStr: string
  readonly: boolean
  metadata: Record<string, unknown>
  createdAt: number
  updatedAt: number
}

interface DbCredentialRawRow extends Omit<DbCredentialRecord, 'readonly' | 'metadata'> {
  readonly: number
  metadata: string
}

function decodeDbCredentialRow(row: DbCredentialRawRow, codec: SecretBoxCodec): DbCredentialRecord {
  let metadata: Record<string, unknown> = {}
  try {
    const parsed: unknown = JSON.parse(row.metadata || '{}')
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      metadata = parsed as Record<string, unknown>
    }
  } catch {
    metadata = {}
  }
  return {
    ...row,
    password: codec.decryptOrEmpty(row.password),
    token: codec.decryptOrEmpty(row.token),
    connStr: codec.decryptOrEmpty(row.connStr),
    readonly: row.readonly === 1,
    metadata
  }
}

export const DB_CREDENTIAL_SQL = {
  findAll: 'SELECT * FROM db_credentials ORDER BY createdAt ASC',
  findAllSafe:
    'SELECT id, name, dbType, host, port, username, database, authType, readonly, metadata, createdAt, updatedAt FROM db_credentials ORDER BY createdAt ASC',
  findAllNamesWithType: 'SELECT name, dbType, readonly FROM db_credentials ORDER BY createdAt ASC',
  findByName: 'SELECT * FROM db_credentials WHERE name = ?',
  findIdByName: 'SELECT id FROM db_credentials WHERE name = ?',
  insert: `INSERT INTO db_credentials
         (id, name, dbType, host, port, username, password, database, authType, token, connStr, readonly, metadata, createdAt, updatedAt)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  deleteById: 'DELETE FROM db_credentials WHERE id = ?'
} as const

export class DbCredentialSqliteDao {
  constructor(
    private readonly db: SyncAuxSqlite,
    private readonly codec: SecretBoxCodec
  ) {}

  findAll(): DbCredentialRecord[] {
    return this.db
      .query<DbCredentialRawRow>(DB_CREDENTIAL_SQL.findAll)
      .map((r) => decodeDbCredentialRow(r, this.codec))
  }

  findAllSafe(): Array<Omit<DbCredentialRecord, 'password' | 'token' | 'connStr'>> {
    const rows = this.db.query<Omit<DbCredentialRawRow, 'password' | 'token' | 'connStr'>>(
      DB_CREDENTIAL_SQL.findAllSafe
    )
    return rows.map((r) => ({
      ...r,
      readonly: r.readonly === 1,
      metadata: JSON.parse(r.metadata || '{}') as Record<string, unknown>
    }))
  }

  findAllNamesWithType(): Array<{ name: string; dbType: string; readonly: boolean }> {
    return this.db
      .query<{
        name: string
        dbType: string
        readonly: number
      }>(DB_CREDENTIAL_SQL.findAllNamesWithType)
      .map((r) => ({ ...r, readonly: r.readonly === 1 }))
  }

  findByName(name: string): DbCredentialRecord | undefined {
    const row = this.db.query<DbCredentialRawRow>(DB_CREDENTIAL_SQL.findByName, [name])[0]
    return row ? decodeDbCredentialRow(row, this.codec) : undefined
  }

  insert(
    id: string,
    credential: Partial<DbCredentialRecord> & { name: string; dbType: string }
  ): void {
    const existing = this.db.query<{ id: string }>(DB_CREDENTIAL_SQL.findIdByName, [
      credential.name
    ])[0]
    if (existing) throw new Error(`DB credential name "${credential.name}" already exists`)
    const now = Date.now()
    this.db.run(DB_CREDENTIAL_SQL.insert, [
      id,
      credential.name,
      credential.dbType,
      credential.host ?? '',
      credential.port ?? 0,
      credential.username ?? '',
      this.codec.encrypt(credential.password ?? ''),
      credential.database ?? '',
      credential.authType ?? 'password',
      this.codec.encrypt(credential.token ?? ''),
      this.codec.encrypt(credential.connStr ?? ''),
      credential.readonly !== false ? 1 : 0,
      JSON.stringify(credential.metadata ?? {}),
      now,
      now
    ])
  }

  update(id: string, fields: Partial<DbCredentialRecord>): void {
    const sets: string[] = []
    const values: unknown[] = []
    if (fields.name !== undefined) {
      const existing = this.db.query<{ id: string }>(DB_CREDENTIAL_SQL.findIdByName, [
        fields.name
      ])[0]
      if (existing && existing.id !== id) {
        throw new Error(`DB credential name "${fields.name}" already exists`)
      }
      sets.push('name = ?')
      values.push(fields.name)
    }
    if (fields.dbType !== undefined) {
      sets.push('dbType = ?')
      values.push(fields.dbType)
    }
    if (fields.host !== undefined) {
      sets.push('host = ?')
      values.push(fields.host)
    }
    if (fields.port !== undefined) {
      sets.push('port = ?')
      values.push(fields.port)
    }
    if (fields.username !== undefined) {
      sets.push('username = ?')
      values.push(fields.username)
    }
    if (fields.password !== undefined) {
      sets.push('password = ?')
      values.push(this.codec.encrypt(fields.password))
    }
    if (fields.database !== undefined) {
      sets.push('database = ?')
      values.push(fields.database)
    }
    if (fields.authType !== undefined) {
      sets.push('authType = ?')
      values.push(fields.authType)
    }
    if (fields.token !== undefined) {
      sets.push('token = ?')
      values.push(this.codec.encrypt(fields.token))
    }
    if (fields.connStr !== undefined) {
      sets.push('connStr = ?')
      values.push(this.codec.encrypt(fields.connStr))
    }
    if (fields.readonly !== undefined) {
      sets.push('readonly = ?')
      values.push(fields.readonly ? 1 : 0)
    }
    if (fields.metadata !== undefined) {
      sets.push('metadata = ?')
      values.push(JSON.stringify(fields.metadata))
    }
    if (sets.length === 0) return
    sets.push('updatedAt = ?')
    values.push(Date.now())
    values.push(id)
    this.db.run(`UPDATE db_credentials SET ${sets.join(', ')} WHERE id = ?`, values)
  }

  deleteById(id: string): void {
    this.db.run(DB_CREDENTIAL_SQL.deleteById, [id])
  }
}

export interface AsyncDbCredentialStore {
  findAllSafe(): Promise<Array<Omit<DbCredentialRecord, 'password' | 'token' | 'connStr'>>>
  insert(
    id: string,
    credential: Partial<DbCredentialRecord> & { name: string; dbType: string }
  ): Promise<void>
  update(id: string, fields: Partial<DbCredentialRecord>): Promise<void>
  deleteById(id: string): Promise<void>
}

export class AsyncDbCredentialSqliteDao implements AsyncDbCredentialStore {
  constructor(
    private readonly db: SqliteDatabase,
    private readonly codec: AsyncSecretBoxCodec = PASS_THROUGH_CODEC
  ) {}

  async findAllSafe(): Promise<Array<Omit<DbCredentialRecord, 'password' | 'token' | 'connStr'>>> {
    const rows = await this.db.all<Omit<DbCredentialRawRow, 'password' | 'token' | 'connStr'>>(
      DB_CREDENTIAL_SQL.findAllSafe
    )
    return rows.map((r) => ({
      ...r,
      readonly: r.readonly === 1,
      metadata: JSON.parse(r.metadata || '{}') as Record<string, unknown>
    }))
  }

  async insert(
    id: string,
    credential: Partial<DbCredentialRecord> & { name: string; dbType: string }
  ): Promise<void> {
    const existing = await this.db.get<{ id: string }>(
      DB_CREDENTIAL_SQL.findIdByName,
      credential.name
    )
    if (existing) throw new Error(`DB credential name "${credential.name}" already exists`)
    const now = Date.now()
    const encPassword = await this.codec.encrypt(credential.password ?? '')
    const encToken = await this.codec.encrypt(credential.token ?? '')
    const encConnStr = await this.codec.encrypt(credential.connStr ?? '')
    await this.db.run(
      DB_CREDENTIAL_SQL.insert,
      id,
      credential.name,
      credential.dbType,
      credential.host ?? '',
      credential.port ?? 0,
      credential.username ?? '',
      encPassword,
      credential.database ?? '',
      credential.authType ?? 'password',
      encToken,
      encConnStr,
      credential.readonly !== false ? 1 : 0,
      JSON.stringify(credential.metadata ?? {}),
      now,
      now
    )
  }

  async update(id: string, fields: Partial<DbCredentialRecord>): Promise<void> {
    const sets: string[] = []
    const values: SqliteValue[] = []
    if (fields.name !== undefined) {
      const existing = await this.db.get<{ id: string }>(
        DB_CREDENTIAL_SQL.findIdByName,
        fields.name
      )
      if (existing && existing.id !== id) {
        throw new Error(`DB credential name "${fields.name}" already exists`)
      }
      sets.push('name = ?')
      values.push(fields.name)
    }
    if (fields.dbType !== undefined) {
      sets.push('dbType = ?')
      values.push(fields.dbType)
    }
    if (fields.host !== undefined) {
      sets.push('host = ?')
      values.push(fields.host)
    }
    if (fields.port !== undefined) {
      sets.push('port = ?')
      values.push(fields.port)
    }
    if (fields.username !== undefined) {
      sets.push('username = ?')
      values.push(fields.username)
    }
    if (fields.password !== undefined) {
      sets.push('password = ?')
      values.push(await this.codec.encrypt(fields.password))
    }
    if (fields.database !== undefined) {
      sets.push('database = ?')
      values.push(fields.database)
    }
    if (fields.authType !== undefined) {
      sets.push('authType = ?')
      values.push(fields.authType)
    }
    if (fields.token !== undefined) {
      sets.push('token = ?')
      values.push(await this.codec.encrypt(fields.token))
    }
    if (fields.connStr !== undefined) {
      sets.push('connStr = ?')
      values.push(await this.codec.encrypt(fields.connStr))
    }
    if (fields.readonly !== undefined) {
      sets.push('readonly = ?')
      values.push(fields.readonly ? 1 : 0)
    }
    if (fields.metadata !== undefined) {
      sets.push('metadata = ?')
      values.push(JSON.stringify(fields.metadata))
    }
    if (sets.length === 0) return
    sets.push('updatedAt = ?')
    values.push(Date.now())
    values.push(id)
    await this.db.run(`UPDATE db_credentials SET ${sets.join(', ')} WHERE id = ?`, ...values)
  }

  async deleteById(id: string): Promise<void> {
    await this.db.run(DB_CREDENTIAL_SQL.deleteById, id)
  }
}

export class InMemoryDbCredentialDao implements AsyncDbCredentialStore {
  private rows: Array<Omit<DbCredentialRecord, 'password' | 'token' | 'connStr'>> = []

  async findAllSafe(): Promise<Array<Omit<DbCredentialRecord, 'password' | 'token' | 'connStr'>>> {
    return [...this.rows]
  }

  async insert(
    id: string,
    credential: Partial<DbCredentialRecord> & { name: string; dbType: string }
  ): Promise<void> {
    if (this.rows.some((r) => r.name === credential.name)) {
      throw new Error(`DB credential name "${credential.name}" already exists`)
    }
    const now = Date.now()
    this.rows.push({
      id,
      name: credential.name,
      dbType: credential.dbType,
      host: credential.host ?? '',
      port: credential.port ?? 0,
      username: credential.username ?? '',
      database: credential.database ?? '',
      authType: credential.authType ?? 'password',
      readonly: credential.readonly !== false,
      metadata: credential.metadata ?? {},
      createdAt: now,
      updatedAt: now
    })
  }

  async update(id: string, fields: Partial<DbCredentialRecord>): Promise<void> {
    const idx = this.rows.findIndex((r) => r.id === id)
    if (idx === -1) return
    if (fields.name !== undefined && this.rows.some((r) => r.id !== id && r.name === fields.name)) {
      throw new Error(`DB credential name "${fields.name}" already exists`)
    }
    const prev = this.rows[idx]
    this.rows[idx] = {
      ...prev,
      ...(fields.name !== undefined ? { name: fields.name } : {}),
      ...(fields.dbType !== undefined ? { dbType: fields.dbType } : {}),
      ...(fields.host !== undefined ? { host: fields.host } : {}),
      ...(fields.port !== undefined ? { port: fields.port } : {}),
      ...(fields.username !== undefined ? { username: fields.username } : {}),
      ...(fields.database !== undefined ? { database: fields.database } : {}),
      ...(fields.authType !== undefined ? { authType: fields.authType } : {}),
      ...(fields.readonly !== undefined ? { readonly: fields.readonly } : {}),
      ...(fields.metadata !== undefined ? { metadata: fields.metadata } : {}),
      updatedAt: Date.now()
    }
  }

  async deleteById(id: string): Promise<void> {
    this.rows = this.rows.filter((r) => r.id !== id)
  }
}

// ─── telegram_bots ───────────────────────────────────────────────────────────

export interface TelegramBotRecord {
  id: string
  name: string
  token: string
  username: string
  allowedUsers: string
  metadata: string
  isEnabled: number
  createdAt: number
  updatedAt: number
}

export const TELEGRAM_BOT_SQL = {
  findAll: 'SELECT * FROM telegram_bots ORDER BY createdAt ASC',
  findById: 'SELECT * FROM telegram_bots WHERE id = ?',
  findEnabled: 'SELECT * FROM telegram_bots WHERE isEnabled = 1 ORDER BY createdAt ASC',
  insert: `INSERT INTO telegram_bots (id, name, token, username, allowedUsers, isEnabled, createdAt, updatedAt)
         VALUES (?, ?, ?, ?, '[]', 1, ?, ?)`,
  deleteById: 'DELETE FROM telegram_bots WHERE id = ?'
} as const

export class TelegramBotSqliteDao {
  constructor(
    private readonly db: SyncAuxSqlite,
    private readonly codec: SecretBoxCodec
  ) {}

  private decrypt<T extends TelegramBotRecord | undefined>(row: T): T {
    if (!row) return row
    return { ...row, token: this.codec.decryptOrEmpty(row.token) } as T
  }

  findAll(): TelegramBotRecord[] {
    return this.db.query<TelegramBotRecord>(TELEGRAM_BOT_SQL.findAll).map((r) => this.decrypt(r))
  }

  findById(id: string): TelegramBotRecord | undefined {
    return this.decrypt(this.db.query<TelegramBotRecord>(TELEGRAM_BOT_SQL.findById, [id])[0])
  }

  findEnabled(): TelegramBotRecord[] {
    return this.db
      .query<TelegramBotRecord>(TELEGRAM_BOT_SQL.findEnabled)
      .map((r) => this.decrypt(r))
  }

  pick<K extends keyof TelegramBotRecord>(
    id: string,
    fields: K[]
  ): Pick<TelegramBotRecord, K> | undefined {
    const columns = fields.map((f) => String(f)).join(', ')
    const row = this.db.query<Record<string, unknown>>(
      `SELECT ${columns} FROM telegram_bots WHERE id = ?`,
      [id]
    )[0]
    if (!row) return undefined
    if ('token' in row) row.token = this.codec.decryptOrEmpty(row.token as string)
    return row as Pick<TelegramBotRecord, K>
  }

  insert(bot: { id: string; name: string; token: string; username: string }): void {
    const now = Date.now()
    this.db.run(TELEGRAM_BOT_SQL.insert, [
      bot.id,
      bot.name,
      this.codec.encrypt(bot.token),
      bot.username,
      now,
      now
    ])
  }

  update(
    id: string,
    fields: Partial<{
      name: string
      token: string
      username: string
      allowedUsers: string
      isEnabled: number
    }>
  ): void {
    const sets: string[] = []
    const values: unknown[] = []
    if (fields.name !== undefined) {
      sets.push('name = ?')
      values.push(fields.name)
    }
    if (fields.token !== undefined) {
      sets.push('token = ?')
      values.push(this.codec.encrypt(fields.token))
    }
    if (fields.username !== undefined) {
      sets.push('username = ?')
      values.push(fields.username)
    }
    if (fields.allowedUsers !== undefined) {
      sets.push('allowedUsers = ?')
      values.push(fields.allowedUsers)
    }
    if (fields.isEnabled !== undefined) {
      sets.push('isEnabled = ?')
      values.push(fields.isEnabled)
    }
    if (sets.length === 0) return
    sets.push('updatedAt = ?')
    values.push(Date.now())
    values.push(id)
    this.db.run(`UPDATE telegram_bots SET ${sets.join(', ')} WHERE id = ?`, values)
  }

  deleteById(id: string): void {
    this.db.run(TELEGRAM_BOT_SQL.deleteById, [id])
  }
}

export interface AsyncTelegramBotStore {
  findAll(): Promise<TelegramBotRecord[]>
  findById(id: string): Promise<TelegramBotRecord | undefined>
  insert(bot: {
    id: string
    name: string
    token: string
    username: string
  }): Promise<TelegramBotRecord>
  update(
    id: string,
    fields: Partial<{
      name: string
      token: string
      username: string
      allowedUsers: string
      isEnabled: number
    }>
  ): Promise<void>
  deleteById(id: string): Promise<void>
}

export class AsyncTelegramBotSqliteDao implements AsyncTelegramBotStore {
  constructor(
    private readonly db: SqliteDatabase,
    private readonly codec: SecretBoxCodec | AsyncSecretBoxCodec = PASS_THROUGH_CODEC
  ) {}

  async findAll(): Promise<TelegramBotRecord[]> {
    const rows = await this.db.all<TelegramBotRecord>(TELEGRAM_BOT_SQL.findAll)
    return await Promise.all(
      rows.map(async (r) => ({ ...r, token: await this.codec.decryptOrEmpty(r.token) }))
    )
  }

  async findById(id: string): Promise<TelegramBotRecord | undefined> {
    const row = await this.db.get<TelegramBotRecord>(TELEGRAM_BOT_SQL.findById, id)
    if (!row) return undefined
    return { ...row, token: await this.codec.decryptOrEmpty(row.token) }
  }

  async insert(bot: {
    id: string
    name: string
    token: string
    username: string
  }): Promise<TelegramBotRecord> {
    const now = Date.now()
    await this.db.run(
      TELEGRAM_BOT_SQL.insert,
      bot.id,
      bot.name,
      await this.codec.encrypt(bot.token),
      bot.username,
      now,
      now
    )
    return {
      id: bot.id,
      name: bot.name,
      token: bot.token,
      username: bot.username,
      allowedUsers: '[]',
      isEnabled: 1,
      metadata: '{}',
      createdAt: now,
      updatedAt: now
    }
  }

  async update(
    id: string,
    fields: Partial<{
      name: string
      token: string
      username: string
      allowedUsers: string
      isEnabled: number
    }>
  ): Promise<void> {
    const sets: string[] = []
    const values: SqliteValue[] = []
    if (fields.name !== undefined) {
      sets.push('name = ?')
      values.push(fields.name)
    }
    if (fields.token !== undefined) {
      sets.push('token = ?')
      values.push(await this.codec.encrypt(fields.token))
    }
    if (fields.username !== undefined) {
      sets.push('username = ?')
      values.push(fields.username)
    }
    if (fields.allowedUsers !== undefined) {
      sets.push('allowedUsers = ?')
      values.push(fields.allowedUsers)
    }
    if (fields.isEnabled !== undefined) {
      sets.push('isEnabled = ?')
      values.push(fields.isEnabled)
    }
    if (sets.length === 0) return
    sets.push('updatedAt = ?')
    values.push(Date.now())
    values.push(id)
    await this.db.run(`UPDATE telegram_bots SET ${sets.join(', ')} WHERE id = ?`, ...values)
  }

  async deleteById(id: string): Promise<void> {
    await this.db.run(TELEGRAM_BOT_SQL.deleteById, id)
  }
}

export class InMemoryTelegramBotDao implements AsyncTelegramBotStore {
  private rows: TelegramBotRecord[] = []

  async findAll(): Promise<TelegramBotRecord[]> {
    return this.rows.map((r) => ({ ...r }))
  }

  async findById(id: string): Promise<TelegramBotRecord | undefined> {
    const row = this.rows.find((r) => r.id === id)
    return row ? { ...row } : undefined
  }

  async insert(bot: {
    id: string
    name: string
    token: string
    username: string
  }): Promise<TelegramBotRecord> {
    const now = Date.now()
    const record: TelegramBotRecord = {
      id: bot.id,
      name: bot.name,
      token: bot.token,
      username: bot.username,
      allowedUsers: '[]',
      isEnabled: 1,
      metadata: '{}',
      createdAt: now,
      updatedAt: now
    }
    this.rows = [...this.rows.filter((r) => r.id !== bot.id), record]
    return { ...record }
  }

  async update(
    id: string,
    fields: Partial<{
      name: string
      token: string
      username: string
      allowedUsers: string
      isEnabled: number
    }>
  ): Promise<void> {
    const idx = this.rows.findIndex((r) => r.id === id)
    if (idx < 0) return
    this.rows[idx] = {
      ...this.rows[idx],
      ...(fields.name !== undefined ? { name: fields.name } : {}),
      ...(fields.token !== undefined ? { token: fields.token } : {}),
      ...(fields.username !== undefined ? { username: fields.username } : {}),
      ...(fields.allowedUsers !== undefined ? { allowedUsers: fields.allowedUsers } : {}),
      ...(fields.isEnabled !== undefined ? { isEnabled: fields.isEnabled } : {}),
      updatedAt: Date.now()
    }
  }

  async deleteById(id: string): Promise<void> {
    this.rows = this.rows.filter((r) => r.id !== id)
  }
}

// ─── ssh_credentials ─────────────────────────────────────────────────────────

export type SshCredentialAuthType = 'key' | 'password'

export interface SshCredentialRecord {
  id: string
  name: string
  host: string
  port: number
  username: string
  authType: SshCredentialAuthType
  privateKey: string
  passphrase: string
  password: string
  jumpHostId: string | null
  description: string
  createdAt: number
  updatedAt: number
}

export interface SshCredentialSafeRecord {
  id: string
  name: string
  host: string
  port: number
  username: string
  authType: SshCredentialAuthType
  hasPrivateKey: boolean
  hasPassphrase: boolean
  hasPassword: boolean
  jumpHostId: string | null
  description: string
  createdAt: number
  updatedAt: number
}

interface SshCredentialRawRow {
  id: string
  name: string
  host: string
  port: number
  username: string
  authType: string
  privateKey: string
  passphrase: string
  password: string
  jumpHostId: string | null
  description: string
  createdAt: number
  updatedAt: number
}

interface SshCredentialSafeRawRow {
  id: string
  name: string
  host: string
  port: number
  username: string
  authType: string
  hasPrivateKey: number
  hasPassphrase: number
  hasPassword: number
  jumpHostId: string | null
  description: string
  createdAt: number
  updatedAt: number
}

const MAX_JUMP_HOST_DEPTH = 8

function normalizeSshAuthType(raw: string): SshCredentialAuthType {
  return raw === 'password' ? 'password' : 'key'
}

function normalizeSshPort(port: number | undefined): number {
  const n = port ?? 22
  if (!Number.isInteger(n) || n < 1 || n > 65535) {
    throw new Error(`Invalid SSH port: ${String(port)}`)
  }
  return n
}

function toSafeRecord(row: SshCredentialSafeRawRow): SshCredentialSafeRecord {
  return {
    id: row.id,
    name: row.name,
    host: row.host,
    port: row.port,
    username: row.username,
    authType: normalizeSshAuthType(row.authType),
    hasPrivateKey: row.hasPrivateKey === 1,
    hasPassphrase: row.hasPassphrase === 1,
    hasPassword: row.hasPassword === 1,
    jumpHostId: row.jumpHostId ?? null,
    description: row.description,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt
  }
}

function decodeSshCredentialRowSync(
  row: SshCredentialRawRow,
  codec: SecretBoxCodec
): SshCredentialRecord {
  return {
    ...row,
    authType: normalizeSshAuthType(row.authType),
    privateKey: codec.decryptOrEmpty(row.privateKey),
    passphrase: codec.decryptOrEmpty(row.passphrase),
    password: codec.decryptOrEmpty(row.password),
    jumpHostId: row.jumpHostId ?? null
  }
}

async function decodeSshCredentialRowAsync(
  row: SshCredentialRawRow,
  codec: AsyncSecretBoxCodec
): Promise<SshCredentialRecord> {
  return {
    ...row,
    authType: normalizeSshAuthType(row.authType),
    privateKey: await codec.decryptOrEmpty(row.privateKey),
    passphrase: await codec.decryptOrEmpty(row.passphrase),
    password: await codec.decryptOrEmpty(row.password),
    jumpHostId: row.jumpHostId ?? null
  }
}

function validateJumpHostChain(
  selfId: string,
  jumpHostId: string | null,
  lookupParent: (id: string) => { exists: boolean; jumpHostId: string | null }
): void {
  if (!jumpHostId) return
  if (jumpHostId === selfId) {
    throw new Error('SSH jump host cannot reference itself')
  }
  const visited = new Set<string>([selfId])
  let cursor: string | null = jumpHostId
  let depth = 0
  while (cursor) {
    if (visited.has(cursor)) {
      throw new Error('SSH jump host chain contains a cycle')
    }
    if (++depth > MAX_JUMP_HOST_DEPTH) {
      throw new Error(`SSH jump host chain exceeds maximum depth (${MAX_JUMP_HOST_DEPTH})`)
    }
    visited.add(cursor)
    const node = lookupParent(cursor)
    if (!node.exists) {
      throw new Error(`SSH jump host "${cursor}" does not exist`)
    }
    cursor = node.jumpHostId
  }
}

async function validateJumpHostChainAsync(
  selfId: string,
  jumpHostId: string | null,
  lookupParent: (id: string) => Promise<{ exists: boolean; jumpHostId: string | null }>
): Promise<void> {
  if (!jumpHostId) return
  if (jumpHostId === selfId) {
    throw new Error('SSH jump host cannot reference itself')
  }
  const visited = new Set<string>([selfId])
  let cursor: string | null = jumpHostId
  let depth = 0
  while (cursor) {
    if (visited.has(cursor)) {
      throw new Error('SSH jump host chain contains a cycle')
    }
    if (++depth > MAX_JUMP_HOST_DEPTH) {
      throw new Error(`SSH jump host chain exceeds maximum depth (${MAX_JUMP_HOST_DEPTH})`)
    }
    visited.add(cursor)
    const node = await lookupParent(cursor)
    if (!node.exists) {
      throw new Error(`SSH jump host "${cursor}" does not exist`)
    }
    cursor = node.jumpHostId
  }
}

export const SSH_CREDENTIAL_SQL = {
  findAll: 'SELECT * FROM ssh_credentials ORDER BY createdAt ASC',
  findAllSafe: `SELECT id, name, host, port, username, authType,
                CASE WHEN privateKey != '' THEN 1 ELSE 0 END AS hasPrivateKey,
                CASE WHEN passphrase != '' THEN 1 ELSE 0 END AS hasPassphrase,
                CASE WHEN password != '' THEN 1 ELSE 0 END AS hasPassword,
                jumpHostId, description, createdAt, updatedAt
         FROM ssh_credentials ORDER BY createdAt ASC`,
  findById: 'SELECT * FROM ssh_credentials WHERE id = ?',
  findByName: 'SELECT * FROM ssh_credentials WHERE name = ?',
  findIdByName: 'SELECT id FROM ssh_credentials WHERE name = ?',
  findJumpParent: 'SELECT jumpHostId FROM ssh_credentials WHERE id = ?',
  insert: `INSERT INTO ssh_credentials
         (id, name, host, port, username, authType, privateKey, passphrase, password, jumpHostId, description, createdAt, updatedAt)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  deleteById: 'DELETE FROM ssh_credentials WHERE id = ?'
} as const

export class SshCredentialSqliteDao {
  constructor(
    private readonly db: SyncAuxSqlite,
    private readonly codec: SecretBoxCodec
  ) {}

  findAll(): SshCredentialRecord[] {
    return this.db
      .query<SshCredentialRawRow>(SSH_CREDENTIAL_SQL.findAll)
      .map((r) => decodeSshCredentialRowSync(r, this.codec))
  }

  findAllSafe(): SshCredentialSafeRecord[] {
    return this.db.query<SshCredentialSafeRawRow>(SSH_CREDENTIAL_SQL.findAllSafe).map(toSafeRecord)
  }

  findById(id: string): SshCredentialRecord | undefined {
    const row = this.db.query<SshCredentialRawRow>(SSH_CREDENTIAL_SQL.findById, [id])[0]
    return row ? decodeSshCredentialRowSync(row, this.codec) : undefined
  }

  findByName(name: string): SshCredentialRecord | undefined {
    const row = this.db.query<SshCredentialRawRow>(SSH_CREDENTIAL_SQL.findByName, [name])[0]
    return row ? decodeSshCredentialRowSync(row, this.codec) : undefined
  }

  insert(
    id: string,
    credential: Partial<SshCredentialRecord> & { name: string; host: string; username: string }
  ): void {
    const name = credential.name.trim()
    if (!name) throw new Error('SSH host alias is required')
    const existing = this.db.query<{ id: string }>(SSH_CREDENTIAL_SQL.findIdByName, [name])[0]
    if (existing) throw new Error(`SSH host alias "${name}" already exists`)
    const port = normalizeSshPort(credential.port)
    const jumpHostId = credential.jumpHostId || null
    validateJumpHostChain(id, jumpHostId, (targetId) => {
      const row = this.db.query<{ jumpHostId: string | null }>(SSH_CREDENTIAL_SQL.findJumpParent, [
        targetId
      ])[0]
      return row
        ? { exists: true, jumpHostId: row.jumpHostId ?? null }
        : { exists: false, jumpHostId: null }
    })
    const now = Date.now()
    this.db.run(SSH_CREDENTIAL_SQL.insert, [
      id,
      name,
      credential.host.trim(),
      port,
      credential.username.trim(),
      normalizeSshAuthType(credential.authType ?? 'key'),
      credential.privateKey ? this.codec.encrypt(credential.privateKey) : '',
      credential.passphrase ? this.codec.encrypt(credential.passphrase) : '',
      credential.password ? this.codec.encrypt(credential.password) : '',
      jumpHostId,
      credential.description?.trim() ?? '',
      now,
      now
    ])
  }

  update(id: string, fields: Partial<SshCredentialRecord>): void {
    const sets: string[] = []
    const values: unknown[] = []
    if (fields.name !== undefined) {
      const name = fields.name.trim()
      if (!name) throw new Error('SSH host alias is required')
      const existing = this.db.query<{ id: string }>(SSH_CREDENTIAL_SQL.findIdByName, [name])[0]
      if (existing && existing.id !== id) {
        throw new Error(`SSH host alias "${name}" already exists`)
      }
      sets.push('name = ?')
      values.push(name)
    }
    if (fields.host !== undefined) {
      sets.push('host = ?')
      values.push(fields.host.trim())
    }
    if (fields.port !== undefined) {
      sets.push('port = ?')
      values.push(normalizeSshPort(fields.port))
    }
    if (fields.username !== undefined) {
      sets.push('username = ?')
      values.push(fields.username.trim())
    }
    if (fields.authType !== undefined) {
      sets.push('authType = ?')
      values.push(normalizeSshAuthType(fields.authType))
    }
    if (fields.privateKey !== undefined) {
      sets.push('privateKey = ?')
      values.push(fields.privateKey ? this.codec.encrypt(fields.privateKey) : '')
    }
    if (fields.passphrase !== undefined) {
      sets.push('passphrase = ?')
      values.push(fields.passphrase ? this.codec.encrypt(fields.passphrase) : '')
    }
    if (fields.password !== undefined) {
      sets.push('password = ?')
      values.push(fields.password ? this.codec.encrypt(fields.password) : '')
    }
    if (fields.jumpHostId !== undefined) {
      const jumpHostId = fields.jumpHostId || null
      validateJumpHostChain(id, jumpHostId, (targetId) => {
        const row = this.db.query<{ jumpHostId: string | null }>(
          SSH_CREDENTIAL_SQL.findJumpParent,
          [targetId]
        )[0]
        return row
          ? { exists: true, jumpHostId: row.jumpHostId ?? null }
          : { exists: false, jumpHostId: null }
      })
      sets.push('jumpHostId = ?')
      values.push(jumpHostId)
    }
    if (fields.description !== undefined) {
      sets.push('description = ?')
      values.push(fields.description.trim())
    }
    if (sets.length === 0) return
    sets.push('updatedAt = ?')
    values.push(Date.now())
    values.push(id)
    this.db.run(`UPDATE ssh_credentials SET ${sets.join(', ')} WHERE id = ?`, values)
  }

  deleteById(id: string): void {
    this.db.run(SSH_CREDENTIAL_SQL.deleteById, [id])
  }
}

export interface AsyncSshCredentialStore {
  findAllSafe(): Promise<SshCredentialSafeRecord[]>
  findById(id: string): Promise<SshCredentialRecord | undefined>
  insert(
    id: string,
    credential: Partial<SshCredentialRecord> & { name: string; host: string; username: string }
  ): Promise<void>
  update(id: string, fields: Partial<SshCredentialRecord>): Promise<void>
  deleteById(id: string): Promise<void>
}

export class AsyncSshCredentialSqliteDao implements AsyncSshCredentialStore {
  constructor(
    private readonly db: SqliteDatabase,
    private readonly codec: AsyncSecretBoxCodec = PASS_THROUGH_CODEC
  ) {}

  async findAllSafe(): Promise<SshCredentialSafeRecord[]> {
    const rows = await this.db.all<SshCredentialSafeRawRow>(SSH_CREDENTIAL_SQL.findAllSafe)
    return rows.map(toSafeRecord)
  }

  async findById(id: string): Promise<SshCredentialRecord | undefined> {
    const row = await this.db.get<SshCredentialRawRow>(SSH_CREDENTIAL_SQL.findById, id)
    return row ? decodeSshCredentialRowAsync(row, this.codec) : undefined
  }

  async insert(
    id: string,
    credential: Partial<SshCredentialRecord> & { name: string; host: string; username: string }
  ): Promise<void> {
    const name = credential.name.trim()
    if (!name) throw new Error('SSH host alias is required')
    const existing = await this.db.get<{ id: string }>(SSH_CREDENTIAL_SQL.findIdByName, name)
    if (existing) throw new Error(`SSH host alias "${name}" already exists`)
    const port = normalizeSshPort(credential.port)
    const jumpHostId = credential.jumpHostId || null
    await validateJumpHostChainAsync(id, jumpHostId, async (targetId) => {
      const row = await this.db.get<{ jumpHostId: string | null }>(
        SSH_CREDENTIAL_SQL.findJumpParent,
        targetId
      )
      return row
        ? { exists: true, jumpHostId: row.jumpHostId ?? null }
        : { exists: false, jumpHostId: null }
    })
    const now = Date.now()
    const encKey = credential.privateKey ? await this.codec.encrypt(credential.privateKey) : ''
    const encPassphrase = credential.passphrase
      ? await this.codec.encrypt(credential.passphrase)
      : ''
    const encPassword = credential.password ? await this.codec.encrypt(credential.password) : ''
    await this.db.run(
      SSH_CREDENTIAL_SQL.insert,
      id,
      name,
      credential.host.trim(),
      port,
      credential.username.trim(),
      normalizeSshAuthType(credential.authType ?? 'key'),
      encKey,
      encPassphrase,
      encPassword,
      jumpHostId,
      credential.description?.trim() ?? '',
      now,
      now
    )
  }

  async update(id: string, fields: Partial<SshCredentialRecord>): Promise<void> {
    const sets: string[] = []
    const values: SqliteValue[] = []
    if (fields.name !== undefined) {
      const name = fields.name.trim()
      if (!name) throw new Error('SSH host alias is required')
      const existing = await this.db.get<{ id: string }>(SSH_CREDENTIAL_SQL.findIdByName, name)
      if (existing && existing.id !== id) {
        throw new Error(`SSH host alias "${name}" already exists`)
      }
      sets.push('name = ?')
      values.push(name)
    }
    if (fields.host !== undefined) {
      sets.push('host = ?')
      values.push(fields.host.trim())
    }
    if (fields.port !== undefined) {
      sets.push('port = ?')
      values.push(normalizeSshPort(fields.port))
    }
    if (fields.username !== undefined) {
      sets.push('username = ?')
      values.push(fields.username.trim())
    }
    if (fields.authType !== undefined) {
      sets.push('authType = ?')
      values.push(normalizeSshAuthType(fields.authType))
    }
    if (fields.privateKey !== undefined) {
      sets.push('privateKey = ?')
      values.push(fields.privateKey ? await this.codec.encrypt(fields.privateKey) : '')
    }
    if (fields.passphrase !== undefined) {
      sets.push('passphrase = ?')
      values.push(fields.passphrase ? await this.codec.encrypt(fields.passphrase) : '')
    }
    if (fields.password !== undefined) {
      sets.push('password = ?')
      values.push(fields.password ? await this.codec.encrypt(fields.password) : '')
    }
    if (fields.jumpHostId !== undefined) {
      const jumpHostId = fields.jumpHostId || null
      await validateJumpHostChainAsync(id, jumpHostId, async (targetId) => {
        const row = await this.db.get<{ jumpHostId: string | null }>(
          SSH_CREDENTIAL_SQL.findJumpParent,
          targetId
        )
        return row
          ? { exists: true, jumpHostId: row.jumpHostId ?? null }
          : { exists: false, jumpHostId: null }
      })
      sets.push('jumpHostId = ?')
      values.push(jumpHostId)
    }
    if (fields.description !== undefined) {
      sets.push('description = ?')
      values.push(fields.description.trim())
    }
    if (sets.length === 0) return
    sets.push('updatedAt = ?')
    values.push(Date.now())
    values.push(id)
    await this.db.run(`UPDATE ssh_credentials SET ${sets.join(', ')} WHERE id = ?`, ...values)
  }

  async deleteById(id: string): Promise<void> {
    await this.db.run(SSH_CREDENTIAL_SQL.deleteById, id)
  }
}

export class InMemorySshCredentialDao implements AsyncSshCredentialStore {
  private rows: SshCredentialRecord[] = []

  async findAllSafe(): Promise<SshCredentialSafeRecord[]> {
    return this.rows.map((r) => ({
      id: r.id,
      name: r.name,
      host: r.host,
      port: r.port,
      username: r.username,
      authType: r.authType,
      hasPrivateKey: r.privateKey !== '',
      hasPassphrase: r.passphrase !== '',
      hasPassword: r.password !== '',
      jumpHostId: r.jumpHostId,
      description: r.description,
      createdAt: r.createdAt,
      updatedAt: r.updatedAt
    }))
  }

  async findById(id: string): Promise<SshCredentialRecord | undefined> {
    const row = this.rows.find((r) => r.id === id)
    return row ? { ...row } : undefined
  }

  async insert(
    id: string,
    credential: Partial<SshCredentialRecord> & { name: string; host: string; username: string }
  ): Promise<void> {
    const name = credential.name.trim()
    if (!name) throw new Error('SSH host alias is required')
    if (this.rows.some((r) => r.name === name)) {
      throw new Error(`SSH host alias "${name}" already exists`)
    }
    const port = normalizeSshPort(credential.port)
    const jumpHostId = credential.jumpHostId || null
    validateJumpHostChain(id, jumpHostId, (targetId) => {
      const found = this.rows.find((r) => r.id === targetId)
      return found
        ? { exists: true, jumpHostId: found.jumpHostId }
        : { exists: false, jumpHostId: null }
    })
    const now = Date.now()
    this.rows.push({
      id,
      name,
      host: credential.host.trim(),
      port,
      username: credential.username.trim(),
      authType: normalizeSshAuthType(credential.authType ?? 'key'),
      privateKey: credential.privateKey ?? '',
      passphrase: credential.passphrase ?? '',
      password: credential.password ?? '',
      jumpHostId,
      description: credential.description?.trim() ?? '',
      createdAt: now,
      updatedAt: now
    })
  }

  async update(id: string, fields: Partial<SshCredentialRecord>): Promise<void> {
    const idx = this.rows.findIndex((r) => r.id === id)
    if (idx === -1) return
    const prev = this.rows[idx]
    let nextName = prev.name
    if (fields.name !== undefined) {
      nextName = fields.name.trim()
      if (!nextName) throw new Error('SSH host alias is required')
      if (this.rows.some((r) => r.id !== id && r.name === nextName)) {
        throw new Error(`SSH host alias "${nextName}" already exists`)
      }
    }
    const nextPort = fields.port !== undefined ? normalizeSshPort(fields.port) : prev.port
    const nextJumpHostId =
      fields.jumpHostId !== undefined ? fields.jumpHostId || null : prev.jumpHostId
    if (fields.jumpHostId !== undefined) {
      validateJumpHostChain(id, nextJumpHostId, (targetId) => {
        const found = this.rows.find((r) => r.id === targetId)
        return found
          ? { exists: true, jumpHostId: found.jumpHostId }
          : { exists: false, jumpHostId: null }
      })
    }
    this.rows[idx] = {
      ...prev,
      name: nextName,
      ...(fields.host !== undefined ? { host: fields.host.trim() } : {}),
      port: nextPort,
      ...(fields.username !== undefined ? { username: fields.username.trim() } : {}),
      ...(fields.authType !== undefined ? { authType: normalizeSshAuthType(fields.authType) } : {}),
      ...(fields.privateKey !== undefined ? { privateKey: fields.privateKey } : {}),
      ...(fields.passphrase !== undefined ? { passphrase: fields.passphrase } : {}),
      ...(fields.password !== undefined ? { password: fields.password } : {}),
      jumpHostId: nextJumpHostId,
      ...(fields.description !== undefined ? { description: fields.description.trim() } : {}),
      updatedAt: Date.now()
    }
  }

  async deleteById(id: string): Promise<void> {
    this.rows = this.rows
      .filter((r) => r.id !== id)
      .map((r) => (r.jumpHostId === id ? { ...r, jumpHostId: null } : r))
  }
}
