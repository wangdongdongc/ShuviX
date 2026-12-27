/**
 * `MobileAppHost` —— 移动端宿主内核协调器。
 *
 * 将 iOS 端所有存储、注册表、模型/OAuth、运行时内核（`SessionHost` + 共享外层编排器）
 * 与生命周期钩子的初始化/销毁收口为清晰的分阶段启动流程，并通过 `buildHostContext()` 向
 * `bridge/handlers/` 暴露强类型 `MobileHostContext`。
 *
 * 后续 Android 复刻时，可直接复用 `kernel/` + `bridge/`，仅替换原生平台驱动（SQLite、
 * Keystore、FS、Execd、Background、PlatformBridge）。
 */
import { getBuiltinModels } from '@earendil-works/pi-ai/providers/all'
import {
  BROWSER_MCP_SERVER_NAME,
  BrowserHistoryService,
  createBrowserMcpServerFactory,
  createBrowserSearchRunner,
  createBrowserSearchSuggestService,
  createBrowserTabQueue,
  createDomBrowserBackend,
  createModelRegistry,
  createSharedSshMcpServer,
  createSharedWebSearchMcpServer,
  createTabShortIdMap,
  ProviderOAuthCoordinator,
  resolvePosixPath,
  urlObjectOf,
  WEB_SEARCH_MCP_SERVER_NAME,
  type BrowserSearchSuggestService,
  type ConfigShareCore,
  type FrameLink,
  type GoalCore,
  type HookRunner,
  type McpCrudCore,
  type ModelCatalog,
  type ModelRegistry,
  type SessionHost,
  type SubAgentManager,
  type SuggestionAcceptCore,
  type SyncSession,
  type SyncSessionClosedReason,
  type TaskRegistry,
  type ViewServer,
  type WebSearchApiCore
} from '@shuvix/agent-runtime'
import {
  EphemeralSessionStore,
  type AsyncFileLibraryStore,
  type AsyncMdMetaStore,
  type AsyncSessionAclService,
  type AsyncTriggerLogStore,
  type BuiltinCatalogModel,
  type ProjectService as SharedProjectService,
  type ProviderService as SharedProviderService,
  type Session,
  type SettingsStore
} from '@shuvix/app-storage'
import type { AppEvent } from '@shuvix/chat-protocol/appEvents'
import {
  SEARCH_ENGINE_SETTING,
  SEARCH_ENGINES,
  SEARCH_SUGGEST_SETTING,
  searchEngineOf,
  searchSuggestEnabled,
  searchUrl
} from '@shuvix/chat-protocol/browserSearchEngines'
import {
  WEB_SEARCH_PROVIDER_SETTING,
  webSearchProviderOf
} from '@shuvix/chat-protocol/webSearchProviders'
import { boundBotOf } from '@shuvix/chat-protocol/botSession'
import { DAILY_PROJECT_ID } from '@shuvix/chat-protocol/dailyNotes'
import type { ChatEvent } from '@shuvix/chat-protocol/events'
import { DEFAULT_RUNTIME_ENV_SETTING_KEY } from '@shuvix/chat-protocol/runtimeEnvironment'
import type { JsonValue } from '@shuvix/chat-protocol/sync'
import { TRACKING_PROJECT_ID } from '@shuvix/chat-protocol/trackingNotes'
import { closeIosCodemodeSandbox } from '../../runtime/iosCodemodeSandbox'
import { createIosSshBackend } from '../../runtime/iosSshBackend'
import { iosUnkernelExecDriver } from '../../runtime/iosUnkernelExecDriver'
import { createIosSessionAclService } from '../iosAcl'
import { createIosAuxiliaryStores, type IosAuxiliaryStores } from '../iosAuxiliaryStores'
import type { IosBackgroundController } from '../iosBackground'
import { IosBrowserHost } from '../iosBrowserHost'
import { iosHostExecdDriver } from '../iosHostExecdDriver'
import { createIosFileLibraryStore } from '../iosLibrary'
import { getIosLiteLLMResolver } from '../iosLiteLLM'
import { createIosMcpRuntime, type IosMcpRuntime } from '../iosMcpServers'
import { createIosMdMetaStore } from '../iosMdMeta'
import { ensureIosOAuthFlowsRegistered, IOS_SUPPORTED_OAUTH_SLUGS } from '../iosOAuthFlows'
import { createIosProjectService } from '../iosProjects'
import { createIosProviderService } from '../iosProviders'
import { createIosRedactionHost } from '../iosRedaction'
import { createIosSessionCatalog, type IosSessionCatalog } from '../iosSessions'
import { createIosSessionStorage } from '../iosSessionStorage'
import { createIosSettingsStore } from '../iosSettings'
import { installIosNativeFetch } from '../iosStreamFetch'
import { createIosTriggerLogStore } from '../iosTriggerLogs'
import { createIosUnreadAndCalendar, type IosUnreadAndCalendarHost } from '../iosUnreadAndCalendar'
import { IosUserRegistries } from '../iosUserRegistries'
import { iosAppLog } from '../bridge/appLog'
import type { MobileHostContext, MobilePtyEntry } from '../bridge/hostContext'
import type { NoteRouterDeps } from '../bridge/noteRouter'
import { iosPlatformBridge } from '../bridge/platformBridge'
import {
  DEFAULT_SETTINGS,
  makeId,
  sandboxStatusToEnvStatus,
  translateIosKey
} from '../bridge/types'
import {
  createMobileModelResolver,
  createMobileRuntimeStack,
  type MobileModelResolver
} from './sessionHostWiring'
import { MobileSessionLifecycle } from './sessionLifecycle'
import { MobileStatePersistence } from './statePersistence'
import { MobileToolAndSecurityHost } from './toolCatalog'
import { MobileWorkspaceService } from './workspaceService'

