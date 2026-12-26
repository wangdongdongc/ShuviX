/**
 * Mobile session lifecycle, deletion/recovery, fork, notebook openers, and hook triggers.
 *
 * Groups all session-row / note-carrier / project-member lifecycle orchestration away from
 * transport and runtime wiring.
 */
import {
  forkSessionCore,
  listSessionMessages,
  type AgentConfig,
  type HookRunner,
  type SessionHost,
  type TaskRegistry,
  type ViewServer
} from '@shuvix/agent-runtime'
import {
  isSessionInDeletionScope,
  pendingDeletionFromPlan,
  type AsyncFileLibraryStore,
  type AsyncSessionAclService,
  type EphemeralSessionStore,
  type PendingSessionDeletion,
  type ProjectHostPorts,
  type Session,
  type SessionDeletionPlan,
  type SessionSettings,
  type SettingsStore
} from '@shuvix/app-storage'
import type { AppEvent } from '@shuvix/chat-protocol/appEvents'
import { boundBotOf, workProjectOf } from '@shuvix/chat-protocol/botSession'
import { REGISTRY_NOTE_PROJECT_IDS } from '@shuvix/chat-protocol/registryNotes'
import type { SessionForkParams, SessionForkResult } from '@shuvix/chat-protocol/sessionFork'
import {
  isSafeWorkspaceId,
  tempWorkspaceOwnerOf,
  tempWorkspacePathOf
} from '@shuvix/chat-protocol/sessionWorkspace'
import {
  SKILL_BUILTIN_PROJECT_ID,
  SKILL_DEFAULT_PROJECT_ID,
  skillNotebookPath
} from '@shuvix/chat-protocol/skillNotes'
import type { IosAuxiliaryStores } from '../iosAuxiliaryStores'
import { readIosBuiltinSkillMd } from '../iosBuiltinRegistries'
import { iosProjectKnownFields } from '../iosProjects'
import type { IosSessionCatalog } from '../iosSessions'
import type { createIosSessionStorage } from '../iosSessionStorage'
import type { IosUnreadAndCalendarHost } from '../iosUnreadAndCalendar'
import type { IosUserRegistries } from '../iosUserRegistries'
import { iosAppLog } from '../bridge/appLog'
import {
  builtinNoteProjectId,
  makeId,
  normalizeIosEnabledTools,
  translateIosKey,
  type IosSessionInfo
} from '../bridge/types'
import type { MobileStatePersistence } from './statePersistence'
import type { MobileWorkspaceService } from './workspaceService'

export interface MobileSessionLifecycleDeps {
  state: MobileStatePersistence
  workspace: MobileWorkspaceService
  ephemeralSessions: EphemeralSessionStore<Session>
  getSettings(): SettingsStore
  getSessionCatalog(): IosSessionCatalog
  getAclService(): AsyncSessionAclService
  getFileLibrary(): AsyncFileLibraryStore
  getAuxiliaryStores(): IosAuxiliaryStores
  getUserRegistries(): IosUserRegistries
  getUnreadAndCalendar(): IosUnreadAndCalendarHost
  getSessionHost(): SessionHost
  getSessionStorage(): ReturnType<typeof createIosSessionStorage>
  getTaskRegistry(): TaskRegistry
  getViewServer(): ViewServer
  getHookRunner(): HookRunner | undefined
  resolveAgentConfigFor(sessionId: string): AgentConfig
  emitAppEvent(event: AppEvent): void
}

export class MobileSessionLifecycle {
  private readonly registryWriteTimers = new Map<string, ReturnType<typeof setTimeout>>()
  private readonly pendingBotRenames = new Set<Promise<void>>()

  constructor(private readonly deps: MobileSessionLifecycleDeps) {}

  toSessionInfo(s: Session): IosSessionInfo {
    const runtimeEnvId = this.deps.workspace.resolveRuntimeEnvId(s.settings?.runtimeEnvId)
    const settings =
      s.settings?.runtimeEnvId === runtimeEnvId ? s.settings : { ...s.settings, runtimeEnvId }
    return {
      ...s,
      settings,
      // Project members resolve their working directory live from the project root; bot
      // workProject references and temp sessions keep their own committed snapshot.
      workingDirectory: this.deps.workspace.workspaceDirForSession(s.id)
    }
  }

  trackBotRename(task: Promise<void>): void {
    this.pendingBotRenames.add(task)
    void task.finally(() => {
      this.pendingBotRenames.delete(task)
    })
  }

