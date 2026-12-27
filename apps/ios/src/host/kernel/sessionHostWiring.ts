/**
 * Mobile runtime kernel wiring: Model/AgentConfig resolution, `SessionHost` wrapping,
 * and shared orchestrator factories (`SubAgentManager`, `GoalCore`, `HookRunner`, `ViewServer`,
 * `IosBackgroundController`, `McpCrudCore`, `SuggestionAcceptCore`, `ConfigShareCore`, `WebSearchApiCore`).
 */
import { Capacitor } from '@capacitor/core'
import {
  ConfigShareCore,
  createCodemodeHostConfig,
  createHookRunner,
  createSessionHost,
  createSubAgentManager,
  createTaskRegistry,
  createViewServer,
  egressDecisionOf,
  GoalCore,
  installLibrarianRemoteSync,
  KNOWLEDGE_WRITER_PROFILE_NAME,
  listSessionMessages,
  McpCrudCore,
  piProviderIdOf,
  renderEnvironment,
  renderKnowledgeGuide,
  resolveHookRunModel,
  SuggestionAcceptCore,
  toInProcessAgentType,
  WebSearchApiCore,
  type AgentConfig,
  type DurableSession,
  type HookRunner,
  type ModelCatalog,
  type ModelRegistry,
  type RedactionHost,
  type SessionHost,
  type SubAgentManager,
  type SyncSession,
  type SyncSessionClosedReason,
  type TaskRegistry,
  type ViewServer
} from '@shuvix/agent-runtime'
import {
  ephemeralStorageView,
  resolveDefaultModelSelection,
  type AsyncMdMetaStore,
  type AsyncSessionAclService,
  type EphemeralSessionStore,
  type ProjectService as SharedProjectService,
  type ProviderService as SharedProviderService,
  type Session,
  type SettingsStore
} from '@shuvix/app-storage'
import type { AppEvent } from '@shuvix/chat-protocol/appEvents'
import type { ChatEvent } from '@shuvix/chat-protocol/events'
import {
  notificationSettingKey,
  type AgentNotificationKind
} from '@shuvix/chat-protocol/notification'
import type { AvailableModel, ModelCapabilities } from '@shuvix/chat-protocol/types/provider'
import type { ThinkingLevel } from '@shuvix/chat-protocol/types/thinking'
import {
  SEARCH_ENGINES,
  SEARCH_ENGINE_SETTING,
  searchEngineOf
} from '../../../../desktop/src/shared/browserSearchEngines'
import { getIosCodemodeSandbox } from '../../runtime/iosCodemodeSandbox'
import type { IosAuxiliaryStores } from '../iosAuxiliaryStores'
import { createNoopBackgroundNativePort, IosBackgroundController } from '../iosBackground'
import { createIosBackgroundNativePort } from '../iosBackgroundNative'
import { resolveIosBuiltinAgentProfile } from '../iosBuiltinRegistries'
import type { IosMcpRuntime } from '../iosMcpServers'
import type { IosSessionCatalog } from '../iosSessions'
import type { createIosSessionStorage } from '../iosSessionStorage'
import type { IosUnreadAndCalendarHost } from '../iosUnreadAndCalendar'
import type { IosUserRegistries } from '../iosUserRegistries'
import { iosAppLog } from '../bridge/appLog'
import { IOS_APP_VERSION, localDate, makeId, translateIosKey } from '../bridge/types'
import type { MobileSessionLifecycle } from './sessionLifecycle'
import type { MobileToolAndSecurityHost } from './toolCatalog'
import type { MobileWorkspaceService } from './workspaceService'

export interface MobileModelResolver {
  resolveDefaultModel(): { provider: string; model: string }
  capabilitiesOf(providerId: string, modelId: string): ModelCapabilities
  policyProviderName(piProviderId: string): string
  listAvailableModels(): AvailableModel[]
  resolveAgentConfigFor(
    sessionId: string,
    override?: { enabledTools?: readonly string[]; provider?: string; model?: string }
  ): AgentConfig
}

