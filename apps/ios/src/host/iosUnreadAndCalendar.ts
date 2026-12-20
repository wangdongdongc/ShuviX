import { Capacitor } from '@capacitor/core'
import {
  AsyncSessionDayPromptService,
  AsyncSessionUnreadController,
  InMemorySessionDayPromptDao,
  InMemorySessionUnreadStore,
  SessionDayPromptSqliteDao,
  SessionPresenceTracker,
  SessionUnreadSqliteDao,
  type Session,
  type SessionDayPromptHostDeps,
  type SessionUnreadHostDeps
} from '@shuvix/app-storage'
import { openIosAppDatabase } from './iosAppDatabase'

export interface CreateIosUnreadAndCalendarOptions {
  unreadDeps: Omit<SessionUnreadHostDeps, 'isSessionInFront'>
  dayPromptDeps: SessionDayPromptHostDeps
  getSession: (id: string) => Session | undefined
}

export interface IosUnreadAndCalendarHost {
  presence: SessionPresenceTracker
  unread: AsyncSessionUnreadController
  dayPrompts: AsyncSessionDayPromptService
}

export async function createIosUnreadAndCalendar(
  options: CreateIosUnreadAndCalendarOptions
): Promise<IosUnreadAndCalendarHost> {
  const presence = new SessionPresenceTracker()
  const isNative = Capacitor.isNativePlatform()
  const db = isNative ? await openIosAppDatabase() : null

  const unreadRepo = db ? new SessionUnreadSqliteDao(db) : new InMemorySessionUnreadStore()
  const dayPromptRepo = db
    ? new SessionDayPromptSqliteDao(db)
    : new InMemorySessionDayPromptDao(options.getSession)

  const unread = new AsyncSessionUnreadController(unreadRepo, {
    ...options.unreadDeps,
    isSessionInFront: (sessionId) => presence.isSessionInFront(sessionId)
  })
  await unread.initialize()

  presence.onSessionInFront((sessionId) => {
    void unread.seen(sessionId)
  })

  const dayPrompts = new AsyncSessionDayPromptService(dayPromptRepo, options.dayPromptDeps)

  return { presence, unread, dayPrompts }
}
