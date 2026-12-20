import { v7 as uuidv7 } from 'uuid'
import { DbCredentialSqliteDao, type SyncAuxSqlite } from '@shuvix/app-storage'
import { BaseDao } from './database'
import { encrypt, decryptOrEmpty } from '../utils/crypto'
import type { DbAuthType, DbCredential, DbCredentialMetadata, DbType } from './types'

/**
 * DB Credential DAO — 委托给共享 `@shuvix/app-storage` 的 `DbCredentialSqliteDao`。
 */
export class DbCredentialDao extends BaseDao {
  private shared(): DbCredentialSqliteDao {
    const adapter: SyncAuxSqlite = {
      query: <T>(sql: string, params: readonly unknown[] = []): T[] =>
        this.stmt(sql).all(...params) as T[],
      run: (sql: string, params: readonly unknown[] = []) => {
        const res = this.stmt(sql).run(...params)
        return { changes: Number(res.changes ?? 0) }
      }
    }
    return new DbCredentialSqliteDao(adapter, { encrypt, decryptOrEmpty })
  }

  findAll(): DbCredential[] {
    return this.shared().findAll() as DbCredential[]
  }

  findAllSafe(): Omit<DbCredential, 'password'>[] {
    return this.shared().findAllSafe() as unknown as Omit<DbCredential, 'password'>[]
  }

  findAllNamesWithType(): Array<{ name: string; dbType: DbType; readonly: boolean }> {
    return this.shared().findAllNamesWithType() as Array<{
      name: string
      dbType: DbType
      readonly: boolean
    }>
  }

  findByName(name: string): DbCredential | undefined {
    return this.shared().findByName(name) as DbCredential | undefined
  }

  insert(credential: {
    name: string
    dbType: DbType
    host?: string
    port?: number
    username?: string
    password?: string
    database?: string
    authType?: DbAuthType
    token?: string
    connStr?: string
    readonly?: boolean
    metadata?: DbCredentialMetadata
  }): string {
    const id = uuidv7()
    this.shared().insert(id, credential)
    return id
  }

  update(
    id: string,
    fields: Partial<{
      name: string
      dbType: DbType
      host: string
      port: number
      username: string
      password: string
      database: string
      authType: DbAuthType
      token: string
      connStr: string
      readonly: boolean
      metadata: DbCredentialMetadata
    }>
  ): void {
    this.shared().update(id, fields)
  }

  deleteById(id: string): void {
    this.shared().deleteById(id)
  }
}

export const dbCredentialDao = new DbCredentialDao()
