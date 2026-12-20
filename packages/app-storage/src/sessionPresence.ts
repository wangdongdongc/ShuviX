/**
 * Shared session presence tracker for desktop and iOS hosts.
 *
 * Tracks whether a session is currently visible in front of the user:
 * - Local host view: desktop focused window (`notificationService`) or iOS foreground WebView.
 * - Remote clients: LAN browser/mobile clients reporting their currently viewed session + visibility.
 *
 * When a session comes in front of the user, listeners (e.g. `SessionUnreadController`) are
 * notified so unread state is marked read immediately.
 */
export class SessionPresenceTracker {
  private localInFront: (sessionId: string) => boolean = () => false
  private readonly remoteShown = new Map<string, { sessionId: string | null; visible: boolean }>()
  private readonly listeners = new Set<(sessionId: string) => void>()

  setLocalInFrontChecker(checker: (sessionId: string) => boolean): void {
    this.localInFront = checker
  }

  noteRemoteShown(clientId: string, sessionId: string | null, visible: boolean): void {
    this.remoteShown.set(clientId, { sessionId, visible })
  }

  forgetRemoteClient(clientId: string): void {
    this.remoteShown.delete(clientId)
  }

  isSessionInFront(sessionId: string): boolean {
    if (this.localInFront(sessionId)) return true
    for (const shown of this.remoteShown.values()) {
      if (shown.sessionId === sessionId && shown.visible) return true
    }
    return false
  }

  onSessionInFront(listener: (sessionId: string) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  noteShown(sessionId: string | null): void {
    if (!sessionId || !this.isSessionInFront(sessionId)) return
    for (const listener of this.listeners) listener(sessionId)
  }

  clearRemoteClients(): void {
    this.remoteShown.clear()
  }
}
