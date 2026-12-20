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
 * - 元数据持久化：设置经共享 `SettingsDao` 入 `shuvix.db`；其余仍由 Swift `ShuviXFsPlugin` 写 `ios-state.json`；
 * - 网络请求：Swift `ShuviXStreamHttpPlugin`（原生 `URLSession` SSE，无 CORS 限制）；
 * - 工具与终端执行：按需懒启动零 Node.js Alpine Unkernel + 1.88 MiB 静态 `shuvix-execd`（SEP v1）。
 */
import { Capacitor, registerPlugin } from '@capacitor/core'
import type { AuthEvent, AuthPrompt } from '@earendil-works/pi-ai'
import { getBuiltinModels } from '@earendil-works/pi-ai/providers/all'
import type { ToolRegistration } from '@earendil-works/pi-durable'
import {
  AgentCreationError,
  buildMultimodalUserInput,
  createAskTool,
  createExecRuntimeTools,
  createModelRegistry,
  createSessionHost,
  createTaskListTool,
  createViewServer,
  egressDecisionOf,
  FrameLink,
  getSessionContextStatus,
  inspectRedactionTexts,
  listCompactedMessages,
  listCompactedUserIndex,
  listSessionMessages,
  piProviderIdOf,
  redactComposerResponse,
  redactFormResponse,
  readTaskList,
  renderEnvironment,
  resolvePosixPath,
  rollbackSessionMessage,
  SessionClosedError,
  type AgentConfig,
  type DurableSession,
  type ModelCatalog,
  type ModelRegistry,
  type ProviderCredentialPort,
  type ProviderModelRow,
  type ProviderRow,
  type SecurityContext,
  type SessionHost,
  type SyncSession,
  type SyncSessionClosedReason,
  type ToolHost,
  type ViewServer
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
import { IOS_HOST_CAPABILITIES } from '@shuvix/chat-protocol/hostCapabilities'
import { KNOWLEDGE_BUILTIN_PROJECT_ID } from '@shuvix/chat-protocol/knowledge'
import { REGISTRY_NOTE_PROJECT_IDS } from '@shuvix/chat-protocol/registryNotes'
import { SKILL_BUILTIN_PROJECT_ID } from '@shuvix/chat-protocol/skillNotes'
import { parseOAuthCredentialJson } from '@shuvix/chat-protocol/providerIdentity'
import {
  DEFAULT_RUNTIME_ENV_SETTING_KEY,
  DEFAULT_UNIKERNEL_CONFIG,
  type RuntimeEnvironment,
  type RuntimeEnvironmentStatus
} from '@shuvix/chat-protocol/runtimeEnvironment'
import type { SessionUnread } from '@shuvix/chat-protocol/sessionUnread'
import { TASK_LIST_TOOL_NAME } from '@shuvix/chat-protocol/taskList'
import {
  canChangeAclAccess,
  canRemoveAclEntry,
  widerPathAccess,
  type AclEntry
} from '@shuvix/chat-protocol/sessionAcl'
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
import { API_OVERRIDE_CHANNELS, API_TABLE } from '../../../desktop/src/shared/apiTable'
import {
  buildApi,
  createCommonOverrides,
  type ApiTransport,
  type WebApi
} from '../../../desktop/src/shared/buildApi'
import { iosUnkernelExecDriver, type SandboxStatus } from '../runtime/iosUnkernelExecDriver'
import {
  getIosBuiltinHookSource,
  getIosBuiltinPolicySource,
  IOS_BUILTIN_NOTE_PREFIX,
  listIosBuiltinAgents,
  listIosBuiltinBots,
  listIosBuiltinHooks,
  listIosBuiltinKnowledge,
  listIosBuiltinPolicies,
  listIosBuiltinSkillGroups,
  listIosBuiltinSkills,
  listIosKnowledgeMentions,
  readIosBuiltinNote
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
  type SessionDeletionPlan,
  type SessionSettings,
  type SettingsStore
} from '@shuvix/app-storage'
import { readHostText, writeHostText } from './iosNativeFs'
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
}

const ShuviXSystem = registerPlugin<ShuviXSystemPlugin>('ShuviXSystem')

const STATE_FILE = 'ios-state.json'
const SANDBOX_CWD = '/data/workspace'
const IOS_SANDBOX_ENV_ID = 'ios-alpine'
const IOS_APP_VERSION = 'ios-native'
const OAUTH_PROVIDER_SLUGS: ReadonlySet<string> = new Set(['xai', 'kimi-coding', 'openai'])
const OAUTH_DEVICE_ID_KEY = 'provider.oauthDeviceId'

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
  subAgent: Pick<InvokeMethodsOf<'subAgent'>, 'list' | 'openBuiltinNote'>
  policy: Pick<InvokeMethodsOf<'policy'>, 'list' | 'getSource' | 'openBuiltinNote'>
  hook: Pick<InvokeMethodsOf<'hook'>, 'list' | 'getSource' | 'openBuiltinNote'>
  skill: Pick<InvokeMethodsOf<'skill'>, 'list' | 'listGrouped' | 'openNote'>
  bot: Pick<InvokeMethodsOf<'bot'>, 'list' | 'openNote'>
  knowledge: Pick<InvokeMethodsOf<'knowledge'>, 'list' | 'openNote'>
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

function safeIosProviderError(error: unknown): string {
  const name = error instanceof Error ? error.name : ''
  const allowed = new Set([
    'Error',
    'ProviderValidationError',
    'ProviderWriteNotAppliedError',
    'ProviderStateConflictError',
    'ProviderSyncConflictError',
    'ProviderLegacyMigrationError',
    'ProviderModelFetchError'
  ])
  return allowed.has(name) ? name : 'ProviderError'
}

