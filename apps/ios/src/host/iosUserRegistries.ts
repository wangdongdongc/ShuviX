/**
 * iOS writable user registry store for Agents (`agents/*.md`), Policies (`policies/*.md`),
 * and Hooks (`hooks/*.md`) backed by `iosNativeFs` (`Documents/shuvix/` on native, `localStorage` on preview).
 *
 * Uses the exact same `@shuvix/agent-runtime` parsers and shadowing resolvers as desktop
 * (`parseAgentDefinitionFile` + `resolveShadowing`, `parsePolicyDefinitionFile` + `resolvePolicyFiles`,
 * `parseHookDefinitionFile` + `resolveShadowing`).
 */
import {
  BUILTIN_BOT_SEEDS,
  isKnownDisableableBuiltin,
  parseAgentDefinitionFile,
  parseBotDefinitionFile,
  parseHookDefinitionFile,
  parsePolicyDefinitionFile,
  registryFileBase,
  renderBotContext,
  resolvePolicyFiles,
  resolveShadowing,
  type AgentProfile,
  type HookRegistryEntry,
  type ParsedHookFile,
  type ParsedPolicyFile,
  type SubAgentRegistry,
  type UserPolicyFile
} from '@shuvix/agent-runtime'
import * as nativeFs from './iosNativeFs'
import {
  buildIosBuiltinHooks,
  listIosBuiltinAgents,
  listIosBuiltinBots,
  listIosBuiltinHooks,
  listIosBuiltinPolicies,
  resolveIosBuiltinAgentProfile,
  type IosRegistryMetaReader
} from './iosBuiltinRegistries'

export interface InvalidRegistryEntry {
  fileName: string
  error: string
}

function safeMdFileName(nameOrFile: string): string | null {
  const trimmed = nameOrFile.trim()
  if (!trimmed || trimmed.includes('/') || trimmed.includes('\\') || trimmed.includes('..')) {
    return null
  }
  return trimmed.endsWith('.md') ? trimmed : `${trimmed}.md`
}

export class IosUserRegistries {
  private readonly userAgents = new Map<string, string>()
  private readonly userPolicies = new Map<string, string>()
  private readonly userHooks = new Map<string, string>()
  private readonly userBots = new Map<string, string>()

  async initialize(): Promise<void> {
    await Promise.all([
      this.reloadDir('agents', this.userAgents),
      this.reloadDir('policies', this.userPolicies),
      this.reloadDir('hooks', this.userHooks),
      this.reloadDir('bots', this.userBots)
    ])
  }

  private async reloadDir(dir: string, target: Map<string, string>): Promise<void> {
    target.clear()
    let entries: nativeFs.HostDirEntry[] = []
    try {
      entries = await nativeFs.listHostDir(dir)
    } catch {
      return
    }
    for (const entry of entries) {
      if (entry.isDirectory || !entry.name.endsWith('.md') || entry.name.startsWith('.')) continue
      const content = await nativeFs.readHostText(`${dir}/${entry.name}`)
      if (content !== null) target.set(entry.name, content)
    }
  }

  private mapFor(kind: 'agent' | 'policy' | 'hook' | 'bot'): {
    dir: string
    map: Map<string, string>
  } {
    if (kind === 'agent') return { dir: 'agents', map: this.userAgents }
    if (kind === 'policy') return { dir: 'policies', map: this.userPolicies }
    if (kind === 'bot') return { dir: 'bots', map: this.userBots }
    return { dir: 'hooks', map: this.userHooks }
  }

  readUserFile(kind: 'agent' | 'policy' | 'hook' | 'bot', fileName: string): string | null {
    const safe = safeMdFileName(fileName)
    if (!safe) return null
    return this.mapFor(kind).map.get(safe) ?? null
  }

