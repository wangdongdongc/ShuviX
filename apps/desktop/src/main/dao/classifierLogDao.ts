import { ClassifierLogSqliteDao, type SyncAuxSqlite } from '@shuvix/app-storage'
import { BaseDao } from './database'
import type { ClassifierLog } from './types'
import type { ClassifierLogListParams, ClassifierLogSummary } from '../types'

/**
 * 分类器调用日志 DAO —— 委托给共享 `@shuvix/app-storage` 的 `ClassifierLogSqliteDao`。
 */
export class ClassifierLogDao extends BaseDao {
  private shared(): ClassifierLogSqliteDao {
    const adapter: SyncAuxSqlite = {
      query: <T>(sql: string, params: readonly unknown[] = []): T[] =>
        this.stmt(sql).all(...params) as T[],
      run: (sql: string, params: readonly unknown[] = []) => {
        const res = this.stmt(sql).run(...params)
        return { changes: Number(res.changes ?? 0) }
      }
    }
    return new ClassifierLogSqliteDao(adapter)
  }

  insert(log: ClassifierLog): void {
    this.shared().insert(log)
  }

  list(params: ClassifierLogListParams = {}): ClassifierLogSummary[] {
    return this.shared().list(params)
  }

  getById(id: string): ClassifierLog | undefined {
    return this.shared().getById(id)
  }

  scenes(): string[] {
    return this.shared().scenes()
  }

  clear(): void {
    this.shared().clear()
  }

  prune(keep: number): void {
    this.shared().prune(keep)
  }
}

export const classifierLogDao = new ClassifierLogDao()
