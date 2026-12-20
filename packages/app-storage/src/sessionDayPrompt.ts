/**
 * Shared calendar / session day prompt ledger (`session_day_prompts` table).
 *
 * One row per admitted user message (`pi.user` entryId) or session creation (`CREATED_ENTRY_ID`).
 * Desktop (sync better-sqlite3) and iOS (async ShuviXSqlitePlugin / preview in-memory) share
 * the exact same SQL statements, date/month range math, hidden-project filtering, and
 * calendar admission rules.
 */
import type { SqliteDatabase } from '@earendil-works/chord/sqlite'
import { isChromeTabSessionSettings } from '@shuvix/chat-protocol/chromeTabSession'
import { isHiddenProjectId } from '@shuvix/chat-protocol/hiddenProjects'
import { decodeSessionRow, type Session, type SessionRow } from './sessionCatalog'

/** Local YYYY-MM-DD (host local timezone, never UTC). */
export function localDayKey(ts: number): string {
  const d = new Date(ts)
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

/** Half-open calendar month interval: [YYYY-MM-01, next-month-01). */
export function monthDayRange(year: number, month: number): { start: string; end: string } {
  const start = `${year}-${String(month).padStart(2, '0')}-01`
  const endMonth = month === 12 ? 1 : month + 1
  const endYear = month === 12 ? year + 1 : year
  const end = `${endYear}-${String(endMonth).padStart(2, '0')}-01`
  return { start, end }
}

export const CREATED_ENTRY_ID = 'created'

export interface SessionDayPromptRow {
  sessionId: string
  entryId: string
  day: string
  timestamp: number
  origin?: string
}

export const HUMAN_ORIGIN_KINDS = ['local', 'remote', 'chrome', 'telegram'] as const

const HUMAN_ORIGIN_PLACEHOLDERS = HUMAN_ORIGIN_KINDS.map(() => '?').join(', ')

export const SESSION_DAY_PROMPT_SQL = {
  insert:
    'INSERT OR IGNORE INTO session_day_prompts (sessionId, entryId, day, timestamp, origin) VALUES (?, ?, ?, ?, ?)',
  deleteBySessionId: 'DELETE FROM session_day_prompts WHERE sessionId = ?',
  daysInMonth: `SELECT DISTINCT d.day AS day, s.projectId AS projectId
     FROM session_day_prompts d
     INNER JOIN sessions s ON s.id = d.sessionId
     WHERE d.day >= ? AND d.day < ?
     ORDER BY d.day`,
  sessionsOnDay: `SELECT s.* FROM sessions s
     INNER JOIN (
       SELECT DISTINCT sessionId FROM session_day_prompts WHERE day = ?
     ) d ON s.id = d.sessionId
     ORDER BY s.lastActiveAt DESC`,
  humanActiveOnDay: `SELECT DISTINCT d.sessionId AS sessionId, s.projectId AS projectId
     FROM session_day_prompts d
     INNER JOIN sessions s ON s.id = d.sessionId
     WHERE d.day = ? AND d.entryId != ? AND (d.origin IS NULL OR d.origin IN (${HUMAN_ORIGIN_PLACEHOLDERS}))`,
  activityBetween: `SELECT s.*, a.origins AS origins, a.lastAt AS lastAt FROM sessions s
     INNER JOIN (
       SELECT sessionId,
              GROUP_CONCAT(DISTINCT CASE WHEN entryId = ? THEN NULL ELSE COALESCE(origin, 'unknown') END) AS origins,
              COALESCE(MAX(CASE WHEN entryId = ? THEN NULL ELSE timestamp END), MAX(timestamp)) AS lastAt
       FROM session_day_prompts
       WHERE day >= ? AND day <= ?
       GROUP BY sessionId
     ) a ON s.id = a.sessionId
     ORDER BY a.lastAt DESC`,
  firstEntryOnDay:
    'SELECT entryId FROM session_day_prompts WHERE sessionId = ? AND day = ? AND entryId != ? ORDER BY timestamp ASC LIMIT 1'
} as const

export interface AsyncSessionDayPromptRepository {
  insert(row: SessionDayPromptRow): Promise<boolean>
  deleteBySessionId(sessionId: string): Promise<void>
  daysInMonth(
    year: number,
    month: number
  ): Promise<Array<{ day: string; projectId: string | null }>>
  sessionsOnDay(day: string): Promise<Session[]>
  humanActiveOnDay(day: string): Promise<Array<{ sessionId: string; projectId: string | null }>>
  activityBetween(
    startDay: string,
    endDay: string
  ): Promise<Array<{ session: Session; origins: string[]; lastAt: number }>>
  firstEntryOnDay(sessionId: string, day: string): Promise<string | undefined>
}

export class SessionDayPromptSqliteDao implements AsyncSessionDayPromptRepository {
  constructor(private readonly db: SqliteDatabase) {}

  async insert(row: SessionDayPromptRow): Promise<boolean> {
    const changes = await this.db.runCounted(
      SESSION_DAY_PROMPT_SQL.insert,
      row.sessionId,
      row.entryId,
      row.day,
      row.timestamp,
      row.origin ?? null
    )
    return changes > 0
  }

  async deleteBySessionId(sessionId: string): Promise<void> {
    await this.db.run(SESSION_DAY_PROMPT_SQL.deleteBySessionId, sessionId)
  }

  async daysInMonth(
    year: number,
    month: number
  ): Promise<Array<{ day: string; projectId: string | null }>> {
    const { start, end } = monthDayRange(year, month)
    return await this.db.all<{ day: string; projectId: string | null }>(
      SESSION_DAY_PROMPT_SQL.daysInMonth,
      start,
      end
    )
  }

  async sessionsOnDay(day: string): Promise<Session[]> {
    const rows = await this.db.all<SessionRow>(SESSION_DAY_PROMPT_SQL.sessionsOnDay, day)
    return rows.map(decodeSessionRow)
  }

  async humanActiveOnDay(
    day: string
  ): Promise<Array<{ sessionId: string; projectId: string | null }>> {
    return await this.db.all<{ sessionId: string; projectId: string | null }>(
      SESSION_DAY_PROMPT_SQL.humanActiveOnDay,
      day,
      CREATED_ENTRY_ID,
      ...HUMAN_ORIGIN_KINDS
    )
  }

  async activityBetween(
    startDay: string,
    endDay: string
  ): Promise<Array<{ session: Session; origins: string[]; lastAt: number }>> {
    const rows = await this.db.all<SessionRow & { origins: string | null; lastAt: number }>(
      SESSION_DAY_PROMPT_SQL.activityBetween,
      CREATED_ENTRY_ID,
      CREATED_ENTRY_ID,
      startDay,
      endDay
    )
    return rows.map(({ origins, lastAt, ...row }) => ({
      session: decodeSessionRow(row),
      origins: origins ? origins.split(',').sort() : [],
      lastAt
    }))
  }

  async firstEntryOnDay(sessionId: string, day: string): Promise<string | undefined> {
    const row = await this.db.get<{ entryId: string }>(
      SESSION_DAY_PROMPT_SQL.firstEntryOnDay,
      sessionId,
      day,
      CREATED_ENTRY_ID
    )
    return row?.entryId
  }
}

export class InMemorySessionDayPromptDao implements AsyncSessionDayPromptRepository {
  private readonly rows = new Map<string, SessionDayPromptRow>()

  constructor(private readonly getSession: (id: string) => Session | undefined) {}

  private key(sessionId: string, entryId: string): string {
    return `${sessionId}\0${entryId}`
  }

  async insert(row: SessionDayPromptRow): Promise<boolean> {
    const k = this.key(row.sessionId, row.entryId)
    if (this.rows.has(k)) return false
    this.rows.set(k, { ...row })
    return true
  }

  async deleteBySessionId(sessionId: string): Promise<void> {
    for (const [k, row] of this.rows) {
      if (row.sessionId === sessionId) this.rows.delete(k)
    }
  }

  async daysInMonth(
    year: number,
    month: number
  ): Promise<Array<{ day: string; projectId: string | null }>> {
    const { start, end } = monthDayRange(year, month)
    const seen = new Set<string>()
    const result: Array<{ day: string; projectId: string | null }> = []
    for (const row of this.rows.values()) {
      if (row.day < start || row.day >= end) continue
      const session = this.getSession(row.sessionId)
      if (!session) continue
      const dedup = `${row.day}\0${session.projectId ?? ''}`
      if (seen.has(dedup)) continue
      seen.add(dedup)
      result.push({ day: row.day, projectId: session.projectId ?? null })
    }
    return result.sort((a, b) => a.day.localeCompare(b.day))
  }

  async sessionsOnDay(day: string): Promise<Session[]> {
    const ids = new Set<string>()
    for (const row of this.rows.values()) {
      if (row.day === day) ids.add(row.sessionId)
    }
    const sessions: Session[] = []
    for (const id of ids) {
      const session = this.getSession(id)
      if (session) sessions.push(session)
    }
    return sessions.sort((a, b) => b.lastActiveAt - a.lastActiveAt)
  }

  async humanActiveOnDay(
    day: string
  ): Promise<Array<{ sessionId: string; projectId: string | null }>> {
    const humanSet = new Set<string>(HUMAN_ORIGIN_KINDS)
    const seen = new Set<string>()
    const result: Array<{ sessionId: string; projectId: string | null }> = []
    for (const row of this.rows.values()) {
      if (row.day !== day || row.entryId === CREATED_ENTRY_ID) continue
      if (row.origin !== undefined && !humanSet.has(row.origin)) continue
      if (seen.has(row.sessionId)) continue
      const session = this.getSession(row.sessionId)
      if (!session) continue
      seen.add(row.sessionId)
      result.push({ sessionId: row.sessionId, projectId: session.projectId ?? null })
    }
    return result
  }

  async activityBetween(
    startDay: string,
    endDay: string
  ): Promise<Array<{ session: Session; origins: string[]; lastAt: number }>> {
    const grouped = new Map<
      string,
      { origins: Set<string>; maxUserTs: number | null; maxAnyTs: number }
    >()
    for (const row of this.rows.values()) {
      if (row.day < startDay || row.day > endDay) continue
      let acc = grouped.get(row.sessionId)
      if (!acc) {
        acc = { origins: new Set(), maxUserTs: null, maxAnyTs: row.timestamp }
        grouped.set(row.sessionId, acc)
      }
      if (row.timestamp > acc.maxAnyTs) acc.maxAnyTs = row.timestamp
      if (row.entryId !== CREATED_ENTRY_ID) {
        acc.origins.add(row.origin ?? 'unknown')
        if (acc.maxUserTs === null || row.timestamp > acc.maxUserTs) {
          acc.maxUserTs = row.timestamp
        }
      }
    }
    const out: Array<{ session: Session; origins: string[]; lastAt: number }> = []
    for (const [sessionId, acc] of grouped) {
      const session = this.getSession(sessionId)
      if (!session) continue
      out.push({
        session,
        origins: [...acc.origins].sort(),
        lastAt: acc.maxUserTs ?? acc.maxAnyTs
      })
    }
    return out.sort((a, b) => b.lastAt - a.lastAt)
  }

  async firstEntryOnDay(sessionId: string, day: string): Promise<string | undefined> {
    let best: SessionDayPromptRow | undefined
    for (const row of this.rows.values()) {
      if (row.sessionId !== sessionId || row.day !== day || row.entryId === CREATED_ENTRY_ID) {
        continue
      }
      if (!best || row.timestamp < best.timestamp) best = row
    }
    return best?.entryId
  }
}

export interface SessionDayPromptHostDeps {
  isEphemeral?: (sessionId: string) => boolean
  pickChromeTabSettings?: (sessionId: string) => { chromeTab?: unknown } | undefined
  touchActive: (sessionId: string) => Promise<void> | void
  now?: () => number
}

export function isSessionOnCalendar(deps: SessionDayPromptHostDeps, sessionId: string): boolean {
  if (deps.isEphemeral?.(sessionId)) return false
  if (!deps.pickChromeTabSettings) return true
  try {
    return !isChromeTabSessionSettings(deps.pickChromeTabSettings(sessionId))
  } catch {
    return true
  }
}

export class AsyncSessionDayPromptService {
  constructor(
    private readonly repo: AsyncSessionDayPromptRepository,
    private readonly deps: SessionDayPromptHostDeps
  ) {}

  async recordUserEntry(
    sessionId: string,
    entryId: number | string,
    timestamp: number = (this.deps.now ?? Date.now)(),
    origin?: string
  ): Promise<boolean> {
    if (!isSessionOnCalendar(this.deps, sessionId)) return false
    const inserted = await this.repo.insert({
      sessionId,
      entryId: String(entryId),
      day: localDayKey(timestamp),
      timestamp,
      ...(origin ? { origin } : {})
    })
    if (inserted) await this.deps.touchActive(sessionId)
    return inserted
  }

  async recordSessionCreated(
    sessionId: string,
    timestamp: number = (this.deps.now ?? Date.now)()
  ): Promise<boolean> {
    if (!isSessionOnCalendar(this.deps, sessionId)) return false
    return await this.repo.insert({
      sessionId,
      entryId: CREATED_ENTRY_ID,
      day: localDayKey(timestamp),
      timestamp
    })
  }

  async daysInMonth(year: number, month: number): Promise<string[]> {
    const days = new Set<string>()
    for (const row of await this.repo.daysInMonth(year, month)) {
      if (!isHiddenProjectId(row.projectId)) days.add(row.day)
    }
    return [...days]
  }

  async sessionsOnDay(day: string): Promise<Session[]> {
    return (await this.repo.sessionsOnDay(day)).filter((s) => !isHiddenProjectId(s.projectId))
  }

  async activeSessionsOnDay(day: string): Promise<number> {
    return (await this.repo.humanActiveOnDay(day)).filter((r) => !isHiddenProjectId(r.projectId))
      .length
  }

  async sessionsActiveBetween(
    startDay: string,
    endDay: string
  ): Promise<Array<{ session: Session; origins: string[]; lastAt: number }>> {
    return (await this.repo.activityBetween(startDay, endDay)).filter(
      (r) => !isHiddenProjectId(r.session.projectId)
    )
  }

  async firstEntryOnDay(sessionId: string, day: string): Promise<string | null> {
    return (await this.repo.firstEntryOnDay(sessionId, day)) ?? null
  }

  async forgetSession(sessionId: string): Promise<void> {
    await this.repo.deleteBySessionId(sessionId)
  }
}