export function createMobileModelResolver(deps: {
  getSettings(): SettingsStore
  getProviderService(): SharedProviderService
  getProjectService(): SharedProjectService
  getSessionCatalog(): IosSessionCatalog
  getMdMeta(): AsyncMdMetaStore
  getUserRegistries(): IosUserRegistries
  workspace: MobileWorkspaceService
  toolsAndSecurity: MobileToolAndSecurityHost
}): MobileModelResolver {
  const resolveDefaultModel = (): { provider: string; model: string } => {
    const providerService = deps.getProviderService()
    const providers = providerService.listAll()
    const models = providers.flatMap((provider) => providerService.listModels(provider.id))
    const selection = resolveDefaultModelSelection({
      configuredProvider: deps.getSettings().get('general.defaultProvider') || '',
      configuredModel: deps.getSettings().get('general.defaultModel') || '',
      providers,
      models
    })
    return { provider: selection.providerId, model: selection.modelId }
  }

  const capabilitiesOf = (providerId: string, modelId: string): ModelCapabilities => {
    const row = deps
      .getProviderService()
      .listModels(providerId)
      .find((model) => model.modelId === modelId)
    if (row?.capabilities) {
      try {
        return JSON.parse(row.capabilities) as ModelCapabilities
      } catch {
        // ignore corrupt capabilities
      }
    }
    return {}
  }

  const policyProviderName = (piProviderId: string): string => {
    for (const row of deps.getProviderService().listAll()) {
      const id = piProviderIdOf({
        id: row.id,
        name: row.name,
        isBuiltin: row.isBuiltin === 1
      })
      if (id === piProviderId) return row.isBuiltin ? (id ?? row.name) : row.name
    }
    return piProviderId
  }

  const listAvailableModels = (): AvailableModel[] =>
    deps.getProviderService().listAvailableModels() as AvailableModel[]

  const resolveAgentConfigFor = (
    sessionId: string,
    override?: { enabledTools?: readonly string[]; provider?: string; model?: string }
  ): AgentConfig => {
    const session = deps.getSessionCatalog().getById(sessionId)
    const project = session?.projectId
      ? deps.getProjectService().getById(session.projectId)
      : undefined
    const workspaceDir = deps.workspace.workspaceDirForSession(sessionId)
    const def = resolveDefaultModel()
    const provider = override?.provider ?? session?.settings.model?.provider ?? def.provider
    const modelId = override?.model ?? session?.settings.model?.modelId ?? def.model
    const thinkingLevel =
      (session?.settings.thinkingLevel as ThinkingLevel | undefined) ||
      (deps.getSettings().get('general.defaultThinkingLevel') as ThinkingLevel | undefined) ||
      'off'
    const lang = deps.getSettings().get('general.language') || 'zh'
    const librarianBinding = session?.settings.knowledgeLibrarian
    const profileName = librarianBinding
      ? KNOWLEDGE_WRITER_PROFILE_NAME
      : (session?.settings.agentProfile ??
        (session?.settings.bot ? 'bot' : undefined) ??
        (session?.settings.notebookPath ? 'notebook' : undefined) ??
        project?.settings.defaultAgent ??
        'work')
    const mdMeta = deps.getMdMeta()
    const baseProfile =
      deps.getUserRegistries().resolveAgentProfile(profileName, lang, mdMeta) ??
      resolveIosBuiltinAgentProfile(profileName, lang, mdMeta)
    const availableToolNames = new Set([
      ...deps.toolsAndSecurity.catalogTools().map((tool) => tool.name),
      'skill'
    ])
    const desiredTools = librarianBinding
      ? [...new Set([...baseProfile.tools, 'next'])]
      : baseProfile.tools
    return {
      profile: {
        ...baseProfile,
        tools: desiredTools.filter((name) => availableToolNames.has(name))
      },
      ...(provider && modelId ? { model: { provider, modelId } } : {}),
      thinkingLevel,
      cwd: librarianBinding ? session?.settings.workingDirectory || workspaceDir : workspaceDir,
      toolOverlay: librarianBinding
        ? []
        : override?.enabledTools !== undefined
          ? [...override.enabledTools]
          : (session?.settings?.enabledTools ?? project?.settings.enabledTools ?? [])
    }
  }

  return {
    resolveDefaultModel,
    capabilitiesOf,
    policyProviderName,
    listAvailableModels,
    resolveAgentConfigFor
  }
}

