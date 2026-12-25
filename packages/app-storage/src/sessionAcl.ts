/**
 * Shared Session ACL storage, derivation reconciliation, and mutation rules (`session_acl` table).
 *
 * Desktop (sync better-sqlite3) and iOS (async ShuviXSqlitePlugin / preview in-memory) share
 * the exact same SQL statements, row decoding, derived-row reconciliation, grant/widen rules,
 * access modification rules, and cross-session target cleanup semantics.
 */
import type { SqliteDatabase } from '@earendil-works/chord/sqlite'
import { v7 as uuidv7 } from 'uuid'
import {
  canChangeAclAccess,
  canRemoveAclEntry,
  isAclKind,
  isAclSource,
  isDerivedAclSource,
  isPathAccess,
  pathAclView,
  sessionAclView,
  widgetAclView,
  widerPathAccess,
  type AclEntry,
  type AclKind,
  type AclSource,
  type PathAccess,
  type SessionAccess,
  type WidgetAccess
} from '@shuvix/chat-protocol/sessionAcl'

export interface SessionAclRow {
  id: string
  sessionId: string
  kind: string
  target: string
  access: string
  source: string
  sourceKey: string
  createdAt: number
  updatedAt: number
}

const COLUMNS = 'id, sessionId, kind, target, access, source, sourceKey, createdAt, updatedAt'

export const SESSION_ACL_SQL = {
  findAll: `SELECT ${COLUMNS} FROM session_acl ORDER BY createdAt, rowid`,
  findBySession: `SELECT ${COLUMNS} FROM session_acl WHERE sessionId = ? ORDER BY createdAt, rowid`,
  insert: `INSERT INTO session_acl (${COLUMNS}, attrs) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, '{}')`,
  updateAccess: 'UPDATE session_acl SET access = ?, updatedAt = ? WHERE sessionId = ? AND id = ?',
  deleteById: 'DELETE FROM session_acl WHERE sessionId = ? AND id = ?',
  findSessionsByTarget: 'SELECT DISTINCT sessionId FROM session_acl WHERE kind = ? AND target = ?',
  deleteByTarget: 'DELETE FROM session_acl WHERE kind = ? AND target = ?',
  deleteBySession: 'DELETE FROM session_acl WHERE sessionId = ?'
} as const

export function decodeSessionAclRow(row: SessionAclRow): AclEntry | null {
  if (!isAclKind(row.kind) || !isAclSource(row.source) || !isPathAccess(row.access)) return null
  return { ...row, kind: row.kind, source: row.source, access: row.access }
}

export type AclGrantSource = 'user' | 'widget'

export interface DerivedPathEntry {
  kind?: AclKind
  source: Exclude<AclSource, 'user' | 'widget'>
  sourceKey: string
  target: string
  access: PathAccess
}

export function derivedAclKey(
  e: Pick<DerivedPathEntry, 'kind' | 'source' | 'sourceKey' | 'target'>
): string {
  const kind = e.kind ?? 'path'
  return kind === 'path'
    ? `${e.source}\u0000${e.sourceKey}\u0000${e.target}`
    : `${kind}\u0000${e.source}\u0000${e.sourceKey}\u0000${e.target}`
}

export function derivedAclFingerprint(derived: readonly DerivedPathEntry[]): string {
  return derived.map((e) => `${derivedAclKey(e)}\u0000${e.access}`).join('\u0001')
}

export interface AclReconcilePlan {
  toDelete: string[]
  toUpdate: Array<{ id: string; access: PathAccess; updatedAt: number }>
  toInsert: AclEntry[]
}

/**
 * Pure derived-row reconciliation shared by desktop and iOS:
 * - Drops legacy `kind='path', source='widget'` rows.
 * - Preserves user-editable access on `workdir` / `document` / `bot` rows (and carries bot access across relocations).
 * - Resets access on non-editable derived rows if drifted.
 * - Deletes stale derived rows and inserts missing ones. Never touches granted (`user` / `widget`) rows.
 */
