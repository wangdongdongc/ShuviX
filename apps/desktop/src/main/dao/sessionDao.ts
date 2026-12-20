import {
  SESSION_SQL,
  SessionProjectConflictError,
  assertMembershipInserted,
  buildDeleteSessionStatement,
  buildInsertSessionStatement,
  buildPickSessionSql,
  buildPickSettingsSql,
  buildProjectChangeStatement,
  buildRenameSessionStatement,
  buildSettingsPatchStatement,
  buildStorageKindStatement,
  buildTouchActiveStatement,
  buildTouchStatement,
  decodeSessionRow,
  isSessionProjectMembershipAllowed,
  resolveTrustedVirtualCarrier,
  SessionProjectMembershipNotAllowedError,
  SessionWriteNotAppliedError,
  type Session,
  type SessionRow,
  type SessionSettings,
  type SessionStatement,
  type SessionWriteOptions
} from '@shuvix/app-storage'
import type { SessionProjectMoveUpdate } from '@shuvix/app-storage'
import { ProjectMembershipBlockedError } from '@shuvix/app-storage'
import { BaseDao } from './database'

function parsePickedSettings(row: Record<string, unknown>): void {
  for (const key of Object.keys(row)) {
    const value = row[key]
    if (typeof value === 'string') row[key] = JSON.parse(value)
  }
}

/**
 * Sync desktop adapter over the shared session catalog SQL/rules. The database connection stays
 * the legacy synchronous better-sqlite3 connection; no async path is introduced for desktop
 * callers. `SessionRecords` owns the in-memory (ephemeral) overlay.
 */
export class SessionDao extends BaseDao {
  private runStatement(statement: SessionStatement | undefined): number {
    if (!statement) return 0
    return Number(this.db.prepare(statement.sql).run(...statement.values).changes)
  }

  findAll(): Session[] {
    const rows = this.stmt(SESSION_SQL.selectAll).all() as SessionRow[]
    return rows.map(decodeSessionRow)
  }

  findById(id: string): Session | undefined {
    const row = this.stmt(SESSION_SQL.selectById).get(id) as SessionRow | undefined
    return row ? decodeSessionRow(row) : undefined
  }

  pick<K extends keyof Session>(id: string, fields: K[]): Pick<Session, K> | undefined {
    const row = this.stmt(buildPickSessionSql(fields.map(String))).get(id) as
      | Record<string, unknown>
      | undefined
    if (!row) return undefined
    const result = { ...row }
    if ('settings' in row) result.settings = decodeSessionRow(row as unknown as SessionRow).settings
    return result as Pick<Session, K>
  }

  pickSettings<K extends keyof SessionSettings>(
    id: string,
    keys: K[]
  ): Pick<SessionSettings, K> | undefined {
    const row = this.stmt(buildPickSettingsSql(keys.map(String))).get(id) as
      | Record<string, unknown>
      | undefined
    if (!row) return undefined
    parsePickedSettings(row)
    return row as Pick<SessionSettings, K>
  }

  /** Conditional insert: non-null membership and trusted hidden carriers are checked in SQL. */
  insert(session: Session, options: SessionWriteOptions = {}): void {
    const statement = buildInsertSessionStatement(session, options)
    const changes = this.runStatement(statement)
    assertMembershipInserted(session, changes)
  }

  /** Rename title and titleOrigin in one short UPDATE (single commit). */
  updateTitle(id: string, title: string, titleOrigin?: 'user' | 'auto'): boolean {
    return this.runStatement(buildRenameSessionStatement(id, title, titleOrigin, Date.now())) === 1
  }

  touch(id: string): void {
    this.runStatement(buildTouchStatement(id, Date.now()))
  }

  touchActive(id: string): void {
    this.runStatement(buildTouchActiveStatement(id, Date.now()))
  }

  /** Returns whether the row was actually changed (membership/source mismatch yields false). */
  updateProjectId(
    id: string,
    projectId: string | null,
    options: SessionWriteOptions = {}
  ): boolean {
    const current = this.findById(id)
    if (!current || !isSessionProjectMembershipAllowed(current.settings)) return false
    return this.runStatement(buildProjectChangeStatement(id, projectId, Date.now(), options)) === 1
  }

  updateStorageKind(id: string, storageKind: string): void {
    this.runStatement(buildStorageKindStatement(id, storageKind, Date.now()))
  }

  findByProjectId(projectId: string): Session[] {
    const rows = this.stmt(SESSION_SQL.selectByProject).all(projectId) as SessionRow[]
    return rows.map(decodeSessionRow)
  }

