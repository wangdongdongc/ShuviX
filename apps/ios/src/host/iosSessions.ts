import { Capacitor } from '@capacitor/core'
import { KNOWLEDGE_BUILTIN_PROJECT_ID } from '@shuvix/chat-protocol/knowledge'
import {
  SessionCatalogDao,
  SessionCatalogService,
  applyProjectChange,
  applyRename,
  applySettingsKeysRemoval,
  applySettingsPatch,
  applyStorageKind,
  applyTouch,
  applyTouchActive,
  cloneSessionSettings,
  isSessionInDeletionScope,
  isSessionProjectMembershipAllowed,
  prepareSettingsPatch,
  SessionProjectConflictError,
  SessionProjectMembershipNotAllowedError,
  SessionWriteNotAppliedError,
  sortSessionsByActivity,
  type PendingSessionDeletion,
  type Session,
  type SessionCatalogRepository,
  type SessionCommittedChange,
  type SessionDeletionPlan,
  type SessionPendingDeletionStore,
  type SessionProjectMoveUpdate,
  type SessionMembershipAdmission,
  type SessionSettings,
  type SessionWriteOptions
} from '@shuvix/app-storage'
import type { AppEvent } from '@shuvix/chat-protocol/appEvents'
import { readHostText, writeHostText } from './iosNativeFs'
import { openIosAppDatabase } from './iosAppDatabase'

export const PREVIEW_SESSIONS_FILE = 'ios-sessions.json'

const IOS_SANDBOX_ENV_ID = 'ios-alpine'

function cloneSettings(settings: SessionSettings | undefined | null): SessionSettings {
  return cloneSessionSettings(settings)
}

function cloneSession(session: Session): Session {
  return { ...session, settings: cloneSettings(session.settings) }
}

function settingsFromRaw(raw: unknown): SessionSettings {
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw) as unknown
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as SessionSettings)
        : {}
    } catch {
      return {}
    }
  }
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    return cloneSettings(raw as SessionSettings)
  }
  return {}
}

function normalizeSession(raw: unknown): Session {
  const row = raw as Record<string, unknown>
  const now = Number.isFinite(Number(row.createdAt)) ? Number(row.createdAt) : Date.now()
  return {
    id: String(row.id ?? ''),
    title: typeof row.title === 'string' ? row.title : '',
    projectId: typeof row.projectId === 'string' ? row.projectId : null,
    parentId: typeof row.parentId === 'string' ? row.parentId : null,
    storageKind: typeof row.storageKind === 'string' ? row.storageKind : 'harness-v3-jsonl',
    settings: settingsFromRaw(row.settings),
    createdAt: now,
    updatedAt: Number.isFinite(Number(row.updatedAt)) ? Number(row.updatedAt) : now,
    lastActiveAt: Number.isFinite(Number(row.lastActiveAt)) ? Number(row.lastActiveAt) : now
  }
}

/** Preview-only JSON repository; native uses the shared SessionCatalogDao on shuvix.db. */
export class JsonSessionRepository implements SessionCatalogRepository {
  private async readRows(): Promise<Session[]> {
    const raw = await readHostText(PREVIEW_SESSIONS_FILE)
    if (!raw) return []
    try {
      const parsed = JSON.parse(raw) as unknown
      if (!Array.isArray(parsed)) throw new Error('not an array')
      return parsed.map(normalizeSession)
    } catch (error) {
      throw new Error('Invalid preview session storage', { cause: error })
    }
  }

  private async writeRows(rows: readonly Session[]): Promise<void> {
    await writeHostText(PREVIEW_SESSIONS_FILE, JSON.stringify(rows, null, 2))
  }

  private sorted(rows: Session[]): Session[] {
    return rows.sort(sortSessionsByActivity).map(cloneSession)
  }

  async findAll(): Promise<Session[]> {
    return this.sorted(await this.readRows())
  }

  async findById(id: string): Promise<Session | undefined> {
    const row = (await this.readRows()).find((candidate) => candidate.id === id)
    return row ? cloneSession(row) : undefined
  }

  async findByProjectId(projectId: string): Promise<Session[]> {
    return this.sorted((await this.readRows()).filter((row) => row.projectId === projectId))
  }