export class MobileAppHost {
  readonly eventListeners = new Map<string, Set<(...payload: unknown[]) => void>>()
  readonly syncFrameListeners = new Set<(link: string, frame: JsonValue) => void>()
  readonly syncLinks = new Map<string, FrameLink>()
  readonly ptys = new Map<string, MobilePtyEntry>()

  private readonly state = new MobileStatePersistence()
  private readonly ephemeralSessions = new EphemeralSessionStore<Session>()
  private readonly knownStorages = new Set<string>()
  private readonly openedListeners = new Set<(session: SyncSession) => void>()
  private readonly closedListeners = new Set<
    (sessionId: string, reason: SyncSessionClosedReason) => void
  >()
  private readonly runningSessions = new Set<string>()
  private readonly oauthOwnerId = makeId('ios-bridge')

  private readonly workspace: MobileWorkspaceService
  private readonly toolsAndSecurity: MobileToolAndSecurityHost
  private readonly modelResolver: MobileModelResolver
  private readonly lifecycle: MobileSessionLifecycle

  private settings!: SettingsStore
  private providerService!: SharedProviderService
  private projectService!: SharedProjectService
  private sessionCatalog!: IosSessionCatalog
  private aclService!: AsyncSessionAclService
  private mdMeta!: AsyncMdMetaStore
  private fileLibrary!: AsyncFileLibraryStore
  private triggerLogs!: AsyncTriggerLogStore
  private mcpRuntime!: IosMcpRuntime
  private auxiliaryStores!: IosAuxiliaryStores
  private userRegistries!: IosUserRegistries
  private unreadAndCalendar!: IosUnreadAndCalendarHost
  private registry!: ModelRegistry
  private oauthCoordinator!: ProviderOAuthCoordinator
  private sessionStorage!: ReturnType<typeof createIosSessionStorage>
  private taskRegistry!: TaskRegistry
  private sessionHost!: SessionHost
  private subAgentManager!: SubAgentManager
  private goalCore!: GoalCore<Session>
  private hookRunner!: HookRunner
  private _viewServer!: ViewServer
  private mcpCrud!: McpCrudCore
  private suggestionAccept!: SuggestionAcceptCore
  private configShare!: ConfigShareCore
  private webSearch!: WebSearchApiCore
  private browserHistory!: BrowserHistoryService
  private browserSearchSuggest!: BrowserSearchSuggestService
  private browser!: IosBrowserHost
  private backgroundController: IosBackgroundController | null = null

  private viewedSessionId: string | null = null
  private viewVisible = true
  private recoverTimer: ReturnType<typeof setTimeout> | null = null
  private lifecycleCleanups: Array<() => void> = []

