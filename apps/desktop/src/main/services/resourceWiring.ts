/**
 * 桌面内部资源提供者装配（扁平编排层）—— 将 Knowledge / Artifact / File Library 等
 * 宿主服务注册为 ResourceProvider，挂入 services/resources 单例注册表。
 *
 * 严格遵守 eslint-plugin-boundaries：services/resources/ 子目录不反向依赖平铺服务，
 * 所有与 knowledge / artifacts / fileLibrary 的衔接都在本文件完成。
 */
import { existsSync, lstatSync } from 'node:fs'
import { readdir } from 'node:fs/promises'
import i18next from 'i18next'
import {
  artifactResourceUri,
  botResourceUri,
  dailyResourceUri,
  knowledgeResourceUri,
  registryResourceUri,
  skillResourceUri,
  toolResultResourceUri,
  trackingResourceUri,
  widgetResourceUri,
  type ParsedResourceUri
} from '@shuvix/chat-protocol/resourceUri'
import { WIDGET_ID_REGEX } from '@shuvix/chat-protocol/widgetServers'
import { KNOWLEDGE_BOT_BASE, KNOWLEDGE_PROJECT_BASE } from '@shuvix/chat-protocol/knowledge'
import { SepError, type ExecClient } from '@shuvix/exec-client'
import {
  builtinMdFileNames,
  isResourceError,
  ResourceError,
  reviewShuvixMdWrite,
  type ResourceCallContext,
  type ResourceDirEntry,
  type ResourceGrepResult,
  type ResourceGateway,
  type ResourceProvider,
  type ResourceSecurityFacts,
  type ResourceStat,
  type ResourceWriteReceipt
} from '@shuvix/agent-runtime'
import {
  getBuiltinAgentsDir,
  getBuiltinHooksDir,
  getBuiltinPoliciesDir,
  getBuiltinSkillsDir,
  getDefaultAgentsDir,
  getDefaultBotsDir,
  getDefaultDailyDir,
  getDefaultHooksDir,
  getDefaultPoliciesDir,
  getDefaultTrackingDir,
  getSessionArtifactsDir,
  isSafeSessionId,
  widgetDirPath
} from '../utils/paths'
import { isInsideRootResolved } from '../utils/toolUtils/controlPlaneFsPort'
import type { SessionBundleTarget } from './knowledge'
import { withStandaloneCsp } from './artifacts/store'
import {
  localDelete,
  localGrep,
  localListDir,
  localMove,
  localReadBytes,
  localReadTextLines,
  localStat,
  localWriteFile,
  resourceRegistry,
  safeSubPath
} from './resources'
import { getDefaultExecClient } from '../utils/execd/defaultExecClient'
import { readDecodedTextLines } from '../utils/toolUtils/nodeFileSystemPort'
import { agentActorOf } from './toolAgent'

let wired = false

// 按需加载重依赖模块（knowledge / fileLibrary 带 dao / sqlite / git 依赖，避免拖进轻量文件工具单测）
let knowledgeMod: Promise<typeof import('./knowledge')> | null = null
function loadKnowledge(): Promise<typeof import('./knowledge')> {
  knowledgeMod ??= import('./knowledge').catch((err: unknown) => {
    knowledgeMod = null
    throw err
  })
  return knowledgeMod
}

let fileLibraryMod: Promise<typeof import('./fileLibrary')> | null = null
function loadFileLibrary(): Promise<typeof import('./fileLibrary')> {
  fileLibraryMod ??= import('./fileLibrary').catch((err: unknown) => {
    fileLibraryMod = null
    throw err
  })
  return fileLibraryMod
}

let botServiceMod: Promise<typeof import('./botService')> | null = null
function loadBotService(): Promise<typeof import('./botService')> {
  botServiceMod ??= import('./botService').catch((err: unknown) => {
    botServiceMod = null
    throw err
  })
  return botServiceMod
}

let botScheduleHintMod: Promise<typeof import('./botScheduleHint')> | null = null
function loadBotScheduleHint(): Promise<typeof import('./botScheduleHint')> {
  botScheduleHintMod ??= import('./botScheduleHint').catch((err: unknown) => {
    botScheduleHintMod = null
    throw err
  })
  return botScheduleHintMod
}

let policyCheckHintMod: Promise<typeof import('./policyCheckHint')> | null = null
function loadPolicyCheckHint(): Promise<typeof import('./policyCheckHint')> {
  policyCheckHintMod ??= import('./policyCheckHint').catch((err: unknown) => {
    policyCheckHintMod = null
    throw err
  })
  return policyCheckHintMod
}

let policyBotAccessHintMod: Promise<typeof import('./botAccessHint')> | null = null
function loadPolicyBotAccessHint(): Promise<typeof import('./botAccessHint')> {
  policyBotAccessHintMod ??= import('./botAccessHint').catch((err: unknown) => {
    policyBotAccessHintMod = null
    throw err
  })
  return policyBotAccessHintMod
}

let widgetServiceMod: Promise<typeof import('./widget/widgetService')> | null = null
function loadWidgetServiceMod(): Promise<typeof import('./widget/widgetService')> {
  widgetServiceMod ??= import('./widget/widgetService').catch((err: unknown) => {
    widgetServiceMod = null
    throw err
  })
  return widgetServiceMod
}

/**
 * 本地资源写后观察钩子（main 启动时注入 `observeRegistryWrite`）：
 * 策略缓存标脏、注册表变更广播与 bot 改名绑定迁移对所有调用方（agent 工具与 UI）一致生效。
 * 未注入时（如单测）直接透传写操作。
 */
export type ResourceWriteObserver = <T>(absPath: string, write: () => Promise<T>) => Promise<T>

let resourceWriteObserver: ResourceWriteObserver = (_abs, write) => write()

export function setResourceWriteObserver(observer: ResourceWriteObserver | null): void {
  resourceWriteObserver = observer ?? ((_abs, write) => write())
}

function withRegistryWrite<T>(abs: string, write: () => Promise<T>): Promise<T> {
  return resourceWriteObserver(abs, write)
}

function localToday(): string {
  const d = new Date()
  const p = (n: number): string => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}

// ─── Knowledge Provider ──────────────────────────────────────────

/**
 * 解析 knowledge 资源的 `<base>` 段：
 * 1. 优先会话已启用的库别名（`project` / `bot` / `shuvix` / 已勾选用户库）；
 * 2. 再支持显式的全局库标识（跨项目 `project:<projectId>`、跨 bot `bot:<key>`、未勾选的用户库名）——
 *    供绑定了特定知识条目的笔记本会话或跨会话引用定位精确 bundle。非已启用库的免询问读/写不由此开启，
 *    仍由 `describe` 的 `enabled=false` 经 `ask-on-resource-access` 或 ACL 资源行决定。
 */
async function resolveKnowledgeTarget(
  sessionId: string,
  base: string
): Promise<SessionBundleTarget | null> {
  if (!base) return null
  const kb = await loadKnowledge()
  const res = await kb.resolveBase(sessionId, base)
  if (!('error' in res)) return res

  const name = base.trim()
  const validSeg = (s: string): boolean =>
    !!s && !/[/\\]/.test(s) && s !== '.' && s !== '..' && !s.includes('\0')

  if (name.startsWith('project:')) {
    const projectId = name.slice('project:'.length)
    if (!validSeg(projectId)) return null
    const bundle = kb.projectBundleId(projectId)
    const dir = kb.bundleDir(bundle)
    return existsSync(dir) ? { bundle, dir, label: `project knowledge base (${projectId})` } : null
  }
  if (name.startsWith('bot:')) {
    const key = name.slice('bot:'.length)
    if (!validSeg(key)) return null
    const bundle = kb.botBundleId(key)
    const dir = kb.bundleDir(bundle)
    return existsSync(dir) ? { bundle, dir, label: 'bot knowledge base' } : null
  }
  if (
    name !== KNOWLEDGE_PROJECT_BASE &&
    name !== KNOWLEDGE_BOT_BASE &&
    kb.isValidLibraryName(name) &&
    !name.startsWith('.')
  ) {
    const bundle = kb.userBundleId(name)
    const dir = kb.bundleDir(bundle)
    return existsSync(dir) ? { bundle, dir, label: `knowledge base "${name}"` } : null
  }
  return null
}