  async findChildren(parentId: string): Promise<Session[]> {
    return (await this.readRows())
      .filter((row) => row.parentId === parentId)
      .sort((a, b) => a.createdAt - b.createdAt)
      .map(cloneSession)
  }

  async findByProjectAndNotebookPath(
    projectId: string,
    notebookPath: string
  ): Promise<Session | undefined> {
    const row = (await this.readRows()).find(
      (candidate) =>
        candidate.projectId === projectId && candidate.settings.notebookPath === notebookPath
    )
    return row ? cloneSession(row) : undefined
  }

  async findByStorageKindWithNotebookPath(storageKind: string): Promise<Session[]> {
    return (await this.readRows())
      .filter(
        (row) =>
          (row.storageKind ?? 'harness-v3-jsonl') === storageKind &&
          typeof row.settings.notebookPath === 'string' &&
          row.settings.notebookPath !== ''
      )
      .sort((a, b) => a.createdAt - b.createdAt)
      .map(cloneSession)
  }

  async findByStorageKindWithChromeTab(storageKind: string): Promise<Session[]> {
    return (await this.readRows())
      .filter(
        (row) =>
          (row.storageKind ?? 'harness-v3-jsonl') === storageKind &&
          row.settings.chromeTab !== undefined &&
          row.settings.chromeTab !== null &&
          typeof row.settings.chromeTab === 'object'
      )
      .sort((a, b) => a.createdAt - b.createdAt)
      .map(cloneSession)
  }

  async existsWithWorkingDirectory(dir: string): Promise<boolean> {
    return (await this.readRows()).some((row) => row.settings.workingDirectory === dir)
  }

  async existsWithTempDirOwner(owner: string): Promise<boolean> {
    return (await this.readRows()).some((row) => row.settings.tempDirOwner === owner)
  }

  async pick<K extends keyof Session>(
    id: string,
    fields: readonly K[]
  ): Promise<Pick<Session, K> | undefined> {
    const row = await this.findById(id)
    if (!row) return undefined
    return Object.fromEntries(fields.map((field) => [field, row[field]])) as Pick<Session, K>
  }

  async pickSettings<K extends keyof SessionSettings>(
    id: string,
    keys: readonly K[]
  ): Promise<Pick<SessionSettings, K> | undefined> {
    const row = await this.findById(id)
    if (!row) return undefined
    const settings = row.settings as Record<string, unknown>
    return Object.fromEntries(
      keys.map((key) => [key, key in settings ? settings[key] : null])
    ) as Pick<SessionSettings, K>
  }

  async insert(session: Session, _options?: SessionWriteOptions): Promise<void> {
    const rows = await this.readRows()
    if (rows.some((row) => row.id === session.id)) {
      throw new Error(`UNIQUE constraint failed: sessions.id`)
    }
    rows.unshift(cloneSession(session))
    await this.writeRows(rows)
  }

  async rename(
    id: string,
    title: string,
    titleOrigin: 'user' | 'auto' | undefined,
    now: number
  ): Promise<boolean> {
    const rows = await this.readRows()
    const index = rows.findIndex((row) => row.id === id)
    if (index < 0) return false
    rows[index] = applyRename(rows[index], title, titleOrigin, now)
    await this.writeRows(rows)
    return true
  }

  async updateSettings(
    id: string,
    patch: SessionSettings | undefined,
    now: number
  ): Promise<boolean> {
    const rows = await this.readRows()
    const index = rows.findIndex((row) => row.id === id)
    if (index < 0) return false
    const result = applySettingsPatch(rows[index], patch, now)
    if (!result.changed) return false
    rows[index] = result.session
    await this.writeRows(rows)
    return true
  }

  async removeSettingsKeys(id: string, keys: readonly string[], now: number): Promise<boolean> {
    const rows = await this.readRows()
    const index = rows.findIndex((row) => row.id === id)
    if (index < 0) return false
    const result = applySettingsKeysRemoval(rows[index], keys, now)
    if (!result.changed) return false
    rows[index] = result.session
    await this.writeRows(rows)
    return true
  }

  async updateSettingsMany(
    ids: readonly string[],
    patch: SessionSettings | undefined,
    now: number
  ): Promise<number> {
    if (ids.length === 0 || prepareSettingsPatch(patch).entries.length === 0) return 0
    const rows = await this.readRows()
    let changed = 0
    for (const id of ids) {
      const index = rows.findIndex((row) => row.id === id)
      if (index < 0) throw new SessionWriteNotAppliedError(id)
      const result = applySettingsPatch(rows[index], patch, now)
      if (!result.changed) throw new SessionWriteNotAppliedError(id)
      rows[index] = result.session
      changed += 1
    }
    await this.writeRows(rows)
    return changed
  }

