import type { SqliteDatabase } from '@earendil-works/chord/sqlite'
import { ProjectMembershipBlockedError } from './projectTypes'
import {
  SESSION_SQL,
  SessionDeleteIncompleteError,
  SessionProjectConflictError,
  SessionProjectMembershipNotAllowedError,
  SessionWriteNotAppliedError,
  isSessionProjectMembershipAllowed,
  resolveTrustedVirtualCarrier,
  assertMembershipInserted,
  buildDeleteSessionStatement,
  buildDeleteSessionsStatement,
  buildInsertSessionStatement,
  buildPickSessionSql,
  buildPickSettingsSql,
  buildProjectChangeStatement,
  buildRemoveSettingsKeysStatement,
  buildRenameSessionStatement,
  buildSelectSessionIdsByIdsStatement,
  buildSettingsPatchStatement,
  buildStorageKindStatement,
  buildTouchActiveStatement,
  buildTouchStatement,
  decodeSessionRow,
  type Session,
  type SessionRow,
  type SessionSettings,
  type SessionStatement,
  type SessionWriteOptions
} from './sessionCatalog'

export interface SessionProjectMoveUpdate {
  id: string
  expectedProjectId: string | null
  settingsPatch?: SessionSettings
}

export interface SessionCatalogRepository {
  findAll(): Promise<Session[]>
  findById(id: string): Promise<Session | undefined>
  findByProjectId(projectId: string): Promise<Session[]>
  findChildren(parentId: string): Promise<Session[]>
  findByProjectAndNotebookPath(
    projectId: string,
    notebookPath: string
  ): Promise<Session | undefined>
  findByStorageKindWithNotebookPath(storageKind: string): Promise<Session[]>
  findByStorageKindWithChromeTab(storageKind: string): Promise<Session[]>
  existsWithWorkingDirectory(dir: string): Promise<boolean>
  existsWithTempDirOwner(owner: string): Promise<boolean>
  pick<K extends keyof Session>(
    id: string,
    fields: readonly K[]
  ): Promise<Pick<Session, K> | undefined>
  pickSettings<K extends keyof SessionSettings>(
    id: string,
    keys: readonly K[]
  ): Promise<Pick<SessionSettings, K> | undefined>
  insert(session: Session, options?: SessionWriteOptions): Promise<void>
  rename(
    id: string,
    title: string,
    titleOrigin: 'user' | 'auto' | undefined,
    now: number
  ): Promise<boolean>
  updateSettings(id: string, patch: SessionSettings | undefined, now: number): Promise<boolean>
  removeSettingsKeys(id: string, keys: readonly string[], now: number): Promise<boolean>
  updateSettingsMany(
    ids: readonly string[],
    patch: SessionSettings | undefined,
    now: number
  ): Promise<number>
  updateProjectId(
    id: string,
    projectId: string | null,
    now: number,
    options?: SessionWriteOptions
  ): Promise<boolean>
  moveProjectRows(
    updates: readonly SessionProjectMoveUpdate[],
    projectId: string | null,
    now: number,
    options?: SessionWriteOptions
  ): Promise<void>
  touch(id: string, now: number): Promise<boolean>
  touchActive(id: string, now: number): Promise<boolean>
  updateStorageKind(id: string, storageKind: string, now: number): Promise<boolean>
  deleteById(id: string, scopeProjectId?: string | null): Promise<boolean>
  deleteByIds(ids: readonly string[], scopeProjectId?: string | null): Promise<string[]>
}

function parsePickedSettings(row: Record<string, unknown>): Record<string, unknown> {
  for (const key of Object.keys(row)) {
    const value = row[key]
    if (typeof value === 'string') row[key] = JSON.parse(value)
  }
  return row
}

/** Async SQLite repository for the sessions table; desktop has a synchronous adapter over the same SQL. */
export class SessionCatalogDao implements SessionCatalogRepository {
  constructor(private readonly db: SqliteDatabase) {}

