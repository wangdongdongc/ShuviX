import { TelegramBotSqliteDao, type SyncAuxSqlite } from '@shuvix/app-storage'
import { BaseDao } from './database'
import { encrypt, decryptOrEmpty } from '../utils/crypto'
import type { TelegramBot } from './types'

/**
 * Telegram Bot DAO — 委托给共享 `@shuvix/app-storage` 的 `TelegramBotSqliteDao`。
 */
export class TelegramBotDao extends BaseDao {
  private shared(): TelegramBotSqliteDao {
    const adapter: SyncAuxSqlite = {
      query: <T>(sql: string, params: readonly unknown[] = []): T[] =>
        this.stmt(sql).all(...params) as T[],
      run: (sql: string, params: readonly unknown[] = []) => {
        const res = this.stmt(sql).run(...params)
        return { changes: Number(res.changes ?? 0) }
      }
    }
    return new TelegramBotSqliteDao(adapter, { encrypt, decryptOrEmpty })
  }

  findAll(): TelegramBot[] {
    return this.shared().findAll() as TelegramBot[]
  }

  findById(id: string): TelegramBot | undefined {
    return this.shared().findById(id) as TelegramBot | undefined
  }

  findEnabled(): TelegramBot[] {
    return this.shared().findEnabled() as TelegramBot[]
  }

  pick<K extends keyof TelegramBot>(id: string, fields: K[]): Pick<TelegramBot, K> | undefined {
    return this.shared().pick(id, fields as (keyof TelegramBot & string)[]) as
      | Pick<TelegramBot, K>
      | undefined
  }

  insert(bot: { id: string; name: string; token: string; username: string }): void {
    this.shared().insert(bot)
  }

  update(
    id: string,
    fields: Partial<{
      name: string
      token: string
      username: string
      allowedUsers: string
      isEnabled: number
    }>
  ): void {
    this.shared().update(id, fields)
  }

  deleteById(id: string): void {
    this.shared().deleteById(id)
  }
}

export const telegramBotDao = new TelegramBotDao()