  async updateProjectId(
    id: string,
    projectId: string | null,
    now: number,
    options: SessionWriteOptions = {}
  ): Promise<boolean> {
    const rows = await this.readRows()
    const index = rows.findIndex((row) => row.id === id)
    if (index < 0) return false
    const current = rows[index]
    if (!isSessionProjectMembershipAllowed(current.settings)) return false
    if (
      'expectedProjectId' in options &&
      options.expectedProjectId !== undefined &&
      current.projectId !== options.expectedProjectId
    ) {
      return false
    }
    rows[index] = applyProjectChange(current, projectId, now)
    await this.writeRows(rows)
    return true
  }

  async moveProjectRows(
    updates: readonly SessionProjectMoveUpdate[],
    projectId: string | null,
    now: number,
    _options: SessionWriteOptions = {}
  ): Promise<void> {
    if (updates.length === 0) return
    const rows = await this.readRows()
    for (const update of updates) {
      const index = rows.findIndex((row) => row.id === update.id)
      if (index < 0) throw new SessionProjectConflictError(update.id, update.expectedProjectId)
      const current = rows[index]
      if (!isSessionProjectMembershipAllowed(current.settings)) {
        throw new SessionProjectMembershipNotAllowedError(update.id)
      }
      if (current.projectId !== update.expectedProjectId) {
        throw new SessionProjectConflictError(update.id, update.expectedProjectId)
      }
    }
    for (const update of updates) {
      const index = rows.findIndex((row) => row.id === update.id)
      let next = applyProjectChange(rows[index], projectId, now)
      if (update.settingsPatch !== undefined) {
        const result = applySettingsPatch(next, update.settingsPatch, now)
        if (!result.changed) throw new SessionWriteNotAppliedError(update.id)
        next = result.session
      }
      rows[index] = next
    }
    await this.writeRows(rows)
  }

  async touch(id: string, now: number): Promise<boolean> {
    const rows = await this.readRows()
    const index = rows.findIndex((row) => row.id === id)
    if (index < 0) return false
    rows[index] = applyTouch(rows[index], now)
    await this.writeRows(rows)
    return true
  }

  async touchActive(id: string, now: number): Promise<boolean> {
    const rows = await this.readRows()
    const index = rows.findIndex((row) => row.id === id)
    if (index < 0) return false
    rows[index] = applyTouchActive(rows[index], now)
    await this.writeRows(rows)
    return true
  }

  async updateStorageKind(id: string, storageKind: string, now: number): Promise<boolean> {
    const rows = await this.readRows()
    const index = rows.findIndex((row) => row.id === id)
    if (index < 0) return false
    rows[index] = applyStorageKind(rows[index], storageKind, now)
    await this.writeRows(rows)
    return true
  }

  async deleteById(id: string, scopeProjectId?: string | null): Promise<boolean> {
    const rows = await this.readRows()
    const row = rows.find((candidate) => candidate.id === id)
    if (!row || !isSessionInDeletionScope(row, scopeProjectId)) return false
    await this.writeRows(rows.filter((candidate) => candidate.id !== id))
    return true
  }

  async deleteByIds(ids: readonly string[], scopeProjectId?: string | null): Promise<string[]> {
    if (ids.length === 0) return []
    const wanted = new Set(ids)
    const rows = await this.readRows()
    const targets = rows
      .filter((row) => wanted.has(row.id) && isSessionInDeletionScope(row, scopeProjectId))
      .map((row) => row.id)
    if (targets.length === 0) return []
    const targetSet = new Set(targets)
    await this.writeRows(rows.filter((row) => !targetSet.has(row.id)))
    return targets
  }
}

export interface IosSessionCatalogOptions {
  membership: SessionMembershipAdmission
  pendingDeletions?: SessionPendingDeletionStore
  now?: () => number
  /** 已提交目录变更对应的 AppEvent 出口（映射规则统一在 SessionCatalogService 业务层） */
  publishEvent?: (event: AppEvent) => void
}

