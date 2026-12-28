/**
 * 移动端宿主桥接公共类型、编译期契约表与纯工具函数。
 *
 * `RequiredCoreIosHandlers` 直接受桌面 `ShuviXAPI` 与 `API_TABLE` 约束：
 * 后续 Android 复刻宿主可直接复用本契约表，编译期即可确保不会静默漏掉任何核心业务通道。
 */
import enLocale from '@shuvix/chat-protocol/i18n/locales/en.json'
import jaLocale from '@shuvix/chat-protocol/i18n/locales/ja.json'
import zhLocale from '@shuvix/chat-protocol/i18n/locales/zh.json'
import { KNOWLEDGE_BUILTIN_PROJECT_ID } from '@shuvix/chat-protocol/knowledge'
import { REGISTRY_NOTE_PROJECT_IDS } from '@shuvix/chat-protocol/registryNotes'
import {
  DEFAULT_RUNTIME_ENV_SETTING_KEY,
  type RuntimeEnvironmentStatus
} from '@shuvix/chat-protocol/runtimeEnvironment'
import { SKILL_BUILTIN_PROJECT_ID } from '@shuvix/chat-protocol/skillNotes'
import { isToolSelectionEntry } from '@shuvix/chat-protocol/toolSelection'
import type { Session } from '@shuvix/app-storage'
import { API_OVERRIDE_CHANNELS, API_TABLE } from '../../../../desktop/src/shared/apiTable'
import type { SandboxStatus } from '../../runtime/iosUnkernelExecDriver'
import type { NativeWorkspacePaths } from '../iosHostExecdDriver'
import { IOS_BUILTIN_NOTE_PREFIX } from '../iosBuiltinRegistries'

export const STATE_FILE = 'ios-state.json'
export const IOS_SANDBOX_ENV_ID = 'ios-alpine'
export const IOS_APP_VERSION = 'ios-native'

export const DEFAULT_IOS_WORKSPACE_PATHS: Readonly<NativeWorkspacePaths> = {
  documentsPath: '/documents',
  shuvixPath: '/documents/shuvix',
  projectsPath: '/documents/Projects',
  tempWorkspacesPath: '/temp_workspace'
}

export const DEFAULT_SETTINGS: Record<string, string> = {
  'general.language': 'zh',
  'general.theme': 'system',
  'general.darkTheme': 'default-dark',
  'general.lightTheme': 'default-light',
  'general.fontSize': '14',
  'general.uiZoom': '100',
  'general.autoCheckUpdate': 'false',
  'general.defaultThinkingLevel': 'off',
  [DEFAULT_RUNTIME_ENV_SETTING_KEY]: IOS_SANDBOX_ENV_ID
}

const IOS_FIXED_BUILTIN_MCP_SERVERS: ReadonlySet<string> = new Set([
  'ssh',
  'browser',
  'database',
  'chrome',
  'web_search'
])

export function isFixedBuiltinMcpToolEntry(entry: string): boolean {
  const bare = entry.startsWith('-') ? entry.slice(1) : entry
  return bare.startsWith('mcp:') && IOS_FIXED_BUILTIN_MCP_SERVERS.has(bare.slice(4))
}

