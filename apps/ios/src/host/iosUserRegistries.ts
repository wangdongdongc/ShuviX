/**
 * iOS 注册表与技能统一宿主适配 —— 100% 复用 `@shuvix/agent-runtime` 的五大共享核心
 * （`AgentRegistryCore` / `PolicyRegistryCore` / `HookRegistryCore` / `BotRegistryCore` / `SkillRegistryCore`），
 * 仅提供基于 `iosNativeFs`（原生 `Documents/shuvix/`、预览 `localStorage`）的同步快照 + 写穿持久化端口。
 */
import {
  AgentRegistryCore,
  ArtifactStoreCore,
  BotRegistryCore,
  DailyNotesCore,
  HookRegistryCore,
  PolicyRegistryCore,
  SkillRegistryCore,
  TrackingCore,
  createMemoryRegistryFs,
  renderBotContext,
  type AgentProfile,
  type BuiltinBotTrustStore,
  type HookRegistryEntry,
  type MemoryRegistryFs,
  type SubAgentRegistry,
  type UserPolicyFile
} from '@shuvix/agent-runtime'
import type { AppEvent } from '@shuvix/chat-protocol/appEvents'
import { KNOWLEDGE_BOTS_DIR } from '@shuvix/chat-protocol/knowledge'
import * as nativeFs from './iosNativeFs'
import {
  IOS_BUILTIN_NOTE_PREFIX,
  listIosBuiltinSkillRawEntries,
  readIosBuiltinAgentMd,
  readIosBuiltinHookMd,
  readIosBuiltinPolicyMd,
  type IosRegistryMetaReader
} from './iosBuiltinRegistries'

export interface InvalidRegistryEntry {
  fileName: string
  error: string
}

export interface IosUserRegistriesDeps {
  getLanguage?: () => string
  t?: (key: string) => string
  meta?: IosRegistryMetaReader
  trustStore?: BuiltinBotTrustStore
  onBotRename?: (oldName: string, newName: string) => void
  listBoundBotNames?: () => string[]
  deleteTrackingNoteSession?: (fileName: string) => Promise<string | null>
  deleteDailyNoteSession?: (fileName: string) => Promise<string | null>
  emitAppEvent?: (event: AppEvent) => void
  logger?: {
    info?: (msg: string) => void
    warn?: (msg: string, err?: unknown) => void
  }
}

export class IosUserRegistries {
  readonly fs: MemoryRegistryFs
  readonly agents: AgentRegistryCore
  readonly policies: PolicyRegistryCore
  readonly hooks: HookRegistryCore
  readonly bots: BotRegistryCore
  readonly skills: SkillRegistryCore
  readonly tracking: TrackingCore
  readonly daily: DailyNotesCore
  readonly artifacts: ArtifactStoreCore

  private flushChain: Promise<void> = Promise.resolve()
  private currentLanguage: () => string
  private currentMeta: IosRegistryMetaReader | undefined
  private readonly trustMap = new Map<string, string>()
  private readonly usesOwnTrustFile: boolean