  constructor() {
    this.workspace = new MobileWorkspaceService({
      getSession: (id) => this.sessionCatalog?.getById(id),
      hasSession: (id) => this.sessionCatalog?.has(id) ?? false,
      listSessions: () => this.sessionCatalog?.list() ?? [],
      getProjectPath: (projectId) => this.projectService?.getById(projectId)?.path
    })

    this.toolsAndSecurity = new MobileToolAndSecurityHost({
      workspace: this.workspace,
      ephemeralSessions: this.ephemeralSessions,
      getSettings: () => this.settings,
      getSessionCatalog: () => this.sessionCatalog,
      getProjectService: () => this.projectService,
      getAclService: () => this.aclService,
      getMdMeta: () => this.mdMeta,
      getUserRegistries: () => this.userRegistries,
      getMcpRuntime: () => this.mcpRuntime,
      getAuxiliaryStores: () => this.auxiliaryStores,
      getUnreadAndCalendar: () => this.unreadAndCalendar,
      getSessionHost: () => this.sessionHost,
      getSubAgentManager: () => this.subAgentManager,
      getHookRunner: () => this.hookRunner,
      getBackgroundController: () => this.backgroundController,
      isSessionInFront: (id) => this.viewVisible && this.viewedSessionId === id,
      sessionEntryCallbacks: (sid) => this.lifecycle.sessionEntryCallbacks(sid),
      emit: (channel, payload) => this.emit(channel, payload),
      emitAppEvent: (event) => this.emitAppEvent(event)
    })

    this.modelResolver = createMobileModelResolver({
      getSettings: () => this.settings,
      getProviderService: () => this.providerService,
      getProjectService: () => this.projectService,
      getSessionCatalog: () => this.sessionCatalog,
      getMdMeta: () => this.mdMeta,
      getUserRegistries: () => this.userRegistries,
      workspace: this.workspace,
      toolsAndSecurity: this.toolsAndSecurity
    })

    this.lifecycle = new MobileSessionLifecycle({
      state: this.state,
      workspace: this.workspace,
      ephemeralSessions: this.ephemeralSessions,
      getSettings: () => this.settings,
      getSessionCatalog: () => this.sessionCatalog,
      getAclService: () => this.aclService,
      getFileLibrary: () => this.fileLibrary,
      getAuxiliaryStores: () => this.auxiliaryStores,
      getUserRegistries: () => this.userRegistries,
      getUnreadAndCalendar: () => this.unreadAndCalendar,
      getSessionHost: () => this.sessionHost,
      getSessionStorage: () => this.sessionStorage,
      getTaskRegistry: () => this.taskRegistry,
      getViewServer: () => this._viewServer,
      getHookRunner: () => this.hookRunner,
      resolveAgentConfigFor: (sid) => this.modelResolver.resolveAgentConfigFor(sid),
      emitAppEvent: (event) => this.emitAppEvent(event)
    })
  }

  get viewServer(): ViewServer {
    return this._viewServer
  }

  async init(): Promise<void> {
    await this.initStorage()
    await this.initRegistriesAndCatalogs()
    await this.initModelsAndOAuth()
    await this.initRuntimeKernel()
    this.installLifecycleListeners()
  }

  private async initStorage(): Promise<void> {
    installIosNativeFetch()
    await this.workspace.loadNativePaths()
    this.settings = await createIosSettingsStore(DEFAULT_SETTINGS)
    await this.state.load()
    this.mdMeta = await createIosMdMetaStore()
    this.fileLibrary = await createIosFileLibraryStore()
    this.triggerLogs = await createIosTriggerLogStore()
    this.mcpRuntime = await createIosMcpRuntime()
    this.auxiliaryStores = await createIosAuxiliaryStores()
  }