  updateSettings(id: string, patch: SessionSettings): boolean {
    return this.runStatement(buildSettingsPatchStatement(id, patch, Date.now())) === 1
  }

  /** Atomically patch settings for several sessions in one short SQLite transaction. */
  updateSettingsForIds(ids: readonly string[], patch: SessionSettings): void {
    if (ids.length === 0) return
    const probe = buildSettingsPatchStatement(ids[0], patch, Date.now())
    if (!probe) return
    const now = Date.now()
    const apply = this.db.transaction((targets: readonly string[]) => {
      for (const id of targets) {
        const statement = buildSettingsPatchStatement(id, patch, now)
        if (!statement) continue
        const changes = Number(this.db.prepare(statement.sql).run(...statement.values).changes)
        if (changes !== 1) throw new SessionWriteNotAppliedError(id)
      }
    })
    apply(ids)
  }

  /**
   * Move a session tree (and optionally patch the root's settings) in one short transaction.
   * Every row must still have its expected project; any mismatch rolls back the whole tree.
   */
  moveProjectRows(
    updates: readonly SessionProjectMoveUpdate[],
    projectId: string | null,
    options: SessionWriteOptions = {}
  ): void {
    if (updates.length === 0) return
    const now = Date.now()
    const apply = this.db.transaction((rows: readonly SessionProjectMoveUpdate[]) => {
      for (const update of rows) {
        const current = this.findById(update.id)
        if (!current) throw new SessionProjectConflictError(update.id, update.expectedProjectId)
        if (!isSessionProjectMembershipAllowed(current.settings)) {
          throw new SessionProjectMembershipNotAllowedError(update.id)
        }
        if (current.projectId !== update.expectedProjectId) {
          throw new SessionProjectConflictError(update.id, update.expectedProjectId)
        }
        const statement = buildProjectChangeStatement(update.id, projectId, now, {
          ...options,
          expectedProjectId: update.expectedProjectId
        })
        if (this.runStatement(statement) !== 1) {
          const blockedTarget =
            this.db
              .prepare('SELECT 1 AS present FROM projects WHERE id = ? LIMIT 1')
              .get(projectId) === undefined &&
            !(
              options.trustedVirtualCarrierId !== undefined &&
              resolveTrustedVirtualCarrier(projectId, [options.trustedVirtualCarrierId]) !== null
            )
          if (projectId !== null && blockedTarget) {
            throw new ProjectMembershipBlockedError(projectId)
          }
          throw new SessionProjectConflictError(update.id, update.expectedProjectId)
        }
        if (update.settingsPatch !== undefined) {
          const patch = buildSettingsPatchStatement(update.id, update.settingsPatch, now)
          if (patch && this.runStatement(patch) !== 1) {
            throw new SessionProjectConflictError(update.id, update.expectedProjectId)
          }
        }
      }
    })
    apply(updates)
  }

  findByProjectAndNotebookPath(projectId: string, notebookPath: string): Session | undefined {
    const row = this.stmt(SESSION_SQL.selectByNotebookPath).get(projectId, notebookPath) as
      | SessionRow
      | undefined
    return row ? decodeSessionRow(row) : undefined
  }

  findByStorageKindWithNotebookPath(storageKind: string): Session[] {
    const rows = this.stmt(SESSION_SQL.selectLegacyNotebook).all(storageKind) as SessionRow[]
    return rows.map(decodeSessionRow)
  }

  findByStorageKindWithChromeTab(storageKind: string): Session[] {
    const rows = this.stmt(SESSION_SQL.selectLegacyChromeTab).all(storageKind) as SessionRow[]
    return rows.map(decodeSessionRow)
  }

  findChildren(parentId: string): Session[] {
    const rows = this.stmt(SESSION_SQL.selectChildren).all(parentId) as SessionRow[]
    return rows.map(decodeSessionRow)
  }

  existsWithWorkingDirectory(dir: string): boolean {
    return this.stmt(SESSION_SQL.existsWorkingDirectory).get(dir) !== undefined
  }

  existsWithTempDirOwner(owner: string): boolean {
    return this.stmt(SESSION_SQL.existsTempDirOwner).get(owner) !== undefined
  }

  deleteById(id: string, scopeProjectId?: string | null): boolean {
    return this.runStatement(buildDeleteSessionStatement(id, scopeProjectId)) > 0
  }
}

export const sessionDao = new SessionDao()