export function normalizeIosEnabledTools(names: readonly string[]): string[] {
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

export type IosSessionInfo = Session & { workingDirectory?: string | null }

export type InvokeHandler<F> = F extends (...args: infer A) => Promise<infer R>
  ? (...args: A) => R | Promise<R>
  : never

export type InvokeMethodsOf<NS extends keyof ShuviXAPI & keyof typeof API_TABLE> = {
  [M in keyof ShuviXAPI[NS] & keyof (typeof API_TABLE)[NS] as (typeof API_TABLE)[NS][M] extends {
    readonly kind: 'invoke'
  }
    ? M
    : never]: InvokeHandler<ShuviXAPI[NS][M]>
}

/** 必选核心处理器契约：缺任何一个核心方法都会导致 `npm run typecheck:ios` 编译失败，禁止静默漏实现 */
export interface RequiredCoreIosHandlers {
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
    | 'updateKnowledgeBases'
    | 'updateRuntimeEnv'
    | 'fork'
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
    | 'subAgentPrompt'
    | 'subSessionDestroy'
    | 'subSessionInterrupt'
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
    | 'goalStart'
    | 'respondToInput'
    | 'pendingInputs'
    | 'monitorList'
    | 'monitorDetail'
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
  files: Pick<InvokeMethodsOf<'files'>, 'scan' | 'scanDir' | 'read' | 'write'>
  fs: Pick<InvokeMethodsOf<'fs'>, 'listDirectories' | 'createDirectory' | 'locateFolder'>
  config: Pick<
    InvokeMethodsOf<'config'>,
    | 'buildExportSnapshot'
    | 'buildExportPayload'
    | 'parseImportPayload'
    | 'planImport'
    | 'applyImport'
  >
  mcp: Pick<
    InvokeMethodsOf<'mcp'>,
    'list' | 'add' | 'update' | 'delete' | 'connect' | 'disconnect' | 'getTools'
  >
  suggestion: Pick<InvokeMethodsOf<'suggestion'>, 'accept'>
  command: Pick<InvokeMethodsOf<'command'>, 'list'>
  redaction: Pick<InvokeMethodsOf<'redaction'>, 'resolve' | 'inspect'>
  mdMeta: Pick<InvokeMethodsOf<'mdMeta'>, 'get' | 'setEnabled' | 'setFill' | 'unsetFill'>
  artifact: Pick<InvokeMethodsOf<'artifact'>, 'list' | 'read'>
  subAgent: Pick<
    InvokeMethodsOf<'subAgent'>,
    | 'list'
    | 'listInvalid'
    | 'getSource'
    | 'createSource'
    | 'create'
    | 'save'
    | 'delete'
    | 'deleteByFile'
    | 'openNote'
    | 'openBuiltinNote'
    | 'openFolder'
  >
  policy: Pick<
    InvokeMethodsOf<'policy'>,
    | 'list'
    | 'listInvalid'
    | 'getSource'
    | 'create'
    | 'delete'
    | 'deleteByFile'
    | 'openNote'
    | 'openBuiltinNote'
    | 'openFolder'
  >
  hook: Pick<
    InvokeMethodsOf<'hook'>,
    | 'list'
    | 'listInvalid'
    | 'getSource'
    | 'create'
    | 'delete'
    | 'deleteByFile'
    | 'openNote'
    | 'openBuiltinNote'
    | 'openFolder'
  >
  skill: Pick<
    InvokeMethodsOf<'skill'>,
    | 'list'
    | 'listGrouped'
    | 'update'
    | 'deleteDefault'
    | 'parseMarkdown'
    | 'getDefaultDir'
    | 'listExternalDirs'
    | 'setGroupEnabled'
    | 'openNote'
  >
  bot: Pick<
    InvokeMethodsOf<'bot'>,
    | 'list'
    | 'openNote'
    | 'openFolder'
    | 'createNew'
    | 'archive'
    | 'listArchived'
    | 'restore'
    | 'deleteArchived'
    | 'deleteSessions'
    | 'deleteByFile'
  >
  shuvixMd: Pick<InvokeMethodsOf<'shuvixMd'>, 'validate'>
  tracking: Pick<
    InvokeMethodsOf<'tracking'>,
    'list' | 'openNote' | 'openFolder' | 'deleteItem' | 'setStatus'
  >
  calendar: Pick<
    InvokeMethodsOf<'calendar'>,
    | 'daysInMonth'
    | 'sessionsOnDay'
    | 'reportDaysInMonth'
    | 'firstEntryOnDay'
    | 'reportOnDay'
    | 'openReport'
    | 'deleteReport'
  >
  knowledge: Pick<InvokeMethodsOf<'knowledge'>, 'list' | 'openNote' | 'openFolder'>
  webSearch: Pick<InvokeMethodsOf<'webSearch'>, 'config' | 'setKey' | 'deleteKey' | 'test'>
  telegram: Pick<
    InvokeMethodsOf<'telegram'>,
    'listBots' | 'addBot' | 'updateBot' | 'deleteBot' | 'validateToken'
  >
  appLog: Pick<InvokeMethodsOf<'appLog'>, 'info' | 'tail'>
}

export type TypedIosHandlers = {
  [NS in keyof ShuviXAPI & keyof typeof API_TABLE]?: Partial<InvokeMethodsOf<NS>>
} & RequiredCoreIosHandlers

export interface TypedOverrideHandlers {
  knowledgeBaseOptions: InvokeHandler<ShuviXAPI['knowledge']['baseOptions']>
}

export function compileInvokeHandlers(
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

export function builtinNoteProjectId(notebookPath: string): string | null {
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

export function makeId(prefix: string): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `${prefix}-${crypto.randomUUID()}`
  }
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}

export function localDate(): string {
  const d = new Date()
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

export function decodeUtf8(bytes: Uint8Array): string {
  return new TextDecoder('utf-8', { fatal: false }).decode(bytes)
}

export function encodeUtf8(text: string): Uint8Array {
  return new TextEncoder().encode(text)
}

const IOS_LOCALE_TABLES: Record<string, Record<string, unknown>> = {
  zh: zhLocale as unknown as Record<string, unknown>,
  en: enLocale as unknown as Record<string, unknown>,
  ja: jaLocale as unknown as Record<string, unknown>
}

export function translateIosKey(lang: string, key: string, vars?: Record<string, unknown>): string {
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

export function sandboxStatusToEnvStatus(st: SandboxStatus): RuntimeEnvironmentStatus {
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
