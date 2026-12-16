/**
 * iOS 端进程内 `window.api`（ShuviXAPI）与 `ViewServer`（SyncLinkChannel）宿主桥接。
 *
 * 直接支撑完整的 `apps/desktop/src/renderer/src/App.tsx`（含 `<MobileShell />`、完整聊天页、
 * 侧栏、收件箱、设置页、提供商与模型管理、主题/多语言、文件与终端等），无需 iframe、无需 Loopback、
 * 无需在 Unkernel 内运行任何 Node.js。
 *
 * - 编排层：`@shuvix/agent-runtime`（`SessionHost` + `createModelRegistry` + `createViewServer`）
 *   直接运行在 iOS WKWebView Nitro 引擎中；
 * - 会话持久化：`@earendil-works/pi-durable/storage/indexeddb`（IndexedDB）；
 * - 元数据持久化：Swift `ShuviXFsPlugin`（App Sandbox `Documents/shuvix/ios-state.json`）；
 * - 网络请求：Swift `ShuviXStreamHttpPlugin`（原生 `URLSession` SSE，无 CORS 限制）；
 * - 工具与终端执行：按需懒启动零 Node.js Alpine Unkernel + 1.88 MiB 静态 `shuvix-execd`（SEP v1）。
 */
import { Capacitor, registerPlugin } from '@capacitor/core'
import { IndexedDbStorage } from '@earendil-works/pi-durable/storage/indexeddb'
import type { AuthEvent, AuthPrompt } from '@earendil-works/pi-ai'
import type { ToolRegistration } from '@earendil-works/pi-durable'
import {
  createModelRegistry,
  createSessionHost,
  createViewServer,
  FrameLink,
  renderEnvironment,
  type AgentConfig,
  type DurableSession,
  type ModelCatalog,
  type ModelRegistry,
  type ProviderCredentialPort,
  type ProviderModelRow,
  type ProviderRow,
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
import { BUILTIN_PROVIDERS } from '@shuvix/chat-protocol/providerCatalog'
import {
  DEFAULT_UNIKERNEL_CONFIG,
  HOST_ENVIRONMENT_ID,
  type RuntimeEnvironment,
  type RuntimeEnvironmentStatus
} from '@shuvix/chat-protocol/runtimeEnvironment'
import type { SessionUnread } from '@shuvix/chat-protocol/sessionUnread'
import type { JsonValue, SyncLinkChannel } from '@shuvix/chat-protocol/sync'
import type {
  ApiProtocol,
  AvailableModel,
  ModelCapabilities,
  ProviderInfo,
  ProviderModelInfo
} from '@shuvix/chat-protocol/types/provider'
import type { ThinkingLevel } from '@shuvix/chat-protocol/types/thinking'
import type { ExecClient, PtyHandle } from '@shuvix/exec-client'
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
  listIosBuiltinAgents,
  listIosBuiltinHooks,
  listIosBuiltinPolicies
} from './iosBuiltinRegistries'
import { readHostText, writeHostText } from './iosNativeFs'
import { installIosNativeFetch } from './iosStreamFetch'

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
const DEFAULT_BASH_TIMEOUT_MS = 120_000
const MAX_BASH_TIMEOUT_MS = 300_000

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

type TypedIosHandlers = {
  [NS in keyof ShuviXAPI & keyof typeof API_TABLE]?: {
    [M in keyof ShuviXAPI[NS] & keyof (typeof API_TABLE)[NS]]?: (typeof API_TABLE)[NS][M] extends {
      readonly kind: 'invoke'
    }
      ? InvokeHandler<ShuviXAPI[NS][M]>
      : never
  }
}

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
  settings: Record<string, string>
  providers: ProviderInfo[]
  models: ProviderModelInfo[]
  oauthRecords: Record<string, string>
  projects: Project[]
  sessions: Session[]
  unreadSessionIds: string[]
}

