/**
 * `AgentRegistryCore` —— 智能体档案注册表业务核心（桌面与 iOS 单一真源）。
 *
 * 负责内置档案构建、用户目录扫描、同名裁决（`resolveShadowing`）、设置页列表与非法文件、
 * 原文读取（含「创建覆盖副本」初值：`serializeAgentDefinitionFile` 且 `withFill: false`）、
 * 新建 / 保存 / 删除以及 `SubAgentRegistry` 投影。
 */
import {
  BASE_PROFILE_NAMES,
  HOST_ONLY_PROFILE_NAMES,
  buildBuiltinProfiles
} from '../subagent/builtinAgents'
import {
  parseAgentDefinitionFile,
  serializeAgentDefinitionFile,
  type ParsedAgentFile
} from '../agentProfile/definitionFile'
import { registryFileBase, resolveShadowing, type ShadowResolved } from '../registryShadowing'
import { ensureObjectId } from '../mdObjectId'
import type { AgentProfileRegistry } from '../agentProfile/registry'
import type { AgentProfile, SubAgentRegistry } from '../subagent/types'
import type { RegistryFsPort } from './fsPort'

/** 无法解析的用户档案文件（设置页「无法解析」分组；身份是文件名，删除走 deleteByFile） */
export interface InvalidAgentFile {
  fileName: string
  /** 读取失败或解析器给出的人读原因（多条以换行连接） */
  error: string
}

/** 设置页列表项：被同名遮蔽的带 overridden（不生效）与 overriddenBy（压过它的文件名） */
export type AgentListItem = AgentProfile & { overridden?: boolean; overriddenBy?: string }

export interface AgentRegistryCoreDeps {
  fs: RegistryFsPort
  /** 用户档案目录（桌面 `~/.shuvix/agents`，iOS `agents`） */
  getUserDir: () => string
  /** 当前界面语言（每次现取，切语言即时生效） */
  getLanguage: () => string
  /** 读取内置档案 md（桌面从随包目录读盘，iOS 从构建期内联表读） */
  readBuiltinMd: (fileName: string) => string | null
  /** 可选：内置档案的展示路径（桌面返回应用包内真实路径，iOS 可返回 `ios-builtin://agent/<fileName>` 或省略） */
  builtinMdPath?: (fileName: string) => string
  /** 可选：md 扩展元数据的补缺值读口（按 objectId 取 agent 白名单内的键） */
  getMetaFill?: () => ((objectId: string) => Record<string, unknown> | undefined) | null
  /** 变更通知（创建 / 保存 / 删除后触发） */
  onChanged?: () => void
  /** 日志出口 */
  logger?: {
    info?: (msg: string) => void
    warn?: (msg: string, err?: unknown) => void
  }
}

/** 设置页排序：按名字；同名里生效的在前、再按文件路径 —— 被遮蔽的几份紧跟在胜出的那份后面 */
function compareAgentRows(a: AgentListItem, b: AgentListItem): number {
  return (
    a.name.localeCompare(b.name) ||
    Number(!!a.overridden) - Number(!!b.overridden) ||
    Number(a.source === 'user') - Number(b.source === 'user') ||
    a.basePath.localeCompare(b.basePath)
  )
}

export class AgentRegistryCore implements AgentProfileRegistry {
  constructor(private readonly deps: AgentRegistryCoreDeps) {}

  private fillOptions(): { fill?: (objectId: string) => Record<string, unknown> | undefined } {
    const fill = this.deps.getMetaFill?.()
    return fill ? { fill } : {}
  }

  private loadAgentFromFile(
    filePath: string,
    defaultName: string,
    source: 'builtin' | 'user',
    onReject?: (reason: string) => void
  ): AgentProfile | null {
    let raw: string | null
    try {
      raw = this.deps.fs.readText(filePath)
    } catch (e) {
      this.deps.logger?.warn?.(`加载 agent "${defaultName}" 失败:`, e)
      onReject?.(e instanceof Error ? e.message : String(e))
      return null
    }
    if (raw === null) {
      onReject?.(`File not found: ${filePath}`)
      return null
    }

    const parsed = parseAgentDefinitionFile(
      raw,
      defaultName,
      (msg) => {
        this.deps.logger?.warn?.(msg)
        onReject?.(msg)
      },
      this.fillOptions()
    )
    if (!parsed) {
      this.deps.logger?.warn?.(`agent "${defaultName}": 无法解析 frontmatter`)
      return null
    }

    return {
      ...parsed,
      source,
      basePath: filePath
    }
  }

