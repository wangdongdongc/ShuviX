/**
 * `noteRouter` —— 移动端笔记本会话与工作区文件的统一读写路由守卫（8 类隐藏承载项目 + 普通工作区）。
 *
 * 覆盖：
 * 1. 旧版 `ios-builtin://` 只读内置笔记兼容
 * 2. 注册表笔记（agents / policies / hooks / bots，用户可写 + 内置只读）
 * 3. 技能笔记（builtin 只读 + default 用户可写）
 * 4. 跟踪项笔记（`TRACKING_PROJECT_ID`，防抖通知 `tracking.changed`）
 * 5. 日报笔记（`DAILY_PROJECT_ID`，防抖通知 `daily.changed`）
 * 6. 知识库笔记（`KNOWLEDGE_PROJECT_ID` / `KNOWLEDGE_USER_PROJECT_ID` / `KNOWLEDGE_BUILTIN_PROJECT_ID`）
 * 7. 普通工作区与兜底路径（经 `shuvix-execd`，带边界穿越拦截）
 *
 * 纯端口注入，不依赖 Capacitor 原生插件，后续 Android 宿主可直接复用。
 */
import { resolveKnowledgeNoteAbsPath, resolvePosixPath } from '@shuvix/agent-runtime'
import { DAILY_PROJECT_ID } from '@shuvix/chat-protocol/dailyNotes'
import {
  KNOWLEDGE_BUILTIN_PROJECT_ID,
  KNOWLEDGE_PROJECT_ID,
  KNOWLEDGE_USER_PROJECT_ID
} from '@shuvix/chat-protocol/knowledge'
import {
  isReadOnlyRegistryNoteProjectId,
  REGISTRY_NOTE_PROJECT_IDS,
  type RegistryNoteKind
} from '@shuvix/chat-protocol/registryNotes'
import {
  isReadOnlySkillProjectId,
  SKILL_BUILTIN_PROJECT_ID,
  SKILL_DEFAULT_PROJECT_ID,
  skillNotebookPath
} from '@shuvix/chat-protocol/skillNotes'
import { TRACKING_PROJECT_ID, isTrackingFileName } from '@shuvix/chat-protocol/trackingNotes'
import type { Session } from '@shuvix/app-storage'
import type { ExecClient } from '@shuvix/exec-client'
import type { IosKnowledgeRuntime } from '../iosKnowledgeRuntime'
import type { IosUserRegistries } from '../iosUserRegistries'
import {
  IOS_BUILTIN_NOTE_PREFIX,
  readIosBuiltinAgentMd,
  readIosBuiltinHookMd,
  readIosBuiltinNote,
  readIosBuiltinPolicyMd,
  readIosBuiltinSkillMd
} from '../iosBuiltinRegistries'
import { decodeUtf8, encodeUtf8 } from './types'

export interface ResolvedRegistryNote {
  kind: 'agent' | 'policy' | 'hook' | 'bot'
  builtin: boolean
  fileName: string
  relPath: string
  legacyUri?: string
}

export interface NoteRouterDeps {
  getLanguage: () => string
  getSession: (sessionId: string) => Session | undefined
  userRegistries: () => IosUserRegistries
  getKnowledgeRuntime: () => IosKnowledgeRuntime | undefined
  ensureKnowledgeRuntime: () => Promise<IosKnowledgeRuntime>
  getHostExecClient: () => Promise<ExecClient>
  getShuvixPath: () => string
  getProjectsPath: () => string
  workspaceDirForSession: (sessionId: string) => string
  mapGuestPathToHost: (sessionId: string, path: string) => string
  notifyRegistryNoteWritten: (kind: 'agent' | 'policy' | 'hook' | 'tracking' | 'daily') => void
  flushBotRenames: () => Promise<void>
}

