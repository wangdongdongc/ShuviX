/**
 * HTTP 凭据（`http_credentials` 表）—— 桌面与 iOS 共用的加密存储、匹配与鉴权头构造。
 *
 * 安全契约：
 * - `secret` 只以 `SecretBoxCodec` 密文落库；`findAllSafe` 的 SQL 直接不 SELECT `secret` 列，仅回 `hasSecret`。
 * - 凭据匹配与组头规则全在本文件一份：按 `(host, pathPrefix)` 作用域 + 最长 pathPrefix 优先自动匹配；
 *   `httpsOnly` 默认禁止向非本机明文 HTTP 发送凭据。
 * - 本文件不挂任何 agent 工具；仅供 UI 管理接口与宿主 git 执行器内部使用。
 */
import type { SqliteDatabase } from '@earendil-works/chord/sqlite'
import type {
  HttpCredentialTestParams,
  HttpCredentialTestResult
} from '@shuvix/chat-protocol/types/httpCredential'
import type { AsyncSecretBoxCodec, SecretBoxCodec, SyncAuxSqlite } from './auxiliaryStores'

export type HttpCredentialKind = 'bearer' | 'basic' | 'header'

export const HTTP_CREDENTIAL_KINDS: readonly HttpCredentialKind[] = ['bearer', 'basic', 'header']

export interface HttpCredentialRecord {
  id: string
  name: string
  kind: HttpCredentialKind
  /** 归一化 `hostname` 或 `hostname:port`（小写，不含 scheme） */
  host: string
  /** 归一化路径前缀：空串 = 全主机，否则以 `/` 开头且无末尾 `/` */
  pathPrefix: string
  username: string
  headerName: string
  /** 内存中的明文（仅来自 findAll/findById 内部路径；绝不进 listSafe） */
  secret: string
  httpsOnly: boolean
  enabled: boolean
  description: string
  createdAt: number
  updatedAt: number
}

export interface HttpCredentialSafeRecord {
  id: string
  name: string
  kind: HttpCredentialKind
  host: string
  pathPrefix: string
  username: string
  headerName: string
  hasSecret: boolean
  httpsOnly: boolean
  enabled: boolean
  description: string
  createdAt: number
  updatedAt: number
}

export interface HttpCredentialInsertInput {
  name: string
  kind?: HttpCredentialKind
  host: string
  pathPrefix?: string
  username?: string
  headerName?: string
  secret: string
  httpsOnly?: boolean
  enabled?: boolean
  description?: string
}

export interface HttpCredentialUpdateInput {
  name?: string
  kind?: HttpCredentialKind
  host?: string
  pathPrefix?: string
  username?: string
  headerName?: string
  /** 留空或 undefined = 保留原密文 */
  secret?: string
  httpsOnly?: boolean
  enabled?: boolean
  description?: string
}

interface HttpCredentialSafeRawRow {
  id: string
  name: string
  kind: string
  host: string
  pathPrefix: string
  username: string
  headerName: string
  hasSecret: number
  httpsOnly: number
  enabled: number
  description: string
  createdAt: number
  updatedAt: number
}

interface HttpCredentialRawRow {
  id: string
  name: string
  kind: string
  host: string
  pathPrefix: string
  username: string
  headerName: string
  secret: string
  httpsOnly: number
  enabled: number
  description: string
  createdAt: number
  updatedAt: number
}

const HEADER_NAME_RE = /^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/

function normalizeKind(k: unknown): HttpCredentialKind {
  return k === 'basic' || k === 'header' ? k : 'bearer'
}

function hasWhitespaceOrControlChars(s: string): boolean {
  for (const ch of s) {
    const c = ch.charCodeAt(0)
    if (c <= 0x1f || c === 0x7f || /\s/.test(ch)) return true
  }
  return false
}

