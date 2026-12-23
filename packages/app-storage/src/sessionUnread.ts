/**
 * Shared inbox read/unread storage and business rules (`session_unread` table, v40/v44).
 *
 * Desktop (sync better-sqlite3) and iOS (async ShuviXSqlitePlugin / preview in-memory) share
 * the exact same SQL statements, row decoding, and turn/manual/read/delete semantics.
 */
import type { SqliteDatabase } from '@earendil-works/chord/sqlite'
import { isChromeTabSessionSettings } from '@shuvix/chat-protocol/chromeTabSession'
import type { ChatEvent } from '@shuvix/chat-protocol/events'
import { turnInboxOutcome, type SessionUnread } from '@shuvix/chat-protocol/sessionUnread'
import { isDrivingOrigin, type InputOrigin } from '@shuvix/chat-protocol/types/inputOrigin'

export interface SessionUnreadRow {
  sessionId: string
  since: number
  anchorAt: number | null
  failed: number
  manual: number
  readAt: number | null
}

export const SESSION_UNREAD_SQL = {
  findAll: 'SELECT sessionId, since, anchorAt, failed, manual, readAt FROM session_unread',
  findBySessionId:
    'SELECT sessionId, since, anchorAt, failed, manual, readAt FROM session_unread WHERE sessionId = ?',
  markTurn: `INSERT INTO session_unread (sessionId, since, anchorAt, failed, manual, readAt)
       VALUES (?, ?, ?, ?, 0, NULL)
       ON CONFLICT(sessionId) DO UPDATE SET
         since = CASE WHEN session_unread.readAt IS NOT NULL THEN excluded.since
                      ELSE session_unread.since END,
         anchorAt = CASE WHEN session_unread.readAt IS NOT NULL THEN excluded.anchorAt
                         WHEN session_unread.manual = 1 THEN excluded.anchorAt
                         ELSE COALESCE(session_unread.anchorAt, excluded.anchorAt) END,
         failed = excluded.failed,
         manual = 0,
         readAt = NULL`,
  markTurnRead: `INSERT INTO session_unread (sessionId, since, anchorAt, failed, manual, readAt)
       VALUES (?, ?, ?, ?, 0, ?)
       ON CONFLICT(sessionId) DO UPDATE SET
         since = excluded.since,
         anchorAt = excluded.anchorAt,
         failed = excluded.failed,
         manual = 0,
         readAt = excluded.readAt`,
  markManual: `INSERT INTO session_unread (sessionId, since, anchorAt, failed, manual, readAt)
       VALUES (?, ?, NULL, 0, 1, NULL)
       ON CONFLICT(sessionId) DO UPDATE SET
         since = excluded.since,
         anchorAt = NULL,
         failed = 0,
         manual = 1,
         readAt = NULL
       WHERE session_unread.readAt IS NOT NULL`,
  markReadBySessionId:
    'UPDATE session_unread SET readAt = ? WHERE sessionId = ? AND readAt IS NULL',
  listUnreadIds: 'SELECT sessionId FROM session_unread WHERE readAt IS NULL',
  markAllRead: 'UPDATE session_unread SET readAt = ? WHERE readAt IS NULL',
  deleteBySessionId: 'DELETE FROM session_unread WHERE sessionId = ?'
} as const

export function decodeSessionUnreadRow(row: SessionUnreadRow): SessionUnread {
  return {
    since: row.since,
    ...(row.anchorAt === null ? {} : { anchorAt: row.anchorAt }),
    failed: row.failed === 1,
    manual: row.manual === 1,
    ...(row.readAt === null ? {} : { readAt: row.readAt })
  }
}

/** Synchronous unread table contract (used by desktop better-sqlite3 DAO and in-memory mirrors). */
export interface SyncSessionUnreadStore {
  findAll(): Record<string, SessionUnread>
  findBySessionId(sessionId: string): SessionUnread | null
  markTurn(sessionId: string, at: number, anchorAt: number | null, failed: boolean): void
  markTurnRead(sessionId: string, at: number, anchorAt: number | null, failed: boolean): void
  markManual(sessionId: string, at: number): void
  markReadBySessionId(sessionId: string, readAt: number): number
  markAllRead(readAt: number): string[]
  deleteBySessionId(sessionId: string): number
}

/** Asynchronous unread repository contract (used by iOS SQLite & async hosts). */
export interface AsyncSessionUnreadRepository {
  findAll(): Promise<Record<string, SessionUnread>>
  findBySessionId(sessionId: string): Promise<SessionUnread | null>
  markTurn(sessionId: string, at: number, anchorAt: number | null, failed: boolean): Promise<void>
  markTurnRead(
    sessionId: string,
    at: number,
    anchorAt: number | null,
    failed: boolean
  ): Promise<void>
  markManual(sessionId: string, at: number): Promise<void>
  markReadBySessionId(sessionId: string, readAt: number): Promise<number>
  markAllRead(readAt: number): Promise<string[]>
  deleteBySessionId(sessionId: string): Promise<number>
}