  private async initRegistriesAndCatalogs(): Promise<void> {
    this.providerService = await createIosProviderService({
      notifyChanged: () => this.emitAppEvent({ type: 'providers.changed' }),
      refreshRegistry: async () => {
        if (this.registry) await this.registry.refresh()
      },
      getBuiltinModels: (slug) =>
        getBuiltinModels(
          slug as Parameters<typeof getBuiltinModels>[0]
        ) as unknown as BuiltinCatalogModel[],
      modelsAuth: {
        getAuth: async (piId) => await this.registry.models.getAuth(piId)
      },
      capabilityResolver: getIosLiteLLMResolver(),
      onDiagnostic: (event) =>
        iosAppLog.append(
          'warn',
          'provider',
          `${event.operation}${event.providerId ? `[${event.providerId}]` : ''}: ${event.message}`
        )
    })

    this.mcpRuntime.registerBuiltin('ssh', (scope, transport) =>
      createSharedSshMcpServer(
        {
          backend: createIosSshBackend(scope.sessionId, this.auxiliaryStores.sshCredentials),
          security: () =>
            this.toolsAndSecurity.securityFor(
              scope.sessionId,
              this.workspace.workspaceDirForSession(scope.sessionId)
            ),
          resolveLocalPath: (localPath) =>
            resolvePosixPath(this.workspace.workspaceDirForSession(scope.sessionId), localPath)
        },
        transport
      )
    )

    this.browserHistory = new BrowserHistoryService({
      store: this.auxiliaryStores.browserHistory,
      sessionTitleOf: (sessionId) => this.sessionCatalog?.getById(sessionId)?.title,
      onWarn: (message, err) =>
        iosAppLog.append(
          'warn',
          'browser-history',
          err === undefined
            ? message
            : `${message}: ${err instanceof Error ? err.message : String(err)}`
        )
    })

    this.browserSearchSuggest = createBrowserSearchSuggestService({
      isEnabled: () => searchSuggestEnabled(this.settings.get(SEARCH_SUGGEST_SETTING)),
      fetch: (url, init) => fetch(url, init),
      onInfo: (message) => iosAppLog.append('info', 'browser-suggest', message)
    })

    this.browser = new IosBrowserHost({
      history: this.browserHistory,
      sessionTitleOf: (sessionId) => this.sessionCatalog?.getById(sessionId)?.title,
      onTabsChanged: (count) => this.emitAppEvent({ type: 'browser.tabsChanged', count }),
      onInfo: (message) => iosAppLog.append('info', 'browser', message)
    })
    await this.browser.initialize()

    const browserTabQueue = createBrowserTabQueue()
    const browserShortIds = createTabShortIdMap()
    const browserMcpFactory = createBrowserMcpServerFactory((scope) => ({
      backend: createDomBrowserBackend(
        {
          host: this.browser.webViewHost(),
          sessionId: scope.sessionId
        },
        browserShortIds
      ),
      gates: {
        navigate: async (url, ctx) => {
          const parsed = new URL(url)
          if (parsed.protocol === 'file:') {
            throw new Error(`Opening local file URLs (${url}) is not supported in mobile browser.`)
          }
          await this.toolsAndSecurity
            .securityFor(scope.sessionId, this.workspace.workspaceDirForSession(scope.sessionId))
            .enforceUrl(urlObjectOf(url, 'app'), {
              toolCallId: ctx.toolCallId,
              ...(ctx.taskId !== undefined ? { taskId: ctx.taskId } : {}),
              ...(ctx.conversationId !== undefined ? { conversationId: ctx.conversationId } : {}),
              toolName: ctx.toolName,
              description: ctx.description,
              abortError: 'Aborted',
              missingChannel: 'deny'
            })
        }
      },
      hostNote:
        "This is ShuviX's built-in mobile browser (in-app WKWebView tabs with a shared persistent cookie store). Tabs stay open and logins survive between conversations, so reuse an existing tab when possible.",
      tabQueue: browserTabQueue
    }))

    this.mcpRuntime.registerBuiltin(BROWSER_MCP_SERVER_NAME, browserMcpFactory)

    const browserSearchRunner = createBrowserSearchRunner(this.browser.searchHost())

    this.mcpRuntime.registerBuiltin(WEB_SEARCH_MCP_SERVER_NAME, (scope, transport) => {
      const isProbe = scope.sessionId === '__probe__'
      const currentEngine = () => searchEngineOf(this.settings.get(SEARCH_ENGINE_SETTING))
      return createSharedWebSearchMcpServer(
        {
          getProvider: () => webSearchProviderOf(this.settings.get(WEB_SEARCH_PROVIDER_SETTING)),
          getApiKey: (provider) => this.auxiliaryStores.webSearchKeys.find(provider),
          ...(this.browser.isSupported
            ? {
                browserSearch: ({ query, limit, signal }) =>
                  browserSearchRunner.run({
                    query,
                    engine: currentEngine(),
                    limit,
                    sessionId: scope.sessionId,
                    ...(signal ? { signal } : {})
                  }),
                browserSearchTarget: (query) => {
                  const engine = currentEngine()
                  return { url: searchUrl(query, engine), engineName: SEARCH_ENGINES[engine].name }
                }
              }
            : {}),
          enforceUrl: isProbe
            ? undefined
            : async (url, ctx) => {
                await this.toolsAndSecurity
                  .securityFor(
                    scope.sessionId,
                    this.workspace.workspaceDirForSession(scope.sessionId)
                  )
                  .enforceUrl(urlObjectOf(url, 'app'), {
                    toolCallId: ctx.toolCallId,
                    ...ctx.owner,
                    toolName: ctx.toolName,
                    description: ctx.description,
                    abortError: 'Aborted',
                    missingChannel: 'deny'
                  })
              },
          fetch: (input, init) => fetch(input, init),
          onLog: (level, message) => iosAppLog.append(level, 'web-search-mcp', message)
        },
        transport
      )
    })

    this.userRegistries = new IosUserRegistries({
      getLanguage: () => this.settings.get('general.language') || 'zh',
      t: (key) => translateIosKey(this.settings.get('general.language') || 'zh', key),
      meta: this.mdMeta,
      onBotRename: (oldName, newName) => {
        for (const session of this.sessionCatalog?.list() ?? []) {
          if (session.settings?.bot !== oldName) continue
          const task = this.sessionCatalog
            .updateSettings(session.id, { bot: newName })
            .then((changed) => {
              if (changed) {
                this.emitAppEvent({ type: 'session.configChanged', sessionId: session.id })
              }
            })
            .catch(() => undefined)
          this.lifecycle.trackBotRename(task)
        }
      },
      listBoundBotNames: () =>
        (this.sessionCatalog?.list() ?? [])
          .map((s) => boundBotOf(s.settings))
          .filter((n): n is string => !!n),
      deleteTrackingNoteSession: async (fileName) => {
        const note = this.sessionCatalog
          ?.list()
          .find((s) => s.projectId === TRACKING_PROJECT_ID && s.settings.notebookPath === fileName)
        if (note) await this.lifecycle.deleteSession(note.id)
        return note?.id ?? null
      },
      deleteDailyNoteSession: async (fileName) => {
        const note = this.sessionCatalog
          ?.list()
          .find((s) => s.projectId === DAILY_PROJECT_ID && s.settings.notebookPath === fileName)
        if (note) await this.lifecycle.deleteSession(note.id)
        return note?.id ?? null
      },
      emitAppEvent: (event) => this.emitAppEvent(event),
      logger: {
        info: (msg) => iosAppLog.append('info', 'registry', msg),
        warn: (msg, err) =>
          iosAppLog.append(
            'warn',
            'registry',
            err === undefined ? msg : `${msg} ${err instanceof Error ? err.message : String(err)}`
          )
      }
    })
    await this.userRegistries.initialize()
    queueMicrotask(() => {
      void this.toolsAndSecurity.ensureKnowledgeRuntime().catch((err) => {
        iosAppLog.append(
          'warn',
          'knowledge',
          `knowledge runtime warm-up deferred: ${err instanceof Error ? err.message : String(err)}`
        )
      })
    })

    this.projectService = await createIosProjectService(this.lifecycle.projectPorts())
    this.sessionCatalog = await createIosSessionCatalog({
      membership: {
        admitMembership: (targets, options) => this.projectService.admitMembership(targets, options)
      },
      publishEvent: (event) => this.emitAppEvent(event)
    })
    this.sessionCatalog.setEphemeralLookup((id) => this.ephemeralSessions.rows.get(id))
    this.userRegistries.bots.seedBuiltinBots(this.settings.get('general.language') || 'zh')
    await this.userRegistries.flush()

    this.aclService = await createIosSessionAclService({
      isEphemeralSession: (sessionId) => this.ephemeralSessions.has(sessionId),
      sessionExists: (sessionId) =>
        !this.sessionCatalog.isSealed(sessionId) &&
        (this.sessionCatalog.has(sessionId) || this.ephemeralSessions.has(sessionId)),
      derivePathEntries: (sessionId) => [
        {
          source: 'workdir',
          sourceKey: '',
          target: this.workspace.workspaceDirForSession(sessionId),
          access: 'write'
        },
        {
          source: 'system',
          sourceKey: 'tmp',
          target: '/tmp',
          access: 'write'
        },
        ...(this.toolsAndSecurity.getKnowledgeRuntime()?.knowledgeAclEntriesFor(sessionId) ?? [])
      ],
      getSessionTitle: (sessionId) => this.sessionCatalog.getById(sessionId)?.title,
      notifySessionConfigChanged: (sessionId) => {
        this.emitAppEvent({ type: 'session.configChanged', sessionId })
      },
      onError: (message, err) => {
        iosAppLog.append('warn', 'acl', `${message}: ${String(err)}`)
      }
    })

    this.unreadAndCalendar = await createIosUnreadAndCalendar({
      getSession: (id) => this.sessionCatalog.getById(id),
      unreadDeps: {
        isSessionRow: (sessionId) =>
          !this.sessionCatalog.isSealed(sessionId) && this.sessionCatalog.has(sessionId),
        isEphemeral: (sessionId) =>
          this.ephemeralSessions.has(sessionId) || this.ephemeralSessions.retired.has(sessionId),
        pickChromeTabSettings: (sessionId) => {
          const s = this.sessionCatalog.getById(sessionId)
          return s ? { chromeTab: s.settings.chromeTab } : undefined
        },
        publish: (sessionId, unread) => {
          this.emitAppEvent({ type: 'session.unreadChanged', sessionId, unread })
        },
        onError: (message, err) => {
          iosAppLog.append('warn', 'unread', `${message}: ${String(err)}`)
        }
      },
      dayPromptDeps: {
        isEphemeral: (sessionId) =>
          this.ephemeralSessions.has(sessionId) || this.ephemeralSessions.retired.has(sessionId),
        pickChromeTabSettings: (sessionId) => {
          const s = this.sessionCatalog.getById(sessionId)
          return s ? { chromeTab: s.settings.chromeTab } : undefined
        },
        touchActive: async (sessionId) => {
          await this.sessionCatalog.touchActive(sessionId)
        }
      }
    })
    this.unreadAndCalendar.presence.setLocalInFrontChecker(
      (sessionId) => this.viewVisible && this.viewedSessionId === sessionId
    )
    for (const record of this.state.getPendingDeletions()) {
      this.sessionCatalog.seal(record.sessionIds)
    }

    // 运行环境设置由共享 SettingsStore 提供；旧 ios-state.settings 不读取也不迁移。
    const storedDefaultEnv =
      this.settings.get(DEFAULT_RUNTIME_ENV_SETTING_KEY) ??
      this.settings.get('general.defaultRuntimeEnv')
    const resolvedDefaultEnv = this.workspace.resolveRuntimeEnvId(storedDefaultEnv)
    if (
      this.settings.get(DEFAULT_RUNTIME_ENV_SETTING_KEY) !== resolvedDefaultEnv ||
      this.settings.get('general.defaultRuntimeEnv') !== undefined
    ) {
      await this.settings.set(DEFAULT_RUNTIME_ENV_SETTING_KEY, resolvedDefaultEnv)
      await this.settings.remove('general.defaultRuntimeEnv')
    }

    for (const s of this.sessionCatalog.list()) {
      this.knownStorages.add(s.id)
    }
  }