  constructor(deps: IosUserRegistriesDeps = {}) {
    this.currentLanguage = deps.getLanguage ?? (() => 'zh')
    this.currentMeta = deps.meta
    this.usesOwnTrustFile = !deps.trustStore

    const enqueue = (op: () => Promise<void>): void => {
      this.flushChain = this.flushChain.then(op, op).catch((err) => {
        deps.logger?.warn?.('iOS registry persistence op failed:', err)
      })
    }

    this.fs = createMemoryRegistryFs(undefined, {
      onWrite: (path, content) => enqueue(() => nativeFs.writeHostText(path, content)),
      onDelete: (path) => enqueue(() => nativeFs.removeHostFile(path)),
      onMove: (src, dest) => {
        const content = this.fs.readText(dest)
        enqueue(async () => {
          if (content !== null) await nativeFs.writeHostText(dest, content)
          await nativeFs.removeHostFile(src)
        })
      },
      onRmDir: (dir) => enqueue(() => this.removeNativeSubtree(dir))
    })

    const emit = deps.emitAppEvent

    this.agents = new AgentRegistryCore({
      fs: this.fs,
      getUserDir: () => 'agents',
      getLanguage: () => this.currentLanguage(),
      readBuiltinMd: readIosBuiltinAgentMd,
      builtinMdPath: (fileName) => `${IOS_BUILTIN_NOTE_PREFIX}agent/${fileName}`,
      getMetaFill: () => {
        const meta = this.currentMeta
        return meta?.fillFor ? (id) => meta.fillFor!(id, 'agent') : null
      },
      onChanged: () => emit?.({ type: 'agent.changed' }),
      logger: deps.logger
    })

    this.policies = new PolicyRegistryCore({
      fs: this.fs,
      getUserDir: () => 'policies',
      getLanguage: () => this.currentLanguage(),
      readBuiltinPolicyMd: readIosBuiltinPolicyMd,
      builtinMdPath: (fileName) => `${IOS_BUILTIN_NOTE_PREFIX}policy/${fileName}`,
      isDisabledByObjectId: (id) => Boolean(this.currentMeta?.isDisabled?.(id)),
      onChanged: () => emit?.({ type: 'policy.changed' }),
      logger: deps.logger
    })

    this.hooks = new HookRegistryCore({
      fs: this.fs,
      getUserDir: () => 'hooks',
      getLanguage: () => this.currentLanguage(),
      readBuiltinHookMd: readIosBuiltinHookMd,
      builtinMdPath: (fileName) => `${IOS_BUILTIN_NOTE_PREFIX}hook/${fileName}`,
      isDisabledByObjectId: (id) => Boolean(this.currentMeta?.isDisabled?.(id)),
      onChanged: () => emit?.({ type: 'hook.changed' }),
      logger: deps.logger
    })

    this.bots = new BotRegistryCore({
      fs: this.fs,
      getUserDir: () => 'bots',
      onRename: deps.onBotRename,
      listBoundBotNames: deps.listBoundBotNames,
      onChanged: () => emit?.({ type: 'bot.changed' }),
      logger: deps.logger
    })
    if (deps.trustStore) {
      this.bots.setBuiltinTrustStore(deps.trustStore)
    } else {
      this.bots.setBuiltinTrustStore({
        get: (key) => this.trustMap.get(key),
        set: (key, value) => {
          this.trustMap.set(key, value)
          const serialized = JSON.stringify(Object.fromEntries(this.trustMap))
          enqueue(() => nativeFs.writeHostText('ios-bot-trust.json', serialized))
        }
      })
    }

    this.skills = new SkillRegistryCore({
      fs: this.fs,
      getDefaultSkillsDir: () => 'skills',
      getBuiltinSkillsDir: () => `${IOS_BUILTIN_NOTE_PREFIX}skills`,
      listBuiltinRawSkills: () => listIosBuiltinSkillRawEntries(this.currentLanguage()),
      t: deps.t ?? ((key) => key),
      onChanged: () => emit?.({ type: 'skill.changed' }),
      logger: deps.logger
    })

    this.tracking = new TrackingCore({
      fs: this.fs,
      getTrackingDir: () => 'tracking',
      deleteNoteSession: (fileName) =>
        deps.deleteTrackingNoteSession
          ? deps.deleteTrackingNoteSession(fileName)
          : Promise.resolve(null),
      flush: () => this.flush(),
      onChanged: () => emit?.({ type: 'tracking.changed' })
    })

    this.daily = new DailyNotesCore({
      fs: this.fs,
      getDailyDir: () => 'daily',
      doneHeading: () => (deps.t ? deps.t('daily.template.done') : 'Done'),
      deleteNoteSession: (fileName) =>
        deps.deleteDailyNoteSession ? deps.deleteDailyNoteSession(fileName) : Promise.resolve(null),
      flush: () => this.flush(),
      onChanged: () => emit?.({ type: 'daily.changed' })
    })

    this.artifacts = new ArtifactStoreCore({
      fs: this.fs,
      getSessionDir: (sessionId) => `artifacts/${sessionId}`
    })
  }