  async flushBotRenames(): Promise<void> {
    if (this.pendingBotRenames.size > 0) {
      await Promise.all([...this.pendingBotRenames])
    }
  }

  pendingInputsForSession(sessionId: string): number {
    return (this.deps.getSessionHost().get(sessionId)?.pendingInputs() ?? []).length
  }

  listSessionMembers(projectId: string): Array<{ id: string; parentId: string | null }> {
    const members = this.deps.getSessionCatalog().listMembers(projectId)
    const ids = new Set(members.map((member) => member.id))
    for (const record of this.deps.state.getPendingDeletions()) {
      if (record.scopeProjectId !== projectId) continue
      const rootId = record.sessionIds.at(-1)
      if (!rootId || ids.has(rootId)) continue
      ids.add(rootId)
      members.push({ id: rootId, parentId: null })
    }
    return members
  }

  projectPorts(): ProjectHostPorts {
    return {
      id: () => makeId('proj'),
      now: Date.now,
      normalizePath: (path) => path.trim(),
      defaultNameFromPath: (path) => path.split('/').filter(Boolean).pop() || path,
      validateDefaultAgent: (value) => {
        if (value !== 'work') throw new Error(`Unsupported iOS project agent: ${value}`)
      },
      validateFields: (params) => {
        const seeded = 'settings' in params ? params.settings : undefined
        const tool = params.tool ?? seeded?.tool
        if (tool && Object.keys(tool).length > 0) {
          throw new Error('Advanced project tool settings are not supported by the iOS runtime yet')
        }
      },
      normalizeEnabledTools: (tools) => normalizeIosEnabledTools(tools),
      knownFields: iosProjectKnownFields,
      sessions: {
        listMembers: async (projectId) => this.listSessionMembers(projectId),
        deleteSession: (sessionId, scope) => this.deleteSession(sessionId, scope)
      },
      updateBotWorkingDirectory: (projectId, path) =>
        this.deps.getSessionCatalog().updateWorkProjectDirectory(projectId, path),
      publish: () => this.deps.emitAppEvent({ type: 'project.changed' })
    }
  }

  async deleteSession(id: string, scope?: { projectId: string }): Promise<void> {
    const catalog = this.deps.getSessionCatalog()
    const existingPending = this.deps.state.findPendingDeletion(id, scope)
    if (existingPending) {
      const plan: SessionDeletionPlan = {
        rootSessionId: existingPending.sessionIds.at(-1) ?? id,
        scopeProjectId: existingPending.scopeProjectId ?? null,
        sessionIds: [...existingPending.sessionIds]
      }
      await this.runPreparedDeletion(plan, existingPending)
      return
    }
    if (catalog.isSealed(id)) {
      throw new Error(`Session ${id} deletion is already in progress`)
    }
    const plan = await catalog.prepareDeletion(id, {
      scopeProjectId: scope?.projectId ?? null,
      fence: {
        seal: (nextPlan) => {
          if (nextPlan.sessionIds.some((sessionId) => catalog.isSealed(sessionId))) {
            throw new Error('Session tree deletion is already in progress')
          }
          catalog.seal(nextPlan.sessionIds)
        }
      }
    })
    if (!plan) return
    const pendingRecord = pendingDeletionFromPlan(plan, Date.now())
    try {
      await this.deps.state.recordPendingDeletion(pendingRecord)
    } catch (error) {
      this.releaseSealed(plan.sessionIds)
      throw error
    }
    try {
      await this.runPreparedDeletion(plan, pendingRecord)
    } catch (error) {
      const key = this.deps.state.pendingDeletionKey(pendingRecord)
      iosAppLog.append(
        'error',
        'session-delete',
        `pending deletion failed (${key}): ${error instanceof Error ? error.message : String(error)}`
      )
      throw error
    }
  }

  async recoverPendingDeletions(): Promise<void> {
    const catalog = this.deps.getSessionCatalog()
    for (const record of [...this.deps.state.getPendingDeletions()]) {
      catalog.seal(record.sessionIds)
    }
    for (const record of [...this.deps.state.getPendingDeletions()]) {
      try {
        const plan: SessionDeletionPlan = {
          rootSessionId: record.sessionIds.at(-1) ?? '',
          scopeProjectId: record.scopeProjectId ?? null,
          sessionIds: [...record.sessionIds]
        }
        await this.runPreparedDeletion(plan, record)
      } catch (error) {
        const key = this.deps.state.pendingDeletionKey(record)
        iosAppLog.append(
          'error',
          'session-delete',
          `pending deletion recovery failed (${key}): ${error instanceof Error ? error.message : String(error)}`
        )
      }
    }
  }