export interface IosNoteInput {
  id: string
  notebookPath: string
  title: string
  projectId: string | null
}

export interface IosCreateSessionInput {
  id: string
  title?: string | null
  defaultTitle: string
  projectId?: string | null
  parentId?: string | null
  settings?: SessionSettings
  storageKind?: string
  trustedVirtualCarriers?: ReadonlyArray<string | null | undefined>
}

/** Shared catalog wrapper with a committed read model for synchronous iOS seams. */
interface ModelAttempt {
  token: number
  sessionId: string
  previousModel: NonNullable<SessionSettings['model']> | undefined
  previousToken: number | undefined
  failed: boolean
}

export class IosSessionCatalog {
  private rows = new Map<string, Session>()
  private mutationTail: Promise<void> = Promise.resolve()
  private readonly sealedIds = new Set<string>()
  private modelSequence = 0
  private readonly modelAttempts = new Map<number, ModelAttempt>()
  private readonly modelAttemptTokensBySession = new Map<string, Set<number>>()
  private readonly modelCurrentTokens = new Map<string, number>()

  constructor(
    private readonly repository: SessionCatalogRepository,
    private readonly service: SessionCatalogService,
    private readonly now: () => number = Date.now
  ) {}

  async init(): Promise<void> {
    await this.refresh()
  }

  private replace(rows: readonly Session[]): void {
    this.rows = new Map(rows.map((row) => [row.id, row]))
  }

  async refresh(): Promise<void> {
    this.replace(await this.repository.findAll())
  }

  /** Publish only already-committed deltas without a fallible follow-up read. */
  applyCommitted(change: SessionCommittedChange): void {
    const rows = new Map(this.rows)
    const update = (id: string, apply: (row: Session) => Session): void => {
      const current = rows.get(id)
      if (current) rows.set(id, apply(current))
    }
    switch (change.type) {
      case 'create':
        rows.set(change.session.id, cloneSession(change.session))
        break
      case 'rename':
        update(change.id, (row) => applyRename(row, change.title, change.titleOrigin, change.now))
        break
      case 'settings':
        update(change.id, (row) => {
          const result = applySettingsPatch(row, change.patch, change.now)
          return result.changed ? result.session : row
        })
        break
      case 'settings-remove':
        update(change.id, (row) => {
          const result = applySettingsKeysRemoval(row, change.keys, change.now)
          return result.changed ? result.session : row
        })
        break
      case 'settings-many':
        for (const id of change.ids) {
          update(id, (row) => {
            const result = applySettingsPatch(row, change.patch, change.now)
            return result.changed ? result.session : row
          })
        }
        break
      case 'project':
        update(change.id, (row) => applyProjectChange(row, change.projectId, change.now))
        break
      case 'project-many':
        for (const item of change.updates) {
          update(item.id, (row) => {
            let next = applyProjectChange(row, change.projectId, change.now)
            if (item.settingsPatch !== undefined) {
              const result = applySettingsPatch(next, item.settingsPatch, change.now)
              if (result.changed) next = result.session
            }
            return next
          })
        }
        break
      case 'touch':
        update(change.id, (row) => applyTouch(row, change.now))
        break
      case 'touch-active':
        update(change.id, (row) => applyTouchActive(row, change.now))
        break
      case 'storage-kind':
        update(change.id, (row) => applyStorageKind(row, change.storageKind, change.now))
        break
      case 'delete':
        for (const id of change.ids) {
          rows.delete(id)
          this.clearModelAttempts(id)
        }
        break
    }
    this.rows = rows
  }

  private serialize<T>(operation: () => Promise<T>): Promise<T> {
    const run = this.mutationTail.then(operation)
    this.mutationTail = run.then(
      () => undefined,
      () => undefined
    )
    return run
  }

  runExclusive<T>(operation: () => Promise<T>): Promise<T> {
    return this.serialize(operation)
  }

  // ─── committed synchronous reads ─────────────────────────────────────

  list(): Session[] {
    return [...this.rows.values()].sort(sortSessionsByActivity).map(cloneSession)
  }

  private ephemeralLookup: ((id: string) => Session | undefined) | null = null

  /** 注册纯内存临时会话查找（如知识库管理员会话）：只参与 getById/has，不进 list() */
  setEphemeralLookup(fn: ((id: string) => Session | undefined) | null): void {
    this.ephemeralLookup = fn
  }

