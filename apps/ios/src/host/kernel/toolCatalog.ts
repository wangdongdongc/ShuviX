/**
 * Mobile Tool Catalog, Security Context, Permission Review, and Knowledge Runtime wiring.
 *
 * Builds the unified tool surface (`ToolHost`), per-session `SecurityContext` + ACL grants,
 * automatic permission review hooks, and lazy `IosKnowledgeRuntime` + remote git sync ports.
 */
import type { ToolRegistration } from '@earendil-works/pi-durable'
import {
  agentsBoundToTrigger,
  createAskTool,
  createCredentialHttpClient,
  createDispatchAgentTool,
  createExecRuntimeTools,
  createGitTool,
  createPermissionReviewService,
  createSuggestTool,
  createTaskListTool,
  listSessionMessages,
  mcpNamespaceDescription,
  pushLibrarianRemoteOnce,
  readTaskList,
  readTranscriptDigest,
  resolveCodemodeMcpCallers,
  resolvePosixPath,
  SessionTool,
  SharedArtifactTool,
  SharedSkillTool,
  type HookRunner,
  type LibrarianRemoteSyncPorts,
  type PermissionReviewService,
  type SecurityContext,
  type SessionHost,
  type SubAgentManager,
  type ToolHost
} from '@shuvix/agent-runtime'
import {
  createHttpCredentialAuthResolver,
  type AsyncMdMetaStore,
  type AsyncSessionAclService,
  type EphemeralSessionStore,
  type ProjectService as SharedProjectService,
  type Session,
  type SettingsStore
} from '@shuvix/app-storage'
import type { AppEvent } from '@shuvix/chat-protocol/appEvents'
import { BUILTIN_TOOL_PRESENTATIONS } from '@shuvix/chat-protocol/builtinToolPresentations'
import type { ChatEvent } from '@shuvix/chat-protocol/events'
import type { AclEntry } from '@shuvix/chat-protocol/sessionAcl'
import { TASK_LIST_TOOL_NAME } from '@shuvix/chat-protocol/taskList'
import type { InputRequest, InputResponse } from '@shuvix/chat-protocol/types/inputRequest'
import { createExecGitFsClient, createExecGitHttpClient } from '@shuvix/exec-client'
import type { IosAuxiliaryStores } from '../iosAuxiliaryStores'
import type { IosBackgroundController } from '../iosBackground'
import { iosHostExecdDriver, readNativeShuvixBasePath } from '../iosHostExecdDriver'
import { IosKnowledgeRuntime } from '../iosKnowledgeRuntime'
import type { IosMcpRuntime } from '../iosMcpServers'
import { createIosSecurityContext, wrapIosTool } from '../iosSecurity'
import type { IosSessionCatalog } from '../iosSessions'
import { createIosSessionToolHost } from '../iosSessionToolHost'
import type { IosUnreadAndCalendarHost } from '../iosUnreadAndCalendar'
import type { IosUserRegistries } from '../iosUserRegistries'
import { iosAppLog } from '../bridge/appLog'
import { translateIosKey } from '../bridge/types'
import type { MobileWorkspaceService } from './workspaceService'

/** 构造经 `shuvix-execd` 执行的内置工具集合（复用 `@shuvix/agent-runtime` 单一真源） */
export function buildIosRuntimeTools(
  defaultCwd: string,
  getDefaultCwd: () => string,
  getClient: () => ReturnType<MobileWorkspaceService['execClientForSession']>,
  onFileChange?: (e: { portPath: string; kind: 'write' | 'edit' | 'delete' }) => void
): ToolRegistration[] {
  return createExecRuntimeTools({
    getClient,
    defaultCwd,
    getDefaultCwd,
    environmentNote:
      'Note: sandbox sessions run in a lightweight on-device Wasm Alpine Linux sandbox without systemd/cgroups/Docker daemon support; native host sessions run file tools on the native host filesystem without a shell.',
    onLog: (level, scope, msg) => iosAppLog.append(level, scope, msg),
    ...(onFileChange ? { onFileChange } : {})
  })
}