export function normalizeHttpCredentialPathPrefix(raw: string | undefined): string {
  const t = (raw ?? '').trim()
  if (!t || t === '/') return ''
  const withSlash = t.startsWith('/') ? t : `/${t}`
  const stripped = withSlash.replace(/\/+$/, '')
  if (!stripped || stripped === '/' || stripped.split('/').some((seg) => seg === '..')) {
    throw new Error(`Invalid credential path prefix: ${raw}`)
  }
  if (hasWhitespaceOrControlChars(stripped) || stripped.includes('?') || stripped.includes('#')) {
    throw new Error(`Invalid characters in credential path prefix: ${raw}`)
  }
  return stripped
}

/** 接受 `git.corp` / `git.corp:8443` / 完整 URL，返回归一 host；若输入是 URL 且未显式给 pathPrefix 可同时返回 URL 路径 */
export function normalizeHttpCredentialHost(rawHost: string): { host: string; urlPath?: string } {
  const trimmed = rawHost.trim()
  if (!trimmed) throw new Error('Credential host is required')
  if (hasWhitespaceOrControlChars(trimmed)) throw new Error(`Invalid credential host: ${rawHost}`)
  const candidate = trimmed.includes('://') ? trimmed : `https://${trimmed}`
  let u: URL
  try {
    u = new URL(candidate)
  } catch {
    throw new Error(`Invalid credential host or URL: ${rawHost}`)
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new Error('HTTP credential host must use http or https')
  }
  const host = u.host.toLowerCase()
  if (!host || host.endsWith(':')) throw new Error(`Invalid credential host: ${rawHost}`)
  return { host, urlPath: u.pathname && u.pathname !== '/' ? u.pathname : undefined }
}

export function matchesHttpPathPrefix(urlPath: string, prefix: string): boolean {
  if (!prefix) return true
  return urlPath === prefix || urlPath.startsWith(`${prefix}/`)
}

function isLocalHttpHostname(hostname: string): boolean {
  const h = hostname.toLowerCase()
  return h === 'localhost' || h === '127.0.0.1' || h === '[::1]' || h === '::1'
}

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'

function base64EncodeUtf8(s: string): string {
  const bytes = new TextEncoder().encode(s)
  let out = ''
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i]
    const b1 = i + 1 < bytes.length ? bytes[i + 1] : 0
    const b2 = i + 2 < bytes.length ? bytes[i + 2] : 0
    out += B64[b0 >> 2]
    out += B64[((b0 & 0x03) << 4) | (b1 >> 4)]
    out += i + 1 < bytes.length ? B64[((b1 & 0x0f) << 2) | (b2 >> 6)] : '='
    out += i + 2 < bytes.length ? B64[b2 & 0x3f] : '='
  }
  return out
}

/** 构造鉴权头（输入为已解密 secret）—— 纯函数、宿主无关 */
export function buildHttpCredentialHeaders(input: {
  kind: HttpCredentialKind
  username: string
  headerName: string
  secret: string
}): Record<string, string> {
  if (/[\r\n]/.test(input.secret) || /[\r\n]/.test(input.username)) {
    throw new Error('Credential secret contains invalid newline characters')
  }
  if (input.kind === 'bearer') {
    return { authorization: `Bearer ${input.secret}` }
  }
  if (input.kind === 'basic') {
    return { authorization: `Basic ${base64EncodeUtf8(`${input.username}:${input.secret}`)}` }
  }
  const header = input.headerName.trim()
  if (!header || !HEADER_NAME_RE.test(header)) {
    throw new Error(`Invalid HTTP credential header name: ${input.headerName}`)
  }
  return { [header]: input.secret }
}