export function planDerivedAclReconcile(
  existingRows: readonly AclEntry[],
  sessionId: string,
  derived: readonly DerivedPathEntry[],
  now: number,
  createId: () => string = uuidv7
): AclReconcilePlan {
  const expected = new Map(derived.map((e) => [derivedAclKey(e), e]))
  const toDelete: string[] = []
  const toUpdate: Array<{ id: string; access: PathAccess; updatedAt: number }> = []
  const toInsert: AclEntry[] = []
  let botAccess: PathAccess | undefined

  for (const row of existingRows) {
    if (row.kind === 'path' && row.source === 'widget') {
      toDelete.push(row.id)
      continue
    }
    if (!isDerivedAclSource(row.source)) continue
    const key = derivedAclKey({
      kind: row.kind,
      source: row.source,
      sourceKey: row.sourceKey,
      target: row.target
    })
    const want = expected.get(key)
    if (!want) {
      if (row.source === 'bot') botAccess = row.access
      toDelete.push(row.id)
      continue
    }
    expected.delete(key)
    if (!canChangeAclAccess(row) && row.access !== want.access) {
      toUpdate.push({ id: row.id, access: want.access, updatedAt: now })
    }
  }

  for (const e of expected.values()) {
    toInsert.push({
      id: createId(),
      sessionId,
      kind: e.kind ?? 'path',
      target: e.target,
      access: e.source === 'bot' && botAccess ? botAccess : e.access,
      source: e.source,
      sourceKey: e.sourceKey,
      createdAt: now,
      updatedAt: now
    })
  }

  return { toDelete, toUpdate, toInsert }
}

export type AclGrantPlan =
  | { action: 'noop'; entry: AclEntry }
  | { action: 'update'; entry: AclEntry }
  | { action: 'insert'; entry: AclEntry }

export function planAclGrant(
  existingRows: readonly AclEntry[],
  sessionId: string,
  kind: AclKind,
  target: string,
  access: PathAccess,
  source: AclGrantSource,
  sourceKey: string,
  now: number,
  createId: () => string = uuidv7
): AclGrantPlan {
  const existing = existingRows.find(
    (e) =>
      e.kind === kind && e.source === source && e.sourceKey === sourceKey && e.target === target
  )
  if (existing) {
    const merged = widerPathAccess(existing.access, access)
    if (merged === existing.access) return { action: 'noop', entry: existing }
    return { action: 'update', entry: { ...existing, access: merged, updatedAt: now } }
  }
  return {
    action: 'insert',
    entry: {
      id: createId(),
      sessionId,
      kind,
      target,
      access,
      source,
      sourceKey,
      createdAt: now,
      updatedAt: now
    }
  }
}

export interface AsyncSessionAclRepository {
  findAll(): Promise<AclEntry[]>
  findBySession(sessionId: string): Promise<AclEntry[]>
  insert(entry: AclEntry): Promise<void>
  updateAccess(sessionId: string, id: string, access: PathAccess, at: number): Promise<boolean>
  deleteById(sessionId: string, id: string): Promise<boolean>
  findSessionsByTarget(kind: AclKind, target: string): Promise<string[]>
  deleteByTarget(kind: AclKind, target: string): Promise<number>
  deleteBySession(sessionId: string): Promise<number>
  applyReconcile(sessionId: string, plan: AclReconcilePlan): Promise<void>
  insertBatch(entries: readonly AclEntry[]): Promise<void>
}

export class SessionAclSqliteDao implements AsyncSessionAclRepository {
  constructor(private readonly db: SqliteDatabase) {}

  async findAll(): Promise<AclEntry[]> {
    const rows = await this.db.all<SessionAclRow>(SESSION_ACL_SQL.findAll)
    return rows.map(decodeSessionAclRow).filter((e): e is AclEntry => e !== null)
  }

  async findBySession(sessionId: string): Promise<AclEntry[]> {
    const rows = await this.db.all<SessionAclRow>(SESSION_ACL_SQL.findBySession, sessionId)
    return rows.map(decodeSessionAclRow).filter((e): e is AclEntry => e !== null)
  }