  async writeUserFile(
    kind: 'agent' | 'policy' | 'hook' | 'bot',
    nameOrFile: string,
    content: string
  ): Promise<{ success: boolean; fileName?: string; error?: string }> {
    const safe = safeMdFileName(nameOrFile)
    if (!safe) return { success: false, error: 'Invalid file name' }
    const { dir, map } = this.mapFor(kind)
    await nativeFs.writeHostText(`${dir}/${safe}`, content)
    map.set(safe, content)
    return { success: true, fileName: safe }
  }

  async deleteUserFile(
    kind: 'agent' | 'policy' | 'hook' | 'bot',
    nameOrFile: string
  ): Promise<{ success: boolean }> {
    const safe = safeMdFileName(nameOrFile)
    if (!safe) return { success: false }
    const { dir, map } = this.mapFor(kind)
    if (!map.has(safe)) return { success: false }
    await nativeFs.removeHostFile(`${dir}/${safe}`)
    map.delete(safe)
    return { success: true }
  }

  // ── Agents ──

  listAgents(language: string, meta?: IosRegistryMetaReader): SubAgentInfo[] {
    const builtins = listIosBuiltinAgents(language, meta)
    const candidates: Array<{
      name: string
      source: 'builtin' | 'user'
      fileName?: string
      value: AgentProfile
    }> = builtins.map((b) => ({
      name: b.name,
      source: 'builtin' as const,
      value: b as unknown as AgentProfile
    }))
    for (const [fileName, content] of this.userAgents) {
      const parsed = parseAgentDefinitionFile(
        content,
        registryFileBase(fileName),
        undefined,
        meta?.fillFor ? { fill: (id: string) => meta.fillFor!(id, 'agent') } : undefined
      )
      if (parsed) {
        candidates.push({
          name: parsed.name,
          source: 'user',
          fileName,
          value: { ...parsed, source: 'user', basePath: `agents/${fileName}` }
        })
      }
    }
    const resolved = resolveShadowing(candidates)
    return resolved.map(({ value: profile, shadowedBy }) => ({
      name: profile.name,
      displayName: profile.displayName || profile.name,
      description: profile.description,
      systemPrompt: profile.systemPrompt,
      tools: [...profile.tools],
      ...(profile.model ? { model: profile.model } : {}),
      promptBlocks: [...(profile.promptBlocks ?? [])],
      source: profile.source,
      basePath: profile.basePath,
      ...(shadowedBy
        ? {
            overridden: true,
            ...(shadowedBy.fileName ? { overriddenBy: shadowedBy.fileName } : {})
          }
        : {})
    }))
  }

  resolveAgentProfile(
    name: string,
    language: string,
    meta?: IosRegistryMetaReader
  ): AgentProfile | null {
    const all = this.listAgents(language, meta)
    const winner = all.find((a) => a.name === name && !a.overridden)
    return (winner as unknown as AgentProfile) ?? null
  }

  listInvalidAgents(meta?: IosRegistryMetaReader): InvalidRegistryEntry[] {
    const invalid: InvalidRegistryEntry[] = []
    for (const [fileName, content] of this.userAgents) {
      const reasons: string[] = []
      const parsed = parseAgentDefinitionFile(
        content,
        registryFileBase(fileName),
        (msg: string) => reasons.push(msg),
        meta?.fillFor ? { fill: (id: string) => meta.fillFor!(id, 'agent') } : undefined
      )
      if (!parsed) invalid.push({ fileName, error: reasons.join('\n') || 'Invalid agent file' })
    }
    return invalid
  }

  // ── Policies ──

  getUserPolicies(): UserPolicyFile[] {
    const valid: UserPolicyFile[] = []
    for (const [fileName, content] of this.userPolicies) {
      const policy = parsePolicyDefinitionFile(content, registryFileBase(fileName))
      if (policy) valid.push({ ...policy, fileName })
    }
    return valid
  }