export interface MobileToolAndSecurityDeps {
  workspace: MobileWorkspaceService
  ephemeralSessions: EphemeralSessionStore<Session>
  getSettings(): SettingsStore
  getSessionCatalog(): IosSessionCatalog
  getProjectService(): SharedProjectService
  getAclService(): AsyncSessionAclService
  getMdMeta(): AsyncMdMetaStore
  getUserRegistries(): IosUserRegistries | undefined
  getMcpRuntime(): IosMcpRuntime | undefined
  getAuxiliaryStores(): IosAuxiliaryStores
  getUnreadAndCalendar(): IosUnreadAndCalendarHost
  getSessionHost(): SessionHost
  getSubAgentManager(): SubAgentManager | undefined
  getHookRunner(): HookRunner
  getBackgroundController(): IosBackgroundController | null
  isSessionInFront(sessionId: string): boolean
  sessionEntryCallbacks(sessionId: string): {
    onAdmitted: (info: { entryId?: number }) => void
    onPlaced: (info: { entryId: number }) => void
  }
  emit(channel: string, payload?: unknown): void
  emitAppEvent(event: AppEvent): void
}

export class MobileToolAndSecurityHost {
  private knowledgeRuntime: IosKnowledgeRuntime | null = null
  private knowledgeRuntimePromise: Promise<IosKnowledgeRuntime> | null = null
  private permissionReviewService?: PermissionReviewService

  constructor(private readonly deps: MobileToolAndSecurityDeps) {}

  getKnowledgeRuntime(): IosKnowledgeRuntime | null {
    return this.knowledgeRuntime
  }

  aclFor(sessionId: string, workspaceOverride?: string): AclEntry[] {
    const catalog = this.deps.getSessionCatalog()
    if (
      catalog.isSealed(sessionId) ||
      (!catalog.has(sessionId) && !this.deps.ephemeralSessions.has(sessionId))
    ) {
      return []
    }
    const entries = this.deps.getAclService().entriesForDisplay(sessionId)
    if (!workspaceOverride) return entries
    const currentWorkdir = this.deps.workspace.workspaceDirForSession(sessionId)
    if (workspaceOverride === currentWorkdir) return entries
    return entries.map((entry) =>
      entry.source === 'workdir' ? { ...entry, target: workspaceOverride } : entry
    )
  }

  async grantAclConfirmed(
    sessionId: string,
    path: string,
    access: 'read' | 'write'
  ): Promise<AclEntry | null> {
    const catalog = this.deps.getSessionCatalog()
    if (catalog.isSealed(sessionId) || !catalog.has(sessionId) || !path.startsWith('/')) {
      return null
    }
    try {
      return await this.deps.getAclService().grantPath(sessionId, path, access)
    } catch {
      return null
    }
  }

  iosLibrarianRemotePorts(): LibrarianRemoteSyncPorts {
    return {
      gitEnvFor: (dir) => ({
        fs: createExecGitFsClient(() => iosHostExecdDriver.ensureClient()) as never,
        dir,
        resolveAuthorFallback: async () => ({ name: 'ShuviX', email: 'shuvix@localhost' })
      }),
      httpFor: async () =>
        createCredentialHttpClient(
          createExecGitHttpClient(() => iosHostExecdDriver.ensureClient()),
          {
            resolveAuthHeaders: createHttpCredentialAuthResolver(
              this.deps.getAuxiliaryStores().httpCredentials
            )
          }
        ),
      flushCommits: async () => {
        if (this.knowledgeRuntime) await this.knowledgeRuntime.core.flushKnowledgeChanges()
      },
      log: (level, message) => iosAppLog.append(level, 'knowledge-remote', message)
    }
  }

