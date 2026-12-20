import type { Session, SessionModelSelection, SessionSettings } from '@shuvix/app-storage'

/** `agent.init` result shape only; not persisted (thinkingLevel source is settings.thinkingLevel). */
export interface SessionModelMetadata {
  thinkingLevel?: string
}

export type SessionRunState = 'idle' | 'busy' | 'interrupted'

export type { Session, SessionModelSelection, SessionSettings }
export type { SessionStorageKind } from '@shuvix/chat-protocol/sessionStorageKind'
