import { HttpLogSqliteDao, type SyncAuxSqlite } from '@shuvix/app-storage'
import { BaseDao } from './database'
import type { HttpLog } from './types'
import type { HttpLogSummary } from '../types'

/**
 * HTTP 日志 DAO — 委托给共享 `@shuvix/app-storage` 的 `HttpLogSqliteDao`。
 */
export class HttpLogDao extends BaseDao {
  private shared(): HttpLogSqliteDao {
    const adapter: SyncAuxSqlite = {
      query: <T>(sql: string, params: readonly unknown[] = []): T[] =>
        this.stmt(sql).all(...params) as T[],
      run: (sql: string, params: readonly unknown[] = []) => {
        const res = this.stmt(sql).run(...params)
        return { changes: Number(res.changes ?? 0) }
      }
    }
    return new HttpLogSqliteDao(adapter)
  }

  insert(log: HttpLog): void {
    this.shared().insert(log)
  }

  list(
    params: { sessionId?: string; provider?: string; model?: string; limit?: number } = {}
  ): HttpLogSummary[] {
    return this.shared().list(params)
  }

  getById(id: string): HttpLog | undefined {
    return this.shared().getById(id)
  }

  updateUsage(
    id: string,
    inputTokens: number,
    outputTokens: number,
    totalTokens: number,
    response?: string
  ): void {
    this.shared().updateUsage(id, inputTokens, outputTokens, totalTokens, response)
  }

  clear(): void {
    this.shared().clear()
  }

  deleteById(id: string): void {
    this.shared().deleteById(id)
  }

  deleteBySessionId(sessionId: string): void {
    this.shared().deleteBySessionId(sessionId)
  }
}

export const httpLogDao = new HttpLogDao()