export function resolveSafeSkillNoteRelPath(
  sessionNotebookPath: string | undefined,
  requestedPath: string
): string | null {
  if (requestedPath.includes('\\')) return null
  const cleanRel = requestedPath.replace(/^\/+/, '')
  const segments = cleanRel.split('/')
  if (
    segments.length < 2 ||
    segments.some((seg) => !seg || seg === '.' || seg === '..' || seg.startsWith('.'))
  ) {
    return null
  }
  const ownDir = sessionNotebookPath?.split('/')[0]
  if (!ownDir || segments[0] !== ownDir) return null
  return segments.join('/')
}

const REGISTRY_PROJECT_ID_SET: ReadonlySet<string> = new Set(
  Object.values(REGISTRY_NOTE_PROJECT_IDS)
)

export function resolveRegistryNoteForSession(
  session: Session | undefined
): ResolvedRegistryNote | null {
  const notePath = session?.settings?.notebookPath
  if (!session || typeof notePath !== 'string' || !notePath) return null

  if (notePath.startsWith(IOS_BUILTIN_NOTE_PREFIX)) {
    const rest = notePath.slice(IOS_BUILTIN_NOTE_PREFIX.length)
    const slash = rest.indexOf('/')
    if (slash < 0) return null
    const rawKind = rest.slice(0, slash)
    if (rawKind !== 'agent' && rawKind !== 'policy' && rawKind !== 'hook' && rawKind !== 'bot') {
      return null
    }
    const fileName = rest.slice(slash + 1)
    if (
      !fileName ||
      /[/\\]/.test(fileName) ||
      fileName.startsWith('.') ||
      fileName.includes('..')
    ) {
      return null
    }
    return {
      kind: rawKind,
      builtin: true,
      fileName,
      relPath: '',
      legacyUri: notePath
    }
  }

  const pid = session.projectId
  if (!pid) return null
  const noteKind = (Object.keys(REGISTRY_NOTE_PROJECT_IDS) as RegistryNoteKind[]).find(
    (k) => REGISTRY_NOTE_PROJECT_IDS[k] === pid
  )
  if (!noteKind) return null
  if (!/^[^/\\]+\.md$/i.test(notePath) || notePath.startsWith('.')) return null
  const kind: 'agent' | 'policy' | 'hook' | 'bot' =
    noteKind === 'agent' || noteKind === 'agentBuiltin'
      ? 'agent'
      : noteKind === 'policy' || noteKind === 'policyBuiltin'
        ? 'policy'
        : noteKind === 'hook' || noteKind === 'hookBuiltin'
          ? 'hook'
          : 'bot'
  const builtin = noteKind.endsWith('Builtin')
  const dir =
    kind === 'agent'
      ? 'agents'
      : kind === 'policy'
        ? 'policies'
        : kind === 'hook'
          ? 'hooks'
          : 'bots'
  return {
    kind,
    builtin,
    fileName: notePath,
    relPath: builtin ? '' : `${dir}/${notePath}`
  }
}

export function readRegistryNoteText(
  userRegistries: IosUserRegistries,
  note: ResolvedRegistryNote,
  lang: string
): string | null {
  if (note.legacyUri) return readIosBuiltinNote(note.legacyUri, lang)
  if (!note.builtin) return userRegistries.fs.readText(note.relPath)
  if (note.kind === 'agent') return readIosBuiltinAgentMd(note.fileName)
  if (note.kind === 'policy') return readIosBuiltinPolicyMd(note.fileName)
  if (note.kind === 'hook') return readIosBuiltinHookMd(note.fileName)
  return null
}

function textResult(path: string, content: string, ext = 'md', size = content.length) {
  return {
    kind: 'text' as const,
    path,
    content,
    size,
    lines: content.split('\n').length,
    ext
  }
}