export interface MobileRuntimeWiringDeps {
  settings: SettingsStore
  registry: ModelRegistry
  modelCatalog: ModelCatalog
  redaction: RedactionHost
  sessionCatalog: IosSessionCatalog
  projectService: SharedProjectService
  providerService: SharedProviderService
  aclService: AsyncSessionAclService
  mdMeta: AsyncMdMetaStore
  userRegistries: IosUserRegistries
  mcpRuntime: IosMcpRuntime
  auxiliaryStores: IosAuxiliaryStores
  unreadAndCalendar: IosUnreadAndCalendarHost
  ephemeralSessions: EphemeralSessionStore<Session>
  sessionStorage: ReturnType<typeof createIosSessionStorage>
  workspace: MobileWorkspaceService
  toolsAndSecurity: MobileToolAndSecurityHost
  lifecycle: MobileSessionLifecycle
  modelResolver: MobileModelResolver
  runningSessions: Set<string>
  openedListeners: Set<(session: SyncSession) => void>
  closedListeners: Set<(sessionId: string, reason: SyncSessionClosedReason) => void>
  eventListeners: Map<string, Set<(...payload: unknown[]) => void>>
  browserSupported?: boolean
  isSessionInFront(sessionId: string): boolean
  getBackgroundController(): IosBackgroundController | null
  emit(channel: string, payload?: unknown): void
  emitAppEvent(event: AppEvent): void
}

export interface MobileRuntimeStack {
  taskRegistry: TaskRegistry
  sessionHost: SessionHost
  subAgentManager: SubAgentManager
  goalCore: GoalCore<Session>
  hookRunner: HookRunner
  viewServer: ViewServer
  backgroundController: IosBackgroundController
  mcpCrud: McpCrudCore
  suggestionAccept: SuggestionAcceptCore
  configShare: ConfigShareCore
  webSearch: WebSearchApiCore
}

function wrapMobileSessionHost(
  host: SessionHost,
  deps: Pick<
    MobileRuntimeWiringDeps,
    'sessionCatalog' | 'toolsAndSecurity' | 'getBackgroundController'
  >
): SessionHost {
  const open = host.open.bind(host)
  const peek = host.peek.bind(host)
  const get = host.get.bind(host)
  const openSessionIds = host.openSessionIds.bind(host)
  host.open = async (sessionId: string) => {
    if (deps.sessionCatalog.isSealed(sessionId)) {
      throw new Error(`Session ${sessionId} is being deleted`)
    }
    if (!deps.sessionCatalog.has(sessionId)) {
      throw new Error(`Session ${sessionId} does not exist`)
    }
    // 打开会话前确保共享 KnowledgeCore / KnowledgeAgentManager 实例在位（同步构造即可）；管理员另等手册落盘与快照预热
    if (deps.sessionCatalog.getById(sessionId)?.settings.knowledgeLibrarian) {
      await deps.toolsAndSecurity.ensureKnowledgeRuntime().then((rt) => rt.init())
    } else if (!deps.toolsAndSecurity.getKnowledgeRuntime()) {
      void deps.toolsAndSecurity.ensureKnowledgeRuntime().catch(() => undefined)
    }
    const session = await open(sessionId)
    await deps.getBackgroundController()?.signalsReady(sessionId)
    return session
  }
  host.peek = async (sessionId: string) => {
    if (!deps.sessionCatalog.has(sessionId) || deps.sessionCatalog.isSealed(sessionId)) {
      return undefined
    }
    return await peek(sessionId)
  }
  host.get = (sessionId: string) => {
    if (!deps.sessionCatalog.has(sessionId) || deps.sessionCatalog.isSealed(sessionId)) {
      return undefined
    }
    return get(sessionId)
  }
  host.openSessionIds = () =>
    openSessionIds().filter(
      (sessionId) => deps.sessionCatalog.has(sessionId) && !deps.sessionCatalog.isSealed(sessionId)
    )
  return host
}

