/**
 * iOS 端进程内 `window.api`（ShuviXAPI）与 `ViewServer`（SyncLinkChannel）宿主桥接。
 *
 * 直接支撑完整的 `apps/desktop/src/renderer/src/App.tsx`（含 `<MobileShell />`、完整聊天页、
 * 侧栏、收件箱、设置页、提供商与模型管理、主题/多语言、文件与终端等），无需 iframe、无需 Loopback、
 * 无需在 Unkernel 内运行任何 Node.js。
 *
 * - 编排层：`@shuvix/agent-runtime`（`SessionHost` + `createModelRegistry` + `createViewServer`）
 *   直接运行在 iOS WKWebView Nitro 引擎中；
 * - 会话持久化：原生 iOS 使用 `SqliteStorage`（每会话 SQLite）；Vite 预览回退 IndexedDB；
 * - 元数据持久化：统一经共享 `@shuvix/app-storage` 入 `shuvix.db`（预览回退 InMemory）；
 * - 网络请求：Swift `ShuviXStreamHttpPlugin`（原生 `URLSession` SSE，无 CORS 限制）；
 * - 工具与终端执行：按需懒启动零 Node.js Alpine Unkernel + 1.88 MiB 静态 `shuvix-execd`（SEP v1）。
 */
import './nodeBufferPolyfill'
import { Capacitor, registerPlugin } from '@capacitor/core'
import { getBuiltinModels } from '@earendil-works/pi-ai/providers/all'
import type { ToolRegistration } from '@earendil-works/pi-durable'
import {
  AgentCreationError,
  agentsBoundToTrigger,
  buildMdMetaNoteView,
  buildMultimodalUserInput,
  CODEMODE_TOOL_NAME,
  createAskTool,
  createCodemodeHostConfig,
  createDispatchAgentTool,
  createExecRuntimeTools,
  renderKnowledgeGuide,
  KNOWLEDGE_WRITER_PROFILE_NAME,
  posixJoin,
  createHookRunner,
  createModelRegistry,
  createPermissionReviewService,
  createSessionHost,
  createSharedSshMcpServer,
  createSubAgentManager,
  createSuggestTool,
  SessionTool,
  createTaskListTool,
  createTaskRegistry,
  createViewServer,
  describeCodemodeTool,
  egressDecisionOf,
  FrameLink,
  getSessionContextStatus,
  inspectRedactionTexts,
  listCompactedMessages,
  listCompactedUserIndex,
  listSessionMessages,
  mcpNamespaceDescription,
  piProviderIdOf,
  ProviderOAuthCoordinator,
  redactComposerResponse,
  redactFormResponse,
  readTaskList,
  readTranscriptDigest,
  renderEnvironment,
  resolveCodemodeMcpCallers,
  resolveHookRunModel,
  resolvePosixPath,
  rollbackSessionMessage,
  SessionClosedError,
  toInProcessAgentType,
  validateMdMetaFillTarget,
  validateMdMetaSetEnabled,
  validateMdMetaSetFill,
  type AgentConfig,
  type DurableSession,
  type HookRunner,
  type ModelCatalog,
  type ModelRegistry,
  type PermissionReviewService,
  type ProviderCredentialPort,
  type ProviderModelRow,
  type ProviderRow,
  type SecurityContext,
  type SessionHost,
  type SubAgentManager,
  type SyncSession,
  type SyncSessionClosedReason,
  type TaskRegistry,
  type ToolHost,
  type ViewServer,
  createCredentialHttpClient,
  createGitTool,
  installLibrarianRemoteSync,
  pushLibrarianRemoteOnce,
  type LibrarianRemoteSyncPorts
} from '@shuvix/agent-runtime'
import type { AppEvent } from '@shuvix/chat-protocol/appEvents'
import {
  BUILTIN_TOOL_PRESENTATIONS,
  resolveBuiltinToolPresentations
} from '@shuvix/chat-protocol/builtinToolPresentations'
import enLocale from '@shuvix/chat-protocol/i18n/locales/en.json'
import jaLocale from '@shuvix/chat-protocol/i18n/locales/ja.json'
import zhLocale from '@shuvix/chat-protocol/i18n/locales/zh.json'
import type { ChatEvent } from '@shuvix/chat-protocol/events'
import {
  notificationSettingKey,
  type AgentNotificationKind
} from '@shuvix/chat-protocol/notification'
import { IOS_HOST_CAPABILITIES } from '@shuvix/chat-protocol/hostCapabilities'
import { KNOWLEDGE_BUILTIN_PROJECT_ID, botKnowledgeKey } from '@shuvix/chat-protocol/knowledge'
import { projectContextIdOf } from '@shuvix/chat-protocol/botSession'
import { REGISTRY_NOTE_PROJECT_IDS } from '@shuvix/chat-protocol/registryNotes'
import { SKILL_BUILTIN_PROJECT_ID } from '@shuvix/chat-protocol/skillNotes'
import {
  DEFAULT_RUNTIME_ENV_SETTING_KEY,
  DEFAULT_UNIKERNEL_CONFIG,
  HOST_ENVIRONMENT_ID,
  type RuntimeEnvironment,
  type RuntimeEnvironmentStatus
} from '@shuvix/chat-protocol/runtimeEnvironment'
import {
  assertMountedGuestWorkspace,
  createWorkspacePathMapper,
  isSafeWorkspaceId,
  resolveSessionWorkingDirectory,
  resolveWorkspaceMountSpec,
  tempWorkspaceOwnerOf,
  tempWorkspacePathOf,
  type WorkspaceMountSpec
} from '@shuvix/chat-protocol/sessionWorkspace'
import type { SessionUnread } from '@shuvix/chat-protocol/sessionUnread'
import { TASK_LIST_TOOL_NAME } from '@shuvix/chat-protocol/taskList'
import { isToolSelectionEntry } from '@shuvix/chat-protocol/toolSelection'
import { isReservedMcpServerName } from '@shuvix/chat-protocol/widgetServers'
import { suggestionGroupKey, suggestionToAccept } from '@shuvix/chat-protocol/suggestions'
import type { AclEntry } from '@shuvix/chat-protocol/sessionAcl'
import type { JsonValue, SyncLinkChannel } from '@shuvix/chat-protocol/sync'
import {
  cleanUserSecrets,
  isPlaceholder,
  MAX_INSPECT_CHARS,
  MAX_INSPECT_TEXTS,
  MAX_RESOLVE_PLACEHOLDERS,
  type RedactionMarkInfo
} from '@shuvix/chat-protocol/utils/redactionPlaceholders'
import type {
  ApiProtocol,
  AvailableModel,
  ModelCapabilities,
  ProviderInfo,
  ProviderModelInfo
} from '@shuvix/chat-protocol/types/provider'
import type { ThinkingLevel } from '@shuvix/chat-protocol/types/thinking'
import type { InputRequest, InputResponse } from '@shuvix/chat-protocol/types/inputRequest'
import type { PtyHandle } from '@shuvix/exec-client'
import { createExecGitFsClient, createExecGitHttpClient } from '@shuvix/exec-client'
import { API_OVERRIDE_CHANNELS, API_TABLE } from '../../../desktop/src/shared/apiTable'
import {
  buildApi,
  createCommonOverrides,
  type ApiTransport,
  type WebApi
} from '../../../desktop/src/shared/buildApi'
import type {
  CreateDirectoryParams,
  CreateDirectoryResult,
  DirectoryListing,
  ListDirectoriesParams,
  LocateFolderParams
} from '../../../desktop/src/shared/serverFs'
import { requestDirectoryPick } from '../../../desktop/src/renderer/src/web/webDirectoryPick'
import { showServerPath } from '../../../desktop/src/renderer/src/web/webPathNotice'
import { closeIosCodemodeSandbox, getIosCodemodeSandbox } from '../runtime/iosCodemodeSandbox'
import { createIosSshBackend, testIosSshCredentialConnection } from '../runtime/iosSshBackend'
import { iosUnkernelExecDriver, type SandboxStatus } from '../runtime/iosUnkernelExecDriver'
import { ensureIosOAuthFlowsRegistered, IOS_SUPPORTED_OAUTH_SLUGS } from './iosOAuthFlows'
import { createIosUnreadAndCalendar, type IosUnreadAndCalendarHost } from './iosUnreadAndCalendar'
import { createIosSessionAclService } from './iosAcl'
import { createIosMdMetaStore } from './iosMdMeta'
import { addIosLibraryItem, createIosFileLibraryStore } from './iosLibrary'
import { listIosArtifacts, readIosArtifact } from './iosArtifacts'
import { IosKnowledgeRuntime } from './iosKnowledgeRuntime'
import {
  iosHostExecdDriver,
  readNativeShuvixBasePath,
  readNativeWorkspacePaths,
  type NativeWorkspacePaths
} from './iosHostExecdDriver'
import { createIosTriggerLogStore } from './iosTriggerLogs'
import { createNoopBackgroundNativePort, IosBackgroundController } from './iosBackground'
import { createIosBackgroundNativePort } from './iosBackgroundNative'
import { createIosMcpRuntime, type IosMcpRuntime } from './iosMcpServers'
import { createIosAuxiliaryStores, type IosAuxiliaryStores } from './iosAuxiliaryStores'
import { createIosSessionToolHost } from './iosSessionToolHost'
import { IosUserRegistries } from './iosUserRegistries'
import {
  getIosBuiltinHookSource,
  getIosBuiltinPolicySource,
  IOS_BUILTIN_NOTE_PREFIX,
  listIosBuiltinSkillGroups,
  listIosBuiltinSkills,
  readIosBuiltinNote,
  resolveIosBuiltinAgentProfile
} from './iosBuiltinRegistries'
import {
  ProjectMembershipBlockedError,
  ProviderService as SharedProviderService,
  ProjectService as SharedProjectService,
  resolveDefaultModelSelection,
  SessionProjectConflictError,
  pendingDeletionFromPlan,
  SessionProjectMembershipNotAllowedError,
  isSessionInDeletionScope,
  type PendingSessionDeletion,
  type ProjectHostPorts,
  type Session,
  type BuiltinCatalogModel,
  type AsyncFileLibraryStore,
  type AsyncTriggerLogStore,
  buildLibraryTimelineEntries,
  buildLibraryTimelineView,
  buildSessionMentions,
  type SessionDeletionPlan,
  type SessionSettings,
  type SettingsStore,
  EphemeralSessionStore,
  ephemeralStorageView,
  createHttpCredentialAuthResolver
} from '@shuvix/app-storage'
import { listHostDir, readHostText, writeHostText } from './iosNativeFs'
import {
  dailyExcerpt,
  dailyFileName,
  dayOfDailyFile,
  isDayKey
} from '@shuvix/chat-protocol/dailyNotes'
import { createIosProjectService, iosProjectKnownFields } from './iosProjects'
import { createIosProviderService } from './iosProviders'
import { getIosLiteLLMResolver } from './iosLiteLLM'
import { createIosSessionCatalog, type IosSessionCatalog } from './iosSessions'
import { createIosSettingsStore } from './iosSettings'
import { createIosSessionStorage } from './iosSessionStorage'
import { installIosNativeFetch } from './iosStreamFetch'
import { notifyIosAppReady } from './iosLayoutMetrics'
import { createIosRedactionHost } from './iosRedaction'
import { createIosSecurityContext, wrapIosTool } from './iosSecurity'

interface ShuviXSystemPlugin {
  openExternal(opts: { url: string }): Promise<{ success: boolean }>
  openDocumentsFolder?(opts: { relPath: string }): Promise<{ success: boolean; path?: string }>
  openHostFolder?(opts: { path: string }): Promise<{ success: boolean; path?: string }>
}

const ShuviXSystem = registerPlugin<ShuviXSystemPlugin>('ShuviXSystem')

const STATE_FILE = 'ios-state.json'
const DEFAULT_IOS_WORKSPACE_PATHS: Readonly<NativeWorkspacePaths> = {
  documentsPath: '/documents',
  shuvixPath: '/documents/shuvix',
  projectsPath: '/documents/Projects',
  tempWorkspacesPath: '/temp_workspace'
}
const IOS_FIXED_BUILTIN_MCP_SERVERS: ReadonlySet<string> = new Set([
  'ssh',
  'browser',
  'database',
  'chrome'
])

function isFixedBuiltinMcpToolEntry(entry: string): boolean {
  const bare = entry.startsWith('-') ? entry.slice(1) : entry
  return bare.startsWith('mcp:') && IOS_FIXED_BUILTIN_MCP_SERVERS.has(bare.slice(4))
}

function normalizeIosEnabledTools(names: readonly string[]): string[] {
  return [
    ...new Set(
      names.filter((name) => {
        if (typeof name !== 'string' || !isToolSelectionEntry(name)) return false
        const bare = name.startsWith('-') ? name.slice(1) : name
        if (bare.length <= 4) return false
        return !isFixedBuiltinMcpToolEntry(name)
      })
    )
  ]
}

const IOS_SANDBOX_ENV_ID = 'ios-alpine'
const IOS_APP_VERSION = 'ios-native'

/**
 * iOS 进程内环形应用日志缓冲：按 `apps/desktop/src/shared/appLog.ts` 的行格式记录运行时日志，
 * 供「设置 → 监视器 → 应用日志」实时查看与排错。
 */
class IosAppLogBuffer {
  private readonly fileId = `ios-${Date.now().toString(36)}`
  private buf = ''
  private baseOffset = 0
  private readonly maxChars = 256 * 1024