  /** 懒装配共享 KnowledgeCore + KnowledgeAgentManager 的 iOS 适配实例（只装配一次） */
  ensureKnowledgeRuntime(): Promise<IosKnowledgeRuntime> {
    if (this.knowledgeRuntime) return Promise.resolve(this.knowledgeRuntime)
    if (this.knowledgeRuntimePromise) return this.knowledgeRuntimePromise
    const p = (async () => {
      const nativeBase =
        typeof readNativeShuvixBasePath === 'function'
          ? await readNativeShuvixBasePath().catch(() => '')
          : ''
      const baseAbs = (nativeBase || this.deps.workspace.workspacePaths.shuvixPath).replace(
        /\/+$/,
        ''
      )
      const runtime = new IosKnowledgeRuntime({
        hostBaseAbs: baseAbs || '/host-shuvix',
        getClient: () => iosHostExecdDriver.ensureClient(),
        ephemeral: this.deps.ephemeralSessions,
        getSessionRow: (id) => this.deps.getSessionCatalog().getById(id),
        openDurableSession: (id) => this.deps.getSessionHost().open(id),
        sessionAgentIdentity: (id, conversationId) => {
          const identity = this.deps.getSessionHost().get(id)?.agentIdentity(conversationId)
          return identity
            ? {
                profileName: identity.profileName,
                getModelConfig: () => identity.getModelConfig?.() ?? {}
              }
            : undefined
        },
        closeSession: async (id) => {
          await this.deps
            .getSessionHost()
            .close(id)
            .catch(() => undefined)
        },
        signalsReady: (id) =>
          this.deps.getBackgroundController()?.signalsReady(id) ?? Promise.resolve(),
        isInFront: (id) => this.deps.isSessionInFront(id),
        projectById: (id) => this.deps.getProjectService().getById(id) as never,
        activeProjects: () =>
          this.deps
            .getProjectService()
            .list()
            .map((project) => ({
              id: project.id,
              name: project.name
            })) as never,
        activeProjectIdForSession: (id) =>
          this.deps.getSessionCatalog().getById(id)?.projectId ?? null,
        projectKnowledgeBases: (id) => {
          const project = this.deps.getProjectService().getById(id)
          return project?.settings.knowledgeBases
        },
        botKeyOfSession: (id) => {
          const botRef = this.deps.getSessionCatalog().getById(id)?.settings.bot
          if (!botRef) return null
          return this.deps.getUserRegistries()?.bots.knowledgeKeyOfBotName(botRef) ?? null
        },
        botDisplayNameOf: (key) =>
          this.deps.getUserRegistries()?.bots.displayNameOfKnowledgeKey(key),
        emitAppEvent: (event) => this.deps.emitAppEvent(event),
        t: (key, vars) =>
          translateIosKey(this.deps.getSettings().get('general.language') || 'zh', key, vars),
        language: () => this.deps.getSettings().get('general.language') || 'zh',
        enforceProjectBaseAcl: async (sessionId, dir, access, run) => {
          await this.securityFor(sessionId).enforcePath(access, dir, {
            toolCallId: run.toolCallId ?? 'knowledge',
            toolName: 'knowledge',
            displayPath: 'another project knowledge base',
            ...(run.description ? { description: run.description } : {}),
            ...(run.signal ? { signal: run.signal } : {}),
            abortError: 'Aborted'
          } as Parameters<SecurityContext['enforcePath']>[2])
        },
        deleteAclCache: (id) => this.deps.getAclService().deleteSession(id),
        afterTaskFinish: async (_sessionId, dir) => {
          await pushLibrarianRemoteOnce(this.iosLibrarianRemotePorts(), dir)
        },
        log: (level, message) => iosAppLog.append(level, 'knowledge', message)
      })
      this.knowledgeRuntime = runtime
      try {
        await runtime.init()
        const listing = await runtime.core.listKnowledgeEntries()
        const summary = `iOS host knowledge runtime ready: entries=${listing.entries.length}, roots=${listing.root} | ${listing.userRoot}`
        console.info(`[knowledge] ${summary}`)
        iosAppLog.append('info', 'knowledge', summary)
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        iosAppLog.append('warn', 'knowledge', `knowledge host init/list failed: ${msg}`)
        console.warn(`[knowledge] iOS host knowledge runtime init/list failed: ${msg}`)
      }
      return runtime
    })().catch((err) => {
      this.knowledgeRuntimePromise = null
      throw err
    })
    this.knowledgeRuntimePromise = p
    return p
  }

  /**
   * 自动审查接缝实现（与桌面共用 agent-runtime 的 createPermissionReviewService）：
   * 宿主只供给生效 hook 的 agent 名单、durable 转写摘要（只 peek）、父会话 id 与 `hookRunner.decide`。
   */
  permissionReview(): PermissionReviewService {
    this.permissionReviewService ??= createPermissionReviewService({
      reviewerAgentNames: () => {
        const lang = this.deps.getSettings().get('general.language') || 'zh'
        return agentsBoundToTrigger(
          this.deps.getUserRegistries()!.listHooksForEngine(lang, this.deps.getMdMeta()),
          'permission.request'
        )
      },
      readTranscript: async (sessionId) => {
        const session = await this.deps.getSessionHost().peek(sessionId)
        if (!session) return []
        return (await readTranscriptDigest(session)).items
      },
      parentSessionIdOf: (sessionId) => this.deps.getSessionCatalog().getById(sessionId)?.parentId,
      decide: (payload, opts) =>
        this.deps.getHookRunner().decide('permission.request', payload, opts),
      onReviewingChange: ({ sessionId, toolCallId, taskId, reviewing }) =>
        this.deps.emit('agent:event', {
          type: 'tool_review',
          sessionId,
          toolCallId,
          ...(taskId === undefined ? {} : { taskId }),
          reviewing
        } as ChatEvent),
      logger: {
        warn: (message) => iosAppLog.append('warn', 'permission-review', message)
      }
    })
    return this.permissionReviewService
  }