  listPolicies(language: string, meta?: IosRegistryMetaReader): PolicyInfo[] {
    const builtins = listIosBuiltinPolicies(language, meta)
    const userFiles = this.getUserPolicies()
    const resolved = resolvePolicyFiles(builtins as unknown as ParsedPolicyFile[], userFiles)
    return resolved.map(({ policy, sourceKind, fileName, shadowedBy }) => {
      const disableable = policy.objectId
        ? isKnownDisableableBuiltin(policy.objectId, 'policy')
        : false
      return {
        name: policy.name,
        displayName: policy.displayName || policy.name,
        description: policy.description,
        ...(policy.scope ? { scope: policy.scope as PolicyInfo['scope'] } : {}),
        ...(policy.lets ? { lets: { ...policy.lets } } : {}),
        rules: policy.rules as unknown as PolicyInfo['rules'],
        body: policy.body,
        source: sourceKind,
        basePath: fileName ? `policies/${fileName}` : '',
        ...(policy.objectId ? { objectId: policy.objectId } : {}),
        disableable,
        disabled:
          disableable && policy.objectId ? Boolean(meta?.isDisabled?.(policy.objectId)) : false,
        ...(shadowedBy
          ? {
              overridden: true,
              ...(shadowedBy.fileName ? { overriddenBy: shadowedBy.fileName } : {})
            }
          : {})
      }
    })
  }

  listInvalidPolicies(): InvalidRegistryEntry[] {
    const invalid: InvalidRegistryEntry[] = []
    for (const [fileName, content] of this.userPolicies) {
      const reasons: string[] = []
      const policy = parsePolicyDefinitionFile(content, registryFileBase(fileName), (msg: string) =>
        reasons.push(msg)
      )
      if (!policy) invalid.push({ fileName, error: reasons.join('\n') || 'Invalid policy file' })
    }
    return invalid
  }

  // ── Hooks ──

  listHooks(language: string, meta?: IosRegistryMetaReader): HookInfo[] {
    const builtins = listIosBuiltinHooks(language, meta)
    const candidates: Array<{
      name: string
      source: 'builtin' | 'user'
      fileName?: string
      value: HookInfo
    }> = builtins.map((h) => ({
      name: h.name,
      source: 'builtin' as const,
      value: h
    }))
    for (const [fileName, content] of this.userHooks) {
      const hook = parseHookDefinitionFile(content, registryFileBase(fileName))
      if (hook) {
        const disableable = hook.objectId ? isKnownDisableableBuiltin(hook.objectId, 'hook') : false
        candidates.push({
          name: hook.name,
          source: 'user',
          fileName,
          value: {
            name: hook.name,
            displayName: hook.displayName || hook.name,
            description: hook.description,
            agent: hook.agent,
            triggers: hook.bindings.map((b) => b.trigger),
            source: 'user',
            basePath: `hooks/${fileName}`,
            ...(hook.objectId ? { objectId: hook.objectId } : {}),
            disableable,
            disabled:
              disableable && hook.objectId ? Boolean(meta?.isDisabled?.(hook.objectId)) : false
          }
        })
      }
    }
    const resolved = resolveShadowing(candidates)
    return resolved.map(({ value: hook, shadowedBy }) => ({
      ...hook,
      ...(shadowedBy
        ? {
            overridden: true,
            ...(shadowedBy.fileName ? { overriddenBy: shadowedBy.fileName } : {})
          }
        : {})
    }))
  }

  listInvalidHooks(): InvalidRegistryEntry[] {
    const invalid: InvalidRegistryEntry[] = []
    for (const [fileName, content] of this.userHooks) {
      const reasons: string[] = []
      const hook = parseHookDefinitionFile(content, registryFileBase(fileName), (msg: string) =>
        reasons.push(msg)
      )
      if (!hook) invalid.push({ fileName, error: reasons.join('\n') || 'Invalid hook file' })
    }
    return invalid
  }

