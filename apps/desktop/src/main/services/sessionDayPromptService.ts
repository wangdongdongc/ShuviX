/**
 * Desktop synchronous calendar ledger facade sharing admission & date rules with `@shuvix/app-storage`.
 */
import { isSessionOnCalendar } from '@shuvix/app-storage'
import { isHiddenProjectId } from '@shuvix/chat-protocol/hiddenProjects'
import type { Session } from '../dao/types'
import { sessionRecords } from './sessionRecords'
import { CREATED_ENTRY_ID, localDayKey, sessionDayPromptDao } from '../dao/sessionDayPromptDao'

export { localDayKey }

const hostDeps = {
  isEphemeral: (sessionId: string) =>
    sessionRecords.isEphemeral(sessionId) || sessionRecords.wasEphemeral(sessionId),
  pickChromeTabSettings: (sessionId: string) =>
    sessionRecords.pickSettings(sessionId, ['chromeTab']),
  touchActive: (sessionId: string) => sessionRecords.touchActive(sessionId)
}

export function recordUserEntry(
  sessionId: string,
  entryId: number | string,
  timestamp: number = Date.now(),
  origin?: string
): void {
  if (!isSessionOnCalendar(hostDeps, sessionId)) return
  const inserted = sessionDayPromptDao.insert({
    sessionId,
    entryId: String(entryId),
    day: localDayKey(timestamp),
    timestamp,
    ...(origin ? { origin } : {})
  })
  if (inserted) sessionRecords.touchActive(sessionId)
}

export function recordSessionCreated(sessionId: string, timestamp: number = Date.now()): void {
  if (!isSessionOnCalendar(hostDeps, sessionId)) return
  sessionDayPromptDao.insert({
    sessionId,
    entryId: CREATED_ENTRY_ID,
    day: localDayKey(timestamp),
    timestamp
  })
}

export function daysInMonth(year: number, month: number): string[] {
  const days = new Set<string>()
  for (const row of sessionDayPromptDao.daysInMonth(year, month)) {
    if (!isHiddenProjectId(row.projectId)) days.add(row.day)
  }
  return [...days]
}

export function sessionsOnDay(day: string): Session[] {
  return sessionDayPromptDao.sessionsOnDay(day).filter((s) => !isHiddenProjectId(s.projectId))
}

export function activeSessionsOnDay(day: string): number {
  return sessionDayPromptDao.humanActiveOnDay(day).filter((r) => !isHiddenProjectId(r.projectId))
    .length
}

export function sessionsActiveBetween(
  startDay: string,
  endDay: string
): Array<{ session: Session; origins: string[]; lastAt: number }> {
  return sessionDayPromptDao
    .activityBetween(startDay, endDay)
    .filter((r) => !isHiddenProjectId(r.session.projectId))
}

export function firstEntryOnDay(sessionId: string, day: string): string | null {
  return sessionDayPromptDao.firstEntryOnDay(sessionId, day) ?? null
}