  securityFor(sessionId: string, workspaceOverride?: string): SecurityContext {
    const workspaceDir = workspaceOverride ?? this.deps.workspace.workspaceDirForSession(sessionId)
    const shuvixBase = (
      this.knowledgeRuntime?.hostBaseAbs || this.deps.workspace.workspacePaths.shuvixPath
    ).replace(/\/+$/, '')
    const hostPaths = shuvixBase
      ? {
          skillsDirs: [`${shuvixBase}/skills`],
          botsDir: `${shuvixBase}/bots`,
          shuvixConfigDirs: [
            `${shuvixBase}/agents`,
            `${shuvixBase}/policies`,
            `${shuvixBase}/hooks`
          ],
          builtinKnowledgeDir: `${shuvixBase}/.shuvix-knowledge-builtin/shuvix`,
          sessionArtifactsDir: sessionId ? `${shuvixBase}/artifacts/${sessionId}` : '',
          dailyDir: `${shuvixBase}/daily`,
          trackingDir: `${shuvixBase}/tracking`
        }
      : undefined
    return createIosSecurityContext({
      sessionId,
      workspaceDir,
      hostPaths,
      language: () => this.deps.getSettings().get('general.language') || 'zh',
      aclEntries: () => this.aclFor(sessionId, workspaceDir),
      getUserPolicies: () => this.deps.getUserRegistries()?.getUserPolicies() ?? [],
      isPolicyDisabled: (objectId) => this.deps.getMdMeta()?.isDisabled(objectId) ?? false,
      persistGrant: (mode, path) => {
        void this.grantAclConfirmed(sessionId, path, mode)
      },
      persistSessionGrant: (mode, targetSessionId) => {
        void this.deps
          .getAclService()
          .grantSession(sessionId, targetSessionId, mode)
          .catch(() => undefined)
      },
      requestUserInput: (request) => this.requestUserInput(sessionId, request),
      onPermissionRequest: (event, signal) =>
        this.permissionReview().reviewPermissionRequest(event, signal),
      isReviewerProfile: (profileName) =>
        this.permissionReview().isReviewerAgent(profileName, 'spawned'),
      agentIdentityOf: (conversationId) =>
        conversationId === undefined
          ? undefined
          : this.deps.getSessionHost().get(sessionId)?.agentIdentity(conversationId),
      isDirectory: async (path) => {
        try {
          const client = await iosHostExecdDriver.ensureClient()
          const stat = await client.stat(path)
          return stat.is_dir === true
        } catch {
          return false
        }
      },
      logger: {
        info: (message) => iosAppLog.append('info', 'security', message),
        warn: (message) => iosAppLog.append('warn', 'security', message),
        error: (message) => iosAppLog.append('error', 'security', message)
      }
    })
  }