function createKnowledgeProvider(): ResourceProvider {
  return {
    kind: 'knowledge',

    describe: async (
      uri: ParsedResourceUri,
      ctx: ResourceCallContext
    ): Promise<ResourceSecurityFacts | null> => {
      // 列根目录 shuvix://knowledge → 列出本会话启用的库
      if (!uri.target) {
        return {
          kind: 'knowledge',
          uri: uri.uri,
          target: '',
          readonly: true,
          owned: false,
          enabled: true,
          displayLabel: 'Knowledge bases'
        }
      }
      const target = await resolveKnowledgeTarget(ctx.sessionId, uri.target)
      if (!target) {
        return {
          kind: 'knowledge',
          uri: uri.uri,
          target: uri.target,
          ...(uri.relPath ? { relPath: uri.relPath } : {}),
          readonly: false,
          owned: false,
          enabled: false,
          displayLabel: uri.uri
        }
      }
      const kb = await loadKnowledge()
      const bases = await kb.listBases(ctx.sessionId)
      const enabled = bases.some(
        (b) => b.base === uri.target || b.base.normalize('NFC') === uri.target.normalize('NFC')
      )
      return {
        kind: 'knowledge',
        uri: uri.uri,
        target: uri.target,
        ...(uri.relPath ? { relPath: uri.relPath } : {}),
        readonly: !!target.readonly,
        owned: false,
        enabled,
        displayLabel: uri.relPath ? `${target.label} / ${uri.relPath}` : target.label
      }
    },

    stat: async (
      uri: ParsedResourceUri,
      ctx: ResourceCallContext
    ): Promise<ResourceStat | null> => {
      if (!uri.target) {
        return { isDirectory: true, size: 0, version: '0', readonly: true }
      }
      const target = await resolveKnowledgeTarget(ctx.sessionId, uri.target)
      if (!target) return null
      const abs = safeSubPath(target.dir, uri.relPath, uri.uri)
      const st = await localStat(abs, !!target.readonly)
      // 项目库/bot 库目录首次写入前可能尚未在磁盘建出，查询根时视为空目录
      if (!st && !uri.relPath) {
        return { isDirectory: true, size: 0, version: '0', readonly: !!target.readonly }
      }
      return st
    },

    readTextLines: async function* (uri, ctx) {
      const target = await resolveKnowledgeTarget(ctx.sessionId, uri.target)
      if (!target) {
        throw new ResourceError('NOT_FOUND', uri.uri, `Knowledge base not found: ${uri.uri}`)
      }
      const abs = safeSubPath(target.dir, uri.relPath, uri.uri)
      yield* localReadTextLines(abs)
    },

    readBytes: async (uri, ctx) => {
      const target = await resolveKnowledgeTarget(ctx.sessionId, uri.target)
      if (!target) {
        throw new ResourceError('NOT_FOUND', uri.uri, `Knowledge base not found: ${uri.uri}`)
      }
      const abs = safeSubPath(target.dir, uri.relPath, uri.uri)
      return await localReadBytes(abs)
    },

    resolveLocalPath: async (uri, ctx) => {
      if (!uri.target) return null
      const target = await resolveKnowledgeTarget(ctx.sessionId, uri.target)
      if (!target) return null
      return safeSubPath(target.dir, uri.relPath, uri.uri)
    },

    list: async (uri, ctx): Promise<ResourceDirEntry[]> => {
      if (!uri.target) {
        const kb = await loadKnowledge()
        const bases = await kb.listBases(ctx.sessionId)
        return bases.map((b) => ({ name: b.base, isDirectory: true }))
      }
      const target = await resolveKnowledgeTarget(ctx.sessionId, uri.target)
      if (!target) {
        throw new ResourceError('NOT_FOUND', uri.uri, `Knowledge base not found: ${uri.uri}`)
      }
      const abs = safeSubPath(target.dir, uri.relPath, uri.uri)
      return await localListDir(abs)
    },

    grep: async (uri, opts, ctx) => {
      const target = await resolveKnowledgeTarget(ctx.sessionId, uri.target)
      if (!target) {
        throw new ResourceError('NOT_FOUND', uri.uri, `Knowledge base not found: ${uri.uri}`)
      }
      const abs = safeSubPath(target.dir, uri.relPath, uri.uri)
      return await localGrep(target.dir, abs, (rel) => knowledgeResourceUri(uri.target, rel), opts)
    },

    write: async (uri, content, ctx): Promise<ResourceWriteReceipt> => {
      if (!uri.target || !uri.relPath) {
        throw new ResourceError(
          'VALIDATION',
          uri.uri,
          `Knowledge write requires a file path inside a base: ${uri.uri}`
        )
      }
      const target = await resolveKnowledgeTarget(ctx.sessionId, uri.target)
      if (!target) {
        throw new ResourceError('NOT_FOUND', uri.uri, `Knowledge base not found: ${uri.uri}`)
      }
      if (target.readonly) {
        throw new ResourceError(
          'READ_ONLY',
          uri.uri,
          `Cannot modify read-only knowledge base: ${uri.uri}`
        )
      }
      const abs = safeSubPath(target.dir, uri.relPath, uri.uri)
      let version = await localWriteFile(abs, content)

      let note: string | null = null
      const actor = agentActorOf({ agent: undefined })
      if (/\.(md|markdown|mdx)$/i.test(uri.relPath)) {
        try {
          const fileName = uri.relPath.split('/').pop() ?? uri.relPath
          const reviewed = reviewShuvixMdWrite(content, fileName, {
            sessionId: ctx.sessionId,
            today: localToday(),
            knowledge: { rel: uri.relPath, actor, now: new Date().toISOString() }
          })
          if (reviewed) {
            if (reviewed.content !== null) {
              version = await localWriteFile(abs, reviewed.content)
            }
            note = reviewed.note
          }
        } catch {
          /* 校验/盖章异常不影响已完成的写入 */
        }
      }

      const kb = await loadKnowledge()
      kb.notifyKnowledgeFileChanged(abs, { kind: 'write', actor })
      return { version, note }
    },

    move: async (from, to, ctx): Promise<void> => {
      if (!from.target || !from.relPath || !to.target || !to.relPath) {
        throw new ResourceError(
          'VALIDATION',
          from.uri,
          `Knowledge move requires source and destination paths inside a base.`
        )
      }
      if (from.target !== to.target) {
        throw new ResourceError(
          'VALIDATION',
          from.uri,
          `Cannot move across different knowledge bases (${from.target} → ${to.target}).`
        )
      }
      const target = await resolveKnowledgeTarget(ctx.sessionId, from.target)
      if (!target) {
        throw new ResourceError('NOT_FOUND', from.uri, `Knowledge base not found: ${from.uri}`)
      }
      if (target.readonly) {
        throw new ResourceError(
          'READ_ONLY',
          from.uri,
          `Cannot move inside read-only knowledge base: ${from.uri}`
        )
      }
      const fromAbs = safeSubPath(target.dir, from.relPath, from.uri)
      const toAbs = safeSubPath(target.dir, to.relPath, to.uri)
      const st = await localStat(fromAbs, false)
      await localMove(fromAbs, toAbs, to.uri)
      const actor = agentActorOf({ agent: undefined })
      const dir = st?.isDirectory ? { isDirectory: true } : {}
      const kb = await loadKnowledge()
      kb.notifyKnowledgeFileChanged(fromAbs, { kind: 'delete', actor, ...dir })
      kb.notifyKnowledgeFileChanged(toAbs, { kind: 'write', actor, ...dir })
    },

    delete: async (uri, ctx): Promise<void> => {
      if (!uri.target || !uri.relPath) {
        throw new ResourceError(
          'VALIDATION',
          uri.uri,
          `Cannot delete a knowledge base root: ${uri.uri}`
        )
      }
      const target = await resolveKnowledgeTarget(ctx.sessionId, uri.target)
      if (!target) {
        throw new ResourceError('NOT_FOUND', uri.uri, `Knowledge base not found: ${uri.uri}`)
      }
      if (target.readonly) {
        throw new ResourceError(
          'READ_ONLY',
          uri.uri,
          `Cannot delete from read-only knowledge base: ${uri.uri}`
        )
      }
      const abs = safeSubPath(target.dir, uri.relPath, uri.uri)
      const st = await localStat(abs, false)
      await localDelete(abs)
      const actor = agentActorOf({ agent: undefined })
      const kb = await loadKnowledge()
      kb.notifyKnowledgeFileChanged(abs, {
        kind: 'delete',
        actor,
        ...(st?.isDirectory ? { isDirectory: true } : {})
      })
    },

    refuseUnreadOverwrite: () => true
  }
}

