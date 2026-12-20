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
    'SELECT id, name, dbType, host, port, username, database, readonly, metadata, createdAt, updatedAt FROM db_credentials ORDER BY createdAt ASC',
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
  deleteById(id: string): Promise<void>
}

export class AsyncDbCredentialSqliteDao implements AsyncDbCredentialStore {
  constructor(private readonly db: SqliteDatabase) {}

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

  async deleteById(id: string): Promise<void> {
    await this.db.run(DB_CREDENTIAL_SQL.deleteById, id)
  }
}

export class InMemoryDbCredentialDao implements AsyncDbCredentialStore {
  private rows: Array<Omit<DbCredentialRecord, 'password' | 'token' | 'connStr'>> = []

  async findAllSafe(): Promise<Array<Omit<DbCredentialRecord, 'password' | 'token' | 'connStr'>>> {
    return [...this.rows]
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
  deleteById(id: string): Promise<void>
}

export class AsyncTelegramBotSqliteDao implements AsyncTelegramBotStore {
  constructor(
    private readonly db: SqliteDatabase,
    private readonly codec: SecretBoxCodec = PASS_THROUGH_CODEC
  ) {}

  async findAll(): Promise<TelegramBotRecord[]> {
    const rows = await this.db.all<TelegramBotRecord>(TELEGRAM_BOT_SQL.findAll)
    return rows.map((r) => ({ ...r, token: this.codec.decryptOrEmpty(r.token) }))
  }

  async deleteById(id: string): Promise<void> {
    await this.db.run(TELEGRAM_BOT_SQL.deleteById, id)
  }
}

export class InMemoryTelegramBotDao implements AsyncTelegramBotStore {
  private rows: TelegramBotRecord[] = []

  async findAll(): Promise<TelegramBotRecord[]> {
    return [...this.rows]
  }

  async deleteById(id: string): Promise<void> {
    this.rows = this.rows.filter((r) => r.id !== id)
  }
}
