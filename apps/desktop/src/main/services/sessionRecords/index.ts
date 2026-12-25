/**
 * 会话记录 —— 会话这一行的**唯一出入口**。持久会话落 `sessions` 表，**内存会话**（ephemeral）只活在
 * 这里的内存表里、从不落库；调用方拿到的是同一套方法、同一种形状，不需要知道自己手里的是哪一种。
 *
 * 业务规则（字段缺省、settings patch、时间戳、行编解码与条件 SQL）都在共享的
 * `@shuvix/app-storage` 会话目录层；本类只保留桌面同步门面、持久/内存分流与内存表。
 */
import type { DrivingSessionRef } from '@shuvix/chat-protocol/types/inputRequest'
import { HARNESS_V3_JSONL, type SessionStorageKind } from '@shuvix/chat-protocol/sessionStorageKind'
import {
  applyProjectChange,
  applyRename,
  applySettingsPatch,
  applyStorageKind,
  applyTouch,
  decodeSessionRow,
  encodeSessionRow,
  isSessionInDeletionScope,
  isSessionProjectMembershipAllowed,
  SessionProjectMembershipNotAllowedError,
  type Session,
  type SessionRow,
  type SessionSettings,
  SessionProjectConflictError,
  type SessionWriteOptions,
  type SessionProjectMoveUpdate,
  EphemeralSessionStore
} from '@shuvix/app-storage'
import { sessionDao } from '../../dao/sessionDao'

export const desktopEphemeralStore = new EphemeralSessionStore<SessionRow>()

export class SessionRecords {
  /** 内存会话与已退役 id 存进共享 EphemeralSessionStore（与 iOS 同一实现）；persisted 行仍在 sessionDao */
  private readonly ephStore = desktopEphemeralStore
  private get ephemeral(): Map<string, SessionRow> {
    return this.ephStore.rows
  }
  private get retired(): Set<string> {
    return this.ephStore.retired
  }

  /** 这条会话是不是一条**活着的**内存会话（只在内存里、从不落库）。O(1)，会话树的钉住判定也用它 */
  isEphemeral(id: string): boolean {
    return this.ephemeral.has(id)
  }

  /** 这个 id 曾是一条内存会话、已被删除 —— 迟到的写入据此拒绝落盘 */
  wasEphemeral(id: string): boolean {
    return this.retired.has(id)
  }

  // ─── 列表查询：只有持久会话 ──────────────────

  findAll(): Session[] {
    return sessionDao.findAll()
  }

  findByProjectId(projectId: string): Session[] {
    return sessionDao.findByProjectId(projectId)
  }

  findByProjectAndNotebookPath(projectId: string, notebookPath: string): Session | undefined {
    return sessionDao.findByProjectAndNotebookPath(projectId, notebookPath)
  }

  findLegacyWithNotebookPath(): Session[] {
    return sessionDao.findByStorageKindWithNotebookPath(HARNESS_V3_JSONL)
  }

  findLegacyWithChromeTab(): Session[] {
    return sessionDao.findByStorageKindWithChromeTab(HARNESS_V3_JSONL)
  }

  findChildren(parentId: string): Session[] {
    if (!this.ephemeral.has(parentId)) return sessionDao.findChildren(parentId)
    return [...this.ephemeral.values()]
      .filter((row) => row.parentId === parentId)
      .sort((a, b) => a.createdAt - b.createdAt)
      .map(decodeSessionRow)
  }

  drivingSourceOf(id: string, driverId: string, title?: string): DrivingSessionRef {
    const kind = this.pick(id, ['parentId'])?.parentId === driverId ? 'parent-session' : 'session'
    return title ? { kind, sessionId: driverId, title } : { kind, sessionId: driverId }
  }

  existsWithWorkingDirectory(dir: string): boolean {
    for (const row of this.ephemeral.values()) {
      if (decodeSessionRow(row).settings.workingDirectory === dir) return true
    }
    return sessionDao.existsWithWorkingDirectory(dir)
  }