const DEFAULT_SETTINGS: Record<string, string> = {
  'general.language': 'zh',
  'general.theme': 'system',
  'general.darkTheme': 'github-dark',
  'general.lightTheme': 'github-light',
  'general.fontSize': '14',
  'general.uiZoom': '100',
  'general.autoCheckUpdate': 'false',
  'general.defaultThinkingLevel': 'off',
  'general.defaultRuntimeEnv': IOS_SANDBOX_ENV_ID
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

function resolvePosixPath(base: string, p: string): string {
  const raw = p.startsWith('/') ? p : `${base.replace(/\/+$/, '')}/${p}`
  const parts: string[] = []
  for (const seg of raw.split('/')) {
    if (!seg || seg === '.') continue
    if (seg === '..') parts.pop()
    else parts.push(seg)
  }
  return '/' + parts.join('/')
}

function decodeUtf8(bytes: Uint8Array): string {
  return new TextDecoder('utf-8', { fatal: false }).decode(bytes)
}

function encodeUtf8(text: string): Uint8Array {
  return new TextEncoder().encode(text)
}

function seedBuiltinProviders(existing: ProviderInfo[]): ProviderInfo[] {
  const now = Date.now()
  const byId = new Map(existing.map((p) => [p.id, p]))
  const merged: ProviderInfo[] = []
  BUILTIN_PROVIDERS.forEach((bp, idx) => {
    const prev = byId.get(bp.name)
    if (prev) {
      merged.push({
        ...prev,
        displayName: bp.displayName,
        isBuiltin: 1,
        sortOrder: idx
      })
      byId.delete(bp.name)
    } else {
      merged.push({
        id: bp.name,
        name: bp.name,
        displayName: bp.displayName,
        apiKey: '',
        baseUrl: bp.baseUrl,
        apiProtocol: (bp.defaultApi as ApiProtocol) || 'openai-completions',
        metadata: '{}',
        isBuiltin: 1,
        isEnabled: 0,
        sortOrder: idx,
        createdAt: now,
        updatedAt: now
      })
    }
  })
  // Preserve custom providers
  let order = merged.length
  for (const custom of byId.values()) {
    if (custom.isBuiltin === 0) {
      merged.push({ ...custom, sortOrder: order++ })
    }
  }
  return merged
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

function makeSimpleUnifiedDiff(path: string, oldText: string, newText: string): string {
  const oldLines = oldText.split('\n').map((l) => `-${l}`)
  const newLines = newText.split('\n').map((l) => `+${l}`)
  return `--- a/${path}\n+++ b/${path}\n@@ -1,${oldLines.length} +1,${newLines.length} @@\n${oldLines.join('\n')}\n${newLines.join('\n')}`
}

const MAX_READ_BYTES = 2 * 1024 * 1024

function looksBinary(bytes: Uint8Array): boolean {
  const sampleLen = Math.min(bytes.byteLength, 8192)
  for (let i = 0; i < sampleLen; i++) {
    if (bytes[i] === 0) return true
  }
  return false
}

/** 构造经 `shuvix-execd` 执行的内置工具集合（首次调用才懒启动 Alpine Unkernel） */
function buildIosRuntimeTools(): ToolRegistration[] {
  const raceAbort = async <T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> => {
    if (!signal) return await promise
    if (signal.aborted) throw new Error('Operation aborted')
    return await new Promise<T>((resolve, reject) => {
      const onAbort = (): void => reject(new Error('Operation aborted'))
      signal.addEventListener('abort', onAbort, { once: true })
      promise.then(
        (v) => {
          signal.removeEventListener('abort', onAbort)
          resolve(v)
        },
        (e) => {
          signal.removeEventListener('abort', onAbort)
          reject(e)
        }
      )
    })
  }

  const readFileBounded = async (
    client: ExecClient,
    target: string,
    signal?: AbortSignal
  ): Promise<{ bytes: Uint8Array; truncated: boolean }> => {
    const chunks: Uint8Array[] = []
    let off = 0
    let truncated = false
    for (;;) {
      const r = await raceAbort(client.readBytes(target, off, 256 * 1024), signal)
      if (r.data.byteLength > 0) {
        chunks.push(r.data)
        off += r.data.byteLength
      }
      if (r.eof || r.data.byteLength === 0) break
      if (off >= MAX_READ_BYTES) {
        truncated = true
        break
      }
    }
    const total = chunks.reduce((n, c) => n + c.byteLength, 0)
    const merged = new Uint8Array(total)
    let pos = 0
    for (const c of chunks) {
      merged.set(c, pos)
      pos += c.byteLength
    }
    return { bytes: merged, truncated }
  }

  const runTool = async (
    name: string,
    signal: AbortSignal | undefined,
    fn: () => Promise<{
      output: Array<{ type: 'text'; text: string }>
      details?: JsonValue
      isError?: boolean
    }>
  ): Promise<{
    output: Array<{ type: 'text'; text: string }>
    details?: JsonValue
    isError?: boolean
  }> => {
    try {
      return await fn()
    } catch (err) {
      if (signal?.aborted || (err instanceof Error && err.message === 'Operation aborted')) {
        throw err instanceof Error ? err : new Error('Operation aborted')
      }
      const msg = err instanceof Error ? err.message : String(err)
      iosAppLog.append('error', name, msg)
      return { output: [{ type: 'text', text: msg }], isError: true }
    }
  }

  const runText = async (
    client: ExecClient,
    command: string,
    cwd: string,
    signal?: AbortSignal,
    timeoutMs = DEFAULT_BASH_TIMEOUT_MS
  ): Promise<{ text: string; exitCode: number; aborted?: boolean; timedOut?: boolean }> => {
    if (signal?.aborted) {
      return { text: 'Command aborted by user.', exitCode: 130, aborted: true }
    }
    const handle = await client.execSpawn({
      argv: ['/bin/sh', '-c', command],
      cwd,
      merge_stderr: true,
      stream_output: true,
      max_output_bytes: 512 * 1024,
      kill_on_disconnect: true
    })

    let aborted = false
    let timedOut = false
    let forceDone: (() => void) | null = null
    const forcePromise = new Promise<void>((resolve) => {
      forceDone = resolve
    })
    let graceTimer: ReturnType<typeof setTimeout> | null = null

    const triggerKill = (reason: 'abort' | 'timeout'): void => {
      if (reason === 'abort') aborted = true
      else timedOut = true
      iosAppLog.append('warn', 'bash', `${reason} triggered, sending SIGKILL to process group`)
      void handle.kill('SIGKILL', true).catch(() => undefined)
      // 兜底：若 Guest 子进程（如守护进程）未关闭 stdout 管道，500ms 后强制结束等待，避免 UI 永久卡死
      if (!graceTimer) {
        graceTimer = setTimeout(() => {
          forceDone?.()
        }, 500)
      }
    }

    const onAbort = (): void => triggerKill('abort')
    signal?.addEventListener('abort', onAbort, { once: true })
    const timer = setTimeout(() => triggerKill('timeout'), timeoutMs)

    const chunks: Uint8Array[] = []
    const collect = (async (): Promise<number> => {
      if (handle.output) {
        for await (const c of handle.output) {
          chunks.push(c)
          if (aborted || timedOut) break
        }
      }
      const ev = await handle.waitExit()
      return ev.exit_code ?? -1
    })()

    try {
      const exitCode = await Promise.race([
        collect,
        forcePromise.then(() => (timedOut ? 124 : 130))
      ])
      const total = chunks.reduce((n, c) => n + c.byteLength, 0)
      const merged = new Uint8Array(total)
      let off = 0
      for (const c of chunks) {
        merged.set(c, off)
        off += c.byteLength
      }
      let text = decodeUtf8(merged)
      if (aborted) {
        text = text ? `${text}\n\n[Command aborted by user]` : '[Command aborted by user]'
      } else if (timedOut) {
        const sec = Math.round(timeoutMs / 1000)
        text = text
          ? `${text}\n\n[Command timed out after ${sec}s and was terminated]`
          : `[Command timed out after ${sec}s and was terminated]`
      }
      return { text, exitCode, aborted, timedOut }
    } finally {
      clearTimeout(timer)
      if (graceTimer) clearTimeout(graceTimer)
      signal?.removeEventListener('abort', onAbort)
    }
  }

  return [
    {
      name: 'bash',
      description:
        'Execute a shell command inside the on-device Alpine Linux sandbox (/data/workspace). Note: runs in a lightweight Wasm Linux environment without systemd/cgroups/Docker daemon support.',
      parameters: {
        type: 'object',
        properties: {
          command: { type: 'string', description: 'Shell command to run via /bin/sh -c' },
          description: { type: 'string', description: 'Brief human-readable description' },
          cwd: { type: 'string', description: 'Optional working directory inside sandbox' },
          timeout: {
            type: 'number',
            description: 'Optional timeout in seconds (default 120, max 300)'
          }
        },
        required: ['command', 'description']
      },
      execute: async (rawArgs, _api, context) => {
        const args = rawArgs as { command: string; cwd?: string; timeout?: number }
        const signal = context?.abortSignal
        return await runTool('bash', signal, async () => {
          const timeoutMs = Math.min(
            MAX_BASH_TIMEOUT_MS,
            Math.max(5_000, Math.round((args.timeout ?? DEFAULT_BASH_TIMEOUT_MS / 1000) * 1000))
          )
          iosAppLog.append('info', 'bash', `exec: ${args.command.slice(0, 120)}`)
          const client = await raceAbort(iosUnkernelExecDriver.ensureClient(), signal)
          const cwd = args.cwd ? resolvePosixPath(SANDBOX_CWD, args.cwd) : SANDBOX_CWD
          const res = await runText(client, args.command, cwd, signal, timeoutMs)
          iosAppLog.append(
            res.exitCode === 0 ? 'info' : 'warn',
            'bash',
            `done exit=${res.exitCode}${res.aborted ? ' (aborted)' : ''}${res.timedOut ? ' (timeout)' : ''}`
          )
          if (res.aborted) {
            throw new Error('Operation aborted')
          }
          const body = res.text || `(exit ${res.exitCode}, no output)`
          return {
            output: [{ type: 'text', text: body }],
            details: {
              type: 'bash',
              exitCode: res.exitCode,
              cwd,
              truncated: false
            },
            ...(res.exitCode !== 0 || res.timedOut ? { isError: true } : {})
          }
        })
      }
    },
    {
      name: 'read',
      replay: 'safe',
      description:
        'Read a text file or list a directory inside the on-device Alpine Linux sandbox.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'File or directory path' },
          offset: { type: 'number', description: '1-based start line' },
          limit: { type: 'number', description: 'Maximum lines to return' }
        },
        required: ['path']
      },
      execute: async (rawArgs, _api, context) => {
        const args = rawArgs as { path: string; offset?: number; limit?: number }
        const signal = context?.abortSignal
        return await runTool('read', signal, async () => {
          const client = await raceAbort(iosUnkernelExecDriver.ensureClient(), signal)
          const target = resolvePosixPath(SANDBOX_CWD, args.path)
          const st = await raceAbort(client.stat(target), signal)
          if (!st.exists) {
            return { output: [{ type: 'text', text: `File not found: ${target}` }], isError: true }
          }
          if (st.is_dir) {
            const entries = await raceAbort(client.readdir(target), signal)
            const listing = entries
              .map((e) => (e.is_dir ? `${e.name}/` : e.name))
              .sort()
              .join('\n')
            return { output: [{ type: 'text', text: listing || '(empty directory)' }] }
          }
          const { bytes, truncated } = await readFileBounded(client, target, signal)
          if (looksBinary(bytes)) {
            return {
              output: [
                {
                  type: 'text',
                  text: `Binary file (${st.size} bytes): ${target} — cannot display as UTF-8 text.`
                }
              ],
              isError: true
            }
          }
          const lines = decodeUtf8(bytes).split('\n')
          const start = Math.max(1, args.offset ?? 1)
          const limit = args.limit ?? 500
          const slice = lines.slice(start - 1, start - 1 + limit)
          let numbered = slice.map((l, i) => `${start + i}: ${l}`).join('\n')
          if (truncated || start - 1 + slice.length < lines.length) {
            numbered += `\n[Showing lines ${start}-${start + slice.length - 1} of ${lines.length}${truncated ? '+ (2 MiB cap reached)' : ''}]`
          }
          return { output: [{ type: 'text', text: numbered }] }
        })
      }
    },
    {
      name: 'write',
      description: 'Write or overwrite a text file inside the on-device Alpine Linux sandbox.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'File path' },
          content: { type: 'string', description: 'Full file content' }
        },
        required: ['path', 'content']
      },
      execute: async (rawArgs, _api, context) => {
        const args = rawArgs as { path: string; content: string }
        const signal = context?.abortSignal
        return await runTool('write', signal, async () => {
          const client = await raceAbort(iosUnkernelExecDriver.ensureClient(), signal)
          const target = resolvePosixPath(SANDBOX_CWD, args.path)
          const bytes = encodeUtf8(args.content)
          await raceAbort(
            client.writeBytes(target, bytes, { createDirs: true, atomic: true }),
            signal
          )
          return {
            output: [{ type: 'text', text: `Wrote ${bytes.byteLength} bytes to ${target}` }]
          }
        })
      }
    },
    {
      name: 'edit',
      description: 'Replace exact text inside a file in the on-device Alpine Linux sandbox.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'File path' },
          oldText: { type: 'string', description: 'Exact text to replace (must be unique)' },
          newText: { type: 'string', description: 'Replacement text' }
        },
        required: ['path', 'oldText', 'newText']
      },
      execute: async (rawArgs, _api, context) => {
        const args = rawArgs as { path: string; oldText: string; newText: string }
        const signal = context?.abortSignal
        return await runTool('edit', signal, async () => {
          const client = await raceAbort(iosUnkernelExecDriver.ensureClient(), signal)
          const target = resolvePosixPath(SANDBOX_CWD, args.path)
          const { bytes, truncated } = await readFileBounded(client, target, signal)
          if (truncated) {
            return {
              output: [{ type: 'text', text: `File too large to edit (>2 MiB): ${target}` }],
              isError: true
            }
          }
          const src = decodeUtf8(bytes)
          const idx = src.indexOf(args.oldText)
          if (idx === -1) {
            return {
              output: [{ type: 'text', text: `oldText not found in ${target}` }],
              isError: true
            }
          }
          if (src.indexOf(args.oldText, idx + 1) !== -1) {
            return {
              output: [
                {
                  type: 'text',
                  text: `oldText matches multiple locations in ${target}; provide more surrounding context.`
                }
              ],
              isError: true
            }
          }
          const next = src.slice(0, idx) + args.newText + src.slice(idx + args.oldText.length)
          await raceAbort(
            client.writeBytes(target, encodeUtf8(next), { createDirs: true, atomic: true }),
            signal
          )
          return {
            output: [{ type: 'text', text: `Updated ${target}` }],
            details: { diff: makeSimpleUnifiedDiff(target, args.oldText, args.newText) }
          }
        })
      }
    },
    {
      name: 'ls',
      replay: 'safe',
      description: 'List files inside a directory in the on-device Alpine Linux sandbox.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Directory path (defaults to /data/workspace)' }
        }
      },
      execute: async (rawArgs, _api, context) => {
        const args = (rawArgs ?? {}) as { path?: string }
        const signal = context?.abortSignal
        return await runTool('ls', signal, async () => {
          const client = await raceAbort(iosUnkernelExecDriver.ensureClient(), signal)
          const dir = args.path ? resolvePosixPath(SANDBOX_CWD, args.path) : SANDBOX_CWD
          const listed = await raceAbort(client.listFiles({ cwd: dir, limit: 500 }), signal)
          return {
            output: [
              { type: 'text', text: listed.files.map((f) => f.path).join('\n') || '(no files)' }
            ]
          }
        })
      }
    },
    {
      name: 'grep',
      replay: 'safe',
      description: 'Search file contents by regex inside the on-device Alpine Linux sandbox.',
      parameters: {
        type: 'object',
        properties: {
          pattern: { type: 'string', description: 'Regex pattern' },
          path: { type: 'string', description: 'Directory or file path' },
          include: { type: 'string', description: 'Optional glob filter (e.g. *.ts)' },
          glob: { type: 'string', description: 'Alias for include' },
          ignoreCase: { type: 'boolean', description: 'Case-insensitive search' }
        },
        required: ['pattern']
      },
      execute: async (rawArgs, _api, context) => {
        const args = rawArgs as {
          pattern: string
          path?: string
          include?: string
          glob?: string
          ignoreCase?: boolean
        }
        const signal = context?.abortSignal
        return await runTool('grep', signal, async () => {
          const client = await raceAbort(iosUnkernelExecDriver.ensureClient(), signal)
          const root = args.path ? resolvePosixPath(SANDBOX_CWD, args.path) : SANDBOX_CWD
          const include = args.include ?? args.glob
          const res = await raceAbort(
            client.grep({
              cwd: root,
              pattern: args.pattern,
              ...(args.ignoreCase ? { ignore_case: true } : {}),
              ...(include ? { include } : {}),
              max_matches: 100
            }),
            signal
          )
          const out = res.matches.map((m) => `${m.file}:${m.line}: ${m.text}`).join('\n')
          return { output: [{ type: 'text', text: out || 'No matches found' }] }
        })
      }
    },
    {
      name: 'glob',
      replay: 'safe',
      description: 'Find files matching a glob pattern inside the on-device Alpine Linux sandbox.',
      parameters: {
        type: 'object',
        properties: {
          pattern: { type: 'string', description: 'Glob pattern' },
          path: { type: 'string', description: 'Search root' }
        },
        required: ['pattern']
      },
      execute: async (rawArgs, _api, context) => {
        const args = rawArgs as { pattern: string; path?: string }
        const signal = context?.abortSignal
        return await runTool('glob', signal, async () => {
          const client = await raceAbort(iosUnkernelExecDriver.ensureClient(), signal)
          const root = args.path ? resolvePosixPath(SANDBOX_CWD, args.path) : SANDBOX_CWD
          const res = await raceAbort(
            client.listFiles({
              cwd: root,
              globs: [args.pattern],
              sort_by_mtime: true,
              limit: 200
            }),
            signal
          )
          return {
            output: [
              { type: 'text', text: res.files.map((f) => f.path).join('\n') || 'No matching files' }
            ]
          }
        })
      }
    },
    {
      name: 'move',
      description: 'Move or rename a file or directory inside the sandbox.',
      parameters: {
        type: 'object',
        properties: {
          from: { type: 'string' },
          to: { type: 'string' }
        },
        required: ['from', 'to']
      },
      execute: async (rawArgs, _api, context) => {
        const args = rawArgs as { from: string; to: string }
        const signal = context?.abortSignal
        return await runTool('move', signal, async () => {
          const client = await raceAbort(iosUnkernelExecDriver.ensureClient(), signal)
          const from = resolvePosixPath(SANDBOX_CWD, args.from)
          const to = resolvePosixPath(SANDBOX_CWD, args.to)
          await raceAbort(client.rename(from, to), signal)
          return { output: [{ type: 'text', text: `Moved ${from} -> ${to}` }] }
        })
      }
    },
    {
      name: 'delete',
      description: 'Delete a file or empty directory inside the sandbox.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string' }
        },
        required: ['path']
      },
      execute: async (rawArgs, _api, context) => {
        const args = rawArgs as { path: string }
        const signal = context?.abortSignal
        return await runTool('delete', signal, async () => {
          const client = await raceAbort(iosUnkernelExecDriver.ensureClient(), signal)
          const target = resolvePosixPath(SANDBOX_CWD, args.path)
          await raceAbort(client.remove(target), signal)
          return { output: [{ type: 'text', text: `Deleted ${target}` }] }
        })
      }
    }
  ]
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