  getById(id: string): Session | undefined {
    const eph = this.ephemeralLookup?.(id)
    if (eph) return cloneSession(eph)
    const row = this.rows.get(id)
    return row ? cloneSession(row) : undefined
  }

  has(id: string): boolean {
    return this.ephemeralLookup?.(id) !== undefined || this.rows.has(id)
  }

  findByNotebookPath(notebookPath: string, projectId?: string | null): Session | undefined {
    if (projectId === undefined) {
      for (const row of this.rows.values()) {
        if (row.settings.notebookPath === notebookPath) return cloneSession(row)
      }
      return undefined
    }
    let legacyNullMatch: Session | undefined
    const legacyKnowledgeUri =
      projectId === KNOWLEDGE_BUILTIN_PROJECT_ID ? `ios-builtin://knowledge/${notebookPath}` : null
    for (const row of this.rows.values()) {
      const matchesPath =
        row.settings.notebookPath === notebookPath ||
        (legacyKnowledgeUri !== null && row.settings.notebookPath === legacyKnowledgeUri)
      if (!matchesPath) continue
      if ((row.projectId ?? null) === projectId) return cloneSession(row)
      if (
        row.projectId === null &&
        projectId !== null &&
        (notebookPath.startsWith('ios-builtin://') || projectId === KNOWLEDGE_BUILTIN_PROJECT_ID) &&
        !legacyNullMatch
      ) {
        legacyNullMatch = cloneSession(row)
      }
    }
    return legacyNullMatch
  }

  listMembers(projectId: string): Array<{ id: string; parentId: string | null }> {
    return [...this.rows.values()]
      .filter((row) => row.projectId === projectId)
      .map((row) => ({ id: row.id, parentId: row.parentId }))
  }

  rowsWithWorkProject(projectId: string): Session[] {
    return [...this.rows.values()]
      .filter((row) => row.settings.workProject === projectId)
      .map(cloneSession)
  }

  // ─── fencing ─────────────────────────────────────────────────────────

  isSealed(id: string): boolean {
    return this.sealedIds.has(id)
  }

  seal(ids: readonly string[]): void {
    for (const id of ids) this.sealedIds.add(id)
  }

  unseal(ids: readonly string[]): void {
    for (const id of ids) this.sealedIds.delete(id)
  }

  // ─── serialized commits (snapshot changes only after success) ─────────

  createSession(input: IosCreateSessionInput): Promise<Session> {
    return this.serialize(async () => {
      if (input.parentId) {
        const parent = this.rows.get(input.parentId)
        if (!parent || this.isSealed(parent.id)) {
          throw new Error(`Parent session is unavailable: ${input.parentId}`)
        }
      }
      const created = await this.service.createSession({
        id: input.id,
        ...(input.title === undefined ? {} : { title: input.title }),
        defaultTitle: input.defaultTitle,
        ...(input.projectId === undefined ? {} : { projectId: input.projectId }),
        ...(input.parentId === undefined ? {} : { parentId: input.parentId }),
        ...(input.settings === undefined ? {} : { settings: input.settings }),
        ...(input.storageKind === undefined ? {} : { storageKind: input.storageKind }),
        ...(input.trustedVirtualCarriers === undefined
          ? {}
          : { trustedVirtualCarriers: input.trustedVirtualCarriers }),
        now: this.now()
      })
      return this.getById(created.id) ?? created
    })
  }

  rename(id: string, title: string, titleOrigin?: 'user' | 'auto'): Promise<boolean> {
    return this.serialize(async () => {
      if (this.isSealed(id)) return false
      return await this.service.renameSession(id, title, titleOrigin)
    })
  }

  autoTitleIfDefault(id: string, title: string): Promise<boolean> {
    return this.serialize(async () => {
      if (this.isSealed(id)) return false
      const current = this.rows.get(id)
      if (!current) return false
      if (current.settings.titleOrigin === 'user') return false
      if (current.title && current.title !== 'New Chat' && current.title !== '新对话') {
        return false
      }
      return await this.service.renameSession(id, title, 'auto')
    })
  }

  updateSettings(id: string, patch: SessionSettings | undefined): Promise<boolean> {
    return this.serialize(async () => {
      if (this.isSealed(id)) return false
      return await this.service.updateSettings(id, patch)
    })
  }