  private async allSessions(
    sql: string,
    ...values: Array<string | number | null>
  ): Promise<Session[]> {
    const rows = await this.db.all<SessionRow>(sql, ...values)
    return rows.map(decodeSessionRow)
  }

  private async oneSession(
    sql: string,
    ...values: Array<string | number | null>
  ): Promise<Session | undefined> {
    const row = await this.db.get<SessionRow>(sql, ...values)
    return row ? decodeSessionRow(row) : undefined
  }

  private async apply(statement: SessionStatement | undefined): Promise<boolean> {
    if (!statement) return false
    return (await this.db.runCounted(statement.sql, ...statement.values)) > 0
  }

  async findAll(): Promise<Session[]> {
    return await this.allSessions(SESSION_SQL.selectAll)
  }

  async findById(id: string): Promise<Session | undefined> {
    return await this.oneSession(SESSION_SQL.selectById, id)
  }

  async findByProjectId(projectId: string): Promise<Session[]> {
    return await this.allSessions(SESSION_SQL.selectByProject, projectId)
  }

  async findChildren(parentId: string): Promise<Session[]> {
    return await this.allSessions(SESSION_SQL.selectChildren, parentId)
  }

  async findByProjectAndNotebookPath(
    projectId: string,
    notebookPath: string
  ): Promise<Session | undefined> {
    return await this.oneSession(SESSION_SQL.selectByNotebookPath, projectId, notebookPath)
  }

  async findByStorageKindWithNotebookPath(storageKind: string): Promise<Session[]> {
    return await this.allSessions(SESSION_SQL.selectLegacyNotebook, storageKind)
  }

  async findByStorageKindWithChromeTab(storageKind: string): Promise<Session[]> {
    return await this.allSessions(SESSION_SQL.selectLegacyChromeTab, storageKind)
  }

  async existsWithWorkingDirectory(dir: string): Promise<boolean> {
    const row = await this.db.get<{ present: number }>(SESSION_SQL.existsWorkingDirectory, dir)
    return row !== undefined
  }

  async existsWithTempDirOwner(owner: string): Promise<boolean> {
    const row = await this.db.get<{ present: number }>(SESSION_SQL.existsTempDirOwner, owner)
    return row !== undefined
  }

  async pick<K extends keyof Session>(
    id: string,
    fields: readonly K[]
  ): Promise<Pick<Session, K> | undefined> {
    const row = await this.db.get<Record<string, unknown>>(
      buildPickSessionSql(fields.map(String)),
      id
    )
    if (!row) return undefined
    if ('settings' in row) row.settings = decodeSessionRow(row as unknown as SessionRow).settings
    return row as Pick<Session, K>
  }

  async pickSettings<K extends keyof SessionSettings>(
    id: string,
    keys: readonly K[]
  ): Promise<Pick<SessionSettings, K> | undefined> {
    const row = await this.db.get<Record<string, unknown>>(
      buildPickSettingsSql(keys.map(String)),
      id
    )
    if (!row) return undefined
    return parsePickedSettings(row) as Pick<SessionSettings, K>
  }

  async insert(session: Session, options: SessionWriteOptions = {}): Promise<void> {
    const statement = buildInsertSessionStatement(session, options)
    const changes = await this.db.runCounted(statement.sql, ...statement.values)
    assertMembershipInserted(session, changes)
  }

  async rename(
    id: string,
    title: string,
    titleOrigin: 'user' | 'auto' | undefined,
    now: number
  ): Promise<boolean> {
    return await this.apply(buildRenameSessionStatement(id, title, titleOrigin, now))
  }

  async updateSettings(
    id: string,
    patch: SessionSettings | undefined,
    now: number
  ): Promise<boolean> {
    return await this.apply(buildSettingsPatchStatement(id, patch, now))
  }

  async removeSettingsKeys(id: string, keys: readonly string[], now: number): Promise<boolean> {
    return await this.apply(buildRemoveSettingsKeysStatement(id, keys, now))
  }