// ─── Artifact Provider ──────────────────────────────────────────

/**
 * 解析 artifact URI 的归属会话与文件名：
 * - `shuvix://artifact` → 当前会话目录
 * - `shuvix://artifact/<name>` → 当前会话的 <name>
 * - `shuvix://artifact/<sessionId>/<name>` → 指定会话的 <name>
 */
function resolveArtifactTarget(
  uri: ParsedResourceUri,
  currentSessionId: string
): { sessionId: string; name?: string } | null {
  if (!uri.target) {
    return isSafeSessionId(currentSessionId) ? { sessionId: currentSessionId } : null
  }
  if (uri.relPath) {
    if (!isSafeSessionId(uri.target)) return null
    return { sessionId: uri.target, name: uri.relPath }
  }
  if (!isSafeSessionId(currentSessionId)) return null
  return { sessionId: currentSessionId, name: uri.target }
}

function createArtifactProvider(): ResourceProvider {
  return {
    kind: 'artifact',

    describe: async (uri, ctx): Promise<ResourceSecurityFacts | null> => {
      const resolved = resolveArtifactTarget(uri, ctx.sessionId)
      if (!resolved) return null
      const owned = resolved.sessionId === ctx.sessionId
      // 规范化后带上 sessionId，便于匹配 ACL 里的 `shuvix://artifact/<sessionId>` 前缀
      const canonicalUri = resolved.name
        ? artifactResourceUri(resolved.name, resolved.sessionId)
        : `shuvix://artifact/${resolved.sessionId}`
      return {
        kind: 'artifact',
        uri: canonicalUri,
        target: resolved.sessionId,
        ...(resolved.name ? { relPath: resolved.name } : {}),
        readonly: false,
        owned,
        enabled: owned,
        displayLabel: resolved.name
          ? `artifact ${resolved.name}`
          : `artifacts (${resolved.sessionId})`
      }
    },

    stat: async (uri, ctx) => {
      const resolved = resolveArtifactTarget(uri, ctx.sessionId)
      if (!resolved) return null
      const root = getSessionArtifactsDir(resolved.sessionId)
      const abs = safeSubPath(root, resolved.name, uri.uri)
      const st = await localStat(abs, false)
      if (!st && !resolved.name) {
        return { isDirectory: true, size: 0, version: '0', readonly: false }
      }
      return st
    },

    readTextLines: async function* (uri, ctx) {
      const resolved = resolveArtifactTarget(uri, ctx.sessionId)
      if (!resolved?.name) {
        throw new ResourceError('IS_DIRECTORY', uri.uri, `Artifact path is a directory: ${uri.uri}`)
      }
      const abs = safeSubPath(getSessionArtifactsDir(resolved.sessionId), resolved.name, uri.uri)
      yield* localReadTextLines(abs)
    },

    readBytes: async (uri, ctx) => {
      const resolved = resolveArtifactTarget(uri, ctx.sessionId)
      if (!resolved?.name) {
        throw new ResourceError('IS_DIRECTORY', uri.uri, `Artifact path is a directory: ${uri.uri}`)
      }
      const abs = safeSubPath(getSessionArtifactsDir(resolved.sessionId), resolved.name, uri.uri)
      return await localReadBytes(abs)
    },

    resolveLocalPath: async (uri, ctx) => {
      const resolved = resolveArtifactTarget(uri, ctx.sessionId)
      if (!resolved) return null
      return safeSubPath(getSessionArtifactsDir(resolved.sessionId), resolved.name, uri.uri)
    },

    list: async (uri, ctx) => {
      const resolved = resolveArtifactTarget(uri, ctx.sessionId)
      if (!resolved) return []
      const abs = safeSubPath(getSessionArtifactsDir(resolved.sessionId), resolved.name, uri.uri)
      return await localListDir(abs)
    },

    grep: async (uri, opts, ctx) => {
      const resolved = resolveArtifactTarget(uri, ctx.sessionId)
      if (!resolved) return { matches: [], truncated: false }
      const root = getSessionArtifactsDir(resolved.sessionId)
      const abs = safeSubPath(root, resolved.name, uri.uri)
      return await localGrep(
        root,
        abs,
        (rel) =>
          resolved.sessionId === ctx.sessionId
            ? artifactResourceUri(rel)
            : artifactResourceUri(rel, resolved.sessionId),
        opts
      )
    },

    write: async (uri, content, ctx) => {
      const resolved = resolveArtifactTarget(uri, ctx.sessionId)
      if (!resolved?.name) {
        throw new ResourceError(
          'VALIDATION',
          uri.uri,
          `Artifact write requires a file name: ${uri.uri}`
        )
      }
      const abs = safeSubPath(getSessionArtifactsDir(resolved.sessionId), resolved.name, uri.uri)
      const body = /\.html$/i.test(resolved.name) ? withStandaloneCsp(content) : content
      const version = await localWriteFile(abs, body)
      return { version }
    },

    move: async (from, to, ctx) => {
      const fromRes = resolveArtifactTarget(from, ctx.sessionId)
      const toRes = resolveArtifactTarget(to, ctx.sessionId)
      if (!fromRes?.name || !toRes?.name || fromRes.sessionId !== toRes.sessionId) {
        throw new ResourceError(
          'VALIDATION',
          from.uri,
          `Artifact move must stay within the same session.`
        )
      }
      const root = getSessionArtifactsDir(fromRes.sessionId)
      await localMove(
        safeSubPath(root, fromRes.name, from.uri),
        safeSubPath(root, toRes.name, to.uri),
        to.uri
      )
    },

    delete: async (uri, ctx) => {
      const resolved = resolveArtifactTarget(uri, ctx.sessionId)
      if (!resolved?.name) {
        throw new ResourceError('VALIDATION', uri.uri, `Cannot delete artifacts root: ${uri.uri}`)
      }
      const abs = safeSubPath(getSessionArtifactsDir(resolved.sessionId), resolved.name, uri.uri)
      await localDelete(abs)
    }
  }
}

// ─── Tool Result Provider（执行面只读资源，经 shuvix-execd 原地解析） ────