  async forkSession(params: SessionForkParams): Promise<SessionForkResult> {
    const catalog = this.deps.getSessionCatalog()
    const sessionHost = this.deps.getSessionHost()
    const sessionStorage = this.deps.getSessionStorage()
    return forkSessionCore(params, {
      findSession: (id) => catalog.getById(id),
      isEphemeral: (id) => this.deps.ephemeralSessions.has(id),
      isDurableSession: (id) => catalog.has(id) && !catalog.isSealed(id),
      peekSession: (id) => sessionHost.peek(id),
      openSession: (id) => sessionHost.open(id),
      adoptForkedAgent: (forkId) => sessionHost.adoptForkedAgent(forkId),
      copyStorage: (fromId, toId) => sessionStorage.copyStorage(fromId, toId),
      openCopiedStorage: (forkId) => sessionStorage.openStorage(forkId),
      deleteStorage: (forkId) => sessionStorage.deleteStorage(forkId),
      insertForkRow: async (source, forkId) => {
        const from = source.settings
        const lang = this.deps.getSettings().get('general.language') || 'zh'
        const settings: SessionSettings = {}
        if (from.enabledTools) settings.enabledTools = normalizeIosEnabledTools(from.enabledTools)
        if (from.knowledgeBases) settings.knowledgeBases = [...from.knowledgeBases]
        if (from.bot) settings.bot = from.bot
        const workProject = workProjectOf(from)
        if (workProject) settings.workProject = workProject
        if (from.agentProfile) settings.agentProfile = from.agentProfile
        if (from.model) settings.model = { ...from.model }
        if (from.thinkingLevel) settings.thinkingLevel = from.thinkingLevel
        settings.runtimeEnvId = this.deps.workspace.resolveRuntimeEnvId(from.runtimeEnvId)
        settings.tempDirOwner = from.tempDirOwner ?? source.id
        if (!source.projectId) {
          settings.workingDirectory = this.deps.workspace.workspaceDirForSession(source.id)
        }
        const defaultTitle = translateIosKey(lang, 'agent.defaultTitle')
        const forkTitle =
          source.title === defaultTitle
            ? source.title
            : translateIosKey(lang, 'agent.forkTitle', { title: source.title })
        const created = await catalog.createSession({
          id: forkId,
          title: forkTitle,
          defaultTitle: forkTitle,
          projectId: source.projectId,
          parentId: source.parentId,
          settings
        })
        await this.deps.getAclService().initializeSession(created.id, {
          sessionId: source.id,
          fork: true
        })
        await this.deps
          .getUnreadAndCalendar()
          .dayPrompts.recordSessionCreated(created.id, created.createdAt)
      },
      deleteForkSession: (forkId) => this.deleteSession(forkId),
      copyArtifacts: async (fromId, toId) => {
        const registries = this.deps.getUserRegistries()
        registries.artifacts.copySessionArtifacts(fromId, toId)
        await registries.flush()
      },
      copyLibraryLinks: async (fromId, toId) => {
        await this.deps.getFileLibrary().copyLinksOfTarget('session', fromId, toId)
      },
      broadcastSessionListChanged: () => this.deps.emitAppEvent({ type: 'session.listChanged' }),
      logger: {
        info: (m) => iosAppLog.append('info', 'session-fork', m),
        warn: (m) => iosAppLog.append('warn', 'session-fork', m)
      }
    })
  }

  async openOrReuseNote(
    notebookPath: string,
    title: string,
    projectId: string | null = builtinNoteProjectId(notebookPath)
  ): Promise<IosSessionInfo> {
    const fallbackTitle = title || notebookPath.split('/').pop() || 'Note'
    const session = await this.deps.getSessionCatalog().openOrReuseNote({
      id: makeId('note'),
      notebookPath,
      title: fallbackTitle,
      projectId
    })
    return this.toSessionInfo(session)
  }

  notifyRegistryNoteWritten(kind: 'agent' | 'policy' | 'hook' | 'tracking' | 'daily'): void {
    const type = `${kind}.changed` as
      | 'agent.changed'
      | 'policy.changed'
      | 'hook.changed'
      | 'tracking.changed'
      | 'daily.changed'
    const existing = this.registryWriteTimers.get(type)
    if (existing) clearTimeout(existing)
    this.registryWriteTimers.set(
      type,
      setTimeout(() => {
        this.registryWriteTimers.delete(type)
        this.deps.emitAppEvent({ type })
      }, 300)
    )
  }