  /** 等待所有待落盘的异步原生文件系统写入完成 */
  async flush(): Promise<void> {
    await this.flushChain
  }

  /** 启动时把原生 `Documents/shuvix/{agents,policies,hooks,bots,skills}` 装载到同步内存快照 */
  async initialize(): Promise<void> {
    if (this.usesOwnTrustFile) {
      this.trustMap.clear()
      try {
        const raw = await nativeFs.readHostText('ios-bot-trust.json')
        if (raw) {
          const parsed = JSON.parse(raw) as Record<string, unknown>
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            for (const [k, v] of Object.entries(parsed)) {
              if (typeof v === 'string') this.trustMap.set(k, v)
            }
          }
        }
      } catch {
        // ignore corrupt trust file — fail closed
      }
    }
    await Promise.all([
      this.reloadSubtree('agents', 1),
      this.reloadSubtree('policies', 1),
      this.reloadSubtree('hooks', 1),
      this.reloadSubtree('bots', 2),
      this.reloadSubtree('skills', 2),
      this.reloadSubtree('tracking', 1),
      this.reloadSubtree('daily', 1),
      this.reloadSubtree('artifacts', 2, { allowAllExtensions: true })
    ])
    this.policies.invalidate()
    this.hooks.invalidateScan()
  }

  private async reloadSubtree(
    rootDir: string,
    maxDepth: number,
    opts?: { allowAllExtensions?: boolean }
  ): Promise<void> {
    const loaded = new Map<string, string>()
    const walk = async (relDir: string, depth: number): Promise<void> => {
      let entries: nativeFs.HostDirEntry[] = []
      try {
        entries = await nativeFs.listHostDir(relDir)
      } catch {
        return
      }
      for (const entry of entries) {
        const full = `${relDir}/${entry.name}`
        if (entry.isDirectory) {
          if (depth < maxDepth) {
            await walk(full, depth + 1)
          }
          continue
        }
        const keep = opts?.allowAllExtensions
          ? !entry.name.startsWith('.')
          : /\.md$/i.test(entry.name) ||
            entry.name === '.config.json' ||
            entry.name === '.builtin-seeded'
        if (!keep) continue
        const content = await nativeFs.readHostText(full)
        if (content !== null) {
          const rel = full.slice(rootDir.length + 1)
          loaded.set(rel, content)
        }
      }
    }
    await walk(rootDir, 1)
    this.fs.replaceSubtree(rootDir, loaded)
  }

  private async removeNativeSubtree(dir: string): Promise<void> {
    let entries: nativeFs.HostDirEntry[] = []
    try {
      entries = await nativeFs.listHostDir(dir)
    } catch {
      return
    }
    for (const entry of entries) {
      const full = `${dir}/${entry.name}`
      if (entry.isDirectory) {
        await this.removeNativeSubtree(full)
      } else {
        await nativeFs.removeHostFile(full)
      }
    }
    await nativeFs.removeHostFile(dir).catch(() => undefined)
  }

  private withOverride<T>(
    language: string | undefined,
    meta: IosRegistryMetaReader | undefined,
    fn: () => T
  ): T {
    const prevLang = this.currentLanguage
    const prevMeta = this.currentMeta
    if (language !== undefined) this.currentLanguage = () => language
    if (meta !== undefined) this.currentMeta = meta
    try {
      return fn()
    } finally {
      this.currentLanguage = prevLang
      this.currentMeta = prevMeta
    }
  }

  // ── 便捷门面（全部委托共享核心，零独立逻辑） ──

  listAgents(language?: string, meta?: IosRegistryMetaReader): SubAgentInfo[] {
    return this.withOverride(language, meta, () =>
      this.agents.listForSettings().map((profile) => ({
        name: profile.name,
        displayName: profile.displayName || profile.name,
        description: profile.description,
        systemPrompt: profile.systemPrompt,
        tools: [...profile.tools],
        ...(profile.model ? { model: profile.model } : {}),
        promptBlocks: [...(profile.promptBlocks ?? [])],
        source: profile.source,
        basePath: profile.basePath,
        ...(profile.overridden ? { overridden: true } : {}),
        ...(profile.overriddenBy ? { overriddenBy: profile.overriddenBy } : {})
      }))
    )
  }

  resolveAgentProfile(
    name: string,
    language?: string,
    meta?: IosRegistryMetaReader
  ): AgentProfile | null {
    return this.withOverride(language, meta, () => this.agents.getProfile(name) ?? null)
  }

  asSubAgentRegistry(language?: string, meta?: IosRegistryMetaReader): SubAgentRegistry {
    return this.withOverride(language, meta, () => this.agents.asSubAgentRegistry())
  }

  getUserPolicies(): UserPolicyFile[] {
    return this.policies.getUserPolicies()
  }

  listPolicies(language?: string, meta?: IosRegistryMetaReader): PolicyInfo[] {
    return this.withOverride(language, meta, () =>
      this.policies.listForSettings().map((p) => ({
        name: p.name,
        displayName: p.displayName || p.name,
        description: p.description,
        ...(p.scope ? { scope: p.scope as PolicyInfo['scope'] } : {}),
        ...(p.lets ? { lets: { ...p.lets } } : {}),
        rules: p.rules as unknown as PolicyInfo['rules'],
        body: p.body,
        source: p.source,
        basePath: p.basePath,
        ...(p.objectId ? { objectId: p.objectId } : {}),
        ...(p.disableable ? { disableable: true } : {}),
        ...(p.disabled ? { disabled: true } : {}),
        ...(p.overridden ? { overridden: true } : {}),
        ...(p.overriddenBy ? { overriddenBy: p.overriddenBy } : {})
      }))
    )
  }

  listHooks(language?: string, meta?: IosRegistryMetaReader): HookInfo[] {
    return this.withOverride(language, meta, () => this.hooks.listForSettings())
  }

  listHooksForEngine(language?: string, meta?: IosRegistryMetaReader): HookRegistryEntry[] {
    return this.withOverride(language, meta, () => this.hooks.listForEngine())
  }

  listBots(): {
    bots: BotInfo[]
    shadowed: ShadowedBotInfo[]
    invalid: InvalidBotFile[]
    archived: string[]
  } {
    const { valid, shadowed, invalid } = this.bots.listWithInvalid()
    const toInfo = (b: { file: BotEntryFile; basePath: string }): BotInfo => {
      const key = this.bots.knowledgeKeyForFile(b.file, b.basePath)
      return {
        name: b.file.name,
        displayName: b.file.displayName || b.file.name,
        description: b.file.description,
        basePath: b.basePath,
        fileName: this.fs.basename(b.basePath),
        ...(key ? { knowledgeBundle: `${KNOWLEDGE_BOTS_DIR}/${key}` } : {})
      }
    }
    return {
      bots: valid.map(toInfo),
      shadowed: shadowed.map((b) => ({ ...toInfo(b), shadowedBy: b.shadowedBy })),
      invalid,
      archived: [...new Set(this.bots.listArchived().map((b) => b.name))]
    }
  }

  resolveBotContext(botName: string): string | null {
    const entry = this.bots.get(botName)
    if (!entry) return null
    return renderBotContext({
      name: entry.file.name,
      displayName: entry.file.displayName || entry.file.name,
      body: entry.file.body,
      file: entry.basePath
    })
  }
}

type BotEntryFile = {
  name: string
  displayName: string
  description: string
  objectId?: string
}