/** 按 URL 从凭据列表里找最具体匹配（调用方传入的 records 为宿主内存内已解密的记录，仅在宿主侧使用） */
export function findMatchingHttpCredential(
  records: readonly HttpCredentialRecord[],
  targetUrl: string
): HttpCredentialRecord | undefined {
  let u: URL
  try {
    u = new URL(targetUrl)
  } catch {
    return undefined
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return undefined
  const host = u.host.toLowerCase()
  const path = u.pathname || '/'
  const candidates = records
    .filter(
      (r) => r.enabled && r.host.toLowerCase() === host && matchesHttpPathPrefix(path, r.pathPrefix)
    )
    .sort((a, b) => b.pathPrefix.length - a.pathPrefix.length || b.updatedAt - a.updatedAt)
  return candidates[0]
}

/** 匹配并组头：URL 无匹配凭据时返回 undefined；匹配到但触发 httpsOnly 明文保护时抛错拒绝发送 */
export function resolveHttpCredentialHeadersForUrl(
  records: readonly HttpCredentialRecord[],
  targetUrl: string
): Record<string, string> | undefined {
  const row = findMatchingHttpCredential(records, targetUrl)
  if (!row) return undefined
  const u = new URL(targetUrl)
  if (row.httpsOnly && u.protocol === 'http:' && !isLocalHttpHostname(u.hostname)) {
    throw new Error(
      `Credential "${row.name}" for ${row.host} is marked HTTPS-only and will not be sent over plain HTTP. Allow plain HTTP on this credential in Settings → Remote resources → Credentials if this is a trusted intranet.`
    )
  }
  return buildHttpCredentialHeaders(row)
}

/** UI 侧输入校验（返回错误 key 文案或 throw Error） */
function validateInputFields(input: {
  name: string
  kind: HttpCredentialKind
  username: string
  headerName: string
  secret?: string
  requireSecret: boolean
}): void {
  if (!input.name.trim()) throw new Error('Credential name is required')
  if (!HTTP_CREDENTIAL_KINDS.includes(input.kind))
    throw new Error(`Invalid credential kind: ${input.kind}`)
  if (input.kind === 'basic' && !input.username.trim()) {
    throw new Error('Username is required for Basic credentials')
  }
  if (input.kind === 'header') {
    const h = input.headerName.trim()
    if (!h || !HEADER_NAME_RE.test(h)) throw new Error(`Invalid header name: ${input.headerName}`)
  }
  if (input.requireSecret && !input.secret?.trim()) throw new Error('Secret is required')
}

function toSafeRecord(r: HttpCredentialSafeRawRow): HttpCredentialSafeRecord {
  return {
    id: r.id,
    name: r.name,
    kind: normalizeKind(r.kind),
    host: r.host,
    pathPrefix: r.pathPrefix,
    username: r.username,
    headerName: r.headerName,
    hasSecret: Boolean(r.hasSecret),
    httpsOnly: Boolean(r.httpsOnly),
    enabled: Boolean(r.enabled),
    description: r.description,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt
  }
}

export const HTTP_CREDENTIAL_SQL = {
  findAll: 'SELECT * FROM http_credentials ORDER BY createdAt ASC',
  findAllSafe: `SELECT id, name, kind, host, pathPrefix, username, headerName,
                CASE WHEN secret != '' THEN 1 ELSE 0 END AS hasSecret,
                httpsOnly, enabled, description, createdAt, updatedAt
         FROM http_credentials ORDER BY createdAt ASC`,
  findById: 'SELECT * FROM http_credentials WHERE id = ?',
  findIdByName: 'SELECT id FROM http_credentials WHERE name = ?',
  findIdByScope: 'SELECT id FROM http_credentials WHERE host = ? AND pathPrefix = ?',
  insert: `INSERT INTO http_credentials
         (id, name, kind, host, pathPrefix, username, headerName, secret, httpsOnly, enabled, description, createdAt, updatedAt)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  deleteById: 'DELETE FROM http_credentials WHERE id = ?'
} as const

function decodeRawSync(row: HttpCredentialRawRow, codec: SecretBoxCodec): HttpCredentialRecord {
  return {
    ...row,
    kind: normalizeKind(row.kind),
    secret: codec.decryptOrEmpty(row.secret),
    httpsOnly: Boolean(row.httpsOnly),
    enabled: Boolean(row.enabled)
  }
}

async function decodeRawAsync(
  row: HttpCredentialRawRow,
  codec: AsyncSecretBoxCodec
): Promise<HttpCredentialRecord> {
  return {
    ...row,
    kind: normalizeKind(row.kind),
    secret: await codec.decryptOrEmpty(row.secret),
    httpsOnly: Boolean(row.httpsOnly),
    enabled: Boolean(row.enabled)
  }
}

function normalizeInsertFields(input: HttpCredentialInsertInput): {
  name: string
  kind: HttpCredentialKind
  host: string
  pathPrefix: string
  username: string
  headerName: string
  secret: string
  httpsOnly: boolean
  enabled: boolean
  description: string
} {
  const kind = normalizeKind(input.kind)
  const { host, urlPath } = normalizeHttpCredentialHost(input.host)
  const pathPrefix = normalizeHttpCredentialPathPrefix(
    input.pathPrefix !== undefined && input.pathPrefix !== '' ? input.pathPrefix : urlPath
  )
  const username = (input.username ?? '').trim()
  const headerName = kind === 'header' ? (input.headerName || 'PRIVATE-TOKEN').trim() : ''
  validateInputFields({
    name: input.name,
    kind,
    username,
    headerName,
    secret: input.secret,
    requireSecret: true
  })
  return {
    name: input.name.trim(),
    kind,
    host,
    pathPrefix,
    username,
    headerName,
    secret: input.secret,
    httpsOnly: input.httpsOnly ?? true,
    enabled: input.enabled ?? true,
    description: (input.description ?? '').trim()
  }
}

const PASSTHRU_SYNC: SecretBoxCodec = { encrypt: (v) => v, decryptOrEmpty: (v) => v }
const PASSTHRU_ASYNC: AsyncSecretBoxCodec = { encrypt: (v) => v, decryptOrEmpty: (v) => v }

export class HttpCredentialSqliteDao {
  constructor(
    private readonly db: SyncAuxSqlite,
    private readonly codec: SecretBoxCodec = PASSTHRU_SYNC
  ) {}

  findAll(): HttpCredentialRecord[] {
    const rows = this.db.query<HttpCredentialRawRow>(HTTP_CREDENTIAL_SQL.findAll)
    return rows.map((r) => decodeRawSync(r, this.codec))
  }

  findAllSafe(): HttpCredentialSafeRecord[] {
    return this.db
      .query<HttpCredentialSafeRawRow>(HTTP_CREDENTIAL_SQL.findAllSafe)
      .map(toSafeRecord)
  }

  findById(id: string): HttpCredentialRecord | undefined {
    const row = this.db.query<HttpCredentialRawRow>(HTTP_CREDENTIAL_SQL.findById, [id])[0]
    return row ? decodeRawSync(row, this.codec) : undefined
  }

  insert(id: string, input: HttpCredentialInsertInput): void {
    const f = normalizeInsertFields(input)
    const dupName = this.db.query<{ id: string }>(HTTP_CREDENTIAL_SQL.findIdByName, [f.name])[0]
    if (dupName) throw new Error(`HTTP credential name "${f.name}" already exists`)
    const dupScope = this.db.query<{ id: string }>(HTTP_CREDENTIAL_SQL.findIdByScope, [
      f.host,
      f.pathPrefix
    ])[0]
    if (dupScope) {
      throw new Error(
        `An HTTP credential for ${f.host}${f.pathPrefix} already exists; edit that entry instead`
      )
    }
    const now = Date.now()
    this.db.run(HTTP_CREDENTIAL_SQL.insert, [
      id,
      f.name,
      f.kind,
      f.host,
      f.pathPrefix,
      f.username,
      f.headerName,
      this.codec.encrypt(f.secret),
      f.httpsOnly ? 1 : 0,
      f.enabled ? 1 : 0,
      f.description,
      now,
      now
    ])
  }

  update(id: string, fields: HttpCredentialUpdateInput): void {
    const current = this.findById(id)
    if (!current) throw new Error('HTTP credential not found')
    const merged = normalizeInsertFields({
      name: fields.name ?? current.name,
      kind: fields.kind ?? current.kind,
      host: fields.host ?? current.host,
      pathPrefix: fields.pathPrefix ?? current.pathPrefix,
      username: fields.username ?? current.username,
      headerName: fields.headerName ?? current.headerName,
      secret: current.secret,
      httpsOnly: fields.httpsOnly ?? current.httpsOnly,
      enabled: fields.enabled ?? current.enabled,
      description: fields.description ?? current.description
    })
    if (merged.name !== current.name) {
      const dup = this.db.query<{ id: string }>(HTTP_CREDENTIAL_SQL.findIdByName, [merged.name])[0]
      if (dup && dup.id !== id)
        throw new Error(`HTTP credential name "${merged.name}" already exists`)
    }
    if (merged.host !== current.host || merged.pathPrefix !== current.pathPrefix) {
      const dup = this.db.query<{ id: string }>(HTTP_CREDENTIAL_SQL.findIdByScope, [
        merged.host,
        merged.pathPrefix
      ])[0]
      if (dup && dup.id !== id) {
        throw new Error(`An HTTP credential for ${merged.host}${merged.pathPrefix} already exists`)
      }
    }
    const nextSecret =
      fields.secret !== undefined && fields.secret !== '' ? fields.secret : current.secret
    if (fields.secret !== undefined && fields.secret !== '') {
      validateInputFields({
        name: merged.name,
        kind: merged.kind,
        username: merged.username,
        headerName: merged.headerName,
        secret: nextSecret,
        requireSecret: true
      })
    }
    this.db.run(
      `UPDATE http_credentials SET name = ?, kind = ?, host = ?, pathPrefix = ?, username = ?, headerName = ?, secret = ?, httpsOnly = ?, enabled = ?, description = ?, updatedAt = ? WHERE id = ?`,
      [
        merged.name,
        merged.kind,
        merged.host,
        merged.pathPrefix,
        merged.username,
        merged.headerName,
        this.codec.encrypt(nextSecret),
        merged.httpsOnly ? 1 : 0,
        merged.enabled ? 1 : 0,
        merged.description,
        Date.now(),
        id
      ]
    )
  }

  deleteById(id: string): void {
    this.db.run(HTTP_CREDENTIAL_SQL.deleteById, [id])
  }
}

export interface AsyncHttpCredentialStore {
  findAll(): Promise<HttpCredentialRecord[]>
  findAllSafe(): Promise<HttpCredentialSafeRecord[]>
  findById(id: string): Promise<HttpCredentialRecord | undefined>
  insert(id: string, input: HttpCredentialInsertInput): Promise<void>
  update(id: string, fields: HttpCredentialUpdateInput): Promise<void>
  deleteById(id: string): Promise<void>
}

export class AsyncHttpCredentialSqliteDao implements AsyncHttpCredentialStore {
  constructor(
    private readonly db: SqliteDatabase,
    private readonly codec: AsyncSecretBoxCodec = PASSTHRU_ASYNC
  ) {}

  async findAll(): Promise<HttpCredentialRecord[]> {
    const rows = await this.db.all<HttpCredentialRawRow>(HTTP_CREDENTIAL_SQL.findAll)
    return Promise.all(rows.map((r) => decodeRawAsync(r, this.codec)))
  }

  async findAllSafe(): Promise<HttpCredentialSafeRecord[]> {
    const rows = await this.db.all<HttpCredentialSafeRawRow>(HTTP_CREDENTIAL_SQL.findAllSafe)
    return rows.map(toSafeRecord)
  }

  async findById(id: string): Promise<HttpCredentialRecord | undefined> {
    const row = await this.db.get<HttpCredentialRawRow>(HTTP_CREDENTIAL_SQL.findById, id)
    return row ? decodeRawAsync(row, this.codec) : undefined
  }

  async insert(id: string, input: HttpCredentialInsertInput): Promise<void> {
    const f = normalizeInsertFields(input)
    const dupName = await this.db.get<{ id: string }>(HTTP_CREDENTIAL_SQL.findIdByName, f.name)
    if (dupName) throw new Error(`HTTP credential name "${f.name}" already exists`)
    const dupScope = await this.db.get<{ id: string }>(
      HTTP_CREDENTIAL_SQL.findIdByScope,
      f.host,
      f.pathPrefix
    )
    if (dupScope) {
      throw new Error(
        `An HTTP credential for ${f.host}${f.pathPrefix} already exists; edit that entry instead`
      )
    }
    const now = Date.now()
    const enc = await this.codec.encrypt(f.secret)
    await this.db.run(
      HTTP_CREDENTIAL_SQL.insert,
      id,
      f.name,
      f.kind,
      f.host,
      f.pathPrefix,
      f.username,
      f.headerName,
      enc,
      f.httpsOnly ? 1 : 0,
      f.enabled ? 1 : 0,
      f.description,
      now,
      now
    )
  }

  async update(id: string, fields: HttpCredentialUpdateInput): Promise<void> {
    const current = await this.findById(id)
    if (!current) throw new Error('HTTP credential not found')
    const merged = normalizeInsertFields({
      name: fields.name ?? current.name,
      kind: fields.kind ?? current.kind,
      host: fields.host ?? current.host,
      pathPrefix: fields.pathPrefix ?? current.pathPrefix,
      username: fields.username ?? current.username,
      headerName: fields.headerName ?? current.headerName,
      secret: current.secret,
      httpsOnly: fields.httpsOnly ?? current.httpsOnly,
      enabled: fields.enabled ?? current.enabled,
      description: fields.description ?? current.description
    })
    if (merged.name !== current.name) {
      const dup = await this.db.get<{ id: string }>(HTTP_CREDENTIAL_SQL.findIdByName, merged.name)
      if (dup && dup.id !== id)
        throw new Error(`HTTP credential name "${merged.name}" already exists`)
    }
    if (merged.host !== current.host || merged.pathPrefix !== current.pathPrefix) {
      const dup = await this.db.get<{ id: string }>(
        HTTP_CREDENTIAL_SQL.findIdByScope,
        merged.host,
        merged.pathPrefix
      )
      if (dup && dup.id !== id) {
        throw new Error(`An HTTP credential for ${merged.host}${merged.pathPrefix} already exists`)
      }
    }
    const nextSecret =
      fields.secret !== undefined && fields.secret !== '' ? fields.secret : current.secret
    const enc = await this.codec.encrypt(nextSecret)
    await this.db.run(
      `UPDATE http_credentials SET name = ?, kind = ?, host = ?, pathPrefix = ?, username = ?, headerName = ?, secret = ?, httpsOnly = ?, enabled = ?, description = ?, updatedAt = ? WHERE id = ?`,
      merged.name,
      merged.kind,
      merged.host,
      merged.pathPrefix,
      merged.username,
      merged.headerName,
      enc,
      merged.httpsOnly ? 1 : 0,
      merged.enabled ? 1 : 0,
      merged.description,
      Date.now(),
      id
    )
  }

  async deleteById(id: string): Promise<void> {
    await this.db.run(HTTP_CREDENTIAL_SQL.deleteById, id)
  }
}

export interface HttpCredentialReadable {
  findAll(): HttpCredentialRecord[] | Promise<HttpCredentialRecord[]>
}

/**
 * 供宿主 `git` 工具 `resolveHttp` 端口与前置远端状态检查复用的自动凭据解析器。
 * 每次调用实时查 DAO 解密（不缓存明文，UI 改密后下一次请求立即生效）。
 */
export function createHttpCredentialAuthResolver(
  store: HttpCredentialReadable
): (url: string) => Promise<Record<string, string> | undefined> {
  return async (url: string) => {
    const records = await store.findAll()
    return resolveHttpCredentialHeadersForUrl(records, url)
  }
}

function redactSecretInText(text: string, secret: string): string {
  if (!secret) return text
  return text.split(secret).join('***')
}

export interface HttpTestPerformRequestArgs {
  url: string
  method: 'GET'
  headers: Record<string, string>
  timeoutMs: number
}

/**
 * HTTP 凭据测试连接（共享业务规则，宿主注入底层网络执行器）：
 * - secret 解析：表单新填的 `secret` 优先；留空且给了 `id` 时从 store 读已存解密值（不回传前端）。
 * - 探测 URL：给了 `testRepoPath` 时请求 `<scheme>://<host><pathPrefix?>/<repo>/info/refs?service=git-upload-pack`，
 *   否则请求 `<scheme>://<host><pathPrefix?>/`。
 */
export async function testHttpCredentialConnection(
  params: HttpCredentialTestParams,
  store: {
    findById(
      id: string
    ): HttpCredentialRecord | undefined | Promise<HttpCredentialRecord | undefined>
  },
  performRequest: (
    args: HttpTestPerformRequestArgs
  ) => Promise<{ status: number; statusText?: string }>
): Promise<HttpCredentialTestResult> {
  const startedAt = Date.now()
  let secretUsed = ''
  try {
    const saved = params.id ? await store.findById(params.id) : undefined
    const secret = params.secret && params.secret !== '' ? params.secret : (saved?.secret ?? '')
    secretUsed = secret
    const kind = normalizeKind(params.kind ?? saved?.kind ?? 'bearer')
    if (!secret) {
      return { success: false, error: 'Secret is required to test an HTTP credential' }
    }
    const { host, urlPath } = normalizeHttpCredentialHost(params.host)
    const rawPrefix = params.pathPrefix !== undefined ? params.pathPrefix : urlPath
    const pathPrefix = normalizeHttpCredentialPathPrefix(rawPrefix)
    const username = params.username ?? saved?.username ?? ''
    const headerName = params.headerName ?? saved?.headerName ?? ''
    const headers = buildHttpCredentialHeaders({ kind, username, headerName, secret })
    const scheme = params.scheme ?? 'https'
    if (
      scheme === 'http' &&
      (params.httpsOnly ?? saved?.httpsOnly ?? true) &&
      !isLocalHttpHostname(new URL(`http://${host}`).hostname)
    ) {
      return {
        success: false,
        error:
          'HTTPS-only credential is blocked on plain HTTP. Enable plain HTTP on this credential or use HTTPS.'
      }
    }

    const repoPath = (params.testRepoPath ?? '').trim().replace(/^\/+|\/+$/g, '')
    const prefixClean = pathPrefix ? pathPrefix.replace(/\/+$/, '') : ''
    const basePath = repoPath ? `${prefixClean}/${repoPath}` : prefixClean
    const probeUrl = repoPath
      ? `${scheme}://${host}${basePath}/info/refs?service=git-upload-pack`
      : `${scheme}://${host}${basePath}/`

    const resp = await performRequest({
      url: probeUrl,
      method: 'GET',
      headers,
      timeoutMs: 15_000
    })
    const latencyMs = Date.now() - startedAt
    if (resp.status === 200) {
      return { success: true, reachable: true, status: 200, latencyMs }
    }
    if (resp.status === 401 || resp.status === 403) {
      return {
        success: false,
        reachable: true,
        status: resp.status,
        latencyMs,
        error: `Authentication failed (HTTP ${resp.status}). Check the token/secret and its repository permissions.${
          kind === 'bearer' && host.toLowerCase().endsWith('github.com')
            ? ' GitHub git endpoints expect Basic auth (username + token) rather than a Bearer header — switch Auth method to Basic.'
            : ''
        }`
      }
    }
    return {
      success: false,
      reachable: true,
      status: resp.status,
      latencyMs,
      error: `Reached ${host} (HTTP ${resp.status}) — credential was not rejected; check the test repository path.`
    }
  } catch (err) {
    const msg = redactSecretInText(err instanceof Error ? err.message : String(err), secretUsed)
    return { success: false, error: msg, latencyMs: Date.now() - startedAt }
  }
}

function toSafeFromRaw(r: HttpCredentialRawRow): HttpCredentialSafeRecord {
  return toSafeRecord({
    id: r.id,
    name: r.name,
    kind: r.kind,
    host: r.host,
    pathPrefix: r.pathPrefix,
    username: r.username,
    headerName: r.headerName,
    hasSecret: r.secret !== '' ? 1 : 0,
    httpsOnly: r.httpsOnly,
    enabled: r.enabled,
    description: r.description,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt
  })
}

/** 与 SQLite DAO 同契约的纯内存实现（iOS preview 单测用） */
export class InMemoryHttpCredentialStore implements AsyncHttpCredentialStore {
  private readonly rows = new Map<string, HttpCredentialRawRow>()

  constructor(private readonly codec: AsyncSecretBoxCodec = PASSTHRU_ASYNC) {}

  async findAll(): Promise<HttpCredentialRecord[]> {
    return Promise.all([...this.rows.values()].map((r) => decodeRawAsync({ ...r }, this.codec)))
  }

  async findAllSafe(): Promise<HttpCredentialSafeRecord[]> {
    return [...this.rows.values()].sort((a, b) => a.createdAt - b.createdAt).map(toSafeFromRaw)
  }

  async findById(id: string): Promise<HttpCredentialRecord | undefined> {
    const r = this.rows.get(id)
    return r ? decodeRawAsync({ ...r }, this.codec) : undefined
  }

  async insert(id: string, input: HttpCredentialInsertInput): Promise<void> {
    const f = normalizeInsertFields(input)
    for (const r of this.rows.values()) {
      if (r.name === f.name) throw new Error(`HTTP credential name "${f.name}" already exists`)
      if (r.host === f.host && r.pathPrefix === f.pathPrefix) {
        throw new Error(`An HTTP credential for ${f.host}${f.pathPrefix} already exists`)
      }
    }
    const now = Date.now()
    this.rows.set(id, {
      id,
      name: f.name,
      kind: f.kind,
      host: f.host,
      pathPrefix: f.pathPrefix,
      username: f.username,
      headerName: f.headerName,
      secret: await this.codec.encrypt(f.secret),
      httpsOnly: f.httpsOnly ? 1 : 0,
      enabled: f.enabled ? 1 : 0,
      description: f.description,
      createdAt: now,
      updatedAt: now
    })
  }

  async update(id: string, fields: HttpCredentialUpdateInput): Promise<void> {
    const cur = this.rows.get(id)
    if (!cur) throw new Error('HTTP credential not found')
    const current = await decodeRawAsync(cur, this.codec)
    const merged = normalizeInsertFields({
      name: fields.name ?? current.name,
      kind: fields.kind ?? current.kind,
      host: fields.host ?? current.host,
      pathPrefix: fields.pathPrefix ?? current.pathPrefix,
      username: fields.username ?? current.username,
      headerName: fields.headerName ?? current.headerName,
      secret: current.secret,
      httpsOnly: fields.httpsOnly ?? current.httpsOnly,
      enabled: fields.enabled ?? current.enabled,
      description: fields.description ?? current.description
    })
    for (const r of this.rows.values()) {
      if (r.id !== id && r.name === merged.name)
        throw new Error(`HTTP credential name "${merged.name}" already exists`)
      if (r.id !== id && r.host === merged.host && r.pathPrefix === merged.pathPrefix) {
        throw new Error(`An HTTP credential for ${merged.host}${merged.pathPrefix} already exists`)
      }
    }
    const nextSecret =
      fields.secret !== undefined && fields.secret !== '' ? fields.secret : current.secret
    this.rows.set(id, {
      ...cur,
      name: merged.name,
      kind: merged.kind,
      host: merged.host,
      pathPrefix: merged.pathPrefix,
      username: merged.username,
      headerName: merged.headerName,
      secret: await this.codec.encrypt(nextSecret),
      httpsOnly: merged.httpsOnly ? 1 : 0,
      enabled: merged.enabled ? 1 : 0,
      description: merged.description,
      updatedAt: Date.now()
    })
  }

  async deleteById(id: string): Promise<void> {
    this.rows.delete(id)
  }
}