let sessionExecEnvMod: Promise<typeof import('./sessionExecEnv')> | null = null
function loadSessionExecEnv(): Promise<typeof import('./sessionExecEnv')> {
  sessionExecEnvMod ??= import('./sessionExecEnv').catch((err: unknown) => {
    sessionExecEnvMod = null
    throw err
  })
  return sessionExecEnvMod
}

async function execClientForToolResult(sessionId: string): Promise<ExecClient> {
  try {
    const mod = await loadSessionExecEnv()
    if (typeof mod.resolveSessionExecEnv === 'function') {
      return (await mod.resolveSessionExecEnv(sessionId)).client
    }
  } catch {
    // 单测未加载 sessionExecEnv / SQLite 时回落默认 ExecClient
  }
  return await getDefaultExecClient()
}

function resolveToolResultTarget(
  uri: ParsedResourceUri,
  currentSessionId: string
): { sessionId: string; name?: string } | null {
  if (!uri.target) {
    return isSafeSessionId(currentSessionId) ? { sessionId: currentSessionId } : null
  }
  if (uri.relPath) {
    if (!isSafeSessionId(uri.target)) return null
    return { sessionId: uri.target, name: uri.relPath }
  }
  if (!isSafeSessionId(currentSessionId)) return null
  return { sessionId: currentSessionId, name: uri.target }
}

function isSepNotFound(err: unknown): boolean {
  if (err instanceof SepError) return err.code === 'ENOENT' || err.code === 'ENOTDIR'
  return (err as { code?: unknown })?.code === 'ENOENT'
}

function createToolResultProvider(): ResourceProvider {
  return {
    kind: 'tool-result',

    describe: async (uri, ctx): Promise<ResourceSecurityFacts | null> => {
      const resolved = resolveToolResultTarget(uri, ctx.sessionId)
      if (!resolved) return null
      const owned = resolved.sessionId === ctx.sessionId
      const canonicalUri = toolResultResourceUri(resolved.name, resolved.sessionId)
      return {
        kind: 'tool-result',
        uri: canonicalUri,
        target: resolved.sessionId,
        ...(resolved.name ? { relPath: resolved.name } : {}),
        readonly: true,
        owned,
        enabled: owned,
        displayLabel: resolved.name
          ? `tool result ${resolved.name}`
          : `tool results (${resolved.sessionId})`
      }
    },

    stat: async (uri, ctx): Promise<ResourceStat | null> => {
      const resolved = resolveToolResultTarget(uri, ctx.sessionId)
      if (!resolved) return null
      const client = await execClientForToolResult(resolved.sessionId)
      const execdUri = toolResultResourceUri(resolved.name, resolved.sessionId)
      const st = await client.stat(execdUri)
      if (!st.exists) {
        if (!resolved.name) {
          return { isDirectory: true, size: 0, version: '0', readonly: true }
        }
        return null
      }
      return {
        isDirectory: Boolean(st.is_dir),
        size: st.size ?? 0,
        version: String(st.mtime_ms ?? 0),
        readonly: true
      }
    },

    readTextLines: async function* (uri, ctx) {
      const resolved = resolveToolResultTarget(uri, ctx.sessionId)
      if (!resolved?.name) {
        throw new ResourceError(
          'IS_DIRECTORY',
          uri.uri,
          `Tool result path is a directory: ${uri.uri}`
        )
      }
      const client = await execClientForToolResult(resolved.sessionId)
      const execdUri = toolResultResourceUri(resolved.name, resolved.sessionId)
      try {
        yield* readDecodedTextLines(execdUri, 'utf-8', false, () => client)
      } catch (err) {
        if (isSepNotFound(err)) {
          throw new ResourceError('NOT_FOUND', uri.uri, `Tool result not found: ${uri.uri}`)
        }
        throw err
      }
    },

    readBytes: async (uri, ctx) => {
      const resolved = resolveToolResultTarget(uri, ctx.sessionId)
      if (!resolved?.name) {
        throw new ResourceError(
          'IS_DIRECTORY',
          uri.uri,
          `Tool result path is a directory: ${uri.uri}`
        )
      }
      const client = await execClientForToolResult(resolved.sessionId)
      const execdUri = toolResultResourceUri(resolved.name, resolved.sessionId)
      const chunks: Uint8Array[] = []
      let total = 0
      try {
        for await (const chunk of client.readStream(execdUri)) {
          chunks.push(chunk)
          total += chunk.byteLength
        }
      } catch (err) {
        if (isSepNotFound(err)) {
          throw new ResourceError('NOT_FOUND', uri.uri, `Tool result not found: ${uri.uri}`)
        }
        throw err
      }
      const out = new Uint8Array(total)
      let offset = 0
      for (const c of chunks) {
        out.set(c, offset)
        offset += c.byteLength
      }
      return out
    },

    list: async (uri, ctx) => {
      const resolved = resolveToolResultTarget(uri, ctx.sessionId)
      if (!resolved) return []
      if (resolved.name) {
        throw new ResourceError('NOT_DIRECTORY', uri.uri, `Not a directory: ${uri.uri}`)
      }
      const client = await execClientForToolResult(resolved.sessionId)
      const execdUri = toolResultResourceUri(undefined, resolved.sessionId)
      try {
        const entries = await client.readdir(execdUri)
        return entries
          .filter((e) => !e.name.startsWith('.') && !e.name.endsWith('.invocation.txt'))
          .map((e) => ({ name: e.name, isDirectory: e.is_dir }))
      } catch (err) {
        if (isSepNotFound(err)) return []
        throw err
      }
    },

    grep: async (uri, opts, ctx) => {
      const resolved = resolveToolResultTarget(uri, ctx.sessionId)
      if (!resolved) return { matches: [], truncated: false }
      const client = await execClientForToolResult(resolved.sessionId)
      const dirUri = toolResultResourceUri(undefined, resolved.sessionId)
      try {
        const res = await client.grep({
          cwd: dirUri,
          ...(resolved.name ? { target: resolved.name } : {}),
          pattern: opts.pattern,
          ...(opts.include ? { include: opts.include } : {}),
          max_matches: opts.limit
        })
        return {
          matches: res.matches.map((m) => ({
            uri:
              resolved.sessionId === ctx.sessionId
                ? toolResultResourceUri(m.file)
                : toolResultResourceUri(m.file, resolved.sessionId),
            line: m.line,
            text: m.text
          })),
          truncated: res.truncated
        }
      } catch (err) {
        if (isSepNotFound(err)) {
          return { matches: [], truncated: false }
        }
        throw err
      }
    }
  }
}

// ─── File Library Provider（只读收编） ───────────────────────────

function createFileLibraryProvider(): ResourceProvider {
  return {
    kind: 'file',

    describe: async (uri, ctx): Promise<ResourceSecurityFacts | null> => {
      const lib = await loadFileLibrary()
      const info = lib.describeLibraryItem(uri.target, ctx.sessionId)
      if (!info) return null
      return {
        kind: 'file',
        uri: uri.uri,
        target: uri.target,
        ...(uri.relPath ? { relPath: uri.relPath } : {}),
        readonly: true,
        owned: info.linked,
        enabled: info.linked,
        displayLabel: `library file "${info.name}"`
      }
    },

    stat: async (uri) => {
      const lib = await loadFileLibrary()
      const file = lib.libraryFileOf(uri.target)
      if (!file) return null
      return await localStat(file.path, true)
    },

    readTextLines: async function* (uri) {
      const lib = await loadFileLibrary()
      const file = lib.libraryFileOf(uri.target)
      if (!file) {
        throw new ResourceError('NOT_FOUND', uri.uri, `Library file not found: ${uri.uri}`)
      }
      yield* localReadTextLines(file.path)
    },

    readBytes: async (uri) => {
      const lib = await loadFileLibrary()
      const file = lib.libraryFileOf(uri.target)
      if (!file) {
        throw new ResourceError('NOT_FOUND', uri.uri, `Library file not found: ${uri.uri}`)
      }
      return await localReadBytes(file.path)
    },

    resolveLocalPath: async (uri) => {
      const lib = await loadFileLibrary()
      return lib.libraryFileOf(uri.target)?.path ?? null
    }
  }
}

