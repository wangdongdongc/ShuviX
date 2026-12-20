/**
 * Desktop host singleton over `@shuvix/app-storage`'s `SessionPresenceTracker`.
 */
import { SessionPresenceTracker } from '@shuvix/app-storage'

const tracker = new SessionPresenceTracker()

export function setWindowInFrontChecker(check: (sessionId: string) => boolean): void {
  tracker.setLocalInFrontChecker(check)
}

export function noteNetworkShown(
  clientId: string,
  sessionId: string | null,
  visible: boolean
): void {
  tracker.noteRemoteShown(clientId, sessionId, visible)
}

export function forgetNetworkClient(clientId: string): void {
  tracker.forgetRemoteClient(clientId)
}

export function isSessionInFront(sessionId: string): boolean {
  return tracker.isSessionInFront(sessionId)
}

export function onSessionInFront(listener: (sessionId: string) => void): () => void {
  return tracker.onSessionInFront(listener)
}

export function noteShown(sessionId: string | null): void {
  tracker.noteShown(sessionId)
}