  private scanDirWithInvalid(
    dir: string,
    source: 'builtin' | 'user'
  ): { valid: AgentProfile[]; invalid: InvalidAgentFile[] } {
    if (!this.deps.fs.exists(dir)) return { valid: [], invalid: [] }

    let names: string[]
    try {
      names = this.deps.fs
        .listFiles(dir)
        .filter((name) => !name.startsWith('.') && name.toLowerCase().endsWith('.md'))
    } catch (e) {
      this.deps.logger?.warn?.(`扫描 agents 目录失败: ${dir}`, e)
      return { valid: [], invalid: [] }
    }

    const valid: AgentProfile[] = []
    const invalid: InvalidAgentFile[] = []
    for (const fileName of names) {
      const defaultName = fileName.slice(0, -3)
      if (!defaultName) continue
      const reasons: string[] = []
      const def = this.loadAgentFromFile(
        this.deps.fs.join(dir, fileName),
        defaultName,
        source,
        (msg) => reasons.push(msg)
      )
      if (!def) {
        invalid.push({ fileName, error: reasons.join('\n') || 'Invalid agent file' })
        continue
      }
      valid.push(def)
    }
    return { valid, invalid }
  }

  private scanUserDir(): AgentProfile[] {
    return this.scanDirWithInvalid(this.deps.getUserDir(), 'user').valid
  }

  /**
   * 内置 agent 列表（统一 spec 构建器；每次现算以反映当前语言）。
   * `withFill: false` 给「创建覆盖副本」用：不把数据库里的补缺值烤进 md 原文。
   */
  private builtinAgents({ withFill = true }: { withFill?: boolean } = {}): AgentProfile[] {
    return buildBuiltinProfiles({
      ...(withFill ? this.fillOptions() : {}),
      language: this.deps.getLanguage(),
      readMd: this.deps.readBuiltinMd,
      ...(this.deps.builtinMdPath ? { mdPath: this.deps.builtinMdPath } : {})
    })
  }

  /** 某份内置档案当前语言那一版的文件名（如 `work.zh.md`） */
  builtinSourceFile(name: string): string | null {
    const builtin = this.builtinAgents().find((a) => a.name === name)
    return builtin?.basePath ? this.deps.fs.basename(builtin.basePath) : null
  }

  private resolveProfiles(): ShadowResolved<AgentProfile>[] {
    return resolveShadowing<AgentProfile>([
      ...this.builtinAgents().map((profile) => ({
        name: profile.name,
        source: 'builtin' as const,
        value: profile
      })),
      ...this.scanUserDir().map((profile) => ({
        name: profile.name,
        source: 'user' as const,
        fileName: this.deps.fs.basename(profile.basePath),
        value: profile
      }))
    ])
  }

  private activeUserProfiles(): AgentProfile[] {
    return this.resolveProfiles()
      .filter((entry) => entry.source === 'user' && !entry.shadowedBy)
      .map((entry) => entry.value)
  }

  /** 列出所有生效的 agent（同名裁决之后的结果） */
  listAll(): AgentProfile[] {
    return this.resolveProfiles()
      .filter((entry) => !entry.shadowedBy)
      .map((entry) => entry.value)
      .sort((a, b) => a.name.localeCompare(b.name))
  }

  /** 设置页列表：同一次同名裁决的全部份数（含被遮蔽展示项） */
  listForSettings(): AgentListItem[] {
    return this.resolveProfiles()
      .map(
        (entry): AgentListItem =>
          entry.shadowedBy
            ? {
                ...entry.value,
                overridden: true,
                ...(entry.shadowedBy.fileName ? { overriddenBy: entry.shadowedBy.fileName } : {})
              }
            : entry.value
      )
      .sort(compareAgentRows)
  }