export class SessionUnreadSqliteDao implements AsyncSessionUnreadRepository {
  constructor(private readonly db: SqliteDatabase) {}

  async findAll(): Promise<Record<string, SessionUnread>> {
    const rows = await this.db.all<SessionUnreadRow>(SESSION_UNREAD_SQL.findAll)
    const result: Record<string, SessionUnread> = {}
    for (const row of rows) result[row.sessionId] = decodeSessionUnreadRow(row)
    return result
  }

  async findBySessionId(sessionId: string): Promise<SessionUnread | null> {
    const row = await this.db.get<SessionUnreadRow>(SESSION_UNREAD_SQL.findBySessionId, sessionId)
    return row ? decodeSessionUnreadRow(row) : null
  }

  async markTurn(
    sessionId: string,
    at: number,
    anchorAt: number | null,
    failed: boolean
  ): Promise<void> {
    await this.db.run(SESSION_UNREAD_SQL.markTurn, sessionId, at, anchorAt, failed ? 1 : 0)
  }

  async markTurnRead(
    sessionId: string,
    at: number,
    anchorAt: number | null,
    failed: boolean
  ): Promise<void> {
    await this.db.run(SESSION_UNREAD_SQL.markTurnRead, sessionId, at, anchorAt, failed ? 1 : 0, at)
  }

  async markManual(sessionId: string, at: number): Promise<void> {
    await this.db.run(SESSION_UNREAD_SQL.markManual, sessionId, at)
  }

  async markReadBySessionId(sessionId: string, readAt: number): Promise<number> {
    return await this.db.runCounted(SESSION_UNREAD_SQL.markReadBySessionId, readAt, sessionId)
  }

  async markAllRead(readAt: number): Promise<string[]> {
    return await this.db.transaction(async (tx) => {
      const rows = await tx.all<{ sessionId: string }>(SESSION_UNREAD_SQL.listUnreadIds)
      const ids = rows.map((r) => r.sessionId)
      if (ids.length > 0) {
        await tx.run(SESSION_UNREAD_SQL.markAllRead, readAt)
      }
      return ids
    })
  }

  async deleteBySessionId(sessionId: string): Promise<number> {
    return await this.db.runCounted(SESSION_UNREAD_SQL.deleteBySessionId, sessionId)
  }
}

export class InMemorySessionUnreadStore implements AsyncSessionUnreadRepository {
  private readonly rows = new Map<string, SessionUnread>()

  async findAll(): Promise<Record<string, SessionUnread>> {
    const out: Record<string, SessionUnread> = {}
    for (const [id, value] of this.rows) out[id] = { ...value }
    return out
  }

  async findBySessionId(sessionId: string): Promise<SessionUnread | null> {
    const row = this.rows.get(sessionId)
    return row ? { ...row } : null
  }

  async markTurn(
    sessionId: string,
    at: number,
    anchorAt: number | null,
    failed: boolean
  ): Promise<void> {
    const existing = this.rows.get(sessionId)
    if (!existing || existing.readAt !== undefined) {
      this.rows.set(sessionId, {
        since: at,
        ...(anchorAt === null ? {} : { anchorAt }),
        failed,
        manual: false
      })
      return
    }
    const nextAnchor = existing.manual ? anchorAt : (existing.anchorAt ?? anchorAt)
    this.rows.set(sessionId, {
      since: existing.since,
      ...(nextAnchor === null ? {} : { anchorAt: nextAnchor }),
      failed,
      manual: false
    })
  }

  async markTurnRead(
    sessionId: string,
    at: number,
    anchorAt: number | null,
    failed: boolean
  ): Promise<void> {
    this.rows.set(sessionId, {
      since: at,
      ...(anchorAt === null ? {} : { anchorAt }),
      failed,
      manual: false,
      readAt: at
    })
  }

  async markManual(sessionId: string, at: number): Promise<void> {
    const existing = this.rows.get(sessionId)
    if (existing && existing.readAt === undefined) return
    this.rows.set(sessionId, {
      since: at,
      failed: false,
      manual: true
    })
  }

  async markReadBySessionId(sessionId: string, readAt: number): Promise<number> {
    const existing = this.rows.get(sessionId)
    if (!existing || existing.readAt !== undefined) return 0
    this.rows.set(sessionId, { ...existing, readAt })
    return 1
  }