  listBots(language: string): {
    bots: BotInfo[]
    shadowed: ShadowedBotInfo[]
    invalid: InvalidBotFile[]
    archived: string[]
  } {
    const builtins = listIosBuiltinBots(language)
    const candidates: Array<{
      name: string
      source: 'builtin' | 'user'
      fileName?: string
      value: BotInfo
    }> = builtins.map((bot) => ({
      name: bot.name,
      source: 'builtin',
      fileName: bot.fileName,
      value: bot
    }))
    const invalid: InvalidBotFile[] = []
    for (const [fileName, content] of this.userBots) {
      const reasons: string[] = []
      const parsed = parseBotDefinitionFile(content, registryFileBase(fileName), (msg: string) =>
        reasons.push(msg)
      )
      if (!parsed) {
        invalid.push({
          fileName,
          error: reasons.join('\n') || 'Invalid bot file'
        })
        continue
      }
      candidates.push({
        name: parsed.name,
        source: 'user',
        fileName,
        value: {
          name: parsed.name,
          displayName: parsed.displayName || parsed.name,
          description: parsed.description,
          basePath: `bots/${fileName}`,
          fileName
        }
      })
    }
    const resolved = resolveShadowing(candidates)
    const bots: BotInfo[] = []
    const shadowed: ShadowedBotInfo[] = []
    for (const item of resolved) {
      if (item.shadowedBy) {
        shadowed.push({
          ...item.value,
          shadowedBy: item.shadowedBy.fileName ?? item.shadowedBy.source
        })
      } else {
        bots.push(item.value)
      }
    }
    return { bots, shadowed, invalid, archived: [] }
  }

  asSubAgentRegistry(language: string): SubAgentRegistry {
    const map = new Map<string, AgentProfile>()
    for (const info of this.listAgents(language)) {
      if (info.overridden) continue
      const profile = this.resolveAgentProfile(info.name, language)
      if (profile) map.set(profile.name, profile)
    }
    return {
      get: (name: string) => map.get(name),
      list: () => [...map.values()]
    }
  }

  listHooksForEngine(language: string, meta?: IosRegistryMetaReader): HookRegistryEntry[] {
    const builtins = buildIosBuiltinHooks(language)
    const candidates: Array<{
      name: string
      source: 'builtin' | 'user'
      fileName?: string
      value: { file: ParsedHookFile; source: 'builtin' | 'user' }
    }> = builtins.map((file) => ({
      name: file.name,
      source: 'builtin',
      value: { file, source: 'builtin' }
    }))
    for (const [fileName, content] of this.userHooks) {
      const parsed = parseHookDefinitionFile(content, registryFileBase(fileName))
      if (!parsed) continue
      candidates.push({
        name: parsed.name,
        source: 'user',
        fileName,
        value: { file: parsed, source: 'user' }
      })
    }
    const resolved = resolveShadowing(candidates)
    const active: HookRegistryEntry[] = []
    for (const item of resolved) {
      if (item.shadowedBy) continue
      const { file, source } = item.value
      if (file.objectId && meta?.isDisabled?.(file.objectId)) continue
      active.push({ file, source })
    }
    return active
  }

  resolveBotContext(botName: string, language: string): string | null {
    for (const [fileName, content] of this.userBots) {
      const parsed = parseBotDefinitionFile(content, registryFileBase(fileName))
      if (parsed && parsed.name === botName) {
        return renderBotContext({
          name: parsed.name,
          displayName: parsed.displayName || parsed.name,
          body: parsed.body,
          file: `bots/${fileName}`
        })
      }
    }
    for (const seed of BUILTIN_BOT_SEEDS) {
      if (seed.name !== botName) continue
      const parsed = parseBotDefinitionFile(seed.render(language), seed.name)
      if (!parsed) continue
      return renderBotContext({
        name: parsed.name,
        displayName: parsed.displayName || parsed.name,
        body: parsed.body,
        file: `bots/${seed.name}.md`
      })
    }
    return null
  }
}