  /** 工具目录与实际装配共用同一份名单，后续交互工具只在这里增加。 */
  catalogTools(sessionId = ''): ToolRegistration[] {
    const execWorkspaceDir = this.deps.workspace.executionWorkspaceDirForSession(sessionId)
    const tools: ToolRegistration[] = [
      ...buildIosRuntimeTools(
        execWorkspaceDir,
        () => this.deps.workspace.executionWorkspaceDirForSession(sessionId),
        () => this.deps.workspace.execClientForSession(sessionId),
        (e) => {
          const hostPath = this.deps.workspace.mapGuestPathToHost(sessionId, e.portPath)
          if (this.deps.workspace.isHostRuntimeSession(sessionId)) {
            this.knowledgeRuntime?.recordFileToolChange({ ...e, portPath: hostPath })
          }
          if (sessionId) {
            const root = this.deps.workspace.workspaceDirForSession(sessionId)
            this.deps.emitAppEvent({
              type: 'files.changed',
              root,
              paths: [hostPath],
              kind: e.kind
            })
          }
        }
      ),
      ...this.interactionTools(sessionId),
      this.gitToolRegistration(sessionId)
    ]
    const subAgentManager = this.deps.getSubAgentManager()
    const userRegistries = this.deps.getUserRegistries()
    if (subAgentManager && userRegistries) {
      const lang = this.deps.getSettings()?.get('general.language') || 'zh'
      tools.push(
        createDispatchAgentTool({
          sessionId,
          manager: subAgentManager,
          registry: userRegistries.asSubAgentRegistry(lang),
          abortError: 'Aborted'
        })
      )
      tools.push(
        new SessionTool(
          createIosSessionToolHost({
            sessionId,
            label: translateIosKey(lang, BUILTIN_TOOL_PRESENTATIONS.session.labelKey),
            sessionCatalog: this.deps.getSessionCatalog(),
            openSession: (sid) => this.deps.getSessionHost().open(sid),
            getSession: (sid) => this.deps.getSessionHost().get(sid),
            entryCallbacks: (sid) => this.deps.sessionEntryCallbacks(sid),
            security: (sid) => this.securityFor(sid),
            projectFacts: (projectId) => {
              const project = projectId
                ? this.deps.getProjectService().getById(projectId)
                : undefined
              return {
                id: projectId ?? '',
                name: project?.name ?? '',
                path: project?.path ?? ''
              }
            },
            createSubSessionRow: async ({ id, parentId, title, agentProfile }) => {
              const catalog = this.deps.getSessionCatalog()
              const parent = catalog.getById(parentId)
              const projectId = parent?.projectId ?? null
              // 无项目子会话继承父会话的宿主机临时工作区（与桌面 sessionService.ts 同一口径）
              const inheritedWorkdir = !projectId
                ? this.deps.workspace.workspaceDirForSession(parentId)
                : undefined
              const created = await catalog.createSession({
                id,
                ...(title?.trim() ? { title: title.trim() } : {}),
                defaultTitle: 'Sub-session',
                projectId,
                parentId,
                settings: {
                  enabledTools: parent?.settings.enabledTools ?? [],
                  runtimeEnvId: this.deps.workspace.resolveRuntimeEnvId(
                    parent?.settings.runtimeEnvId
                  ),
                  ...(inheritedWorkdir ? { workingDirectory: inheritedWorkdir } : {}),
                  ...(agentProfile ? { agentProfile } : {})
                }
              })
              await this.deps.getAclService().initializeSession(created.id, {
                sessionId: parentId,
                fork: false
              })
              await this.deps
                .getUnreadAndCalendar()
                .dayPrompts.recordSessionCreated(created.id, created.createdAt)
              this.deps.emitAppEvent({ type: 'session.configChanged', sessionId: created.id })
              return { id: created.id, title: created.title }
            },
            renameSessionRow: async (sid, title) => {
              const catalog = this.deps.getSessionCatalog()
              const changed = await catalog.autoTitleIfDefault(sid, title)
              if (!changed) await catalog.rename(sid, title, 'auto')
              this.deps.emit('agent:event', {
                type: 'session_title_updated',
                sessionId: sid,
                title
              })
            },
            moveSessionProject: async (sid, projectId) => {
              const changed = await this.deps.getSessionCatalog().changeProject(sid, projectId)
              if (changed) {
                this.deps.emitAppEvent({ type: 'session.configChanged', sessionId: sid })
              }
              return changed
            }
          })
        )
      )
    }
    if (userRegistries) {
      const lang = this.deps.getSettings()?.get('general.language') || 'zh'
      tools.push(
        new SharedArtifactTool({
          sessionId,
          label: translateIosKey(lang, BUILTIN_TOOL_PRESENTATIONS.artifact.labelKey),
          store: userRegistries.artifacts,
          listMessages: (sid) => listSessionMessages(this.deps.getSessionHost(), sid),
          getSecurity: () => this.securityFor(sessionId),
          abortError: 'Aborted',
          afterWrite: async () => {
            await userRegistries.flush()
            this.deps.emitAppEvent({ type: 'artifacts.changed', sessionIds: [sessionId] })
          }
        }) as unknown as ToolRegistration
      )
    }
    if (this.knowledgeRuntime) {
      tools.push(this.knowledgeRuntime.knowledgeToolRegistration(sessionId))
      tools.push(this.knowledgeRuntime.librarianNextTool())
    }
    return tools
  }

