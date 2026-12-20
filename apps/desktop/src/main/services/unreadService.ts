/**
 * Desktop host singleton over `@shuvix/app-storage`'s `SyncSessionUnreadController`.
 */
import { SyncSessionUnreadController, type SyncSessionUnreadStore } from '@shuvix/app-storage'
import type { ChatEvent } from '@shuvix/chat-protocol/events'
import type { SessionUnread } from '@shuvix/chat-protocol/sessionUnread'
import type { InputOrigin } from '@shuvix/chat-protocol/types/inputOrigin'
import { createLogger } from '../logger'
import { appEventBus } from '../utils/appEventBus'
import { isSessionInFront, onSessionInFront } from './sessionPresence'
import { sessionRecords } from './sessionRecords'

const log = createLogger('Unread')

let runOriginReader: ((sessionId: string) => InputOrigin | undefined) | null = null

export function setRunOriginReader(
  reader: ((sessionId: string) => InputOrigin | undefined) | null
): void {
  runOriginReader = reader
}

const controller = new SyncSessionUnreadController(null, {
  isSessionRow: (sessionId) => sessionRecords.findById(sessionId) !== undefined,
  isEphemeral: (sessionId) =>
    sessionRecords.isEphemeral(sessionId) || sessionRecords.wasEphemeral(sessionId),
  pickChromeTabSettings: (sessionId) => sessionRecords.pickSettings(sessionId, ['chromeTab']),
  getRunOrigin: (sessionId) => runOriginReader?.(sessionId),
  isSessionInFront: (sessionId) => isSessionInFront(sessionId),
  publish: (sessionId, unread) => {
    appEventBus.publish({ type: 'session.unreadChanged', sessionId, unread })
  },
  onError: (message, err) => {
    log.warn(`${message}: ${err}`)
  }
})

export function setUnreadTable(dao: SyncSessionUnreadStore | null): void {
  controller.setStore(dao)
}

let started = false

export const unreadService = {
  init(): void {
    if (started) return
    started = true
    onSessionInFront((sessionId) => unreadService.seen(sessionId))
  },

  observe(event: ChatEvent): void {
    controller.observe(event)
  },

  seen(sessionId: string): void {
    controller.seen(sessionId)
  },

  markRead(sessionId: string): void {
    controller.markRead(sessionId)
  },

  markAllRead(): void {
    controller.markAllRead()
  },

  markUnread(sessionId: string): void {
    controller.markUnread(sessionId)
  },

  list(): Record<string, SessionUnread> {
    return controller.list()
  },

  forgetSession(sessionId: string): void {
    controller.forgetSession(sessionId)
  }
}