  async openUserRegistryNote(
    kind: 'agent' | 'policy' | 'hook' | 'bot',
    fileName: string,
    title?: string
  ): Promise<IosSessionInfo> {
    const dir =
      kind === 'agent'
        ? 'agents'
        : kind === 'policy'
          ? 'policies'
          : kind === 'hook'
            ? 'hooks'
            : 'bots'
    const valid =
      /^[^/\\]+\.md$/i.test(fileName) &&
      !fileName.startsWith('.') &&
      this.deps.getUserRegistries().fs.isFile(`${dir}/${fileName}`)
    if (!valid) throw new Error(`Invalid ${kind} file: ${fileName}`)
    return await this.openOrReuseNote(
      fileName,
      title?.trim() || fileName.slice(0, -3),
      REGISTRY_NOTE_PROJECT_IDS[kind]
    )
  }

  async openBuiltinRegistryNote(
    kind: 'agentBuiltin' | 'policyBuiltin' | 'hookBuiltin',
    fileName: string,
    title?: string
  ): Promise<IosSessionInfo> {
    const valid = /^[^/\\]+\.md$/i.test(fileName) && !fileName.startsWith('.')
    if (!valid) throw new Error(`Invalid ${kind} file: ${fileName}`)
    return await this.openOrReuseNote(
      fileName,
      title?.trim() || fileName.slice(0, -3),
      REGISTRY_NOTE_PROJECT_IDS[kind]
    )
  }

  async openSkillNote(name: string, title?: string): Promise<IosSessionInfo> {
    const registries = this.deps.getUserRegistries()
    const skill = registries.skills.findByName(name)
    if (!skill) throw new Error(`Skill "${name}" not found`)
    const dirEntry = registries.fs.basename(skill.basePath)
    const notebookPath = skillNotebookPath(dirEntry)
    if (skill.source === 'builtin') {
      const lang = this.deps.getSettings().get('general.language') || 'zh'
      if (readIosBuiltinSkillMd(dirEntry, lang) === null) {
        throw new Error(`Skill file not found: ${notebookPath}`)
      }
      return await this.openOrReuseNote(
        notebookPath,
        title?.trim() || dirEntry,
        SKILL_BUILTIN_PROJECT_ID
      )
    }
    if (skill.source === 'default') {
      if (!registries.fs.isFile(`skills/${notebookPath}`)) {
        throw new Error(`Skill file not found: ${notebookPath}`)
      }
      return await this.openOrReuseNote(
        notebookPath,
        title?.trim() || dirEntry,
        SKILL_DEFAULT_PROJECT_ID
      )
    }
    throw new Error(`Skill "${name}" has no notebook carrier`)
  }

  botSessionIds(name: string): string[] {
    return this.deps
      .getSessionCatalog()
      .list()
      .filter((s) => !s.parentId && boundBotOf(s.settings) === name)
      .map((s) => s.id)
  }

  botNameHeld(name: string): boolean {
    const bots = this.deps.getUserRegistries().bots
    return !!bots.get(name) || bots.listArchived().some((b) => b.name === name)
  }

  sessionEntryCallbacks(sessionId: string): {
    onAdmitted: (info: { entryId?: number }) => void
    onPlaced: (info: { entryId: number }) => void
  } {
    let recorded = false
    const record = (entryId?: number): void => {
      if (recorded || entryId === undefined) return
      recorded = true
      void this.deps
        .getUnreadAndCalendar()
        .dayPrompts.recordUserEntry(sessionId, entryId, Date.now(), 'local')
        .catch((error) => {
          iosAppLog.append(
            'warn',
            'session-activity',
            `day prompt / lastActiveAt update failed session=${sessionId}: ${error instanceof Error ? error.message : String(error)}`
          )
        })
    }
    return {
      onAdmitted: (info) => record(info.entryId),
      onPlaced: (info) => record(info.entryId)
    }
  }

  firePromptAcceptedHook(sessionId: string, promptText: string): void {
    const row = this.deps.getSessionCatalog().getById(sessionId)
    if (!row || row.settings.notebookPath) return
    const profileName = this.deps.resolveAgentConfigFor(sessionId).profile.name
    this.deps.getHookRunner()?.fire('session.prompt-accepted', {
      sessionId,
      profileName,
      title: row.title,
      isDefaultTitle: row.title === 'New Chat' || row.title === '新对话',
      promptText,
      origin: 'local'
    })
  }