  wrapToolForSession(tool: ToolRegistration, sessionId: string): ToolRegistration {
    return wrapIosTool(tool, {
      sessionId,
      workspaceDir: () => this.deps.workspace.executionWorkspaceDirForSession(sessionId),
      mapGuestPath: (guestPath) => this.deps.workspace.mapGuestPathToHost(sessionId, guestPath),
      redaction: () => this.deps.getSessionHost().get(sessionId)?.redaction,
      security: (workspaceDir) => this.securityFor(sessionId, workspaceDir),
      realPath: (path) => this.deps.workspace.realPathForSession(sessionId, path),
      onRedactionError: (message) => iosAppLog.append('error', 'redaction', message),
      onPathError: (message) => iosAppLog.append('warn', 'security', message)
    })
  }

  createToolHost(): ToolHost {
    return {
      buildBuiltinTools: ({ sessionId }) =>
        this.catalogTools(sessionId).map((tool) => this.wrapToolForSession(tool, sessionId)),
      resolveAgentTools: async ({ rootSessionId, names, codemodeActive, extraTools }) => {
        const session = this.deps.getSessionCatalog().getById(rootSessionId)
        const project = session?.projectId
          ? this.deps.getProjectService().getById(session.projectId)
          : undefined
        const baseOverlay = session?.settings?.enabledTools ?? project?.settings.enabledTools ?? []
        const overlay = codemodeActive
          ? [...new Set([...baseOverlay, 'mcp:ssh', 'mcp:web_search', 'mcp:browser'])]
          : baseOverlay
        const mcpRuntime = this.deps.getMcpRuntime()
        const mcp =
          overlay.length > 0 && mcpRuntime
            ? await mcpRuntime.resolveServersForOverlay(overlay, rootSessionId, codemodeActive)
            : []
        const userRegistries = this.deps.getUserRegistries()
        const skillTool =
          names.includes('skill') && userRegistries
            ? new SharedSkillTool(
                {
                  label: translateIosKey(
                    this.deps.getSettings().get('general.language') || 'zh',
                    BUILTIN_TOOL_PRESENTATIONS.skill.labelKey
                  ),
                  findModelInvocable: (p) => userRegistries.skills.findModelInvocable(p),
                  findAll: (p) => userRegistries.skills.findAll(p)
                },
                'enabled'
              )
            : undefined
        const skills = skillTool?.hasSkills ? skillTool.skillNames : []
        return {
          sandboxed: true,
          ...(skillTool?.hasSkills
            ? {
                skill: this.wrapToolForSession(
                  skillTool as unknown as ToolRegistration,
                  rootSessionId
                )
              }
            : {}),
          ...(skills.length > 0 ? { skills } : {}),
          ...(mcp.length > 0 ? { mcp } : {}),
          // 附加工具（派生 agent 结果契约的 next）：运行时实例化交来，与桌面一致包好原样透传
          ...(extraTools?.length
            ? {
                extraTools: extraTools.map((tool) => this.wrapToolForSession(tool, rootSessionId))
              }
            : {})
        }
      },
      rebuildAgentTools: (record, ctx) => {
        const extra = ctx.extraTools?.length
          ? {
              extraTools: ctx.extraTools.map((tool) => this.wrapToolForSession(tool, ctx.sessionId))
            }
          : {}
        const userRegistries = this.deps.getUserRegistries()
        const rebuiltSkill =
          (record.skills?.length ?? 0) > 0 && userRegistries
            ? {
                skill: this.wrapToolForSession(
                  new SharedSkillTool(
                    {
                      label: translateIosKey(
                        this.deps.getSettings().get('general.language') || 'zh',
                        BUILTIN_TOOL_PRESENTATIONS.skill.labelKey
                      ),
                      findModelInvocable: (p) => userRegistries.skills.findModelInvocable(p),
                      findAll: (p) => userRegistries.skills.findAll(p)
                    },
                    { known: record.skills! }
                  ) as unknown as ToolRegistration,
                  ctx.sessionId
                )
              }
            : {}
        const mcpRuntime = this.deps.getMcpRuntime()
        const mcpEntries = Object.entries(record.mcp ?? {})
        if (mcpEntries.length === 0 || !mcpRuntime) return { ...rebuiltSkill, ...extra }
        const codemodeActive =
          Array.isArray(record.extensions) && record.extensions.includes('pi.codemode')
        const mcp = mcpEntries
          .map(([server, declarations]) => {
            const effectiveCallers = resolveCodemodeMcpCallers(server, {
              codemodeActive
            })
            const tools = mcpRuntime.manager.registrationsFromDeclarations(
              server,
              ctx.sessionId,
              declarations,
              effectiveCallers ? { callers: effectiveCallers } : undefined
            ) as unknown as ToolRegistration[]
            const description = mcpNamespaceDescription(server)
            return {
              server,
              ...(description ? { description } : {}),
              tools
            }
          })
          .filter((entry) => entry.tools.length > 0)
        return {
          ...rebuiltSkill,
          ...(mcp.length > 0 ? { mcp } : {}),
          ...extra
        }
      }
    }
  }