export async function readMobileFile(
  deps: NoteRouterDeps,
  params: { sessionId?: string; path: string }
) {
  const lang = deps.getLanguage()
  if (params.path.startsWith(IOS_BUILTIN_NOTE_PREFIX)) {
    const content = readIosBuiltinNote(params.path, lang)
    if (content === null) {
      return { kind: 'error' as const, path: params.path, message: 'Builtin note not found' }
    }
    return textResult(params.path, content)
  }

  const registries = deps.userRegistries()
  if (params.sessionId) {
    const session = deps.getSession(params.sessionId)
    const pid = session?.projectId
    const regNote = resolveRegistryNoteForSession(session)
    if (regNote) {
      if (
        !params.path ||
        (params.path !== regNote.fileName && (!regNote.relPath || params.path !== regNote.relPath))
      ) {
        return {
          kind: 'error' as const,
          path: params.path,
          message: 'Path does not match registry note'
        }
      }
      const content = readRegistryNoteText(registries, regNote, lang)
      if (content === null) {
        return { kind: 'error' as const, path: params.path, message: 'Registry note not found' }
      }
      return textResult(params.path, content)
    }
    if (pid && REGISTRY_PROJECT_ID_SET.has(pid)) {
      return { kind: 'error' as const, path: params.path, message: 'Invalid registry note' }
    }

    if (pid === SKILL_BUILTIN_PROJECT_ID) {
      const safeRel = resolveSafeSkillNoteRelPath(session?.settings?.notebookPath, params.path)
      const dirEntry = safeRel?.split('/')[0] ?? ''
      if (!safeRel || safeRel !== skillNotebookPath(dirEntry)) {
        return { kind: 'error' as const, path: params.path, message: 'Invalid builtin skill path' }
      }
      const content = readIosBuiltinSkillMd(dirEntry, lang)
      if (content === null) {
        return { kind: 'error' as const, path: params.path, message: 'Builtin skill not found' }
      }
      return textResult(params.path, content)
    }

    if (pid === TRACKING_PROJECT_ID) {
      const expected = session?.settings?.notebookPath
      if (!expected || !isTrackingFileName(expected) || params.path !== expected) {
        return { kind: 'error' as const, path: params.path, message: 'Invalid tracking note path' }
      }
      const content = registries.fs.readText(`tracking/${expected}`)
      if (content === null) {
        return { kind: 'error' as const, path: params.path, message: 'Tracking note not found' }
      }
      return textResult(params.path, content)
    }

    if (pid === DAILY_PROJECT_ID) {
      const expected = session?.settings?.notebookPath
      if (!expected || !/^\d{4}-\d{2}-\d{2}\.md$/i.test(expected) || params.path !== expected) {
        return { kind: 'error' as const, path: params.path, message: 'Invalid daily report path' }
      }
      const content = registries.fs.readText(`daily/${expected}`)
      if (content === null) {
        return { kind: 'error' as const, path: params.path, message: 'Daily report not found' }
      }
      return textResult(params.path, content)
    }

    if (
      pid === KNOWLEDGE_PROJECT_ID ||
      pid === KNOWLEDGE_USER_PROJECT_ID ||
      pid === KNOWLEDGE_BUILTIN_PROJECT_ID
    ) {
      const rt = await deps.ensureKnowledgeRuntime()
      const resolved = resolveKnowledgeNoteAbsPath(
        rt.core.paths,
        pid,
        session?.settings?.notebookPath,
        params.path
      )
      if (!resolved) {
        return { kind: 'error' as const, path: params.path, message: 'Invalid knowledge note path' }
      }
      try {
        const client = await deps.getHostExecClient()
        const r = await client.readBytes(resolved.absPath, 0, 4 * 1024 * 1024)
        const content = decodeUtf8(r.data)
        const dot = resolved.absPath.lastIndexOf('.')
        return textResult(
          resolved.absPath,
          content,
          dot === -1 ? 'md' : resolved.absPath.slice(dot + 1),
          r.data.byteLength
        )
      } catch (err) {
        if (pid === KNOWLEDGE_BUILTIN_PROJECT_ID) {
          const fallback = readIosBuiltinNote(
            `${IOS_BUILTIN_NOTE_PREFIX}knowledge/${resolved.rel}`,
            lang
          )
          if (fallback !== null) return textResult(params.path, fallback)
        }
        return {
          kind: 'error' as const,
          path: params.path,
          message: err instanceof Error ? err.message : String(err)
        }
      }
    }

    if (pid === SKILL_DEFAULT_PROJECT_ID) {
      const safeRel = resolveSafeSkillNoteRelPath(session?.settings?.notebookPath, params.path)
      if (!safeRel) {
        return { kind: 'error' as const, path: params.path, message: 'Invalid skill path' }
      }
      const content = registries.fs.readText(`skills/${safeRel}`)
      if (content === null) {
        return { kind: 'error' as const, path: params.path, message: 'Skill file not found' }
      }
      return textResult(params.path, content, safeRel.split('.').pop() ?? 'md')
    }
  }

  const kbRuntime = deps.getKnowledgeRuntime()
  if (
    params.path.startsWith('knowledge/') ||
    params.path.startsWith('projects/') ||
    params.path.startsWith('bots/') ||
    (kbRuntime && params.path.startsWith(kbRuntime.hostBaseAbs + '/'))
  ) {
    try {
      const baseAbs = (kbRuntime?.hostBaseAbs || deps.getShuvixPath() || '/host-shuvix').replace(
        /\/+$/,
        ''
      )
      const abs = resolvePosixPath(baseAbs, params.path)
      if (!abs.startsWith(`${baseAbs}/`)) {
        return { kind: 'error' as const, path: params.path, message: 'Invalid knowledge path' }
      }
      const client = await deps.getHostExecClient()
      const r = await client.readBytes(abs, 0, 4 * 1024 * 1024)
      const content = decodeUtf8(r.data)
      const dot = abs.lastIndexOf('.')
      return textResult(abs, content, dot === -1 ? '' : abs.slice(dot + 1), r.data.byteLength)
    } catch (err) {
      return {
        kind: 'error' as const,
        path: params.path,
        message: err instanceof Error ? err.message : String(err)
      }
    }
  }

  try {
    const root = params?.sessionId
      ? deps.workspaceDirForSession(params.sessionId)
      : deps.getProjectsPath()
    const mapped = params?.sessionId
      ? deps.mapGuestPathToHost(params.sessionId, params.path)
      : params.path
    const target = resolvePosixPath(root, mapped)
    const client = await deps.getHostExecClient()
    const r = await client.readBytes(target, 0, 512 * 1024)
    const content = decodeUtf8(r.data)
    const dot = target.lastIndexOf('.')
    return textResult(target, content, dot === -1 ? '' : target.slice(dot + 1), r.data.byteLength)
  } catch (err) {
    return {
      kind: 'error' as const,
      path: params.path,
      message: err instanceof Error ? err.message : String(err)
    }
  }
}