/**
 * 装配完整的移动端运行时栈（`SessionHost` + 全部共享外层编排器）。
 * 保持单一装配顺序与双向回调契约，Android 宿主可直接复用此工厂。
 */
export function createMobileRuntimeStack(deps: MobileRuntimeWiringDeps): MobileRuntimeStack {
  let sessionHost!: SessionHost
  let subAgentManager: SubAgentManager | undefined
  let viewServer: ViewServer | undefined

  const getBg = (): IosBackgroundController | null => deps.getBackgroundController()

  const taskRegistry = createTaskRegistry({
    broadcast: (task) =>
      deps.emit('agent:event', { type: 'bg_task', sessionId: task.sessionId, task }),
    deliver: (sessionId, text) => {
      void (async () => {
        const ds = sessionHost.get(sessionId) ?? (await sessionHost.peek(sessionId))
        if (!ds) return
        await getBg()?.signalsReady(sessionId)
        if (deps.runningSessions.has(sessionId)) {
          await ds
            .steer(text, deps.lifecycle.sessionEntryCallbacks(sessionId))
            .catch(() => undefined)
        } else {
          await ds
            .submitUser(text, deps.lifecycle.sessionEntryCallbacks(sessionId))
            .catch(() => undefined)
        }
      })()
    }
  })

  const rawSessionHost = createSessionHost({
    models: deps.registry.models,
    modelCatalog: deps.modelCatalog,
    toolHost: deps.toolsAndSecurity.createToolHost(),
    codemode: createCodemodeHostConfig({
      sandbox: getIosCodemodeSandbox(),
      defaultMcpServers: ['ssh', 'web_search', 'browser']
    }),
    redaction: deps.redaction,
    redactionPolicy: (request) =>
      egressDecisionOf(
        deps.toolsAndSecurity.securityFor(request.sessionId),
        deps.modelResolver.policyProviderName(request.provider),
        request.model
      ),
    resolveAgentConfig: (sessionId): AgentConfig =>
      deps.modelResolver.resolveAgentConfigFor(sessionId),
    promptBlocks: (ctx) => {
      const rootSid = ctx.rootSessionId ?? ctx.sessionId
      const lang = deps.settings.get('general.language') || 'zh'
      return {
        environment: renderEnvironment(lang, {
          workingDirectory: deps.workspace.executionWorkspaceDirForSession(rootSid),
          shell: '/bin/sh',
          os: 'Alpine Linux (iOS on-device Wasm sandbox, zero-Node)',
          platform: 'linux',
          date: localDate(),
          language: lang === 'en' ? 'English' : '中文',
          appVersion: IOS_APP_VERSION
        })
      }
    },
    promptHost: {
      resolveProjectPrompt: (rootSessionId) => {
        const session = deps.sessionCatalog.getById(rootSessionId)
        const project = session?.projectId
          ? deps.projectService.getById(session.projectId)
          : undefined
        const text = project?.systemPrompt?.trim()
        return text ? text : null
      },
      resolveBotContext: (rootSessionId) => {
        const session = deps.sessionCatalog.getById(rootSessionId)
        const botName = session?.settings.bot
        if (!botName) return null
        return deps.userRegistries.resolveBotContext(botName)
      },
      resolveKnowledgeBases: async (rootSessionId) => {
        try {
          const rt = await deps.toolsAndSecurity.ensureKnowledgeRuntime()
          await rt.refreshDirSnapshot()
          return renderKnowledgeGuide(await rt.core.enabledBaseGuide(rootSessionId))
        } catch (err) {
          iosAppLog.append(
            'warn',
            'knowledge',
            `resolve knowledge bases guide failed: ${err instanceof Error ? err.message : String(err)}`
          )
          return ''
        }
      }
    },
    openStorage: async (sessionId) => {
      if (deps.ephemeralSessions.has(sessionId)) {
        return ephemeralStorageView(deps.ephemeralSessions, sessionId)
      }
      if (!deps.sessionCatalog.has(sessionId) || deps.sessionCatalog.isSealed(sessionId)) {
        throw new Error(`Session ${sessionId} is not available`)
      }
      return deps.sessionStorage.openStorage(sessionId)
    },
    storageExists: (sessionId) =>
      deps.ephemeralSessions.has(sessionId)
        ? true
        : deps.sessionCatalog.has(sessionId) && !deps.sessionCatalog.isSealed(sessionId)
          ? deps.sessionStorage.storageExists(sessionId)
          : false,
    deleteStorage: (sessionId) => {
      if (deps.ephemeralSessions.has(sessionId) || deps.ephemeralSessions.retired.has(sessionId)) {
        deps.ephemeralSessions.storages.delete(sessionId)
        return Promise.resolve()
      }
      return deps.sessionStorage.deleteStorage(sessionId)
    },
    isEphemeral: (sessionId) => deps.ephemeralSessions.has(sessionId),
    isPinned: (sid) =>
      taskRegistry.runningCount(sid) > 0 || (viewServer?.hasSubscribers(sid) ?? false),
    eventSink: {
      broadcast: (event: ChatEvent) => {
        deps.emit('agent:event', event)
        void deps.unreadAndCalendar.unread.observe(event)
      }
    },
    onSessionOpened: (session: DurableSession) => {
      subAgentManager?.indexSession(session)
      getBg()?.sessionOpened(session)
      for (const fn of [...deps.openedListeners]) {
        try {
          fn(session)
        } catch {
          // ignore
        }
      }
    },
    onSessionClosed: (sessionId, reason) => {
      subAgentManager?.onSessionClosed(sessionId, reason)
      getBg()?.sessionClosed(sessionId, reason)
      void deps.mcpRuntime.closeSession(sessionId)
      for (const fn of [...deps.closedListeners]) {
        try {
          fn(sessionId, reason)
        } catch {
          // ignore
        }
      }
    },
    onRunStateChange: (sid, state) => {
      if (state !== 'idle') deps.runningSessions.add(sid)
      else deps.runningSessions.delete(sid)
      getBg()?.noteRunState(sid, state)
      deps.emit('agent:event', {
        type: 'run_state_changed',
        sessionId: sid,
        state
      })
    },
    onLockChange: (sid) => {
      deps.emitAppEvent({ type: 'session.configChanged', sessionId: sid })
    },
    today: () => localDate()
  })

  sessionHost = installLibrarianRemoteSync(
    wrapMobileSessionHost(rawSessionHost, {
      sessionCatalog: deps.sessionCatalog,
      toolsAndSecurity: deps.toolsAndSecurity,
      getBackgroundController: getBg
    }),
    {
      resolveLibrarianDir: (sessionId) => {
        const row = deps.sessionCatalog.getById(sessionId)
        return row?.settings.knowledgeLibrarian
          ? deps.workspace.workspaceDirForSession(sessionId)
          : undefined
      },
      ports: deps.toolsAndSecurity.iosLibrarianRemotePorts()
    }
  )

  subAgentManager = createSubAgentManager({
    sessions: sessionHost,
    broadcast: (event) => deps.emit('agent:event', event),
    tasks: taskRegistry
  })

  const goalCore = new GoalCore<Session>({
    findSession: (id) => deps.sessionCatalog.getById(id),
    listSessions: () => deps.sessionCatalog.list(),
    isEphemeral: (id) => deps.ephemeralSessions.has(id),
    getGoalManagerOf: (id) => deps.sessionCatalog.getById(id)?.settings.goalManagerOf,
    getSessionRunStatus: (id) => {
      const ds = sessionHost.get(id)
      if (!ds) return 'idle'
      if (deps.lifecycle.pendingInputsForSession(id) > 0) return 'waiting-input'
      return deps.runningSessions.has(id) ? 'running' : 'idle'
    },
    runningSubSessionCount: (id) => taskRegistry.runningCount(id, 'sub-session'),
    getDrivenRunParentId: (id) => sessionHost.get(id)?.drivenRun?.parentId,
    forkSession: (id) => deps.lifecycle.forkSession({ sessionId: id }),
    markGoalManager: async (managerId, workerId) => {
      await deps.sessionCatalog.updateSettings(managerId, { goalManagerOf: workerId })
    },
    grantSessionWrite: async (managerId, workerId) => {
      await deps.aclService.grantSession(managerId, workerId, 'write')
    },
    ensureAgentHandle: async (managerId) => {
      const ds = await sessionHost.open(managerId)
      return {
        maskTexts: (texts) =>
          ds.redaction ? ds.redaction.maskTexts(texts) : Promise.resolve([...texts]),
        maskComposerTexts: (texts, secrets) =>
          ds.redaction
            ? ds.redaction.maskComposerTexts(texts, secrets)
            : Promise.resolve([...texts]),
        admitSteer: async (text, opts) => {
          const activity = deps.lifecycle.sessionEntryCallbacks(managerId)
          const res = await ds.steer(text, {
            ...opts,
            onAdmitted: activity.onAdmitted,
            onPlaced: activity.onPlaced
          })
          return 'error' in res && res.error ? { error: res.error } : {}
        }
      }
    },
    updateManagerTitle: async (managerId, title) => {
      await deps.sessionCatalog.rename(managerId, title, 'user')
    },
    signalsReady: (managerId) => getBg()?.signalsReady(managerId) ?? Promise.resolve(),
    deleteSession: (managerId) => deps.lifecycle.deleteSession(managerId),
    broadcastSessionListChanged: () => deps.emitAppEvent({ type: 'session.listChanged' }),
    t: (key, vars) => translateIosKey(deps.settings.get('general.language') || 'zh', key, vars),
    logger: {
      info: (m) => iosAppLog.append('info', 'goal', m),
      warn: (m) => iosAppLog.append('warn', 'goal', m)
    }
  })

  const hookRunner = createHookRunner({
    manager: subAgentManager,
    listHooks: () => {
      const lang = deps.settings.get('general.language') || 'zh'
      return deps.userRegistries.listHooksForEngine(lang, deps.mdMeta)
    },
    resolveAgentProfile: (name) => {
      const lang = deps.settings.get('general.language') || 'zh'
      const profile =
        deps.userRegistries.resolveAgentProfile(name, lang, deps.mdMeta) ??
        resolveIosBuiltinAgentProfile(name, lang, deps.mdMeta)
      return profile ? toInProcessAgentType(profile) : null
    },
    resolveRunModel: ({ sessionId }) =>
      resolveHookRunModel({
        session: sessionHost.get(sessionId),
        catalog: deps.modelCatalog,
        selection: () => {
          const row = deps.sessionCatalog.getById(sessionId)
          if (!row) return null
          const def = deps.modelResolver.resolveDefaultModel()
          const provider = row.settings.model?.provider ?? def.provider
          const modelId = row.settings.model?.modelId ?? def.model
          return {
            model: provider && modelId ? { provider, modelId } : null,
            thinkingLevel: (row.settings.thinkingLevel as ThinkingLevel | undefined) ?? 'off',
            capabilities:
              provider && modelId ? deps.modelResolver.capabilitiesOf(provider, modelId) : {}
          }
        }
      }),
    isInterrupted: ({ sessionId }) => sessionHost.get(sessionId)?.isInterrupted() === true,
    env: { host: 'ios', platform: 'ios' },
    logger: {
      info: (m) => iosAppLog.append('info', 'hook', m),
      warn: (m) => iosAppLog.append('warn', 'hook', m),
      error: (m) => iosAppLog.append('error', 'hook', m)
    }
  })

  viewServer = createViewServer({
    host: {
      get sealed() {
        return false
      },
      peek: (sid) => sessionHost.peek(sid),
      onSessionOpened: (listener) => {
        deps.openedListeners.add(listener)
        return () => deps.openedListeners.delete(listener)
      },
      onSessionClosed: (listener) => {
        deps.closedListeners.add(listener)
        return () => deps.closedListeners.delete(listener)
      }
    },
    // 派生 agent 的 AgentView 订阅（后台任务详情、子代理转写）靠它路由到根会话与对话
    resolveAgent: (agentId) => subAgentManager?.locate(agentId),
    authorize: () => true,
    logger: {
      info: (m) => iosAppLog.append('info', 'view', m),
      warn: (m) => iosAppLog.append('warn', 'view', m),
      error: (m) => iosAppLog.append('error', 'view', m)
    }
  })

  const backgroundNativePort = Capacitor.isNativePlatform()
    ? createIosBackgroundNativePort()
    : createNoopBackgroundNativePort()
  const backgroundController = new IosBackgroundController({
    native: backgroundNativePort,
    isSessionInFront: (sessionId) => deps.isSessionInFront(sessionId),
    sessionTitle: (sessionId) => {
      const title = deps.sessionCatalog.getById(sessionId)?.title
      return title && title.trim() ? title : undefined
    },
    sessionAvailable: (sessionId) =>
      !deps.ephemeralSessions.has(sessionId) &&
      deps.sessionCatalog.has(sessionId) &&
      !deps.sessionCatalog.isSealed(sessionId) &&
      !deps.sessionCatalog.getById(sessionId)?.settings.knowledgeLibrarian,
    isKeepAliveEnabled: () => deps.settings.get('ios.backgroundKeepAlive') !== 'false',
    notificationEnabled: (kind: AgentNotificationKind) =>
      deps.settings.get(notificationSettingKey(kind)) !== 'false',
    isNotifiable: (sessionId) => {
      if (deps.ephemeralSessions.has(sessionId) || deps.ephemeralSessions.retired.has(sessionId)) {
        return false
      }
      return !deps.sessionCatalog.getById(sessionId)?.settings.knowledgeLibrarian
    },
    quietRunEnd: (sessionId) => goalCore.quietRunEnd(sessionId),
    t: (key, vars) => {
      const lang = deps.settings.get('general.language') || 'zh'
      const template = translateIosKey(lang, key)
      if (!vars) return template
      return template.replace(/\{\{(\w+)\}\}/g, (whole, name: string) =>
        Object.prototype.hasOwnProperty.call(vars, name) ? String(vars[name]) : whole
      )
    },
    openSessionInUi: (sessionId) => {
      const listeners = deps.eventListeners.get('notification:open-session')
      if (!listeners || listeners.size === 0) return false
      deps.emit('notification:open-session', sessionId)
      return true
    },
    resumeIfInterrupted: async (sessionId) => {
      if (!deps.sessionCatalog.has(sessionId) || deps.sessionCatalog.isSealed(sessionId))
        return false
      const ds = await sessionHost.open(sessionId)
      if (!ds || !ds.isInterrupted()) return false
      void ds.continue().catch((error) => {
        iosAppLog.append(
          'warn',
          'background',
          `auto-resume continue failed for ${sessionId}: ${String(error)}`
        )
      })
      return true
    },
    logger: {
      info: (m) => iosAppLog.append('info', 'background', m),
      warn: (m) => iosAppLog.append('warn', 'background', m),
      error: (m) => iosAppLog.append('error', 'background', m)
    }
  })

  // 共享外层编排核心（MCP CRUD / Suggestion Accept / Config Share / Web Search）
  const mcpCrud = new McpCrudCore({
    listAll: () => deps.mcpRuntime.listInfo(),
    findById: (id) => deps.mcpRuntime.findById(id),
    findByName: (name) => deps.mcpRuntime.findByName(name),
    getStatus: (id) => deps.mcpRuntime.manager.getStatus(id),
    getError: (id) => deps.mcpRuntime.manager.getError(id),
    insert: (server) => deps.mcpRuntime.insert(server),
    update: (id, fields) => deps.mcpRuntime.update(id, fields),
    deleteById: (id) => deps.mcpRuntime.deleteById(id),
    // IosMcpRuntime.update / deleteById 已内置 disconnect，避免重复断开
    disconnect: () => undefined,
    createId: () => makeId('mcp')
  })

  const suggestionAccept = new SuggestionAcceptCore({
    listMessages: (sessionId) => listSessionMessages(sessionHost, sessionId),
    isStreaming: (sessionId) => deps.runningSessions.has(sessionId),
    steer: async (sessionId, message, ref) => {
      const ds = await sessionHost.open(sessionId)
      const activity = deps.lifecycle.sessionEntryCallbacks(sessionId)
      const res = await ds.steer(message, {
        source: { kind: 'local', suggestion: ref },
        onAdmitted: activity.onAdmitted,
        onPlaced: activity.onPlaced
      })
      return 'error' in res && res.error ? { error: res.error } : undefined
    },
    submitPrompt: async (sessionId, message, ref) => {
      const ds = await sessionHost.open(sessionId)
      const activity = deps.lifecycle.sessionEntryCallbacks(sessionId)
      const res = await ds.submitUser(message, {
        source: { kind: 'local', suggestion: ref },
        onAdmitted: activity.onAdmitted,
        onPlaced: activity.onPlaced
      })
      return 'error' in res && res.error ? { error: res.error } : undefined
    },
    onWarn: (msg) => iosAppLog.append('warn', 'suggestion', msg)
  })

  const configShare = new ConfigShareCore({
    appVersion: () => 'ios',
    providers: {
      listAll: () => deps.providerService.listAll(),
      listEnabled: () => deps.providerService.listEnabled(),
      listEnabledModels: (providerId) => deps.providerService.listEnabledModels(providerId),
      importProviderConfigs: (exported, providerNames, modelKeys) =>
        deps.providerService.importProviderConfigs(exported, providerNames, modelKeys)
    },
    mcp: {
      findEnabled: () => deps.mcpRuntime.findEnabled(),
      findByName: (name) => deps.mcpRuntime.findByName(name),
      insert: (server) => deps.mcpRuntime.insert(server),
      update: (id, patch) => deps.mcpRuntime.update(id, patch),
      disconnect: async (id) => {
        await deps.mcpRuntime.disconnect(id)
      }
    },
    onError: (msg) => iosAppLog.append('warn', 'config-share', msg)
  })

  const webSearch = new WebSearchApiCore({
    getSetting: (key) => deps.settings.get(key),
    browserEngineName: () =>
      SEARCH_ENGINES[searchEngineOf(deps.settings.get(SEARCH_ENGINE_SETTING))].name,
    browserSupported: deps.browserSupported ?? true,
    findKey: (provider) => deps.auxiliaryStores.webSearchKeys.find(provider),
    setKey: (provider, apiKey) => deps.auxiliaryStores.webSearchKeys.set(provider, apiKey),
    deleteKey: (provider) => deps.auxiliaryStores.webSearchKeys.delete(provider),
    defaultFetch: (url, init) => fetch(url, init),
    onInfo: (msg) => iosAppLog.append('info', 'web-search', msg)
  })

  return {
    taskRegistry,
    sessionHost,
    subAgentManager,
    goalCore,
    hookRunner,
    viewServer,
    backgroundController,
    mcpCrud,
    suggestionAccept,
    configShare,
    webSearch
  }
}