  async updateSettingsMany(
    ids: readonly string[],
    patch: SessionSettings | undefined,
    now: number
  ): Promise<number> {
    if (ids.length === 0) return 0
    const statement = buildSettingsPatchStatement(ids[0], patch, now)
    if (!statement) return 0
    return await this.db.transaction(async (transaction) => {
      let changed = 0
      for (const id of ids) {
        const next = buildSettingsPatchStatement(id, patch, now)!
        const affected = await transaction.runCounted(next.sql, ...next.values)
        if (affected !== 1) throw new SessionWriteNotAppliedError(id)
        changed += affected
      }
      return changed
    })
  }

  async updateProjectId(
    id: string,
    projectId: string | null,
    now: number,
    options: SessionWriteOptions = {}
  ): Promise<boolean> {
    const current = await this.findById(id)
    if (!current || !isSessionProjectMembershipAllowed(current.settings)) return false
    const statement = buildProjectChangeStatement(id, projectId, now, options)
    return (await this.db.runCounted(statement.sql, ...statement.values)) === 1
  }

  async moveProjectRows(
    updates: readonly SessionProjectMoveUpdate[],
    projectId: string | null,
    now: number,
    options: SessionWriteOptions = {}
  ): Promise<void> {
    if (updates.length === 0) return
    await this.db.transaction(async (transaction) => {
      for (const update of updates) {
        const raw = await transaction.get<SessionRow>(SESSION_SQL.selectById, update.id)
        if (!raw) throw new SessionProjectConflictError(update.id, update.expectedProjectId)
        const current = decodeSessionRow(raw)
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
        const changes = await transaction.runCounted(statement.sql, ...statement.values)
        if (changes !== 1) {
          const targetAvailable =
            projectId === null ||
            (options.trustedVirtualCarrierId !== undefined &&
              resolveTrustedVirtualCarrier(projectId, [options.trustedVirtualCarrierId]) !==
                null) ||
            (await transaction.get<{ present: number }>(
              'SELECT 1 AS present FROM projects WHERE id = ? LIMIT 1',
              projectId
            )) !== undefined
          if (!targetAvailable) throw new ProjectMembershipBlockedError(projectId ?? update.id)
          throw new SessionProjectConflictError(update.id, update.expectedProjectId)
        }
        if (update.settingsPatch !== undefined) {
          const patchStatement = buildSettingsPatchStatement(update.id, update.settingsPatch, now)
          if (patchStatement) {
            const patchChanges = await transaction.runCounted(
              patchStatement.sql,
              ...patchStatement.values
            )
            if (patchChanges !== 1) {
              throw new SessionProjectConflictError(update.id, update.expectedProjectId)
            }
          }
        }
      }
    })
  }

  async touch(id: string, now: number): Promise<boolean> {
    return await this.apply(buildTouchStatement(id, now))
  }

  async touchActive(id: string, now: number): Promise<boolean> {
    return await this.apply(buildTouchActiveStatement(id, now))
  }

  async updateStorageKind(id: string, storageKind: string, now: number): Promise<boolean> {
    return await this.apply(buildStorageKindStatement(id, storageKind, now))
  }

  async deleteById(id: string, scopeProjectId?: string | null): Promise<boolean> {
    const statement = buildDeleteSessionStatement(id, scopeProjectId)
    return (await this.db.runCounted(statement.sql, ...statement.values)) > 0
  }

  async deleteByIds(ids: readonly string[], scopeProjectId?: string | null): Promise<string[]> {
    const select = buildSelectSessionIdsByIdsStatement(ids, scopeProjectId)
    if (!select) return []
    return await this.db.transaction(async (transaction) => {
      const rows = await transaction.all<{ id: string }>(select.sql, ...select.values)
      const targets = rows.map((row) => row.id)
      if (targets.length === 0) return []
      const remove = buildDeleteSessionsStatement(targets, scopeProjectId)
      if (!remove) return []
      const deleted = await transaction.runCounted(remove.sql, ...remove.values)
      if (deleted !== targets.length) throw new SessionDeleteIncompleteError(targets)
      return targets
    })
  }
}
