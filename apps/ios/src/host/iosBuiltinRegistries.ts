/**
 * iOS 端内置资料库注册表：直接复用 `@shuvix/agent-runtime` 的内置 md 与解析器（单一真源），
 * 通过 Vite `import.meta.glob(..., { query: '?raw' })` 在构建期内联，无需本地文件系统读取。
 */
import {
  BUILTIN_BOT_SEEDS,
  buildBuiltinHooks,
  buildBuiltinPolicies,
  buildBuiltinProfiles,
  builtinMdFileNames,
  parseBotDefinitionFile
} from '@shuvix/agent-runtime'
import type { KnowledgeEntry } from '@shuvix/chat-protocol/knowledge'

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

export function listIosBuiltinAgents(language: string): SubAgentInfo[] {
  const profiles = buildBuiltinProfiles({
    language,
    readMd: readAgentMd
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

export function listIosBuiltinPolicies(language: string): PolicyInfo[] {
  const policies = buildBuiltinPolicies({ language, readMd: readPolicyMd })
  return policies.map((p) => ({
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
    disableable: false,
    disabled: false
  }))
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

export function listIosBuiltinHooks(language: string): HookInfo[] {
  const hooks = buildBuiltinHooks({ language, readMd: readHookMd })
  return hooks.map((h) => ({
    name: h.name,
    displayName: h.displayName || h.name,
    description: h.description,
    agent: h.agent,
    triggers: h.bindings.map((b) => b.trigger),
    source: 'builtin' as const,
    basePath: '',
    ...(h.objectId ? { objectId: h.objectId } : {}),
    disableable: false,
    disabled: false
  }))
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
