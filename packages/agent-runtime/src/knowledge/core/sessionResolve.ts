/**
 * 会话 → 知识库解析（宿主无关，唯一一份）：隐式项目库 / bot 库 / 内置说明书、用户库活回落链、
 * `projectBaseNamed` 跨项目库解析、单库管理员会话（`knowledgeLibrarian`）收窄、`<knowledge_bases>` 简讯。
 *
 * 会话/项目/bot 元数据与目录存在性都经端口注入；不含任何端特定的 DAO 或 fs import。
 */
import { projectContextIdOf } from '@shuvix/chat-protocol/botSession'
import {
  KNOWLEDGE_BOT_BASE,
  KNOWLEDGE_BUILTIN_BASE,
  KNOWLEDGE_PROJECT_BASE,
  type KnowledgeLibrarianBinding
} from '@shuvix/chat-protocol/knowledge'
import { isHiddenProjectId } from '@shuvix/chat-protocol/hiddenProjects'
import type { KnowledgeBaseInfo } from '../knowledgeTool'
import type { KnowledgeGuideBase } from '../knowledgeGuide'
import type { KnowledgeOutline } from '../bundleIndex'
import {
  botBundleId,
  builtinBundleId,
  projectBundleId,
  userBundleId,
  type KnowledgePaths
} from './paths'

export interface SessionBundleTarget {
  bundle: string
  dir: string
  label: string
  readonly?: boolean
  folderDescriptions?: boolean
}

export interface KnowledgeBaseOption {
  name: string
  label: string
}

interface SessionRowForKnowledge {
  projectId?: string | null
  parentId?: string | null
  settings?: {
    knowledgeBases?: string[]
    bot?: string
    workProject?: string
    knowledgeLibrarian?: KnowledgeLibrarianBinding
  }
}

interface ProjectForKnowledge {
  id: string
  name: string
  path?: string
  knowledgeBases?: string[]
}

export interface SessionKnowledgeCatalog {
  session(id: string): SessionRowForKnowledge | undefined
  /** 只读 projectId/settings 的轻量行（不传则回落 `session`） */
  sessionProject?(id: string): SessionRowForKnowledge | undefined
  projectKnowledgeBases?(projectId: string): string[] | undefined
  projectById(id: string): ProjectForKnowledge | undefined
  activeProjects(): ProjectForKnowledge[]
  botKeyOfSession(sessionId: string): string | null
  botDisplayNameOf(key: string): string | undefined
}

export interface SessionKnowledgeResolverDeps {
  paths: KnowledgePaths
  dirExists: (path: string) => boolean
  listUserLibraries: () => string[]
  outline: (bundle: string) => Promise<KnowledgeOutline | null>
  catalog: SessionKnowledgeCatalog
}

const NO_PROJECT =
  'This session does not belong to a project, so it has no "project" knowledge base.'
const NO_BOT = 'This session has no "bot" knowledge base — only a bot\'s own sessions have one.'

const RESERVED_BASE_NAMES: readonly string[] = [
  KNOWLEDGE_PROJECT_BASE,
  KNOWLEDGE_BOT_BASE,
  KNOWLEDGE_BUILTIN_BASE
]

const BUILTIN_GUIDE_LABEL = "ShuviX's own manual (read-only)"

/** 与桌面历史文案保持逐字一致（导出的常量字符串就是模型看到的引导） */
export const KNOWLEDGE_BUILTIN_GUIDE_NOTE =
  "When a task touches ShuviX itself — creating, changing or explaining a bot, agent, security policy, hook or skill — first `read` the spec in `shuvix` with the `knowledge` tool: `/bot-md.md`, `/agent-md.md`, `/policy-md.md`, `/hook-md.md`, `/skills.md` (overview: `/shuvix-files.md`). ShuviX's own files live under `~/.shuvix/`, where every read or write goes through a permission check, so don't list that folder or the home folder to learn the layout, and don't look inside the app package: the manual has the paths, formats and values."

