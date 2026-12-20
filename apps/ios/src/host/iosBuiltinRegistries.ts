/**
 * iOS 端内置资料库注册表：直接复用 `@shuvix/agent-runtime` 的内置 md 与解析器（单一真源），
 * 通过 Vite `import.meta.glob(..., { query: '?raw' })` 在构建期内联，无需本地文件系统读取。
 */
import {
  BUILTIN_BOT_SEEDS,
  BUILTIN_HOOK_SPECS,
  BUILTIN_POLICY_SPECS,
  buildBuiltinHooks,
  buildBuiltinPolicies,
  buildBuiltinProfiles,
  builtinMdFileNames,
  parseBotDefinitionFile,
  type AgentProfile
} from '@shuvix/agent-runtime'
import {
  isDisableableObjectId,
  parseObjectId,
  type MdObjectKind
} from '@shuvix/chat-protocol/mdMeta'
import type { KnowledgeEntry, KnowledgeMentionEntry } from '@shuvix/chat-protocol/knowledge'
import type { Skill, SkillGroup } from '../../../desktop/src/main/types/skill'

const AGENT_MDS = import.meta.glob<string>(
  '../../../../packages/agent-runtime/src/subagent/builtinAgents/md/*.md',
  { query: '?raw', import: 'default', eager: true }
)

const POLICY_MDS = import.meta.glob<string>(
  '../../../../packages/agent-runtime/src/security/builtinPolicies/md/*.md',
  { query: '?raw', import: 'default', eager: true }
)

const HOOK_MDS = import.meta.glob<string>(
  '../../../../packages/agent-runtime/src/hook/builtinHooks/md/*.md',
  { query: '?raw', import: 'default', eager: true }
)

const MANUAL_MDS = import.meta.glob<string>('../../../desktop/resources/knowledge/shuvix/*/*.md', {
  query: '?raw',
  import: 'default',
  eager: true
})

const SKILL_MDS = import.meta.glob<string>('../../../desktop/resources/skills/*/*/SKILL.md', {
  query: '?raw',
  import: 'default',
  eager: true
})

function makeReader(globMap: Record<string, string>): (fileName: string) => string | null {
  const byName = new Map<string, string>()
  for (const [fullPath, content] of Object.entries(globMap)) {
    const base = fullPath.split('/').pop()
    if (base) byName.set(base, content)
  }
  return (fileName) => byName.get(fileName) ?? null
}

const readAgentMd = makeReader(AGENT_MDS)
const readPolicyMd = makeReader(POLICY_MDS)
const readHookMd = makeReader(HOOK_MDS)

/** 安全引擎与策略注册表共用同一份构建期内联 md，避免“展示的”和“执行的”漂移。 */
export function readIosBuiltinPolicyMd(fileName: string): string | null {
  return readPolicyMd(fileName)
}

function isKnownDisableableBuiltin(objectId: string, kind: MdObjectKind): boolean {
  if (!isDisableableObjectId(objectId)) return false
  const parsed = parseObjectId(objectId)
  if (parsed?.form !== 'builtin' || parsed.kind !== kind) return false
  const specs = kind === 'hook' ? BUILTIN_HOOK_SPECS : BUILTIN_POLICY_SPECS
  return specs.some((spec) => spec.name === parsed.name)
}

export interface IosRegistryMetaReader {
  fillFor?: (objectId: string, kind: MdObjectKind) => Record<string, unknown> | undefined
  isDisabled?: (objectId: string) => boolean
}

export function resolveIosBuiltinAgentProfile(
  name: string,
  language: string,
  meta?: IosRegistryMetaReader
): AgentProfile {
  const profiles = buildBuiltinProfiles({
    language,
    readMd: readAgentMd,
    ...(meta?.fillFor ? { fill: (id) => meta.fillFor!(id, 'agent') } : {})
  })
  return (
    profiles.find((p) => p.name === name) ?? profiles.find((p) => p.name === 'work') ?? profiles[0]!
  )
}

export function listIosBuiltinAgents(
  language: string,
  meta?: IosRegistryMetaReader
): SubAgentInfo[] {
  const profiles = buildBuiltinProfiles({
    language,
    readMd: readAgentMd,
    ...(meta?.fillFor ? { fill: (id) => meta.fillFor!(id, 'agent') } : {})
  })
  return profiles.map((p) => ({
    name: p.name,
    displayName: p.displayName || p.name,
    description: p.description,
    systemPrompt: p.systemPrompt,
    tools: [...p.tools],
    ...(p.model ? { model: p.model } : {}),
    promptBlocks: [...(p.promptBlocks ?? [])],
    source: 'builtin' as const,
    basePath: ''
  }))
}