export async function writeMobileFile(
  deps: NoteRouterDeps,
  params: { sessionId?: string; path: string; content: string }
): Promise<{ ok: true } | { ok: false; error: string }> {
  if (params.path.startsWith(IOS_BUILTIN_NOTE_PREFIX)) {
    return { ok: false, error: 'Built-in notes are read-only' }
  }
  const session = params.sessionId ? deps.getSession(params.sessionId) : undefined
  const pid = session?.projectId
  if (
    isReadOnlyRegistryNoteProjectId(pid) ||
    isReadOnlySkillProjectId(pid) ||
    pid === KNOWLEDGE_BUILTIN_PROJECT_ID
  ) {
    return { ok: false, error: 'Built-in notes are read-only' }
  }

  const registries = deps.userRegistries()
  if (params.sessionId) {
    const regNote = resolveRegistryNoteForSession(session)
    if (regNote) {
      if (regNote.builtin) {
        return { ok: false, error: 'Built-in notes are read-only' }
      }
      if (
        !params.path ||
        (params.path !== regNote.fileName && (!regNote.relPath || params.path !== regNote.relPath))
      ) {
        return { ok: false, error: 'Path does not match registry note' }
      }
      try {
        if (regNote.kind === 'bot') {
          registries.bots.noteWriting(regNote.relPath)
          registries.fs.writeText(regNote.relPath, params.content, { atomic: true })
          await registries.flush()
          registries.bots.noteWritten()
          await deps.flushBotRenames()
        } else {
          registries.fs.writeText(regNote.relPath, params.content)
          await registries.flush()
          if (regNote.kind === 'policy') registries.policies.invalidate()
          if (regNote.kind === 'hook') registries.hooks.invalidateScan()
          deps.notifyRegistryNoteWritten(regNote.kind)
        }
        return { ok: true }
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) }
      }
    }
    if (pid && REGISTRY_PROJECT_ID_SET.has(pid)) {
      return { ok: false, error: 'Invalid registry note' }
    }

    if (pid === TRACKING_PROJECT_ID) {
      const expected = session?.settings?.notebookPath
      if (!expected || !isTrackingFileName(expected) || params.path !== expected) {
        return { ok: false, error: 'Path does not match tracking note' }
      }
      try {
        registries.fs.writeText(`tracking/${expected}`, params.content, { atomic: true })
        await registries.flush()
        deps.notifyRegistryNoteWritten('tracking')
        return { ok: true }
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) }
      }
    }

    if (pid === DAILY_PROJECT_ID) {
      const expected = session?.settings?.notebookPath
      if (!expected || !/^\d{4}-\d{2}-\d{2}\.md$/i.test(expected) || params.path !== expected) {
        return { ok: false, error: 'Path does not match daily report' }
      }
      try {
        registries.fs.writeText(`daily/${expected}`, params.content, { atomic: true })
        await registries.flush()
        deps.notifyRegistryNoteWritten('daily')
        return { ok: true }
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) }
      }
    }

    if (pid === KNOWLEDGE_PROJECT_ID || pid === KNOWLEDGE_USER_PROJECT_ID) {
      const rt = await deps.ensureKnowledgeRuntime()
      const resolved = resolveKnowledgeNoteAbsPath(
        rt.core.paths,
        pid,
        session?.settings?.notebookPath,
        params.path
      )
      if (!resolved) {
        return { ok: false, error: 'Path does not match knowledge note' }
      }
      try {
        const client = await deps.getHostExecClient()
        await client.writeBytes(resolved.absPath, encodeUtf8(params.content), { createDirs: true })
        rt.core.notifyKnowledgeFileChanged(resolved.absPath, { kind: 'write' })
        return { ok: true }
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) }
      }
    }

    if (pid === SKILL_DEFAULT_PROJECT_ID) {
      const safeRel = resolveSafeSkillNoteRelPath(session?.settings?.notebookPath, params.path)
      if (!safeRel) {
        return { ok: false, error: 'Invalid skill file path' }
      }
      const full = `skills/${safeRel}`
      try {
        registries.fs.writeText(full, params.content)
        await registries.flush()
        registries.skills.noteFileWritten(full)
        return { ok: true }
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) }
      }
    }
  }

  try {
    let target: string
    const kbRuntime = deps.getKnowledgeRuntime()
    if (
      params.path.startsWith('knowledge/') ||
      params.path.startsWith('projects/') ||
      params.path.startsWith('bots/') ||
      (kbRuntime && params.path.startsWith(kbRuntime.hostBaseAbs + '/'))
    ) {
      const baseAbs = (kbRuntime?.hostBaseAbs || deps.getShuvixPath() || '/host-shuvix').replace(
        /\/+$/,
        ''
      )
      target = resolvePosixPath(baseAbs, params.path)
      if (!target.startsWith(`${baseAbs}/`)) {
        return { ok: false, error: 'Invalid knowledge path' }
      }
    } else {
      const root = params?.sessionId
        ? deps.workspaceDirForSession(params.sessionId)
        : deps.getProjectsPath()
      const mapped = params?.sessionId
        ? deps.mapGuestPathToHost(params.sessionId, params.path)
        : params.path
      target = resolvePosixPath(root, mapped)
    }
    const client = await deps.getHostExecClient()
    await client.writeBytes(target, encodeUtf8(params.content))
    return { ok: true }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
}
