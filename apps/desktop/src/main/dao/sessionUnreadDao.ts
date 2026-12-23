import {
  SESSION_UNREAD_SQL,
  decodeSessionUnreadRow,
  type SessionUnreadRow,
  type SyncSessionUnreadStore
} from '@shuvix/app-storage'
import type { SessionUnread } from '@shuvix/chat-protocol/sessionUnread'
import { BaseDao } from './database'

/**
 * Desktop synchronous DAO over `session_unread`, sharing SQL & row decoding with `@shuvix/app-storage`.
 */
export class SessionUnreadDao extends BaseDao implements SyncSessionUnreadStore {
  findAll(): Record<string, SessionUnread> {
    const rows = this.stmt(SESSION_UNREAD_SQL.findAll).all() as SessionUnreadRow[]
    const result: Record<string, SessionUnread> = {}
    for (const row of rows) result[row.sessionId] = decodeSessionUnreadRow(row)
    return result
  }

  findBySessionId(sessionId: string): SessionUnread | null {
    const row = this.stmt(SESSION_UNREAD_SQL.findBySessionId).get(sessionId) as
      | SessionUnreadRow
      | undefined
    return row ? decodeSessionUnreadRow(row) : null
  }

  markTurn(sessionId: string, at: number, anchorAt: number | null, failed: boolean): void {
    this.stmt(SESSION_UNREAD_SQL.markTurn).run(sessionId, at, anchorAt, failed ? 1 : 0)
  }

  markTurnRead(sessionId: string, at: number, anchorAt: number | null, failed: boolean): void {
    this.stmt(SESSION_UNREAD_SQL.markTurnRead).run(sessionId, at, anchorAt, failed ? 1 : 0, at)
  }

  markManual(sessionId: string, at: number): void {
    this.stmt(SESSION_UNREAD_SQL.markManual).run(sessionId, at)
  }

  markReadBySessionId(sessionId: string, readAt: number): number {
    return this.stmt(SESSION_UNREAD_SQL.markReadBySessionId).run(readAt, sessionId).changes
  }

  markAllRead(readAt: number): string[] {
    const ids = (
      this.stmt(SESSION_UNREAD_SQL.listUnreadIds).all() as Array<{ sessionId: string }>
    ).map((r) => r.sessionId)
    if (ids.length > 0) {
      this.stmt(SESSION_UNREAD_SQL.markAllRead).run(readAt)
    }
    return ids
  }

  deleteBySessionId(sessionId: string): number {
    return this.stmt(SESSION_UNREAD_SQL.deleteBySessionId).run(sessionId).changes
  }
}

export const sessionUnreadDao = new SessionUnreadDao()