export function listIosBuiltinPolicies(
  language: string,
  meta?: IosRegistryMetaReader
): PolicyInfo[] {
  const policies = buildBuiltinPolicies({ language, readMd: readPolicyMd })
  return policies.map((p) => {
    const disableable = p.objectId ? isKnownDisableableBuiltin(p.objectId, 'policy') : false
    return {
      name: p.name,
      displayName: p.displayName || p.name,
      description: p.description,
      ...(p.scope ? { scope: p.scope as PolicyInfo['scope'] } : {}),
      ...(p.lets ? { lets: { ...p.lets } } : {}),
      rules: p.rules as unknown as PolicyInfo['rules'],
      body: p.body,
      source: 'builtin' as const,
      basePath: '',
      ...(p.objectId ? { objectId: p.objectId } : {}),
      disableable,
      disabled: disableable && p.objectId ? Boolean(meta?.isDisabled?.(p.objectId)) : false
    }
  })
}

export function getIosBuiltinPolicySource(
  name: string,
  language: string
): { text: string } | { error: string } {
  for (const fileName of builtinMdFileNames(name, language)) {
    const raw = readPolicyMd(fileName)
    if (raw !== null) return { text: raw }
  }
  return { error: `Builtin policy not found: ${name}` }
}

export function listIosBuiltinHooks(language: string, meta?: IosRegistryMetaReader): HookInfo[] {
  const hooks = buildBuiltinHooks({ language, readMd: readHookMd })
  return hooks.map((h) => {
    const disableable = h.objectId ? isKnownDisableableBuiltin(h.objectId, 'hook') : false
    return {
      name: h.name,
      displayName: h.displayName || h.name,
      description: h.description,
      agent: h.agent,
      triggers: h.bindings.map((b) => b.trigger),
      source: 'builtin' as const,
      basePath: '',
      ...(h.objectId ? { objectId: h.objectId } : {}),
      disableable,
      disabled: disableable && h.objectId ? Boolean(meta?.isDisabled?.(h.objectId)) : false
    }
  })
}

export function getIosBuiltinHookSource(
  name: string,
  language: string
): { text: string } | { error: string } {
  for (const fileName of builtinMdFileNames(name, language)) {
    const raw = readHookMd(fileName)
    if (raw !== null) return { text: raw }
  }
  return { error: `Builtin hook not found: ${name}` }
}

export function listIosBuiltinBots(language: string): BotInfo[] {
  const out: BotInfo[] = []
  for (const seed of BUILTIN_BOT_SEEDS) {
    const parsed = parseBotDefinitionFile(seed.render(language), seed.name)
    if (!parsed) continue
    out.push({
      name: parsed.name,
      displayName: parsed.displayName || parsed.name,
      description: parsed.description,
      basePath: '',
      fileName: `${seed.name}.md`
    })
  }
  return out
}