  /** 这份档案能否作为子会话自己的档案（排除基座与宿主专用档案） */
  isSessionProfile(profile: AgentProfile): boolean {
    return !BASE_PROFILE_NAMES.has(profile.name) && !HOST_ONLY_PROFILE_NAMES.has(profile.name)
  }

  /** 按名取生效档案 */
  getProfile(name: string): AgentProfile | undefined {
    return this.listAll().find((a) => a.name === name)
  }

  /** 投影为 `SubAgentRegistry`（供 `createDispatchAgentTool` 使用） */
  asSubAgentRegistry(): SubAgentRegistry {
    const list = this.listAll()
    const map = new Map(list.map((p) => [p.name, p]))
    return {
      get: (name: string) => map.get(name),
      list: () => list
    }
  }

  /**
   * 取 agent 的 md 原文。用户档案读文件原文；内置档案用 `serializeAgentDefinitionFile`
   * 回写等价 md（`withFill: false`）—— 即「创建覆盖副本」的初值。
   */
  getSource(name: string, source: 'builtin' | 'user'): { text: string } | { error: string } {
    if (source === 'user') {
      const target = this.activeUserProfiles().find((a) => a.name === name)
      if (!target?.basePath) return { error: `Agent "${name}" not found` }
      try {
        const text = this.deps.fs.readText(target.basePath)
        if (text === null) return { error: `Agent "${name}" not found` }
        return { text }
      } catch (e) {
        return { error: e instanceof Error ? e.message : String(e) }
      }
    }
    const builtin = this.builtinAgents({ withFill: false }).find((a) => a.name === name)
    if (!builtin) return { error: `Builtin agent "${name}" not found` }
    return {
      text: serializeAgentDefinitionFile({
        ...builtin,
        tools: [...builtin.tools],
        promptBlocks: [...builtin.promptBlocks]
      })
    }
  }

  private parseSourceForWrite(
    text: string,
    defaultName: string
  ): { parsed: ParsedAgentFile } | { error: string } {
    const messages: string[] = []
    const parsed = parseAgentDefinitionFile(text, defaultName, (msg) => messages.push(msg))
    if (!parsed) return { error: messages.join('\n') || 'Invalid agent file' }
    return { parsed }
  }

  /** 按原文新建用户 agent 文件（「新建」与「创建覆盖副本」共用） */
  createAgentSource(text: string): { success: boolean; name?: string; error?: string } {
    const result = this.parseSourceForWrite(text, 'agent')
    if ('error' in result) return { success: false, error: result.error }
    const name = result.parsed.name
    const content = ensureObjectId(text, (t) => parseAgentDefinitionFile(t, 'agent'))

    if (this.scanUserDir().some((a) => a.name === name)) {
      return { success: false, error: `Agent "${name}" already exists` }
    }

    const userDir = this.deps.getUserDir()
    const safeBase = registryFileBase(name) || 'agent'
    let filePath = this.deps.fs.join(userDir, `${safeBase}.md`)
    for (let i = 1; this.deps.fs.exists(filePath); i++) {
      filePath = this.deps.fs.join(userDir, `${safeBase}-${i}.md`)
    }

    try {
      this.deps.fs.writeText(filePath, content)
    } catch (e) {
      this.deps.logger?.warn?.(`新建 agent 原文 "${name}" 失败:`, e)
      return { success: false, error: e instanceof Error ? e.message : String(e) }
    }
    this.deps.onChanged?.()
    return { success: true, name }
  }