// ─── Bot Provider ───────────────────────────────────────────────

async function resolveBotPath(name: string, uri: string): Promise<string> {
  const { botService } = await loadBotService()
  const existing = botService.get(name)
  if (existing) return existing.basePath
  return safeSubPath(getDefaultBotsDir(), `${name}.md`, uri)
}

function createBotProvider(): ResourceProvider {
  return {
    kind: 'bot',

    describe: async (uri, ctx): Promise<ResourceSecurityFacts | null> => {
      if (!uri.target) {
        return {
          kind: 'bot',
          uri: uri.uri,
          target: '',
          readonly: true,
          owned: false,
          enabled: false,
          displayLabel: 'bots'
        }
      }
      const { botService } = await loadBotService()
      const own = botService.forSession(ctx.sessionId)
      const owned = own?.file.name === uri.target
      return {
        kind: 'bot',
        uri: botResourceUri(uri.target),
        target: uri.target,
        readonly: false,
        owned,
        enabled: owned,
        displayLabel: `bot "${uri.target}"`
      }
    },

    stat: async (uri) => {
      if (!uri.target) {
        return { isDirectory: true, size: 0, version: '0', readonly: true }
      }
      const abs = await resolveBotPath(uri.target, uri.uri)
      return await localStat(abs, false)
    },

    readTextLines: async function* (uri) {
      if (!uri.target) {
        throw new ResourceError('IS_DIRECTORY', uri.uri, `Bot root is a directory: ${uri.uri}`)
      }
      const abs = await resolveBotPath(uri.target, uri.uri)
      yield* localReadTextLines(abs)
    },

    readBytes: async (uri) => {
      if (!uri.target) {
        throw new ResourceError('IS_DIRECTORY', uri.uri, `Bot root is a directory: ${uri.uri}`)
      }
      const abs = await resolveBotPath(uri.target, uri.uri)
      return await localReadBytes(abs)
    },

    resolveLocalPath: async (uri) =>
      uri.target ? await resolveBotPath(uri.target, uri.uri) : null,

    list: async (uri) => {
      if (uri.target) {
        throw new ResourceError('NOT_DIRECTORY', uri.uri, `Not a directory: ${uri.uri}`)
      }
      const { botService } = await loadBotService()
      return botService.listAll().map((b) => ({ name: b.file.name, isDirectory: false }))
    },

    grep: async (uri, opts) => {
      const root = getDefaultBotsDir()
      const searchAbs = uri.target ? await resolveBotPath(uri.target, uri.uri) : root
      return await localGrep(
        root,
        searchAbs,
        (rel) => botResourceUri(rel.replace(/\.md$/i, '')),
        opts
      )
    },

    write: async (uri, content, ctx): Promise<ResourceWriteReceipt> => {
      if (!uri.target) {
        throw new ResourceError('VALIDATION', uri.uri, `Bot write requires a bot name: ${uri.uri}`)
      }
      const abs = await resolveBotPath(uri.target, uri.uri)
      const notes: string[] = []
      let finalContent = content
      try {
        const reviewed = reviewShuvixMdWrite(content, `${uri.target}.md`, {
          sessionId: ctx.sessionId,
          today: localToday()
        })
        if (reviewed) {
          if (reviewed.content !== null) finalContent = reviewed.content
          if (reviewed.note) notes.push(reviewed.note)
        }
      } catch {
        /* 校验回执异常不影响已完成的写入 */
      }
      const version = await withRegistryWrite(abs, () => localWriteFile(abs, finalContent))
      try {
        const { botScheduleHint } = await loadBotScheduleHint()
        const hint = botScheduleHint(abs, content)
        if (hint) notes.push(hint)
      } catch {
        /* 排期回执为增益能力 */
      }
      return { version, note: notes.length > 0 ? notes.join('\n\n') : null }
    },

    delete: async (uri) => {
      if (!uri.target) {
        throw new ResourceError('VALIDATION', uri.uri, `Cannot delete bots root: ${uri.uri}`)
      }
      const abs = await resolveBotPath(uri.target, uri.uri)
      await withRegistryWrite(abs, () => localDelete(abs))
    }
  }
}

// ─── Daily & Tracking Providers ─────────────────────────────────

function createFlatMdFolderProvider(
  kind: 'daily' | 'tracking',
  getDir: () => string,
  labelPrefix: string,
  toUri: (name?: string) => string
): ResourceProvider {
  return {
    kind,

    describe: async (uri): Promise<ResourceSecurityFacts> => ({
      kind,
      uri: uri.uri,
      target: uri.target,
      readonly: false,
      owned: false,
      enabled: false,
      displayLabel: uri.target ? `${labelPrefix} ${uri.target}` : labelPrefix
    }),

    stat: async (uri) => {
      const root = getDir()
      const abs = safeSubPath(root, uri.target || undefined, uri.uri)
      const st = await localStat(abs, false)
      if (!st && !uri.target) {
        return { isDirectory: true, size: 0, version: '0', readonly: false }
      }
      return st
    },

    readTextLines: async function* (uri) {
      if (!uri.target) {
        throw new ResourceError('IS_DIRECTORY', uri.uri, `Resource is a directory: ${uri.uri}`)
      }
      const abs = safeSubPath(getDir(), uri.target, uri.uri)
      yield* localReadTextLines(abs)
    },

    readBytes: async (uri) => {
      if (!uri.target) {
        throw new ResourceError('IS_DIRECTORY', uri.uri, `Resource is a directory: ${uri.uri}`)
      }
      const abs = safeSubPath(getDir(), uri.target, uri.uri)
      return await localReadBytes(abs)
    },

    resolveLocalPath: async (uri) =>
      uri.target ? safeSubPath(getDir(), uri.target, uri.uri) : null,

    list: async (uri) => {
      if (uri.target) {
        throw new ResourceError('NOT_DIRECTORY', uri.uri, `Not a directory: ${uri.uri}`)
      }
      return await localListDir(getDir())
    },

    grep: async (uri, opts) => {
      const root = getDir()
      const searchAbs = safeSubPath(root, uri.target || undefined, uri.uri)
      return await localGrep(root, searchAbs, (rel) => toUri(rel), opts)
    },

    write: async (uri, content, ctx): Promise<ResourceWriteReceipt> => {
      if (!uri.target) {
        throw new ResourceError('VALIDATION', uri.uri, `Write requires a file name: ${uri.uri}`)
      }
      const abs = safeSubPath(getDir(), uri.target, uri.uri)
      let finalContent = content
      let note: string | null = null
      try {
        const reviewed = reviewShuvixMdWrite(content, uri.target, {
          sessionId: ctx.sessionId,
          today: localToday()
        })
        if (reviewed) {
          if (reviewed.content !== null) finalContent = reviewed.content
          note = reviewed.note
        }
      } catch {
        /* 校验回执异常不影响已完成的写入 */
      }
      const version = await withRegistryWrite(abs, () => localWriteFile(abs, finalContent))
      return { version, note }
    },

    move: async (from, to) => {
      if (!from.target || !to.target) {
        throw new ResourceError('VALIDATION', from.uri, `Move requires source and target names.`)
      }
      const root = getDir()
      const fromAbs = safeSubPath(root, from.target, from.uri)
      await withRegistryWrite(fromAbs, () =>
        localMove(fromAbs, safeSubPath(root, to.target, to.uri), to.uri)
      )
    },

    delete: async (uri) => {
      if (!uri.target) {
        throw new ResourceError('VALIDATION', uri.uri, `Cannot delete root directory: ${uri.uri}`)
      }
      const abs = safeSubPath(getDir(), uri.target, uri.uri)
      await withRegistryWrite(abs, () => localDelete(abs))
    }
  }
}

