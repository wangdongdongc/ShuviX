/**
 * `MobileHostContext` —— 移动端宿主与各领域 Handler 之间的强类型契约接口。
 *
 * 所有按领域拆分的 handler 模块（`bridge/handlers/*.ts`）只依赖本接口，不直接耦合 `IosAppHost` 内部字段。
 * Android 宿主只需构造实现同一 `MobileHostContext` 的宿主实例即可 100% 复用全部领域 handler。
 */
import type { ToolRegistration } from '@earendil-works/pi-durable'
import type {
  AgentConfig,
  BrowserHistoryService,
  BrowserSearchSuggestService,
  ConfigShareCore,
  GoalCore,
  McpCrudCore,
  ProviderOAuthCoordinator,
  SecurityContext,
  SessionHost,
  SubAgentManager,
  SuggestionAcceptCore,
  TaskRegistry,
  ViewServer,
  WebSearchApiCore
} from '@shuvix/agent-runtime'
import type {
  AsyncFileLibraryStore,
  AsyncMdMetaStore,
  AsyncSessionAclService,
  AsyncTriggerLogStore,
  ProjectService as SharedProjectService,
  ProviderService as SharedProviderService,
  Session,
  SettingsStore
} from '@shuvix/app-storage'
import type { AppEvent } from '@shuvix/chat-protocol/appEvents'
import type { AclEntry } from '@shuvix/chat-protocol/sessionAcl'
import type { RuntimeEnvironment } from '@shuvix/chat-protocol/runtimeEnvironment'
import type { SessionForkParams, SessionForkResult } from '@shuvix/chat-protocol/sessionFork'
import type { AvailableModel, ModelCapabilities } from '@shuvix/chat-protocol/types/provider'
import type { ExecClient, PtyHandle } from '@shuvix/exec-client'
import type {
  CreateDirectoryParams,
  CreateDirectoryResult,
  DirectoryListing,
  ListDirectoriesParams,
  LocateFolderParams
} from '../../../../desktop/src/shared/serverFs'
import type { IosAuxiliaryStores } from '../iosAuxiliaryStores'
import type { IosBackgroundController } from '../iosBackground'
import type { IosBrowserHost } from '../iosBrowserHost'
import type { NativeWorkspacePaths } from '../iosHostExecdDriver'
import type { IosKnowledgeRuntime } from '../iosKnowledgeRuntime'
import type { IosMcpRuntime } from '../iosMcpServers'
import type { IosSessionCatalog } from '../iosSessions'
import type { IosUnreadAndCalendarHost } from '../iosUnreadAndCalendar'
import type { IosUserRegistries } from '../iosUserRegistries'
import type { MobileAppLogBuffer } from './appLog'
import type { NoteRouterDeps } from './noteRouter'
import type { MobilePlatformBridge } from './platformBridge'
import type { IosSessionInfo } from './types'

export interface MobilePtyEntry {
  handle: PtyHandle
  cleanup: () => void
}

export interface MobileHostContext {
  readonly platform: MobilePlatformBridge
  readonly appLog: MobileAppLogBuffer
  readonly settings: SettingsStore
  readonly providerService: SharedProviderService
  readonly projectService: SharedProjectService
  readonly sessionCatalog: IosSessionCatalog
  readonly aclService: AsyncSessionAclService
  readonly mdMeta: AsyncMdMetaStore
  readonly unreadAndCalendar: IosUnreadAndCalendarHost
  readonly fileLibrary: AsyncFileLibraryStore
  readonly triggerLogs: AsyncTriggerLogStore
  readonly auxiliaryStores: IosAuxiliaryStores
  readonly mcpRuntime: IosMcpRuntime
  readonly userRegistries: IosUserRegistries
  readonly sessionHost: SessionHost
  readonly viewServer: ViewServer
  readonly taskRegistry: TaskRegistry
  readonly subAgentManager: SubAgentManager
  readonly oauthCoordinator: ProviderOAuthCoordinator
  readonly oauthOwnerId: string
  readonly goalCore: GoalCore
  readonly mcpCrud: McpCrudCore
  readonly suggestionAccept: SuggestionAcceptCore
  readonly configShare: ConfigShareCore
  readonly webSearch: WebSearchApiCore
  readonly browser: IosBrowserHost
  readonly browserHistory: BrowserHistoryService
  readonly browserSearchSuggest: BrowserSearchSuggestService
  readonly ptys: Map<string, MobilePtyEntry>
  readonly workspacePaths: NativeWorkspacePaths
  readonly backgroundController: IosBackgroundController | null

  // Event & UI notifications
  emit(channel: string, payload?: unknown): void
  emitAppEvent(event: AppEvent): void
  setViewedSession(sessionId: string | null, visible?: boolean): void

  // Language & Model helpers
  getLanguage(): string
  resolveDefaultModel(): { provider: string; model: string }
  capabilitiesOf(provider: string, model: string): ModelCapabilities
  policyProviderName(piProviderId: string): string
  listAvailableModels(): AvailableModel[]
  settleProviderSideEffects(): Promise<void>
  catalogTools(sessionId?: string): ToolRegistration[]
  resolveAgentConfigFor(
    sessionId: string,
    override?: { enabledTools?: string[]; provider?: string; model?: string }
  ): AgentConfig

  // Runtime Env & Workspace helpers
  runtimeEnvs(): RuntimeEnvironment[]
  resolveRuntimeEnvId(raw?: string | null): string
  workspaceDirForSession(sessionId: string): string
  realPath(path: string): Promise<string>
  getHostExecClient(): Promise<ExecClient>
  listHostDirectories(params?: ListDirectoriesParams): Promise<DirectoryListing>
  createHostDirectory(params: CreateDirectoryParams): Promise<CreateDirectoryResult>
  locateIosFolder(params: LocateFolderParams): { path: string | null }

  // Session & ACL helpers
  toSessionInfo(session: Session): IosSessionInfo
  aclFor(sessionId: string, workspaceOverride?: string): AclEntry[]
  grantAclConfirmed(
    sessionId: string,
    target: string,
    access: 'read' | 'write'
  ): Promise<AclEntry | null>
  securityFor(sessionId: string, workspaceOverride?: string): SecurityContext
  forkSession(params: SessionForkParams): Promise<SessionForkResult>
  deleteSession(id: string, scope?: { projectId: string }): Promise<void>
  sessionEntryCallbacks(sessionId: string): {
    onAdmitted: (info: { entryId?: number }) => void
    onPlaced: (info: { entryId: number }) => void
  }
  firePromptAcceptedHook(sessionId: string, promptText: string): void
  fireTurnCompletedHook(sessionId: string): Promise<void>

  // Registries, Knowledge & Notes helpers
  ensureKnowledgeRuntime(): Promise<IosKnowledgeRuntime>
  noteRouterDeps(): NoteRouterDeps
  openOrReuseNote(
    notebookPath: string,
    title: string,
    projectId?: string | null
  ): Promise<IosSessionInfo>
  openUserRegistryNote(
    kind: 'agent' | 'policy' | 'hook' | 'bot',
    fileName: string,
    title?: string
  ): Promise<IosSessionInfo>
  openBuiltinRegistryNote(
    kind: 'agentBuiltin' | 'policyBuiltin' | 'hookBuiltin',
    fileName: string,
    title?: string
  ): Promise<IosSessionInfo>
  openSkillNote(name: string, title?: string): Promise<IosSessionInfo>
  botSessionIds(name: string): string[]
  botNameHeld(name: string): boolean
}