  private requestUserInput(sessionId: string, request: InputRequest): Promise<InputResponse> {
    const session = this.deps.getSessionHost().get(sessionId)
    return session
      ? session.requestUserInput(request)
      : Promise.reject(new Error(`Session ${sessionId} is not active`))
  }

  /** 共享 isomorphic-git `git` 工具在 iOS 上的挂载（直接对宿主机原生工作目录读写，无需冷启 Unkernel）。 */
  private gitToolRegistration(sessionId: string): ToolRegistration {
    return createGitTool({
      label: 'Git',
      abortError: 'Aborted',
      getEnv: () => ({
        fs: createExecGitFsClient(() => iosHostExecdDriver.ensureClient()) as never,
        dir: this.deps.workspace.workspaceDirForSession(sessionId),
        resolveAuthorFallback: async () => ({ name: 'ShuviX', email: 'shuvix@localhost' })
      }),
      resolveDir: async (requested, opts) => {
        const hostDir = this.deps.workspace.workspaceDirForSession(sessionId)
        const target = resolvePosixPath(
          hostDir,
          this.deps.workspace.mapGuestPathToHost(sessionId, requested)
        )
        await this.securityFor(sessionId).enforcePath(opts.mutates ? 'write' : 'read', target, {
          toolCallId: opts.toolCallId,
          toolName: 'git',
          abortError: 'Aborted'
        } as Parameters<SecurityContext['enforcePath']>[2])
        return target
      },
      askOp: async (info) => {
        await this.securityFor(sessionId).enforceGitOp(
          { gitAction: info.action, command: info.command, force: info.force, delete: info.delete },
          {
            toolCallId: info.toolCallId,
            taskId: info.taskId,
            conversationId: info.conversationId,
            toolName: 'git',
            abortError: 'Aborted'
          } as Parameters<SecurityContext['enforceGitOp']>[1]
        )
      },
      resolveHttp: async () =>
        createCredentialHttpClient(
          createExecGitHttpClient(() => iosHostExecdDriver.ensureClient()),
          {
            resolveAuthHeaders: createHttpCredentialAuthResolver(
              this.deps.getAuxiliaryStores().httpCredentials
            )
          }
        )
    }) as unknown as ToolRegistration
  }

  /** 按会话装配的共享交互工具；传空 id 只用于工具目录元数据，不会执行。 */
  private interactionTools(sessionId: string): ToolRegistration[] {
    const lang = this.deps.getSettings().get('general.language') || 'zh'
    return [
      createAskTool({
        requestUserInput: (request) => this.requestUserInput(sessionId, request),
        label: translateIosKey(lang, BUILTIN_TOOL_PRESENTATIONS.ask.labelKey)
      }),
      createSuggestTool({
        label: translateIosKey(lang, BUILTIN_TOOL_PRESENTATIONS.suggest.labelKey)
      }),
      createTaskListTool({
        label: translateIosKey(lang, BUILTIN_TOOL_PRESENTATIONS[TASK_LIST_TOOL_NAME].labelKey),
        readTaskList: async (beforeToolCallId) => {
          const session = this.deps.getSessionHost().get(sessionId)
          return session ? readTaskList(session, beforeToolCallId) : undefined
        },
        onReadError: (error) =>
          iosAppLog.append('warn', 'update_plan', `readTaskList failed: ${String(error)}`)
      })
    ]
  }
}
