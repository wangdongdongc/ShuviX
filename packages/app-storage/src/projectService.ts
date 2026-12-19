import { isHiddenProjectId } from '@shuvix/chat-protocol/hiddenProjects'
import type {
  EnsureProjectParams,
  InternalProjectCreateParams,
  Project,
  ProjectCreateParams,
  ProjectFieldMeta,
  ProjectHostPorts,
  ProjectRepository,
  ProjectRepositoryUpdate,
  ProjectSessionRef,
  ProjectSettings,
  ProjectUpdateFields,
  ProjectUpdateParams,
  ProjectUpdateResult
} from './projectTypes'
import {
  KNOWN_PROJECT_FIELDS,
  ProjectHasMembersError,
  ProjectMembershipBlockedError,
  ProjectUpdateCommitError
} from './projectTypes'

const MAX_DELETE_ROUNDS = 50

function cloneProject(project: Project): Project {
  return { ...project, settings: JSON.parse(JSON.stringify(project.settings)) as ProjectSettings }
}

function sameJson(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true
  if (typeof a !== typeof b || a === null || b === null) return false
  if (Array.isArray(a) || Array.isArray(b)) {
    return (
      Array.isArray(a) &&
      Array.isArray(b) &&
      a.length === b.length &&
      a.every((value, index) => sameJson(value, b[index]))
    )
  }
  if (typeof a !== 'object') return false
  const left = a as Record<string, unknown>
  const right = b as Record<string, unknown>
  const leftKeys = Object.keys(left).sort()
  const rightKeys = Object.keys(right).sort()
  return (
    leftKeys.length === rightKeys.length &&
    leftKeys.every((key, index) => key === rightKeys[index] && sameJson(left[key], right[key]))
  )
}

interface PreparedUpdate {
  existing: Project
  fields: ProjectUpdateFields
  botPath?: string
  updatedAt: number
}

/** Host-independent project use cases, validation, committed snapshots and post-commit events. */
export class ProjectService {
  private rows = new Map<string, Project>()
  private mutationTail: Promise<void> = Promise.resolve()
  private ready = false
  private failure: unknown
  private readonly deletingProjects = new Set<string>()
  private readonly membershipWriters = new Map<string, number>()
  private readonly membershipDrainWaiters = new Map<string, Array<() => void>>()

  constructor(
    private readonly repository: ProjectRepository,
    private readonly ports: ProjectHostPorts
  ) {}

  async init(): Promise<void> {
    try {
      const projects = await this.repository.findAll()
      this.rows = new Map(projects.map((project) => [project.id, project]))
      this.failure = undefined
      this.ready = true
    } catch (error) {
      this.failure = error
      this.ready = false
      throw error
    }
  }

  private assertReady(): void {
    if (this.failure !== undefined) throw this.failure
    if (!this.ready) throw new Error('Project service is not ready')
  }