  existsWithTempDirOwner(owner: string): boolean {
    for (const row of this.ephemeral.values()) {
      if (decodeSessionRow(row).settings.tempDirOwner === owner) return true
    }
    return sessionDao.existsWithTempDirOwner(owner)
  }

  // ─── 点查 ──────────────────────────────────

  findById(id: string): Session | undefined {
    const row = this.ephemeral.get(id)
    return row ? decodeSessionRow(row) : sessionDao.findById(id)
  }

  pick<K extends keyof Session>(id: string, fields: K[]): Pick<Session, K> | undefined {
    const row = this.ephemeral.get(id)
    if (!row) return sessionDao.pick(id, fields)
    const full = decodeSessionRow(row)
    const result: Record<string, unknown> = {}
    for (const field of fields) result[field] = full[field]
    return result as Pick<Session, K>
  }

  pickSettings<K extends keyof SessionSettings>(
    id: string,
    keys: K[]
  ): Pick<SessionSettings, K> | undefined {
    const row = this.ephemeral.get(id)
    if (!row) return sessionDao.pickSettings(id, keys)
    const settings = decodeSessionRow(row).settings as Record<string, unknown>
    const result: Record<string, unknown> = {}
    for (const key of keys) result[key] = key in settings ? settings[key] : null
    return result as Pick<SessionSettings, K>
  }

  // ─── 写 ────────────────────────────────────

  insert(
    session: Session,
    options?: { ephemeral?: boolean; trustedVirtualCarrierId?: string | null }
  ): void {
    if (this.ephemeral.has(session.id) || this.retired.has(session.id)) {
      throw new Error(`session id ${session.id} is already taken by an in-memory session`)
    }
    if (!options?.ephemeral) {
      const writeOptions: SessionWriteOptions | undefined = options?.trustedVirtualCarrierId
        ? { trustedVirtualCarrierId: options.trustedVirtualCarrierId }
        : undefined
      return sessionDao.insert(session, writeOptions)
    }
    if (sessionDao.pick(session.id, ['id'])) {
      throw new Error(`session id ${session.id} is already taken by a stored session`)
    }
    this.ephemeral.set(session.id, encodeSessionRow(session))
  }

  /** 标题与 titleOrigin 必须由同一共享命令/同一短写落下。 */
  updateTitle(id: string, title: string, titleOrigin?: 'user' | 'auto'): boolean {
    const row = this.ephemeral.get(id)
    if (!row) {
      const changed = sessionDao.updateTitle(id, title, titleOrigin)
      return changed !== false
    }
    const next = applyRename(decodeSessionRow(row), title, titleOrigin, Date.now())
    this.ephemeral.set(id, encodeSessionRow(next))
    return true
  }

  touch(id: string): void {
    const row = this.ephemeral.get(id)
    if (!row) return sessionDao.touch(id)
    this.ephemeral.set(id, encodeSessionRow(applyTouch(decodeSessionRow(row), Date.now())))
  }

  /** 用户在这条会话上动手：bump lastActiveAt，不动 updatedAt。**内存会话不记活跃**，空操作 */
  touchActive(id: string): void {
    if (this.ephemeral.has(id)) return
    sessionDao.touchActive(id)
  }

  updateSettingsMany(ids: readonly string[], patch: SessionSettings): void {
    const persistent = ids.filter((id) => !this.ephemeral.has(id))
    if (persistent.length > 0) sessionDao.updateSettingsForIds(persistent, patch)
    const now = Date.now()
    for (const id of ids) {
      const row = this.ephemeral.get(id)
      if (!row) continue
      const result = applySettingsPatch(decodeSessionRow(row), patch, now)
      if (result.changed) this.ephemeral.set(id, encodeSessionRow(result.session))
    }
  }

