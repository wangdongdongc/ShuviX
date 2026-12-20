import { TriggerLogSqliteDao, type SyncTriggerLogSqlite } from '@shuvix/app-storage'
import { BaseDao } from './database'
import type { TriggerLogEntry, TriggerLogOutcome } from '@shuvix/chat-protocol/triggerSources'

/**
 * 触发日志 DAO —— 委托给共享 `@shuvix/app-storage` 的 `TriggerLogSqliteDao`。
 */
export class TriggerLogDao extends BaseDao {
  private shared(): TriggerLogSqliteDao {
    const adapter: SyncTriggerLogSqlite = {
      query: <T>(sql: string, params: readonly unknown[] = []): T[] =>
        this.stmt(sql).all(...params) as T[],
      run: (sql: string, params: readonly unknown[] = []) => {
        const res = this.stmt(sql).run(...params)
        return { changes: Number(res.changes ?? 0) }
      }
    }
    return new TriggerLogSqliteDao(adapter)
  }

  insert(entry: TriggerLogEntry): void {
    this.shared().insert(entry)
  }

  updateOutcome(
    id: string,
    patch: { outcome: TriggerLogOutcome; error?: string; updatedAt: number }
  ): void {
    this.shared().updateOutcome(id, patch)
  }

  markStartedInterrupted(updatedAt: number): number {
    return this.shared().markStartedInterrupted(updatedAt)
  }

  list(limit: number): TriggerLogEntry[] {
    return this.shared().list(limit)
  }

  clear(): void {
    this.shared().clear()
  }

  prune(keep: number): void {
    this.shared().prune(keep)
  }
}

export const triggerLogDao = new TriggerLogDao()
