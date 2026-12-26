/**
 * Mobile host metadata state persistence (`ios-state.json`).
 *
 * Manages crash-safe serialized writes for pending session deletion records and
 * coalesced background state flushes.
 */
import type { PendingSessionDeletion } from '@shuvix/app-storage'
import type { AclEntry } from '@shuvix/chat-protocol/sessionAcl'
import { readHostText, writeHostText } from '../iosNativeFs'
import { iosAppLog } from '../bridge/appLog'
import { STATE_FILE } from '../bridge/types'

export interface PersistedIosData {
  unreadSessionIds: string[]
  aclEntries: AclEntry[]
  pendingSessionDeletions: PendingSessionDeletion[]
}

export class MobileStatePersistence {
  private data: PersistedIosData = {
    unreadSessionIds: [],
    aclEntries: [],
    pendingSessionDeletions: []
  }

  private persistInFlight: Promise<void> | null = null
  private persistDirty = false
  private writeQueue: Promise<void> = Promise.resolve()

  getPendingDeletions(): readonly PendingSessionDeletion[] {
    return this.data.pendingSessionDeletions
  }

  pendingDeletionKey(record: PendingSessionDeletion): string {
    return `${record.scopeProjectId ?? ''}\u0000${record.sessionIds.join(',')}`
  }

  findPendingDeletion(
    id: string,
    scope?: { projectId: string }
  ): PendingSessionDeletion | undefined {
    return this.data.pendingSessionDeletions.find((record) => {
      if (!record.sessionIds.includes(id)) return false
      if (!scope) return true
      return record.scopeProjectId === scope.projectId
    })
  }

  async load(): Promise<void> {
    const raw = await readHostText(STATE_FILE)
    if (raw === null) return
    let parsedUnknown: unknown
    try {
      parsedUnknown = JSON.parse(raw)
    } catch {
      parsedUnknown = null
    }
    if (!parsedUnknown || typeof parsedUnknown !== 'object' || Array.isArray(parsedUnknown)) return
    const parsed = parsedUnknown as Record<string, unknown>
    const pendingRecords = Array.isArray(parsed.pendingSessionDeletions)
      ? parsed.pendingSessionDeletions.filter(
          (record): record is PendingSessionDeletion =>
            Boolean(record) &&
            typeof record === 'object' &&
            Array.isArray((record as Record<string, unknown>).sessionIds) &&
            ((record as Record<string, unknown>).sessionIds as unknown[]).every(
              (id) => typeof id === 'string'
            )
        )
      : []
    this.data = {
      unreadSessionIds: [],
      aclEntries: [],
      pendingSessionDeletions: pendingRecords
    }
  }

  async recordPendingDeletion(record: PendingSessionDeletion): Promise<void> {
    const run = this.writeQueue.then(async () => {
      const key = this.pendingDeletionKey(record)
      const next: PersistedIosData = {
        ...this.data,
        pendingSessionDeletions: [...this.data.pendingSessionDeletions, record]
      }
      const snapshot = this.serializeState(next)
      try {
        await writeHostText(STATE_FILE, snapshot)
        const currentPending = this.data.pendingSessionDeletions
        this.data = {
          ...this.data,
          pendingSessionDeletions: currentPending.some(
            (candidate) => this.pendingDeletionKey(candidate) === key
          )
            ? currentPending
            : [...currentPending, record]
        }
      } catch (err) {
        iosAppLog.append(
          'error',
          'persist',
          `failed to write ${STATE_FILE}: ${err instanceof Error ? err.message : String(err)}`
        )
        throw err
      }
    })
    this.writeQueue = run.then(
      () => undefined,
      () => undefined
    )
    await run
  }

  async finalizeDeletedSessionState(
    auxIds: readonly string[],
    record: PendingSessionDeletion
  ): Promise<void> {
    const run = this.writeQueue.then(async () => {
      const removed = new Set(auxIds)
      const key = this.pendingDeletionKey(record)
      const next: PersistedIosData = {
        ...this.data,
        unreadSessionIds: this.data.unreadSessionIds.filter((id) => !removed.has(id)),
        aclEntries: this.data.aclEntries.filter((entry) => !removed.has(entry.sessionId)),
        pendingSessionDeletions: this.data.pendingSessionDeletions.filter(
          (candidate) => this.pendingDeletionKey(candidate) !== key
        )
      }
      const snapshot = this.serializeState(next)
      try {
        await writeHostText(STATE_FILE, snapshot)
        this.data = {
          ...this.data,
          unreadSessionIds: this.data.unreadSessionIds.filter((id) => !removed.has(id)),
          aclEntries: this.data.aclEntries.filter((entry) => !removed.has(entry.sessionId)),
          pendingSessionDeletions: this.data.pendingSessionDeletions.filter(
            (candidate) => this.pendingDeletionKey(candidate) !== key
          )
        }
      } catch (err) {
        iosAppLog.append(
          'error',
          'persist',
          `failed to write ${STATE_FILE}: ${err instanceof Error ? err.message : String(err)}`
        )
        throw err
      }
    })
    this.writeQueue = run.then(
      () => undefined,
      () => undefined
    )
    await run
  }

  persist(): Promise<void> {
    this.persistDirty = true
    if (this.persistInFlight) return this.persistInFlight
    const flushLoop = async (): Promise<void> => {
      while (this.persistDirty) {
        this.persistDirty = false
        await this.writeStateNow()
      }
    }
    let flush: Promise<void>
    flush = flushLoop().finally(() => {
      if (this.persistInFlight === flush) this.persistInFlight = null
      if (this.persistDirty) void this.persist()
    })
    this.persistInFlight = flush
    return flush
  }

  private serializeState(data: PersistedIosData = this.data): string {
    const snapshot: Record<string, unknown> = { ...data }
    if (data.pendingSessionDeletions.length === 0) delete snapshot.pendingSessionDeletions
    return JSON.stringify(snapshot, null, 2)
  }

  private writeStateNow(): Promise<void> {
    const run = this.writeQueue.then(async () => {
      const snapshot = this.serializeState()
      try {
        await writeHostText(STATE_FILE, snapshot)
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        iosAppLog.append('error', 'persist', `failed to write ${STATE_FILE}: ${msg}`)
      }
    })
    this.writeQueue = run.then(
      () => undefined,
      () => undefined
    )
    return run
  }
}