function parseSimpleFrontmatter(raw: string): {
  title?: string
  description?: string
  type?: string
} {
  const m = raw.match(/^---\r?\n([\s\S]*?)\r?\n---/)
  if (!m) return {}
  const out: { title?: string; description?: string; type?: string } = {}
  for (const line of m[1].split(/\r?\n/)) {
    const kv = line.match(/^(title|description|type):\s*(.+)$/)
    if (!kv) continue
    const val = kv[2].trim().replace(/^['"]|['"]$/g, '')
    if (kv[1] === 'title') out.title = val
    else if (kv[1] === 'description') out.description = val
    else if (kv[1] === 'type') out.type = val
  }
  return out
}

export function listIosBuiltinKnowledge(language: string): {
  entries: KnowledgeEntry[]
  root: string
  userRoot: string
  dirs: string[]
  bundleNames: Record<string, string>
  bundleDirs: Record<string, string>
} {
  const short = (language || 'zh').slice(0, 2).toLowerCase()
  const preferredLang = short === 'zh' || short === 'ja' ? short : 'en'
  const byFile = new Map<string, string>()
  for (const [fullPath, content] of Object.entries(MANUAL_MDS)) {
    const m = fullPath.match(/\/shuvix\/(en|ja|zh)\/([^/]+\.md)$/)
    if (!m) continue
    const [, lang, fileName] = m
    if (lang === preferredLang || (lang === 'en' && !byFile.has(fileName))) {
      byFile.set(fileName, content)
    }
  }
  const entries: KnowledgeEntry[] = [...byFile.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([fileName, content]) => {
      const fm = parseSimpleFrontmatter(content)
      return {
        path: `builtin/shuvix/${fileName}`,
        bundle: 'builtin/shuvix',
        type: fm.type || 'guide',
        title: fm.title || fileName.replace(/\.md$/, ''),
        description: fm.description || '',
        status: 'stable',
        tags: [],
        trustTier: 'human-reviewed',
        verifiedCurrent: true,
        stale: false
      }
    })
  return {
    entries,
    root: '',
    userRoot: '',
    dirs: [],
    bundleNames: { 'builtin/shuvix': 'ShuviX' },
    bundleDirs: {}
  }
}

export function listIosKnowledgeMentions(language: string): KnowledgeMentionEntry[] {
  const { entries } = listIosBuiltinKnowledge(language)
  return entries.map((e) => ({
    path: e.path,
    baseName: 'shuvix',
    bundlePath: '/' + e.path.replace(/^builtin\/shuvix\//, ''),
    title: e.title,
    description: e.description,
    bundleLabel: 'ShuviX'
  }))
}

function parseSkillFrontmatter(raw: string): { name?: string; description?: string; body: string } {
  const m = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/)
  if (!m) return { body: raw }
  const out: { name?: string; description?: string; body: string } = { body: m[2] }
  for (const line of m[1].split(/\r?\n/)) {
    const kv = line.match(/^(name|description):\s*(.+)$/)
    if (!kv) continue
    const val = kv[2].trim().replace(/^['"]|['"]$/g, '')
    if (kv[1] === 'name') out.name = val
    else if (kv[1] === 'description') out.description = val
  }
  return out
}

export function listIosBuiltinSkills(language: string): Skill[] {
  const short = (language || 'zh').slice(0, 2).toLowerCase()
  const preferredLang = short === 'zh' || short === 'ja' ? short : 'en'
  const byDir = new Map<string, string>()
  for (const [fullPath, content] of Object.entries(SKILL_MDS)) {
    const m = fullPath.match(/\/skills\/(en|ja|zh)\/([^/]+)\/SKILL\.md$/)
    if (!m) continue
    const [, lang, dirName] = m
    if (lang === preferredLang || (lang === 'en' && !byDir.has(dirName))) {
      byDir.set(dirName, content)
    }
  }
  return [...byDir.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([dirEntry, raw]) => {
      const parsed = parseSkillFrontmatter(raw)
      return {
        name: parsed.name || dirEntry,
        description: parsed.description || '',
        content: parsed.body,
        basePath: `ios-builtin://skill/${dirEntry}`,
        isEnabled: true,
        source: 'builtin' as const,
        dirName: 'builtin'
      }
    })
}

export function listIosBuiltinSkillGroups(language: string): SkillGroup[] {
  const skills = listIosBuiltinSkills(language)
  if (skills.length === 0) return []
  return [
    {
      dirName: 'builtin',
      dirPath: 'ios-builtin://skills',
      isDefault: true,
      isShared: false,
      label: 'ShuviX',
      isEnabled: true,
      skills
    }
  ]
}

export const IOS_BUILTIN_NOTE_PREFIX = 'ios-builtin://'

/** 按 `ios-builtin://<kind>/<id>` 读取只读内置笔记原文，供 `files.read` 与笔记本查看器使用 */
export function readIosBuiltinNote(uri: string, language: string): string | null {
  if (!uri.startsWith(IOS_BUILTIN_NOTE_PREFIX)) return null
  const rest = uri.slice(IOS_BUILTIN_NOTE_PREFIX.length)
  const slash = rest.indexOf('/')
  if (slash === -1) return null
  const kind = rest.slice(0, slash)
  const id = rest.slice(slash + 1)

  if (kind === 'agent') {
    for (const fileName of builtinMdFileNames(id, language)) {
      const raw = readAgentMd(fileName)
      if (raw !== null) return raw
    }
    return null
  }
  if (kind === 'policy') {
    const res = getIosBuiltinPolicySource(id, language)
    return 'text' in res ? res.text : null
  }
  if (kind === 'hook') {
    const res = getIosBuiltinHookSource(id, language)
    return 'text' in res ? res.text : null
  }
  if (kind === 'bot') {
    const cleanName = id.replace(/\.md$/, '')
    const seed = BUILTIN_BOT_SEEDS.find((s) => s.name === cleanName)
    return seed ? seed.render(language) : null
  }
  if (kind === 'skill') {
    const short = (language || 'zh').slice(0, 2).toLowerCase()
    const preferredLang = short === 'zh' || short === 'ja' ? short : 'en'
    let fallback: string | null = null
    for (const [fullPath, content] of Object.entries(SKILL_MDS)) {
      const m = fullPath.match(/\/skills\/(en|ja|zh)\/([^/]+)\/SKILL\.md$/)
      if (!m) continue
      const [, lang, dirName] = m
      const parsed = parseSkillFrontmatter(content)
      if (dirName !== id && parsed.name !== id) continue
      if (lang === preferredLang) return content
      if (lang === 'en') fallback = content
    }
    return fallback
  }
  if (kind === 'knowledge') {
    const fileName = id.replace(/^builtin\/shuvix\//, '')
    const short = (language || 'zh').slice(0, 2).toLowerCase()
    const preferredLang = short === 'zh' || short === 'ja' ? short : 'en'
    let fallback: string | null = null
    for (const [fullPath, content] of Object.entries(MANUAL_MDS)) {
      const m = fullPath.match(/\/shuvix\/(en|ja|zh)\/([^/]+\.md)$/)
      if (!m) continue
      const [, lang, name] = m
      if (name !== fileName) continue
      if (lang === preferredLang) return content
      if (lang === 'en') fallback = content
    }
    return fallback
  }
  return null
}
