import {
  CREATED_ENTRY_ID,
  HUMAN_ORIGIN_KINDS,
  SESSION_DAY_PROMPT_SQL,
  decodeSessionRow,
  localDayKey,
  monthDayRange,
  type SessionDayPromptRow,
  type SessionRow
} from '@shuvix/app-storage'
import { BaseDao } from './database'
import type { Session } from './types'

export {
  CREATED_ENTRY_ID,
  HUMAN_ORIGIN_KINDS,
  localDayKey,
  monthDayRange,
  type SessionDayPromptRow
}

/**
 * Desktop synchronous DAO over `session_day_prompts`, sharing SQL & helpers with `@shuvix/app-storage`.
 */
export class SessionDayPromptDao extends BaseDao {
  insert(row: SessionDayPromptRow): boolean {
    const result = this.stmt(SESSION_DAY_PROMPT_SQL.insert).run(
      row.sessionId,
      row.entryId,
      row.day,
      row.timestamp,
      row.origin ?? null
    )
    return result.changes > 0
  }

  deleteBySessionId(sessionId: string): void {
    this.stmt(SESSION_DAY_PROMPT_SQL.deleteBySessionId).run(sessionId)
  }

  daysInMonth(year: number, month: number): Array<{ day: string; projectId: string | null }> {
    const { start, end } = monthDayRange(year, month)
    return this.db.prepare(SESSION_DAY_PROMPT_SQL.daysInMonth).all(start, end) as Array<{
      day: string
      projectId: string | null
    }>
  }

  sessionsOnDay(day: string): Session[] {
    const rows = this.db.prepare(SESSION_DAY_PROMPT_SQL.sessionsOnDay).all(day) as SessionRow[]
    return rows.map((row) => decodeSessionRow(row) as Session)
  }

  humanActiveOnDay(day: string): Array<{ sessionId: string; projectId: string | null }> {
    return this.db
      .prepare(SESSION_DAY_PROMPT_SQL.humanActiveOnDay)
      .all(day, CREATED_ENTRY_ID, ...HUMAN_ORIGIN_KINDS) as Array<{
      sessionId: string
      projectId: string | null
    }>
  }

  activityBetween(
    startDay: string,
    endDay: string
  ): Array<{ session: Session; origins: string[]; lastAt: number }> {
    const rows = this.db
      .prepare(SESSION_DAY_PROMPT_SQL.activityBetween)
      .all(CREATED_ENTRY_ID, CREATED_ENTRY_ID, startDay, endDay) as Array<
      SessionRow & { origins: string | null; lastAt: number }
    >
    return rows.map(({ origins, lastAt, ...row }) => ({
      session: decodeSessionRow(row) as Session,
      origins: origins ? origins.split(',').sort() : [],
      lastAt
    }))
  }

  firstEntryOnDay(sessionId: string, day: string): string | undefined {
    const row = this.stmt(SESSION_DAY_PROMPT_SQL.firstEntryOnDay).get(
      sessionId,
      day,
      CREATED_ENTRY_ID
    ) as { entryId: string } | undefined
    return row?.entryId
  }
}

export const sessionDayPromptDao = new SessionDayPromptDao()
