import type {
  Session as ProtocolSession,
  SessionCreateParams,
  SessionModelSelection,
  SessionSettings as ProtocolSessionSettings
} from '@shuvix/chat-protocol/chatApi'
import { isHiddenProjectId } from '@shuvix/chat-protocol/hiddenProjects'
import { isBotSessionSettings, workProjectOf } from '@shuvix/chat-protocol/botSession'
import {
  CURRENT_SESSION_STORAGE_KIND,
  storageKindOf
} from '@shuvix/chat-protocol/sessionStorageKind'
import { ProjectMembershipBlockedError } from './projectTypes'

export type { SessionCreateParams, SessionModelSelection }

/**
 * Settings persisted in `sessions.settings`. This is the protocol shape plus the desktop
 * settings that predate the protocol extraction; all hosts use the same JSON patch semantics.
 */
export interface SessionSettings extends ProtocolSessionSettings {
  runtimeEnvSwitchedAt?: number
  tempDirOwner?: string
  userWordsThrough?: number
}

export interface Session extends Omit<ProtocolSession, 'settings'> {
  settings: SessionSettings
}

export interface SessionRow {
  id: string
  title: string
  projectId: string | null
  parentId: string | null
  storageKind: string
  settings: string
  createdAt: number
  updatedAt: number
  lastActiveAt: number
}

export type SessionWriteValue = string | number | null

export interface SessionStatement {
  sql: string
  values: SessionWriteValue[]
}

export interface SessionWriteOptions {
  /** Exact hidden carrier admitted for an internal note, validated against hidden IDs. */
  trustedVirtualCarrierId?: string | null
  /** Current membership expected by a move; prevents stale reads from overwriting a later move. */
  expectedProjectId?: string | null
}

export interface PrepareNewSessionInput {
  id: string
  title?: string | null
  defaultTitle: string
  projectId?: string | null
  parentId?: string | null
  settings?: SessionSettings
  storageKind?: string
  now: number
}

export interface PreparedSettingsPatch {
  entries: Array<[string, unknown]>
  setClauses: string
  values: SessionWriteValue[]
}

export interface SessionDeletionPlan {
  rootSessionId: string
  scopeProjectId: string | null
  /** Children first, root last; only sessions that satisfy the scope are included. */
  sessionIds: string[]
}

/**
 * Minimal host-persisted intent for a delete that is in progress. Hosts keep this alongside
 * their existing serialized JSON metadata (never as a second session source): only ids/scope
 * needed to resume idempotent cleanup after a failed write or process exit.
 */
export interface PendingSessionDeletion {
  sessionIds: string[]
  scopeProjectId?: string | null
  createdAt?: number
}

/** Host hook over its small pending-deletion list (kept outside the sessions table). */
export interface SessionPendingDeletionStore {
  list(): readonly PendingSessionDeletion[] | Promise<readonly PendingSessionDeletion[]>
  write(record: PendingSessionDeletion): void | Promise<void>
  remove(record: PendingSessionDeletion): void | Promise<void>
}

/**
 * Host hook called after the deletion plan is confirmed and before runtime/transcript cleanup
 * starts. `seal` must verify current ownership/scope again under the host's mutation
 * serialization and block opens, moves and new children for every planned id until cleanup is
 * committed or explicitly released.
 */
export interface SessionDeletionFence {
  seal(plan: SessionDeletionPlan): void | Promise<void>
  release?(plan: SessionDeletionPlan): void | Promise<void>
}

/** Bot sessions and workProject references stay with their bot/project context, never become members. */
export function isSessionProjectMembershipAllowed(
  settings: SessionSettings | undefined | null
): boolean {
  return !isBotSessionSettings(settings) && !workProjectOf(settings)
}

export class SessionProjectMembershipNotAllowedError extends Error {
  constructor(readonly sessionId: string) {
    super(`Session ${sessionId} cannot be assigned to a project`)
    this.name = 'SessionProjectMembershipNotAllowedError'
  }
}

export class SessionDeleteIncompleteError extends Error {
  constructor(readonly sessionIds: readonly string[]) {
    super(`Session delete was not applied for every target: ${sessionIds.join(', ')}`)
    this.name = 'SessionDeleteIncompleteError'
  }
}