// ─── System Registry Providers (Agent / Policy / Hook) ──────────

const BUILTIN_PREFIX = 'builtin:'

function resolveRegistryFile(
  target: string,
  uri: string,
  getUserDir: () => string,
  getBuiltinDir: () => string
): { abs: string; readonly: boolean; fileName: string } | null {
  if (target.startsWith(BUILTIN_PREFIX)) {
    const baseName = target.slice(BUILTIN_PREFIX.length)
    if (!baseName) return null
    const builtinDir = getBuiltinDir()
    const candidates = builtinMdFileNames(baseName, i18next.language)
    for (const fileName of candidates) {
      const abs = safeSubPath(builtinDir, fileName, uri)
      if (existsSync(abs)) {
        return { abs, readonly: true, fileName }
      }
    }
    return null
  }
  const fileName = `${target}.md`
  return { abs: safeSubPath(getUserDir(), fileName, uri), readonly: false, fileName }
}

function createRegistryProvider(
  kind: 'agent' | 'policy' | 'hook',
  getUserDir: () => string,
  getBuiltinDir: () => string
): ResourceProvider {
  return {
    kind,

    describe: async (uri): Promise<ResourceSecurityFacts> => {
      if (!uri.target) {
        return {
          kind,
          uri: uri.uri,
          target: '',
          readonly: true,
          owned: false,
          enabled: false,
          displayLabel: `${kind}s`
        }
      }
      const isBuiltin = uri.target.startsWith(BUILTIN_PREFIX)
      return {
        kind,
        uri: registryResourceUri(kind, uri.target),
        target: uri.target,
        readonly: isBuiltin,
        owned: false,
        enabled: false,
        displayLabel: `${kind} "${uri.target}"`
      }
    },

    stat: async (uri) => {
      if (!uri.target) {
        return { isDirectory: true, size: 0, version: '0', readonly: true }
      }
      const resolved = resolveRegistryFile(uri.target, uri.uri, getUserDir, getBuiltinDir)
      if (!resolved) return null
      return await localStat(resolved.abs, resolved.readonly)
    },

    readTextLines: async function* (uri) {
      if (!uri.target) {
        throw new ResourceError('IS_DIRECTORY', uri.uri, `Resource is a directory: ${uri.uri}`)
      }
      const resolved = resolveRegistryFile(uri.target, uri.uri, getUserDir, getBuiltinDir)
      if (!resolved) {
        throw new ResourceError('NOT_FOUND', uri.uri, `Resource not found: ${uri.uri}`)
      }
      yield* localReadTextLines(resolved.abs)
    },

    readBytes: async (uri) => {
      if (!uri.target) {
        throw new ResourceError('IS_DIRECTORY', uri.uri, `Resource is a directory: ${uri.uri}`)
      }
      const resolved = resolveRegistryFile(uri.target, uri.uri, getUserDir, getBuiltinDir)
      if (!resolved) {
        throw new ResourceError('NOT_FOUND', uri.uri, `Resource not found: ${uri.uri}`)
      }
      return await localReadBytes(resolved.abs)
    },

    resolveLocalPath: async (uri) => {
      if (!uri.target) return null
      return resolveRegistryFile(uri.target, uri.uri, getUserDir, getBuiltinDir)?.abs ?? null
    },

    list: async (uri) => {
      if (uri.target) {
        throw new ResourceError('NOT_DIRECTORY', uri.uri, `Not a directory: ${uri.uri}`)
      }
      const out: ResourceDirEntry[] = []
      const seen = new Set<string>()
      const userEntries = await localListDir(getUserDir())
      for (const e of userEntries) {
        if (e.isDirectory || !/\.md$/i.test(e.name)) continue
        const name = e.name.replace(/\.md$/i, '')
        if (!seen.has(name)) {
          seen.add(name)
          out.push({ name, isDirectory: false })
        }
      }
      const builtinEntries = await localListDir(getBuiltinDir())
      for (const e of builtinEntries) {
        if (e.isDirectory || !/\.md$/i.test(e.name)) continue
        const stem = e.name.replace(/\.(?:zh|ja|en)\.md$/i, '').replace(/\.md$/i, '')
        const key = `${BUILTIN_PREFIX}${stem}`
        if (!seen.has(key)) {
          seen.add(key)
          out.push({ name: key, isDirectory: false })
        }
      }
      return out
    },

    grep: async (uri, opts) => {
      if (uri.target) {
        const resolved = resolveRegistryFile(uri.target, uri.uri, getUserDir, getBuiltinDir)
        if (!resolved) return { matches: [], truncated: false }
        const dir = uri.target.startsWith(BUILTIN_PREFIX) ? getBuiltinDir() : getUserDir()
        return await localGrep(dir, resolved.abs, () => registryResourceUri(kind, uri.target), opts)
      }
      const userRes = await localGrep(
        getUserDir(),
        getUserDir(),
        (rel) => registryResourceUri(kind, rel.replace(/\.md$/i, '')),
        opts
      )
      const remaining = opts.limit - userRes.matches.length
      if (remaining <= 0) return { matches: userRes.matches, truncated: true }
      const builtinRes = await localGrep(
        getBuiltinDir(),
        getBuiltinDir(),
        (rel) =>
          registryResourceUri(
            kind,
            `${BUILTIN_PREFIX}${rel.replace(/\.(?:zh|ja|en)\.md$/i, '').replace(/\.md$/i, '')}`
          ),
        { ...opts, limit: remaining }
      )
      return {
        matches: [...userRes.matches, ...builtinRes.matches],
        truncated: userRes.truncated || builtinRes.truncated
      }
    },

    write: async (uri, content, ctx): Promise<ResourceWriteReceipt> => {
      if (!uri.target) {
        throw new ResourceError('VALIDATION', uri.uri, `Write requires a ${kind} name: ${uri.uri}`)
      }
      if (uri.target.startsWith(BUILTIN_PREFIX)) {
        throw new ResourceError(
          'READ_ONLY',
          uri.uri,
          `Cannot modify read-only builtin ${kind}: ${uri.uri}`
        )
      }
      const abs = safeSubPath(getUserDir(), `${uri.target}.md`, uri.uri)
      const notes: string[] = []
      let finalContent = content
      try {
        const reviewed = reviewShuvixMdWrite(content, `${uri.target}.md`, {
          sessionId: ctx.sessionId,
          today: localToday()
        })
        if (reviewed) {
          if (reviewed.content !== null) finalContent = reviewed.content
          if (reviewed.note) notes.push(reviewed.note)
        }
      } catch {
        /* 校验回执异常不影响已完成的写入 */
      }
      const version = await withRegistryWrite(abs, () => localWriteFile(abs, finalContent))
      if (kind === 'policy') {
        try {
          const [{ policyCheckHint }, { policyBotAccessHint }] = await Promise.all([
            loadPolicyCheckHint(),
            loadPolicyBotAccessHint()
          ])
          const rawCheck = policyCheckHint(abs, content)
          // 脱敏：把回执里的物理路径替换为逻辑 shuvix:// URI，避免泄露 ~/.shuvix/policies/...
          const checkNote = rawCheck ? rawCheck.split(abs).join(uri.uri) : null
          const rawAccess = policyBotAccessHint(abs, content)
          const accessNote = rawAccess ? rawAccess.split(abs).join(uri.uri) : null
          if (checkNote) notes.push(checkNote)
          if (accessNote) notes.push(accessNote)
        } catch {
          /* 策略回执为增益能力 */
        }
      }
      return { version, note: notes.length > 0 ? notes.join('\n\n') : null }
    },

    delete: async (uri) => {
      if (!uri.target) {
        throw new ResourceError('VALIDATION', uri.uri, `Cannot delete ${kind} root: ${uri.uri}`)
      }
      if (uri.target.startsWith(BUILTIN_PREFIX)) {
        throw new ResourceError(
          'READ_ONLY',
          uri.uri,
          `Cannot delete read-only builtin ${kind}: ${uri.uri}`
        )
      }
      const abs = safeSubPath(getUserDir(), `${uri.target}.md`, uri.uri)
      await withRegistryWrite(abs, () => localDelete(abs))
    }
  }
}

