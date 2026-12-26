/**
 * iOS 端内置资料库原始资产读取器：仅负责通过 Vite `import.meta.glob(..., { query: '?raw' })`
 * 在构建期内联随包 md 资源，不承载任何注册表/分组/裁决业务逻辑（业务全部归 `@shuvix/agent-runtime`
 * 共享的 `AgentRegistryCore` / `PolicyRegistryCore` / `HookRegistryCore` / `BotRegistryCore` / `SkillRegistryCore`）。
 */
import {
  BUILTIN_BOT_SEEDS,
  buildBuiltinProfiles,
  builtinMdFileNames,
  type AgentProfile,
  type BuiltinSkillRawEntry
} from '@shuvix/agent-runtime'
import type { MdObjectKind } from '@shuvix/chat-protocol/mdMeta'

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

export function readIosBuiltinAgentMd(fileName: string): string | null {
  return readAgentMd(fileName)
}

/** 安全引擎与策略注册表共用同一份构建期内联 md，避免“展示的”和“执行的”漂移。 */
export function readIosBuiltinPolicyMd(fileName: string): string | null {
  return readPolicyMd(fileName)
}

export function readIosBuiltinHookMd(fileName: string): string | null {
  return readHookMd(fileName)
}

export function builtinManualRawFiles(): Record<string, string> {
  return MANUAL_MDS
}

export function listIosBuiltinSkillRawEntries(language: string): BuiltinSkillRawEntry[] {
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
    .map(([dirEntry, raw]) => ({
      dirEntry,
      basePath: `${IOS_BUILTIN_NOTE_PREFIX}skill/${dirEntry}`,
      raw
    }))
}

export function readIosBuiltinSkillMd(dirEntry: string, language: string): string | null {
  const hit = listIosBuiltinSkillRawEntries(language).find((e) => e.dirEntry === dirEntry)
  return hit?.raw ?? null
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

export const IOS_BUILTIN_NOTE_PREFIX = 'ios-builtin://'

/**
 * 兼容旧版已落库的 `ios-builtin://<kind>/<id>` 笔记本路径读取（新版统一使用与桌面一致的
 * `projectId` + `fileName` / `<dir>/SKILL.md` 契约）。
 */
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
    for (const fileName of builtinMdFileNames(id, language)) {
      const raw = readPolicyMd(fileName)
      if (raw !== null) return raw
    }
    return null
  }
  if (kind === 'hook') {
    for (const fileName of builtinMdFileNames(id, language)) {
      const raw = readHookMd(fileName)
      if (raw !== null) return raw
    }
    return null
  }
  if (kind === 'bot') {
    const cleanName = id.replace(/\.md$/, '')
    const seed = BUILTIN_BOT_SEEDS.find((s) => s.name === cleanName)
    return seed ? seed.render(language) : null
  }
  if (kind === 'skill') {
    const cleanId = id.replace(/\/SKILL\.md$/i, '')
    return readIosBuiltinSkillMd(cleanId, language)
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