export function createSessionKnowledgeResolver(deps: SessionKnowledgeResolverDeps): {
  enabledTargets: (rootSessionId: string) => { name: string; target: SessionBundleTarget }[]
  resolveBase: (
    rootSessionId: string,
    base: string
  ) => Promise<SessionBundleTarget | { error: string }>
  selectedBaseNames: (rootSessionId: string) => string[]
  sessionBundle: (rootSessionId: string) => SessionBundleTarget | { error: string }
  projectBaseNamed: (
    rootSessionId: string,
    project: string
  ) => SessionBundleTarget | { error: string }
  enabledBaseChoices: (rootSessionId: string) => KnowledgeGuideBase[]
  enabledBaseGuide: (rootSessionId: string) => Promise<KnowledgeGuideBase[]>
  listBases: (rootSessionId: string) => Promise<KnowledgeBaseInfo[]>
  knowledgeBaseOptions: (rootSessionId?: string) => {
    options: KnowledgeBaseOption[]
    selected: string[]
    explicit: boolean
  }
  builtinManualDir: () => string | null
} {
  const { paths } = deps

  const projectContextOf = (row: SessionRowForKnowledge | undefined): string | null =>
    projectContextIdOf(
      row ? { projectId: row.projectId ?? null, settings: row.settings } : undefined
    )

  function rootProject(rootSessionId: string): ProjectForKnowledge | undefined {
    const row = (deps.catalog.sessionProject ?? deps.catalog.session)(rootSessionId)
    const projectId = projectContextOf(row)
    return projectId && !isHiddenProjectId(projectId)
      ? deps.catalog.projectById(projectId)
      : undefined
  }

  function userBaseNames(): string[] {
    return deps.listUserLibraries().filter((name) => !RESERVED_BASE_NAMES.includes(name))
  }

  /** 去空白、去空、去重、剔掉保留名 */
  function sanitize(names: readonly string[]): string[] {
    return [
      ...new Set(names.map((n) => n.trim()).filter((n) => n && !RESERVED_BASE_NAMES.includes(n)))
    ]
  }

  const nfc = (s: string): string => s.normalize('NFC')

  function projectSelection(projectId: string | null | undefined): string[] | null {
    if (!projectId) return null
    const saved = deps.catalog.projectKnowledgeBases
      ? deps.catalog.projectKnowledgeBases(projectId)
      : deps.catalog.projectById(projectId)?.knowledgeBases
    return Array.isArray(saved) ? sanitize(saved) : null
  }

  function builtinTarget(): SessionBundleTarget | null {
    const bundle = builtinBundleId(KNOWLEDGE_BUILTIN_BASE)
    const dir = paths.bundleDir(bundle)
    if (!deps.dirExists(dir)) return null
    return { bundle, dir, label: 'ShuviX reference (read-only)', readonly: true }
  }

  function selectedBaseNames(rootSessionId: string): string[] {
    const row = deps.catalog.session(rootSessionId)
    const own = row?.settings?.knowledgeBases
    if (Array.isArray(own)) return sanitize(own)

    const parent = row?.parentId ? deps.catalog.session(row.parentId) : undefined
    const fromParent = parent?.settings?.knowledgeBases
    if (Array.isArray(fromParent)) return sanitize(fromParent)

    const fromProject = projectSelection(projectContextOf(row) ?? projectContextOf(parent))
    if (fromProject) return fromProject
    return []
  }

  function sessionBundle(rootSessionId: string): SessionBundleTarget | { error: string } {
    const project = rootProject(rootSessionId)
    if (!project) return { error: NO_PROJECT }
    const bundle = projectBundleId(project.id)
    return {
      bundle,
      dir: paths.bundleDir(bundle),
      label: `project "${project.name}"`,
      folderDescriptions: true
    }
  }

  function projectBaseNamed(
    rootSessionId: string,
    project: string
  ): SessionBundleTarget | { error: string } {
    const wanted = project.trim()
    const all = deps.catalog.activeProjects().filter((p) => !isHiddenProjectId(p.id))
    const byId = all.find((p) => p.id === wanted)
    const hits = byId
      ? [byId]
      : all.filter((p) => p.name.trim().toLowerCase() === wanted.toLowerCase())
    if (hits.length === 0) {
      return {
        error: `No project is named "${wanted}" (archived projects are not looked at). Ask the user for the project's exact name.`
      }
    }
    if (hits.length > 1) {
      const listed = hits.map((p) => `${p.id} (folder ${p.path ?? ''})`).join('; ')
      return {
        error: `"${wanted}" names ${hits.length} projects: ${listed}. Pass the id of the one you mean as \`project\`.`
      }
    }
    const [hit] = hits
    if (rootProject(rootSessionId)?.id === hit.id) {
      return {
        error: `"${hit.name}" is this session's own project: its base is "project" — leave \`project\` out.`
      }
    }
    const bundle = projectBundleId(hit.id)
    const dir = paths.bundleDir(bundle)
    if (!deps.dirExists(dir)) {
      return {
        error: `Project "${hit.name}" has no knowledge base yet — nothing was ever recorded in it.`
      }
    }
    return { bundle, dir, label: `project "${hit.name}"` }
  }

  function botTarget(rootSessionId: string): SessionBundleTarget | null {
    const key = deps.catalog.botKeyOfSession(rootSessionId)
    if (!key) return null
    const bundle = botBundleId(key)
    const name = deps.catalog.botDisplayNameOf(key)?.trim()
    return {
      bundle,
      dir: paths.bundleDir(bundle),
      label: name ? `bot "${name}"` : 'bot',
      folderDescriptions: true
    }
  }

  function enabledTargets(rootSessionId: string): { name: string; target: SessionBundleTarget }[] {
    const librarian = deps.catalog.session(rootSessionId)?.settings?.knowledgeLibrarian
    if (librarian) {
      return [
        {
          name: librarian.baseAlias,
          target: {
            bundle: librarian.bundle,
            dir: paths.bundleDir(librarian.bundle),
            label: librarian.label,
            ...(librarian.folderDescriptions ? { folderDescriptions: true } : {})
          }
        }
      ]
    }
    const out: { name: string; target: SessionBundleTarget }[] = []
    const project = sessionBundle(rootSessionId)
    if (!('error' in project)) out.push({ name: KNOWLEDGE_PROJECT_BASE, target: project })
    const bot = botTarget(rootSessionId)
    if (bot) out.push({ name: KNOWLEDGE_BOT_BASE, target: bot })

    const names = userBaseNames()
    for (const wanted of selectedBaseNames(rootSessionId)) {
      const match = names.find((n) => nfc(n) === nfc(wanted))
      if (!match) continue
      const bundle = userBundleId(match)
      out.push({
        name: match,
        target: { bundle, dir: paths.bundleDir(bundle), label: `knowledge base "${match}"` }
      })
    }
    const builtin = builtinTarget()
    if (builtin) out.push({ name: KNOWLEDGE_BUILTIN_BASE, target: builtin })
    return out
  }

  async function resolveBase(
    rootSessionId: string,
    base: string
  ): Promise<SessionBundleTarget | { error: string }> {
    const name = base.trim()
    const enabled = enabledTargets(rootSessionId)
    const hit = enabled.find((e) => nfc(e.name) === nfc(name))
    if (hit) return hit.target
    if (name === KNOWLEDGE_PROJECT_BASE) return { error: NO_PROJECT }
    if (name === KNOWLEDGE_BOT_BASE) return { error: NO_BOT }
    if (enabled.length === 0) {
      return {
        error:
          'No knowledge base is enabled for this session — the user picks which bases a session uses in its settings.'
      }
    }
    const known = enabled.map((e) => `"${e.name}"`).join(', ')
    return { error: `"${name}" is not one of this session's knowledge bases. Enabled: ${known}.` }
  }

  function enabledBaseChoices(rootSessionId: string): KnowledgeGuideBase[] {
    const projectName = rootProject(rootSessionId)?.name ?? ''
    const botKey = deps.catalog.botKeyOfSession(rootSessionId)
    const botName = (botKey ? deps.catalog.botDisplayNameOf(botKey) : undefined)?.trim() ?? ''
    return enabledTargets(rootSessionId).map(({ name, target }) => ({
      name,
      readonly: target.readonly,
      note: name === KNOWLEDGE_BUILTIN_BASE ? KNOWLEDGE_BUILTIN_GUIDE_NOTE : undefined,
      label:
        name === KNOWLEDGE_PROJECT_BASE
          ? projectName
          : name === KNOWLEDGE_BOT_BASE
            ? botName
            : name === KNOWLEDGE_BUILTIN_BASE
              ? BUILTIN_GUIDE_LABEL
              : ''
    }))
  }

  async function enabledBaseGuide(rootSessionId: string): Promise<KnowledgeGuideBase[]> {
    const targets = enabledTargets(rootSessionId)
    const choices = enabledBaseChoices(rootSessionId)
    return Promise.all(
      choices.map(async (choice, i) => {
        const target = targets[i]?.target
        if (!target?.folderDescriptions) return choice
        const outline = await deps.outline(target.bundle).catch(() => null)
        return outline ? { ...choice, outline } : choice
      })
    )
  }

  async function listBases(rootSessionId: string): Promise<KnowledgeBaseInfo[]> {
    return enabledTargets(rootSessionId).map(({ name, target }) => ({
      base: name,
      label: target.label,
      dir: target.dir,
      ...(target.readonly
        ? { note: 'read-only: search and read it; nothing can be submitted here' }
        : {})
    }))
  }

  function knowledgeBaseOptions(rootSessionId?: string): {
    options: KnowledgeBaseOption[]
    selected: string[]
    explicit: boolean
  } {
    const options = userBaseNames().map((name) => ({ name, label: name }))
    if (!rootSessionId) return { options, selected: [], explicit: false }
    const row = deps.catalog.session(rootSessionId)
    const parent = row?.parentId ? deps.catalog.session(row.parentId) : undefined
    const explicit =
      Array.isArray(row?.settings?.knowledgeBases) ||
      Array.isArray(parent?.settings?.knowledgeBases) ||
      !!projectSelection(projectContextOf(row) ?? projectContextOf(parent))
    return { options, selected: selectedBaseNames(rootSessionId), explicit }
  }

  return {
    enabledTargets,
    resolveBase,
    selectedBaseNames,
    sessionBundle,
    projectBaseNamed,
    enabledBaseChoices,
    enabledBaseGuide,
    listBases,
    knowledgeBaseOptions,
    builtinManualDir: () => builtinTarget()?.dir ?? null
  }
}

export type SessionKnowledgeResolver = ReturnType<typeof createSessionKnowledgeResolver>