// ─── Widget Source Provider（组件源码树：只映射源码目录，不含 widgets-data） ────

const WIDGET_MANIFEST_REL = 'widget.json'

async function resolveWidgetResourceTarget(widgetId: string): Promise<{ id: string } | null> {
  if (!widgetId || !WIDGET_ID_REGEX.test(widgetId)) return null
  const { widgetService } = await loadWidgetServiceMod()
  const widget = widgetService.getById(widgetId)
  return widget && !widget.archivedAt ? widget : null
}

function isWidgetGitRel(relPath: string | undefined): boolean {
  // 任意层级的 .git 段都隐藏（与 list 在各层级过滤 .git 保持一致）
  return Boolean(relPath?.split('/').includes('.git'))
}

function isWidgetProtectedRel(relPath: string | undefined): boolean {
  return !relPath || relPath === WIDGET_MANIFEST_REL || isWidgetGitRel(relPath)
}

/**
 * 组件源码目录内的真实路径解析：词法 safeSubPath + realpath containment（含最近存在祖先的 realpath），
 * 写路径另拒绝对符号链接本身落笔，防止组件目录内的链接把读写引到目录之外。
 */
function widgetResourceAbs(
  widgetId: string,
  relPath: string | undefined,
  uri: string,
  forWrite = false
): string {
  const root = widgetDirPath(widgetId)
  const abs = safeSubPath(root, relPath, uri)
  if (!isInsideRootResolved(abs, root)) {
    throw new ResourceError('INVALID_URI', uri, `Invalid widget resource path: ${uri}`)
  }
  if (forWrite) {
    try {
      if (lstatSync(abs).isSymbolicLink()) {
        throw new ResourceError(
          'INVALID_URI',
          uri,
          `Symbolic links cannot be modified as widget source files: ${uri}`
        )
      }
    } catch (err) {
      if (err instanceof ResourceError) throw err
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
    }
  }
  return abs
}

function createWidgetResourceProvider(): ResourceProvider {
  const notFound = (uri: string): ResourceError =>
    new ResourceError('NOT_FOUND', uri, `Widget resource not found: ${uri}`)
  const readOnlyError = (uri: string): ResourceError =>
    new ResourceError(
      'READ_ONLY',
      uri,
      `Widget manifest, root and .git cannot be modified through source editing: ${uri}`
    )

  return {
    kind: 'widget',

    describe: async (uri): Promise<ResourceSecurityFacts | null> => {
      if (!uri.target) {
        return {
          kind: 'widget',
          uri: 'shuvix://widget',
          target: '',
          readonly: true,
          owned: false,
          enabled: false,
          displayLabel: 'Widgets'
        }
      }
      const widget = await resolveWidgetResourceTarget(uri.target)
      if (!widget || isWidgetGitRel(uri.relPath)) return null
      const canonicalUri = widgetResourceUri(widget.id, uri.relPath)
      return {
        kind: 'widget',
        uri: canonicalUri,
        target: widget.id,
        ...(uri.relPath ? { relPath: uri.relPath } : {}),
        readonly: isWidgetProtectedRel(uri.relPath),
        // 免询问读/写完全由 widgetDir 派生的 resource ACL 行（vars.aclResourceRead/Write）决定：
        // 不把只读组件授权换算成 enabled/owned，避免悄悄放宽源码读取
        owned: false,
        enabled: false,
        displayLabel: uri.relPath ? `widget ${widget.id} / ${uri.relPath}` : `widget ${widget.id}`
      }
    },

    stat: async (uri): Promise<ResourceStat | null> => {
      if (!uri.target) return { isDirectory: true, size: 0, version: '0', readonly: true }
      const widget = await resolveWidgetResourceTarget(uri.target)
      if (!widget || isWidgetGitRel(uri.relPath)) return null
      const abs = widgetResourceAbs(widget.id, uri.relPath, uri.uri)
      const st = await localStat(abs, isWidgetProtectedRel(uri.relPath))
      if (!st && !uri.relPath) {
        return { isDirectory: true, size: 0, version: '0', readonly: true }
      }
      return st
    },

    readTextLines: async function* (uri) {
      const widget = await resolveWidgetResourceTarget(uri.target)
      if (!widget || isWidgetGitRel(uri.relPath)) throw notFound(uri.uri)
      const abs = widgetResourceAbs(widget.id, uri.relPath, uri.uri)
      yield* localReadTextLines(abs)
    },

    readBytes: async (uri) => {
      const widget = await resolveWidgetResourceTarget(uri.target)
      if (!widget || isWidgetGitRel(uri.relPath)) throw notFound(uri.uri)
      const abs = widgetResourceAbs(widget.id, uri.relPath, uri.uri)
      return await localReadBytes(abs)
    },

    list: async (uri): Promise<ResourceDirEntry[]> => {
      if (!uri.target) {
        const { widgetService } = await loadWidgetServiceMod()
        return widgetService
          .listActive()
          .map((w) => ({ name: w.id, isDirectory: true }))
          .sort((a, b) => a.name.localeCompare(b.name))
      }
      const widget = await resolveWidgetResourceTarget(uri.target)
      if (!widget || isWidgetGitRel(uri.relPath)) throw notFound(uri.uri)
      const abs = widgetResourceAbs(widget.id, uri.relPath, uri.uri)
      try {
        const entries = await readdir(abs, { withFileTypes: true })
        return (
          entries
            .filter((e) => e.name !== '.git')
            // 保留 .gitignore 等点开头的源码文件（只隐藏 .git）
            .map((e) => ({ name: e.name, isDirectory: e.isDirectory() }))
        )
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') throw notFound(uri.uri)
        throw err
      }
    },

    grep: async (uri, opts): Promise<ResourceGrepResult> => {
      const widget = await resolveWidgetResourceTarget(uri.target)
      if (!widget || isWidgetGitRel(uri.relPath)) return { matches: [], truncated: false }
      const root = widgetDirPath(widget.id)
      const abs = widgetResourceAbs(widget.id, uri.relPath, uri.uri)
      const res = await localGrep(root, abs, (rel) => widgetResourceUri(widget.id, rel), opts)
      return {
        ...res,
        matches: res.matches.filter((m) => !m.uri.includes('/.git/'))
      }
    },

    write: async (uri, content): Promise<ResourceWriteReceipt> => {
      if (!uri.target || !uri.relPath || isWidgetProtectedRel(uri.relPath)) {
        throw readOnlyError(uri.uri)
      }
      const widget = await resolveWidgetResourceTarget(uri.target)
      if (!widget) throw notFound(uri.uri)
      const abs = widgetResourceAbs(widget.id, uri.relPath, uri.uri, true)
      const version = await localWriteFile(abs, content)
      return { version }
    },

    move: async (from, to): Promise<void> => {
      if (
        from.kind !== 'widget' ||
        to.kind !== 'widget' ||
        !from.target ||
        from.target !== to.target ||
        !from.relPath ||
        !to.relPath ||
        isWidgetProtectedRel(from.relPath) ||
        isWidgetProtectedRel(to.relPath)
      ) {
        throw new ResourceError(
          'VALIDATION',
          from.uri,
          `Widget source move must stay within the same widget (excluding widget.json and .git).`
        )
      }
      const widget = await resolveWidgetResourceTarget(from.target)
      if (!widget) throw notFound(from.uri)
      const fromAbs = widgetResourceAbs(widget.id, from.relPath, from.uri, true)
      const toAbs = widgetResourceAbs(widget.id, to.relPath, to.uri, true)
      await localMove(fromAbs, toAbs, to.uri)
    },

    delete: async (uri): Promise<void> => {
      if (!uri.target || !uri.relPath || isWidgetProtectedRel(uri.relPath)) {
        throw readOnlyError(uri.uri)
      }
      const widget = await resolveWidgetResourceTarget(uri.target)
      if (!widget) throw notFound(uri.uri)
      const abs = widgetResourceAbs(widget.id, uri.relPath, uri.uri, true)
      await localDelete(abs)
    }
  }
}