export class SessionWriteNotAppliedError extends Error {
  constructor(readonly sessionId: string) {
    super(`Session update was not applied: ${sessionId}`)
    this.name = 'SessionWriteNotAppliedError'
  }
}

export class SessionProjectConflictError extends Error {
  constructor(
    readonly sessionId: string,
    readonly expectedProjectId: string | null
  ) {
    super(`Session ${sessionId} no longer belongs to project ${String(expectedProjectId)}`)
    this.name = 'SessionProjectConflictError'
  }
}

const COLUMNS =
  'id, title, projectId, parentId, storageKind, settings, createdAt, updatedAt, lastActiveAt'

function parseSessionSettings(json: string | undefined | null): SessionSettings {
  try {
    return JSON.parse(json || '{}') as SessionSettings
  } catch {
    return {}
  }
}

export function cloneSessionSettings(
  settings: SessionSettings | undefined | null
): SessionSettings {
  if (!settings) return {}
  return JSON.parse(JSON.stringify(settings)) as SessionSettings
}

export function decodeSessionRow(row: SessionRow): Session {
  const { settings, ...rest } = row
  return { ...rest, settings: parseSessionSettings(settings) }
}

export function encodeSessionRow(session: Session): SessionRow {
  return {
    id: session.id,
    title: session.title,
    projectId: session.projectId ?? null,
    parentId: session.parentId ?? null,
    storageKind: storageKindOf(session),
    settings: JSON.stringify(session.settings ?? {}),
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
    lastActiveAt: session.lastActiveAt
  }
}

/** Shared defaults for a newly created persistent session. */
export function prepareNewSession(input: PrepareNewSessionInput): Session {
  return {
    id: input.id,
    title: input.title ?? input.defaultTitle,
    projectId: input.projectId ?? null,
    parentId: input.parentId ?? null,
    storageKind: input.storageKind ?? CURRENT_SESSION_STORAGE_KIND,
    settings: cloneSessionSettings(input.settings ?? {}),
    createdAt: input.now,
    updatedAt: input.now,
    lastActiveAt: input.now
  }
}

export function sortSessionsByActivity(a: Session, b: Session): number {
  return b.lastActiveAt - a.lastActiveAt
}

/** Same JSON patch encoding the legacy desktop DAO used, now shared with the async DAO. */
export function buildJsonPatch(patch: Record<string, unknown>): {
  setClauses: string
  values: SessionWriteValue[]
} {
  const entries = Object.entries(patch).filter(([, value]) => value !== undefined)
  const setClauses = entries
    .map(([key, value]) => {
      const needsJson = typeof value === 'boolean' || (typeof value === 'object' && value !== null)
      return needsJson ? `'$.${key}', json(?)` : `'$.${key}', ?`
    })
    .join(', ')
  const values = entries.map(([, value]) => {
    if (typeof value === 'boolean') return JSON.stringify(value)
    if (typeof value === 'object' && value !== null) return JSON.stringify(value)
    return value as SessionWriteValue
  })
  return { setClauses, values }
}

export function prepareSettingsPatch(patch: SessionSettings | undefined): PreparedSettingsPatch {
  const entries = Object.entries(patch ?? {}).filter(([, value]) => value !== undefined)
  if (entries.length === 0) return { entries: [], setClauses: '', values: [] }
  const { setClauses, values } = buildJsonPatch(Object.fromEntries(entries))
  return { entries, setClauses, values }
}

export function applySettingsPatch(
  session: Session,
  patch: SessionSettings | undefined,
  now: number
): { session: Session; changed: boolean } {
  const prepared = prepareSettingsPatch(patch)
  if (prepared.entries.length === 0) return { session, changed: false }
  const settings = cloneSessionSettings(session.settings)
  for (const [key, value] of prepared.entries) {
    ;(settings as Record<string, unknown>)[key] = JSON.parse(JSON.stringify(value))
  }
  return {
    session: { ...session, settings, updatedAt: now },
    changed: true
  }
}