  append(level: 'info' | 'warn' | 'error', scope: string, message: string): void {
    const now = new Date()
    const pad = (n: number, len = 2): string => String(n).padStart(len, '0')
    const ts = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}.${pad(now.getMilliseconds(), 3)}`
    const lvl = `${level}]`.padEnd(6, ' ')
    const line = `[${ts}] [${lvl} (${scope}) ${message}\n`
    this.buf += line
    if (this.buf.length > this.maxChars) {
      const cut = this.buf.indexOf('\n', this.buf.length - this.maxChars)
      const drop = cut === -1 ? this.buf.length - this.maxChars : cut + 1
      this.buf = this.buf.slice(drop)
      this.baseOffset += drop
    }
  }

  info(): { path: string; size: number } {
    return { path: 'ios://memory/main.log', size: this.buf.length }
  }

  tail(cursor?: { fileId: string; offset: number } | null): {
    path: string
    fileId: string
    start: number
    end: number
    text: string
    reset: boolean
    truncated: boolean
  } {
    const end = this.baseOffset + this.buf.length
    if (
      !cursor ||
      cursor.fileId !== this.fileId ||
      cursor.offset < this.baseOffset ||
      cursor.offset > end
    ) {
      return {
        path: 'ios://memory/main.log',
        fileId: this.fileId,
        start: this.baseOffset,
        end,
        text: this.buf,
        reset: true,
        truncated: this.baseOffset > 0
      }
    }
    const rel = cursor.offset - this.baseOffset
    return {
      path: 'ios://memory/main.log',
      fileId: this.fileId,
      start: cursor.offset,
      end,
      text: this.buf.slice(rel),
      reset: false,
      truncated: false
    }
  }
}

const iosAppLog = new IosAppLogBuffer()
let consoleHookInstalled = false

function installIosLogHooks(): void {
  if (consoleHookInstalled) return
  consoleHookInstalled = true
  iosAppLog.append('info', 'ios', 'ShuviX iOS host initialized')
  iosUnkernelExecDriver.onLog((line) => {
    iosAppLog.append('info', 'unkernel', line)
  })
  const origWarn = console.warn.bind(console)
  const origError = console.error.bind(console)
  const fmt = (args: unknown[]): string =>
    args
      .map((a) => {
        if (a instanceof Error) return a.stack || a.message
        if (typeof a === 'string') return a
        try {
          return JSON.stringify(a)
        } catch {
          return String(a)
        }
      })
      .join(' ')
  console.warn = (...args: unknown[]) => {
    iosAppLog.append('warn', 'console', fmt(args))
    origWarn(...args)
  }
  console.error = (...args: unknown[]) => {
    iosAppLog.append('error', 'console', fmt(args))
    origError(...args)
  }
  if (typeof window !== 'undefined') {
    window.addEventListener('error', (e) => {
      iosAppLog.append('error', 'window', e.message || String(e.error))
    })
    window.addEventListener('unhandledrejection', (e) => {
      iosAppLog.append('error', 'promise', String(e.reason))
    })
  }
}

/**
 * 强类型 iOS IPC 处理器表：每个条目的参数与返回值均直接受 `ShuviXAPI`（desktop preload 契约）约束，
 * 编译期（`npm run typecheck:ios`）即可捕获参数名错位、返回结构不匹配或缺失必填字段。
 */
type InvokeHandler<F> = F extends (...args: infer A) => Promise<infer R>
  ? (...args: A) => R | Promise<R>
  : never

type InvokeMethodsOf<NS extends keyof ShuviXAPI & keyof typeof API_TABLE> = {
  [M in keyof ShuviXAPI[NS] & keyof (typeof API_TABLE)[NS] as (typeof API_TABLE)[NS][M] extends {
    readonly kind: 'invoke'
  }
    ? M
    : never]: InvokeHandler<ShuviXAPI[NS][M]>
}

/** 必选核心处理器契约：缺任何一个核心方法都会导致 `npm run typecheck:ios` 编译失败，禁止静默漏实现 */
interface RequiredCoreIosHandlers {
  app: Pick<InvokeMethodsOf<'app'>, 'getVersion' | 'openExternal'>
  settings: Pick<InvokeMethodsOf<'settings'>, 'getAll' | 'get' | 'set' | 'sandboxStatus'>
  tools: Pick<InvokeMethodsOf<'tools'>, 'presentations' | 'list' | 'definitions'>
  provider: Pick<
    InvokeMethodsOf<'provider'>,
    | 'listAll'
    | 'listEnabled'
    | 'getById'
    | 'updateConfig'
    | 'toggleEnabled'
    | 'listModels'
    | 'listAvailableModels'
    | 'toggleModelEnabled'
    | 'syncModels'
    | 'add'
    | 'delete'
    | 'addModel'
    | 'deleteModel'
    | 'updateModelCapabilities'
    | 'oauthStatus'
    | 'oauthLogin'
    | 'oauthCancel'
    | 'oauthLogout'
    | 'oauthAnswer'
  >
  project: Pick<
    InvokeMethodsOf<'project'>,
    'list' | 'listArchived' | 'getById' | 'create' | 'update' | 'delete'
  >
  session: Pick<
    InvokeMethodsOf<'session'>,
    | 'list'
    | 'getById'
    | 'create'
    | 'updateTitle'
    | 'updateProject'
    | 'updateEnabledTools'
    | 'updateRuntimeEnv'
    | 'delete'
    | 'unread'
    | 'markRead'
    | 'markAllRead'
    | 'markUnread'
  >
  agent: Pick<
    InvokeMethodsOf<'agent'>,
    | 'newSessionDefaults'
    | 'init'
    | 'prompt'
    | 'steer'
    | 'followUp'
    | 'withdrawQueued'
    | 'abort'
    | 'continue'
    | 'setModel'
    | 'setThinkingLevel'
    | 'destroy'
    | 'compact'
    | 'contextStatus'
    | 'systemPromptStatus'
    | 'previewChange'
    | 'respondToInput'
    | 'pendingInputs'
  >
  message: Pick<
    InvokeMethodsOf<'message'>,
    'list' | 'listCompacted' | 'listCompactedUserIndex' | 'clear' | 'rollback'
  >
  runtimeEnv: Pick<
    InvokeMethodsOf<'runtimeEnv'>,
    'list' | 'setDefault' | 'start' | 'prepare' | 'stop'
  >
  terminal: Pick<InvokeMethodsOf<'terminal'>, 'create' | 'destroy'>
  files: Pick<InvokeMethodsOf<'files'>, 'scan' | 'scanDir' | 'read'>
  fs: Pick<InvokeMethodsOf<'fs'>, 'listDirectories' | 'createDirectory' | 'locateFolder'>
  subAgent: Pick<InvokeMethodsOf<'subAgent'>, 'list' | 'openBuiltinNote' | 'openFolder'>
  policy: Pick<InvokeMethodsOf<'policy'>, 'list' | 'getSource' | 'openBuiltinNote' | 'openFolder'>
  hook: Pick<InvokeMethodsOf<'hook'>, 'list' | 'getSource' | 'openBuiltinNote' | 'openFolder'>
  skill: Pick<InvokeMethodsOf<'skill'>, 'list' | 'listGrouped' | 'openNote'>
  bot: Pick<InvokeMethodsOf<'bot'>, 'list' | 'openNote' | 'openFolder'>
  knowledge: Pick<InvokeMethodsOf<'knowledge'>, 'list' | 'openNote' | 'openFolder'>
  appLog: Pick<InvokeMethodsOf<'appLog'>, 'info' | 'tail'>
}

type TypedIosHandlers = {
  [NS in keyof ShuviXAPI & keyof typeof API_TABLE]?: Partial<InvokeMethodsOf<NS>>
} & RequiredCoreIosHandlers

interface TypedOverrideHandlers {
  knowledgeBaseOptions: InvokeHandler<ShuviXAPI['knowledge']['baseOptions']>
}

function compileInvokeHandlers(
  handlers: TypedIosHandlers,
  overrides: TypedOverrideHandlers
): Map<string, (...args: unknown[]) => unknown> {
  const map = new Map<string, (...args: unknown[]) => unknown>()
  const table = API_TABLE as Record<string, Record<string, { kind: string; channel: string }>>
  for (const [ns, methods] of Object.entries(handlers)) {
    if (!methods) continue
    const tableNs = table[ns]
    if (!tableNs) continue
    for (const [method, fn] of Object.entries(methods)) {
      if (typeof fn !== 'function') continue
      const entry = tableNs[method]
      if (entry?.kind === 'invoke') {
        map.set(entry.channel, fn as (...args: unknown[]) => unknown)
      }
    }
  }
  map.set(
    API_OVERRIDE_CHANNELS.knowledge.baseOptions.channel,
    overrides.knowledgeBaseOptions as (...args: unknown[]) => unknown
  )
  return map
}

interface PersistedIosData {
  unreadSessionIds: string[]
  aclEntries: AclEntry[]
  pendingSessionDeletions: PendingSessionDeletion[]
}

type IosSessionInfo = Session & { workingDirectory?: string | null }

const DEFAULT_SETTINGS: Record<string, string> = {
  'general.language': 'zh',
  'general.theme': 'system',
  'general.darkTheme': 'github-dark',
  'general.lightTheme': 'github-light',
  'general.fontSize': '14',
  'general.uiZoom': '100',
  'general.autoCheckUpdate': 'false',
  'general.defaultThinkingLevel': 'off',
  [DEFAULT_RUNTIME_ENV_SETTING_KEY]: IOS_SANDBOX_ENV_ID
}

function builtinNoteProjectId(notebookPath: string): string | null {
  if (!notebookPath.startsWith(IOS_BUILTIN_NOTE_PREFIX)) return null
  const kind = notebookPath.slice(IOS_BUILTIN_NOTE_PREFIX.length).split('/')[0]
  switch (kind) {
    case 'agent':
      return REGISTRY_NOTE_PROJECT_IDS.agentBuiltin
    case 'policy':
      return REGISTRY_NOTE_PROJECT_IDS.policyBuiltin
    case 'hook':
      return REGISTRY_NOTE_PROJECT_IDS.hookBuiltin
    case 'bot':
      return REGISTRY_NOTE_PROJECT_IDS.bot
    case 'knowledge':
      return KNOWLEDGE_BUILTIN_PROJECT_ID
    case 'skill':
      return SKILL_BUILTIN_PROJECT_ID
    default:
      return null
  }
}

function makeId(prefix: string): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `${prefix}-${crypto.randomUUID()}`
  }
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}

function localDate(): string {
  const d = new Date()
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

function decodeUtf8(bytes: Uint8Array): string {
  return new TextDecoder('utf-8', { fatal: false }).decode(bytes)
}

function encodeUtf8(text: string): Uint8Array {
  return new TextEncoder().encode(text)
}

const IOS_LOCALE_TABLES: Record<string, Record<string, unknown>> = {
  zh: zhLocale as unknown as Record<string, unknown>,
  en: enLocale as unknown as Record<string, unknown>,
  ja: jaLocale as unknown as Record<string, unknown>
}

function translateIosKey(lang: string, key: string, vars?: Record<string, unknown>): string {
  const short = (lang || 'zh').slice(0, 2).toLowerCase()
  const lookup = (table: Record<string, unknown>): string | undefined => {
    let cur: unknown = table
    for (const part of key.split('.')) {
      if (!cur || typeof cur !== 'object') return undefined
      cur = (cur as Record<string, unknown>)[part]
    }
    return typeof cur === 'string' ? cur : undefined
  }
  const raw =
    lookup(IOS_LOCALE_TABLES[short] ?? IOS_LOCALE_TABLES.en) ?? lookup(IOS_LOCALE_TABLES.en) ?? key
  if (!vars) return raw
  return raw.replace(/\{\{?(\w+)\}?\}/g, (whole, k: string) =>
    k in vars ? String(vars[k]) : whole
  )
}

/** 构造经 `shuvix-execd` 执行的内置工具集合（复用 `@shuvix/agent-runtime` 单一真源） */
function buildIosRuntimeTools(
  defaultCwd: string,
  getDefaultCwd: () => string,
  getClient: () => ReturnType<typeof iosUnkernelExecDriver.ensureClient>,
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

function sandboxStatusToEnvStatus(st: SandboxStatus): RuntimeEnvironmentStatus {
  const phase =
    st.phase === 'running'
      ? 'running'
      : st.phase === 'booting'
        ? 'booting'
        : st.phase === 'error'
          ? 'error'
          : 'stopped'
  return {
    envId: IOS_SANDBOX_ENV_ID,
    phase,
    readiness: st.phase === 'error' ? 'error' : 'ready',
    ...(st.error ? { error: st.error } : {}),
    mountedProjects: [...(st.mountedProjects ?? [])]
  }
}

interface StateChange<T> {
  result: T
  changed: boolean
  rollback?: () => void
  commit?: () => void
}

class IosAppHost {
  private data: PersistedIosData = {
    unreadSessionIds: [],
    aclEntries: [],
    pendingSessionDeletions: []
  }

  private settings!: SettingsStore
  private providerService!: SharedProviderService
  private projectService!: SharedProjectService
  private sessionCatalog!: IosSessionCatalog
  private aclService!: Awaited<ReturnType<typeof createIosSessionAclService>>
  private mdMeta!: Awaited<ReturnType<typeof createIosMdMetaStore>>
  private fileLibrary!: AsyncFileLibraryStore
  private readonly ephemeralSessions = new EphemeralSessionStore<Session>()
  private knowledgeRuntime: IosKnowledgeRuntime | null = null
  private knowledgeRuntimePromise: Promise<IosKnowledgeRuntime> | null = null
  private triggerLogs!: AsyncTriggerLogStore
  private mcpRuntime!: IosMcpRuntime
  private auxiliaryStores!: IosAuxiliaryStores
  private userRegistries!: IosUserRegistries
  private unreadAndCalendar!: IosUnreadAndCalendarHost
  private viewedSessionId: string | null = null
  private viewVisible = true
  private registry!: ModelRegistry
  private sessionHost!: SessionHost
  private taskRegistry!: TaskRegistry
  private subAgentManager!: SubAgentManager
  private hookRunner!: HookRunner
  private permissionReviewService?: PermissionReviewService
  private viewServer!: ViewServer
  private readonly sentSuggestions = new Map<string, number>()
  private readonly knownStorages = new Set<string>()
  private readonly openedListeners = new Set<(session: SyncSession) => void>()
  private readonly closedListeners = new Set<
    (sessionId: string, reason: SyncSessionClosedReason) => void
  >()
  private readonly eventListeners = new Map<string, Set<(...payload: unknown[]) => void>>()
  private readonly syncFrameListeners = new Set<(link: string, frame: JsonValue) => void>()
  private readonly syncLinks = new Map<string, FrameLink>()
  private readonly ptys = new Map<string, { handle: PtyHandle; cleanup: () => void }>()
  private oauthCoordinator!: ProviderOAuthCoordinator
  private readonly oauthOwnerId = makeId('ios-bridge')
  private persistInFlight: Promise<void> | null = null
  private persistDirty = false
  private persistError: unknown
  private writeQueue: Promise<void> = Promise.resolve()
  private runningSessions = new Set<string>()
  private readonly pendingDeleteErrors = new Map<string, string>()
  private backgroundController: IosBackgroundController | null = null
  private workspacePaths: NativeWorkspacePaths = { ...DEFAULT_IOS_WORKSPACE_PATHS }

  /**
   * 宿主机原生工作目录（统一经 `@shuvix/chat-protocol/sessionWorkspace` 计算）：
   *  - 项目成员 → 项目原生目录（位于 `<Documents>/Projects/...` 或用户自选的原生目录）；
   *  - 自带快照的会话（知识库管理员、bot、fork、临时子会话）→ `settings.workingDirectory`；
   *  - 普通临时对话 → `<Library/Application Support>/shuvix/temp_workspace/<sessionId>`（对标桌面）。
   */
  private workspaceDirForSession(sessionId: string): string {
    if (!sessionId) return this.workspacePaths.projectsPath
    const session = this.sessionCatalog?.getById(sessionId)
    if (!session) {
      return isSafeWorkspaceId(sessionId)
        ? tempWorkspacePathOf(this.workspacePaths.tempWorkspacesPath, sessionId)
        : this.workspacePaths.projectsPath
    }
    if (session.settings.knowledgeLibrarian) {
      return (
        session.settings.workingDirectory ||
        tempWorkspacePathOf(this.workspacePaths.tempWorkspacesPath, sessionId)
      )
    }
    const projectPath = session.projectId
      ? this.projectService?.getById(session.projectId)?.path
      : undefined
    return resolveSessionWorkingDirectory({
      sessionId,
      projectPath,
      settingsWorkingDirectory: session.settings?.workingDirectory,
      tempWorkspaceFor: (sid) => tempWorkspacePathOf(this.workspacePaths.tempWorkspacesPath, sid)
    })
  }

  /** 为运行在 Unkernel（`ios-alpine`）中的会话计算强制 9p 挂载规格 */
  private mountSpecForSession(sessionId: string): WorkspaceMountSpec {
    const session = sessionId ? this.sessionCatalog?.getById(sessionId) : undefined
    const hostWorkingDirectory = this.workspaceDirForSession(sessionId)
    let mountProjectId: string | undefined = session?.projectId ?? undefined
    if (!mountProjectId && session) {
      const workProjId = projectContextIdOf(session)
      const workProjPath = workProjId ? this.projectService?.getById(workProjId)?.path : undefined
      if (workProjId && workProjPath && workProjPath === hostWorkingDirectory) {
        mountProjectId = workProjId
      }
    }
    return resolveWorkspaceMountSpec({
      hostWorkingDirectory,
      sessionId: sessionId || undefined,
      projectId: mountProjectId,
      tempWorkspaceBase: this.workspacePaths.tempWorkspacesPath
    })
  }

  /** 会话工具与 `<environment>` 所见的工作目录：宿主运行时见原生路径；Unkernel 见强制挂载点 `/workspace/<mountKey>` */
  private executionWorkspaceDirForSession(sessionId: string): string {
    if (!sessionId || this.isHostRuntimeSession(sessionId)) {
      return this.workspaceDirForSession(sessionId)
    }
    return this.mountSpecForSession(sessionId).guestPath
  }

  /** 将 Guest 挂载路径（`/workspace/<mountKey>/…`）映射回 iOS 原生宿主机路径 */
  private mapGuestPathToHost(sessionId: string, guestPath: string): string {
    if (!sessionId || this.isHostRuntimeSession(sessionId)) return guestPath
    const spec = this.mountSpecForSession(sessionId)
    return createWorkspacePathMapper(spec.hostPath, spec.guestPath).toHost(guestPath)
  }

  /** 清理已无人引用的宿主机临时对话工作目录（同步卸载 Unkernel 挂载点） */
  private async removeTempWorkspaceIfUnused(dir: string, owner: string): Promise<void> {
    if (!dir || !owner) return
    if (this.sessionCatalog.has(owner)) return
    const stillReferenced = this.sessionCatalog
      .list()
      .some((row) => row.settings.workingDirectory === dir)
    if (stillReferenced) return
    const spec = resolveWorkspaceMountSpec({
      hostWorkingDirectory: dir,
      sessionId: owner,
      tempWorkspaceBase: this.workspacePaths.tempWorkspacesPath
    })
    await iosUnkernelExecDriver.unmountWorkspace?.(spec.mountKey).catch(() => undefined)
    try {
      const client = await iosHostExecdDriver.ensureClient()
      await client.remove(dir, { recursive: true })
    } catch {
      // Directory may never have been materialized on disk; ignore ENOENT / preview errors.
    }
  }

  private async openIosRegistryFolder(
    channel: string,
    relPath: string
  ): Promise<{ success: boolean }> {
    const fallbackPath = `Documents/shuvix/${relPath}`
    if (Capacitor.isNativePlatform() && typeof ShuviXSystem.openDocumentsFolder === 'function') {
      try {
        const res = await ShuviXSystem.openDocumentsFolder({ relPath })
        if (res?.success) return { success: true }
        showServerPath({
          channel,
          path: res?.path || fallbackPath,
          target: 'folder'
        })
        return { success: true }
      } catch (err) {
        iosAppLog.append('warn', 'app', `openDocumentsFolder(${relPath}) failed: ${String(err)}`)
      }
    }
    showServerPath({ channel, path: fallbackPath, target: 'folder' })
    return { success: true }
  }

  private locateIosFolder(params: LocateFolderParams): { path: string | null } {
    if (!params || typeof params !== 'object') return { path: null }
    if (params.kind === 'knowledgeEntry') {
      const clean = typeof params.path === 'string' ? params.path.replace(/^\/+/, '').trim() : ''
      if (!clean || clean.includes('\\') || clean.split('/').some((seg) => seg === '..')) {
        return { path: null }
      }
      return { path: `Documents/shuvix/knowledge/${clean}` }
    }
    if (
      params.kind === 'agents' ||
      params.kind === 'policies' ||
      params.kind === 'hooks' ||
      params.kind === 'bots' ||
      params.kind === 'knowledge'
    ) {
      return { path: `Documents/shuvix/${params.kind}` }
    }
    return { path: null }
  }

  /**
   * 浏览 iOS 宿主机原生文件系统（起点为原生项目区 `<Documents>/Projects`，最高可上溯至 `<Documents>`），
   * 不再列出 Unkernel 虚拟机内部目录。
   */
  private async listHostDirectories(params?: ListDirectoriesParams): Promise<DirectoryListing> {
    const MAX_DIR_ENTRIES = 500
    const home = this.workspacePaths.projectsPath
    const boundary = this.workspacePaths.documentsPath
    const raw = typeof params?.path === 'string' ? params.path.trim() : ''
    let target: string
    if (!raw || raw === '~') {
      target = home
    } else if (raw.startsWith('~/')) {
      target = resolvePosixPath(home, raw.slice(2))
    } else {
      target = resolvePosixPath(home, raw)
    }
    const parent =
      target === '/' || target === boundary
        ? null
        : (() => {
            const slash = target.lastIndexOf('/')
            return slash <= 0 ? '/' : target.slice(0, slash)
          })()
    try {
      const client = await iosHostExecdDriver.ensureClient()
      if (target === home && typeof client.mkdir === 'function') {
        await client.mkdir(home, { recursive: true }).catch(() => undefined)
      }
      const rawEntries = await client.readdir(target)
      const dirs = rawEntries
        .filter((e) => e.is_dir && (params?.showHidden || !e.name.startsWith('.')))
        .sort((a, b) => a.name.localeCompare(b.name))
      const truncated = dirs.length > MAX_DIR_ENTRIES
      const entries = dirs.slice(0, MAX_DIR_ENTRIES).map((e) => ({
        name: e.name,
        path: target === '/' ? `/${e.name}` : `${target}/${e.name}`
      }))
      return {
        path: target,
        parent,
        home,
        entries,
        ...(truncated ? { truncated: true } : {})
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      const codeMatch = /\b(ENOENT|ENOTDIR|EACCES|EPERM)\b/.exec(msg)
      return {
        path: target,
        parent,
        home,
        entries: [],
        error: codeMatch ? codeMatch[1] : msg
      }
    }
  }

  private async createHostDirectory(params: CreateDirectoryParams): Promise<CreateDirectoryResult> {
    const name = typeof params?.name === 'string' ? params.name.trim() : ''
    if (!isSafeWorkspaceId(name)) {
      return { ok: false, error: 'EINVAL' }
    }
    const home = this.workspacePaths.projectsPath
    const boundary = this.workspacePaths.documentsPath
    const rawParent = typeof params?.parentPath === 'string' ? params.parentPath.trim() : ''
    const parent = rawParent ? resolvePosixPath(home, rawParent) : home
    const insideBoundary =
      parent === boundary ||
      parent.startsWith(boundary === '/' ? '/' : `${boundary}/`) ||
      parent === home ||
      parent.startsWith(home === '/' ? '/' : `${home}/`)
    if (!insideBoundary) {
      return { ok: false, error: 'EACCES' }
    }
    const target = parent === '/' ? `/${name}` : `${parent}/${name}`
    try {
      const client = await iosHostExecdDriver.ensureClient()
      if (typeof client.mkdir !== 'function') {
        return { ok: false, error: 'ENOSYS' }
      }
      await client.mkdir(target, { recursive: false })
      return { ok: true, path: target }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      const codeMatch = /\b(EEXIST|ENOENT|ENOTDIR|EACCES|EPERM)\b/.exec(msg)
      return { ok: false, error: codeMatch ? codeMatch[1] : 'EIO' }
    }
  }

  private aclFor(sessionId: string, workspaceOverride?: string): AclEntry[] {
    if (
      this.sessionCatalog.isSealed(sessionId) ||
      (!this.sessionCatalog.has(sessionId) && !this.ephemeralSessions.has(sessionId))
    )
      return []
    const entries = this.aclService.entriesForDisplay(sessionId)
    if (!workspaceOverride) return entries
    const currentWorkdir = this.workspaceDirForSession(sessionId)
    if (workspaceOverride === currentWorkdir) return entries
    return entries.map((entry) =>
      entry.source === 'workdir' ? { ...entry, target: workspaceOverride } : entry
    )
  }

  private async grantAclConfirmed(
    sessionId: string,
    path: string,
    access: 'read' | 'write'
  ): Promise<AclEntry | null> {
    if (
      this.sessionCatalog.isSealed(sessionId) ||
      !this.sessionCatalog.has(sessionId) ||
      !path.startsWith('/')
    ) {
      return null
    }
    try {
      return await this.aclService.grantPath(sessionId, path, access)
    } catch {
      return null
    }
  }

  private async realPath(path: string): Promise<string> {
    const client = await iosHostExecdDriver.ensureClient()
    return await client.realpath(path, true)
  }

  private botIdentityOf(bot: unknown): string {
    const rec = bot as { name: string; id?: unknown; identity?: unknown }
    if (typeof rec.identity === 'string' && rec.identity.trim()) return rec.identity
    if (typeof rec.id === 'string' && rec.id.trim()) return rec.id
    return rec.name
  }

  private botIdentityForRef(botRef: string): string {
    const lang = this.settings.get('general.language') || 'zh'
    const bots = this.userRegistries?.listBots(lang).bots ?? []
    const found = bots.find((bot) => bot.name === botRef || this.botIdentityOf(bot) === botRef)
    return found ? this.botIdentityOf(found) : botRef
  }

  /** 非默认宿主运行时（'host'，内嵌 shuvix-execd 直读写原生盘）只给知识库管理员等内部会话用 */
  private isHostRuntimeSession(sessionId: string): boolean {
    const row = this.sessionCatalog?.getById(sessionId)
    return !!row?.settings.knowledgeLibrarian || row?.settings.runtimeEnvId === HOST_ENVIRONMENT_ID
  }

  private async execClientForSession(sessionId: string) {
    if (this.isHostRuntimeSession(sessionId)) {
      return await iosHostExecdDriver.ensureClient()
    }
    // 非宿主机运行环境（ios-alpine）：强制将当前会话的宿主机工作目录 9p 挂载进 /workspace/<mountKey>
    const spec = this.mountSpecForSession(sessionId)
    const mounted = await iosUnkernelExecDriver.mountWorkspace(spec.mountKey, spec.hostPath, {
      getHostClient: () => iosHostExecdDriver.ensureClient()
    })
    assertMountedGuestWorkspace(mounted, spec.hostPath)
    return await iosUnkernelExecDriver.ensureClient()
  }

  private async realPathForSession(sessionId: string, path: string): Promise<string> {
    if (!this.isHostRuntimeSession(sessionId)) {
      const client = await this.execClientForSession(sessionId)
      return await client.realpath(path, true)
    }
    const client = await iosHostExecdDriver.ensureClient()
    return await client.realpath(path, true)
  }

  /** 懒装配共享 KnowledgeCore + KnowledgeAgentManager 的 iOS 适配实例（只装配一次） */
  private ensureKnowledgeRuntime(): Promise<IosKnowledgeRuntime> {
    if (this.knowledgeRuntime) return Promise.resolve(this.knowledgeRuntime)
    if (this.knowledgeRuntimePromise) return this.knowledgeRuntimePromise
    const p = (async () => {
      const nativeBase =
        typeof readNativeShuvixBasePath === 'function'
          ? await readNativeShuvixBasePath().catch(() => '')
          : ''
      const baseAbs = (nativeBase || this.workspacePaths.shuvixPath).replace(/\/+$/, '')
      const runtime = new IosKnowledgeRuntime({
        hostBaseAbs: baseAbs || '/host-shuvix',
        getClient: () => iosHostExecdDriver.ensureClient(),
        ephemeral: this.ephemeralSessions,
        getSessionRow: (id) => this.sessionCatalog.getById(id),
        openDurableSession: (id) => this.sessionHost.open(id),
        sessionAgentIdentity: (id, conversationId) => {
          const identity = this.sessionHost.get(id)?.agentIdentity(conversationId)
          return identity
            ? {
                profileName: identity.profileName,
                getModelConfig: () => identity.getModelConfig?.() ?? {}
              }
            : undefined
        },
        closeSession: async (id) => {
          await this.sessionHost.close(id).catch(() => undefined)
        },
        signalsReady: (id) => this.backgroundController?.signalsReady(id) ?? Promise.resolve(),
        isInFront: (id) => this.viewVisible && this.viewedSessionId === id,
        projectById: (id) => this.projectService.getById(id) as never,
        activeProjects: () =>
          this.projectService.list().map((project) => ({
            id: project.id,
            name: project.name
          })) as never,
        activeProjectIdForSession: (id) => this.sessionCatalog.getById(id)?.projectId ?? null,
        projectKnowledgeBases: (id) => {
          const project = this.projectService.getById(id)
          return project?.settings.knowledgeBases
        },
        botKeyOfSession: (id) => {
          const botRef = this.sessionCatalog.getById(id)?.settings.bot
          if (!botRef) return null
          return botKnowledgeKey(this.botIdentityForRef(botRef)) ?? null
        },
        botDisplayNameOf: (key) => {
          const lang = this.settings.get('general.language') || 'zh'
          const bots = this.userRegistries?.listBots(lang).bots ?? []
          const found = bots.find((bot) => botKnowledgeKey(this.botIdentityOf(bot)) === key)
          return found?.name
        },
        emitAppEvent: (event) => this.emitAppEvent(event),
        t: (key, vars) => translateIosKey(this.settings.get('general.language') || 'zh', key, vars),
        language: () => this.settings.get('general.language') || 'zh',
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
        deleteAclCache: (id) => this.aclService.deleteSession(id),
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

  private requestUserInput(sessionId: string, request: InputRequest): Promise<InputResponse> {
    const session = this.sessionHost.get(sessionId)
    return session
      ? session.requestUserInput(request)
      : Promise.reject(new Error(`Session ${sessionId} is not active`))
  }

  private iosLibrarianRemotePorts(): LibrarianRemoteSyncPorts {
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
              this.auxiliaryStores.httpCredentials
            )
          }
        ),
      flushCommits: async () => {
        if (this.knowledgeRuntime) await this.knowledgeRuntime.core.flushKnowledgeChanges()
      },
      log: (level, message) => iosAppLog.append(level, 'knowledge-remote', message)
    }
  }

  /** 共享 isomorphic-git `git` 工具在 iOS 上的挂载（直接对宿主机原生工作目录读写，无需冷启 Unkernel）。 */
  private gitToolRegistration(sessionId: string): ToolRegistration {
    return createGitTool({
      label: 'Git',
      abortError: 'Aborted',
      getEnv: () => ({
        fs: createExecGitFsClient(() => iosHostExecdDriver.ensureClient()) as never,
        dir: this.workspaceDirForSession(sessionId),
        resolveAuthorFallback: async () => ({ name: 'ShuviX', email: 'shuvix@localhost' })
      }),
      resolveDir: async (requested, opts) => {
        const hostDir = this.workspaceDirForSession(sessionId)
        const target = resolvePosixPath(hostDir, this.mapGuestPathToHost(sessionId, requested))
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
              this.auxiliaryStores.httpCredentials
            )
          }
        )
    }) as unknown as ToolRegistration
  }

  /** 按会话装配的共享交互工具；传空 id 只用于工具目录元数据，不会执行。 */
  private interactionTools(sessionId: string): ToolRegistration[] {
    const lang = this.settings.get('general.language') || 'zh'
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
          const session = this.sessionHost.get(sessionId)
          return session ? readTaskList(session, beforeToolCallId) : undefined
        },
        onReadError: (error) =>
          iosAppLog.append('warn', 'update_plan', `readTaskList failed: ${String(error)}`)
      })
    ]
  }

  /** 工具目录与实际装配共用同一份名单，后续交互工具只在这里增加。 */
  private catalogTools(sessionId = ''): ToolRegistration[] {
    const execWorkspaceDir = this.executionWorkspaceDirForSession(sessionId)
    const tools: ToolRegistration[] = [
      ...buildIosRuntimeTools(
        execWorkspaceDir,
        () => this.executionWorkspaceDirForSession(sessionId),
        () => this.execClientForSession(sessionId),
        (e) => {
          const hostPath = this.mapGuestPathToHost(sessionId, e.portPath)
          if (this.isHostRuntimeSession(sessionId)) {
            this.knowledgeRuntime?.recordFileToolChange({ ...e, portPath: hostPath })
          }
          if (sessionId) {
            const root = this.workspaceDirForSession(sessionId)
            this.emitAppEvent({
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
    if (this.subAgentManager && this.userRegistries) {
      const lang = this.settings?.get('general.language') || 'zh'
      tools.push(
        createDispatchAgentTool({
          sessionId,
          manager: this.subAgentManager,
          registry: this.userRegistries.asSubAgentRegistry(lang),
          abortError: 'Aborted'
        })
      )
      tools.push(
        new SessionTool(
          createIosSessionToolHost({
            sessionId,
            label: translateIosKey(lang, BUILTIN_TOOL_PRESENTATIONS.session.labelKey),
            sessionCatalog: this.sessionCatalog,
            openSession: (sid) => this.sessionHost.open(sid),
            getSession: (sid) => this.sessionHost.get(sid),
            entryCallbacks: (sid) => this.sessionEntryCallbacks(sid),
            security: (sid) => this.securityFor(sid),
            projectFacts: (projectId) => {
              const project = projectId ? this.projectService.getById(projectId) : undefined
              return {
                id: projectId ?? '',
                name: project?.name ?? '',
                path: project?.path ?? ''
              }
            },
            createSubSessionRow: async ({ id, parentId, title, agentProfile }) => {
              const parent = this.sessionCatalog.getById(parentId)
              const projectId = parent?.projectId ?? null
              // 无项目子会话继承父会话的宿主机临时工作区（与桌面 sessionService.ts 同一口径）
              const inheritedWorkdir = !projectId
                ? this.workspaceDirForSession(parentId)
                : undefined
              const created = await this.sessionCatalog.createSession({
                id,
                ...(title?.trim() ? { title: title.trim() } : {}),
                defaultTitle: 'Sub-session',
                projectId,
                parentId,
                settings: {
                  enabledTools: parent?.settings.enabledTools ?? [],
                  runtimeEnvId: this.resolveRuntimeEnvId(parent?.settings.runtimeEnvId),
                  ...(inheritedWorkdir ? { workingDirectory: inheritedWorkdir } : {}),
                  ...(agentProfile ? { agentProfile } : {})
                }
              })
              await this.aclService.initializeSession(created.id, {
                sessionId: parentId,
                fork: false
              })
              await this.unreadAndCalendar.dayPrompts.recordSessionCreated(
                created.id,
                created.createdAt
              )
              this.emitAppEvent({ type: 'session.configChanged', sessionId: created.id })
              return { id: created.id, title: created.title }
            },
            renameSessionRow: async (sid, title) => {
              const changed = await this.sessionCatalog.autoTitleIfDefault(sid, title)
              if (!changed) await this.sessionCatalog.rename(sid, title, 'auto')
              this.emit('agent:event', {
                type: 'session_title_updated',
                sessionId: sid,
                title
              })
            },
            moveSessionProject: async (sid, projectId) => {
              const changed = await this.sessionCatalog.changeProject(sid, projectId)
              if (changed) {
                this.emitAppEvent({ type: 'session.configChanged', sessionId: sid })
              }
              return changed
            }
          })
        )
      )
    }
    if (this.knowledgeRuntime) {
      tools.push(this.knowledgeRuntime.knowledgeToolRegistration(sessionId))
      tools.push(this.knowledgeRuntime.librarianNextTool())
    }
    return tools
  }

  /**
   * 自动审查接缝实现（与桌面共用 agent-runtime 的 createPermissionReviewService）：
   * 宿主只供给生效 hook 的 agent 名单、durable 转写摘要（只 peek）、父会话 id 与 `hookRunner.decide`。
   */
  private permissionReview(): PermissionReviewService {
    this.permissionReviewService ??= createPermissionReviewService({
      reviewerAgentNames: () => {
        const lang = this.settings.get('general.language') || 'zh'
        return agentsBoundToTrigger(
          this.userRegistries.listHooksForEngine(lang, this.mdMeta),
          'permission.request'
        )
      },
      readTranscript: async (sessionId) => {
        const session = await this.sessionHost.peek(sessionId)
        if (!session) return []
        return (await readTranscriptDigest(session)).items
      },
      parentSessionIdOf: (sessionId) => this.sessionCatalog.getById(sessionId)?.parentId,
      decide: (payload, opts) => this.hookRunner.decide('permission.request', payload, opts),
      onReviewingChange: ({ sessionId, toolCallId, taskId, reviewing }) =>
        this.emit('agent:event', {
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

  private securityFor(sessionId: string, workspaceOverride?: string): SecurityContext {
    const workspaceDir = workspaceOverride ?? this.workspaceDirForSession(sessionId)
    return createIosSecurityContext({
      sessionId,
      workspaceDir,
      language: () => this.settings.get('general.language') || 'zh',
      aclEntries: () => this.aclFor(sessionId, workspaceDir),
      getUserPolicies: () => this.userRegistries?.getUserPolicies() ?? [],
      isPolicyDisabled: (objectId) => this.mdMeta?.isDisabled(objectId) ?? false,
      persistGrant: (mode, path) => {
        void this.grantAclConfirmed(sessionId, path, mode)
      },
      persistSessionGrant: (mode, targetSessionId) => {
        void this.aclService.grantSession(sessionId, targetSessionId, mode).catch(() => undefined)
      },
      requestUserInput: (request) => this.requestUserInput(sessionId, request),
      onPermissionRequest: (event, signal) =>
        this.permissionReview().reviewPermissionRequest(event, signal),
      isReviewerProfile: (profileName) =>
        this.permissionReview().isReviewerAgent(profileName, 'spawned'),
      agentIdentityOf: (conversationId) =>
        conversationId === undefined
          ? undefined
          : this.sessionHost.get(sessionId)?.agentIdentity(conversationId),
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

  private policyProviderName(piProviderId: string): string {
    for (const row of this.providerService.listAll()) {
      const id = piProviderIdOf({
        id: row.id,
        name: row.name,
        isBuiltin: row.isBuiltin === 1
      })
      if (id === piProviderId) return row.isBuiltin ? (id ?? row.name) : row.name
    }
    return piProviderId
  }

  private pendingDeletionKey(record: PendingSessionDeletion): string {
    return `${record.scopeProjectId ?? ''}\u0000${record.sessionIds.join(',')}`
  }

  private releaseSealed(ids: readonly string[]): void {
    const keep = new Set<string>()
    for (const record of this.data.pendingSessionDeletions) {
      for (const sid of record.sessionIds) keep.add(sid)
    }
    this.sessionCatalog.unseal(ids.filter((sid) => !keep.has(sid)))
  }

  private pendingDeletionCoversAny(sessionId: string): boolean {
    return this.data.pendingSessionDeletions.some((record) => record.sessionIds.includes(sessionId))
  }

  private findPendingDeletionForDelete(
    id: string,
    scope?: { projectId: string }
  ): PendingSessionDeletion | undefined {
    return this.data.pendingSessionDeletions.find((record) => {
      if (!record.sessionIds.includes(id)) return false
      if (!scope) return true
      return record.scopeProjectId === scope.projectId
    })
  }

  private async recordPendingDeletion(record: PendingSessionDeletion): Promise<void> {
    const run = this.writeQueue.then(async () => {
      const key = this.pendingDeletionKey(record)
      const next: PersistedIosData = {
        ...this.data,
        pendingSessionDeletions: [...this.data.pendingSessionDeletions, record]
      }
      const snapshot = this.serializeState(next)
      try {
        await this.writeStateSnapshot(snapshot)
        this.persistError = undefined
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
        this.persistError = err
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

  private async finalizeDeletedSessionState(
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
        await this.writeStateSnapshot(snapshot)
        this.persistError = undefined
        this.data = {
          ...this.data,
          unreadSessionIds: this.data.unreadSessionIds.filter((id) => !removed.has(id)),
          aclEntries: this.data.aclEntries.filter((entry) => !removed.has(entry.sessionId)),
          pendingSessionDeletions: this.data.pendingSessionDeletions.filter(
            (candidate) => this.pendingDeletionKey(candidate) !== key
          )
        }
      } catch (err) {
        this.persistError = err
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

  private async runPreparedDeletion(
    plan: SessionDeletionPlan,
    record: PendingSessionDeletion
  ): Promise<void> {
    const eligibleIds = plan.sessionIds.filter((sessionId) => {
      const row = this.sessionCatalog.getById(sessionId)
      if (!row) return true
      return isSessionInDeletionScope(row, record.scopeProjectId ?? null)
    })
    // 删行之前记下待清理的宿主机临时工作区候选（会话自身 + 借用的 fork/父会话临时目录）
    const tempWorkspaceCandidates = new Map<string, string>()
    for (const sessionId of eligibleIds) {
      if (isSafeWorkspaceId(sessionId)) {
        tempWorkspaceCandidates.set(
          sessionId,
          tempWorkspacePathOf(this.workspacePaths.tempWorkspacesPath, sessionId)
        )
      }
      const borrowed = this.sessionCatalog.getById(sessionId)?.settings.workingDirectory
      const owner = tempWorkspaceOwnerOf(borrowed, this.workspacePaths.tempWorkspacesPath)
      if (borrowed && owner && !tempWorkspaceCandidates.has(owner)) {
        tempWorkspaceCandidates.set(owner, borrowed)
      }
    }
    for (const sessionId of eligibleIds) {
      this.hookRunner?.abortSession(sessionId)
      this.taskRegistry.killBySession(sessionId)
      await this.viewServer.deleteSession(sessionId)
      await this.sessionHost.delete(sessionId)
      await this.aclService?.deleteSession(sessionId)
      await this.fileLibrary?.deleteLinksOfTarget('session', sessionId).catch(() => undefined)
      await this.auxiliaryStores?.httpLogs.deleteBySessionId(sessionId).catch(() => undefined)
      await this.unreadAndCalendar?.unread.forgetSession(sessionId)
      await this.unreadAndCalendar?.dayPrompts.forgetSession(sessionId)
    }
    await this.sessionCatalog.deletePreparedDeletion(plan)
    await this.finalizeDeletedSessionState(eligibleIds, record)
    this.releaseSealed(record.sessionIds)
    this.pendingDeleteErrors.delete(this.pendingDeletionKey(record))
    for (const [owner, dir] of tempWorkspaceCandidates) {
      await this.removeTempWorkspaceIfUnused(dir, owner)
    }
  }

  private async deleteSession(id: string, scope?: { projectId: string }): Promise<void> {
    const existingPending = this.findPendingDeletionForDelete(id, scope)
    if (existingPending) {
      const plan: SessionDeletionPlan = {
        rootSessionId: existingPending.sessionIds.at(-1) ?? id,
        scopeProjectId: existingPending.scopeProjectId ?? null,
        sessionIds: [...existingPending.sessionIds]
      }
      await this.runPreparedDeletion(plan, existingPending)
      return
    }
    if (this.sessionCatalog.isSealed(id)) {
      throw new Error(`Session ${id} deletion is already in progress`)
    }
    const plan = await this.sessionCatalog.prepareDeletion(id, {
      scopeProjectId: scope?.projectId ?? null,
      fence: {
        seal: (nextPlan) => {
          if (nextPlan.sessionIds.some((sessionId) => this.sessionCatalog.isSealed(sessionId))) {
            throw new Error('Session tree deletion is already in progress')
          }
          this.sessionCatalog.seal(nextPlan.sessionIds)
        }
      }
    })
    if (!plan) return
    const pendingRecord = pendingDeletionFromPlan(plan, Date.now())
    try {
      await this.recordPendingDeletion(pendingRecord)
    } catch (error) {
      this.releaseSealed(plan.sessionIds)
      throw error
    }
    try {
      await this.runPreparedDeletion(plan, pendingRecord)
    } catch (error) {
      const key = this.pendingDeletionKey(pendingRecord)
      this.pendingDeleteErrors.set(key, error instanceof Error ? error.message : String(error))
      iosAppLog.append(
        'error',
        'session-delete',
        `pending deletion failed (${key}): ${error instanceof Error ? error.message : String(error)}`
      )
      throw error
    }
  }

  private async recoverPendingDeletions(): Promise<void> {
    for (const record of [...this.data.pendingSessionDeletions]) {
      this.sessionCatalog.seal(record.sessionIds)
    }
    for (const record of [...this.data.pendingSessionDeletions]) {
      try {
        const plan: SessionDeletionPlan = {
          rootSessionId: record.sessionIds.at(-1) ?? '',
          scopeProjectId: record.scopeProjectId ?? null,
          sessionIds: [...record.sessionIds]
        }
        await this.runPreparedDeletion(plan, record)
      } catch (error) {
        const key = this.pendingDeletionKey(record)
        this.pendingDeleteErrors.set(key, error instanceof Error ? error.message : String(error))
        iosAppLog.append(
          'error',
          'session-delete',
          `pending deletion recovery failed (${key}): ${error instanceof Error ? error.message : String(error)}`
        )
      }
    }
  }

  private listSessionMembers(projectId: string): Array<{ id: string; parentId: string | null }> {
    const members = this.sessionCatalog.listMembers(projectId)
    const ids = new Set(members.map((member) => member.id))
    for (const record of this.data.pendingSessionDeletions) {
      if (record.scopeProjectId !== projectId) continue
      const rootId = record.sessionIds.at(-1)
      if (!rootId || ids.has(rootId)) continue
      ids.add(rootId)
      members.push({ id: rootId, parentId: null })
    }
    return members
  }

  private projectPorts(): ProjectHostPorts {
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
        this.sessionCatalog.updateWorkProjectDirectory(projectId, path),
      publish: () => this.emitAppEvent({ type: 'project.changed' })
    }
  }

  async init(): Promise<void> {
    installIosNativeFetch()

    if (Capacitor.isNativePlatform() && typeof readNativeWorkspacePaths === 'function') {
      try {
        this.workspacePaths = await readNativeWorkspacePaths()
      } catch (err) {
        iosAppLog.append(
          'warn',
          'workspace',
          `failed to read native workspace paths; using defaults: ${err instanceof Error ? err.message : String(err)}`
        )
      }
    }

    this.settings = await createIosSettingsStore(DEFAULT_SETTINGS)

    const raw = await readHostText(STATE_FILE)
    if (raw !== null) {
      let parsedUnknown: unknown
      try {
        parsedUnknown = JSON.parse(raw)
      } catch {
        parsedUnknown = null
      }
      if (parsedUnknown && typeof parsedUnknown === 'object' && !Array.isArray(parsedUnknown)) {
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
    }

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
        getAuth: async (piId) => {
          const result = await this.registry.models.getAuth(piId)
          return result
        }
      },
      capabilityResolver: getIosLiteLLMResolver(),
      onDiagnostic: (event) =>
        iosAppLog.append(
          'warn',
          'provider',
          `${event.operation}${event.providerId ? `[${event.providerId}]` : ''}: ${event.message}`
        )
    })

    this.mdMeta = await createIosMdMetaStore()
    this.fileLibrary = await createIosFileLibraryStore()
    this.triggerLogs = await createIosTriggerLogStore()
    this.mcpRuntime = await createIosMcpRuntime()
    this.auxiliaryStores = await createIosAuxiliaryStores()
    this.mcpRuntime.registerBuiltin('ssh', (scope, transport) =>
      createSharedSshMcpServer(
        {
          backend: createIosSshBackend(scope.sessionId, this.auxiliaryStores.sshCredentials),
          security: () =>
            this.securityFor(scope.sessionId, this.workspaceDirForSession(scope.sessionId)),
          resolveLocalPath: (localPath) =>
            resolvePosixPath(this.workspaceDirForSession(scope.sessionId), localPath)
        },
        transport
      )
    )
    this.userRegistries = new IosUserRegistries()
    await this.userRegistries.initialize()
    queueMicrotask(() => {
      void this.ensureKnowledgeRuntime().catch((err) => {
        iosAppLog.append(
          'warn',
          'knowledge',
          `knowledge runtime warm-up deferred: ${err instanceof Error ? err.message : String(err)}`
        )
      })
    })
    this.projectService = await createIosProjectService(this.projectPorts())
    this.sessionCatalog = await createIosSessionCatalog({
      membership: {
        admitMembership: (targets, options) => this.projectService.admitMembership(targets, options)
      },
      publishEvent: (event) => this.emitAppEvent(event)
    })
    this.sessionCatalog.setEphemeralLookup((id) => this.ephemeralSessions.rows.get(id))
    this.aclService = await createIosSessionAclService({
      isEphemeralSession: (sessionId) => this.ephemeralSessions.has(sessionId),
      sessionExists: (sessionId) =>
        !this.sessionCatalog.isSealed(sessionId) &&
        (this.sessionCatalog.has(sessionId) || this.ephemeralSessions.has(sessionId)),
      derivePathEntries: (sessionId) => [
        {
          source: 'workdir',
          sourceKey: '',
          target: this.workspaceDirForSession(sessionId),
          access: 'write'
        },
        {
          source: 'system',
          sourceKey: 'tmp',
          target: '/tmp',
          access: 'write'
        },
        ...(this.knowledgeRuntime?.knowledgeAclEntriesFor(sessionId) ?? [])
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
    for (const record of this.data.pendingSessionDeletions) {
      this.sessionCatalog.seal(record.sessionIds)
    }

    // 运行环境设置由共享 SettingsStore 提供；旧 ios-state.settings 不读取也不迁移。
    const storedDefaultEnv =
      this.settings.get(DEFAULT_RUNTIME_ENV_SETTING_KEY) ??
      this.settings.get('general.defaultRuntimeEnv')
    const resolvedDefaultEnv = this.resolveRuntimeEnvId(storedDefaultEnv)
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
        if (Capacitor.isNativePlatform()) {
          await ShuviXSystem.openExternal({ url })
        } else if (typeof window !== 'undefined') {
          window.open(url, '_blank', 'noopener,noreferrer')
        }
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

    const redaction = await createIosRedactionHost((message) =>
      iosAppLog.append('error', 'redaction', message)
    )
    const wrapToolForSession = (tool: ToolRegistration, sessionId: string): ToolRegistration =>
      wrapIosTool(tool, {
        sessionId,
        workspaceDir: () => this.executionWorkspaceDirForSession(sessionId),
        mapGuestPath: (guestPath) => this.mapGuestPathToHost(sessionId, guestPath),
        redaction: () => this.sessionHost.get(sessionId)?.redaction,
        security: (workspaceDir) => this.securityFor(sessionId, workspaceDir),
        realPath: (path) => this.realPathForSession(sessionId, path),
        onRedactionError: (message) => iosAppLog.append('error', 'redaction', message),
        onPathError: (message) => iosAppLog.append('warn', 'security', message)
      })
    const toolHost: ToolHost = {
      buildBuiltinTools: ({ sessionId }) =>
        this.catalogTools(sessionId).map((tool) => wrapToolForSession(tool, sessionId)),
      resolveAgentTools: async ({ rootSessionId, mcpCallers, codemodeActive, extraTools }) => {
        const session = this.sessionCatalog.getById(rootSessionId)
        const project = session?.projectId
          ? this.projectService.getById(session.projectId)
          : undefined
        const baseOverlay = session?.settings?.enabledTools ?? project?.settings.enabledTools ?? []
        const overlay = codemodeActive ? [...new Set([...baseOverlay, 'mcp:ssh'])] : baseOverlay
        const mcp =
          overlay.length > 0 && this.mcpRuntime
            ? await this.mcpRuntime.resolveServersForOverlay(
                overlay,
                mcpCallers,
                rootSessionId,
                codemodeActive
              )
            : []
        return {
          sandboxed: true,
          ...(mcp.length > 0 ? { mcp } : {}),
          // 附加工具（派生 agent 结果契约的 next）：运行时实例化交来，与桌面一致包好原样透传
          ...(extraTools?.length
            ? { extraTools: extraTools.map((tool) => wrapToolForSession(tool, rootSessionId)) }
            : {})
        }
      },
      rebuildAgentTools: (record, ctx) => {
        const extra = ctx.extraTools?.length
          ? { extraTools: ctx.extraTools.map((tool) => wrapToolForSession(tool, ctx.sessionId)) }
          : {}
        const mcpEntries = Object.entries(record.mcp ?? {})
        if (mcpEntries.length === 0 || !this.mcpRuntime) return extra
        const codemodeActive =
          Array.isArray(record.extensions) && record.extensions.includes('pi.codemode')
        const mcpCallers: ToolRegistration['callers'] | undefined = record.codemodeMcpOnly
          ? ['tools']
          : undefined
        const mcp = mcpEntries
          .map(([server, declarations]) => {
            const effectiveCallers = resolveCodemodeMcpCallers(server, {
              codemodeActive,
              mcpCallers
            })
            const tools = this.mcpRuntime!.manager.registrationsFromDeclarations(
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
          ...(mcp.length > 0 ? { mcp } : {}),
          ...extra
        }
      }
    }

    const modelCatalog: ModelCatalog = {
      registry: this.registry,
      port: credPort
    }

    const sessionStorage = createIosSessionStorage(this.knownStorages)

    this.taskRegistry = createTaskRegistry({
      broadcast: (task) =>
        this.emit('agent:event', { type: 'bg_task', sessionId: task.sessionId, task }),
      deliver: (sessionId, text) => {
        void (async () => {
          const ds = this.sessionHost.get(sessionId) ?? (await this.sessionHost.peek(sessionId))
          if (!ds) return
          await this.backgroundController?.signalsReady(sessionId)
          if (this.runningSessions.has(sessionId)) {
            await ds.steer(text, this.sessionEntryCallbacks(sessionId)).catch(() => undefined)
          } else {
            await ds.submitUser(text, this.sessionEntryCallbacks(sessionId)).catch(() => undefined)
          }
        })()
      }
    })
    const rawSessionHost = createSessionHost({
      models: this.registry.models,
      modelCatalog,
      toolHost,
      codemode: createCodemodeHostConfig({
        sandbox: getIosCodemodeSandbox(),
        getSetting: (key) => this.settings.get(key),
        defaultMcpServers: ['ssh']
      }),
      redaction,
      redactionPolicy: (request) =>
        egressDecisionOf(
          this.securityFor(request.sessionId),
          this.policyProviderName(request.provider),
          request.model
        ),
      resolveAgentConfig: (sessionId): AgentConfig => this.resolveAgentConfigFor(sessionId),
      promptBlocks: (ctx) => {
        const rootSid = ctx.rootSessionId ?? ctx.sessionId
        const lang = this.settings.get('general.language') === 'en' ? 'en' : 'zh'
        return {
          environment: renderEnvironment(lang, {
            workingDirectory: this.executionWorkspaceDirForSession(rootSid),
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
          const session = this.sessionCatalog.getById(rootSessionId)
          const project = session?.projectId
            ? this.projectService.getById(session.projectId)
            : undefined
          const text = project?.systemPrompt?.trim()
          return text ? text : null
        },
        resolveBotContext: (rootSessionId) => {
          const session = this.sessionCatalog.getById(rootSessionId)
          const botName = session?.settings.bot
          if (!botName) return null
          const lang = this.settings.get('general.language') || 'zh'
          return this.userRegistries.resolveBotContext(botName, lang)
        },
        resolveKnowledgeBases: async (rootSessionId) => {
          try {
            const rt = await this.ensureKnowledgeRuntime()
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
        if (this.ephemeralSessions.has(sessionId)) {
          return ephemeralStorageView(this.ephemeralSessions, sessionId)
        }
        if (!this.sessionCatalog.has(sessionId) || this.sessionCatalog.isSealed(sessionId)) {
          throw new Error(`Session ${sessionId} is not available`)
        }
        return sessionStorage.openStorage(sessionId)
      },
      storageExists: (sessionId) =>
        this.ephemeralSessions.has(sessionId)
          ? true
          : this.sessionCatalog.has(sessionId) && !this.sessionCatalog.isSealed(sessionId)
            ? sessionStorage.storageExists(sessionId)
            : false,
      deleteStorage: (sessionId) => {
        if (
          this.ephemeralSessions.has(sessionId) ||
          this.ephemeralSessions.retired.has(sessionId)
        ) {
          this.ephemeralSessions.storages.delete(sessionId)
          return Promise.resolve()
        }
        return sessionStorage.deleteStorage(sessionId)
      },
      isEphemeral: (sessionId) => this.ephemeralSessions.has(sessionId),
      isPinned: (sid) =>
        (this.taskRegistry?.runningCount(sid) ?? 0) > 0 ||
        (this.viewServer?.hasSubscribers(sid) ?? false),
      eventSink: {
        broadcast: (event: ChatEvent) => {
          this.emit('agent:event', event)
          void this.unreadAndCalendar?.unread.observe(event)
        }
      },
      onSessionOpened: (session: DurableSession) => {
        this.subAgentManager?.indexSession(session)
        this.backgroundController?.sessionOpened(session)
        for (const fn of [...this.openedListeners]) {
          try {
            fn(session)
          } catch {
            // ignore
          }
        }
      },
      onSessionClosed: (sessionId, reason) => {
        this.subAgentManager?.onSessionClosed(sessionId, reason)
        this.backgroundController?.sessionClosed(sessionId, reason)
        void this.mcpRuntime?.closeSession(sessionId)
        for (const fn of [...this.closedListeners]) {
          try {
            fn(sessionId, reason)
          } catch {
            // ignore
          }
        }
      },
      onRunStateChange: (sid, state) => {
        if (state !== 'idle') this.runningSessions.add(sid)
        else this.runningSessions.delete(sid)
        this.backgroundController?.noteRunState(sid, state)
        this.emit('agent:event', {
          type: 'run_state_changed',
          sessionId: sid,
          state
        })
      },
      onLockChange: (sid) => {
        this.emitAppEvent({ type: 'session.configChanged', sessionId: sid })
      },
      today: () => localDate()
    })

    this.sessionHost = installLibrarianRemoteSync(this.wrapSessionHost(rawSessionHost), {
      resolveLibrarianDir: (sessionId) => {
        const row = this.sessionCatalog?.getById(sessionId)
        return row?.settings.knowledgeLibrarian ? this.workspaceDirForSession(sessionId) : undefined
      },
      ports: this.iosLibrarianRemotePorts()
    })

    this.subAgentManager = createSubAgentManager({
      sessions: this.sessionHost,
      broadcast: (event) => this.emit('agent:event', event),
      tasks: this.taskRegistry
    })

    this.hookRunner = createHookRunner({
      manager: this.subAgentManager,
      listHooks: () => {
        const lang = this.settings.get('general.language') || 'zh'
        return this.userRegistries.listHooksForEngine(lang, this.mdMeta)
      },
      resolveAgentProfile: (name) => {
        const lang = this.settings.get('general.language') || 'zh'
        const profile =
          this.userRegistries.resolveAgentProfile(name, lang, this.mdMeta) ??
          resolveIosBuiltinAgentProfile(name, lang, this.mdMeta)
        return profile ? toInProcessAgentType(profile) : null
      },
      resolveRunModel: ({ sessionId }) =>
        resolveHookRunModel({
          session: this.sessionHost.get(sessionId),
          catalog: modelCatalog,
          selection: () => {
            const row = this.sessionCatalog.getById(sessionId)
            if (!row) return null
            const def = this.resolveDefaultModel()
            const provider = row.settings.model?.provider ?? def.provider
            const modelId = row.settings.model?.modelId ?? def.model
            return {
              model: provider && modelId ? { provider, modelId } : null,
              thinkingLevel: (row.settings.thinkingLevel as ThinkingLevel | undefined) ?? 'off',
              capabilities: provider && modelId ? this.capabilitiesOf(provider, modelId) : {}
            }
          }
        }),
      isInterrupted: ({ sessionId }) => this.sessionHost.get(sessionId)?.isInterrupted() === true,
      env: { host: 'ios', platform: 'ios' },
      logger: {
        info: (m) => iosAppLog.append('info', 'hook', m),
        warn: (m) => iosAppLog.append('warn', 'hook', m),
        error: (m) => iosAppLog.append('error', 'hook', m)
      }
    })

    this.viewServer = createViewServer({
      host: {
        get sealed() {
          return false
        },
        peek: (sid) => this.sessionHost.peek(sid),
        onSessionOpened: (listener) => {
          this.openedListeners.add(listener)
          return () => this.openedListeners.delete(listener)
        },
        onSessionClosed: (listener) => {
          this.closedListeners.add(listener)
          return () => this.closedListeners.delete(listener)
        }
      },
      // 派生 agent 的 AgentView 订阅（后台任务详情、子代理转写）靠它路由到根会话与对话；
      // 漏接时 viewServer 对所有 agent 目标一律抛 not_found，面板只剩 register/end 余项与 result 兜底
      resolveAgent: (agentId) => this.subAgentManager?.locate(agentId),
      authorize: () => true,
      logger: {
        info: (m) => iosAppLog.append('info', 'view', m),
        warn: (m) => iosAppLog.append('warn', 'view', m),
        error: (m) => iosAppLog.append('error', 'view', m)
      }
    })

    await this.recoverPendingDeletions()

    const backgroundNativePort = Capacitor.isNativePlatform()
      ? createIosBackgroundNativePort()
      : createNoopBackgroundNativePort()
    this.backgroundController = new IosBackgroundController({
      native: backgroundNativePort,
      isSessionInFront: (sessionId) => this.viewVisible && this.viewedSessionId === sessionId,
      sessionTitle: (sessionId) => {
        const title = this.sessionCatalog.getById(sessionId)?.title
        return title && title.trim() ? title : undefined
      },
      sessionAvailable: (sessionId) =>
        this.sessionCatalog.has(sessionId) && !this.sessionCatalog.isSealed(sessionId),
      isKeepAliveEnabled: () => this.settings.get('ios.backgroundKeepAlive') !== 'false',
      notificationEnabled: (kind: AgentNotificationKind) =>
        this.settings.get(notificationSettingKey(kind)) !== 'false',
      t: (key, vars) => {
        const lang = this.settings.get('general.language') || 'zh'
        const template = translateIosKey(lang, key)
        if (!vars) return template
        return template.replace(/\{\{(\w+)\}\}/g, (whole, name: string) =>
          Object.prototype.hasOwnProperty.call(vars, name) ? String(vars[name]) : whole
        )
      },
      openSessionInUi: (sessionId) => {
        const listeners = this.eventListeners.get('notification:open-session')
        if (!listeners || listeners.size === 0) return false
        this.emit('notification:open-session', sessionId)
        return true
      },
      resumeIfInterrupted: async (sessionId) => {
        if (!this.sessionCatalog.has(sessionId) || this.sessionCatalog.isSealed(sessionId))
          return false
        const ds = await this.sessionHost.open(sessionId)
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
    await this.backgroundController.init()
    setTimeout(() => {
      void this.backgroundController?.recoverInterruptedAfterReload()
    }, 800)

    // Forward Alpine sandbox lifecycle status into UI runtimeEnv store
    iosUnkernelExecDriver.onStatusChange((st) => {
      this.emit('runtimeEnv:status', sandboxStatusToEnvStatus(st))
    })

    // Install lifecycle persistence only after the whole host is usable. A failed startup must not
    // flush a default/partial snapshot over the user's remaining ios-state.json on backgrounding.
    if (typeof window !== 'undefined') {
      window.addEventListener('shuvixBackground', () => {
        iosAppLog.append('info', 'lifecycle', 'app entered background, flushing state & syncing VM')
        this.retryProviderMaintenance()
        void this.persist()
        void iosUnkernelExecDriver.sync()
      })
      window.addEventListener('shuvixMemoryWarning', () => {
        iosAppLog.append('warn', 'lifecycle', 'received iOS memory warning')
        if (
          this.runningSessions.size === 0 &&
          iosUnkernelExecDriver.getStatus().phase === 'running'
        ) {
          iosAppLog.append('warn', 'lifecycle', 'stopping idle Unkernel VM to free memory')
          void iosUnkernelExecDriver.stop()
        }
      })
    }
  }

  private async writeStateSnapshot(snapshot: string): Promise<void> {
    await writeHostText(STATE_FILE, snapshot)
  }

  private cloneStateData(data: PersistedIosData): PersistedIosData {
    return JSON.parse(JSON.stringify(data)) as PersistedIosData
  }

  private retryProviderMaintenance(): void {
    if (this.providerService) void this.providerService.retryPendingSideEffects()
  }

  private async settleProviderSideEffects(): Promise<void> {
    if (this.providerService?.hasPendingSideEffects()) {
      await this.providerService.retryPendingSideEffects()
    }
  }

  private serializeState(data: PersistedIosData = this.data): string {
    const snapshot: Record<string, unknown> = { ...data }
    if (data.pendingSessionDeletions.length === 0) delete snapshot.pendingSessionDeletions
    return JSON.stringify(snapshot, null, 2)
  }

  private wrapSessionHost(host: SessionHost): SessionHost {
    const open = host.open.bind(host)
    const peek = host.peek.bind(host)
    const get = host.get.bind(host)
    const openSessionIds = host.openSessionIds.bind(host)
    host.open = async (sessionId: string) => {
      if (this.sessionCatalog.isSealed(sessionId)) {
        throw new Error(`Session ${sessionId} is being deleted`)
      }
      if (!this.sessionCatalog.has(sessionId)) {
        throw new Error(`Session ${sessionId} does not exist`)
      }
      // 打开会话前确保共享 KnowledgeCore / KnowledgeAgentManager 实例在位（同步构造即可）；管理员另等手册落盘与快照预热
      if (this.sessionCatalog.getById(sessionId)?.settings.knowledgeLibrarian) {
        await this.ensureKnowledgeRuntime().then((rt) => rt.init())
      } else if (!this.knowledgeRuntime) {
        void this.ensureKnowledgeRuntime().catch(() => undefined)
      }
      const session = await open(sessionId)
      await this.backgroundController?.signalsReady(sessionId)
      return session
    }
    host.peek = async (sessionId: string) => {
      if (!this.sessionCatalog.has(sessionId) || this.sessionCatalog.isSealed(sessionId)) {
        return undefined
      }
      return await peek(sessionId)
    }
    host.get = (sessionId: string) => {
      if (!this.sessionCatalog.has(sessionId) || this.sessionCatalog.isSealed(sessionId)) {
        return undefined
      }
      return get(sessionId)
    }
    host.openSessionIds = () =>
      openSessionIds().filter(
        (sessionId) =>
          this.sessionCatalog.has(sessionId) && !this.sessionCatalog.isSealed(sessionId)
      )
    return host
  }

  private writeStateNow(): Promise<void> {
    const run = this.writeQueue.then(async () => {
      const snapshot = this.serializeState()
      try {
        await this.writeStateSnapshot(snapshot)
        this.persistError = undefined
      } catch (err) {
        this.persistError = err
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

  private persist(): Promise<void> {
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
      // A caller may have marked the state dirty after the loop condition was evaluated.
      if (this.persistDirty) void this.persist()
    })
    this.persistInFlight = flush
    return flush
  }

  /**
   * Run a state change against a draft inside the serialized metadata slot. The draft is only
   * published to confirmed memory, authorization reads and events after the state file write
   * succeeds; a failed or pending slot never leaks into other reads or queued writes.
   */
  private runStateTransaction<T>(apply: (draft: PersistedIosData) => StateChange<T>): Promise<T> {
    const run = this.writeQueue.then(async () => {
      const draft = this.cloneStateData(this.data)
      const change = apply(draft)
      if (!change.changed) {
        change.commit?.()
        return change.result
      }
      const snapshot = this.serializeState(draft)
      try {
        await this.writeStateSnapshot(snapshot)
        this.persistError = undefined
        this.data = draft
        change.commit?.()
        return change.result
      } catch (err) {
        this.persistError = err
        const msg = err instanceof Error ? err.message : String(err)
        iosAppLog.append('error', 'persist', `failed to write ${STATE_FILE}: ${msg}`)
        try {
          change.rollback?.()
        } catch (rollbackError) {
          iosAppLog.append(
            'error',
            'persist',
            `rollback after failed write errored: ${
              rollbackError instanceof Error ? rollbackError.message : String(rollbackError)
            }`
          )
        }
        throw err
      }
    })
    this.writeQueue = run.then(
      () => undefined,
      () => undefined
    )
    return run
  }

  private emit(channel: string, ...payload: unknown[]): void {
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

  private emitAppEvent(event: AppEvent): void {
    this.emit('app:event', event)
  }

  private resolveAgentConfigFor(
    sessionId: string,
    override?: { enabledTools?: readonly string[]; provider?: string; model?: string }
  ): AgentConfig {
    const session = this.sessionCatalog.getById(sessionId)
    const project = session?.projectId ? this.projectService.getById(session.projectId) : undefined
    const workspaceDir = this.workspaceDirForSession(sessionId)
    const def = this.resolveDefaultModel()
    const provider = override?.provider ?? session?.settings.model?.provider ?? def.provider
    const modelId = override?.model ?? session?.settings.model?.modelId ?? def.model
    const thinkingLevel =
      (session?.settings.thinkingLevel as ThinkingLevel | undefined) ||
      (this.settings.get('general.defaultThinkingLevel') as ThinkingLevel | undefined) ||
      'off'
    const lang = this.settings.get('general.language') === 'en' ? 'en' : 'zh'
    const librarianBinding = session?.settings.knowledgeLibrarian
    const profileName = librarianBinding
      ? KNOWLEDGE_WRITER_PROFILE_NAME
      : (session?.settings.agentProfile ??
        (session?.settings.bot ? 'bot' : undefined) ??
        (session?.settings.notebookPath ? 'notebook' : undefined) ??
        project?.settings.defaultAgent ??
        'work')
    const baseProfile =
      this.userRegistries.resolveAgentProfile(profileName, lang, this.mdMeta) ??
      resolveIosBuiltinAgentProfile(profileName, lang, this.mdMeta)
    const availableToolNames = new Set(this.catalogTools().map((tool) => tool.name))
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

  private resolveDefaultModel(): { provider: string; model: string } {
    const providers = this.providerService.listAll()
    const models = providers.flatMap((provider) => this.providerService.listModels(provider.id))
    const selection = resolveDefaultModelSelection({
      configuredProvider: this.settings.get('general.defaultProvider') || '',
      configuredModel: this.settings.get('general.defaultModel') || '',
      providers,
      models
    })
    return { provider: selection.providerId, model: selection.modelId }
  }

  private capabilitiesOf(providerId: string, modelId: string): ModelCapabilities {
    const row = this.providerService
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

  private listAvailableModels(): AvailableModel[] {
    return this.providerService.listAvailableModels() as AvailableModel[]
  }

  private resolveRuntimeEnvId(id?: string | null): string {
    // 对外契约：'host' 不在 runtimeEnvs() 中，用户设置/默认环境传入 host 一律归一化为沙箱；宿主运行时只由内部管理员绑定决定
    if (id && this.runtimeEnvs().some((env) => env.id === id)) return id
    return IOS_SANDBOX_ENV_ID
  }

  private toSessionInfo(s: Session): IosSessionInfo {
    const runtimeEnvId = this.resolveRuntimeEnvId(s.settings?.runtimeEnvId)
    const settings =
      s.settings?.runtimeEnvId === runtimeEnvId ? s.settings : { ...s.settings, runtimeEnvId }
    return {
      ...s,
      settings,
      // Project members resolve their working directory live from the project root; bot
      // workProject references and temp sessions keep their own committed snapshot.
      workingDirectory: this.workspaceDirForSession(s.id)
    }
  }

  private async openOrReuseBuiltinNote(
    notebookPath: string,
    title: string,
    projectId: string | null = builtinNoteProjectId(notebookPath)
  ): Promise<IosSessionInfo> {
    const fallbackTitle = title || notebookPath.split('/').pop() || 'Note'
    const session = await this.sessionCatalog.openOrReuseNote({
      id: makeId('note'),
      notebookPath,
      title: fallbackTitle,
      projectId
    })
    return this.toSessionInfo(session)
  }

  private sessionEntryCallbacks(sessionId: string): {
    onAdmitted: (info: { entryId?: number }) => void
    onPlaced: (info: { entryId: number }) => void
  } {
    let recorded = false
    const record = (entryId?: number): void => {
      if (recorded || entryId === undefined) return
      recorded = true
      void this.unreadAndCalendar.dayPrompts
        .recordUserEntry(sessionId, entryId, Date.now(), 'local')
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

  private firePromptAcceptedHook(sessionId: string, promptText: string): void {
    const row = this.sessionCatalog.getById(sessionId)
    if (!row || row.settings.notebookPath) return
    const profileName = this.resolveAgentConfigFor(sessionId).profile.name
    this.hookRunner.fire('session.prompt-accepted', {
      sessionId,
      profileName,
      title: row.title,
      isDefaultTitle: row.title === 'New Chat' || row.title === '新对话',
      promptText,
      origin: 'local'
    })
  }

  private async fireTurnCompletedHook(sessionId: string): Promise<void> {
    const row = this.sessionCatalog.getById(sessionId)
    if (!row || row.settings.notebookPath) return
    const profileName = this.resolveAgentConfigFor(sessionId).profile.name
    const msgs = await listSessionMessages(this.sessionHost, sessionId).catch(() => [])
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
    this.hookRunner.fire('session.turn-completed', {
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

  private runtimeEnvs(): RuntimeEnvironment[] {
    return [
      {
        id: IOS_SANDBOX_ENV_ID,
        name: 'Alpine Linux (shuvix-execd)',
        kind: 'unikernel',
        builtin: true,
        config: { ...DEFAULT_UNIKERNEL_CONFIG, memoryMiB: 256 },
        capabilities: { mcpViaHost: true },
        createdAt: 0,
        updatedAt: 0
      }
    ]
  }

  /** 创建进程内 `SyncLinkChannel`，直接桥接到 `ViewServer` */
  createSyncChannel(): SyncLinkChannel {
    return {
      send: (linkId: string, frame: JsonValue) => {
        if (typeof linkId !== 'string' || !linkId) return
        const isObj = typeof frame === 'object' && frame !== null && !Array.isArray(frame)
        if (!isObj) return
        const typed = frame as { t?: unknown }
        let link = this.syncLinks.get(linkId)
        if (typed.t === 'hello') {
          link?.ended('superseded by hello')
          const next = new FrameLink(
            (outFrame) => {
              queueMicrotask(() => {
                for (const cb of [...this.syncFrameListeners]) {
                  try {
                    cb(linkId, outFrame as JsonValue)
                  } catch {
                    // ignore
                  }
                }
              })
            },
            () => {
              if (this.syncLinks.get(linkId) === next) {
                this.syncLinks.delete(linkId)
              }
            }
          )
          this.syncLinks.set(linkId, next)
          this.viewServer.accept(next, { kind: 'window', webContentsId: 1 })
          link = next
        }
        link?.deliver(frame)
      },
      onFrame: (callback) => {
        this.syncFrameListeners.add(callback)
        return () => {
          this.syncFrameListeners.delete(callback)
        }
      }
    }
  }

  createTransport(): ApiTransport {
    return {
      invoke: (channel, ...args) => this.handleInvoke(channel, args),
      send: (channel, ...args) => this.handleSend(channel, args),
      on: (channel, listener) => {
        let set = this.eventListeners.get(channel)
        if (!set) {
          set = new Set()
          this.eventListeners.set(channel, set)
        }
        set.add(listener)
        return () => {
          set!.delete(listener)
        }
      }
    }
  }

  private handleSend(channel: string, args: unknown[]): void {
    if (channel === 'app:window-ready') {
      notifyIosAppReady()
      return
    }
    if (channel === 'terminal:write') {
      const p = args[0] as { terminalId?: string; id?: string; data?: string } | undefined
      const targetId = p?.terminalId ?? p?.id
      if (targetId && typeof p?.data === 'string') {
        const pty = this.ptys.get(targetId)
        if (pty) void pty.handle.write(encodeUtf8(p.data)).catch(() => undefined)
      }
      return
    }
    if (channel === 'terminal:resize') {
      const p = args[0] as
        | { terminalId?: string; id?: string; cols?: number; rows?: number }
        | undefined
      const targetId = p?.terminalId ?? p?.id
      if (targetId && p?.cols && p?.rows) {
        const pty = this.ptys.get(targetId)
        if (pty) {
          const cols = Math.max(10, Math.min(500, Math.round(p.cols)))
          const rows = Math.max(4, Math.min(200, Math.round(p.rows)))
          void pty.handle.resize(cols, rows).catch(() => undefined)
        }
      }
    }
  }

  private invokeHandlers: Map<string, (...args: unknown[]) => unknown> | null = null

  private getInvokeHandlers(): Map<string, (...args: unknown[]) => unknown> {
    if (!this.invokeHandlers) {
      this.invokeHandlers = this.createTypedInvokeHandlers()
    }
    return this.invokeHandlers
  }

  private async handleInvoke(channel: string, args: unknown[]): Promise<unknown> {
    const handler = this.getInvokeHandlers().get(channel)
    if (!handler) {
      iosAppLog.append('warn', 'ipc', `unhandled channel: ${channel}`)
      return { success: false }
    }
    return await handler(...args)
  }

  private createTypedInvokeHandlers(): Map<string, (...args: unknown[]) => unknown> {
    const handlers: TypedIosHandlers = {
      app: {
        getVersion: () => IOS_APP_VERSION,
        openExternal: async (url) => {
          if (!/^(https?|mailto):/i.test(url)) return { success: false }
          if (Capacitor.isNativePlatform()) {
            try {
              return await ShuviXSystem.openExternal({ url })
            } catch (err) {
              iosAppLog.append('warn', 'app', `openExternal native failed: ${String(err)}`)
            }
          }
          window.open(url, '_blank', 'noopener,noreferrer')
          return { success: true }
        },
        openSettings: (tab?: string) => {
          window.dispatchEvent(new CustomEvent('shuvix-open-settings-overlay', { detail: { tab } }))
          return { success: true }
        },
        openSessionWithDraft: () => ({ success: true }),
        takeSessionDraft: () => null,
        openFolder: async (folderPath) => {
          const trimmed = typeof folderPath === 'string' ? folderPath.trim() : ''
          if (!trimmed) return { success: false }
          if (Capacitor.isNativePlatform() && typeof ShuviXSystem.openHostFolder === 'function') {
            try {
              const res = await ShuviXSystem.openHostFolder({ path: trimmed })
              if (res?.success) return { success: true }
            } catch (err) {
              iosAppLog.append('warn', 'app', `openHostFolder(${trimmed}) failed: ${String(err)}`)
            }
          }
          showServerPath({ channel: 'app:open-folder', path: trimmed, target: 'folder' })
          return { success: true }
        },
        revealPath: (filePath) => {
          const trimmed = typeof filePath === 'string' ? filePath.trim() : ''
          if (!trimmed) return { success: false }
          showServerPath({ channel: 'app:reveal-path', path: trimmed, target: 'file' })
          return { success: true }
        },
        adjustWindowWidth: () => undefined,
        setBrowserOffset: () => undefined,
        openDirectoryDialog: () => requestDirectoryPick()
      },

      settings: {
        getAll: () => this.settings.getAll(),
        get: (key) => this.settings.get(key),
        set: async (params) => {
          if (params.key) {
            await this.settings.set(params.key, params.value)
            this.emitAppEvent({ type: 'settings.changed', keys: [params.key] })
          }
          return { success: true }
        },
        getKnownKeys: () => ({}),
        sandboxStatus: () => ({
          supported: true,
          available: true,
          enabled: true
        })
      },

      tools: {
        presentations: () => {
          const lang = this.settings.get('general.language') || 'zh'
          return resolveBuiltinToolPresentations((key) => translateIosKey(lang, key))
        },
        list: (sessionId?: string, options?: { profile?: string }) => {
          const lang = this.settings.get('general.language') || 'zh'
          const profileLang = lang === 'en' ? 'en' : 'zh'
          const session = sessionId ? this.sessionCatalog.getById(sessionId) : undefined
          const project = session?.projectId
            ? this.projectService.getById(session.projectId)
            : undefined
          const profileName = session
            ? (session.settings.agentProfile ??
              (session.settings.bot ? 'bot' : undefined) ??
              (session.settings.notebookPath ? 'notebook' : undefined) ??
              project?.settings.defaultAgent ??
              'work')
            : options?.profile || 'work'
          const profile =
            this.userRegistries.resolveAgentProfile(profileName, profileLang, this.mdMeta) ??
            resolveIosBuiltinAgentProfile(profileName, profileLang, this.mdMeta)
          const declared = new Set(profile?.tools ?? [])
          const declaredBy = (name: string): string | undefined =>
            declared.has(name) ? profile?.displayName || profileName : undefined

          const builtinTools = this.catalogTools().map((tool) => {
            const def = BUILTIN_TOOL_PRESENTATIONS[tool.name]
            return {
              name: tool.name,
              label: def ? translateIosKey(lang, def.labelKey) : tool.name,
              group: 'general' as const,
              hint:
                tool.name === 'ask'
                  ? translateIosKey(lang, 'tool.askHint')
                  : tool.name === TASK_LIST_TOOL_NAME
                    ? translateIosKey(lang, 'tool.taskListHint')
                    : tool.description,
              defaultEnabled: declared.has(tool.name)
            }
          })

          const mcpTools = this.mcpRuntime
            .getAllToolInfos()
            .filter((info) => !isFixedBuiltinMcpToolEntry(info.name))
            .map((info) => ({
              name: info.name,
              label: info.label,
              group: info.group,
              serverStatus: info.serverStatus,
              isBuiltin: info.isBuiltin,
              declaredBy: declaredBy(info.name)
            }))

          return [...builtinTools, ...mcpTools]
        },
        definitions: () => {
          const lang = this.settings.get('general.language') || 'zh'
          const defs = this.catalogTools().map((tool) => {
            const def = BUILTIN_TOOL_PRESENTATIONS[tool.name]
            return {
              name: tool.name,
              label: def ? translateIosKey(lang, def.labelKey) : tool.name,
              group: 'general' as const,
              ...(def?.presentation?.icon ? { icon: def.presentation.icon } : {}),
              ...(def?.presentation?.iconColor ? { iconColor: def.presentation.iconColor } : {}),
              description: tool.description,
              parameters: tool.parameters as Record<string, unknown>
            }
          })
          // codemode 与桌面一致：不进入 tools.list 会话选择器，但在「设置 → LLM 工具」页展示只读定义与开关
          const codemodePresentation = BUILTIN_TOOL_PRESENTATIONS[CODEMODE_TOOL_NAME]
          const codemodeMeta = describeCodemodeTool()
          defs.push({
            name: CODEMODE_TOOL_NAME,
            label: codemodePresentation
              ? translateIosKey(lang, codemodePresentation.labelKey)
              : CODEMODE_TOOL_NAME,
            group: 'general' as const,
            ...(codemodePresentation?.presentation?.icon
              ? { icon: codemodePresentation.presentation.icon }
              : {}),
            ...(codemodePresentation?.presentation?.iconColor
              ? { iconColor: codemodePresentation.presentation.iconColor }
              : {}),
            description: codemodeMeta.description,
            parameters: codemodeMeta.parameters as Record<string, unknown>
          })
          return defs
        }
      },

      provider: {
        listAll: async () => {
          await this.settleProviderSideEffects()
          return this.providerService.listAll()
        },
        listEnabled: async () => {
          await this.settleProviderSideEffects()
          return this.providerService.listEnabled()
        },
        getById: async (id) => {
          await this.settleProviderSideEffects()
          return this.providerService.getById(id)
        },
        updateConfig: async (params) => {
          const result = await this.providerService.updateProviderConfig(params.id, {
            name: params.name,
            apiKey: params.apiKey,
            baseUrl: params.baseUrl,
            apiProtocol: params.apiProtocol,
            metadata: params.metadata
          })
          return { success: result.success }
        },
        toggleEnabled: async (params) => {
          const result = await this.providerService.setProviderEnabled(params.id, params.isEnabled)
          return { success: result.success }
        },
        listModels: async (providerId) => {
          await this.settleProviderSideEffects()
          return this.providerService.listModels(providerId)
        },
        listAvailableModels: async () => {
          await this.settleProviderSideEffects()
          return this.listAvailableModels()
        },
        listClassifierModels: async () => {
          await this.settleProviderSideEffects()
          return this.listAvailableModels()
        },
        toggleModelEnabled: async (params) => {
          const result = await this.providerService.setProviderModelEnabled(
            params.id,
            params.isEnabled
          )
          return { success: result.success }
        },
        syncModels: async (params) => {
          await this.settleProviderSideEffects()
          return await this.providerService.syncModelsFromProvider(params.providerId)
        },
        add: async (params) => {
          return await this.providerService.addProvider({
            name: params.name,
            baseUrl: params.baseUrl,
            apiKey: params.apiKey,
            apiProtocol: params.apiProtocol,
            metadata: params.metadata
          })
        },
        delete: async (params) => {
          const ok = await this.providerService.deleteProvider(params.id)
          return { success: ok }
        },
        addModel: async (params) => {
          const result = await this.providerService.addProviderModel(
            params.providerId,
            params.modelId
          )
          return { success: result.success }
        },
        deleteModel: async (id) => {
          const ok = await this.providerService.deleteProviderModel(id)
          return { success: ok }
        },
        updateModelCapabilities: async (params) => {
          const ok = await this.providerService.patchProviderModelCapabilities(
            params.id,
            params.capabilities
          )
          return { success: ok }
        },
        oauthStatus: async (id) => {
          await this.settleProviderSideEffects()
          return await this.oauthCoordinator.status(id)
        },
        oauthLogin: async (id) => {
          return await this.oauthCoordinator.login(
            id,
            (payload) => this.emit('provider:oauth-event', payload),
            { owner: this.oauthOwnerId }
          )
        },
        oauthCancel: (id) => {
          this.oauthCoordinator.cancelLogin(id, this.oauthOwnerId)
          return { success: true }
        },
        oauthLogout: async (id) => {
          await this.oauthCoordinator.logout(id)
          return { success: true }
        },
        oauthAnswer: (params) => ({
          success: this.oauthCoordinator.answerPrompt(
            params.id,
            params.promptId,
            params.value,
            this.oauthOwnerId
          )
        })
      },

      project: {
        list: () => this.projectService.list(),
        listArchived: () => this.projectService.listArchived(),
        getById: (id) => this.projectService.getById(id) ?? null,
        create: (params) => this.projectService.create(params),
        update: async (params) => {
          const result = await this.projectService.update(params.id, params)
          return { success: result.success }
        },
        delete: (params) => this.projectService.delete(params.id).then(() => ({ success: true })),
        getKnownFields: () => this.projectService.knownFields(),
        agentOptions: () => {
          const lang = this.settings.get('general.language') || 'zh'
          return this.userRegistries
            .listAgents(lang, this.mdMeta)
            .filter((a) => !a.overridden)
            .map((a) => ({ name: a.name, label: a.displayName || a.name }))
        }
      },

      session: {
        list: () => this.sessionCatalog.list().map((s) => this.toSessionInfo(s)),
        getById: (id) => {
          const s = this.sessionCatalog.getById(id)
          return s ? this.toSessionInfo(s) : null
        },
        create: async (params) => {
          if (params?.notebookPath?.trim()) {
            throw new Error('Notebook sessions are only opened through their note entry')
          }
          const parentId = params?.parentId ?? null
          const botName = params?.bot?.trim() || undefined
          const workProject = params?.workProject?.trim() || undefined
          const projectId = botName ? null : (params?.projectId ?? null)
          const project = projectId ? this.projectService.getById(projectId) : undefined
          const workProjPath = workProject
            ? this.projectService.getById(workProject)?.path
            : undefined
          const rawTitle = typeof params?.title === 'string' ? params.title.trim() : ''
          const inheritedWorkdir =
            workProjPath ??
            (!projectId && parentId ? this.workspaceDirForSession(parentId) : undefined)
          const settings: SessionSettings = {
            enabledTools: project?.settings.enabledTools ?? [],
            runtimeEnvId: this.resolveRuntimeEnvId(params?.runtimeEnvId),
            ...(botName ? { bot: botName } : {}),
            ...(workProject ? { workProject } : {}),
            ...(inheritedWorkdir ? { workingDirectory: inheritedWorkdir } : {})
          }
          const session = await this.sessionCatalog.createSession({
            id: makeId('sess'),
            ...(rawTitle ? { title: rawTitle } : {}),
            defaultTitle: 'New Chat',
            projectId,
            parentId,
            settings
          })
          await this.aclService.initializeSession(
            session.id,
            parentId ? { sessionId: parentId, fork: false } : undefined
          )
          await this.unreadAndCalendar.dayPrompts.recordSessionCreated(
            session.id,
            session.createdAt
          )
          return this.toSessionInfo(session)
        },
        updateTitle: async (params) => {
          const changed = await this.sessionCatalog.rename(params.id, params.title, 'user')
          return { success: changed }
        },
        updateProject: async (params) => {
          try {
            const target = params.projectId ?? null
            this.projectService.admitMembership([target])()
            const changed = await this.sessionCatalog.changeProject(
              params.id,
              params.projectId ?? null
            )
            if (!changed) return { success: false }
            this.emitAppEvent({ type: 'session.configChanged', sessionId: params.id })
            return { success: true }
          } catch (error) {
            if (
              !(error instanceof ProjectMembershipBlockedError) &&
              !(error instanceof SessionProjectConflictError) &&
              !(error instanceof SessionProjectMembershipNotAllowedError)
            ) {
              iosAppLog.append(
                'warn',
                'session',
                `session updateProject failed id=${params.id}: ${
                  error instanceof Error ? error.message : String(error)
                }`
              )
            }
            return { success: false }
          }
        },
        updateEnabledTools: async (params) => {
          if (!Array.isArray(params.enabledTools)) {
            return { success: false }
          }
          const normalized = normalizeIosEnabledTools(params.enabledTools)
          const changed = await this.sessionCatalog.updateSettings(params.id, {
            enabledTools: normalized
          })
          if (!changed) return { success: false }
          this.emitAppEvent({ type: 'session.configChanged', sessionId: params.id })
          const ds = this.sessionHost.get(params.id)
          if (ds?.lock) {
            await ds.reconfigureAgent().catch((error) => {
              iosAppLog.append(
                'warn',
                'session',
                `reconfigureAgent after updateEnabledTools failed (${params.id}): ${error instanceof Error ? error.message : String(error)}`
              )
            })
          }
          return { success: true }
        },
        updateRuntimeEnv: async (params) => {
          const changed = await this.sessionCatalog.updateSettings(params.id, {
            runtimeEnvId: this.resolveRuntimeEnvId(params.runtimeEnvId)
          })
          if (!changed) return { success: false }
          this.emitAppEvent({ type: 'session.configChanged', sessionId: params.id })
          return { success: true }
        },
        delete: async (id) => {
          await this.deleteSession(id)
          return { success: true }
        },
        unread: () => {
          const all = this.unreadAndCalendar.unread.list()
          const out: Record<string, SessionUnread> = {}
          for (const [id, entry] of Object.entries(all)) {
            if (this.sessionCatalog.isSealed(id) || !this.sessionCatalog.has(id)) continue
            out[id] = entry
          }
          return out
        },
        markRead: async (sessionId) => {
          if (this.sessionCatalog.isSealed(sessionId) || !this.sessionCatalog.has(sessionId)) {
            return { success: false }
          }
          await this.unreadAndCalendar.unread.markRead(sessionId)
          return { success: true }
        },
        markAllRead: async () => {
          await this.unreadAndCalendar.unread.markAllRead()
          return { success: true }
        },
        markUnread: async (sessionId) => {
          if (
            !sessionId ||
            this.sessionCatalog.isSealed(sessionId) ||
            !this.sessionCatalog.has(sessionId)
          ) {
            return { success: false }
          }
          await this.unreadAndCalendar.unread.markUnread(sessionId)
          return { success: true }
        },
        listAcl: (sessionId) => this.aclFor(sessionId),
        grantAcl: async (params) => {
          if (
            (params.access !== 'read' && params.access !== 'write') ||
            !params.target.startsWith('/') ||
            this.sessionCatalog.isSealed(params.id) ||
            !this.sessionCatalog.has(params.id)
          ) {
            return { success: false, entry: null }
          }
          let target = params.target
          try {
            target = await this.realPath(target)
          } catch (error) {
            iosAppLog.append(
              'warn',
              'security',
              `Cannot resolve ACL target ${target}; storing the requested path: ${String(error)}`
            )
          }
          const entry = await this.grantAclConfirmed(params.id, target, params.access)
          return { success: entry !== null, entry }
        },
        setAclAccess: async (params) => {
          if (
            (params.access !== 'read' && params.access !== 'write') ||
            this.sessionCatalog.isSealed(params.id) ||
            !this.sessionCatalog.has(params.id)
          ) {
            return { success: false }
          }
          try {
            const changed = await this.aclService.setAccess(
              params.id,
              params.entryId,
              params.access
            )
            return { success: changed }
          } catch {
            return { success: false }
          }
        },
        removeAclEntry: async (params) => {
          if (this.sessionCatalog.isSealed(params.id) || !this.sessionCatalog.has(params.id)) {
            return { success: false }
          }
          try {
            const changed = await this.aclService.remove(params.id, params.entryId)
            return { success: changed }
          } catch {
            return { success: false }
          }
        }
      },

      agent: {
        newSessionDefaults: () => {
          const def = this.resolveDefaultModel()
          const caps = this.capabilitiesOf(def.provider, def.model)
          return {
            provider: def.provider,
            model: def.model,
            capabilities: caps,
            modelMetadata: {
              thinkingLevel: this.settings.get('general.defaultThinkingLevel') || 'off'
            },
            enabledTools: []
          }
        },
        init: (params) => {
          const s = this.sessionCatalog.getById(params.sessionId)
          const def = this.resolveDefaultModel()
          const provider = s?.settings.model?.provider || def.provider
          const model = s?.settings.model?.modelId || def.model
          const thinkingLevel =
            s?.settings.thinkingLevel ||
            (this.settings.get('general.defaultThinkingLevel') as ThinkingLevel | undefined) ||
            'off'
          const opened = this.sessionHost.get(params.sessionId)
          const available = Boolean(s) && !this.sessionCatalog.isSealed(params.sessionId)
          return {
            success: available,
            created: available ? Boolean(opened?.lock) : false,
            provider,
            model,
            capabilities: this.capabilitiesOf(provider, model),
            modelMetadata: { thinkingLevel },
            workingDirectory: this.workspaceDirForSession(params.sessionId),
            enabledTools: s?.settings.enabledTools ?? []
          }
        },
        prompt: async (params) => {
          const text = params.text ?? ''
          const ds = await this.sessionHost.open(params.sessionId)
          const secrets = cleanUserSecrets(params.secrets)
          const admittedText =
            secrets !== undefined && secrets.length > 0 && ds.redaction
              ? (await ds.redaction.maskComposerTexts([text], secrets))[0]
              : text
          const activity = this.sessionEntryCallbacks(params.sessionId)
          let hookFired = false
          const res = await ds.submitUser(buildMultimodalUserInput(text, params.images), {
            ...(secrets === undefined ? {} : { composer: { secrets } }),
            onAdmitted: (info) => {
              activity.onAdmitted(info)
              if (!hookFired) {
                hookFired = true
                this.firePromptAcceptedHook(params.sessionId, admittedText)
              }
            },
            onPlaced: (info) => activity.onPlaced(info)
          })
          void this.fireTurnCompletedHook(params.sessionId)
          if ('error' in res && res.error) {
            return { success: false, error: res.error, code: res.code }
          }
          return { success: true }
        },
        steer: async (params) => {
          const ds = await this.sessionHost.open(params.sessionId)
          const secrets = cleanUserSecrets(params.secrets)
          const activity = this.sessionEntryCallbacks(params.sessionId)
          const res = await ds.steer(buildMultimodalUserInput(params.text, params.images), {
            ...(secrets === undefined ? {} : { composer: { secrets } }),
            onAdmitted: activity.onAdmitted,
            onPlaced: activity.onPlaced
          })
          if ('error' in res && res.error) return { success: false, error: res.error }
          return { success: true }
        },
        followUp: async (params) => {
          const ds = await this.sessionHost.open(params.sessionId)
          const secrets = cleanUserSecrets(params.secrets)
          const activity = this.sessionEntryCallbacks(params.sessionId)
          const res = await ds.followUp(buildMultimodalUserInput(params.text, params.images), {
            ...(secrets === undefined ? {} : { composer: { secrets } }),
            onAdmitted: activity.onAdmitted,
            onPlaced: activity.onPlaced
          })
          if ('error' in res && res.error) return { success: false, error: res.error }
          return { success: true }
        },
        withdrawQueued: async (params) => {
          const ds = this.sessionHost.get(params.sessionId)
          if (!ds) return { result: 'not_found' }
          const raw = await ds.withdrawQueued(params.submissionId)
          return { result: raw === 'closed' ? 'not_found' : raw }
        },
        abort: async (sessionId) => {
          iosAppLog.append('info', 'agent', `abort requested for session ${sessionId}`)
          const ds = this.sessionHost.get(sessionId)
          await ds?.abort()
          return { success: true }
        },
        continue: async (sessionId) => {
          const ds = await this.sessionHost.open(sessionId)
          const res = await ds.continue()
          return res as Awaited<ReturnType<ShuviXAPI['agent']['continue']>>
        },
        setModel: async (params) => {
          const begun = await this.sessionCatalog.beginModelUpdate(params.sessionId, {
            provider: params.provider,
            modelId: params.model
          })
          if (!begun.applied) return { success: false }
          const ds = this.sessionHost.get(params.sessionId)
          if (ds?.lock) {
            const outcome = await ds.reconfigureAgent().catch(() => ({ applied: false }))
            if (!outcome.applied) {
              try {
                await this.sessionCatalog.revertModelUpdate(params.sessionId, begun.token)
              } catch (error) {
                iosAppLog.append(
                  'error',
                  'session-model',
                  `model rollback failed session=${params.sessionId}: ${
                    error instanceof Error ? error.message : String(error)
                  }`
                )
                throw error
              }
              return { success: false }
            }
          }
          this.sessionCatalog.settleModelSuccess(params.sessionId, begun.token)
          this.emitAppEvent({ type: 'session.configChanged', sessionId: params.sessionId })
          return {
            success: true,
            capabilities: this.capabilitiesOf(params.provider, params.model)
          }
        },
        setThinkingLevel: async (params) => {
          const level = params.level as ThinkingLevel
          const applied = await this.sessionCatalog.updateSettings(params.sessionId, {
            thinkingLevel: level
          })
          if (!applied) return { success: false }
          const ds = this.sessionHost.get(params.sessionId)
          if (ds?.lock) {
            await ds.setThinkingLevel(level).catch(() => undefined)
          }
          return { success: true }
        },
        destroy: async (sessionId) => {
          const ds = this.sessionHost.get(sessionId)
          await ds?.destroyAgent()
          return { success: true }
        },
        compact: async (params) => {
          const ds = await this.sessionHost.open(params.sessionId)
          const res = await ds.compact(
            params.instructions ? { instructions: params.instructions } : undefined
          )
          return res as Awaited<ReturnType<ShuviXAPI['agent']['compact']>>
        },
        previewChange: async (params) => {
          const none = {
            locked: false,
            cache: 'none' as const,
            reasons: [],
            promptTokens: 0
          }
          const ds =
            this.sessionHost.get(params.sessionId) ??
            (await this.sessionHost.peek(params.sessionId))
          if (!ds?.lock) return none
          try {
            const config = this.resolveAgentConfigFor(params.sessionId, {
              ...(params.enabledTools !== undefined ? { enabledTools: params.enabledTools } : {}),
              ...(params.provider !== undefined ? { provider: params.provider } : {}),
              ...(params.model !== undefined ? { model: params.model } : {})
            })
            return await ds.previewAgentChange(config)
          } catch (error) {
            if (error instanceof SessionClosedError) return none
            throw error
          }
        },
        systemPromptStatus: async (sessionId) => {
          const ds = this.sessionHost.get(sessionId) ?? (await this.sessionHost.peek(sessionId))
          if (!ds?.lock) return { frozen: false, stale: [] }
          try {
            return await ds.systemPromptStatus()
          } catch (error) {
            if (error instanceof SessionClosedError) return { frozen: false, stale: [] }
            throw error
          }
        },
        systemPromptDiff: async (sessionId, key) => {
          const ds = this.sessionHost.get(sessionId) ?? (await this.sessionHost.peek(sessionId))
          if (!ds?.lock) return null
          try {
            return await ds.systemPromptDiff(key)
          } catch (error) {
            if (error instanceof SessionClosedError) return null
            throw error
          }
        },
        rebuildSystemPrompt: async (sessionId) => {
          const ds = this.sessionHost.get(sessionId) ?? (await this.sessionHost.peek(sessionId))
          if (!ds?.lock) return { success: true }
          try {
            return await ds.rebuildSystemPrompt()
          } catch (error) {
            if (error instanceof SessionClosedError) return { success: false, reason: 'busy' }
            throw error
          }
        },
        contextStatus: (sessionId) =>
          getSessionContextStatus(this.sessionHost, sessionId, this.catalogTools().length),
        getInfo: async (sessionId, options) => {
          if (!this.sessionCatalog.has(sessionId) || this.sessionCatalog.isSealed(sessionId)) {
            return null
          }
          const session = options?.ensure
            ? await this.sessionHost.open(sessionId)
            : (this.sessionHost.get(sessionId) ?? (await this.sessionHost.peek(sessionId)))
          if (!session) return null
          if (options?.ensure) {
            try {
              await session.createAgent()
            } catch (error) {
              if (error instanceof AgentCreationError && error.code !== 'extra_tools') {
                iosAppLog.append(
                  'warn',
                  'agent',
                  `getInfo ensure: agent not created session=${sessionId}: ${error.message}`
                )
                return null
              }
              if (error instanceof SessionClosedError) return null
              throw error
            }
          }
          if (!session.lock) return null
          return (await session.agentInfo(session.lock.conversationId)) ?? null
        },
        respondToInput: async (params) => {
          const ds = this.sessionHost.get(params.sessionId)
          if (!ds || !params.requestId) return { success: false }
          const response = params.response
          if (response.kind === 'form') {
            const request = ds.pendingInputs().find((pending) => pending.id === params.requestId)
            if (!request || request.kind !== 'form') return { success: false }
            const result = await redactFormResponse(request, response, ds.redaction)
            if ('error' in result) {
              this.emit('agent:event', {
                type: 'error',
                sessionId: params.sessionId,
                error: `The answer was not sent: ${result.error}`
              })
              return { success: false }
            }
            return { success: ds.respondToInput(params.requestId, result.response) }
          }
          if (
            (response.kind === 'other' || response.kind === 'choice') &&
            response.secrets !== undefined
          ) {
            if (!ds.pendingInputs().some((pending) => pending.id === params.requestId)) {
              return { success: false }
            }
            const result = await redactComposerResponse(response, ds.redaction)
            if ('error' in result) {
              this.emit('agent:event', {
                type: 'error',
                sessionId: params.sessionId,
                error: `The answer was not sent: ${result.error}`
              })
              return { success: false }
            }
            return { success: ds.respondToInput(params.requestId, result.response) }
          }
          return { success: ds.respondToInput(params.requestId, response) }
        },
        askCounts: () => {
          const out: Record<string, number> = {}
          for (const sessionId of this.sessionHost.openSessionIds()) {
            const count = this.sessionHost.get(sessionId)?.pendingInputCount ?? 0
            if (count > 0) out[sessionId] = count
          }
          return out
        },
        unattended: () =>
          this.sessionHost
            .openSessionIds()
            .filter((sessionId) => this.sessionHost.get(sessionId)?.unattended === true),
        attend: (sessionId) => {
          this.sessionHost.get(sessionId)?.attend()
          return { success: true }
        },
        pendingInputs: () => {
          const out: Record<string, ReturnType<DurableSession['pendingInputs']>> = {}
          for (const sessionId of this.sessionHost.openSessionIds()) {
            const pending = this.sessionHost.get(sessionId)?.pendingInputs() ?? []
            if (pending.length > 0) out[sessionId] = pending
          }
          return out
        },
        monitorList: async () => {
          type MonitorRow = Awaited<ReturnType<ShuviXAPI['agent']['monitorList']>>[number]
          const rows: MonitorRow[] = []
          for (const sid of this.sessionHost.openSessionIds()) {
            const ds = this.sessionHost.get(sid)
            if (!ds || ds.closed) continue
            try {
              const snap = await ds.monitorSnapshot()
              const sess = this.sessionCatalog.getById(sid)
              for (const r of snap) {
                rows.push({
                  ...r,
                  rootSessionId: sid,
                  rootSessionTitle: sess?.title || sid
                } as unknown as MonitorRow)
              }
            } catch {
              // ignore race on closing session
            }
          }
          return rows
        },
        monitorDetail: async (agentId) => {
          const ds = this.sessionHost.get(agentId)
          if (!ds || ds.closed || !ds.lock) return null
          try {
            const info = await ds.agentInfo(ds.lock.conversationId)
            return (info ?? null) as Awaited<ReturnType<ShuviXAPI['agent']['monitorDetail']>>
          } catch {
            return null
          }
        }
      },

      message: {
        list: (sessionId) => listSessionMessages(this.sessionHost, sessionId),
        listCompacted: (params) =>
          listCompactedMessages(this.sessionHost, params.sessionId, params.compactionId),
        listCompactedUserIndex: (params) =>
          listCompactedUserIndex(this.sessionHost, params.sessionId, params.compactionId),
        clear: async (sessionId) => {
          if (!this.sessionCatalog.has(sessionId) || this.sessionCatalog.isSealed(sessionId)) {
            return { success: false }
          }
          await this.sessionHost
            .get(sessionId)
            ?.destroyAgent()
            .catch(() => undefined)
          this.viewServer.deleteSession(sessionId)
          await this.sessionHost.delete(sessionId)
          return { success: true }
        },
        rollback: (params) =>
          rollbackSessionMessage(this.sessionHost, params.sessionId, params.messageId)
      },

      runtimeEnv: {
        list: () => {
          const envs = this.runtimeEnvs()
          return {
            environments: envs,
            defaultEnvironmentId: this.resolveRuntimeEnvId(
              this.settings.get(DEFAULT_RUNTIME_ENV_SETTING_KEY) ??
                this.settings.get('general.defaultRuntimeEnv')
            ),
            statuses: {
              [IOS_SANDBOX_ENV_ID]: sandboxStatusToEnvStatus(iosUnkernelExecDriver.getStatus())
            }
          }
        },
        setDefault: async (id) => {
          const defaultEnvironmentId = this.resolveRuntimeEnvId(id)
          await this.settings.set(DEFAULT_RUNTIME_ENV_SETTING_KEY, defaultEnvironmentId)
          await this.settings.remove('general.defaultRuntimeEnv')
          this.emit('runtimeEnv:changed')
          return { defaultEnvironmentId }
        },
        start: async () => {
          await iosUnkernelExecDriver.ensureClient()
          return sandboxStatusToEnvStatus(iosUnkernelExecDriver.getStatus())
        },
        prepare: async () => {
          await iosUnkernelExecDriver.ensureClient()
          return sandboxStatusToEnvStatus(iosUnkernelExecDriver.getStatus())
        },
        stop: async () => {
          await iosUnkernelExecDriver.stop()
          return sandboxStatusToEnvStatus(iosUnkernelExecDriver.getStatus())
        }
      },

      terminal: {
        create: async (params) => {
          const cols = Math.max(10, Math.min(500, Math.round(params?.cols ?? 80)))
          const rows = Math.max(4, Math.min(200, Math.round(params?.rows ?? 24)))
          const requestedCwd = typeof params?.cwd === 'string' ? params.cwd.trim() : ''
          const sessionId =
            typeof params?.sessionId === 'string' ? params.sessionId.trim() : undefined
          const projectId =
            typeof params?.projectId === 'string' ? params.projectId.trim() : undefined
          const hostCwd = requestedCwd.startsWith('/')
            ? requestedCwd
            : sessionId
              ? this.workspaceDirForSession(sessionId)
              : projectId
                ? (this.projectService.getById(projectId)?.path ?? this.workspacePaths.projectsPath)
                : this.workspacePaths.projectsPath
          const spec = resolveWorkspaceMountSpec({
            hostWorkingDirectory: hostCwd,
            projectId,
            sessionId,
            tempWorkspaceBase: this.workspacePaths.tempWorkspacesPath
          })
          const mounted = await iosUnkernelExecDriver.mountWorkspace(spec.mountKey, spec.hostPath, {
            getHostClient: () => iosHostExecdDriver.ensureClient()
          })
          const cwd = assertMountedGuestWorkspace(mounted, spec.hostPath)
          const client = await iosUnkernelExecDriver.ensureClient()
          const handle = await client.ptyOpen({
            argv: ['/bin/sh'],
            cwd,
            env: { TERM: 'xterm-256color' },
            cols,
            rows
          })
          const id = String(handle.ptyId)
          const decoder = new TextDecoder('utf-8')
          let exited = false
          let unsubData: (() => void) | undefined
          let unsubExit: (() => void) | undefined
          const cleanup = (): void => {
            unsubData?.()
            unsubData = undefined
            unsubExit?.()
            unsubExit = undefined
          }
          const entry = { handle, cleanup }
          this.ptys.set(id, entry)
          unsubData = handle.onData((chunk) => {
            if (exited) return
            const data = decoder.decode(chunk, { stream: true })
            if (data) {
              this.emit('terminal:data', { terminalId: id, data })
            }
          })
          unsubExit = handle.onExit((ev) => {
            if (exited) return
            exited = true
            const tail = decoder.decode()
            if (tail) {
              this.emit('terminal:data', { terminalId: id, data: tail })
            }
            if (this.ptys.get(id) === entry) this.ptys.delete(id)
            cleanup()
            this.emit('terminal:exit', {
              terminalId: id,
              exitCode: ev.exit_code ?? (ev.signal ? 128 : 0)
            })
          })
          if (exited) {
            if (this.ptys.get(id) === entry) this.ptys.delete(id)
            cleanup()
          }
          return { terminalId: id }
        },
        destroy: async (terminalId) => {
          const pty = this.ptys.get(terminalId)
          this.ptys.delete(terminalId)
          pty?.cleanup()
          await pty?.handle.kill().catch(() => undefined)
          return { success: true }
        }
      },

      fs: {
        listDirectories: (params) => this.listHostDirectories(params),
        createDirectory: (params) => this.createHostDirectory(params),
        locateFolder: (params) => this.locateIosFolder(params)
      },

      files: {
        scan: async (params) => {
          const root = params?.sessionId
            ? this.workspaceDirForSession(params.sessionId)
            : this.workspacePaths.projectsPath
          try {
            const client = await iosHostExecdDriver.ensureClient()
            const listed = await client.listFiles({
              cwd: root,
              include_hidden: true,
              limit: 20000
            })
            return {
              paths: listed.files.map((f) => f.path),
              truncated: listed.truncated,
              root
            }
          } catch {
            return { paths: [], truncated: false, root }
          }
        },
        scanDir: async (params) => {
          const root = params?.sessionId
            ? this.workspaceDirForSession(params.sessionId)
            : this.workspacePaths.projectsPath
          try {
            const client = await iosHostExecdDriver.ensureClient()
            const target = params.dir ? resolvePosixPath(root, params.dir) : root
            const entries = await client.readdir(target)
            const files: string[] = []
            const dirs: string[] = []
            for (const e of entries) {
              if (e.is_dir) dirs.push(e.name)
              else files.push(e.name)
            }
            return { files, dirs, root }
          } catch {
            return { files: [], dirs: [], root }
          }
        },
        watch: () => undefined,
        unwatch: () => undefined,
        read: async (params) => {
          const lang = this.settings.get('general.language') || 'zh'
          if (params.path.startsWith(IOS_BUILTIN_NOTE_PREFIX)) {
            const content = readIosBuiltinNote(params.path, lang)
            if (content === null) {
              return { kind: 'error', path: params.path, message: 'Builtin note not found' }
            }
            return {
              kind: 'text',
              path: params.path,
              content,
              size: content.length,
              lines: content.split('\n').length,
              ext: 'md'
            }
          }
          if (
            params.path.startsWith('knowledge/') ||
            params.path.startsWith('projects/') ||
            params.path.startsWith('bots/') ||
            (this.knowledgeRuntime &&
              params.path.startsWith(this.knowledgeRuntime.hostBaseAbs + '/'))
          ) {
            try {
              const baseAbs = (
                this.knowledgeRuntime?.hostBaseAbs || this.workspacePaths.shuvixPath
              ).replace(/\/+$/, '')
              const abs = params.path.startsWith('/')
                ? params.path
                : `${baseAbs || '/host-shuvix'}/${params.path}`
              const client = await iosHostExecdDriver.ensureClient()
              const r = await client.readBytes(abs, 0, 4 * 1024 * 1024)
              const content = new TextDecoder('utf-8', { fatal: false }).decode(r.data)
              const dot = abs.lastIndexOf('.')
              return {
                kind: 'text',
                path: abs,
                content,
                size: r.data.byteLength,
                lines: content.split('\n').length,
                ext: dot === -1 ? '' : abs.slice(dot + 1)
              }
            } catch (err) {
              return {
                kind: 'error',
                path: params.path,
                message: err instanceof Error ? err.message : String(err)
              }
            }
          }
          try {
            const root = params?.sessionId
              ? this.workspaceDirForSession(params.sessionId)
              : this.workspacePaths.projectsPath
            const mapped = params?.sessionId
              ? this.mapGuestPathToHost(params.sessionId, params.path)
              : params.path
            const target = resolvePosixPath(root, mapped)
            const client = await iosHostExecdDriver.ensureClient()
            const r = await client.readBytes(target, 0, 512 * 1024)
            const content = decodeUtf8(r.data)
            const dot = target.lastIndexOf('.')
            return {
              kind: 'text',
              path: target,
              content,
              size: r.data.byteLength,
              lines: content.split('\n').length,
              ext: dot === -1 ? '' : target.slice(dot + 1)
            }
          } catch (err) {
            return {
              kind: 'error',
              path: params.path,
              message: err instanceof Error ? err.message : String(err)
            }
          }
        }
      },

      // ── Safe typed fallbacks for desktop-only / optional subsystems ──────
      runtime: {
        statuses: () => []
      },
      bot: {
        list: () => this.userRegistries.listBots(this.settings.get('general.language') || 'zh'),
        openNote: (params) =>
          this.openOrReuseBuiltinNote(
            `${IOS_BUILTIN_NOTE_PREFIX}bot/${params.fileName.replace(/\.md$/, '')}`,
            params.title || params.fileName.replace(/\.md$/, '')
          ),
        openFolder: () => this.openIosRegistryFolder('bot:openFolder', 'bots'),
        listArchived: () => []
      },
      knowledge: {
        list: async () => {
          const rt = await this.ensureKnowledgeRuntime()
          await rt.refreshDirSnapshot()
          return rt.core.listKnowledgeEntries()
        },
        listLibrarians: async () => (await this.ensureKnowledgeRuntime()).manager.listLibrarians(),
        openOrCreateLibrarian: async (params: { bundle: string }) => {
          const rt = await this.ensureKnowledgeRuntime()
          await rt.refreshDirSnapshot()
          const target = rt.core.librarianTargetForBundle(params?.bundle ?? '')
          if (!target) throw new Error('Knowledge base not found or does not support a librarian')
          const sessionId = await rt.manager.openOrCreateLibrarianSession(target)
          return { sessionId }
        },
        openNote: (params) =>
          this.openOrReuseBuiltinNote(
            params.path.startsWith('knowledge/') ||
              params.path.startsWith('projects/') ||
              params.path.startsWith('bots/')
              ? params.path
              : `${IOS_BUILTIN_NOTE_PREFIX}knowledge/${params.path}`,
            params.title || params.path.split('/').pop()?.replace(/\.md$/, '') || 'Guide'
          ),
        openFolder: () => this.openIosRegistryFolder('knowledge:openFolder', 'knowledge'),
        createBase: async (params) => {
          const rt = await this.ensureKnowledgeRuntime()
          const res = await rt.core.createBase(params.name)
          await rt.refreshDirSnapshot()
          return res
        },
        createFolder: async (params) => {
          const rt = await this.ensureKnowledgeRuntime()
          const res = await rt.core.createFolder(params.dir, params.name)
          await rt.refreshDirSnapshot()
          return res
        },
        createEntry: async (params) => {
          const rt = await this.ensureKnowledgeRuntime()
          const res = await rt.core.createEntry(params.dir, params.title)
          await rt.refreshDirSnapshot()
          return res
        }
      },
      library: {
        add: (params) => addIosLibraryItem(this.fileLibrary, params),
        timeline: async () => {
          const rows = await this.fileLibrary.timeline()
          const entries = buildLibraryTimelineEntries(rows, () => true)
          return buildLibraryTimelineView(
            entries,
            (id) => {
              const row = this.sessionCatalog.getById(id)
              if (!row) return undefined
              return {
                title: row.title,
                projectId: row.projectId,
                workProject: row.settings.workProject ?? null,
                notebookPath: row.settings.notebookPath ?? null
              }
            },
            (projectId) => this.projectService.getById(projectId)?.name
          )
        }
      },
      suggestion: {
        accept: async (params) => {
          const { sessionId, ...ref } = params
          const key = `${sessionId}\n${suggestionGroupKey(ref.messageId, ref.toolCallId)}`
          const prev = this.sentSuggestions.get(key)
          if (prev !== undefined && Date.now() - prev < 10_000) {
            return { success: false, reason: 'closed' }
          }
          const messages = await listSessionMessages(this.sessionHost, sessionId)
          const found = suggestionToAccept(messages, ref)
          if (!found.ok) return { success: false, reason: found.reason }
          this.sentSuggestions.set(key, Date.now())
          const ds = await this.sessionHost.open(sessionId)
          const activity = this.sessionEntryCallbacks(sessionId)
          try {
            if (this.runningSessions.has(sessionId)) {
              const res = await ds.steer(found.message, {
                onAdmitted: activity.onAdmitted,
                onPlaced: activity.onPlaced
              })
              if ('error' in res && res.error) {
                this.sentSuggestions.delete(key)
                return { success: false, reason: 'failed', error: res.error }
              }
              return { success: true }
            }
            void ds
              .submitUser(found.message, {
                onAdmitted: activity.onAdmitted,
                onPlaced: activity.onPlaced
              })
              .then((res) => {
                if ('error' in res && res.error) this.sentSuggestions.delete(key)
              })
              .catch(() => {
                this.sentSuggestions.delete(key)
              })
            return { success: true }
          } catch (error) {
            this.sentSuggestions.delete(key)
            return {
              success: false,
              reason: 'failed',
              error: error instanceof Error ? error.message : String(error)
            }
          }
        }
      },
      bgTask: {
        list: ({ sessionId }) => this.taskRegistry.list(sessionId),
        listAll: () => this.taskRegistry.listAll(),
        stop: ({ toolCallId, force }) => ({
          success: this.taskRegistry.stop(toolCallId, { force })
        }),
        dismiss: ({ toolCallId }) => ({ success: this.taskRegistry.dismiss(toolCallId) }),
        clearDone: ({ sessionId }) => ({ cleared: this.taskRegistry.clearFinished(sessionId) })
      },
      command: {
        list: async () => {
          const commands: Array<{
            commandId: string
            name: string
            description: string
            template: string
            filePath: string
            kind: 'project' | 'skill'
          }> = []
          const taken = new Set<string>()
          const entries = await listHostDir('commands')
          for (const entry of entries) {
            if (entry.isDirectory || !entry.name.endsWith('.md')) continue
            const name = entry.name.slice(0, -3).trim()
            if (!name || taken.has(name)) continue
            const filePath = `commands/${entry.name}`
            const content = (await readHostText(filePath)) ?? ''
            const firstLine =
              content
                .split('\n')
                .map((l) => l.trim())
                .find((l) => l.length > 0 && !l.startsWith('---')) ?? ''
            commands.push({
              commandId: name,
              name,
              description: firstLine.replace(/^#+\s*/, '').slice(0, 120),
              template: content,
              filePath,
              kind: 'project'
            })
            taken.add(name)
          }
          const lang = this.settings.get('general.language') || 'zh'
          for (const skill of listIosBuiltinSkills(lang)) {
            if (taken.has(skill.name)) continue
            commands.push({
              commandId: skill.name,
              name: skill.name,
              description: skill.description,
              template: `/${skill.name}`,
              filePath: `skills/${skill.name}/SKILL.md`,
              kind: 'skill'
            })
            taken.add(skill.name)
          }
          return commands
        }
      },
      redaction: {
        resolve: async (params) => {
          const wanted = (Array.isArray(params.placeholders) ? params.placeholders : [])
            .filter(
              (placeholder): placeholder is string =>
                typeof placeholder === 'string' && isPlaceholder(placeholder)
            )
            .slice(0, MAX_RESOLVE_PLACEHOLDERS)
          const result: Record<string, RedactionMarkInfo> = {}
          if (wanted.length === 0) return result
          const session =
            this.sessionHost.get(params.sessionId) ??
            (await this.sessionHost.peek(params.sessionId))
          const redaction = session?.redaction
          if (!redaction) return result
          const table = await redaction.table()
          for (const placeholder of wanted) {
            const item = table.get(placeholder)
            if (!item) continue
            result[placeholder] =
              item.value === undefined
                ? { category: item.category }
                : { category: item.category, value: item.value }
          }
          return result
        },
        inspect: async (params) => {
          const texts = (Array.isArray(params?.texts) ? params.texts : [])
            .slice(0, MAX_INSPECT_TEXTS)
            .map((text) => (typeof text === 'string' ? text.slice(0, MAX_INSPECT_CHARS) : ''))
          if (texts.every((text) => text.length < 3)) return texts.map(() => [])
          const sessionId =
            typeof params.sessionId === 'string' && params.sessionId ? params.sessionId : undefined
          const session = sessionId
            ? (this.sessionHost.get(sessionId) ?? (await this.sessionHost.peek(sessionId)))
            : undefined
          const row = sessionId ? this.sessionCatalog.getById(sessionId) : undefined
          const provider =
            session?.lock?.model.provider ??
            row?.settings.model?.provider ??
            (typeof params.provider === 'string' ? params.provider : undefined)
          const model =
            session?.lock?.model.modelId ??
            row?.settings.model?.modelId ??
            (typeof params.model === 'string' ? params.model : undefined)
          if (!provider || !model) return texts.map(() => [])

          let decision: ReturnType<typeof egressDecisionOf>
          try {
            decision = egressDecisionOf(
              this.securityFor(sessionId ?? ''),
              this.policyProviderName(provider),
              model
            )
          } catch {
            return texts.map(() => [])
          }
          const redaction = session?.redaction
          const table = redaction ? await redaction.table() : undefined
          return await inspectRedactionTexts({
            texts,
            decision,
            table,
            ...(redaction ? { isAsWritten: (value) => redaction.isAsWritten(value) } : {})
          })
        }
      },
      mcp: {
        list: () => this.mcpRuntime.listInfo(),
        add: async (params) => {
          if (params.type !== 'http' && params.type !== 'stdio') {
            return {
              success: false,
              id: '',
              error: `Unsupported MCP transport "${params.type}"`
            }
          }
          const name = params.name.trim()
          if (!name || name.includes('__')) {
            return { success: false, id: '', error: 'Invalid MCP server name' }
          }
          if (isReservedMcpServerName(name)) {
            return {
              success: false,
              id: '',
              error: 'Names starting with "widget-" are kept for widgets'
            }
          }
          if (this.mcpRuntime.findByName(name)) {
            return { success: false, id: '', error: `MCP server "${name}" already exists` }
          }
          const now = Date.now()
          const id = makeId('mcp')
          const cwd = params.cwd?.trim()
          await this.mcpRuntime.insert({
            id,
            name,
            type: params.type,
            command: params.command ?? '',
            args: JSON.stringify(params.args ?? []),
            env: JSON.stringify(params.env ?? {}),
            url: params.url ?? '',
            headers: JSON.stringify(params.headers ?? {}),
            metadata: cwd ? JSON.stringify({ cwd }) : '{}',
            isEnabled: 1,
            isBuiltin: 0,
            cachedTools: '[]',
            createdAt: now,
            updatedAt: now
          })
          return { success: true, id }
        },
        update: async (params) => {
          const existing = this.mcpRuntime.findById(params.id)
          if (!existing) return { success: false, error: 'MCP server not found' }
          const isBuiltin = existing.isBuiltin === 1
          if (!isBuiltin) {
            if (params.type !== undefined && params.type !== 'http' && params.type !== 'stdio') {
              return {
                success: false,
                error: `Unsupported MCP transport "${params.type}"`
              }
            }
            if (params.name !== undefined) {
              const trimmed = params.name.trim()
              if (!trimmed || trimmed.includes('__')) {
                return { success: false, error: 'Invalid MCP server name' }
              }
              if (isReservedMcpServerName(trimmed)) {
                return {
                  success: false,
                  error: 'Names starting with "widget-" are kept for widgets'
                }
              }
              const conflict = this.mcpRuntime.findByName(trimmed)
              if (conflict && conflict.id !== params.id) {
                return { success: false, error: `MCP server "${trimmed}" already exists` }
              }
            }
          }
          const urlMoved =
            !isBuiltin &&
            ((params.url !== undefined && params.url !== existing.url) ||
              (params.type !== undefined && params.type !== existing.type))
          const metadataPatch: { cwd?: string; transport?: undefined } = {}
          if (!isBuiltin && params.cwd !== undefined) {
            metadataPatch.cwd = params.cwd.trim() || undefined
          }
          if (urlMoved) {
            metadataPatch.transport = undefined
          }
          await this.mcpRuntime.update(params.id, {
            ...(!isBuiltin && params.name !== undefined ? { name: params.name.trim() } : {}),
            ...(!isBuiltin && params.type !== undefined ? { type: params.type } : {}),
            ...(!isBuiltin && params.command !== undefined ? { command: params.command } : {}),
            ...(!isBuiltin && params.args !== undefined
              ? { args: JSON.stringify(params.args) }
              : {}),
            ...(!isBuiltin && params.url !== undefined ? { url: params.url } : {}),
            ...(params.env !== undefined ? { env: JSON.stringify(params.env) } : {}),
            ...(params.headers !== undefined ? { headers: JSON.stringify(params.headers) } : {}),
            ...(params.isEnabled !== undefined ? { isEnabled: params.isEnabled ? 1 : 0 } : {}),
            ...(Object.keys(metadataPatch).length > 0 ? { metadata: metadataPatch } : {})
          })
          return { success: true }
        },
        delete: async (id) => {
          const existing = this.mcpRuntime.findById(id)
          if (existing?.isBuiltin === 1) {
            return {
              success: false,
              error: `Built-in MCP server "${existing.name}" cannot be deleted`
            }
          }
          await this.mcpRuntime.deleteById(id)
          return { success: true }
        },
        connect: (id) => this.mcpRuntime.connect(id),
        disconnect: (id) => this.mcpRuntime.disconnect(id),
        getTools: (id) => this.mcpRuntime.getTools(id)
      },
      mdMeta: {
        get: (params) => {
          const session = this.sessionCatalog.getById(params.sessionId)
          const notePath = session?.settings?.notebookPath
          if (!notePath || !notePath.startsWith(IOS_BUILTIN_NOTE_PREFIX)) return null
          const rest = notePath.slice(IOS_BUILTIN_NOTE_PREFIX.length)
          const slash = rest.indexOf('/')
          if (slash < 0) return null
          const rawKind = rest.slice(0, slash)
          if (
            rawKind !== 'agent' &&
            rawKind !== 'policy' &&
            rawKind !== 'hook' &&
            rawKind !== 'bot'
          ) {
            return null
          }
          const lang = this.settings.get('general.language') || 'zh'
          const rawText = readIosBuiltinNote(notePath, lang)
          return buildMdMetaNoteView({
            kind: rawKind,
            builtin: true,
            rawText,
            fillFor: (id, kind) => this.mdMeta.fillFor(id, kind),
            isDisabled: (id) => this.mdMeta.isDisabled(id)
          })
        },
        setEnabled: async (params) => {
          const checked = validateMdMetaSetEnabled(params)
          if (!checked.ok) return checked.result
          const changed = await this.mdMeta.setEnabled(checked.objectId, checked.enabled)
          if (changed) this.emitAppEvent({ type: `${checked.kind}.changed` })
          return { success: true }
        },
        setFill: async (params) => {
          const session = this.sessionCatalog.getById(params.sessionId)
          const notePath = session?.settings?.notebookPath
          if (!notePath || !notePath.startsWith(IOS_BUILTIN_NOTE_PREFIX)) {
            return { success: false, reason: 'not-registry-note' }
          }
          const rawKind = notePath.slice(IOS_BUILTIN_NOTE_PREFIX.length).split('/')[0]
          if (
            rawKind !== 'agent' &&
            rawKind !== 'policy' &&
            rawKind !== 'hook' &&
            rawKind !== 'bot'
          ) {
            return { success: false, reason: 'not-registry-note' }
          }
          const rawText = readIosBuiltinNote(
            notePath,
            this.settings.get('general.language') || 'zh'
          )
          const checked = validateMdMetaSetFill({
            kind: rawKind,
            rawText,
            objectId: params.objectId,
            key: params.key,
            value: params.value
          })
          if (!checked.ok) return checked.result
          await this.mdMeta.setFill(checked.objectId, checked.key, checked.value)
          this.emitAppEvent({ type: `${rawKind}.changed` })
          return { success: true }
        },
        unsetFill: async (params) => {
          const session = this.sessionCatalog.getById(params.sessionId)
          const notePath = session?.settings?.notebookPath
          if (!notePath || !notePath.startsWith(IOS_BUILTIN_NOTE_PREFIX)) {
            return { success: false, reason: 'not-registry-note' }
          }
          const rawKind = notePath.slice(IOS_BUILTIN_NOTE_PREFIX.length).split('/')[0]
          if (
            rawKind !== 'agent' &&
            rawKind !== 'policy' &&
            rawKind !== 'hook' &&
            rawKind !== 'bot'
          ) {
            return { success: false, reason: 'not-registry-note' }
          }
          const rawText = readIosBuiltinNote(
            notePath,
            this.settings.get('general.language') || 'zh'
          )
          const checked = validateMdMetaFillTarget({
            kind: rawKind,
            rawText,
            objectId: params.objectId,
            key: params.key
          })
          if (!checked.ok) return checked.result
          const removed = await this.mdMeta.unsetFill(checked.objectId, checked.key)
          if (removed) this.emitAppEvent({ type: `${rawKind}.changed` })
          return { success: true }
        }
      },
      subAgent: {
        list: () =>
          this.userRegistries.listAgents(
            this.settings.get('general.language') || 'zh',
            this.mdMeta
          ),
        openNote: (params) =>
          this.openOrReuseBuiltinNote(
            `${IOS_BUILTIN_NOTE_PREFIX}agent/${params.fileName.replace(/\.md$/, '')}`,
            params.title || params.fileName.replace(/\.md$/, '')
          ),
        openBuiltinNote: (params) =>
          this.openOrReuseBuiltinNote(
            `${IOS_BUILTIN_NOTE_PREFIX}agent/${params.name}`,
            params.title || params.name
          ),
        openFolder: () => this.openIosRegistryFolder('subAgent:openFolder', 'agents'),
        listInvalid: () => this.userRegistries.listInvalidAgents(this.mdMeta),
        deleteByFile: async (params) => {
          const res = await this.userRegistries.deleteUserFile('agent', params.fileName)
          if (res.success) this.emitAppEvent({ type: 'agent.changed' })
          return res
        }
      },
      policy: {
        list: () =>
          this.userRegistries.listPolicies(
            this.settings.get('general.language') || 'zh',
            this.mdMeta
          ),
        getSource: (params) =>
          this.userRegistries.readUserFile('policy', params.name) !== null
            ? { text: this.userRegistries.readUserFile('policy', params.name)! }
            : getIosBuiltinPolicySource(params.name, this.settings.get('general.language') || 'zh'),
        openNote: (params) =>
          this.openOrReuseBuiltinNote(
            `${IOS_BUILTIN_NOTE_PREFIX}policy/${params.fileName.replace(/\.md$/, '')}`,
            params.title || params.fileName.replace(/\.md$/, '')
          ),
        openBuiltinNote: (params) =>
          this.openOrReuseBuiltinNote(
            `${IOS_BUILTIN_NOTE_PREFIX}policy/${params.name}`,
            params.title || params.name
          ),
        openFolder: () => this.openIosRegistryFolder('policy:openFolder', 'policies'),
        listInvalid: () => this.userRegistries.listInvalidPolicies(),
        deleteByFile: async (params) => {
          const res = await this.userRegistries.deleteUserFile('policy', params.fileName)
          if (res.success) this.emitAppEvent({ type: 'policy.changed' })
          return res
        }
      },
      hook: {
        list: () =>
          this.userRegistries.listHooks(this.settings.get('general.language') || 'zh', this.mdMeta),
        getSource: (params) =>
          this.userRegistries.readUserFile('hook', params.name) !== null
            ? { text: this.userRegistries.readUserFile('hook', params.name)! }
            : getIosBuiltinHookSource(params.name, this.settings.get('general.language') || 'zh'),
        openNote: (params) =>
          this.openOrReuseBuiltinNote(
            `${IOS_BUILTIN_NOTE_PREFIX}hook/${params.fileName.replace(/\.md$/, '')}`,
            params.title || params.fileName.replace(/\.md$/, '')
          ),
        openBuiltinNote: (params) =>
          this.openOrReuseBuiltinNote(
            `${IOS_BUILTIN_NOTE_PREFIX}hook/${params.name}`,
            params.title || params.name
          ),
        openFolder: () => this.openIosRegistryFolder('hook:openFolder', 'hooks'),
        listInvalid: () => this.userRegistries.listInvalidHooks(),
        deleteByFile: async (params) => {
          const res = await this.userRegistries.deleteUserFile('hook', params.fileName)
          if (res.success) this.emitAppEvent({ type: 'hook.changed' })
          return res
        }
      },
      tracking: {
        list: () => []
      },
      skill: {
        list: () => listIosBuiltinSkills(this.settings.get('general.language') || 'zh'),
        listGrouped: () => listIosBuiltinSkillGroups(this.settings.get('general.language') || 'zh'),
        openNote: (params) =>
          this.openOrReuseBuiltinNote(
            `${IOS_BUILTIN_NOTE_PREFIX}skill/${params.name}`,
            params.title || params.name
          ),
        listExternalDirs: () => []
      },
      widget: {
        list: () => [],
        listArchived: () => []
      },
      mentions: {
        listKnowledgeEntries: async ({ sessionId }: { sessionId: string }) => {
          const rt = await this.ensureKnowledgeRuntime()
          await rt.refreshDirSnapshot()
          return rt.core.listKnowledgeMentionEntries(sessionId)
        },
        listSessions: ({ sessionId }) =>
          buildSessionMentions(
            this.sessionCatalog.list(),
            sessionId,
            (projectId) => this.projectService.getById(projectId)?.name
          )
      },
      artifact: {
        list: ({ sessionId }) => listIosArtifacts(sessionId),
        read: ({ sessionId, name }) => readIosArtifact(sessionId, name)
      },
      dbCredential: {
        list: async () =>
          (await this.auxiliaryStores.dbCredentials.findAllSafe()).map((row) => ({
            ...row,
            dbType: row.dbType as
              | 'mysql'
              | 'postgresql'
              | 'sqlite'
              | 'duckdb'
              | 'clickhouse'
              | 'mongodb'
              | 'snowflake'
              | 'bigquery',
            authType: row.authType as 'password' | 'token' | 'key_json' | 'integrated',
            token: '',
            connStr: ''
          })),
        add: async (params: {
          name: string
          dbType: string
          host?: string
          port?: number
          username?: string
          password?: string
          database?: string
          readonly?: boolean
        }) => {
          const id = crypto.randomUUID()
          await this.auxiliaryStores.dbCredentials.insert(id, params)
          return { id }
        },
        update: async (params: {
          id: string
          name?: string
          dbType?: string
          host?: string
          port?: number
          username?: string
          password?: string
          database?: string
          readonly?: boolean
        }) => {
          const { id, ...fields } = params
          if (fields.password === '') delete fields.password
          await this.auxiliaryStores.dbCredentials.update(id, fields)
          return { success: true }
        },
        delete: async (id: string) => {
          await this.auxiliaryStores.dbCredentials.deleteById(id)
          return { success: true }
        },
        testConnection: async () => {
          const lang = this.settings.get('general.language') || 'zh'
          return {
            success: false,
            error: translateIosKey(lang, 'settings.dbTestUnsupportedIos')
          }
        }
      },
      httpCredential: {
        list: async () => this.auxiliaryStores.httpCredentials.findAllSafe(),
        add: async (
          params: import('@shuvix/chat-protocol/types/httpCredential').HttpCredentialAddParams
        ) => {
          const id = globalThis.crypto?.randomUUID
            ? globalThis.crypto.randomUUID()
            : `hc-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
          await this.auxiliaryStores.httpCredentials.insert(id, params)
          return { id }
        },
        update: async (
          params: import('@shuvix/chat-protocol/types/httpCredential').HttpCredentialUpdateParams
        ) => {
          const { id, secret, ...rest } = params
          const fields: import('@shuvix/app-storage').HttpCredentialUpdateInput = { ...rest }
          if (secret) fields.secret = secret
          await this.auxiliaryStores.httpCredentials.update(id, fields)
          return { success: true }
        },
        delete: async (id: string) => {
          await this.auxiliaryStores.httpCredentials.deleteById(id)
          return { success: true }
        },
        testConnection: async (
          params: import('@shuvix/chat-protocol/types/httpCredential').HttpCredentialTestParams
        ) => {
          const { testHttpCredentialConnection } = await import('@shuvix/app-storage')
          return testHttpCredentialConnection(
            params,
            { findById: (id) => this.auxiliaryStores.httpCredentials.findById(id) },
            async ({ url, method, headers, timeoutMs }) => {
              const client = Capacitor.isNativePlatform()
                ? await iosHostExecdDriver.ensureClient()
                : await iosUnkernelExecDriver.ensureClient()
              const r = await client.netHttp({
                url,
                method,
                headers,
                timeout_ms: timeoutMs
              })
              return { status: r.status, statusText: r.statusText }
            }
          )
        }
      },
      sshCredential: {
        list: async () => this.auxiliaryStores.sshCredentials.findAllSafe(),
        add: async (params: {
          name: string
          host: string
          port?: number
          username: string
          authType: 'key' | 'password'
          privateKey?: string
          passphrase?: string
          password?: string
          jumpHostId?: string | null
          description?: string
        }) => {
          const id = crypto.randomUUID()
          await this.auxiliaryStores.sshCredentials.insert(id, params)
          return { id }
        },
        update: async (params: {
          id: string
          name?: string
          host?: string
          port?: number
          username?: string
          authType?: 'key' | 'password'
          privateKey?: string
          passphrase?: string
          clearPassphrase?: boolean
          password?: string
          jumpHostId?: string | null
          description?: string
        }) => {
          const { id, clearPassphrase, ...fields } = params
          if (fields.privateKey === '') delete fields.privateKey
          if (fields.password === '') delete fields.password
          if (clearPassphrase) {
            fields.passphrase = ''
          } else if (fields.passphrase === '') {
            delete fields.passphrase
          }
          await this.auxiliaryStores.sshCredentials.update(id, fields)
          return { success: true }
        },
        delete: async (id: string) => {
          await this.auxiliaryStores.sshCredentials.deleteById(id)
          return { success: true }
        },
        testConnection: async (params: {
          id?: string
          host: string
          port?: number
          username: string
          authType: 'key' | 'password'
          privateKey?: string
          passphrase?: string
          clearPassphrase?: boolean
          password?: string
          jumpHostId?: string | null
        }) => {
          if (!Capacitor.isNativePlatform()) {
            const lang = this.settings.get('general.language') || 'zh'
            return {
              success: false,
              error: translateIosKey(lang, 'settings.sshTestUnsupportedIos')
            }
          }
          return testIosSshCredentialConnection(params, this.auxiliaryStores.sshCredentials)
        }
      },
      telegram: {
        listBots: async () => {
          const rows = await this.auxiliaryStores.telegramBots.findAll()
          return rows.map(({ token: _token, ...rest }) => ({
            ...rest,
            allowedUsers: [] as number[]
          }))
        },
        deleteBot: async (id: string) => {
          await this.auxiliaryStores.telegramBots.deleteById(id)
          return { success: true }
        }
      },
      browserView: {
        listTabs: () => [],
        isWindowOpen: () => false,
        hostInfo: () => ({ headless: false })
      },
      browserData: {
        listSites: () => [],
        certExceptions: () => []
      },
      browserHistory: {
        list: () => ({ items: [], next: null }),
        suggest: () => [],
        searchSuggest: () => []
      },
      httpLog: {
        list: (params) => this.auxiliaryStores.httpLogs.list(params),
        get: (id) => this.auxiliaryStores.httpLogs.getById(id),
        clear: async () => {
          await this.auxiliaryStores.httpLogs.clear()
          return { success: true }
        }
      },
      classifierLog: {
        list: (params) => this.auxiliaryStores.classifierLogs.list(params),
        get: (id) => this.auxiliaryStores.classifierLogs.getById(id),
        scenes: () => this.auxiliaryStores.classifierLogs.scenes(),
        clear: async () => {
          await this.auxiliaryStores.classifierLogs.clear()
          return { success: true }
        }
      },
      trigger: {
        logs: (limit) =>
          this.triggerLogs.list(typeof limit === 'number' && limit > 0 ? limit : 100),
        clearLogs: async () => {
          await this.triggerLogs.clear()
          return { success: true }
        },
        status: () => []
      },
      calendar: {
        daysInMonth: (params) =>
          this.unreadAndCalendar.dayPrompts.daysInMonth(params.year, params.month),
        sessionsOnDay: async (params) =>
          (await this.unreadAndCalendar.dayPrompts.sessionsOnDay(params.day)).map((s) =>
            this.toSessionInfo(s)
          ),
        reportDaysInMonth: async (params: { year: number; month: number }) => {
          const prefix = `${params.year}-${String(params.month).padStart(2, '0')}-`
          const entries = await listHostDir('daily')
          return entries
            .filter((entry) => !entry.isDirectory)
            .map((entry) => dayOfDailyFile(entry.name))
            .filter((day): day is string => !!day && day.startsWith(prefix))
            .sort()
        },
        firstEntryOnDay: (params) =>
          this.unreadAndCalendar.dayPrompts.firstEntryOnDay(params.sessionId, params.day),
        reportOnDay: async (params: { day: string }) => {
          if (!isDayKey(params.day)) return null
          const relPath = `daily/${dailyFileName(params.day)}`
          const content = await readHostText(relPath)
          if (content === null) return null
          return { excerpt: dailyExcerpt(content), path: relPath }
        }
      },
      pinChat: {
        getState: () => ({ pinnedSessionIds: [] })
      },
      widgetWindow: {
        status: () => ({ open: [], preferWindow: [] })
      },
      chromeExtension: {
        status: () => ({ listening: false, browsers: [], install: null })
      },
      network: {
        status: () => ({
          enabled: false,
          port: 0,
          listening: false,
          addresses: [],
          clients: [],
          admission: 'builtin',
          denials: []
        })
      },
      webSearch: {
        config: () => ({
          provider: 'browser',
          browserEngine: 'google',
          keys: {
            tavily: { saved: false, last4: '' },
            brave: { saved: false, last4: '' },
            exa: { saved: false, last4: '' },
            serper: { saved: false, last4: '' }
          }
        })
      },
      tts: {
        getQwen3Status: () => ({
          ready: false,
          hasPython: false,
          hasDeps: false,
          hasModel: false,
          modelSizeMB: null,
          platformSupported: false
        }),
        getQwen3Voices: () => []
      },
      update: {
        getLastEvent: () => null
      },
      notification: {
        reportActiveSession: (sessionId, visible) => {
          this.viewedSessionId = sessionId ?? null
          if (typeof visible === 'boolean') {
            this.viewVisible = visible
          } else if (typeof document !== 'undefined') {
            this.viewVisible = document.visibilityState === 'visible'
          }
          this.unreadAndCalendar.presence.noteShown(this.viewedSessionId)
          this.backgroundController?.noteActiveSessionReported(this.viewedSessionId)
          return { success: true }
        },
        consumePendingOpenSession: () =>
          this.backgroundController
            ? this.backgroundController.consumePendingOpenSession()
            : Promise.resolve(null)
      },
      appLog: {
        info: () => iosAppLog.info(),
        tail: (cursor) => iosAppLog.tail(cursor)
      }
    }

    return compileInvokeHandlers(handlers, {
      knowledgeBaseOptions: async (params) => {
        const rt = await this.ensureKnowledgeRuntime()
        await rt.refreshDirSnapshot()
        return rt.core.knowledgeBaseOptions(params?.sessionId)
      }
    })
  }

  dispose(): void {
    this.backgroundController?.dispose()
    this.backgroundController = null
    this.oauthCoordinator?.dispose()
    void closeIosCodemodeSandbox()
  }
}

let activeIosHost: IosAppHost | undefined

export async function createIosWindowApi(): Promise<WebApi> {
  installIosLogHooks()
  activeIosHost?.dispose()
  const host = new IosAppHost()
  await host.init()
  activeIosHost = host
  const transport = host.createTransport()
  const api = buildApi(API_TABLE, transport, {
    ...createCommonOverrides(transport),
    app: { platform: 'web' as const, capabilities: IOS_HOST_CAPABILITIES },
    sync: host.createSyncChannel()
  })
  // iOS 仅提供内置 Alpine Linux Wasm 沙盒，不暴露未实现的新建/编辑/删除/导入镜像方法，
  // 让 RuntimeEnvSettings 等共享 UI 按能力探测准确隐藏对应入口
  const rt = api.runtimeEnv as Record<string, unknown>
  delete rt.create
  delete rt.update
  delete rt.delete
  delete rt.importImage
  return api
}