// ─── Builtin Skill Provider（随包内置技能：控制面只读、纯 Markdown 文档，无需暴露物理路径） ────

function createBuiltinSkillProvider(): ResourceProvider {
  const notFound = (uri: string): ResourceError =>
    new ResourceError('NOT_FOUND', uri, `Builtin skill resource not found: ${uri}`)

  const skillRootAbs = (dirName: string, relPath: string | undefined, uri: string): string => {
    if (!dirName || dirName.startsWith('.') || dirName.includes(':') || /[/\\]/.test(dirName)) {
      throw new ResourceError('INVALID_URI', uri, `Invalid skill resource path: ${uri}`)
    }
    const abs = safeSubPath(
      getBuiltinSkillsDir(),
      [dirName, ...(relPath ? [relPath] : [])].join('/'),
      uri
    )
    if (!isInsideRootResolved(abs, getBuiltinSkillsDir())) {
      throw new ResourceError('INVALID_URI', uri, `Invalid skill resource path: ${uri}`)
    }
    return abs
  }

  const skillDirExists = async (dirName: string, uri: string): Promise<string> => {
    const dir = skillRootAbs(dirName, undefined, uri)
    const st = await localStat(dir, true)
    if (!st?.isDirectory) throw notFound(uri)
    return dir
  }

  return {
    kind: 'skill',

    describe: async (uri): Promise<ResourceSecurityFacts | null> => {
      if (!uri.target) {
        return {
          kind: 'skill',
          uri: 'shuvix://skill',
          target: '',
          readonly: true,
          owned: false,
          enabled: true,
          displayLabel: 'Builtin skills'
        }
      }
      try {
        await skillDirExists(uri.target, uri.uri)
      } catch {
        return null
      }
      return {
        kind: 'skill',
        uri: skillResourceUri(uri.target, uri.relPath),
        target: uri.target,
        ...(uri.relPath ? { relPath: uri.relPath } : {}),
        readonly: true,
        owned: false,
        enabled: true,
        displayLabel: uri.relPath
          ? `builtin skill ${uri.target} / ${uri.relPath}`
          : `builtin skill ${uri.target}`
      }
    },

    stat: async (uri): Promise<ResourceStat | null> => {
      if (!uri.target) return { isDirectory: true, size: 0, version: '0', readonly: true }
      try {
        const skillDir = skillRootAbs(uri.target, undefined, uri.uri)
        if (!(await localStat(skillDir, true))?.isDirectory) return null
        return await localStat(skillRootAbs(uri.target, uri.relPath, uri.uri), true)
      } catch (err) {
        if (isResourceError(err) && err.code !== 'NOT_FOUND') throw err
        return null
      }
    },

    readTextLines: async function* (uri) {
      await skillDirExists(uri.target, uri.uri)
      yield* localReadTextLines(skillRootAbs(uri.target, uri.relPath, uri.uri))
    },

    readBytes: async (uri) => {
      await skillDirExists(uri.target, uri.uri)
      return await localReadBytes(skillRootAbs(uri.target, uri.relPath, uri.uri))
    },

    resolveLocalPath: async (uri) => {
      if (!uri.target) return null
      try {
        return skillRootAbs(uri.target, uri.relPath, uri.uri)
      } catch {
        return null
      }
    },

    list: async (uri): Promise<ResourceDirEntry[]> => {
      if (!uri.target) {
        return (await localListDir(getBuiltinSkillsDir())).filter((e) => e.isDirectory)
      }
      await skillDirExists(uri.target, uri.uri)
      const abs = skillRootAbs(uri.target, uri.relPath, uri.uri)
      const entries = await localListDir(abs)
      // localListDir 对不存在路径回 []：非根目录需区分不存在（NOT_FOUND）与空目录
      if (entries.length === 0 && uri.relPath && !(await localStat(abs, true))) {
        throw notFound(uri.uri)
      }
      return entries
    },

    grep: async (uri, opts): Promise<ResourceGrepResult> => {
      const rootDir = getBuiltinSkillsDir()
      if (!uri.target) {
        return await localGrep(
          rootDir,
          rootDir,
          (rel) => {
            const slash = rel.indexOf('/')
            return slash > 0
              ? skillResourceUri(rel.slice(0, slash), rel.slice(slash + 1))
              : skillResourceUri(rel)
          },
          opts
        )
      }
      const skillDir = await skillDirExists(uri.target, uri.uri)
      const abs = skillRootAbs(uri.target, uri.relPath, uri.uri)
      if (!(await localStat(abs, true))) return { matches: [], truncated: false }
      return await localGrep(skillDir, abs, (rel) => skillResourceUri(uri.target, rel), opts)
    }
  }
}

/** 幂等注册桌面端全部内部资源 Provider（Knowledge / Artifact / File / Bot / Daily / Tracking / Agent / Policy / Hook / Widget / Skill） */
export function ensureDesktopResourcesRegistered(): void {
  if (wired) return
  wired = true
  resourceRegistry.register(createKnowledgeProvider())
  resourceRegistry.register(createArtifactProvider())
  resourceRegistry.register(createToolResultProvider())
  resourceRegistry.register(createFileLibraryProvider())
  resourceRegistry.register(createBotProvider())
  resourceRegistry.register(createWidgetResourceProvider())
  resourceRegistry.register(createBuiltinSkillProvider())
  resourceRegistry.register(
    createFlatMdFolderProvider('daily', getDefaultDailyDir, 'diary', dailyResourceUri)
  )
  resourceRegistry.register(
    createFlatMdFolderProvider('tracking', getDefaultTrackingDir, 'tracking', trackingResourceUri)
  )
  resourceRegistry.register(
    createRegistryProvider('agent', getDefaultAgentsDir, getBuiltinAgentsDir)
  )
  resourceRegistry.register(
    createRegistryProvider('policy', getDefaultPoliciesDir, getBuiltinPoliciesDir)
  )
  resourceRegistry.register(createRegistryProvider('hook', getDefaultHooksDir, getBuiltinHooksDir))
}

/** 获取指定会话的 ResourceGateway（自动确保默认 Provider 已注册） */
export function getDesktopResourceGateway(sessionId: string): ResourceGateway {
  ensureDesktopResourcesRegistered()
  return resourceRegistry.gatewayFor(sessionId)
}