export function applySettingsKeysRemoval(
  session: Session,
  keys: readonly string[],
  now: number
): { session: Session; changed: boolean } {
  const valid = keys.filter((key) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(key))
  if (valid.length === 0) return { session, changed: false }
  const settings = cloneSessionSettings(session.settings)
  for (const key of valid) {
    delete (settings as Record<string, unknown>)[key]
  }
  return {
    session: { ...session, settings, updatedAt: now },
    changed: true
  }
}

export function applyRename(
  session: Session,
  title: string,
  titleOrigin: 'user' | 'auto' | undefined,
  now: number
): Session {
  const next: Session = { ...session, title, updatedAt: now }
  if (titleOrigin !== undefined) {
    next.settings = { ...cloneSessionSettings(session.settings), titleOrigin }
  } else {
    next.settings = cloneSessionSettings(session.settings)
  }
  return next
}

export function applyProjectChange(
  session: Session,
  projectId: string | null,
  now: number
): Session {
  return { ...session, projectId, updatedAt: now }
}

export function applyTouch(session: Session, now: number): Session {
  return { ...session, updatedAt: now }
}

export function applyTouchActive(session: Session, now: number): Session {
  return { ...session, lastActiveAt: now }
}

export function applyStorageKind(session: Session, storageKind: string, now: number): Session {
  return { ...session, storageKind, updatedAt: now }
}

export function resolveTrustedVirtualCarrier(
  targetProjectId: string | null | undefined,
  trustedVirtualCarriers: ReadonlyArray<string | null | undefined> | undefined
): string | null {
  if (!targetProjectId || !isHiddenProjectId(targetProjectId)) return null
  const trusted = (trustedVirtualCarriers ?? []).filter(
    (id): id is string => typeof id === 'string' && id.length > 0
  )
  return trusted.includes(targetProjectId) ? targetProjectId : null
}

export const SESSION_SQL = {
  selectAll: `SELECT ${COLUMNS} FROM sessions ORDER BY lastActiveAt DESC`,
  selectById: `SELECT ${COLUMNS} FROM sessions WHERE id = ?`,
  selectByProject: `SELECT ${COLUMNS} FROM sessions WHERE projectId = ? ORDER BY lastActiveAt DESC`,
  selectChildren: `SELECT ${COLUMNS} FROM sessions WHERE parentId = ? ORDER BY createdAt ASC`,
  selectByNotebookPath: `SELECT ${COLUMNS} FROM sessions
    WHERE projectId = ?
      AND (CASE WHEN json_valid(settings) THEN json_extract(settings, '$.notebookPath') END) = ?
    LIMIT 1`,
  selectLegacyNotebook: `SELECT ${COLUMNS} FROM sessions
      WHERE storageKind = ?
        AND (CASE WHEN json_valid(settings) THEN json_extract(settings, '$.notebookPath') END) <> ''
      ORDER BY createdAt ASC`,
  selectLegacyChromeTab: `SELECT ${COLUMNS} FROM sessions
      WHERE storageKind = ?
        AND (CASE WHEN json_valid(settings) THEN json_type(settings, '$.chromeTab') END) = 'object'
      ORDER BY createdAt ASC`,
  existsWorkingDirectory: `SELECT 1 FROM sessions
      WHERE (CASE WHEN json_valid(settings) THEN json_extract(settings, '$.workingDirectory') END) = ?
      LIMIT 1`,
  existsTempDirOwner: `SELECT 1 FROM sessions
      WHERE (CASE WHEN json_valid(settings) THEN json_extract(settings, '$.tempDirOwner') END) = ?
      LIMIT 1`
}

export function buildPickSessionSql(fields: readonly string[]): string {
  return `SELECT ${fields.length > 0 ? fields.join(', ') : 'id'} FROM sessions WHERE id = ?`
}

export function buildPickSettingsSql(keys: readonly string[]): string {
  const selects =
    keys.length > 0 ? keys.map((key) => `settings -> '$.${key}' as ${key}`).join(', ') : 'id'
  return `SELECT ${selects} FROM sessions WHERE id = ?`
}