  async markAllRead(readAt: number): Promise<string[]> {
    const changed: string[] = []
    for (const [id, row] of this.rows) {
      if (row.readAt === undefined) {
        this.rows.set(id, { ...row, readAt })
        changed.push(id)
      }
    }
    return changed
  }

  async deleteBySessionId(sessionId: string): Promise<number> {
    return this.rows.delete(sessionId) ? 1 : 0
  }
}

export interface SessionUnreadHostDeps {
  isSessionRow: (sessionId: string) => boolean
  isEphemeral?: (sessionId: string) => boolean
  pickChromeTabSettings?: (sessionId: string) => { chromeTab?: unknown } | undefined
  getRunOrigin?: (sessionId: string) => InputOrigin | undefined
  isSessionInFront: (sessionId: string) => boolean
  publish: (sessionId: string, unread: SessionUnread | null) => void
  onError?: (message: string, error: unknown) => void
  now?: () => number
}

function isExcludedSession(deps: SessionUnreadHostDeps, sessionId: string): boolean {
  if (deps.isEphemeral?.(sessionId)) return true
  if (!deps.pickChromeTabSettings) return false
  try {
    return isChromeTabSessionSettings(deps.pickChromeTabSettings(sessionId))
  } catch {
    return false
  }
}

/**
 * Shared synchronous unread controller (desktop main process over better-sqlite3).
 */
export class SyncSessionUnreadController {
  private readonly runStartedAt = new Map<string, number>()

  constructor(
    private store: SyncSessionUnreadStore | null,
    private readonly deps: SessionUnreadHostDeps
  ) {}

  setStore(store: SyncSessionUnreadStore | null): void {
    this.store = store
  }

  observe(event: ChatEvent): void {
    const now = this.deps.now ?? Date.now
    if (event.type === 'agent_start') {
      if (this.deps.isSessionRow(event.sessionId)) {
        this.runStartedAt.set(event.sessionId, now())
      }
      return
    }
    if (event.type !== 'agent_end') return
    const sessionId = event.sessionId
    const startedAt = this.runStartedAt.get(sessionId)
    this.runStartedAt.delete(sessionId)
    const root = this.deps.isSessionRow(sessionId)
    const origin = root ? this.deps.getRunOrigin?.(sessionId) : undefined
    const outcome = turnInboxOutcome({
      reason: event.reason,
      isSessionRoot: root,
      excluded: root && isExcludedSession(this.deps, sessionId),
      driven: origin !== undefined && isDrivingOrigin(origin),
      inFront: root && this.deps.isSessionInFront(sessionId)
    })
    if (!outcome || !this.store) return
    const at = now()
    if (outcome === 'read') {
      this.store.markTurnRead(sessionId, at, startedAt ?? null, event.reason === 'error')
    } else {
      this.store.markTurn(sessionId, at, startedAt ?? null, event.reason === 'error')
    }
    this.deps.publish(sessionId, this.store.findBySessionId(sessionId))
  }

  seen(sessionId: string): void {
    if (!this.store) return
    const now = this.deps.now ?? Date.now
    if (this.store.markReadBySessionId(sessionId, now()) > 0) {
      this.deps.publish(sessionId, this.store.findBySessionId(sessionId))
    }
  }

  markRead(sessionId: string): void {
    this.seen(sessionId)
  }

  markAllRead(): void {
    if (!this.store) return
    const now = this.deps.now ?? Date.now
    for (const sessionId of this.store.markAllRead(now())) {
      this.deps.publish(sessionId, this.store.findBySessionId(sessionId))
    }
  }

  markUnread(sessionId: string): void {
    if (
      !this.store ||
      !this.deps.isSessionRow(sessionId) ||
      isExcludedSession(this.deps, sessionId)
    ) {
      return
    }
    const existing = this.store.findBySessionId(sessionId)
    if (existing && existing.readAt === undefined) return
    const now = this.deps.now ?? Date.now
    this.store.markManual(sessionId, now())
    this.deps.publish(sessionId, this.store.findBySessionId(sessionId))
  }

  list(): Record<string, SessionUnread> {
    return this.store?.findAll() ?? {}
  }

  forgetSession(sessionId: string): void {
    this.runStartedAt.delete(sessionId)
    try {
      this.store?.deleteBySessionId(sessionId)
    } catch (error) {
      this.deps.onError?.(`delete session unread failed session=${sessionId}`, error)
    }
  }
}

/**
 * Shared asynchronous unread controller (iOS over ShuviXSqlitePlugin / preview).
 *
 * Maintains a confirmed in-memory snapshot hydrated on `initialize()` and updated only after
 * the backing repository write commits, serialized through a single write queue.
 */
