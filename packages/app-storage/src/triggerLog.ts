/**
 * Shared Trigger Log persistence (`trigger_logs`, schema v35).
 *
 * Used by both desktop (`TriggerLogDao`) and iOS (`iosTriggerLogs`).
 */
import type { SqliteDatabase } from '@earendil-works/chord/sqlite'
import type { TriggerLogEntry, TriggerLogOutcome } from '@shuvix/chat-protocol/triggerSources'

export type TriggerLogRow = Omit<TriggerLogEntry, 'event'> & { event: string }

export interface SyncTriggerLogSqlite {
  query<T>(sql: string, params?: readonly unknown[]): T[]
  run(sql: string, params?: readonly unknown[]): { changes: number }
}

export const TRIGGER_LOG_SQL = {
  insert: `INSERT INTO trigger_logs (id, createdAt, updatedAt, sourceId, trigger, bot, botDisplayName, botFile,
         bindingIndex, "when", outcome, sessionId, error, event)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  updateOutcome: `UPDATE trigger_logs SET outcome = ?, error = ?, updatedAt = ? WHERE id = ?`,
  markStartedInterrupted: `UPDATE trigger_logs SET outcome = 'interrupted', updatedAt = ? WHERE outcome = 'started'`,
  list: `SELECT * FROM trigger_logs ORDER BY createdAt DESC, id DESC LIMIT ?`,
  clear: `DELETE FROM trigger_logs`,
  prune: `DELETE FROM trigger_logs WHERE id NOT IN
         (SELECT id FROM trigger_logs ORDER BY createdAt DESC, id DESC LIMIT ?)`
} as const

export function decodeTriggerLogRow(row: TriggerLogRow): TriggerLogEntry {
  let event: Record<string, unknown> = {}
  try {
    const parsed: unknown = JSON.parse(row.event)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      event = parsed as Record<string, unknown>
    }
  } catch {
    event = {}
  }
  return { ...row, event }
}

/** Synchronous SQLite DAO for desktop (`better-sqlite3` / `node:sqlite`). */
export class TriggerLogSqliteDao {
  constructor(private readonly db: SyncTriggerLogSqlite) {}

  insert(entry: TriggerLogEntry): void {
    this.db.run(TRIGGER_LOG_SQL.insert, [
      entry.id,
      entry.createdAt,
      entry.updatedAt,
      entry.sourceId,
      entry.trigger,
      entry.bot,
      entry.botDisplayName,
      entry.botFile,
      entry.bindingIndex,
      entry.when,
      entry.outcome,
      entry.sessionId,
      entry.error,
      JSON.stringify(entry.event)
    ])
  }

  updateOutcome(
    id: string,
    patch: { outcome: TriggerLogOutcome; error?: string; updatedAt: number }
  ): void {
    this.db.run(TRIGGER_LOG_SQL.updateOutcome, [
      patch.outcome,
      patch.error ?? '',
      patch.updatedAt,
      id
    ])
  }

  markStartedInterrupted(updatedAt: number): number {
    return this.db.run(TRIGGER_LOG_SQL.markStartedInterrupted, [updatedAt]).changes
  }

  list(limit: number): TriggerLogEntry[] {
    return this.db.query<TriggerLogRow>(TRIGGER_LOG_SQL.list, [limit]).map(decodeTriggerLogRow)
  }

  clear(): void {
    this.db.run(TRIGGER_LOG_SQL.clear)
  }

  prune(keep: number): void {
    this.db.run(TRIGGER_LOG_SQL.prune, [keep])
  }
}

export interface AsyncTriggerLogStore {
  insert(entry: TriggerLogEntry): Promise<void>
  updateOutcome(
    id: string,
    patch: { outcome: TriggerLogOutcome; error?: string; updatedAt: number }
  ): Promise<void>
  markStartedInterrupted(updatedAt: number): Promise<number>
  list(limit: number): Promise<TriggerLogEntry[]>
  clear(): Promise<void>
  prune(keep: number): Promise<void>
}

/** Asynchronous SQLite DAO for iOS native `shuvix.db`. */
export class AsyncTriggerLogSqliteDao implements AsyncTriggerLogStore {
  constructor(private readonly db: SqliteDatabase) {}

  async insert(entry: TriggerLogEntry): Promise<void> {
    await this.db.run(
      TRIGGER_LOG_SQL.insert,
      entry.id,
      entry.createdAt,
      entry.updatedAt,
      entry.sourceId,
      entry.trigger,
      entry.bot,
      entry.botDisplayName,
      entry.botFile,
      entry.bindingIndex,
      entry.when,
      entry.outcome,
      entry.sessionId,
      entry.error,
      JSON.stringify(entry.event)
    )
  }

  async updateOutcome(
    id: string,
    patch: { outcome: TriggerLogOutcome; error?: string; updatedAt: number }
  ): Promise<void> {
    await this.db.run(
      TRIGGER_LOG_SQL.updateOutcome,
      patch.outcome,
      patch.error ?? '',
      patch.updatedAt,
      id
    )
  }

  async markStartedInterrupted(updatedAt: number): Promise<number> {
    return this.db.runCounted(TRIGGER_LOG_SQL.markStartedInterrupted, updatedAt)
  }

  async list(limit: number): Promise<TriggerLogEntry[]> {
    const rows = await this.db.all<TriggerLogRow>(TRIGGER_LOG_SQL.list, limit)
    return rows.map(decodeTriggerLogRow)
  }

  async clear(): Promise<void> {
    await this.db.run(TRIGGER_LOG_SQL.clear)
  }

  async prune(keep: number): Promise<void> {
    await this.db.run(TRIGGER_LOG_SQL.prune, keep)
  }
}

/** In-memory Trigger Log store for iOS preview / unit tests. */
export class InMemoryTriggerLogDao implements AsyncTriggerLogStore {
  private entries: TriggerLogEntry[] = []

  async insert(entry: TriggerLogEntry): Promise<void> {
    this.entries.push({ ...entry, event: { ...entry.event } })
  }

  async updateOutcome(
    id: string,
    patch: { outcome: TriggerLogOutcome; error?: string; updatedAt: number }
  ): Promise<void> {
    const target = this.entries.find((e) => e.id === id)
    if (!target) return
    target.outcome = patch.outcome
    target.error = patch.error ?? ''
    target.updatedAt = patch.updatedAt
  }

  async markStartedInterrupted(updatedAt: number): Promise<number> {
    let count = 0
    for (const entry of this.entries) {
      if (entry.outcome === 'started') {
        entry.outcome = 'interrupted'
        entry.updatedAt = updatedAt
        count++
      }
    }
    return count
  }

  async list(limit: number): Promise<TriggerLogEntry[]> {
    return [...this.entries]
      .sort((a, b) =>
        b.createdAt !== a.createdAt ? b.createdAt - a.createdAt : b.id.localeCompare(a.id)
      )
      .slice(0, limit)
      .map((e) => ({ ...e, event: { ...e.event } }))
  }

  async clear(): Promise<void> {
    this.entries = []
  }

  async prune(keep: number): Promise<void> {
    const kept = await this.list(keep)
    const ids = new Set(kept.map((e) => e.id))
    this.entries = this.entries.filter((e) => ids.has(e.id))
  }
}
