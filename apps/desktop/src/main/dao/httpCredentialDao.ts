import { v7 as uuidv7 } from 'uuid'
import {
  HttpCredentialSqliteDao,
  type HttpCredentialInsertInput,
  type HttpCredentialRecord,
  type HttpCredentialSafeRecord,
  type HttpCredentialUpdateInput,
  type SyncAuxSqlite
} from '@shuvix/app-storage'
import { BaseDao } from './database'
import { encrypt, decryptOrEmpty } from '../utils/crypto'

/** HTTP 凭据 DAO —— 委托给共享 `@shuvix/app-storage` 的 `HttpCredentialSqliteDao`（与 iOS 同一实现）。 */
export class HttpCredentialDao extends BaseDao {
  private shared(): HttpCredentialSqliteDao {
    const adapter: SyncAuxSqlite = {
      query: <T>(sql: string, params: readonly unknown[] = []): T[] =>
        this.stmt(sql).all(...params) as T[],
      run: (sql: string, params: readonly unknown[] = []) => {
        const res = this.stmt(sql).run(...params)
        return { changes: Number(res.changes ?? 0) }
      }
    }
    return new HttpCredentialSqliteDao(adapter, { encrypt, decryptOrEmpty })
  }

  findAll(): HttpCredentialRecord[] {
    return this.shared().findAll()
  }

  findAllSafe(): HttpCredentialSafeRecord[] {
    return this.shared().findAllSafe()
  }

  findById(id: string): HttpCredentialRecord | undefined {
    return this.shared().findById(id)
  }

  insert(credential: HttpCredentialInsertInput): string {
    const id = uuidv7()
    this.shared().insert(id, credential)
    return id
  }

  update(id: string, fields: HttpCredentialUpdateInput): void {
    this.shared().update(id, fields)
  }

  deleteById(id: string): void {
    this.shared().deleteById(id)
  }
}

export const httpCredentialDao = new HttpCredentialDao()