  clearSettings(id: string, keys: readonly (keyof SessionSettings)[]): Promise<boolean> {
    return this.serialize(async () => {
      if (this.isSealed(id)) return false
      return await this.service.clearSettings(id, keys)
    })
  }

  updateWorkProjectDirectory(projectId: string, path: string): Promise<boolean> {
    return this.serialize(async () => {
      const targets = [...this.rows.values()]
        .filter(
          (row) => row.settings.workProject === projectId && row.settings.workingDirectory !== path
        )
        .map((row) => row.id)
      if (targets.length === 0) return false
      if (targets.some((id) => this.isSealed(id))) {
        throw new Error('Cannot update a session while it is being deleted')
      }
      await this.service.updateSettingsMany(targets, { workingDirectory: path })
      return true
    })
  }

  updateSettingsManyStrict(ids: readonly string[], patch: SessionSettings): Promise<boolean> {
    return this.serialize(async () => {
      if (ids.length === 0 || prepareSettingsPatch(patch).entries.length === 0) return false
      if (ids.some((id) => this.isSealed(id))) {
        throw new Error('Cannot update a session while it is being deleted')
      }
      await this.service.updateSettingsMany(ids, patch)
      return true
    })
  }

  private removeModelAttempt(token: number): void {
    const attempt = this.modelAttempts.get(token)
    if (!attempt) return
    this.modelAttempts.delete(token)
    const tokens = this.modelAttemptTokensBySession.get(attempt.sessionId)
    if (!tokens) return
    tokens.delete(token)
    if (tokens.size === 0) this.modelAttemptTokensBySession.delete(attempt.sessionId)
  }

  private clearModelAttempts(id: string): void {
    const tokens = this.modelAttemptTokensBySession.get(id)
    if (tokens) {
      for (const token of [...tokens]) this.modelAttempts.delete(token)
      this.modelAttemptTokensBySession.delete(id)
    }
    this.modelCurrentTokens.delete(id)
  }

  private pruneModelAttemptsAfter(id: string, token: number): void {
    const tokens = this.modelAttemptTokensBySession.get(id)
    if (!tokens) return
    for (const candidate of [...tokens]) {
      if (candidate > token) this.removeModelAttempt(candidate)
    }
  }

  settleModelSuccess(id: string, token: number): void {
    if (this.modelCurrentTokens.get(id) === token) {
      this.clearModelAttempts(id)
    } else {
      this.removeModelAttempt(token)
    }
  }

  beginModelUpdate(
    id: string,
    model: NonNullable<SessionSettings['model']>
  ): Promise<{ applied: boolean; token: number }> {
    const token = ++this.modelSequence
    return this.serialize(async () => {
      if (this.isSealed(id)) return { applied: false, token }
      const current = this.rows.get(id)
      if (!current) return { applied: false, token }
      const previousModel = current.settings.model ? { ...current.settings.model } : undefined
      const previousToken = this.modelCurrentTokens.get(id)
      const changed = await this.service.updateSettings(id, { model: { ...model } })
      if (!changed) return { applied: false, token }
      this.modelAttempts.set(token, {
        token,
        sessionId: id,
        previousModel,
        previousToken,
        failed: false
      })
      let tokens = this.modelAttemptTokensBySession.get(id)
      if (!tokens) {
        tokens = new Set()
        this.modelAttemptTokensBySession.set(id, tokens)
      }
      tokens.add(token)
      this.modelCurrentTokens.set(id, token)
      return { applied: true, token }
    })
  }