  private async initModelsAndOAuth(): Promise<void> {
    ensureIosOAuthFlowsRegistered()
    const credPort = this.providerService.credentialPort()
    this.registry = createModelRegistry({ port: credPort })
    this.oauthCoordinator = new ProviderOAuthCoordinator({
      models: () => this.registry.models,
      port: () => this.providerService.credentialPort(),
      credentialStore: () => this.registry.credentialStore,
      settings: {
        get: (key) => this.settings.get(key),
        getOptimistic: (key) => this.settings.getOptimistic(key),
        set: (key, value) => this.settings.set(key, value)
      },
      supportedSlugs: IOS_SUPPORTED_OAUTH_SLUGS,
      openExternal: async (url) => {
        await iosPlatformBridge.openExternal(url)
      },
      onDiagnostic: (diag) => {
        iosAppLog.append(
          diag.code ? 'warn' : 'info',
          'provider',
          `${diag.slug ?? diag.providerId ?? 'provider'} ${diag.operation}: ${diag.message}`
        )
      }
    })
    await this.providerService.syncAllBuiltinModels()
    await this.providerService.fillAllMissingCapabilities()
  }

  private async initRuntimeKernel(): Promise<void> {
    const redaction = await createIosRedactionHost((message) =>
      iosAppLog.append('error', 'redaction', message)
    )
    const modelCatalog: ModelCatalog = {
      registry: this.registry,
      port: this.providerService.credentialPort()
    }
    this.sessionStorage = createIosSessionStorage(this.knownStorages, {
      getShuvixPath: () => this.workspace.workspacePaths.shuvixPath
    })

    const stack = createMobileRuntimeStack({
      settings: this.settings,
      registry: this.registry,
      modelCatalog,
      redaction,
      sessionCatalog: this.sessionCatalog,
      projectService: this.projectService,
      providerService: this.providerService,
      aclService: this.aclService,
      mdMeta: this.mdMeta,
      userRegistries: this.userRegistries,
      mcpRuntime: this.mcpRuntime,
      auxiliaryStores: this.auxiliaryStores,
      unreadAndCalendar: this.unreadAndCalendar,
      ephemeralSessions: this.ephemeralSessions,
      sessionStorage: this.sessionStorage,
      workspace: this.workspace,
      browserSupported: this.browser.isSupported,
      toolsAndSecurity: this.toolsAndSecurity,
      lifecycle: this.lifecycle,
      modelResolver: this.modelResolver,
      runningSessions: this.runningSessions,
      openedListeners: this.openedListeners,
      closedListeners: this.closedListeners,
      eventListeners: this.eventListeners,
      isSessionInFront: (id) => this.viewVisible && this.viewedSessionId === id,
      getBackgroundController: () => this.backgroundController,
      emit: (channel, payload) => this.emit(channel, payload),
      emitAppEvent: (event) => this.emitAppEvent(event)
    })

    this.taskRegistry = stack.taskRegistry
    this.sessionHost = stack.sessionHost
    this.subAgentManager = stack.subAgentManager
    this.goalCore = stack.goalCore
    this.hookRunner = stack.hookRunner
    this._viewServer = stack.viewServer
    this.mcpCrud = stack.mcpCrud
    this.suggestionAccept = stack.suggestionAccept
    this.configShare = stack.configShare
    this.webSearch = stack.webSearch

    await this.lifecycle.recoverPendingDeletions()

    this.backgroundController = stack.backgroundController
    await this.backgroundController.init()
    this.recoverTimer = setTimeout(() => {
      this.recoverTimer = null
      void this.backgroundController?.recoverInterruptedAfterReload()
    }, 800)

    const unsubStatus = iosUnkernelExecDriver.onStatusChange((st) => {
      this.emit('runtimeEnv:status', sandboxStatusToEnvStatus(st))
    })
    if (typeof unsubStatus === 'function') {
      this.lifecycleCleanups.push(unsubStatus)
    }
  }