  /** 更新会话所属项目；返回 false 表示行/目标项目/预期来源未满足条件。 */
  updateProjectId(id: string, projectId: string | null, options?: SessionWriteOptions): boolean {
    const row = this.ephemeral.get(id)
    if (row) {
      const current = decodeSessionRow(row)
      if (!isSessionProjectMembershipAllowed(current.settings)) return false
      if (
        options &&
        'expectedProjectId' in options &&
        options.expectedProjectId !== undefined &&
        current.projectId !== options.expectedProjectId
      ) {
        return false
      }
      this.ephemeral.set(id, encodeSessionRow(applyProjectChange(current, projectId, Date.now())))
      return true
    }
    const result = sessionDao.updateProjectId(id, projectId, options)
    return result !== false
  }

  /** Atomic multi-row project move (and optional per-row settings patch) on the sync desktop adapter. */
  moveProjectRows(
    updates: readonly SessionProjectMoveUpdate[],
    projectId: string | null,
    options?: SessionWriteOptions
  ): void {
    const ephemeralUpdates = updates.filter((update) => this.ephemeral.has(update.id))
    for (const update of ephemeralUpdates) {
      const current = decodeSessionRow(this.ephemeral.get(update.id)!)
      if (!isSessionProjectMembershipAllowed(current.settings)) {
        throw new SessionProjectMembershipNotAllowedError(update.id)
      }
      if (current.projectId !== update.expectedProjectId) {
        throw new SessionProjectConflictError(update.id, update.expectedProjectId)
      }
    }
    const persistent = updates.filter((update) => !this.ephemeral.has(update.id))
    if (persistent.length > 0) sessionDao.moveProjectRows(persistent, projectId, options)
    const now = Date.now()
    for (const update of ephemeralUpdates) {
      const row = this.ephemeral.get(update.id)!
      let next = applyProjectChange(decodeSessionRow(row), projectId, now)
      if (update.settingsPatch !== undefined) {
        next = applySettingsPatch(next, update.settingsPatch, now).session
      }
      this.ephemeral.set(update.id, encodeSessionRow(next))
    }
  }

  updateStorageKind(id: string, storageKind: SessionStorageKind): void {
    const row = this.ephemeral.get(id)
    if (!row) return sessionDao.updateStorageKind(id, storageKind)
    this.ephemeral.set(
      id,
      encodeSessionRow(applyStorageKind(decodeSessionRow(row), storageKind, Date.now()))
    )
  }

  updateSettings(id: string, patch: SessionSettings): boolean {
    const row = this.ephemeral.get(id)
    if (!row) {
      const changed = sessionDao.updateSettings(id, patch)
      return changed !== false
    }
    const result = applySettingsPatch(decodeSessionRow(row), patch, Date.now())
    if (result.changed) this.ephemeral.set(id, encodeSessionRow(result.session))
    return result.changed
  }

  removeEnabledTools(entries: readonly string[]): string[] {
    const affected: string[] = []
    const rows: Array<{ id: string; tools: unknown }> = [
      ...sessionDao.findAll().map((s) => ({ id: s.id, tools: s.settings?.enabledTools })),
      ...[...this.ephemeral.keys()].map((id) => ({
        id,
        tools: this.pickSettings(id, ['enabledTools'])?.enabledTools
      }))
    ]
    for (const { id, tools } of rows) {
      if (!Array.isArray(tools)) continue
      const kept = tools.filter((entry) => !entries.includes(entry))
      if (kept.length === tools.length) continue
      this.updateSettings(id, { enabledTools: kept })
      affected.push(id)
    }
    return affected
  }

  deleteById(id: string, scopeProjectId?: string | null): boolean {
    const row = this.ephemeral.get(id)
    if (row) {
      if (!isSessionInDeletionScope(row, scopeProjectId)) return false
      this.ephemeral.delete(id)
      this.retired.add(id)
      return true
    }
    const deleted = sessionDao.deleteById(id, scopeProjectId)
    return deleted !== false
  }

  clearEphemeralForTests(): void {
    this.ephemeral.clear()
    this.retired.clear()
  }
}

export const sessionRecords = new SessionRecords()
