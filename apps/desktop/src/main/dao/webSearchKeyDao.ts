import { WebSearchKeySqliteDao, type SyncAuxSqlite } from '@shuvix/app-storage'
import { BaseDao } from './database'
import { decryptOrEmpty, encrypt } from '../utils/crypto'

/**
 * web_search_keys 表 —— 委托给共享 `@shuvix/app-storage` 的 `WebSearchKeySqliteDao`。
 */
export class WebSearchKeyDao extends BaseDao {
  private shared(): WebSearchKeySqliteDao {
    const adapter: SyncAuxSqlite = {
      query: <T>(sql: string, params: readonly unknown[] = []): T[] =>
        this.stmt(sql).all(...params) as T[],
      run: (sql: string, params: readonly unknown[] = []) => {
        const res = this.stmt(sql).run(...params)
        return { changes: Number(res.changes ?? 0) }
      }
    }
    return new WebSearchKeySqliteDao(adapter, { encrypt, decryptOrEmpty })
  }

  find(provider: string): string {
    return this.shared().find(provider)
  }

  set(provider: string, apiKey: string): void {
    this.shared().set(provider, apiKey)
  }

  delete(provider: string): void {
    this.shared().delete(provider)
  }
}

export const webSearchKeyDao = new WebSearchKeyDao()