const IOS_LOCALE_TABLES: Record<string, Record<string, unknown>> = {
  zh: zhLocale as unknown as Record<string, unknown>,
  en: enLocale as unknown as Record<string, unknown>,
  ja: jaLocale as unknown as Record<string, unknown>
}

function translateIosKey(lang: string, key: string): string {
  const short = (lang || 'zh').slice(0, 2).toLowerCase()
  const lookup = (table: Record<string, unknown>): string | undefined => {
    let cur: unknown = table
    for (const part of key.split('.')) {
      if (!cur || typeof cur !== 'object') return undefined
      cur = (cur as Record<string, unknown>)[part]
    }
    return typeof cur === 'string' ? cur : undefined
  }
  return (
    lookup(IOS_LOCALE_TABLES[short] ?? IOS_LOCALE_TABLES.en) ?? lookup(IOS_LOCALE_TABLES.en) ?? key
  )
}

/** 构造经 `shuvix-execd` 执行的内置工具集合（复用 `@shuvix/agent-runtime` 单一真源） */
function buildIosRuntimeTools(defaultCwd: string, getDefaultCwd: () => string): ToolRegistration[] {
  return createExecRuntimeTools({
    getClient: () => iosUnkernelExecDriver.ensureClient(),
    defaultCwd,
    getDefaultCwd,
    environmentNote:
      'Note: runs in a lightweight on-device Wasm Alpine Linux sandbox without systemd/cgroups/Docker daemon support.',
    onLog: (level, scope, msg) => iosAppLog.append(level, scope, msg)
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
    mountedProjects: []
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
  private providerLegacyCleanupPending = false
  private providerLegacyCarrier: Record<string, unknown> | null = null
  private projectService!: SharedProjectService
  private sessionCatalog!: IosSessionCatalog
  private registry!: ModelRegistry
  private sessionHost!: SessionHost
  private viewServer!: ViewServer
  private readonly knownStorages = new Set<string>()
  private readonly openedListeners = new Set<(session: SyncSession) => void>()
  private readonly closedListeners = new Set<
    (sessionId: string, reason: SyncSessionClosedReason) => void
  >()
  private readonly eventListeners = new Map<string, Set<(...payload: unknown[]) => void>>()
  private readonly syncFrameListeners = new Set<(link: string, frame: JsonValue) => void>()
  private readonly syncLinks = new Map<string, FrameLink>()
  private readonly ptys = new Map<string, PtyHandle>()
  private readonly oauthLogins = new Map<string, AbortController>()
  private oauthDeviceIdCache: string | undefined
  private readonly oauthPrompts = new Map<
    string,
    { id: string; resolve: (value: string) => void; close: (reason: Error) => void }
  >()
  private persistInFlight: Promise<void> | null = null
  private persistDirty = false
  private persistError: unknown
  private writeQueue: Promise<void> = Promise.resolve()
  private runningSessions = new Set<string>()
  private readonly pendingDeleteErrors = new Map<string, string>()

  /** Session workspace: project root for members, otherwise the session's path snapshot. */
  private workspaceDirForSession(sessionId: string): string {
    const session = this.sessionCatalog?.getById(sessionId)
    if (!session) return SANDBOX_CWD
    if (session.projectId) {
      const project = this.projectService.getById(session.projectId)
      if (project?.path) return project.path
    }
    return session.settings?.workingDirectory || SANDBOX_CWD
  }

  private aclFor(sessionId: string, workspaceOverride?: string): AclEntry[] {
    if (this.sessionCatalog.isSealed(sessionId)) return []
    const session = this.sessionCatalog.getById(sessionId)
    if (!session) return []
    const now = session.createdAt
    const workspaceDir = workspaceOverride ?? this.workspaceDirForSession(sessionId)
    const derived: AclEntry[] = [
      {
        id: `ios-workdir-${sessionId}`,
        sessionId,
        kind: 'path',
        target: workspaceDir,
        access: 'write',
        source: 'workdir',
        sourceKey: '',
        createdAt: now,
        updatedAt: now
      },
      {
        id: `ios-tmp-${sessionId}`,
        sessionId,
        kind: 'path',
        target: '/tmp',
        access: 'write',
        source: 'system',
        sourceKey: 'tmp',
        createdAt: now,
        updatedAt: now
      }
    ]
    return [
      ...derived,
      ...this.data.aclEntries
        .filter((row) => row.sessionId === sessionId)
        .map((row) => ({ ...row }))
    ]
  }

  private applyAclGrant(
    draft: PersistedIosData,
    sessionId: string,
    path: string,
    access: 'read' | 'write'
  ): AclEntry | null {
    if (
      this.sessionCatalog.isSealed(sessionId) ||
      !this.sessionCatalog.has(sessionId) ||
      !path.startsWith('/')
    ) {
      return null
    }
    const now = Date.now()
    const existing = draft.aclEntries.find(
      (row) =>
        row.sessionId === sessionId &&
        row.kind === 'path' &&
        row.source === 'user' &&
        row.target === path
    )
    if (existing) {
      existing.access = widerPathAccess(existing.access, access)
      existing.updatedAt = now
    } else {
      draft.aclEntries.push({
        id: makeId('acl'),
        sessionId,
        kind: 'path',
        target: path,
        access,
        source: 'user',
        sourceKey: '',
        createdAt: now,
        updatedAt: now
      })
    }
    const entry = existing ?? draft.aclEntries[draft.aclEntries.length - 1]
    return { ...entry }
  }

  /**
   * Queue an ACL grant on the serialized state slot. The entry is published to confirmed
   * memory, authorization checks and events only after its state snapshot write succeeds.
   */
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
      return await this.runStateTransaction((draft) => {
        const entry = this.applyAclGrant(draft, sessionId, path, access)
        if (!entry) return { result: null, changed: false }
        return {
          result: entry,
          changed: true,
          commit: () => this.emitAppEvent({ type: 'session.configChanged', sessionId })
        }
      })
    } catch {
      return null
    }
  }

  private async realPath(path: string): Promise<string> {
    const client = await iosUnkernelExecDriver.ensureClient()
    return await client.realpath(path, true)
  }

  private requestUserInput(sessionId: string, request: InputRequest): Promise<InputResponse> {
    const session = this.sessionHost.get(sessionId)
    return session
      ? session.requestUserInput(request)
      : Promise.reject(new Error(`Session ${sessionId} is not active`))
  }

  /** 按会话装配的共享交互工具；传空 id 只用于工具目录元数据，不会执行。 */
  private interactionTools(sessionId: string): ToolRegistration[] {
    const lang = this.settings.get('general.language') || 'zh'
    return [
      createAskTool({
        requestUserInput: (request) => this.requestUserInput(sessionId, request),
        label: translateIosKey(lang, BUILTIN_TOOL_PRESENTATIONS.ask.labelKey)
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
    const workspaceDir = this.workspaceDirForSession(sessionId)
    return [
      ...buildIosRuntimeTools(workspaceDir, () => this.workspaceDirForSession(sessionId)),
      ...this.interactionTools(sessionId)
    ]
  }

  private securityFor(sessionId: string, workspaceOverride?: string): SecurityContext {
    const workspaceDir = workspaceOverride ?? this.workspaceDirForSession(sessionId)
    return createIosSecurityContext({
      sessionId,
      workspaceDir,
      language: () => this.settings.get('general.language') || 'zh',
      aclEntries: () => this.aclFor(sessionId, workspaceDir),
      persistGrant: (mode, path) => {
        void this.grantAclConfirmed(sessionId, path, mode)
      },
      requestUserInput: (request) => this.requestUserInput(sessionId, request),
      isDirectory: async (path) => {
        try {
          const client = await iosUnkernelExecDriver.ensureClient()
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
    for (const sessionId of eligibleIds) {
      await this.viewServer.deleteSession(sessionId)
      await this.sessionHost.delete(sessionId)
    }
    await this.sessionCatalog.deletePreparedDeletion(plan)
    await this.finalizeDeletedSessionState(eligibleIds, record)
    this.releaseSealed(record.sessionIds)
    this.pendingDeleteErrors.delete(this.pendingDeletionKey(record))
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
      normalizePath: (path) => path.trim() || SANDBOX_CWD,
      defaultNameFromPath: (path) => path.split('/').filter(Boolean).pop() || path,
      validateDefaultAgent: (value) => {
        if (value !== 'work') throw new Error(`Unsupported iOS project agent: ${value}`)
      },
      validateFields: (params) => {
        const seeded = 'settings' in params ? params.settings : undefined
        const knowledgeBases = params.knowledgeBases ?? seeded?.knowledgeBases
        if (knowledgeBases && knowledgeBases.length > 0) {
          throw new Error('Project knowledge bases are not supported by the iOS runtime yet')
        }
        const tool = params.tool ?? seeded?.tool
        if (tool && Object.keys(tool).length > 0) {
          throw new Error('Advanced project tool settings are not supported by the iOS runtime yet')
        }
      },
      normalizeEnabledTools: (tools) => {
        if (tools.length > 0) {
          throw new Error('Project extensions are not supported by the iOS runtime yet')
        }
        return []
      },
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

    this.settings = await createIosSettingsStore(DEFAULT_SETTINGS)

    const raw = await readHostText(STATE_FILE)
    let legacyProviderInput: unknown = {}
    if (raw !== null) {
      let parsedUnknown: unknown
      try {
        parsedUnknown = JSON.parse(raw)
      } catch {
        throw new Error('Invalid iOS state storage')
      }
      if (!parsedUnknown || typeof parsedUnknown !== 'object' || Array.isArray(parsedUnknown)) {
        throw new Error('Invalid iOS state storage')
      }
      const parsed = parsedUnknown as Record<string, unknown>
      legacyProviderInput = {
        providers: parsed.providers,
        models: parsed.models,
        oauthRecords: parsed.oauthRecords
      }
      const carrier: Record<string, unknown> = {}
      for (const key of ['providers', 'models', 'oauthRecords'] as const) {
        if (Object.prototype.hasOwnProperty.call(parsed, key)) carrier[key] = parsed[key]
      }
      this.providerLegacyCarrier = Object.keys(carrier).length > 0 ? carrier : null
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
        unreadSessionIds: Array.isArray(parsed.unreadSessionIds)
          ? (parsed.unreadSessionIds as string[])
          : [],
        aclEntries: Array.isArray(parsed.aclEntries) ? (parsed.aclEntries as AclEntry[]) : [],
        pendingSessionDeletions: pendingRecords
      }
      // ios-state.json.sessions is legacy data: never read, migrate or write back.
    }

    this.providerService = await createIosProviderService({
      legacyImport: legacyProviderInput,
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

    this.projectService = await createIosProjectService(this.projectPorts())
    this.sessionCatalog = await createIosSessionCatalog({
      membership: {
        admitMembership: (targets, options) => this.projectService.admitMembership(targets, options)
      }
    })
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

    const credPort = this.providerService.credentialPort()
    this.registry = createModelRegistry({ port: credPort })
    await this.providerService.syncAllBuiltinModels()
    await this.providerService.fillAllMissingCapabilities()

    const redaction = await createIosRedactionHost((message) =>
      iosAppLog.append('error', 'redaction', message)
    )
    const toolHost: ToolHost = {
      buildBuiltinTools: ({ sessionId }) => {
        return this.catalogTools(sessionId).map((tool) =>
          wrapIosTool(tool, {
            sessionId,
            workspaceDir: () => this.workspaceDirForSession(sessionId),
            redaction: () => this.sessionHost.get(sessionId)?.redaction,
            security: (workspaceDir) => this.securityFor(sessionId, workspaceDir),
            realPath: (path) => this.realPath(path),
            onRedactionError: (message) => iosAppLog.append('error', 'redaction', message),
            onPathError: (message) => iosAppLog.append('warn', 'security', message)
          })
        )
      },
      resolveAgentTools: async () => ({ sandboxed: true }),
      rebuildAgentTools: () => ({})
    }

    const modelCatalog: ModelCatalog = {
      registry: this.registry,
      port: credPort
    }

    const sessionStorage = createIosSessionStorage(this.knownStorages)

    const rawSessionHost = createSessionHost({
      models: this.registry.models,
      modelCatalog,
      toolHost,
      redaction,
      redactionPolicy: (request) =>
        egressDecisionOf(
          this.securityFor(request.sessionId),
          this.policyProviderName(request.provider),
          request.model
        ),
      resolveAgentConfig: (sessionId): AgentConfig => {
        const session = this.sessionCatalog.getById(sessionId)
        const project = session?.projectId
          ? this.projectService.getById(session.projectId)
          : undefined
        const workspaceDir = this.workspaceDirForSession(sessionId)
        const def = this.resolveDefaultModel()
        const provider = session?.settings.model?.provider || def.provider
        const modelId = session?.settings.model?.modelId || def.model
        const thinkingLevel =
          (session?.settings.thinkingLevel as ThinkingLevel | undefined) ||
          (this.settings.get('general.defaultThinkingLevel') as ThinkingLevel | undefined) ||
          'off'
        return {
          profile: {
            name: project?.settings.defaultAgent ?? 'work',
            displayName: 'ShuviX',
            description: 'On-device ShuviX assistant',
            tools: this.catalogTools().map((tool) => tool.name),
            promptBlocks: ['environment'],
            systemPrompt: [
              'You are ShuviX running natively on iOS. Answer concisely and helpfully. When asked to inspect/edit workspace files or run shell commands, use your built-in tools (which run inside the on-device Alpine Linux shuvix-execd sandbox).',
              project?.systemPrompt
            ]
              .filter((part) => part && part.trim().length > 0)
              .join('\n\n')
          },
          ...(provider && modelId ? { model: { provider, modelId } } : {}),
          thinkingLevel,
          cwd: workspaceDir,
          toolOverlay: session?.settings?.enabledTools ?? project?.settings.enabledTools ?? []
        }
      },
      promptBlocks: (ctx) => ({
        environment: renderEnvironment(
          this.settings.get('general.language') === 'en' ? 'en' : 'zh',
          {
            workingDirectory: this.workspaceDirForSession(ctx.rootSessionId ?? ctx.sessionId),
            shell: '/bin/sh',
            os: 'Alpine Linux (iOS on-device Wasm sandbox, zero-Node)',
            platform: 'linux',
            date: localDate(),
            language: this.settings.get('general.language') === 'en' ? 'English' : '中文',
            appVersion: IOS_APP_VERSION
          }
        )
      }),
      openStorage: (sessionId) => {
        if (!this.sessionCatalog.has(sessionId) || this.sessionCatalog.isSealed(sessionId)) {
          throw new Error(`Session ${sessionId} is not available`)
        }
        return sessionStorage.openStorage(sessionId)
      },
      storageExists: (sessionId) =>
        this.sessionCatalog.has(sessionId) && !this.sessionCatalog.isSealed(sessionId)
          ? sessionStorage.storageExists(sessionId)
          : false,
      deleteStorage: sessionStorage.deleteStorage,
      isPinned: (sid) => this.viewServer?.hasSubscribers(sid) ?? false,
      eventSink: {
        broadcast: (event: ChatEvent) => {
          this.emit('agent:event', event)
        }
      },
      onSessionOpened: (session: DurableSession) => {
        for (const fn of [...this.openedListeners]) {
          try {
            fn(session)
          } catch {
            // ignore
          }
        }
      },
      onSessionClosed: (sessionId, reason) => {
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

    this.sessionHost = this.wrapSessionHost(rawSessionHost)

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
      authorize: () => true
    })

    await this.attemptLegacyProviderCleanupAtInit()
    await this.recoverPendingDeletions()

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

  private async stripLegacyProviderStateKeysNow(): Promise<void> {
    if (this.providerService?.hasCredentialDecryptFailures()) {
      throw new Error('Provider credential snapshot has unreadable rows')
    }
    const raw = await readHostText(STATE_FILE)
    if (raw === null) {
      this.providerLegacyCarrier = null
      return
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch {
      throw new Error('Invalid iOS state storage during provider cleanup')
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Invalid iOS state storage during provider cleanup')
    }
    const record = parsed as Record<string, unknown>
    let changed = false
    for (const key of ['providers', 'models', 'oauthRecords']) {
      if (Object.prototype.hasOwnProperty.call(record, key)) {
        delete record[key]
        changed = true
      }
    }
    if (!changed) {
      this.providerLegacyCarrier = null
      return
    }
    await writeHostText(STATE_FILE, JSON.stringify(record, null, 2))
    this.providerLegacyCarrier = null
  }

  private async writeStateSnapshot(snapshot: string): Promise<void> {
    let text = snapshot
    if (this.providerLegacyCleanupPending && this.providerLegacyCarrier) {
      const parsed = JSON.parse(snapshot) as Record<string, unknown>
      for (const [key, value] of Object.entries(this.providerLegacyCarrier)) {
        parsed[key] = value
      }
      text = JSON.stringify(parsed, null, 2)
    }
    await writeHostText(STATE_FILE, text)
  }

  private cloneStateData(data: PersistedIosData): PersistedIosData {
    return JSON.parse(JSON.stringify(data)) as PersistedIosData
  }

  private async attemptLegacyProviderCleanupAtInit(): Promise<void> {
    if (!this.providerLegacyCarrier) {
      this.providerLegacyCleanupPending = false
      return
    }
    if (this.providerService.hasCredentialDecryptFailures()) {
      this.providerLegacyCleanupPending = true
      iosAppLog.append(
        'warn',
        'provider',
        'legacy provider state cleanup deferred: unreadable credential rows'
      )
      return
    }
    const run = this.writeQueue.then(async () => {
      try {
        await this.stripLegacyProviderStateKeysNow()
        this.providerLegacyCleanupPending = false
      } catch (error) {
        this.providerLegacyCleanupPending = true
        iosAppLog.append(
          'error',
          'provider',
          `legacy provider state cleanup failed: ${safeIosProviderError(error)}`
        )
      }
    })
    this.writeQueue = run.then(
      () => undefined,
      () => undefined
    )
    await run
  }

  private scheduleLegacyProviderCleanupRetry(): Promise<void> {
    if (!this.providerLegacyCleanupPending) return Promise.resolve()
    const run = this.writeQueue.then(async () => {
      try {
        await this.stripLegacyProviderStateKeysNow()
        this.providerLegacyCleanupPending = false
      } catch (error) {
        this.providerLegacyCleanupPending = true
        iosAppLog.append(
          'error',
          'provider',
          `legacy provider state cleanup retry failed: ${safeIosProviderError(error)}`
        )
      }
    })
    this.writeQueue = run.then(
      () => undefined,
      () => undefined
    )
    return run
  }

  private retryProviderMaintenance(): void {
    void this.scheduleLegacyProviderCleanupRetry()
    if (this.providerService) void this.providerService.retryPendingSideEffects()
  }

  private async settleProviderSideEffects(): Promise<void> {
    await this.scheduleLegacyProviderCleanupRetry()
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
      return await open(sessionId)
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

  private oauthSlugOf(providerRowId: string): string | undefined {
    const provider = this.providerService.getById(providerRowId)
    if (!provider || provider.isBuiltin !== 1) return undefined
    return OAUTH_PROVIDER_SLUGS.has(provider.name) ? provider.name : undefined
  }

  private oauthDeviceId(): string {
    const existing = this.settings.getOptimistic(OAUTH_DEVICE_ID_KEY)
    if (existing) {
      this.oauthDeviceIdCache = existing
      return existing
    }
    const next = this.oauthDeviceIdCache ?? makeId('ios-dev')
    this.oauthDeviceIdCache = next
    void this.settings.set(OAUTH_DEVICE_ID_KEY, next).catch((error) => {
      iosAppLog.append('error', 'settings', `failed to persist OAuth device id: ${String(error)}`)
    })
    return next
  }

  private oauthExpiresOf(json: string | undefined): number | null {
    return parseOAuthCredentialJson(json)?.expires ?? null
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
      void this.sessionCatalog.touchActive(sessionId).catch((error) => {
        iosAppLog.append(
          'warn',
          'session-activity',
          `lastActiveAt update failed session=${sessionId}: ${error instanceof Error ? error.message : String(error)}`
        )
      })
    }
    return {
      onAdmitted: (info) => record(info.entryId),
      onPlaced: (info) => record(info.entryId)
    }
  }

  private async applyAutoTitle(sessionId: string, maskedText: string): Promise<void> {
    const title = maskedText.trim().slice(0, 32)
    if (!title) return
    try {
      const changed = await this.sessionCatalog.autoTitleIfDefault(sessionId, title)
      if (changed) {
        this.emit('agent:event', {
          type: 'session_title_updated',
          sessionId,
          title
        })
      }
    } catch (error) {
      iosAppLog.append(
        'warn',
        'session-title',
        `auto title failed session=${sessionId}: ${error instanceof Error ? error.message : String(error)}`
      )
    }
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
      const p = args[0] as { id?: string; data?: string } | undefined
      if (p?.id && typeof p.data === 'string') {
        const pty = this.ptys.get(p.id)
        if (pty) void pty.write(encodeUtf8(p.data)).catch(() => undefined)
      }
      return
    }
    if (channel === 'terminal:resize') {
      const p = args[0] as { id?: string; cols?: number; rows?: number } | undefined
      if (p?.id && p.cols && p.rows) {
        const pty = this.ptys.get(p.id)
        if (pty) void pty.resize(p.cols, p.rows).catch(() => undefined)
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
        openFolder: () => ({ success: true }),
        revealPath: () => ({ success: true }),
        adjustWindowWidth: () => undefined,
        setBrowserOffset: () => undefined,
        openDirectoryDialog: () => null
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
        list: () => {
          const lang = this.settings.get('general.language') || 'zh'
          return this.catalogTools().map((tool) => {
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
                    : tool.description
            }
          })
        },
        definitions: () => {
          const lang = this.settings.get('general.language') || 'zh'
          return this.catalogTools().map((tool) => {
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
          await this.scheduleLegacyProviderCleanupRetry()
          return { success: result.success }
        },
        toggleEnabled: async (params) => {
          const result = await this.providerService.setProviderEnabled(params.id, params.isEnabled)
          await this.scheduleLegacyProviderCleanupRetry()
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
        // Classifier model selection is intentionally not offered on iOS in 1A (security slice).
        listClassifierModels: () => [],
        toggleModelEnabled: async (params) => {
          const result = await this.providerService.setProviderModelEnabled(
            params.id,
            params.isEnabled
          )
          await this.scheduleLegacyProviderCleanupRetry()
          return { success: result.success }
        },
        syncModels: async (params) => {
          await this.settleProviderSideEffects()
          const result = await this.providerService.syncModelsFromProvider(params.providerId)
          await this.scheduleLegacyProviderCleanupRetry()
          return result
        },
        add: async (params) => {
          const provider = await this.providerService.addProvider({
            name: params.name,
            baseUrl: params.baseUrl,
            apiKey: params.apiKey,
            apiProtocol: params.apiProtocol,
            metadata: params.metadata
          })
          await this.scheduleLegacyProviderCleanupRetry()
          return provider
        },
        delete: async (params) => {
          const ok = await this.providerService.deleteProvider(params.id)
          await this.scheduleLegacyProviderCleanupRetry()
          return { success: ok }
        },
        addModel: async (params) => {
          const result = await this.providerService.addProviderModel(
            params.providerId,
            params.modelId
          )
          await this.scheduleLegacyProviderCleanupRetry()
          return { success: result.success }
        },
        deleteModel: async (id) => {
          const ok = await this.providerService.deleteProviderModel(id)
          await this.scheduleLegacyProviderCleanupRetry()
          return { success: ok }
        },
        updateModelCapabilities: async (params) => {
          const ok = await this.providerService.patchProviderModelCapabilities(
            params.id,
            params.capabilities
          )
          await this.scheduleLegacyProviderCleanupRetry()
          return { success: ok }
        },
        oauthStatus: async (id) => {
          await this.settleProviderSideEffects()
          const slug = this.oauthSlugOf(id)
          if (!slug) {
            return { supported: false, connected: false, expiresAt: null, pending: false }
          }
          let connected = false
          try {
            connected = (await this.registry.models.checkAuth(slug))?.type === 'oauth'
          } catch {
            connected = false
          }
          const oauth = this.providerService.readOAuthCredential(id)
          return {
            supported: true,
            slug,
            connected,
            expiresAt: connected ? this.oauthExpiresOf(oauth) : null,
            pending: this.oauthLogins.has(slug)
          }
        },
        oauthLogin: async (id) => {
          const slug = this.oauthSlugOf(id)
          if (!slug) return { success: false, error: `Provider ${id} does not support OAuth` }
          if (this.oauthLogins.has(slug)) {
            return { success: false, error: 'OAuth login already in progress' }
          }
          const controller = new AbortController()
          this.oauthLogins.set(slug, controller)
          try {
            await this.registry.models.login(
              slug,
              'oauth',
              {
                signal: controller.signal,
                notify: (e: AuthEvent) => {
                  switch (e.type) {
                    case 'device_code':
                      this.emit('provider:oauth-event', {
                        providerId: id,
                        kind: 'device_code',
                        userCode: e.userCode,
                        verificationUri: e.verificationUri,
                        expiresInSeconds: e.expiresInSeconds
                      })
                      return
                    case 'auth_url':
                      this.emit('provider:oauth-event', {
                        providerId: id,
                        kind: 'auth_url',
                        url: e.url
                      })
                      return
                    case 'info':
                    case 'progress':
                      this.emit('provider:oauth-event', {
                        providerId: id,
                        kind: 'message',
                        message: e.message
                      })
                  }
                },
                prompt: (pr: AuthPrompt) => {
                  if (pr.type === 'select') {
                    return Promise.reject(new Error('OAuth select prompt not supported'))
                  }
                  const promptId = makeId('oauth-prompt')
                  const input =
                    pr.type === 'manual_code'
                      ? 'manual_code'
                      : pr.type === 'secret'
                        ? 'secret'
                        : 'text'
                  return new Promise<string>((resolve, reject) => {
                    const close = (reason: Error): void => {
                      if (this.oauthPrompts.get(slug)?.id === promptId) {
                        this.oauthPrompts.delete(slug)
                        this.emit('provider:oauth-event', {
                          providerId: id,
                          kind: 'prompt_closed',
                          promptId
                        })
                        reject(reason)
                      }
                    }
                    this.oauthPrompts.set(slug, {
                      id: promptId,
                      resolve: (val) => {
                        if (this.oauthPrompts.get(slug)?.id === promptId) {
                          this.oauthPrompts.delete(slug)
                          this.emit('provider:oauth-event', {
                            providerId: id,
                            kind: 'prompt_closed',
                            promptId
                          })
                          resolve(val)
                        }
                      },
                      close
                    })
                    pr.signal?.addEventListener('abort', () => close(new Error('Aborted')), {
                      once: true
                    })
                    this.emit('provider:oauth-event', {
                      providerId: id,
                      kind: 'prompt',
                      promptId,
                      input,
                      message: pr.message,
                      placeholder: pr.placeholder
                    })
                  })
                }
              },
              { getDeviceId: () => this.oauthDeviceId(), agentName: 'ShuviX' }
            )
            // Credential persistence (shared provider store) is the sole change/event owner;
            // do not auto-enable the provider, seed models, or persist ios-state provider keys.
            await this.scheduleLegacyProviderCleanupRetry()
            return { success: true }
          } catch (err) {
            if (controller.signal.aborted) {
              return { success: false, error: 'OAuth login cancelled', cancelled: true }
            }
            iosAppLog.append('warn', 'provider', `OAuth login failed: ${safeIosProviderError(err)}`)
            return { success: false, error: 'OAuth login failed' }
          } finally {
            this.oauthLogins.delete(slug)
            this.oauthPrompts.get(slug)?.close(new Error('Login finished'))
            this.emit('provider:oauth-event', { providerId: id, kind: 'finished' })
          }
        },
        oauthCancel: (id) => {
          const slug = this.oauthSlugOf(id)
          if (slug) {
            this.oauthLogins.get(slug)?.abort()
            this.oauthPrompts.get(slug)?.close(new Error('Cancelled'))
          }
          return { success: true }
        },
        oauthLogout: async (id) => {
          const slug = this.oauthSlugOf(id)
          try {
            if (slug) {
              await this.registry.models.logout(slug)
            } else {
              await this.providerService.clearOAuthCredential(id)
            }
          } catch (err) {
            iosAppLog.append(
              'warn',
              'provider',
              `OAuth logout failed: ${safeIosProviderError(err)}`
            )
            throw new Error('OAuth logout failed')
          }
          await this.scheduleLegacyProviderCleanupRetry()
          return { success: true }
        },
        oauthAnswer: (params) => {
          const slug = this.oauthSlugOf(params.id)
          const pending = slug ? this.oauthPrompts.get(slug) : undefined
          if (pending && pending.id === params.promptId) {
            pending.resolve(params.value)
            return { success: true }
          }
          return { success: false }
        }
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
        agentOptions: () => [{ name: 'work', label: 'ShuviX' }]
      },

      session: {
        list: () => this.sessionCatalog.list().map((s) => this.toSessionInfo(s)),
        getById: (id) => {
          const s = this.sessionCatalog.getById(id)
          return s ? this.toSessionInfo(s) : null
        },
        create: async (params) => {
          if (params?.parentId !== undefined && params.parentId !== null) {
            throw new Error('Sub-sessions are not supported by the iOS runtime yet')
          }
          if (params?.bot?.trim()) {
            throw new Error('Bot sessions are not supported by the iOS runtime yet')
          }
          if (params?.workProject?.trim()) {
            throw new Error('Bot work projects are not supported by the iOS runtime yet')
          }
          if (params?.notebookPath?.trim()) {
            throw new Error('Notebook sessions are only opened through their note entry')
          }
          const projectId = params?.projectId ?? null
          const project = projectId ? this.projectService.getById(projectId) : undefined
          const rawTitle = typeof params?.title === 'string' ? params.title.trim() : ''
          const settings: SessionSettings = {
            enabledTools: project?.settings.enabledTools ?? [],
            runtimeEnvId: this.resolveRuntimeEnvId(params?.runtimeEnvId)
          }
          const session = await this.sessionCatalog.createSession({
            id: makeId('sess'),
            ...(rawTitle ? { title: rawTitle } : {}),
            defaultTitle: 'New Chat',
            projectId,
            parentId: null,
            settings
          })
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
          if (!Array.isArray(params.enabledTools) || params.enabledTools.length > 0) {
            return { success: false }
          }
          const changed = await this.sessionCatalog.updateSettings(params.id, {
            enabledTools: []
          })
          if (!changed) return { success: false }
          this.emitAppEvent({ type: 'session.configChanged', sessionId: params.id })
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
          const out: Record<string, SessionUnread> = {}
          const now = Date.now()
          for (const id of this.data.unreadSessionIds) {
            if (this.sessionCatalog.isSealed(id) || !this.sessionCatalog.has(id)) continue
            const s = this.sessionCatalog.getById(id)
            out[id] = { since: s?.lastActiveAt ?? now, failed: false, manual: true }
          }
          return out
        },
        markRead: async (sessionId) => {
          if (this.sessionCatalog.isSealed(sessionId) || !this.sessionCatalog.has(sessionId)) {
            return { success: false }
          }
          try {
            const ok = await this.runStateTransaction((draft) => {
              if (this.sessionCatalog.isSealed(sessionId) || !this.sessionCatalog.has(sessionId)) {
                return { result: false, changed: false }
              }
              if (!draft.unreadSessionIds.includes(sessionId)) {
                return { result: true, changed: false }
              }
              draft.unreadSessionIds = draft.unreadSessionIds.filter((x) => x !== sessionId)
              return { result: true, changed: true }
            })
            return { success: ok }
          } catch {
            return { success: false }
          }
        },
        markAllRead: async () => {
          try {
            const ok = await this.runStateTransaction((draft) => {
              if (draft.unreadSessionIds.length === 0) {
                return { result: true, changed: false }
              }
              draft.unreadSessionIds = []
              return { result: true, changed: true }
            })
            return { success: ok }
          } catch {
            return { success: false }
          }
        },
        markUnread: async (sessionId) => {
          if (
            !sessionId ||
            this.sessionCatalog.isSealed(sessionId) ||
            !this.sessionCatalog.has(sessionId)
          ) {
            return { success: false }
          }
          try {
            const ok = await this.runStateTransaction((draft) => {
              if (this.sessionCatalog.isSealed(sessionId) || !this.sessionCatalog.has(sessionId)) {
                return { result: false, changed: false }
              }
              if (draft.unreadSessionIds.includes(sessionId)) {
                return { result: true, changed: false }
              }
              draft.unreadSessionIds.push(sessionId)
              return { result: true, changed: true }
            })
            return { success: ok }
          } catch {
            return { success: false }
          }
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
            const changed = await this.runStateTransaction((draft) => {
              if (this.sessionCatalog.isSealed(params.id) || !this.sessionCatalog.has(params.id)) {
                return { result: false, changed: false }
              }
              const entry = draft.aclEntries.find(
                (row) => row.sessionId === params.id && row.id === params.entryId
              )
              if (!entry || entry.source !== 'user' || !canChangeAclAccess(entry)) {
                return { result: false, changed: false }
              }
              entry.access = params.access
              entry.updatedAt = Date.now()
              return {
                result: true,
                changed: true,
                commit: () =>
                  this.emitAppEvent({ type: 'session.configChanged', sessionId: params.id })
              }
            })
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
            const changed = await this.runStateTransaction((draft) => {
              if (this.sessionCatalog.isSealed(params.id) || !this.sessionCatalog.has(params.id)) {
                return { result: false, changed: false }
              }
              const index = draft.aclEntries.findIndex(
                (row) => row.sessionId === params.id && row.id === params.entryId
              )
              const entry = index >= 0 ? draft.aclEntries[index] : undefined
              if (!entry || !canRemoveAclEntry(entry)) {
                return { result: false, changed: false }
              }
              draft.aclEntries.splice(index, 1)
              return {
                result: true,
                changed: true,
                commit: () =>
                  this.emitAppEvent({ type: 'session.configChanged', sessionId: params.id })
              }
            })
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
          let autoTitleTask: Promise<void> | undefined
          const res = await ds.submitUser(buildMultimodalUserInput(text, params.images), {
            ...(secrets === undefined ? {} : { composer: { secrets } }),
            onAdmitted: (info) => {
              activity.onAdmitted(info)
              autoTitleTask ??= this.applyAutoTitle(params.sessionId, admittedText)
            },
            onPlaced: (info) => activity.onPlaced(info)
          })
          if (autoTitleTask) await autoTitleTask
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
        previewChange: () => ({ locked: false, cache: 'none', reasons: [], promptTokens: 0 }),
        systemPromptStatus: () => ({ frozen: false, stale: [] }),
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
          const cols = params?.cols ?? 80
          const rows = params?.rows ?? 24
          const client = await iosUnkernelExecDriver.ensureClient()
          const handle = await client.ptyOpen({
            argv: ['/bin/sh'],
            cwd: SANDBOX_CWD,
            cols,
            rows
          })
          const id = String(handle.ptyId)
          this.ptys.set(id, handle)
          handle.onData((chunk) => {
            this.emit('terminal:data', { id, data: decodeUtf8(chunk) })
          })
          handle.onExit((ev) => {
            this.ptys.delete(id)
            this.emit('terminal:exit', { id, exitCode: ev.exit_code ?? 0 })
          })
          return { terminalId: id }
        },
        destroy: async (terminalId) => {
          const pty = this.ptys.get(terminalId)
          this.ptys.delete(terminalId)
          await pty?.kill().catch(() => undefined)
          return { success: true }
        }
      },

      files: {
        scan: async () => {
          if (iosUnkernelExecDriver.getStatus().phase !== 'running') {
            return { paths: [], truncated: false, root: SANDBOX_CWD }
          }
          try {
            const client = await iosUnkernelExecDriver.ensureClient()
            const entries = await client.readdir(SANDBOX_CWD)
            return {
              paths: entries.map((e) => e.name),
              truncated: false,
              root: SANDBOX_CWD
            }
          } catch {
            return { paths: [], truncated: false, root: SANDBOX_CWD }
          }
        },
        scanDir: async (params) => {
          if (iosUnkernelExecDriver.getStatus().phase !== 'running') {
            return { files: [], dirs: [], root: SANDBOX_CWD }
          }
          try {
            const client = await iosUnkernelExecDriver.ensureClient()
            const target = params.dir ? resolvePosixPath(SANDBOX_CWD, params.dir) : SANDBOX_CWD
            const entries = await client.readdir(target)
            const files: string[] = []
            const dirs: string[] = []
            for (const e of entries) {
              if (e.is_dir) dirs.push(e.name)
              else files.push(e.name)
            }
            return { files, dirs, root: SANDBOX_CWD }
          } catch {
            return { files: [], dirs: [], root: SANDBOX_CWD }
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
          if (iosUnkernelExecDriver.getStatus().phase !== 'running') {
            return { kind: 'error', path: params.path, message: 'Sandbox is not running' }
          }
          try {
            const client = await iosUnkernelExecDriver.ensureClient()
            const target = resolvePosixPath(SANDBOX_CWD, params.path)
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
        list: () => ({
          bots: listIosBuiltinBots(this.settings.get('general.language') || 'zh'),
          shadowed: [],
          invalid: [],
          archived: []
        }),
        openNote: (params) =>
          this.openOrReuseBuiltinNote(
            `${IOS_BUILTIN_NOTE_PREFIX}bot/${params.fileName.replace(/\.md$/, '')}`,
            params.title || params.fileName.replace(/\.md$/, '')
          ),
        listArchived: () => []
      },
      knowledge: {
        list: () => listIosBuiltinKnowledge(this.settings.get('general.language') || 'zh'),
        openNote: (params) =>
          this.openOrReuseBuiltinNote(
            `${IOS_BUILTIN_NOTE_PREFIX}knowledge/${params.path}`,
            params.title || params.path.split('/').pop()?.replace(/\.md$/, '') || 'Guide'
          )
      },
      library: {
        timeline: () => ({ entries: [], sessions: {} })
      },
      bgTask: {
        list: () => [],
        listAll: () => []
      },
      command: {
        list: () => []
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
        list: () => []
      },
      subAgent: {
        list: () => listIosBuiltinAgents(this.settings.get('general.language') || 'zh'),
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
        listInvalid: () => []
      },
      policy: {
        list: () => listIosBuiltinPolicies(this.settings.get('general.language') || 'zh'),
        getSource: (params) =>
          getIosBuiltinPolicySource(params.name, this.settings.get('general.language') || 'zh'),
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
        listInvalid: () => []
      },
      hook: {
        list: () => listIosBuiltinHooks(this.settings.get('general.language') || 'zh'),
        getSource: (params) =>
          getIosBuiltinHookSource(params.name, this.settings.get('general.language') || 'zh'),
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
        listInvalid: () => []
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
        listKnowledgeEntries: () =>
          listIosKnowledgeMentions(this.settings.get('general.language') || 'zh'),
        listSessions: () => []
      },
      artifact: {
        list: () => []
      },
      dbCredential: {
        list: () => []
      },
      telegram: {
        listBots: () => []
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
        list: () => []
      },
      classifierLog: {
        list: () => [],
        scenes: () => []
      },
      trigger: {
        logs: () => [],
        status: () => []
      },
      calendar: {
        daysInMonth: () => [],
        sessionsOnDay: () => [],
        reportDaysInMonth: () => [],
        firstEntryOnDay: () => null,
        reportOnDay: () => null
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
        consumePendingOpenSession: () => null
      },
      appLog: {
        info: () => iosAppLog.info(),
        tail: (cursor) => iosAppLog.tail(cursor)
      }
    }

    return compileInvokeHandlers(handlers, {
      knowledgeBaseOptions: () => ({ options: [], selected: [], explicit: false })
    })
  }
}

export async function createIosWindowApi(): Promise<WebApi> {
  installIosLogHooks()
  const host = new IosAppHost()
  await host.init()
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
