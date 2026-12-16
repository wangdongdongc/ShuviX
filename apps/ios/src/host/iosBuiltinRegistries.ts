/**
 * iOS 端内置资料库注册表：直接复用 `@shuvix/agent-runtime` 的内置 md 与解析器（单一真源），
 * 通过 Vite `import.meta.glob(..., { query: '?raw' })` 在构建期内联，无需本地文件系统读取。
 */
import {
  buildBuiltinHooks,
  buildBuiltinPolicies,
  buildBuiltinProfiles,
  builtinMdFileNames
} from '@shuvix/agent-runtime'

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
