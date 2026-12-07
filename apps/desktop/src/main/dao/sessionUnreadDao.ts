import { BaseDao } from './database'
import type { SessionUnread } from '@shuvix/chat-protocol/sessionUnread'

interface SessionUnreadRow {
  sessionId: string
  since: number
  anchorAt: number | null
  failed: number
  manual: number
  readAt: number | null
}

function toUnread(row: SessionUnreadRow): SessionUnread {
  return {
    since: row.since,
    ...(row.anchorAt === null ? {} : { anchorAt: row.anchorAt }),
    failed: row.failed === 1,
    manual: row.manual === 1,
    ...(row.readAt === null ? {} : { readAt: row.readAt })
  }
}

/**
 * 收件箱的已读 / 未读（表 session_unread，迁移 v40 / v44）—— 纯数据访问。
 * 一条进过收件箱的会话一行：`readAt IS NULL` = 未读，`readAt IS NOT NULL` = 已读（保留供回看，会话删除时才删行）。
 * 「什么时候算未读 / 读过」是上层 unreadService 的事。
 */
export class SessionUnreadDao extends BaseDao {
  /** 全部记录（含未读与已读历史，会话 id → 状态） */
  findAll(): Record<string, SessionUnread> {
    const rows = this.stmt(
      'SELECT sessionId, since, anchorAt, failed, manual, readAt FROM session_unread'
    ).all() as SessionUnreadRow[]
    const result: Record<string, SessionUnread> = {}
    for (const row of rows) result[row.sessionId] = toUnread(row)
    return result
  }

  findBySessionId(sessionId: string): SessionUnread | null {
    const row = this.stmt(
      'SELECT sessionId, since, anchorAt, failed, manual, readAt FROM session_unread WHERE sessionId = ?'
    ).get(sessionId) as SessionUnreadRow | undefined
    return row ? toUnread(row) : null
  }

  /**
   * 一轮跑完、没人在看：
   * - 本来就未读的保留最早的 `since` / `anchorAt`（新内容从第一轮没看的地方开始），`failed` 跟最近一轮走，`manual` 清掉
   * - 之前已读的（`readAt IS NOT NULL`）重新变成未读：`since` / `anchorAt` 更新为本轮，`readAt` 清空
   */
  markTurn(sessionId: string, at: number, anchorAt: number | null, failed: boolean): void {
    this.stmt(
      `INSERT INTO session_unread (sessionId, since, anchorAt, failed, manual, readAt)
       VALUES (?, ?, ?, ?, 0, NULL)
       ON CONFLICT(sessionId) DO UPDATE SET
         since = CASE WHEN session_unread.readAt IS NOT NULL THEN excluded.since
                      ELSE session_unread.since END,
         anchorAt = CASE WHEN session_unread.readAt IS NOT NULL THEN excluded.anchorAt
                         WHEN session_unread.manual = 1 THEN excluded.anchorAt
                         ELSE COALESCE(session_unread.anchorAt, excluded.anchorAt) END,
         failed = excluded.failed,
         manual = 0,
         readAt = NULL`
    ).run(sessionId, at, anchorAt, failed ? 1 : 0)
  }

  /** 用户手动标为未读：没有新内容可指，不画分隔线（anchorAt 为空）；若此前已读则恢复未读并刷新 since */
  markManual(sessionId: string, at: number): void {
    this.stmt(
      `INSERT INTO session_unread (sessionId, since, anchorAt, failed, manual, readAt)
       VALUES (?, ?, NULL, 0, 1, NULL)
       ON CONFLICT(sessionId) DO UPDATE SET
         since = excluded.since,
         anchorAt = NULL,
         failed = 0,
         manual = 1,
         readAt = NULL
       WHERE session_unread.readAt IS NOT NULL`
    ).run(sessionId, at)
  }

  /** 读过：写 readAt，保留原 since 供收件箱原地回看。返回更新行数（0 = 本来就已读或不在表里） */
  markReadBySessionId(sessionId: string, readAt: number): number {
    return this.stmt(
      'UPDATE session_unread SET readAt = ? WHERE sessionId = ? AND readAt IS NULL'
    ).run(readAt, sessionId).changes
  }

  /** 全部标为已读：返回本次从未读变为已读的会话 id */
  markAllRead(readAt: number): string[] {
    const ids = (
      this.stmt('SELECT sessionId FROM session_unread WHERE readAt IS NULL').all() as Array<{
        sessionId: string
      }>
    ).map((r) => r.sessionId)
    if (ids.length > 0) {
      this.stmt('UPDATE session_unread SET readAt = ? WHERE readAt IS NULL').run(readAt)
    }
    return ids
  }

  /** 会话删除时彻底移除记录 */
  deleteBySessionId(sessionId: string): number {
    return this.stmt('DELETE FROM session_unread WHERE sessionId = ?').run(sessionId).changes
  }
}

export const sessionUnreadDao = new SessionUnreadDao()