class IosAppHost {
  private data: PersistedIosData = {
    settings: { ...DEFAULT_SETTINGS },
    providers: seedBuiltinProviders([]),
    models: [],
    oauthRecords: {},
    projects: [],
    sessions: [],
    unreadSessionIds: []
  }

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
  private readonly oauthPrompts = new Map<
    string,
    { id: string; resolve: (value: string) => void; close: (reason: Error) => void }
  >()
  private persistInFlight: Promise<void> | null = null
  private persistDirty = false
  private runningSessions = new Set<string>()

  async init(): Promise<void> {
    installIosNativeFetch()
    if (typeof window !== 'undefined') {
      window.addEventListener('shuvixBackground', () => {
        iosAppLog.append('info', 'lifecycle', 'app entered background, flushing state & syncing VM')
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

    const raw = await readHostText(STATE_FILE)
    if (raw) {
      try {
        const parsed = JSON.parse(raw) as Partial<PersistedIosData>
        this.data = {
          settings: { ...DEFAULT_SETTINGS, ...(parsed.settings ?? {}) },
          providers: seedBuiltinProviders(Array.isArray(parsed.providers) ? parsed.providers : []),
          models: Array.isArray(parsed.models) ? parsed.models : [],
          oauthRecords:
            parsed.oauthRecords && typeof parsed.oauthRecords === 'object'
              ? { ...parsed.oauthRecords }
              : {},
          projects: Array.isArray(parsed.projects) ? parsed.projects : [],
          sessions: Array.isArray(parsed.sessions) ? parsed.sessions : [],
          unreadSessionIds: Array.isArray(parsed.unreadSessionIds) ? parsed.unreadSessionIds : []
        }
      } catch {
        this.data.providers = seedBuiltinProviders([])
      }
    }

    for (const s of this.data.sessions) {
      this.knownStorages.add(s.id)
    }

    const credPort = this.makeCredentialPort()
    this.registry = createModelRegistry({ port: credPort })

    // Pre-populate built-in model catalogs for enabled providers that have no cached model rows yet
    let seededModels = false
    for (const p of this.data.providers) {
      if (p.isBuiltin === 1 && !this.data.models.some((m) => m.providerId === p.id)) {
        if (this.seedModelsFromRegistry(p.id, p.name)) {
          seededModels = true
        }
      }
    }
    if (seededModels) {
      await this.registry.refresh()
      void this.persist()
    }

    const runtimeTools = buildIosRuntimeTools()
    const toolHost: ToolHost = {
      buildBuiltinTools: () => runtimeTools,
      resolveAgentTools: async () => ({ sandboxed: false }),
      rebuildAgentTools: () => ({})
    }

    const modelCatalog: ModelCatalog = {
      registry: this.registry,
      port: credPort
    }

    const storageDbName = (sid: string): string => `shuvix-ios-session-${sid}`

    this.sessionHost = createSessionHost({
      models: this.registry.models,
      modelCatalog,
      toolHost,
      resolveAgentConfig: (sessionId): AgentConfig => {
        const session = this.data.sessions.find((s) => s.id === sessionId)
        const def = this.resolveDefaultModel()
        const provider = session?.provider || def.provider
        const modelId = session?.model || def.model
        const thinkingLevel =
          (session?.modelMetadata?.thinkingLevel as ThinkingLevel | undefined) ??
          ((this.data.settings['general.defaultThinkingLevel'] as ThinkingLevel | undefined) ||
            'off')
        return {
          profile: {
            name: 'work',
            displayName: 'ShuviX',
            description: 'On-device ShuviX assistant',
            tools: runtimeTools.map((t) => t.name),
            promptBlocks: ['environment'],
            systemPrompt:
              'You are ShuviX running natively on iOS. Answer concisely and helpfully. When asked to inspect/edit workspace files or run shell commands, use your built-in tools (which run inside the on-device Alpine Linux shuvix-execd sandbox).'
          },
          ...(provider && modelId ? { model: { provider, modelId } } : {}),
          thinkingLevel,
          cwd: SANDBOX_CWD,
          toolOverlay: session?.settings?.enabledTools ?? []
        }
      },
      promptBlocks: () => ({
        environment: renderEnvironment(
          this.data.settings['general.language'] === 'en' ? 'en' : 'zh',
          {
            workingDirectory: SANDBOX_CWD,
            shell: '/bin/sh',
            os: 'Alpine Linux (iOS on-device Wasm sandbox, zero-Node)',
            platform: 'linux',
            date: localDate(),
            language: this.data.settings['general.language'] === 'en' ? 'English' : '中文',
            appVersion: IOS_APP_VERSION
          }
        )
      }),
      openStorage: async (sid) => {
        this.knownStorages.add(sid)
        return await IndexedDbStorage.open(storageDbName(sid))
      },
      storageExists: (sid) => this.knownStorages.has(sid),
      deleteStorage: async (sid) => {
        this.knownStorages.delete(sid)
        await IndexedDbStorage.delete(storageDbName(sid))
      },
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
        if (state !== 'idle') {
          this.runningSessions.add(sid)
        } else {
          this.runningSessions.delete(sid)
        }
        const s = this.data.sessions.find((row) => row.id === sid)
        if (s) {
          s.lastActiveAt = Date.now()
          s.updatedAt = Date.now()
          void this.persist()
        }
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

    // Forward Alpine sandbox lifecycle status into UI runtimeEnv store
    iosUnkernelExecDriver.onStatusChange((st) => {
      this.emit('runtimeEnv:status', sandboxStatusToEnvStatus(st))
    })
  }

  private persist(): Promise<void> {
    this.persistDirty = true
    if (this.persistInFlight) return this.persistInFlight
    const flushLoop = async (): Promise<void> => {
      while (this.persistDirty) {
        this.persistDirty = false
        try {
          const snapshot = JSON.stringify(this.data, null, 2)
          await writeHostText(STATE_FILE, snapshot)
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err)
          iosAppLog.append('error', 'persist', `failed to write ${STATE_FILE}: ${msg}`)
        }
      }
    }
    this.persistInFlight = flushLoop().finally(() => {
      this.persistInFlight = null
    })
    return this.persistInFlight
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

  private makeCredentialPort(): ProviderCredentialPort {
    return {
      listProviders: (): readonly ProviderRow[] =>
        this.data.providers.map((p) => ({
          id: p.id,
          name: p.name,
          displayName: p.displayName,
          isBuiltin: p.isBuiltin === 1,
          isEnabled: p.isEnabled === 1,
          apiKey: p.apiKey,
          baseUrl: p.baseUrl,
          apiProtocol: p.apiProtocol,
          metadata: p.metadata || '{}'
        })),
      listModels: (): readonly ProviderModelRow[] =>
        this.data.models.map((m) => ({
          providerId: m.providerId,
          modelId: m.modelId,
          isEnabled: m.isEnabled === 1,
          capabilities: m.capabilities || '{}'
        })),
      readOAuth: (providerRowId: string) => this.data.oauthRecords[providerRowId],
      saveOAuth: (providerRowId: string, recordJson: string) => {
        this.data.oauthRecords[providerRowId] = recordJson
        void this.persist()
      },
      clearOAuth: (providerRowId: string) => {
        delete this.data.oauthRecords[providerRowId]
        void this.persist()
      }
    }
  }

  private providerView(p: ProviderInfo): ProviderInfo {
    return {
      ...p,
      oauthConnected: this.data.oauthRecords[p.id] ? 1 : 0
    }
  }

  private oauthSlugOf(providerRowId: string): string | undefined {
    const p = this.data.providers.find((row) => row.id === providerRowId)
    if (!p || p.isBuiltin !== 1) return undefined
    return OAUTH_PROVIDER_SLUGS.has(p.name) ? p.name : undefined
  }

  private oauthDeviceId(): string {
    const existing = this.data.settings[OAUTH_DEVICE_ID_KEY]
    if (existing) return existing
    const next = makeId('ios-dev')
    this.data.settings[OAUTH_DEVICE_ID_KEY] = next
    void this.persist()
    return next
  }

  private oauthExpiresOf(json: string | undefined): number | null {
    if (!json) return null
    try {
      const parsed = JSON.parse(json) as { expires?: unknown } | null
      return typeof parsed?.expires === 'number' && Number.isFinite(parsed.expires)
        ? parsed.expires
        : null
    } catch {
      return null
    }
  }

  private seedModelsFromRegistry(providerId: string, piProviderId: string): boolean {
    const piModels = this.registry.models.getModels(piProviderId)
    if (!piModels || piModels.length === 0) return false
    const existingIds = new Set(
      this.data.models.filter((m) => m.providerId === providerId).map((m) => m.modelId)
    )
    let added = false
    let order = existingIds.size
    for (const m of piModels) {
      if (existingIds.has(m.id)) continue
      const caps: ModelCapabilities = {
        vision: Array.isArray(m.input) ? m.input.includes('image') : false,
        reasoning: Boolean(m.reasoning),
        functionCalling: true,
        maxInputTokens: m.contextWindow || undefined,
        maxOutputTokens: m.maxTokens || undefined
      }
      this.data.models.push({
        id: `${providerId}:${m.id}`,
        providerId,
        modelId: m.id,
        isEnabled: 1,
        sortOrder: order++,
        capabilities: JSON.stringify(caps)
      })
      added = true
    }
    return added
  }

  private resolveDefaultModel(): { provider: string; model: string } {
    const defP = this.data.settings['general.defaultProvider'] || ''
    const defM = this.data.settings['general.defaultModel'] || ''
    if (defP && defM) return { provider: defP, model: defM }
    const avail = this.listAvailableModels()
    if (avail.length > 0) {
      return { provider: avail[0]!.providerId, model: avail[0]!.modelId }
    }
    return { provider: '', model: '' }
  }

  private capabilitiesOf(providerId: string, modelId: string): ModelCapabilities {
    const row = this.data.models.find((m) => m.providerId === providerId && m.modelId === modelId)
    if (row?.capabilities) {
      try {
        return JSON.parse(row.capabilities) as ModelCapabilities
      } catch {
        // ignore
      }
    }
    return {}
  }

  private listAvailableModels(): AvailableModel[] {
    const enabledProviders = new Map(
      this.data.providers.filter((p) => p.isEnabled === 1).map((p) => [p.id, p])
    )
    const out: AvailableModel[] = []
    for (const m of this.data.models) {
      if (m.isEnabled !== 1) continue
      const p = enabledProviders.get(m.providerId)
      if (!p) continue
      out.push({
        ...m,
        providerName: p.displayName || p.name
      })
    }
    return out
  }

  private toSessionInfo(s: Session): SessionInfo {
    return {
      ...s,
      workingDirectory: SANDBOX_CWD
    }
  }

  private runtimeEnvs(): RuntimeEnvironment[] {
    return [
      {
        id: HOST_ENVIRONMENT_ID,
        name: 'iOS Native',
        kind: 'host',
        builtin: true,
        capabilities: { mcpViaHost: true },
        createdAt: 0,
        updatedAt: 0
      },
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
        openSettings: () => ({ success: true }),
        openSessionWithDraft: () => ({ success: true }),
        takeSessionDraft: () => null,
        openFolder: () => ({ success: true }),
        revealPath: () => ({ success: true }),
        adjustWindowWidth: () => undefined,
        setBrowserOffset: () => undefined,
        openDirectoryDialog: () => null
      },

      settings: {
        getAll: () => ({ ...this.data.settings }),
        get: (key) => this.data.settings[key] ?? null,
        set: async (params) => {
          if (params.key) {
            this.data.settings[params.key] = params.value
            await this.persist()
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
          const lang = this.data.settings['general.language'] || 'zh'
          return resolveBuiltinToolPresentations((key) => translateIosKey(lang, key))
        },
        list: () => {
          const lang = this.data.settings['general.language'] || 'zh'
          return buildIosRuntimeTools().map((tool) => {
            const def = BUILTIN_TOOL_PRESENTATIONS[tool.name]
            return {
              name: tool.name,
              label: def ? translateIosKey(lang, def.labelKey) : tool.name,
              group: 'general' as const,
              hint: tool.description
            }
          })
        },
        definitions: () => {
          const lang = this.data.settings['general.language'] || 'zh'
          return buildIosRuntimeTools().map((tool) => {
            const def = BUILTIN_TOOL_PRESENTATIONS[tool.name]
            return {
              name: tool.name,
              label: def ? translateIosKey(lang, def.labelKey) : tool.name,
              group: 'general' as const,
              description: tool.description,
              parameters: tool.parameters as Record<string, unknown>
            }
          })
        }
      },

      provider: {
        listAll: () => this.data.providers.map((p) => this.providerView(p)),
        listEnabled: () =>
          this.data.providers.filter((p) => p.isEnabled === 1).map((p) => this.providerView(p)),
        getById: (id) => {
          const found = this.data.providers.find((p) => p.id === id)
          return found ? this.providerView(found) : undefined
        },
        updateConfig: async (params) => {
          const target = this.data.providers.find((p) => p.id === params.id)
          if (!target) return { success: false }
          if (typeof params.apiKey === 'string') target.apiKey = params.apiKey
          if (typeof params.baseUrl === 'string') {
            target.baseUrl = params.baseUrl
          }
          if (typeof params.apiProtocol === 'string') {
            target.apiProtocol = params.apiProtocol as ApiProtocol
          }
          if (typeof params.name === 'string' && target.isBuiltin === 0) {
            target.name = params.name
            target.displayName = params.name
          }
          if (typeof params.metadata === 'string') target.metadata = params.metadata
          if (target.apiKey.trim() && target.isEnabled === 0) {
            target.isEnabled = 1
          }
          target.updatedAt = Date.now()
          if (target.isBuiltin === 1) {
            this.seedModelsFromRegistry(target.id, target.name)
          }
          await this.registry.refresh()
          await this.persist()
          this.emitAppEvent({ type: 'providers.changed' })
          return { success: true }
        },
        toggleEnabled: async (params) => {
          const target = this.data.providers.find((p) => p.id === params.id)
          if (!target) return { success: false }
          target.isEnabled = params.isEnabled ? 1 : 0
          target.updatedAt = Date.now()
          if (target.isEnabled === 1 && target.isBuiltin === 1) {
            this.seedModelsFromRegistry(target.id, target.name)
          }
          await this.registry.refresh()
          await this.persist()
          this.emitAppEvent({ type: 'providers.changed' })
          return { success: true }
        },
        listModels: async (providerId) => {
          const provider = this.data.providers.find((p) => p.id === providerId)
          if (
            provider &&
            provider.isBuiltin === 1 &&
            !this.data.models.some((m) => m.providerId === providerId)
          ) {
            if (this.seedModelsFromRegistry(provider.id, provider.name)) {
              await this.registry.refresh()
              await this.persist()
            }
          }
          return this.data.models
            .filter((m) => m.providerId === providerId)
            .sort((a, b) => a.sortOrder - b.sortOrder)
        },
        listAvailableModels: () => this.listAvailableModels(),
        listClassifierModels: () => [],
        toggleModelEnabled: async (params) => {
          const m = this.data.models.find((row) => row.id === params.id)
          if (m) {
            m.isEnabled = params.isEnabled ? 1 : 0
            await this.registry.refresh()
            await this.persist()
            this.emitAppEvent({ type: 'providers.changed' })
          }
          return { success: true }
        },
        syncModels: async (params) => {
          const providerId = params.providerId
          const provider = this.data.providers.find((p) => p.id === providerId)
          if (!provider) return { providerId, added: 0, total: 0 }
          let added = 0
          if (provider.isBuiltin === 1) {
            const before = this.data.models.filter((m) => m.providerId === providerId).length
            this.seedModelsFromRegistry(provider.id, provider.name)
            added = this.data.models.filter((m) => m.providerId === providerId).length - before
          } else if (provider.baseUrl) {
            try {
              const url = `${provider.baseUrl.replace(/\/+$/, '')}/models`
              const headers: Record<string, string> = {}
              if (provider.apiKey) headers.Authorization = `Bearer ${provider.apiKey}`
              const resp = await fetch(url, { headers })
              if (resp.ok) {
                const json = (await resp.json()) as { data?: Array<{ id?: string }> }
                const existingIds = new Set(
                  this.data.models.filter((m) => m.providerId === providerId).map((m) => m.modelId)
                )
                let order = existingIds.size
                for (const item of json.data ?? []) {
                  if (!item.id || existingIds.has(item.id)) continue
                  this.data.models.push({
                    id: `${providerId}:${item.id}`,
                    providerId,
                    modelId: item.id,
                    isEnabled: 1,
                    sortOrder: order++,
                    capabilities: JSON.stringify({ functionCalling: true })
                  })
                  added++
                }
              }
            } catch {
              // remote endpoint may not expose /models; user can add models manually
            }
          }
          await this.registry.refresh()
          await this.persist()
          this.emitAppEvent({ type: 'providers.changed' })
          const total = this.data.models.filter((m) => m.providerId === providerId).length
          return { providerId, added, total }
        },
        add: async (params) => {
          const now = Date.now()
          const id = makeId('prov')
          const name = params.name.trim() || 'Custom Provider'
          const provider: ProviderInfo = {
            id,
            name,
            displayName: name,
            apiKey: params.apiKey ?? '',
            baseUrl: params.baseUrl ?? '',
            apiProtocol: (params.apiProtocol as ApiProtocol) || 'openai-completions',
            metadata: params.metadata ?? '{}',
            isBuiltin: 0,
            isEnabled: 1,
            sortOrder: this.data.providers.length,
            createdAt: now,
            updatedAt: now
          }
          this.data.providers.push(provider)
          await this.registry.refresh()
          await this.persist()
          this.emitAppEvent({ type: 'providers.changed' })
          return provider
        },
        delete: async (params) => {
          this.data.providers = this.data.providers.filter(
            (p) => p.id !== params.id || p.isBuiltin === 1
          )
          this.data.models = this.data.models.filter((m) => m.providerId !== params.id)
          await this.registry.refresh()
          await this.persist()
          this.emitAppEvent({ type: 'providers.changed' })
          return { success: true }
        },
        addModel: async (params) => {
          const modelId = params.modelId.trim()
          if (!params.providerId || !modelId) {
            return { success: false, error: 'Missing providerId or modelId' }
          }
          const existing = this.data.models.find(
            (m) => m.providerId === params.providerId && m.modelId === modelId
          )
          if (existing) {
            return { success: true, model: existing }
          }
          const row: ProviderModelInfo = {
            id: `${params.providerId}:${modelId}`,
            providerId: params.providerId,
            modelId,
            isEnabled: 1,
            sortOrder: this.data.models.filter((m) => m.providerId === params.providerId).length,
            capabilities: JSON.stringify({ functionCalling: true })
          }
          this.data.models.push(row)
          await this.registry.refresh()
          await this.persist()
          this.emitAppEvent({ type: 'providers.changed' })
          return { success: true, model: row }
        },
        deleteModel: async (id) => {
          this.data.models = this.data.models.filter((m) => m.id !== id)
          await this.registry.refresh()
          await this.persist()
          this.emitAppEvent({ type: 'providers.changed' })
          return { success: true }
        },
        updateModelCapabilities: async (params) => {
          const m = this.data.models.find((row) => row.id === params.id)
          if (m) {
            const prev = (() => {
              try {
                return JSON.parse(m.capabilities || '{}') as Record<string, unknown>
              } catch {
                return {}
              }
            })()
            m.capabilities = JSON.stringify({ ...prev, ...params.capabilities })
            await this.registry.refresh()
            await this.persist()
            this.emitAppEvent({ type: 'providers.changed' })
          }
          return { success: true }
        },
        oauthStatus: async (id) => {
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
          return {
            supported: true,
            slug,
            connected,
            expiresAt: connected ? this.oauthExpiresOf(this.data.oauthRecords[id]) : null,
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
            const target = this.data.providers.find((row) => row.id === id)
            if (target) {
              target.isEnabled = 1
              this.seedModelsFromRegistry(target.id, target.name)
            }
            await this.registry.refresh()
            await this.persist()
            this.emitAppEvent({ type: 'providers.changed' })
            return { success: true }
          } catch (err) {
            const message = err instanceof Error ? err.message : String(err)
            if (controller.signal.aborted) {
              return { success: false, error: message, cancelled: true }
            }
            return { success: false, error: message }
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
          if (slug) {
            await this.registry.models.logout(slug).catch(() => undefined)
          }
          delete this.data.oauthRecords[id]
          await this.registry.refresh()
          await this.persist()
          this.emitAppEvent({ type: 'providers.changed' })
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
        list: () => this.data.projects.filter((p) => !p.archivedAt),
        listArchived: () => this.data.projects.filter((p) => Boolean(p.archivedAt)),
        getById: (id) => this.data.projects.find((p) => p.id === id) ?? null,
        create: async (params) => {
          const now = Date.now()
          const project: Project = {
            id: makeId('proj'),
            name: (params.name ?? '').trim() || 'Workspace',
            path: params.path || SANDBOX_CWD,
            systemPrompt: params.systemPrompt ?? '',
            settings: {},
            archivedAt: 0,
            createdAt: now,
            updatedAt: now
          }
          this.data.projects.unshift(project)
          await this.persist()
          return project
        },
        update: async (params) => {
          const target = this.data.projects.find((p) => p.id === params.id)
          if (!target) return { success: false }
          if (typeof params.name === 'string') target.name = params.name
          if (typeof params.path === 'string') target.path = params.path
          if (typeof params.systemPrompt === 'string') target.systemPrompt = params.systemPrompt
          target.updatedAt = Date.now()
          await this.persist()
          return { success: true }
        },
        delete: async (params) => {
          this.data.projects = this.data.projects.filter((p) => p.id !== params.id)
          await this.persist()
          return { success: true }
        },
        getKnownFields: () => ({}),
        agentOptions: () => [{ name: 'work', label: 'ShuviX' }]
      },

      session: {
        list: () =>
          this.data.sessions
            .slice()
            .sort((a, b) => (b.lastActiveAt || b.updatedAt) - (a.lastActiveAt || a.updatedAt))
            .map((s) => this.toSessionInfo(s)),
        getById: (id) => {
          const s = this.data.sessions.find((row) => row.id === id)
          return s ? this.toSessionInfo(s) : null
        },
        create: async (params) => {
          const now = Date.now()
          const def = this.resolveDefaultModel()
          const session: Session = {
            id: makeId('sess'),
            title: params?.title?.trim() || 'New Chat',
            projectId: params?.projectId ?? null,
            parentId: params?.parentId ?? null,
            provider: def.provider,
            model: def.model,
            systemPrompt: '',
            modelMetadata: {
              thinkingLevel: this.data.settings['general.defaultThinkingLevel'] || 'off'
            },
            settings: {
              enabledTools: [],
              runtimeEnvId: params?.runtimeEnvId ?? IOS_SANDBOX_ENV_ID
            },
            createdAt: now,
            updatedAt: now,
            lastActiveAt: now
          }
          this.data.sessions.unshift(session)
          await this.persist()
          return this.toSessionInfo(session)
        },
        updateTitle: async (params) => {
          const s = this.data.sessions.find((row) => row.id === params.id)
          if (s) {
            s.title = params.title
            s.updatedAt = Date.now()
            await this.persist()
          }
          return { success: true }
        },
        updateProject: async (params) => {
          const s = this.data.sessions.find((row) => row.id === params.id)
          if (s) {
            s.projectId = params.projectId ?? null
            s.updatedAt = Date.now()
            await this.persist()
            this.emitAppEvent({ type: 'session.configChanged', sessionId: params.id })
          }
          return { success: true }
        },
        updateEnabledTools: async (params) => {
          const s = this.data.sessions.find((row) => row.id === params.id)
          if (s) {
            s.settings = { ...s.settings, enabledTools: params.enabledTools }
            s.updatedAt = Date.now()
            await this.persist()
            this.emitAppEvent({ type: 'session.configChanged', sessionId: params.id })
          }
          return { success: true }
        },
        updateRuntimeEnv: async (params) => {
          const s = this.data.sessions.find((row) => row.id === params.id)
          if (s) {
            s.settings = {
              ...s.settings,
              runtimeEnvId: params.runtimeEnvId ?? HOST_ENVIRONMENT_ID
            }
            s.updatedAt = Date.now()
            await this.persist()
            this.emitAppEvent({ type: 'session.configChanged', sessionId: params.id })
          }
          return { success: true }
        },
        delete: async (id) => {
          await this.viewServer.deleteSession(id)
          await this.sessionHost.delete(id)
          this.data.sessions = this.data.sessions.filter((row) => row.id !== id)
          this.data.unreadSessionIds = this.data.unreadSessionIds.filter((x) => x !== id)
          await this.persist()
          return { success: true }
        },
        unread: () => {
          const out: Record<string, SessionUnread> = {}
          const now = Date.now()
          for (const id of this.data.unreadSessionIds) {
            const s = this.data.sessions.find((row) => row.id === id)
            out[id] = { since: s?.lastActiveAt ?? now, failed: false, manual: true }
          }
          return out
        },
        markRead: async (sessionId) => {
          this.data.unreadSessionIds = this.data.unreadSessionIds.filter((x) => x !== sessionId)
          await this.persist()
          return { success: true }
        },
        markAllRead: async () => {
          this.data.unreadSessionIds = []
          await this.persist()
          return { success: true }
        },
        markUnread: async (sessionId) => {
          if (sessionId && !this.data.unreadSessionIds.includes(sessionId)) {
            this.data.unreadSessionIds.push(sessionId)
            await this.persist()
          }
          return { success: true }
        },
        listAcl: () => []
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
              thinkingLevel: this.data.settings['general.defaultThinkingLevel'] || 'off'
            },
            enabledTools: []
          }
        },
        init: (params) => {
          const s = this.data.sessions.find((row) => row.id === params.sessionId)
          const def = this.resolveDefaultModel()
          const provider = s?.provider || def.provider
          const model = s?.model || def.model
          const opened = this.sessionHost.get(params.sessionId)
          return {
            success: true,
            created: Boolean(opened?.lock),
            provider,
            model,
            capabilities: this.capabilitiesOf(provider, model),
            modelMetadata: s?.modelMetadata ?? { thinkingLevel: 'off' },
            workingDirectory: SANDBOX_CWD,
            enabledTools: s?.settings?.enabledTools ?? []
          }
        },
        prompt: async (params) => {
          const text = params.text ?? ''
          const s = this.data.sessions.find((row) => row.id === params.sessionId)
          if (s && (!s.title || s.title === 'New Chat' || s.title === '新对话') && text.trim()) {
            s.title = text.trim().slice(0, 32)
            s.updatedAt = Date.now()
            s.lastActiveAt = Date.now()
            await this.persist()
            this.emit('agent:event', {
              type: 'session_title_updated',
              sessionId: params.sessionId,
              title: s.title
            })
          }
          const ds = await this.sessionHost.open(params.sessionId)
          const images = params.images ?? []
          const content =
            images.length > 0
              ? [
                  ...(text ? [{ type: 'text' as const, text }] : []),
                  ...images.map((img) => ({
                    type: 'image' as const,
                    data: img.data,
                    mimeType: img.mimeType
                  }))
                ]
              : text
          const res = await ds.submitUser(content)
          if ('error' in res && res.error) {
            return { success: false, error: res.error, code: res.code }
          }
          return { success: true }
        },
        steer: async (params) => {
          const ds = await this.sessionHost.open(params.sessionId)
          const images = params.images ?? []
          const content =
            images.length > 0
              ? [
                  ...(params.text ? [{ type: 'text' as const, text: params.text }] : []),
                  ...images.map((img) => ({
                    type: 'image' as const,
                    data: img.data,
                    mimeType: img.mimeType
                  }))
                ]
              : params.text
          const res = await ds.steer(content)
          if ('error' in res && res.error) return { success: false, error: res.error }
          return { success: true }
        },
        followUp: async (params) => {
          const ds = await this.sessionHost.open(params.sessionId)
          const images = params.images ?? []
          const content =
            images.length > 0
              ? [
                  ...(params.text ? [{ type: 'text' as const, text: params.text }] : []),
                  ...images.map((img) => ({
                    type: 'image' as const,
                    data: img.data,
                    mimeType: img.mimeType
                  }))
                ]
              : params.text
          const res = await ds.followUp(content)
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
          const s = this.data.sessions.find((row) => row.id === params.sessionId)
          const prevProvider = s?.provider
          const prevModel = s?.model
          if (s) {
            s.provider = params.provider
            s.model = params.model
            s.updatedAt = Date.now()
            await this.persist()
          }
          const ds = this.sessionHost.get(params.sessionId)
          if (ds?.lock) {
            const outcome = await ds.reconfigureAgent().catch(() => ({ applied: false }))
            if (!outcome.applied && s && prevProvider !== undefined && prevModel !== undefined) {
              s.provider = prevProvider
              s.model = prevModel
              await this.persist()
              return { success: false }
            }
          }
          this.emitAppEvent({ type: 'session.configChanged', sessionId: params.sessionId })
          return {
            success: true,
            capabilities: this.capabilitiesOf(params.provider, params.model)
          }
        },
        setThinkingLevel: async (params) => {
          const level = params.level as ThinkingLevel
          const s = this.data.sessions.find((row) => row.id === params.sessionId)
          if (s) {
            s.modelMetadata = { ...s.modelMetadata, thinkingLevel: level }
            s.updatedAt = Date.now()
            await this.persist()
          }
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
        contextStatus: async (sessionId) => {
          const ds = await this.sessionHost.peek(sessionId)
          if (ds) {
            try {
              return await ds.contextStatus()
            } catch {
              // fall back to empty status
            }
          }
          return {
            usedTokens: 0,
            measured: false,
            contextWindow: 0,
            autoCompactThreshold: null,
            breakdown: { systemPrompt: 0, tools: 0, messages: 0, toolResults: 0 },
            cache: null,
            compactionCount: 0,
            toolCount: 9,
            promptFrozen: false,
            promptSections: [],
            systemPrompt: { frozen: false, stale: [] }
          }
        },
        getInfo: () => null,
        respondToInput: (params) => {
          const ds = this.sessionHost.get(params.sessionId)
          if (ds && params.requestId) {
            ds.respondToInput(params.requestId, params.response as never)
            return { success: true }
          }
          return { success: false }
        },
        askCounts: () => ({}),
        unattended: () => [],
        attend: () => ({ success: true }),
        pendingInputs: () => ({}),
        monitorList: () => [],
        monitorDetail: () => null
      },

      message: {
        list: async (sessionId) => {
          const ds = await this.sessionHost.peek(sessionId)
          if (!ds) return []
          return (await ds.viewSnapshot()).messages
        },
        listCompacted: async (params) => {
          const ds = await this.sessionHost.peek(params.sessionId)
          if (!ds) return []
          return await ds.compactedMessages(params.compactionId)
        },
        listCompactedUserIndex: async (params) => {
          const ds = await this.sessionHost.peek(params.sessionId)
          if (!ds) return []
          return await ds.compactedUserMessages(params.compactionId)
        },
        clear: async (sessionId) => {
          await this.sessionHost
            .get(sessionId)
            ?.destroyAgent()
            .catch(() => undefined)
          this.viewServer.deleteSession(sessionId)
          await this.sessionHost.delete(sessionId)
          return { success: true }
        },
        rollback: async (params) => {
          if (!/^[1-9]\d*$/.test(params.messageId)) {
            return { success: false }
          }
          const ds = await this.sessionHost.peek(params.sessionId)
          if (!ds) return { success: false }
          const res = await ds.rollbackTo(Number(params.messageId))
          return { success: res.ok }
        }
      },

      runtimeEnv: {
        list: () => {
          const envs = this.runtimeEnvs()
          return {
            environments: envs,
            defaultEnvironmentId:
              this.data.settings['general.defaultRuntimeEnv'] || IOS_SANDBOX_ENV_ID,
            statuses: {
              [HOST_ENVIRONMENT_ID]: {
                envId: HOST_ENVIRONMENT_ID,
                phase: 'running',
                readiness: 'ready',
                mountedProjects: []
              },
              [IOS_SANDBOX_ENV_ID]: sandboxStatusToEnvStatus(iosUnkernelExecDriver.getStatus())
            }
          }
        },
        setDefault: async (id) => {
          const defaultEnvironmentId = id || HOST_ENVIRONMENT_ID
          this.data.settings['general.defaultRuntimeEnv'] = defaultEnvironmentId
          await this.persist()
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
        unwatch: () => undefined
      },

      // ── Safe typed fallbacks for desktop-only / optional subsystems ──────
      runtime: {
        statuses: () => []
      },
      bot: {
        list: () => ({ bots: [], shadowed: [], invalid: [], archived: [] }),
        listArchived: () => []
      },
      knowledge: {
        list: () => ({
          entries: [],
          root: '',
          userRoot: '',
          dirs: [],
          bundleNames: {},
          bundleDirs: {}
        })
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
      mcp: {
        list: () => []
      },
      subAgent: {
        list: () => listIosBuiltinAgents(this.data.settings['general.language'] || 'zh'),
        listInvalid: () => []
      },
      policy: {
        list: () => listIosBuiltinPolicies(this.data.settings['general.language'] || 'zh'),
        getSource: (params) =>
          getIosBuiltinPolicySource(params.name, this.data.settings['general.language'] || 'zh'),
        listInvalid: () => []
      },
      hook: {
        list: () => listIosBuiltinHooks(this.data.settings['general.language'] || 'zh'),
        getSource: (params) =>
          getIosBuiltinHookSource(params.name, this.data.settings['general.language'] || 'zh'),
        listInvalid: () => []
      },
      tracking: {
        list: () => []
      },
      skill: {
        list: () => [],
        listGrouped: () => [],
        listExternalDirs: () => []
      },
      widget: {
        list: () => [],
        listArchived: () => []
      },
      mentions: {
        listKnowledgeEntries: () => [],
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
  return buildApi(API_TABLE, transport, {
    ...createCommonOverrides(transport),
    app: { platform: 'web' as const, capabilities: IOS_HOST_CAPABILITIES },
    sync: host.createSyncChannel()
  })
}
