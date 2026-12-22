import { v7 as uuidv7 } from 'uuid'
import {
  SshCredentialSqliteDao,
  type SshCredentialAuthType,
  type SshCredentialRecord,
  type SshCredentialSafeRecord,
  type SyncAuxSqlite
} from '@shuvix/app-storage'
import { BaseDao } from './database'
import { encrypt, decryptOrEmpty } from '../utils/crypto'

/**
 * SSH Credential DAO — 委托给共享 `@shuvix/app-storage` 的 `SshCredentialSqliteDao`。
 */
export class SshCredentialDao extends BaseDao {
  private shared(): SshCredentialSqliteDao {
    const adapter: SyncAuxSqlite = {
      query: <T>(sql: string, params: readonly unknown[] = []): T[] =>
        this.stmt(sql).all(...params) as T[],
      run: (sql: string, params: readonly unknown[] = []) => {
        const res = this.stmt(sql).run(...params)
        return { changes: Number(res.changes ?? 0) }
      }
    }
    return new SshCredentialSqliteDao(adapter, { encrypt, decryptOrEmpty })
  }

  findAll(): SshCredentialRecord[] {
    return this.shared().findAll()
  }

  findAllSafe(): SshCredentialSafeRecord[] {
    return this.shared().findAllSafe()
  }

  findById(id: string): SshCredentialRecord | undefined {
    return this.shared().findById(id)
  }

  findByName(name: string): SshCredentialRecord | undefined {
    return this.shared().findByName(name)
  }

  insert(credential: {
    name: string
    host: string
    port?: number
    username: string
    authType?: SshCredentialAuthType
    privateKey?: string
    passphrase?: string
    password?: string
    jumpHostId?: string | null
    description?: string
  }): string {
    const id = uuidv7()
    this.shared().insert(id, credential)
    return id
  }

  update(
    id: string,
    fields: Partial<{
      name: string
      host: string
      port: number
      username: string
      authType: SshCredentialAuthType
      privateKey: string
      passphrase: string
      password: string
      jumpHostId: string | null
      description: string
    }>
  ): void {
    this.shared().update(id, fields)
  }

  deleteById(id: string): void {
    this.shared().deleteById(id)
  }
}

export const sshCredentialDao = new SshCredentialDao()