export class AsyncSessionUnreadController {
  private readonly runStartedAt = new Map<string, number>()
  private readonly confirmed = new Map<string, SessionUnread>()
  private writeQueue: Promise<void> = Promise.resolve()

  constructor(
    private readonly repo: AsyncSessionUnreadRepository,
    private readonly deps: SessionUnreadHostDeps
  ) {}

  async initialize(): Promise<void> {
    const all = await this.repo.findAll()
    this.confirmed.clear()
    for (const [id, entry] of Object.entries(all)) {
      this.confirmed.set(id, { ...entry })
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

  async flush(): Promise<void> {
    await this.writeQueue
  }

  list(): Record<string, SessionUnread> {
    const out: Record<string, SessionUnread> = {}
    for (const [id, entry] of this.confirmed) out[id] = { ...entry }
    return out
  }

  observe(event: ChatEvent): Promise<void> | void {
    const now = this.deps.now ?? Date.now
    if (event.type === 'agent_start') {
      if (this.deps.isSessionRow(event.sessionId)) {
        this.runStartedAt.set(event.sessionId, now())
      }
      return
    }
    if (event.type !== 'agent_end') return
    const sessionId = event.sessionId
    const startedAt = this.runStartedAt.get(sessionId)
    this.runStartedAt.delete(sessionId)
    const root = this.deps.isSessionRow(sessionId)
    const origin = root ? this.deps.getRunOrigin?.(sessionId) : undefined
    const outcome = turnInboxOutcome({
      reason: event.reason,
      isSessionRoot: root,
      excluded: root && isExcludedSession(this.deps, sessionId),
      driven: origin !== undefined && isDrivingOrigin(origin),
      inFront: root && this.deps.isSessionInFront(sessionId)
    })
    if (!outcome) return
    const at = now()
    const failed = event.reason === 'error'
    return this.enqueue(async () => {
      try {
        if (outcome === 'read') {
          await this.repo.markTurnRead(sessionId, at, startedAt ?? null, failed)
        } else {
          await this.repo.markTurn(sessionId, at, startedAt ?? null, failed)
        }
        const latest = await this.repo.findBySessionId(sessionId)
        if (latest) this.confirmed.set(sessionId, { ...latest })
        this.deps.publish(sessionId, latest)
      } catch (error) {
        this.deps.onError?.(`record turn inbox outcome failed session=${sessionId}`, error)
      }
    })
  }

  seen(sessionId: string): Promise<void> {
    const now = this.deps.now ?? Date.now
    const readAt = now()
    return this.enqueue(async () => {
      try {
        const changed = await this.repo.markReadBySessionId(sessionId, readAt)
        if (changed > 0) {
          const latest = await this.repo.findBySessionId(sessionId)
          if (latest) this.confirmed.set(sessionId, { ...latest })
          this.deps.publish(sessionId, latest)
        }
      } catch (error) {
        this.deps.onError?.(`markRead failed session=${sessionId}`, error)
      }
    })
  }

  markRead(sessionId: string): Promise<void> {
    return this.seen(sessionId)
  }

  markAllRead(): Promise<void> {
    const now = this.deps.now ?? Date.now
    const readAt = now()
    return this.enqueue(async () => {
      try {
        const ids = await this.repo.markAllRead(readAt)
        for (const sessionId of ids) {
          const latest = await this.repo.findBySessionId(sessionId)
          if (latest) this.confirmed.set(sessionId, { ...latest })
          this.deps.publish(sessionId, latest)
        }
      } catch (error) {
        this.deps.onError?.('markAllRead failed', error)
      }
    })
  }

  markUnread(sessionId: string): Promise<void> {
    if (!this.deps.isSessionRow(sessionId) || isExcludedSession(this.deps, sessionId)) {
      return Promise.resolve()
    }
    const now = this.deps.now ?? Date.now
    const at = now()
    return this.enqueue(async () => {
      try {
        const existing = await this.repo.findBySessionId(sessionId)
        if (existing && existing.readAt === undefined) return
        await this.repo.markManual(sessionId, at)
        const latest = await this.repo.findBySessionId(sessionId)
        if (latest) this.confirmed.set(sessionId, { ...latest })
        this.deps.publish(sessionId, latest)
      } catch (error) {
        this.deps.onError?.(`markUnread failed session=${sessionId}`, error)
      }
    })
  }

  forgetSession(sessionId: string): Promise<void> {
    this.runStartedAt.delete(sessionId)
    return this.enqueue(async () => {
      try {
        await this.repo.deleteBySessionId(sessionId)
        this.confirmed.delete(sessionId)
      } catch (error) {
        this.deps.onError?.(`delete session unread failed session=${sessionId}`, error)
      }
    })
  }
}