/** Conditional insert: non-null membership must exist in the same write statement. */
export function buildInsertSessionStatement(
  session: Session,
  options: SessionWriteOptions = {}
): SessionStatement {
  const row = encodeSessionRow(session)
  const trusted =
    row.projectId &&
    options.trustedVirtualCarrierId === row.projectId &&
    isHiddenProjectId(row.projectId)
      ? row.projectId
      : null
  return {
    sql: `INSERT INTO sessions (id, title, projectId, parentId, storageKind, settings, createdAt, updatedAt, lastActiveAt)
      SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?
      WHERE ? IS NULL
         OR EXISTS (SELECT 1 FROM projects WHERE id = ?)
         OR (? IS NOT NULL AND ? = ?)`,
    values: [
      row.id,
      row.title,
      row.projectId,
      row.parentId,
      row.storageKind,
      row.settings,
      row.createdAt,
      row.updatedAt,
      row.lastActiveAt,
      row.projectId,
      row.projectId,
      trusted,
      row.projectId,
      trusted
    ]
  }
}

export function buildRenameSessionStatement(
  id: string,
  title: string,
  titleOrigin: 'user' | 'auto' | undefined,
  now: number
): SessionStatement {
  if (titleOrigin === undefined) {
    return {
      sql: 'UPDATE sessions SET title = ?, updatedAt = ? WHERE id = ?',
      values: [title, now, id]
    }
  }
  return {
    sql: `UPDATE sessions
      SET title = ?,
          settings = json_set(COALESCE(settings, '{}'), '$.titleOrigin', ?),
          updatedAt = ?
      WHERE id = ?`,
    values: [title, titleOrigin, now, id]
  }
}

export function buildSettingsPatchStatement(
  id: string,
  patch: SessionSettings | undefined,
  now: number
): SessionStatement | undefined {
  const prepared = prepareSettingsPatch(patch)
  if (prepared.entries.length === 0) return undefined
  return {
    sql: `UPDATE sessions SET settings = json_set(COALESCE(settings, '{}'), ${prepared.setClauses}), updatedAt = ? WHERE id = ?`,
    values: [...prepared.values, now, id]
  }
}

export function buildRemoveSettingsKeysStatement(
  id: string,
  keys: readonly string[],
  now: number
): SessionStatement | undefined {
  const valid = keys.filter((key) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(key))
  if (valid.length === 0) return undefined
  const removals = valid.map((key) => `'$.${key}'`).join(', ')
  return {
    sql: `UPDATE sessions SET settings = json_remove(COALESCE(settings, '{}'), ${removals}), updatedAt = ? WHERE id = ?`,
    values: [now, id]
  }
}

export function buildTouchStatement(id: string, now: number): SessionStatement {
  return { sql: 'UPDATE sessions SET updatedAt = ? WHERE id = ?', values: [now, id] }
}

export function buildTouchActiveStatement(id: string, now: number): SessionStatement {
  return { sql: 'UPDATE sessions SET lastActiveAt = ? WHERE id = ?', values: [now, id] }
}

export function buildStorageKindStatement(
  id: string,
  storageKind: string,
  now: number
): SessionStatement {
  return {
    sql: 'UPDATE sessions SET storageKind = ?, updatedAt = ? WHERE id = ?',
    values: [storageKind, now, id]
  }
}

/**
 * Conditional project move. When `expectedProjectId` is present the row must still belong to
 * that project at commit time; when the target is non-null it must exist (or be an exact trusted
 * hidden carrier) in the same statement.
 */
export function buildProjectChangeStatement(
  id: string,
  projectId: string | null,
  now: number,
  options: SessionWriteOptions = {}
): SessionStatement {
  const clauses = ['id = ?']
  const values: SessionWriteValue[] = [projectId, now, id]
  if ('expectedProjectId' in options && options.expectedProjectId !== undefined) {
    clauses.push('projectId IS ?')
    values.push(options.expectedProjectId)
  }
  const trusted =
    projectId && options.trustedVirtualCarrierId === projectId && isHiddenProjectId(projectId)
      ? projectId
      : null
  clauses.push(`(
    ? IS NULL
    OR EXISTS (SELECT 1 FROM projects WHERE id = ?)
    OR (? IS NOT NULL AND ? = ?)
  )`)
  values.push(projectId, projectId, trusted, projectId, trusted)
  return {
    sql: `UPDATE sessions SET projectId = ?, updatedAt = ? WHERE ${clauses.join(' AND ')}`,
    values
  }
}

