import {
  pendingDeletionCoversSession,
  pendingDeletionFromPlan,
  pendingDeletionsForProject,
  planSessionDeletion,
  prepareNewSession,
  prepareSettingsPatch,
  isSessionProjectMembershipAllowed,
  resolveTrustedVirtualCarrier,
  SessionProjectConflictError,
  SessionProjectMembershipNotAllowedError,
  type PendingSessionDeletion,
  type PrepareNewSessionInput,
  type Session,
  type SessionDeletionFence,
  type SessionDeletionPlan,
  type SessionPendingDeletionStore,
  type SessionSettings,
  type SessionWriteOptions
} from './sessionCatalog'
import type { AppEvent } from '@shuvix/chat-protocol/appEvents'
import type { SessionCatalogRepository, SessionProjectMoveUpdate } from './sessionCatalogDao'

export interface SessionMembershipAdmission {
  admitMembership(
    targets: ReadonlyArray<string | null | undefined>,
    options?: {
      sources?: ReadonlyArray<string | null | undefined>
      trustedVirtualCarriers?: ReadonlyArray<string | null | undefined>
    }
  ): () => void
}

export type SessionCommittedChange =
  | { type: 'create'; session: Session }
  | {
      type: 'rename'
      id: string
      title: string
      titleOrigin: 'user' | 'auto' | undefined
      now: number
    }
  | { type: 'settings'; id: string; patch: SessionSettings | undefined; now: number }
  | { type: 'settings-remove'; id: string; keys: readonly string[]; now: number }
  | {
      type: 'settings-many'
      ids: readonly string[]
      patch: SessionSettings | undefined
      now: number
    }
  | { type: 'project'; id: string; projectId: string | null; now: number }
  | {
      type: 'project-many'
      updates: readonly SessionProjectMoveUpdate[]
      projectId: string | null
      now: number
    }
  | { type: 'touch'; id: string; now: number }
  | { type: 'touch-active'; id: string; now: number }
  | { type: 'storage-kind'; id: string; storageKind: string; now: number }
  | { type: 'delete'; ids: readonly string[] }

/**
 * 已提交会话目录变更 → 对外 AppEvent（统一业务广播口径，与桌面 sessionService 一致）：
 * - 新建 / 删除 / 移动项目（含批量移动）→ `session.listChanged`（信号事件，消费端重拉 session.list 与日历当天列表）；
 * - 标题变更（用户改名或自动标题）→ `session.titleChanged`（幂等更新 store 标题）；
 * - settings / touch / storage-kind 等不影响列表成员与标题的变更 → null（不发事件）。
 */
export function sessionCatalogAppEvent(change: SessionCommittedChange): AppEvent | null {
  switch (change.type) {
    case 'create':
    case 'delete':
    case 'project':
    case 'project-many':
      return { type: 'session.listChanged' }
    case 'rename':
      return { type: 'session.titleChanged', sessionId: change.id, title: change.title }
    default:
      return null
  }
}

export interface SessionCatalogPorts {
  now(): number
  /** Usually the shared ProjectService; omitted only for isolated catalog tests. */
  membership?: SessionMembershipAdmission
  /** Optional host-managed pending-deletion metadata (JSON state / file). */
  pendingDeletions?: SessionPendingDeletionStore
  onChanged?(): void
  /** Receives only already-committed deltas; callbacks must not turn a committed write into a failure. */
  onCommitted?(change: SessionCommittedChange): void
  /**
   * Optional AppEvent sink for committed deltas (`session.listChanged` / `session.titleChanged`).
   * Always invoked **after** `onCommitted`, so a synchronous listener that immediately reads the catalog
   * (e.g. `session.list`) sees the already-applied in-memory snapshot. Errors never fail the write.
   */
  publishEvent?: (event: AppEvent) => void
}

export interface CreateCatalogSessionInput extends Omit<PrepareNewSessionInput, 'now'> {
  now?: number
  trustedVirtualCarriers?: ReadonlyArray<string | null | undefined>
}

export interface ChangeCatalogProjectOptions {
  expectedProjectId?: string | null
  sources?: ReadonlyArray<string | null | undefined>
  trustedVirtualCarriers?: ReadonlyArray<string | null | undefined>
}

export interface PrepareCatalogDeletionOptions {
  scopeProjectId?: string | null
  /** Called before runtime/transcript cleanup starts, after membership is confirmed. */
  fence?: SessionDeletionFence
  /** Persist the minimal pending record before returning the plan to the host. */
  persistPending?: (record: PendingSessionDeletion) => void | Promise<void>
}