  private installLifecycleListeners(): void {
    // Install lifecycle persistence only after the whole host is usable. A failed startup must not
    // flush a default/partial snapshot over the user's remaining ios-state.json on backgrounding.
    if (typeof window === 'undefined') return
    const onBackground = (): void => {
      iosAppLog.append('info', 'lifecycle', 'app entered background, flushing state & syncing VM')
      if (this.providerService) void this.providerService.retryPendingSideEffects()
      void this.state.persist()
      void iosUnkernelExecDriver.sync()
    }
    const onMemoryWarning = (): void => {
      iosAppLog.append('warn', 'lifecycle', 'received iOS memory warning')
      if (
        this.runningSessions.size === 0 &&
        iosUnkernelExecDriver.getStatus().phase === 'running'
      ) {
        iosAppLog.append('warn', 'lifecycle', 'stopping idle Unkernel VM to free memory')
        void iosUnkernelExecDriver.stop()
      }
    }
    window.addEventListener('shuvixBackground', onBackground)
    window.addEventListener('shuvixMemoryWarning', onMemoryWarning)
    this.lifecycleCleanups.push(
      () => window.removeEventListener('shuvixBackground', onBackground),
      () => window.removeEventListener('shuvixMemoryWarning', onMemoryWarning)
    )
  }