export function buildDeleteSessionStatement(
  id: string,
  scopeProjectId?: string | null
): SessionStatement {
  if (scopeProjectId === undefined || scopeProjectId === null) {
    return { sql: 'DELETE FROM sessions WHERE id = ?', values: [id] }
  }
  return {
    sql: 'DELETE FROM sessions WHERE id = ? AND projectId = ?',
    values: [id, scopeProjectId]
  }
}

export function buildDeleteSessionsStatement(
  ids: readonly string[],
  scopeProjectId?: string | null
): SessionStatement | undefined {
  if (ids.length === 0) return undefined
  const placeholders = ids.map(() => '?').join(', ')
  if (scopeProjectId === undefined || scopeProjectId === null) {
    return { sql: `DELETE FROM sessions WHERE id IN (${placeholders})`, values: [...ids] }
  }
  return {
    sql: `DELETE FROM sessions WHERE id IN (${placeholders}) AND projectId = ?`,
    values: [...ids, scopeProjectId]
  }
}

export function buildSelectSessionIdsByIdsStatement(
  ids: readonly string[],
  scopeProjectId?: string | null
): SessionStatement | undefined {
  if (ids.length === 0) return undefined
  const placeholders = ids.map(() => '?').join(', ')
  if (scopeProjectId === undefined || scopeProjectId === null) {
    return { sql: `SELECT id FROM sessions WHERE id IN (${placeholders})`, values: [...ids] }
  }
  return {
    sql: `SELECT id FROM sessions WHERE id IN (${placeholders}) AND projectId = ?`,
    values: [...ids, scopeProjectId]
  }
}

export function isSessionInDeletionScope(
  session: Pick<Session, 'projectId'>,
  scopeProjectId?: string | null
): boolean {
  return (
    scopeProjectId === undefined || scopeProjectId === null || session.projectId === scopeProjectId
  )
}

/**
 * Deterministic post-order deletion plan. Scope is checked on the root and each descendant
 * before they are included; a missing root or a root outside the scope yields null.
 */
export function pendingDeletionFromPlan(
  plan: SessionDeletionPlan,
  createdAt: number
): PendingSessionDeletion {
  return {
    sessionIds: [...plan.sessionIds],
    scopeProjectId: plan.scopeProjectId,
    createdAt
  }
}

export function pendingDeletionCoversSession(
  record: PendingSessionDeletion,
  sessionId: string
): boolean {
  return record.sessionIds.includes(sessionId)
}

/** Pending cleanup records that still belong to a project deletion (even after SQL rows are gone). */
export function pendingDeletionsForProject(
  records: readonly PendingSessionDeletion[],
  projectId: string
): PendingSessionDeletion[] {
  return records.filter((record) => record.scopeProjectId === projectId)
}

export function planSessionDeletion(
  root: Session | undefined,
  getChildren: (id: string) => readonly Session[],
  scopeProjectId?: string | null
): SessionDeletionPlan | null {
  const scope = scopeProjectId ?? null
  if (!root) return null
  if (!isSessionInDeletionScope(root, scope)) return null
  const ordered: string[] = []
  const visiting = new Set<string>()
  const visited = new Set<string>()
  const visit = (session: Session): void => {
    if (visited.has(session.id) || visiting.has(session.id)) return
    visiting.add(session.id)
    for (const child of getChildren(session.id)) {
      if (!isSessionInDeletionScope(child, scope)) continue
      visit(child)
    }
    visiting.delete(session.id)
    visited.add(session.id)
    ordered.push(session.id)
  }
  visit(root)
  return { rootSessionId: root.id, scopeProjectId: scope, sessionIds: ordered }
}

export function assertMembershipInserted(session: Session, changes: number): void {
  if (changes === 1) return
  if (session.projectId !== null && session.projectId !== undefined) {
    throw new ProjectMembershipBlockedError(session.projectId)
  }
  throw new Error(`Session ${session.id} was not inserted`)
}