  async insert(entry: AclEntry): Promise<void> {
    await this.db.run(
      SESSION_ACL_SQL.insert,
      entry.id,
      entry.sessionId,
      entry.kind,
      entry.target,
      entry.access,
      entry.source,
      entry.sourceKey,
      entry.createdAt,
      entry.updatedAt
    )
  }

  async updateAccess(
    sessionId: string,
    id: string,
    access: PathAccess,
    at: number
  ): Promise<boolean> {
    return (await this.db.runCounted(SESSION_ACL_SQL.updateAccess, access, at, sessionId, id)) > 0
  }

  async deleteById(sessionId: string, id: string): Promise<boolean> {
    return (await this.db.runCounted(SESSION_ACL_SQL.deleteById, sessionId, id)) > 0
  }

  async findSessionsByTarget(kind: AclKind, target: string): Promise<string[]> {
    const rows = await this.db.all<{ sessionId: string }>(
      SESSION_ACL_SQL.findSessionsByTarget,
      kind,
      target
    )
    return rows.map((r) => r.sessionId)
  }

  async deleteByTarget(kind: AclKind, target: string): Promise<number> {
    return await this.db.runCounted(SESSION_ACL_SQL.deleteByTarget, kind, target)
  }

  async deleteBySession(sessionId: string): Promise<number> {
    return await this.db.runCounted(SESSION_ACL_SQL.deleteBySession, sessionId)
  }

  async applyReconcile(sessionId: string, plan: AclReconcilePlan): Promise<void> {
    if (plan.toDelete.length === 0 && plan.toUpdate.length === 0 && plan.toInsert.length === 0) {
      return
    }
    await this.db.transaction(async (tx) => {
      for (const id of plan.toDelete) {
        await tx.run(SESSION_ACL_SQL.deleteById, sessionId, id)
      }
      for (const upd of plan.toUpdate) {
        await tx.run(SESSION_ACL_SQL.updateAccess, upd.access, upd.updatedAt, sessionId, upd.id)
      }
      for (const entry of plan.toInsert) {
        await tx.run(
          SESSION_ACL_SQL.insert,
          entry.id,
          entry.sessionId,
          entry.kind,
          entry.target,
          entry.access,
          entry.source,
          entry.sourceKey,
          entry.createdAt,
          entry.updatedAt
        )
      }
    })
  }

  async insertBatch(entries: readonly AclEntry[]): Promise<void> {
    if (entries.length === 0) return
    await this.db.transaction(async (tx) => {
      for (const entry of entries) {
        await tx.run(
          SESSION_ACL_SQL.insert,
          entry.id,
          entry.sessionId,
          entry.kind,
          entry.target,
          entry.access,
          entry.source,
          entry.sourceKey,
          entry.createdAt,
          entry.updatedAt
        )
      }
    })
  }
}

export class InMemorySessionAclDao implements AsyncSessionAclRepository {
  private readonly rows = new Map<string, AclEntry[]>()

  private listOf(sessionId: string): AclEntry[] {
    let list = this.rows.get(sessionId)
    if (!list) {
      list = []
      this.rows.set(sessionId, list)
    }
    return list
  }

  async findAll(): Promise<AclEntry[]> {
    const out: AclEntry[] = []
    for (const list of this.rows.values()) {
      for (const entry of list) out.push({ ...entry })
    }
    return out.sort((a, b) => a.createdAt - b.createdAt)
  }

  async findBySession(sessionId: string): Promise<AclEntry[]> {
    return (this.rows.get(sessionId) ?? []).map((e) => ({ ...e }))
  }

  async insert(entry: AclEntry): Promise<void> {
    this.listOf(entry.sessionId).push({ ...entry })
  }

  async updateAccess(
    sessionId: string,
    id: string,
    access: PathAccess,
    at: number
  ): Promise<boolean> {
    const list = this.rows.get(sessionId)
    const target = list?.find((e) => e.id === id)
    if (!target) return false
    target.access = access
    target.updatedAt = at
    return true
  }