  emit(channel: string, ...payload: unknown[]): void {
    if (channel === 'agent:event' && payload[0]) {
      this.backgroundController?.noteChatEvent(payload[0] as ChatEvent)
    }
    const set = this.eventListeners.get(channel)
    if (!set) return
    for (const fn of [...set]) {
      try {
        fn(...payload)
      } catch {
        // ignore listener errors
      }
    }
  }

  emitAppEvent(event: AppEvent): void {
    this.emit('app:event', event)
  }

  private async settleProviderSideEffects(): Promise<void> {
    if (this.providerService?.hasPendingSideEffects()) {
      await this.providerService.retryPendingSideEffects()
    }
  }

  private noteRouterDeps(): NoteRouterDeps {
    return {
      getLanguage: () => this.settings.get('general.language') || 'zh',
      getSession: (id) => this.sessionCatalog.getById(id),
      userRegistries: () => this.userRegistries,
      getKnowledgeRuntime: () => this.toolsAndSecurity.getKnowledgeRuntime() ?? undefined,
      ensureKnowledgeRuntime: () => this.toolsAndSecurity.ensureKnowledgeRuntime(),
      getHostExecClient: () => iosHostExecdDriver.ensureClient(),
      getShuvixPath: () => this.workspace.workspacePaths.shuvixPath,
      getProjectsPath: () => this.workspace.workspacePaths.projectsPath,
      workspaceDirForSession: (sid) => this.workspace.workspaceDirForSession(sid),
      mapGuestPathToHost: (sid, p) => this.workspace.mapGuestPathToHost(sid, p),
      notifyRegistryNoteWritten: (kind) => this.lifecycle.notifyRegistryNoteWritten(kind),
      flushBotRenames: () => this.lifecycle.flushBotRenames()
    }
  }