  async fireTurnCompletedHook(sessionId: string): Promise<void> {
    const row = this.deps.getSessionCatalog().getById(sessionId)
    if (!row || row.settings.notebookPath) return
    const profileName = this.deps.resolveAgentConfigFor(sessionId).profile.name
    const msgs = await listSessionMessages(this.deps.getSessionHost(), sessionId).catch(() => [])
    const textMsgs = msgs.filter(
      (m) =>
        (m.role === 'user' || m.role === 'assistant') &&
        typeof m.content === 'string' &&
        m.content.trim().length > 0
    )
    const turnCount = textMsgs.filter((m) => m.role === 'user').length
    const recentText = textMsgs
      .slice(-6)
      .map((m) => `${m.role === 'user' ? 'User' : 'Assistant'}: ${String(m.content).trim()}`)
      .join('\n')
      .slice(-1000)
    this.deps.getHookRunner()?.fire('session.turn-completed', {
      sessionId,
      profileName,
      title: row.title,
      isDefaultTitle: row.title === 'New Chat' || row.title === '新对话',
      turnCount,
      textMessageCount: textMsgs.length,
      titleAutoGenerated: row.settings.titleOrigin === 'auto',
      recentText
    })
  }

  disposeTimers(): void {
    for (const timer of this.registryWriteTimers.values()) {
      clearTimeout(timer)
    }
    this.registryWriteTimers.clear()
  }

  private releaseSealed(ids: readonly string[]): void {
    const keep = new Set<string>()
    for (const record of this.deps.state.getPendingDeletions()) {
      for (const sid of record.sessionIds) keep.add(sid)
    }
    this.deps.getSessionCatalog().unseal(ids.filter((sid) => !keep.has(sid)))
  }

  private async runPreparedDeletion(
    plan: SessionDeletionPlan,
    record: PendingSessionDeletion
  ): Promise<void> {
    const catalog = this.deps.getSessionCatalog()
    const tempBase = this.deps.workspace.workspacePaths.tempWorkspacesPath
    const eligibleIds = plan.sessionIds.filter((sessionId) => {
      const row = catalog.getById(sessionId)
      if (!row) return true
      return isSessionInDeletionScope(row, record.scopeProjectId ?? null)
    })
    // 删行之前记下待清理的宿主机临时工作区候选（会话自身 + 借用的 fork/父会话临时目录）
    const tempWorkspaceCandidates = new Map<string, string>()
    for (const sessionId of eligibleIds) {
      if (isSafeWorkspaceId(sessionId)) {
        tempWorkspaceCandidates.set(sessionId, tempWorkspacePathOf(tempBase, sessionId))
      }
      const borrowed = catalog.getById(sessionId)?.settings.workingDirectory
      const owner = tempWorkspaceOwnerOf(borrowed, tempBase)
      if (borrowed && owner && !tempWorkspaceCandidates.has(owner)) {
        tempWorkspaceCandidates.set(owner, borrowed)
      }
    }
    const hookRunner = this.deps.getHookRunner()
    const taskRegistry = this.deps.getTaskRegistry()
    const viewServer = this.deps.getViewServer()
    const sessionHost = this.deps.getSessionHost()
    const aclService = this.deps.getAclService()
    const userRegistries = this.deps.getUserRegistries()
    const fileLibrary = this.deps.getFileLibrary()
    const auxiliaryStores = this.deps.getAuxiliaryStores()
    const unreadAndCalendar = this.deps.getUnreadAndCalendar()
    for (const sessionId of eligibleIds) {
      hookRunner?.abortSession(sessionId)
      taskRegistry.killBySession(sessionId)
      await viewServer.deleteSession(sessionId)
      await sessionHost.delete(sessionId)
      await aclService?.deleteSession(sessionId)
      userRegistries?.artifacts.deleteSessionArtifacts(sessionId)
      await fileLibrary?.deleteLinksOfTarget('session', sessionId).catch(() => undefined)
      await auxiliaryStores?.httpLogs.deleteBySessionId(sessionId).catch(() => undefined)
      await unreadAndCalendar?.unread.forgetSession(sessionId)
      await unreadAndCalendar?.dayPrompts.forgetSession(sessionId)
    }
    await catalog.deletePreparedDeletion(plan)
    await userRegistries?.flush().catch(() => undefined)
    await this.deps.state.finalizeDeletedSessionState(eligibleIds, record)
    this.releaseSealed(record.sessionIds)
    for (const [owner, dir] of tempWorkspaceCandidates) {
      await this.deps.workspace.removeTempWorkspaceIfUnused(dir, owner)
    }
  }
}