  async deleteById(sessionId: string, id: string): Promise<boolean> {
    const list = this.rows.get(sessionId)
    if (!list) return false
    const idx = list.findIndex((e) => e.id === id)
    if (idx < 0) return false
    list.splice(idx, 1)
    return true
  }

  async findSessionsByTarget(kind: AclKind, target: string): Promise<string[]> {
    const ids: string[] = []
    for (const [sessionId, list] of this.rows) {
      if (list.some((e) => e.kind === kind && e.target === target)) ids.push(sessionId)
    }
    return ids
  }

  async deleteByTarget(kind: AclKind, target: string): Promise<number> {
    let removed = 0
    for (const [sessionId, list] of this.rows) {
      const next = list.filter((e) => !(e.kind === kind && e.target === target))
      removed += list.length - next.length
      if (next.length === 0) this.rows.delete(sessionId)
      else this.rows.set(sessionId, next)
    }
    return removed
  }

  async deleteBySession(sessionId: string): Promise<number> {
    const count = this.rows.get(sessionId)?.length ?? 0
    this.rows.delete(sessionId)
    return count
  }

  async applyReconcile(sessionId: string, plan: AclReconcilePlan): Promise<void> {
    for (const id of plan.toDelete) await this.deleteById(sessionId, id)
    for (const upd of plan.toUpdate) {
      await this.updateAccess(sessionId, upd.id, upd.access, upd.updatedAt)
    }
    for (const entry of plan.toInsert) await this.insert(entry)
  }

  async insertBatch(entries: readonly AclEntry[]): Promise<void> {
    for (const entry of entries) await this.insert(entry)
  }
}

export interface AsyncSessionAclHostDeps {
  sessionExists: (sessionId: string) => boolean
  /** 纯内存临时会话（如知识库管理员会话）：ACL 派生/授予只写内存快照，从不落 repo */
  isEphemeralSession?: (sessionId: string) => boolean
  derivePathEntries: (sessionId: string, writableWidgets: readonly string[]) => DerivedPathEntry[]
  getSessionTitle?: (sessionId: string) => string | undefined
  getWidgetName?: (widgetId: string) => string | undefined
  notifySessionConfigChanged: (sessionId: string) => void
  onError?: (message: string, error: unknown) => void
  now?: () => number
  createId?: () => string
}

/**
 * Shared asynchronous Session ACL service (iOS native SQLite / preview in-memory).
 *
 * Maintains a confirmed in-memory snapshot per session hydrated on `initialize()` and updated
 * only after the backing repository commits, serialized through a single write queue.
 */
export class AsyncSessionAclService {
  private readonly confirmed = new Map<string, AclEntry[]>()
  private readonly reconciled = new Map<string, string>()
  private writeQueue: Promise<void> = Promise.resolve()

  constructor(
    private readonly repo: AsyncSessionAclRepository,
    private readonly deps: AsyncSessionAclHostDeps
  ) {}

