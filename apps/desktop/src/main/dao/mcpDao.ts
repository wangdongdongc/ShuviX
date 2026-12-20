import {
  McpServerSqliteDao,
  type McpMetadataPatch,
  type McpSecretCodec,
  type McpServerUpdateFields,
  type SyncMcpServerSqlite
} from '@shuvix/app-storage'
import { BaseDao } from './database'
import { decryptOrEmpty, encrypt, isEncrypted } from '../utils/crypto'
import type { McpServer } from './types'

export type { McpMetadataPatch }

const DESKTOP_CODEC: McpSecretCodec = {
  encrypt,
  decryptOrEmpty,
  isEncrypted
}

/**
 * MCP Server DAO — 委托给共享 `@shuvix/app-storage` 的 `McpServerSqliteDao`。
 */
export class McpDao extends BaseDao {
  private shared(): McpServerSqliteDao {
    const adapter: SyncMcpServerSqlite = {
      query: <T>(sql: string, params: readonly unknown[] = []): T[] =>
        this.stmt(sql).all(...params) as T[],
      run: (sql: string, params: readonly unknown[] = []) => {
        const res = this.stmt(sql).run(...params)
        return { changes: Number(res.changes ?? 0) }
      }
    }
    return new McpServerSqliteDao(adapter, DESKTOP_CODEC)
  }

  findAll(): McpServer[] {
    return this.shared().findAll()
  }

  findEnabled(): McpServer[] {
    return this.shared().findEnabled()
  }

  findById(id: string): McpServer | undefined {
    return this.shared().findById(id)
  }

  findByName(name: string): McpServer | undefined {
    return this.shared().findByName(name)
  }

  pick<K extends keyof McpServer>(id: string, fields: K[]): Pick<McpServer, K> | undefined {
    return this.shared().pick(id, fields)
  }

  insert(server: McpServer): void {
    this.shared().insert(server)
  }

  update(id: string, fields: McpServerUpdateFields): void {
    this.shared().update(id, fields)
  }

  mergeMetadata(id: string, patch: McpMetadataPatch): void {
    this.shared().mergeMetadata(id, patch)
  }

  updateCachedTools(id: string, tools: string): void {
    this.shared().updateCachedTools(id, tools)
  }

  deleteById(id: string): void {
    this.shared().deleteById(id)
  }
}

export const mcpDao = new McpDao()