/**
 * Host-agnostic session catalog rules. Desktop uses the synchronous command layer and its
 * migration facade; native iOS can call this async service directly with the shared SQL DAO
 * (or a preview repository) and the shared ProjectService admission port.
 */
export class SessionCatalogService {
  constructor(
    private readonly repository: SessionCatalogRepository,
    private readonly ports: SessionCatalogPorts
  ) {}

  private now(input?: number): number {
    return input ?? this.ports.now()
  }

  private admit(
    targets: ReadonlyArray<string | null | undefined>,
    options: {
      sources?: ReadonlyArray<string | null | undefined>
      trustedVirtualCarriers?: ReadonlyArray<string | null | undefined>
    } = {}
  ): () => void {
    return this.ports.membership?.admitMembership(targets, options) ?? (() => {})
  }

  private committed(change: SessionCommittedChange): void {
    try {
      this.ports.onCommitted?.(change)
    } catch {
      // Observer/mirror failures must never reclassify a committed write as failed.
    }
    try {
      const event = sessionCatalogAppEvent(change)
      if (event) this.ports.publishEvent?.(event)
    } catch {
      // Broadcast failures likewise never fail an already-committed write.
    }
  }

  async list(): Promise<Session[]> {
    return await this.repository.findAll()
  }

  async getById(id: string): Promise<Session | undefined> {
    return await this.repository.findById(id)
  }

  async listByProject(projectId: string): Promise<Session[]> {
    return await this.repository.findByProjectId(projectId)
  }

  async findChildren(parentId: string): Promise<Session[]> {
    return await this.repository.findChildren(parentId)
  }

  async createSession(input: CreateCatalogSessionInput): Promise<Session> {
    const session = prepareNewSession({ ...input, now: this.now(input.now) })
    if (session.projectId !== null && !isSessionProjectMembershipAllowed(session.settings)) {
      throw new SessionProjectMembershipNotAllowedError(session.id)
    }
    const trusted = resolveTrustedVirtualCarrier(session.projectId, input.trustedVirtualCarriers)
    const release = this.admit([session.projectId], {
      trustedVirtualCarriers: trusted ? [trusted] : undefined
    })
    try {
      await this.repository.insert(session, { trustedVirtualCarrierId: trusted })
      this.ports.onChanged?.()
      this.committed({ type: 'create', session })
      return session
    } finally {
      release()
    }
  }

  async renameSession(id: string, title: string, titleOrigin?: 'user' | 'auto'): Promise<boolean> {
    const now = this.now()
    const changed = await this.repository.rename(id, title, titleOrigin, now)
    if (changed) {
      this.ports.onChanged?.()
      this.committed({ type: 'rename', id, title, titleOrigin, now })
    }
    return changed
  }

  async updateSettings(id: string, patch: SessionSettings | undefined): Promise<boolean> {
    const now = this.now()
    const changed = await this.repository.updateSettings(id, patch, now)
    if (changed) {
      this.ports.onChanged?.()
      this.committed({ type: 'settings', id, patch, now })
    }
    return changed
  }

  async clearSettings(id: string, keys: readonly (keyof SessionSettings)[]): Promise<boolean> {
    const now = this.now()
    const changed = await this.repository.removeSettingsKeys(id, keys, now)
    if (changed) {
      this.ports.onChanged?.()
      this.committed({ type: 'settings-remove', id, keys: [...keys], now })
    }
    return changed
  }

  async updateSettingsMany(
    ids: readonly string[],
    patch: SessionSettings | undefined
  ): Promise<void> {
    if (ids.length === 0 || prepareSettingsPatch(patch).entries.length === 0) return
    const now = this.now()
    const changed = await this.repository.updateSettingsMany(ids, patch, now)
    if (changed > 0) {
      this.ports.onChanged?.()
      this.committed({ type: 'settings-many', ids: [...ids], patch, now })
    }
  }

  async touch(id: string): Promise<boolean> {
    const now = this.now()
    const changed = await this.repository.touch(id, now)
    if (changed) {
      this.ports.onChanged?.()
      this.committed({ type: 'touch', id, now })
    }
    return changed
  }

  async touchActive(id: string): Promise<boolean> {
    const now = this.now()
    const changed = await this.repository.touchActive(id, now)
    if (changed) {
      this.ports.onChanged?.()
      this.committed({ type: 'touch-active', id, now })
    }
    return changed
  }

  async updateStorageKind(id: string, storageKind: string): Promise<boolean> {
    const now = this.now()
    const changed = await this.repository.updateStorageKind(id, storageKind, now)
    if (changed) {
      this.ports.onChanged?.()
      this.committed({ type: 'storage-kind', id, storageKind, now })
    }
    return changed
  }