  async initialize(): Promise<void> {
    const all = await this.repo.findAll()
    this.confirmed.clear()
    this.reconciled.clear()
    for (const entry of all) {
      let list = this.confirmed.get(entry.sessionId)
      if (!list) {
        list = []
        this.confirmed.set(entry.sessionId, list)
      }
      list.push({ ...entry })
    }
  }

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const next = this.writeQueue.then(task, task)
    this.writeQueue = next.then(
      () => undefined,
      () => undefined
    )
    return next
  }

  private isEphemeral(sessionId: string): boolean {
    return this.deps.isEphemeralSession?.(sessionId) === true
  }

  private mergeDerivedInMemory(sessionId: string, stored: AclEntry[]): AclEntry[] {
    const derived = this.deps.derivePathEntries(sessionId, widgetAclView(stored).write)
    const now = (this.deps.now ?? Date.now)()
    const plan = planDerivedAclReconcile(stored, sessionId, derived, now, this.deps.createId)
    const deleted = new Set(plan.toDelete)
    const updated = new Map(plan.toUpdate.map((u) => [u.id, u]))
    const merged: AclEntry[] = []
    for (const row of stored) {
      if (deleted.has(row.id)) continue
      const u = updated.get(row.id)
      merged.push(u ? { ...row, access: u.access, updatedAt: u.updatedAt } : { ...row })
    }
    merged.push(...plan.toInsert)
    this.reconciled.set(sessionId, derivedAclFingerprint(derived))
    this.refreshSessionCache(sessionId, merged)
    return merged
  }

  private refreshSessionCache(sessionId: string, rows: AclEntry[]): void {
    if (rows.length === 0) this.confirmed.delete(sessionId)
    else
      this.confirmed.set(
        sessionId,
        rows.map((e) => ({ ...e }))
      )
  }

  /** Synchronous confirmed read (includes live derived entries when not yet reconciled). */
  entries(sessionId: string): AclEntry[] {
    if (!this.deps.sessionExists(sessionId)) return []
    const stored = this.confirmed.get(sessionId) ?? []
    const writableWidgets = widgetAclView(stored).write
    const derived = this.deps.derivePathEntries(sessionId, writableWidgets)
    const print = derivedAclFingerprint(derived)
    if (this.reconciled.get(sessionId) === print) {
      return stored.map((e) => ({ ...e }))
    }
    const now = (this.deps.now ?? Date.now)()
    const plan = planDerivedAclReconcile(stored, sessionId, derived, now, this.deps.createId)
    const deleted = new Set(plan.toDelete)
    const updated = new Map(plan.toUpdate.map((u) => [u.id, u]))
    const merged: AclEntry[] = []
    for (const row of stored) {
      if (deleted.has(row.id)) continue
      const u = updated.get(row.id)
      merged.push(u ? { ...row, access: u.access, updatedAt: u.updatedAt } : { ...row })
    }
    merged.push(...plan.toInsert)
    return merged
  }

  entriesForDisplay(sessionId: string): AclEntry[] {
    return this.entries(sessionId).map((entry) => {
      let title: string | undefined
      if (entry.kind === 'session') title = this.deps.getSessionTitle?.(entry.target)
      else if (entry.kind === 'widget') title = this.deps.getWidgetName?.(entry.target)
      else return entry
      return title === undefined ? entry : { ...entry, targetTitle: title }
    })
  }

  pathView(sessionId: string): { read: string[]; write: string[] } {
    return pathAclView(this.entries(sessionId))
  }

  sessionGrants(sessionId: string): AclEntry[] {
    if (!this.deps.sessionExists(sessionId)) return []
    return (this.confirmed.get(sessionId) ?? [])
      .filter((e) => e.kind === 'session')
      .map((e) => ({ ...e }))
  }

  sessionView(sessionId: string): { read: string[]; write: string[] } {
    return sessionAclView(this.sessionGrants(sessionId))
  }

  widgetGrants(sessionId: string): AclEntry[] {
    if (!this.deps.sessionExists(sessionId)) return []
    return (this.confirmed.get(sessionId) ?? [])
      .filter((e) => e.kind === 'widget')
      .map((e) => ({ ...e }))
  }

  widgetView(sessionId: string): { read: string[]; write: string[] } {
    return widgetAclView(this.widgetGrants(sessionId))
  }

  private async reconcileLocked(sessionId: string): Promise<AclEntry[] | null> {
    if (!this.deps.sessionExists(sessionId)) return null
    if (this.isEphemeral(sessionId)) {
      const cached = this.confirmed.get(sessionId) ?? []
      const derived = this.deps.derivePathEntries(sessionId, widgetAclView(cached).write)
      if (this.reconciled.get(sessionId) !== derivedAclFingerprint(derived)) {
        return this.mergeDerivedInMemory(sessionId, cached)
      }
      return cached.map((e) => ({ ...e }))
    }
    const stored = await this.repo.findBySession(sessionId)
    const writableWidgets = widgetAclView(stored).write
    const derived = this.deps.derivePathEntries(sessionId, writableWidgets)
    const print = derivedAclFingerprint(derived)
    if (this.reconciled.get(sessionId) !== print) {
      const now = (this.deps.now ?? Date.now)()
      const plan = planDerivedAclReconcile(stored, sessionId, derived, now, this.deps.createId)
      await this.repo.applyReconcile(sessionId, plan)
      this.reconciled.set(sessionId, print)
      const latest = await this.repo.findBySession(sessionId)
      this.refreshSessionCache(sessionId, latest)
      return latest
    }
    this.refreshSessionCache(sessionId, stored)
    return stored
  }

  reconcileSession(sessionId: string): Promise<AclEntry[]> {
    return this.enqueue(async () => (await this.reconcileLocked(sessionId)) ?? [])
  }

  private grantInternal(
    sessionId: string,
    kind: AclKind,
    target: string,
    access: PathAccess,
    source: AclGrantSource,
    sourceKey: string
  ): Promise<AclEntry | null> {
    return this.enqueue(async () => {
      const rows = await this.reconcileLocked(sessionId)
      if (!rows) return null
      const now = (this.deps.now ?? Date.now)()
      const plan = planAclGrant(
        rows,
        sessionId,
        kind,
        target,
        access,
        source,
        sourceKey,
        now,
        this.deps.createId
      )
      if (plan.action === 'noop') return plan.entry
      if (this.isEphemeral(sessionId)) {
        const next =
          plan.action === 'update'
            ? rows.map((r) =>
                r.id === plan.entry.id
                  ? { ...r, access: plan.entry.access, updatedAt: now }
                  : { ...r }
              )
            : [...rows, { ...plan.entry }]
        this.refreshSessionCache(sessionId, next)
        this.deps.notifySessionConfigChanged(sessionId)
        return plan.entry
      }
      if (plan.action === 'update') {
        await this.repo.updateAccess(sessionId, plan.entry.id, plan.entry.access, now)
      } else {
        await this.repo.insert(plan.entry)
      }
      const latest = await this.repo.findBySession(sessionId)
      this.refreshSessionCache(sessionId, latest)
      this.deps.notifySessionConfigChanged(sessionId)
      return plan.entry
    })
  }

  grantPath(
    sessionId: string,
    path: string,
    access: PathAccess,
    opts: { source?: AclGrantSource; sourceKey?: string } = {}
  ): Promise<AclEntry | null> {
    if (!path.startsWith('/')) return Promise.resolve(null)
    return this.grantInternal(
      sessionId,
      'path',
      path,
      access,
      opts.source ?? 'user',
      opts.sourceKey ?? ''
    )
  }

  grantSession(
    sessionId: string,
    targetId: string,
    access: SessionAccess
  ): Promise<AclEntry | null> {
    if (targetId === sessionId || !this.deps.sessionExists(targetId)) return Promise.resolve(null)
    return this.grantInternal(sessionId, 'session', targetId, access, 'user', '')
  }

  grantWidget(
    sessionId: string,
    widgetId: string,
    access: WidgetAccess,
    source: AclGrantSource = 'user'
  ): Promise<AclEntry | null> {
    if (!widgetId) return Promise.resolve(null)
    return this.grantInternal(
      sessionId,
      'widget',
      widgetId,
      access,
      source,
      source === 'widget' ? widgetId : ''
    )
  }

  setAccess(sessionId: string, id: string, access: PathAccess): Promise<boolean> {
    return this.enqueue(async () => {
      const rows = await this.reconcileLocked(sessionId)
      if (!rows) return false
      const row = rows.find((e) => e.id === id)
      if (!row || !canChangeAclAccess(row) || row.access === access) return false
      const now = (this.deps.now ?? Date.now)()
      if (this.isEphemeral(sessionId)) {
        this.refreshSessionCache(
          sessionId,
          rows.map((r) => (r.id === id ? { ...r, access, updatedAt: now } : { ...r }))
        )
        this.deps.notifySessionConfigChanged(sessionId)
        return true
      }
      const changed = await this.repo.updateAccess(sessionId, id, access, now)
      if (changed) {
        const latest = await this.repo.findBySession(sessionId)
        this.refreshSessionCache(sessionId, latest)
        this.deps.notifySessionConfigChanged(sessionId)
      }
      return changed
    })
  }

  remove(sessionId: string, id: string): Promise<boolean> {
    return this.enqueue(async () => {
      const rows = await this.reconcileLocked(sessionId)
      if (!rows) return false
      const row = rows.find((e) => e.id === id)
      if (!row || !canRemoveAclEntry(row)) return false
      if (this.isEphemeral(sessionId)) {
        this.refreshSessionCache(
          sessionId,
          rows.filter((r) => r.id !== id)
        )
        this.deps.notifySessionConfigChanged(sessionId)
        return true
      }
      const removed = await this.repo.deleteById(sessionId, id)
      if (removed) {
        const latest = await this.repo.findBySession(sessionId)
        this.refreshSessionCache(sessionId, latest)
        this.deps.notifySessionConfigChanged(sessionId)
      }
      return removed
    })
  }

  initializeSession(
    sessionId: string,
    inheritFrom?: { sessionId: string; fork: boolean }
  ): Promise<void> {
    return this.enqueue(async () => {
      if (!this.deps.sessionExists(sessionId)) return
      if (inheritFrom && this.deps.sessionExists(inheritFrom.sessionId)) {
        const from = (await this.reconcileLocked(inheritFrom.sessionId)) ?? []
        const now = (this.deps.now ?? Date.now)()
        const createId = this.deps.createId ?? uuidv7
        const copies: AclEntry[] = []
        for (const row of from) {
          const copy =
            !isDerivedAclSource(row.source) ||
            (inheritFrom.fork && (row.source === 'workdir' || row.source === 'bot'))
          if (!copy) continue
          copies.push({ ...row, id: createId(), sessionId, createdAt: now, updatedAt: now })
        }
        if (!this.isEphemeral(sessionId)) {
          await this.repo.insertBatch(copies)
        } else {
          this.refreshSessionCache(sessionId, copies)
        }
      }
      await this.reconcileLocked(sessionId)
    })
  }

  deleteSession(sessionId: string): Promise<void> {
    return this.enqueue(async () => {
      this.reconciled.delete(sessionId)
      const ephemeral = this.isEphemeral(sessionId)
      this.confirmed.delete(sessionId)
      if (ephemeral) return
      await this.repo.deleteBySession(sessionId)
      try {
        const affected = await this.repo.findSessionsByTarget('session', sessionId)
        if (affected.length > 0) {
          await this.repo.deleteByTarget('session', sessionId)
          for (const otherId of affected) {
            if (otherId === sessionId) continue
            const latest = await this.repo.findBySession(otherId)
            this.refreshSessionCache(otherId, latest)
            this.deps.notifySessionConfigChanged(otherId)
          }
        }
      } catch (error) {
        this.deps.onError?.(`acl forget target failed session=${sessionId}`, error)
      }
    })
  }

  deleteWidget(widgetId: string): Promise<void> {
    return this.enqueue(async () => {
      try {
        const affected = await this.repo.findSessionsByTarget('widget', widgetId)
        if (affected.length > 0) {
          await this.repo.deleteByTarget('widget', widgetId)
          for (const sessionId of affected) {
            this.reconciled.delete(sessionId)
            const latest = await this.repo.findBySession(sessionId)
            this.refreshSessionCache(sessionId, latest)
            this.deps.notifySessionConfigChanged(sessionId)
          }
        }
      } catch (error) {
        this.deps.onError?.(`acl forget widget failed widget=${widgetId}`, error)
      }
    })
  }

  forgetReconciled(sessionId?: string): void {
    if (sessionId === undefined) this.reconciled.clear()
    else this.reconciled.delete(sessionId)
  }
}