  /** 保存（覆写）用户 agent 定义文件 */
  saveAgent(originalName: string, input: ParsedAgentFile): { success: boolean; error?: string } {
    const users = this.scanUserDir()
    const target = this.activeUserProfiles().find((a) => a.name === originalName)
    if (!target) return { success: false, error: `Agent "${originalName}" not found` }

    const name = input.name.trim()
    if (!name) return { success: false, error: 'Agent name is required' }
    if (name !== originalName && users.some((a) => a.name === name)) {
      return { success: false, error: `Agent "${name}" already exists` }
    }

    const content = serializeAgentDefinitionFile({ ...input, name, objectId: target.objectId })
    if (!parseAgentDefinitionFile(content, name)) {
      return { success: false, error: 'Internal error: serialized agent file failed to parse' }
    }

    try {
      this.deps.fs.writeText(target.basePath, content)
    } catch (e) {
      this.deps.logger?.warn?.(`保存 agent "${originalName}" 失败:`, e)
      return { success: false, error: e instanceof Error ? e.message : String(e) }
    }
    this.deps.onChanged?.()
    return { success: true }
  }

  /** 按结构化输入新建用户 agent 定义文件 */
  createAgent(input: ParsedAgentFile): { success: boolean; name?: string; error?: string } {
    const name = input.name.trim()
    if (!name) return { success: false, error: 'Agent name is required' }
    if (!input.description.trim()) return { success: false, error: 'When-to-use is required' }
    if (!input.systemPrompt.trim()) return { success: false, error: 'System prompt is required' }

    const users = this.scanUserDir()
    if (users.some((a) => a.name === name)) {
      return { success: false, error: `Agent "${name}" already exists` }
    }

    const content = ensureObjectId(serializeAgentDefinitionFile({ ...input, name }), (t) =>
      parseAgentDefinitionFile(t, name)
    )
    if (!parseAgentDefinitionFile(content, name)) {
      return { success: false, error: 'Internal error: serialized agent file failed to parse' }
    }

    const userDir = this.deps.getUserDir()
    const safeBase = registryFileBase(name) || 'agent'
    let filePath = this.deps.fs.join(userDir, `${safeBase}.md`)
    for (let i = 1; this.deps.fs.exists(filePath); i++) {
      filePath = this.deps.fs.join(userDir, `${safeBase}-${i}.md`)
    }

    try {
      this.deps.fs.writeText(filePath, content)
    } catch (e) {
      this.deps.logger?.warn?.(`新建 agent "${name}" 失败:`, e)
      return { success: false, error: e instanceof Error ? e.message : String(e) }
    }
    this.deps.onChanged?.()
    return { success: true, name }
  }

  /** 删除生效的那份用户 agent 定义文件 */
  deleteAgent(name: string): { success: boolean; error?: string } {
    const target = this.activeUserProfiles().find((a) => a.name === name)
    if (!target) return { success: false, error: `Agent "${name}" not found` }

    try {
      this.deps.fs.deleteFile(target.basePath)
    } catch (e) {
      this.deps.logger?.warn?.(`删除 agent "${name}" 失败:`, e)
      return { success: false, error: e instanceof Error ? e.message : String(e) }
    }
    this.deps.logger?.info?.(`已删除 agent "${name}" (${target.basePath})`)
    this.deps.onChanged?.()
    return { success: true }
  }

  /** 目录里无法解析的档案文件 */
  listInvalid(): InvalidAgentFile[] {
    return this.scanDirWithInvalid(this.deps.getUserDir(), 'user').invalid
  }

  /** 按文件名删除用户档案文件（用于非法文件或被遮蔽的同名用户文件） */
  deleteByFile(fileName: string): { success: boolean; error?: string } {
    const userDir = this.deps.getUserDir()
    const filePath = this.deps.fs.join(userDir, fileName)
    if (
      !/^[^/\\]+\.md$/i.test(fileName) ||
      fileName.startsWith('.') ||
      !this.deps.fs.exists(filePath)
    ) {
      return { success: false, error: `Agent file "${fileName}" not found` }
    }
    try {
      this.deps.fs.deleteFile(filePath)
    } catch (e) {
      this.deps.logger?.warn?.(`删除 agent 文件 "${fileName}" 失败:`, e)
      return { success: false, error: e instanceof Error ? e.message : String(e) }
    }
    this.deps.logger?.info?.(`已删除 agent 文件 "${fileName}"`)
    this.deps.onChanged?.()
    return { success: true }
  }
}