  /** Serialize read-modify-write sequences so settings merges and hidden carriers cannot race. */
  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.mutationTail.then(operation)
    this.mutationTail = result.then(
      () => undefined,
      () => undefined
    )
    return result
  }

  private refresh(): Promise<void> {
    return this.init()
  }

  /**
   * Admit a session membership/ownership write. `targets` are destination project ids (null is
   * allowed): each non-null target must be an existing project (or a valid hidden carrier) and
   * not being deleted. `sources` are old project ids being left: only an in-progress deletion
   * blocks leaving, so legacy orphan sessions can still be repaired by moving to null or a real
   * project. Unrelated session writes acquire nothing and stay unaffected.
   */
  admitMembership(
    targets: ReadonlyArray<string | null | undefined>,
    options: {
      sources?: ReadonlyArray<string | null | undefined>
      trustedVirtualCarriers?: ReadonlyArray<string | null | undefined>
    } = {}
  ): () => void {
    const sourceIds = [
      ...new Set(
        (options.sources ?? []).filter(
          (id): id is string => typeof id === 'string' && id.length > 0
        )
      )
    ]
    for (const id of sourceIds) {
      if (this.deletingProjects.has(id)) throw new ProjectMembershipBlockedError(id)
    }
    for (const target of targets) {
      if (target === null || target === undefined) continue
      if (typeof target !== 'string' || target.trim().length === 0) {
        throw new ProjectMembershipBlockedError(String(target))
      }
    }
    const trustedVirtualCarriers = new Set(
      (options.trustedVirtualCarriers ?? []).filter(
        (id): id is string => typeof id === 'string' && id.length > 0
      )
    )
    const targetIds = [
      ...new Set(targets.filter((id): id is string => typeof id === 'string' && id.length > 0))
    ]
    for (const id of targetIds) {
      if (this.deletingProjects.has(id)) throw new ProjectMembershipBlockedError(id)
      // Fail closed when the project snapshot is not ready: a non-null target cannot be verified
      // as existing. Operations without a project target (null/undefined) still need no readiness.
      if (!this.ready) throw new ProjectMembershipBlockedError(id)
      if (!this.rows.has(id)) {
        if (!(trustedVirtualCarriers.has(id) && isHiddenProjectId(id))) {
          throw new ProjectMembershipBlockedError(id)
        }
      }
    }
    const ids = [...new Set([...sourceIds, ...targetIds])]
    for (const id of ids) {
      this.membershipWriters.set(id, (this.membershipWriters.get(id) ?? 0) + 1)
    }
    let released = false
    return () => {
      if (released) return
      released = true
      for (const id of ids) {
        const next = (this.membershipWriters.get(id) ?? 1) - 1
        if (next <= 0) {
          this.membershipWriters.delete(id)
          const waiters = this.membershipDrainWaiters.get(id)
          if (waiters) {
            this.membershipDrainWaiters.delete(id)
            for (const wake of waiters) wake()
          }
        } else {
          this.membershipWriters.set(id, next)
        }
      }
    }
  }

  private waitForMembershipDrain(projectId: string): Promise<void> {
    if ((this.membershipWriters.get(projectId) ?? 0) === 0) return Promise.resolve()
    return new Promise((resolve) => {
      const waiters = this.membershipDrainWaiters.get(projectId) ?? []
      waiters.push(resolve)
      this.membershipDrainWaiters.set(projectId, waiters)
    })
  }

  /** Raw committed rows, including hidden carrier projects, for legacy read-only consumers. */
  findAll(): Project[] {
    this.assertReady()
    return [...this.rows.values()].map(cloneProject)
  }

  findAllActive(): Project[] {
    this.assertReady()
    return [...this.rows.values()].filter((project) => project.archivedAt === 0).map(cloneProject)
  }

  findAllArchived(): Project[] {
    this.assertReady()
    return [...this.rows.values()]
      .filter((project) => project.archivedAt > 0)
      .sort((a, b) => b.archivedAt - a.archivedAt)
      .map(cloneProject)
  }

  list(): Project[] {
    return this.findAllActive().filter((project) => !isHiddenProjectId(project.id))
  }

  listArchived(): Project[] {
    return this.findAllArchived().filter((project) => !isHiddenProjectId(project.id))
  }

  getById(id: string): Project | undefined {
    this.assertReady()
    const project = this.rows.get(id)
    return project ? cloneProject(project) : undefined
  }

  getByPath(path: string): Project | undefined {
    this.assertReady()
    const project = [...this.rows.values()].find((candidate) => candidate.path === path)
    return project ? cloneProject(project) : undefined
  }

  pick<K extends keyof Project>(id: string, fields: K[]): Pick<Project, K> | undefined {
    this.assertReady()
    const project = this.rows.get(id)
    if (!project) return undefined
    const clone = cloneProject(project)
    return Object.fromEntries(fields.map((field) => [field, clone[field]])) as Pick<Project, K>
  }

  projectsNamed(name: string): Project[] {
    const wanted = name.trim().toLowerCase()
    return this.list().filter((project) => project.name.trim().toLowerCase() === wanted)
  }

  knownFields(): Record<string, ProjectFieldMeta> {
    return this.ports.knownFields?.() ?? { ...KNOWN_PROJECT_FIELDS }
  }

  async create(params: ProjectCreateParams): Promise<Project> {
    this.assertReady()
    this.assertPublicParams(params)
    return await this.enqueue(() => this.insertProject(params, this.ports.id()))
  }

  /**
   * Idempotent create-or-reconcile used by both user projects and hidden carrier projects.
   * This is the trusted internal entry: `settings` seeds new carrier rows only and never replaces
   * settings on an existing project.
   */
  async ensureProject(params: EnsureProjectParams): Promise<Project> {
    this.assertReady()
    return await this.enqueue(async () => {
      const existing = await this.repository.findById(params.id)
      if (!existing) return await this.insertProject(params, params.id, params.createdAt, false)
      const result = await this.applyUpdate(
        existing,
        { ...(params.name !== undefined ? { name: params.name } : {}), path: params.path },
        false
      )
      if (!result.success) throw new Error(`Project not found: ${params.id}`)
      return result.project!
    })
  }

  async update(id: string, params: ProjectUpdateParams): Promise<ProjectUpdateResult> {
    this.assertReady()
    this.assertPublicParams(params)
    return await this.enqueue(async () => {
      const existing = await this.repository.findById(id)
      if (!existing) return { success: false, changed: false }
      return await this.applyUpdate(existing, params, true)
    })
  }

  /** Apply the same update rule as one atomic batch and emit only one event after all changes. */
  async updateMany(
    updates: ReadonlyArray<{ id: string; params: ProjectUpdateParams }>
  ): Promise<void> {
    this.assertReady()
    for (const { params } of updates) {
      this.assertPublicParams(params)
      if (params.path !== undefined) {
        throw new Error(
          'Batch project updates do not support path changes; update projects individually'
        )
      }
    }
    await this.enqueue(async () => {
      const prepared: PreparedUpdate[] = []
      for (const { id, params } of updates) {
        const existing = await this.repository.findById(id)
        if (!existing) throw new Error(`Project not found: ${id}`)
        const next = await this.computeUpdate(existing, params)
        if (next) prepared.push(next)
      }
      if (prepared.length === 0) return
      await this.commitUpdates(prepared)
    })
  }

  /**
   * Trusted internal mutation used when a host removes an extension/server. It operates on the
   * latest persisted rows inside the shared queue, removing only the requested selection entries
   * (including opt-outs) and preserving every other setting and concurrent selection.
   */
  async removeEnabledTools(entries: readonly string[]): Promise<void> {
    this.assertReady()
    if (entries.length === 0) return
    const wanted = new Set(entries)
    await this.enqueue(async () => {
      const projects = await this.repository.findAll()
      const updatedAt = this.ports.now()
      const prepared: PreparedUpdate[] = []
      for (const existing of projects) {
        const tools = existing.settings?.enabledTools
        if (!Array.isArray(tools)) continue
        const nextTools = tools.filter((name) => !wanted.has(name))
        if (nextTools.length === tools.length) continue
        const settings: ProjectSettings = {
          ...(JSON.parse(JSON.stringify(existing.settings ?? {})) as ProjectSettings),
          enabledTools: nextTools
        }
        prepared.push({
          existing,
          fields: { settings },
          updatedAt
        })
      }
      if (prepared.length === 0) return
      await this.commitUpdates(prepared)
    })
  }

  /**
   * Delete member roots after their lifecycle cleanup has completed, then delete the project row.
   * Runtime/filesystem work deliberately happens outside the SQL transaction. New members that
   * appear during cleanup are re-listed and cleaned via the lifecycle; if the final atomic store
   * boundary still sees members, the project stays for retry with no success event.
   */
  async delete(id: string): Promise<void> {
    this.assertReady()
    await this.enqueue(async () => {
      const existing = await this.repository.findById(id)
      if (!existing) return
      this.deletingProjects.add(id)
      try {
        // Wait for any membership write admitted before deletion started, then all conflicting
        // writes are rejected until the deletion outcome is settled.
        await this.waitForMembershipDrain(id)
        const scope = { projectId: id }
        for (let round = 0; round < MAX_DELETE_ROUNDS; round++) {
          const members = await this.ports.sessions.listMembers(id)
          if (members.length === 0) break
          const ids = new Set(members.map((session) => session.id))
          const roots = members.filter((session) => !session.parentId || !ids.has(session.parentId))
          if (roots.length === 0) throw new Error(`Project member cycle detected: ${id}`)
          for (const root of roots) {
            await this.ports.sessions.deleteSession(root.id, scope)
          }
        }
        const remaining = await this.ports.sessions.listMembers(id)
        if (remaining.length > 0) throw new ProjectHasMembersError(id)

        // Settle bot snapshots to the committed project path before the row disappears so deletion
        // can never make a bot fall back to an uncommitted/rejected path.
        await this.ports.updateBotWorkingDirectory?.(id, existing.path)
        const finalMembers = await this.ports.sessions.listMembers(id)
        if (finalMembers.length > 0) throw new ProjectHasMembersError(id)
        await this.repository.deleteById(id)
        await this.refresh()
        if (this.getById(id)) throw new Error(`Project could not be deleted: ${id}`)
        this.ports.publish()
      } finally {
        this.deletingProjects.delete(id)
      }
    })
  }

  private assertPublicParams(params: object): void {
    if ('settings' in params && (params as { settings?: unknown }).settings !== undefined) {
      throw new Error('Project settings cannot be set directly')
    }
  }

  private async insertProject(
    params: InternalProjectCreateParams,
    id: string,
    createdAt?: number,
    publish = true
  ): Promise<Project> {
    await this.validate(params)
    const name = params.name || this.ports.defaultNameFromPath(params.path) || params.path
    const path = this.ports.normalizePath(params.path)
    const now = this.ports.now()
    const project: Project = {
      id,
      name,
      path,
      systemPrompt: params.systemPrompt ?? '',
      settings: this.settingsForCreate(params),
      archivedAt: params.archived ? now : 0,
      createdAt: createdAt ?? now,
      updatedAt: now
    }
    await this.repository.insert(project)
    await this.refresh()
    const committed = this.getById(id)
    if (!committed) throw new Error(`Project could not be created: ${id}`)
    if (publish) this.ports.publish()
    return committed
  }

  private async applyUpdate(
    existing: Project,
    params: ProjectUpdateParams,
    publish: boolean
  ): Promise<ProjectUpdateResult> {
    const prepared = await this.computeUpdate(existing, params)
    if (!prepared) {
      // A same-path retry is not a blind no-op: if a previous failed update left the host
      // snapshot behind the committed path, syncing it now repairs the state and publishes once.
      if (params.path !== undefined) {
        const normalizedPath = this.ports.normalizePath(params.path)
        if (normalizedPath === existing.path) {
          let synced: boolean
          try {
            synced = Boolean(
              await this.ports.updateBotWorkingDirectory?.(existing.id, existing.path)
            )
          } catch (error) {
            throw new ProjectUpdateCommitError(existing.id, existing.path, error)
          }
          if (synced) {
            if (publish) this.ports.publish()
            return { success: true, changed: true, project: cloneProject(existing) }
          }
        }
      }
      return { success: true, changed: false, project: cloneProject(existing) }
    }

    await this.repository.update(existing.id, prepared.fields, prepared.updatedAt)
    if (prepared.botPath !== undefined) {
      try {
        // Keep the public snapshot on the previous committed state until the host snapshot write
        // settles, so a failing update never exposes an uncommitted path.
        await this.ports.updateBotWorkingDirectory?.(existing.id, prepared.botPath)
      } catch (error) {
        const compensated = await this.compensateRejectedUpdate(existing)
        if (compensated) throw error
        await this.refresh().catch(() => undefined)
        throw new ProjectUpdateCommitError(existing.id, prepared.botPath, error)
      }
    }
    await this.refresh()
    const project = this.getById(existing.id)
    if (!project) throw new Error(`Project not found after update: ${existing.id}`)
    if (publish) this.ports.publish()
    return { success: true, changed: true, project }
  }

  /**
   * Compute a single update without writing. Returns undefined when the update is a no-op.
   */
  private async computeUpdate(
    existing: Project,
    params: ProjectUpdateParams
  ): Promise<PreparedUpdate | undefined> {
    await this.validate(params)
    const path = params.path === undefined ? undefined : this.ports.normalizePath(params.path)
    const now = this.ports.now()
    const archivedAt =
      params.archived === undefined
        ? undefined
        : params.archived
          ? existing.archivedAt > 0
            ? existing.archivedAt
            : now
          : 0
    const settings = this.settingsForUpdate(existing.settings, params)
    const fields: ProjectUpdateFields = {
      ...(params.name !== undefined ? { name: params.name } : {}),
      ...(path !== undefined ? { path } : {}),
      ...(params.systemPrompt !== undefined ? { systemPrompt: params.systemPrompt } : {}),
      ...(settings !== undefined ? { settings } : {}),
      ...(archivedAt !== undefined ? { archivedAt } : {})
    }
    const changed =
      (fields.name !== undefined && fields.name !== existing.name) ||
      (fields.path !== undefined && fields.path !== existing.path) ||
      (fields.systemPrompt !== undefined && fields.systemPrompt !== existing.systemPrompt) ||
      (fields.settings !== undefined && !sameJson(fields.settings, existing.settings)) ||
      (fields.archivedAt !== undefined && fields.archivedAt !== existing.archivedAt)
    if (!changed) return undefined
    return {
      existing,
      fields,
      botPath: path !== undefined && path !== existing.path ? path : undefined,
      updatedAt: now
    }
  }

  private async commitUpdates(prepared: readonly PreparedUpdate[]): Promise<void> {
    const updates: ProjectRepositoryUpdate[] = prepared.map((item) => ({
      id: item.existing.id,
      fields: item.fields,
      updatedAt: item.updatedAt
    }))
    await this.writeUpdatesRaw(updates)
    await this.refresh()
    this.ports.publish()
  }

  private async writeUpdatesRaw(updates: readonly ProjectRepositoryUpdate[]): Promise<void> {
    if (updates.length === 0) return
    try {
      if (this.repository.updateMany) {
        await this.repository.updateMany(updates)
      } else {
        for (const update of updates) {
          await this.repository.update(update.id, update.fields, update.updatedAt)
        }
      }
    } catch (error) {
      try {
        await this.refresh()
      } catch {
        // Keep the primary persistence error.
      }
      throw error
    }
  }

  private async compensateRejectedUpdate(existing: Project): Promise<boolean> {
    try {
      await this.repository.update(
        existing.id,
        {
          name: existing.name,
          path: existing.path,
          systemPrompt: existing.systemPrompt,
          settings: existing.settings,
          archivedAt: existing.archivedAt
        },
        existing.updatedAt
      )
    } catch {
      return false
    }
    await this.refresh().catch(() => undefined)
    return true
  }

  private async validate(params: ProjectUpdateParams | InternalProjectCreateParams): Promise<void> {
    const defaultAgent =
      params.defaultAgent !== undefined
        ? params.defaultAgent
        : 'settings' in params
          ? params.settings?.defaultAgent
          : undefined
    if (defaultAgent !== undefined && defaultAgent !== null) {
      await this.ports.validateDefaultAgent?.(defaultAgent)
    }
    await this.ports.validateFields?.(params)
  }

  private settingsForCreate(params: InternalProjectCreateParams): ProjectSettings {
    const settings: ProjectSettings = JSON.parse(JSON.stringify(params.settings ?? {}))
    if (params.defaultAgent !== undefined) {
      if (params.defaultAgent === null) delete settings.defaultAgent
      else settings.defaultAgent = params.defaultAgent
    }
    if (params.enabledTools) {
      settings.enabledTools = this.ports.normalizeEnabledTools?.(params.enabledTools) ?? [
        ...params.enabledTools
      ]
    } else if (settings.enabledTools !== undefined) {
      settings.enabledTools = this.ports.normalizeEnabledTools?.(settings.enabledTools) ?? [
        ...settings.enabledTools
      ]
    }
    if (params.knowledgeBases) settings.knowledgeBases = [...params.knowledgeBases]
    if (params.tool) settings.tool = JSON.parse(JSON.stringify(params.tool))
    return settings
  }

  private settingsForUpdate(
    current: ProjectSettings,
    params: ProjectUpdateParams
  ): ProjectSettings | undefined {
    if (
      params.defaultAgent === undefined &&
      params.enabledTools === undefined &&
      params.knowledgeBases === undefined &&
      params.tool === undefined
    ) {
      return undefined
    }
    const settings: ProjectSettings = JSON.parse(JSON.stringify(current || {}))
    if (params.enabledTools !== undefined) {
      settings.enabledTools = this.ports.normalizeEnabledTools?.(params.enabledTools) ?? [
        ...params.enabledTools
      ]
    }
    if (params.knowledgeBases !== undefined) settings.knowledgeBases = [...params.knowledgeBases]
    if (params.tool !== undefined) {
      settings.tool = {
        ...(settings.tool || {}),
        ...JSON.parse(JSON.stringify(params.tool))
      }
    }
    if (params.defaultAgent !== undefined) {
      if (params.defaultAgent === null) delete settings.defaultAgent
      else settings.defaultAgent = params.defaultAgent
    }
    return settings
  }
}

export type { ProjectSessionRef }