  async changeProject(
    id: string,
    projectId: string | null,
    options: ChangeCatalogProjectOptions = {}
  ): Promise<boolean> {
    const existing = await this.repository.findById(id)
    if (!existing || !isSessionProjectMembershipAllowed(existing.settings)) return false
    const expectedProjectId =
      'expectedProjectId' in options ? (options.expectedProjectId ?? null) : existing.projectId
    if (expectedProjectId !== existing.projectId) {
      throw new SessionProjectConflictError(id, expectedProjectId)
    }
    const trusted = resolveTrustedVirtualCarrier(projectId, options.trustedVirtualCarriers)
    const release = this.admit([projectId], {
      sources: options.sources ?? [expectedProjectId],
      trustedVirtualCarriers: trusted ? [trusted] : undefined
    })
    try {
      const now = this.now()
      const changed = await this.repository.updateProjectId(id, projectId, now, {
        expectedProjectId,
        trustedVirtualCarrierId: trusted
      })
      if (changed) {
        this.ports.onChanged?.()
        this.committed({ type: 'project', id, projectId, now })
      }
      return changed
    } finally {
      release()
    }
  }

  async moveProjectRows(
    updates: readonly SessionProjectMoveUpdate[],
    projectId: string | null,
    options: ChangeCatalogProjectOptions = {}
  ): Promise<void> {
    if (updates.length === 0) return
    for (const update of updates) {
      const current = await this.repository.findById(update.id)
      if (current && !isSessionProjectMembershipAllowed(current.settings)) {
        throw new SessionProjectMembershipNotAllowedError(update.id)
      }
    }
    const trusted = resolveTrustedVirtualCarrier(projectId, options.trustedVirtualCarriers)
    const release = this.admit([projectId], {
      sources: options.sources ?? updates.map((update) => update.expectedProjectId),
      trustedVirtualCarriers: trusted ? [trusted] : undefined
    })
    try {
      const now = this.now()
      await this.repository.moveProjectRows(updates, projectId, now, {
        trustedVirtualCarrierId: trusted
      } satisfies SessionWriteOptions)
      this.ports.onChanged?.()
      this.committed({ type: 'project-many', updates, projectId, now })
    } finally {
      release()
    }
  }

  /**
   * Confirm the current root/tree membership and return the post-order deletion plan. Hosts must
   * seal these ids (reject opens/moves/new children) and persist a minimal pending record before
   * running runtime/transcript cleanup.
   */
  async prepareDeletion(
    rootId: string,
    options: PrepareCatalogDeletionOptions = {}
  ): Promise<SessionDeletionPlan | null> {
    const root = await this.repository.findById(rootId)
    if (!root) return null
    const children = new Map<string, Session[]>()
    const visiting = new Set<string>()
    const load = async (id: string): Promise<void> => {
      if (visiting.has(id) || children.has(id)) return
      visiting.add(id)
      const rows = await this.repository.findChildren(id)
      children.set(id, rows)
      for (const row of rows) await load(row.id)
      visiting.delete(id)
    }
    await load(rootId)
    const plan = planSessionDeletion(
      root,
      (id) => children.get(id) ?? [],
      options.scopeProjectId ?? null
    )
    if (!plan) return null
    await options.fence?.seal(plan)
    try {
      const pending = pendingDeletionFromPlan(plan, this.now())
      if (options.persistPending) await options.persistPending(pending)
      else await this.ports.pendingDeletions?.write(pending)
    } catch (error) {
      await options.fence?.release?.(plan)
      throw error
    }
    return plan
  }

  async listPendingDeletionsForProject(projectId: string): Promise<PendingSessionDeletion[]> {
    if (!this.ports.pendingDeletions) return []
    const records = await this.ports.pendingDeletions.list()
    return pendingDeletionsForProject(records, projectId)
  }

  async clearPendingDeletion(record: PendingSessionDeletion): Promise<void> {
    await this.ports.pendingDeletions?.remove(record)
  }

  pendingCovers(record: PendingSessionDeletion, sessionId: string): boolean {
    return pendingDeletionCoversSession(record, sessionId)
  }

  /** Final short SQL delete after host cleanup; returns ids actually deleted under the scope. */
  async deletePreparedDeletion(plan: SessionDeletionPlan): Promise<string[]> {
    const deleted = await this.repository.deleteByIds(plan.sessionIds, plan.scopeProjectId)
    if (deleted.length > 0) {
      this.ports.onChanged?.()
      this.committed({ type: 'delete', ids: deleted })
    }
    return deleted
  }
}