  buildHostContext(): MobileHostContext {
    const self = this
    return {
      platform: iosPlatformBridge,
      appLog: iosAppLog,
      settings: this.settings,
      providerService: this.providerService,
      projectService: this.projectService,
      sessionCatalog: this.sessionCatalog,
      aclService: this.aclService,
      mdMeta: this.mdMeta,
      unreadAndCalendar: this.unreadAndCalendar,
      fileLibrary: this.fileLibrary,
      triggerLogs: this.triggerLogs,
      auxiliaryStores: this.auxiliaryStores,
      mcpRuntime: this.mcpRuntime,
      userRegistries: this.userRegistries,
      sessionHost: this.sessionHost,
      viewServer: this._viewServer,
      taskRegistry: this.taskRegistry,
      subAgentManager: this.subAgentManager,
      oauthCoordinator: this.oauthCoordinator,
      oauthOwnerId: this.oauthOwnerId,
      goalCore: this.goalCore,
      mcpCrud: this.mcpCrud,
      suggestionAccept: this.suggestionAccept,
      configShare: this.configShare,
      webSearch: this.webSearch,
      browser: this.browser,
      browserHistory: this.browserHistory,
      browserSearchSuggest: this.browserSearchSuggest,
      ptys: this.ptys,
      workspacePaths: this.workspace.workspacePaths,
      get backgroundController() {
        return self.backgroundController
      },
      emit: (channel, payload) => this.emit(channel, payload),
      emitAppEvent: (event) => this.emitAppEvent(event),
      setViewedSession: (sessionId, visible) => {
        this.viewedSessionId = sessionId
        if (typeof visible === 'boolean') {
          this.viewVisible = visible
        } else if (typeof document !== 'undefined') {
          this.viewVisible = document.visibilityState === 'visible'
        }
        this.unreadAndCalendar.presence.noteShown(this.viewedSessionId)
        this.backgroundController?.noteActiveSessionReported(this.viewedSessionId)
      },
      getLanguage: () => this.settings.get('general.language') || 'zh',
      resolveDefaultModel: () => this.modelResolver.resolveDefaultModel(),
      capabilitiesOf: (provider, model) => this.modelResolver.capabilitiesOf(provider, model),
      policyProviderName: (id) => this.modelResolver.policyProviderName(id),
      listAvailableModels: () => this.modelResolver.listAvailableModels(),
      settleProviderSideEffects: () => this.settleProviderSideEffects(),
      catalogTools: (sessionId) => this.toolsAndSecurity.catalogTools(sessionId),
      resolveAgentConfigFor: (sessionId, override) =>
        this.modelResolver.resolveAgentConfigFor(sessionId, override),
      runtimeEnvs: () => this.workspace.runtimeEnvs(),
      resolveRuntimeEnvId: (raw) => this.workspace.resolveRuntimeEnvId(raw),
      workspaceDirForSession: (sid) => this.workspace.workspaceDirForSession(sid),
      realPath: (p) => this.workspace.realPath(p),
      getHostExecClient: () => iosHostExecdDriver.ensureClient(),
      listHostDirectories: (params) => this.workspace.listHostDirectories(params),
      createHostDirectory: (params) => this.workspace.createHostDirectory(params),
      locateIosFolder: (params) => this.workspace.locateIosFolder(params),
      toSessionInfo: (s) => this.lifecycle.toSessionInfo(s),
      aclFor: (sid, ws) => this.toolsAndSecurity.aclFor(sid, ws),
      grantAclConfirmed: (sid, target, access) =>
        this.toolsAndSecurity.grantAclConfirmed(sid, target, access),
      securityFor: (sid, ws) => this.toolsAndSecurity.securityFor(sid, ws),
      forkSession: (params) => this.lifecycle.forkSession(params),
      deleteSession: (id, scope) => this.lifecycle.deleteSession(id, scope),
      sessionEntryCallbacks: (sid) => this.lifecycle.sessionEntryCallbacks(sid),
      firePromptAcceptedHook: (sid, text) => this.lifecycle.firePromptAcceptedHook(sid, text),
      fireTurnCompletedHook: (sid) => this.lifecycle.fireTurnCompletedHook(sid),
      ensureKnowledgeRuntime: () => this.toolsAndSecurity.ensureKnowledgeRuntime(),
      noteRouterDeps: () => this.noteRouterDeps(),
      openOrReuseNote: (notebookPath, title, projectId) =>
        this.lifecycle.openOrReuseNote(notebookPath, title, projectId),
      openUserRegistryNote: (kind, fileName, title) =>
        this.lifecycle.openUserRegistryNote(kind, fileName, title),
      openBuiltinRegistryNote: (kind, fileName, title) =>
        this.lifecycle.openBuiltinRegistryNote(kind, fileName, title),
      openSkillNote: (name, title) => this.lifecycle.openSkillNote(name, title),
      botSessionIds: (name) => this.lifecycle.botSessionIds(name),
      botNameHeld: (name) => this.lifecycle.botNameHeld(name)
    }
  }

  dispose(): void {
    if (this.recoverTimer) {
      clearTimeout(this.recoverTimer)
      this.recoverTimer = null
    }
    for (const cleanup of this.lifecycleCleanups) {
      try {
        cleanup()
      } catch {
        // ignore
      }
    }
    this.lifecycleCleanups = []
    this.lifecycle.disposeTimers()
    this.backgroundController?.dispose()
    this.backgroundController = null
    this.oauthCoordinator?.dispose()
    void this.browser?.dispose()
    void closeIosCodemodeSandbox()
  }
}