  revertModelUpdate(
    id: string,
    token: number
  ): Promise<{ status: 'reverted' | 'superseded' | 'gone' }> {
    return this.serialize(async () => {
      const attempt = this.modelAttempts.get(token)
      if (!attempt) return { status: 'gone' }
      if (this.modelCurrentTokens.get(id) !== token) {
        attempt.failed = true
        return { status: 'superseded' }
      }
      if (this.isSealed(id) || !this.rows.has(id)) {
        attempt.failed = true
        return { status: 'gone' }
      }
      let targetToken = attempt.previousToken
      let targetModel = attempt.previousModel
      while (targetToken !== undefined) {
        const previous = this.modelAttempts.get(targetToken)
        if (!previous) {
          targetToken = undefined
          break
        }
        if (!previous.failed) break
        targetToken = previous.previousToken
        targetModel = previous.previousModel
      }
      let changed: boolean
      try {
        changed = targetModel
          ? await this.service.updateSettings(id, { model: { ...targetModel } })
          : await this.service.clearSettings(id, ['model'])
      } catch (error) {
        attempt.failed = true
        throw error
      }
      if (!changed) {
        attempt.failed = true
        throw new Error(`Model compensation was not applied for session ${id}`)
      }
      attempt.failed = true
      const activeTarget =
        targetToken !== undefined &&
        this.modelAttemptTokensBySession.get(id)?.has(targetToken) === true &&
        this.modelAttempts.get(targetToken)?.failed !== true
          ? targetToken
          : undefined
      if (activeTarget === undefined) {
        this.clearModelAttempts(id)
      } else {
        this.modelCurrentTokens.set(id, activeTarget)
        this.pruneModelAttemptsAfter(id, activeTarget)
      }
      return { status: 'reverted' }
    })
  }

  changeProject(
    id: string,
    projectId: string | null,
    options: {
      expectedProjectId?: string | null
      sources?: ReadonlyArray<string | null | undefined>
      trustedVirtualCarriers?: ReadonlyArray<string | null | undefined>
    } = {}
  ): Promise<boolean> {
    return this.serialize(async () => {
      if (this.isSealed(id)) return false
      return await this.service.changeProject(id, projectId, options)
    })
  }

  touchActive(id: string): Promise<boolean> {
    return this.serialize(async () => {
      if (this.isSealed(id)) return false
      return await this.service.touchActive(id)
    })
  }

  deletePreparedDeletion(plan: SessionDeletionPlan): Promise<string[]> {
    return this.serialize(async () => await this.service.deletePreparedDeletion(plan))
  }

  prepareDeletion(
    rootId: string,
    options: {
      scopeProjectId?: string | null
      fence?: {
        seal(plan: SessionDeletionPlan): void | Promise<void>
        release?(plan: SessionDeletionPlan): void | Promise<void>
      }
      persistPending?: (record: PendingSessionDeletion) => void | Promise<void>
    } = {}
  ): Promise<SessionDeletionPlan | null> {
    return this.serialize(async () => {
      return await this.service.prepareDeletion(rootId, options)
    })
  }

  openOrReuseNote(input: IosNoteInput): Promise<Session> {
    return this.serialize(async () => {
      const existing = this.findByNotebookPath(input.notebookPath, input.projectId)
      if (existing) {
        if (this.isSealed(existing.id)) throw new Error(`Session ${existing.id} is being deleted`)
        if (existing.projectId || input.projectId === null) {
          return existing
        }
        await this.service.changeProject(existing.id, input.projectId, {
          expectedProjectId: null,
          sources: [null],
          trustedVirtualCarriers: [input.projectId]
        })
        return this.getById(existing.id) ?? existing
      }
      const created = await this.service.createSession({
        id: input.id,
        title: input.title,
        defaultTitle: input.title,
        projectId: input.projectId,
        parentId: null,
        settings: {
          enabledTools: [],
          runtimeEnvId: IOS_SANDBOX_ENV_ID,
          notebookPath: input.notebookPath
        },
        ...(input.projectId ? { trustedVirtualCarriers: [input.projectId] } : {}),
        now: this.now()
      })
      return this.getById(created.id) ?? created
    })
  }
}

export async function createIosSessionCatalog(
  options: IosSessionCatalogOptions
): Promise<IosSessionCatalog> {
  const repository: SessionCatalogRepository = Capacitor.isNativePlatform()
    ? new SessionCatalogDao(await openIosAppDatabase())
    : new JsonSessionRepository()
  const now = options.now ?? Date.now
  let catalog: IosSessionCatalog | undefined
  const service = new SessionCatalogService(repository, {
    now,
    membership: options.membership,
    ...(options.pendingDeletions ? { pendingDeletions: options.pendingDeletions } : {}),
    onCommitted: (change) => catalog?.applyCommitted(change),
    // publishEvent 在 SessionCatalogService 内保证晚于 onCommitted，故广播时 rows 已是新快照
    ...(options.publishEvent ? { publishEvent: options.publishEvent } : {})
  })
  catalog = new IosSessionCatalog(repository, service, now)
  await catalog.init()
  return catalog
}
