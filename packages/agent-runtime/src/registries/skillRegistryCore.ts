/**
 * `SkillRegistryCore` —— 技能注册表业务核心（桌面与 iOS 单一真源）。
 *
 * 负责 `SKILL.md` 解析（含 YAML 多行 description 折叠与 `disable-model-invocation` / `user-invocable`）、
 * 内置 / 默认 / 共用 / 外部 / 项目级目录扫描、`.config.json` 单个与整组开关、分组展示投影
 * （严格保证 builtin `isDefault: false`、default `isDefault: true`，彻底消除双分组重复 bug）、
 * 斜杠命令适配、以及默认技能修改与删除。
 */
import { parse as parseYaml } from 'yaml'
import { builtinSkillCopy } from '@shuvix/chat-protocol/builtinExtensionCopy'
import type { SlashCommand } from '@shuvix/chat-protocol/types/slashCommand'
import type { RegistryFsPort } from './fsPort'

export type SkillSource = 'default' | 'project' | 'external' | 'builtin' | 'shared'

export interface SkillEntry {
  name: string
  description: string
  content: string
  basePath: string
  isEnabled: boolean
  source: SkillSource
  dirName?: string
  disableModelInvocation?: true
  userInvocable?: false
}

export interface SkillDirEntry {
  name: string
  path: string
}

export interface SkillGroupEntry {
  dirName: string
  dirPath: string
  isDefault: boolean
  isShared: boolean
  label?: string
  isEnabled: boolean
  skills: SkillEntry[]
}

export interface SkillUpdateInput {
  name: string
  description?: string
  content?: string
  isEnabled?: boolean
}

export interface ParsedSkillMarkdown {
  name: string
  description: string
  content: string
  disableModelInvocation?: true
  userInvocable?: false
}

interface SkillConfig {
  disabled: string[]
  disabledDirs: string[]
  enabledDirs: string[]
  dirs: SkillDirEntry[]
}

interface SharedSkillDir {
  name: string
  path: string
  label: string
}

export interface BuiltinSkillRawEntry {
  /** 目录名（如 `drawing` / `tracking` / `widget`） */
  dirEntry: string
  /** 该技能的 basePath（桌面为随包真实路径，iOS 为 `ios-builtin://skill/<dirEntry>`） */
  basePath: string
  /** `SKILL.md` 原文 */
  raw: string
}

export const BUILTIN_SKILL_DIR_NAME = 'builtin'

export const SHARED_SKILL_DIR_SPECS = [
  { name: 'claude', label: '~/.claude/skills' },
  { name: 'agents', label: '~/.agents/skills' }
] as const

const RESERVED_DIR_NAMES = new Set<string>([
  'default',
  BUILTIN_SKILL_DIR_NAME,
  'project',
  ...SHARED_SKILL_DIR_SPECS.map((d) => d.name)
])

const BLOCK_SCALAR_HEADER = /^[>|](?:[1-9][+-]?|[+-][1-9]?)?$/
const CHANGED_DEBOUNCE_MS = 300

function parseFrontmatterYaml(frontmatter: string): Record<string, unknown> | null {
  try {
    const doc: unknown = parseYaml(frontmatter, { logLevel: 'error' })
    return doc !== null && typeof doc === 'object' && !Array.isArray(doc)
      ? (doc as Record<string, unknown>)
      : null
  } catch {
    return null
  }
}

/**
 * 解析 `SKILL.md` —— 提取 YAML frontmatter 中的 `name`、`description` 与两个调用开关
 * （`disable-model-invocation` / `user-invocable`）。桌面与 iOS 唯一解析实现。
 */
export function parseSkillMarkdown(text: string): ParsedSkillMarkdown | null {
  const trimmed = text.trim()
  if (!trimmed.startsWith('---')) return null

  const endIndex = trimmed.indexOf('---', 3)
  if (endIndex === -1) return null

  const frontmatter = trimmed.slice(3, endIndex).trim()
  const content = trimmed.slice(endIndex + 3).trim()

  let name = ''
  let description = ''
  let disableModelInvocation = false
  let userInvocable = true

  for (const line of frontmatter.split('\n')) {
    const colonIdx = line.indexOf(':')
    if (colonIdx === -1) continue
    const key = line.slice(0, colonIdx).trim()
    const val = line
      .slice(colonIdx + 1)
      .trim()
      .replace(/^["']|["']$/g, '')
    if (key === 'name') name = val
    if (key === 'description') description = val
    if (key === 'disable-model-invocation') disableModelInvocation = val.toLowerCase() === 'true'
    if (key === 'user-invocable') userInvocable = val.toLowerCase() !== 'false'
  }

  const yamlDescription = parseFrontmatterYaml(frontmatter)?.description
  if (typeof yamlDescription === 'string') {
    const folded = yamlDescription.trim()
    if (
      BLOCK_SCALAR_HEADER.test(description) ||
      (folded.length > description.length && folded.startsWith(description))
    ) {
      description = folded
    }
  }

  if (!name) return null
  return {
    name,
    description,
    content,
    ...(disableModelInvocation ? { disableModelInvocation: true as const } : {}),
    ...(userInvocable ? {} : { userInvocable: false as const })
  }
}

export interface SkillRegistryCoreDeps {
  fs: RegistryFsPort
  /** 用户默认技能根目录（桌面 `~/.shuvix/skills`，iOS `skills`） */
  getDefaultSkillsDir: () => string
  /** 内置技能目录路径（供 `SkillGroupEntry.dirPath` 展示；桌面为 `Resources/skills/<lang>`，iOS 为 `ios-builtin://skills`） */
  getBuiltinSkillsDir: () => string
  /**
   * 可选：直接提供内置技能原文列表（iOS 用 Vite `?raw` glob 注入；
   * 省略时按 `getBuiltinSkillsDir()` 从 `fs` 扫描子目录）。
   */
  listBuiltinRawSkills?: () => BuiltinSkillRawEntry[]
  /** 可选：共用目录路径（桌面返回 `{ claude, agents }`；iOS 省略） */
  getSharedSkillsDirs?: () => Partial<Record<'claude' | 'agents', string>>
  /** 本地化函数（用于内置技能的斜杠命令短文案） */
  t: (key: string) => string
  /** 变更广播 */
  onChanged?: () => void
  logger?: {
    warn?: (msg: string, err?: unknown) => void
  }
}

export class SkillRegistryCore {
  private changedTimer: ReturnType<typeof setTimeout> | null = null

  constructor(private readonly deps: SkillRegistryCoreDeps) {}

  private get skillsDir(): string {
    return this.deps.getDefaultSkillsDir()
  }

  private samePath(a: string, b: string): boolean {
    if (this.deps.fs.samePath) return this.deps.fs.samePath(a, b)
    return this.deps.fs.resolve(a) === this.deps.fs.resolve(b)
  }

  private realPath(p: string): string {
    return this.deps.fs.realPath ? this.deps.fs.realPath(p) : this.deps.fs.resolve(p)
  }

  private readConfig(): SkillConfig {
    const configPath = this.deps.fs.join(this.skillsDir, '.config.json')
    try {
      const text = this.deps.fs.readText(configPath)
      if (text !== null) {
        const raw = JSON.parse(text)
        return {
          disabled: raw.disabled ?? [],
          disabledDirs: raw.disabledDirs ?? [],
          enabledDirs: raw.enabledDirs ?? [],
          dirs: raw.dirs ?? []
        }
      }
    } catch (e) {
      this.deps.logger?.warn?.('读取 skills 配置失败:', e)
    }
    return { disabled: [], disabledDirs: [], enabledDirs: [], dirs: [] }
  }

  private writeConfig(config: SkillConfig): void {
    const configPath = this.deps.fs.join(this.skillsDir, '.config.json')
    // 保留文件上可能存在的额外顶层字段（例如宿主写入的 per-env `environments` 配置），避免写回时擦除
    let extra: Record<string, unknown> = {}
    try {
      const existingText = this.deps.fs.readText(configPath)
      if (existingText !== null) {
        const parsed = JSON.parse(existingText)
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          const rest = { ...(parsed as Record<string, unknown>) }
          delete rest.disabled
          delete rest.disabledDirs
          delete rest.enabledDirs
          delete rest.dirs
          extra = rest
        }
      }
    } catch {
      // ignore invalid existing config when rewriting
    }
    this.deps.fs.writeText(configPath, JSON.stringify({ ...extra, ...config }, null, 2))
    this.deps.onChanged?.()
  }

  private sharedDirs(config: SkillConfig): SharedSkillDir[] {
    const paths = this.deps.getSharedSkillsDirs?.()
    if (!paths) return []
    const out: SharedSkillDir[] = []
    for (const d of SHARED_SKILL_DIR_SPECS) {
      const p = paths[d.name]
      if (!p) continue
      if (config.dirs.some((x) => x.name === d.name || this.samePath(x.path, p))) continue
      out.push({ ...d, path: p })
    }
    return out
  }

  private isSharedKey(config: SkillConfig, dirName: string): boolean {
    return this.sharedDirs(config).some((d) => d.name === dirName)
  }

  private groupSwitch(config: SkillConfig): (dirName: string) => boolean {
    const shared = new Set(this.sharedDirs(config).map((d) => d.name))
    return (dirName) =>
      shared.has(dirName)
        ? config.enabledDirs.includes(dirName)
        : !config.disabledDirs.includes(dirName)
  }

  parseSkillMarkdown(text: string): ParsedSkillMarkdown | null {
    return parseSkillMarkdown(text)
  }

  private buildSkillFromRaw(
    raw: string,
    basePath: string,
    dirEntryName: string,
    source: SkillSource,
    config: SkillConfig,
    dirName?: string
  ): SkillEntry {
    const parsed = parseSkillMarkdown(raw)
    const rawName = parsed ? parsed.name : dirEntryName
    const globalName = dirName ? `${dirName}:${rawName}` : rawName
    const isEnabled = source === 'project' ? true : !config.disabled.includes(globalName)

    if (parsed) {
      return {
        name: globalName,
        description: parsed.description,
        content: parsed.content,
        basePath,
        isEnabled,
        source,
        dirName,
        ...(parsed.disableModelInvocation ? { disableModelInvocation: true as const } : {}),
        ...(parsed.userInvocable === false ? { userInvocable: false as const } : {})
      }
    }

    return {
      name: globalName,
      description: '',
      content: raw.trim(),
      basePath,
      isEnabled,
      source,
      dirName
    }
  }

  private loadSkillFromDir(
    dir: string,
    dirEntryName: string,
    source: SkillSource,
    config: SkillConfig,
    dirName?: string
  ): SkillEntry | null {
    const mdPath = this.deps.fs.join(dir, 'SKILL.md')
    if (!this.deps.fs.exists(mdPath)) return null
    try {
      const raw = this.deps.fs.readText(mdPath)
      if (raw === null) return null
      return this.buildSkillFromRaw(raw, dir, dirEntryName, source, config, dirName)
    } catch (e) {
      this.deps.logger?.warn?.(`加载 skill "${dirEntryName}" 失败:`, e)
      return null
    }
  }

  private scanSkillsDir(
    dir: string,
    source: SkillSource,
    config: SkillConfig,
    dirName?: string
  ): SkillEntry[] {
    if (!this.deps.fs.exists(dir)) return []
    let entries: string[]
    try {
      entries = this.deps.fs.listDirs(dir)
    } catch (e) {
      this.deps.logger?.warn?.(`扫描 skills 目录失败: ${dir}`, e)
      return []
    }
    const skills: SkillEntry[] = []
    for (const entry of entries) {
      if (entry.startsWith('.')) continue
      const skill = this.loadSkillFromDir(
        this.deps.fs.join(dir, entry),
        entry,
        source,
        config,
        dirName
      )
      if (skill) skills.push(skill)
    }
    return skills
  }

  private scanBuiltinSkills(config: SkillConfig): SkillEntry[] {
    if (this.deps.listBuiltinRawSkills) {
      return this.deps
        .listBuiltinRawSkills()
        .map((item) =>
          this.buildSkillFromRaw(
            item.raw,
            item.basePath,
            item.dirEntry,
            'builtin',
            config,
            BUILTIN_SKILL_DIR_NAME
          )
        )
    }
    return this.scanSkillsDir(
      this.deps.getBuiltinSkillsDir(),
      'builtin',
      config,
      BUILTIN_SKILL_DIR_NAME
    )
  }

  findAll(projectPath?: string): SkillEntry[] {
    const config = this.readConfig()
    const allSkills: SkillEntry[] = []

    allSkills.push(...this.scanBuiltinSkills(config))
    allSkills.push(...this.scanSkillsDir(this.skillsDir, 'default', config))

    for (const dir of this.sharedDirs(config)) {
      allSkills.push(...this.scanSkillsDir(dir.path, 'shared', config, dir.name))
    }

    for (const dir of config.dirs) {
      allSkills.push(...this.scanSkillsDir(dir.path, 'external', config, dir.name))
    }

    if (!projectPath) return allSkills.sort((a, b) => a.name.localeCompare(b.name))

    const projectSkillsDir = this.deps.fs.join(projectPath, '.claude', 'skills')
    const projectSkills = this.scanSkillsDir(projectSkillsDir, 'project', config)
    if (projectSkills.length === 0) return allSkills.sort((a, b) => a.name.localeCompare(b.name))

    const projectNames = new Set(projectSkills.map((s) => s.name))
    return [...allSkills.filter((s) => !projectNames.has(s.name)), ...projectSkills].sort((a, b) =>
      a.name.localeCompare(b.name)
    )
  }

  findAllGrouped(projectPath?: string): SkillGroupEntry[] {
    const config = this.readConfig()
    const groups: SkillGroupEntry[] = []
    const isGroupEnabled = this.groupSwitch(config)

    // 内置目录：isDefault 恒为 false（否则侧栏会同时落进「我的」与「内置」导致重复）
    const builtinSkills = this.scanBuiltinSkills(config).sort((a, b) =>
      a.name.localeCompare(b.name)
    )
    if (builtinSkills.length > 0) {
      groups.push({
        dirName: BUILTIN_SKILL_DIR_NAME,
        dirPath: this.deps.getBuiltinSkillsDir(),
        isDefault: false,
        isShared: false,
        isEnabled: isGroupEnabled(BUILTIN_SKILL_DIR_NAME),
        skills: builtinSkills
      })
    }

    // 默认目录
    groups.push({
      dirName: 'default',
      dirPath: this.skillsDir,
      isDefault: true,
      isShared: false,
      isEnabled: isGroupEnabled('default'),
      skills: this.scanSkillsDir(this.skillsDir, 'default', config).sort((a, b) =>
        a.name.localeCompare(b.name)
      )
    })

    // 共用目录（空目录不占行）
    for (const dir of this.sharedDirs(config)) {
      const skills = this.scanSkillsDir(dir.path, 'shared', config, dir.name)
      if (skills.length === 0) continue
      groups.push({
        dirName: dir.name,
        dirPath: dir.path,
        isDefault: false,
        isShared: true,
        label: dir.label,
        isEnabled: isGroupEnabled(dir.name),
        skills: skills.sort((a, b) => a.name.localeCompare(b.name))
      })
    }

    // 外部目录
    for (const dir of config.dirs) {
      groups.push({
        dirName: dir.name,
        dirPath: dir.path,
        isDefault: false,
        isShared: false,
        isEnabled: isGroupEnabled(dir.name),
        skills: this.scanSkillsDir(dir.path, 'external', config, dir.name).sort((a, b) =>
          a.name.localeCompare(b.name)
        )
      })
    }

    // 项目级
    if (projectPath) {
      const projectSkillsDir = this.deps.fs.join(projectPath, '.claude', 'skills')
      const projectSkills = this.scanSkillsDir(projectSkillsDir, 'project', config)
      if (projectSkills.length > 0) {
        groups.push({
          dirName: 'project',
          dirPath: projectSkillsDir,
          isDefault: false,
          isShared: false,
          isEnabled: isGroupEnabled('project'),
          skills: projectSkills.sort((a, b) => a.name.localeCompare(b.name))
        })
      }
    }

    return groups
  }

  findEnabled(projectPath?: string): SkillEntry[] {
    const isGroupEnabled = this.groupSwitch(this.readConfig())
    return this.findAll(projectPath).filter((s) => {
      if (!s.isEnabled) return false
      const groupKey =
        s.source === 'default' ? 'default' : s.source === 'project' ? 'project' : (s.dirName ?? '')
      return isGroupEnabled(groupKey)
    })
  }

  findModelInvocable(projectPath?: string): SkillEntry[] {
    return this.findEnabled(projectPath).filter((s) => !s.disableModelInvocation)
  }

  findEnabledAsCommands(projectPath?: string): SlashCommand[] {
    return this.findEnabled(projectPath)
      .filter((s) => s.userInvocable !== false)
      .map((s) => {
        const baseDir = s.basePath
        const normalizedDir = this.deps.fs.sep === '\\' ? baseDir.replace(/\\/g, '/') : baseDir
        const body = s.content.trim()
        const template = `Base directory for this skill: ${normalizedDir}\n\n${body}`.replaceAll(
          '${CLAUDE_SKILL_DIR}',
          normalizedDir
        )
        const copy = s.source === 'builtin' ? builtinSkillCopy(s.name, this.deps.t) : undefined
        const description = copy?.hint ?? s.description
        return {
          commandId: s.name,
          name: s.name,
          description,
          template,
          filePath: this.deps.fs.join(baseDir, 'SKILL.md'),
          kind: 'skill'
        }
      })
  }

  findByName(name: string, projectPath?: string): SkillEntry | null {
    return this.findAll(projectPath).find((s) => s.name === name) ?? null
  }

  update(params: SkillUpdateInput): void {
    if (params.isEnabled !== undefined) {
      const config = this.readConfig()
      if (params.isEnabled) {
        config.disabled = config.disabled.filter((n) => n !== params.name)
      } else if (!config.disabled.includes(params.name)) {
        config.disabled.push(params.name)
      }
      this.writeConfig(config)
    }

    if (params.description !== undefined || params.content !== undefined) {
      const skill = this.findByName(params.name)
      if (!skill) throw new Error(`Skill "${params.name}" not found`)
      if (skill.source !== 'default') {
        throw new Error(
          skill.source === 'builtin'
            ? 'Cannot edit built-in skills (bundled with the app)'
            : 'Cannot edit skills from external directories'
        )
      }

      const desc = params.description ?? skill.description
      const content = params.content ?? skill.content
      const md = `---\nname: ${params.name}\ndescription: "${desc}"\n---\n\n${content}`
      this.deps.fs.writeText(this.deps.fs.join(skill.basePath, 'SKILL.md'), md)
      this.deps.onChanged?.()
    }
  }

  deleteDefaultSkill(name: string): void {
    const skill = this.findByName(name)
    if (!skill || skill.source !== 'default') {
      throw new Error(`Skill "${name}" not found in the default skills directory`)
    }
    const dir = this.deps.fs.resolve(skill.basePath)
    const parent = this.deps.fs.resolve(this.skillsDir)
    if (this.deps.fs.dirname(dir) !== parent || dir === parent) {
      throw new Error(`Refusing to delete outside the default skills directory: ${dir}`)
    }
    if (this.deps.fs.exists(dir)) {
      this.deps.fs.rmDir(dir)
    }

    const config = this.readConfig()
    config.disabled = config.disabled.filter((n) => n !== name)
    this.writeConfig(config)
  }

  isInsideWritableRoot(absPath: string): boolean {
    const config = this.readConfig()
    const sep = this.deps.fs.sep
    const roots = [
      this.skillsDir,
      ...config.dirs.map((d) => d.path),
      ...this.sharedDirs(config).map((d) => d.path)
    ]
    return roots.some((root) => absPath.startsWith(root.endsWith(sep) ? root : root + sep))
  }

  noteFileWritten(absPath: string): void {
    if (!this.isInsideWritableRoot(absPath)) return
    if (this.changedTimer) clearTimeout(this.changedTimer)
    this.changedTimer = setTimeout(() => {
      this.changedTimer = null
      this.deps.onChanged?.()
    }, CHANGED_DEBOUNCE_MS)
  }

  getDefaultSkillsDir(): string {
    return this.skillsDir
  }

  listExternalDirs(): SkillDirEntry[] {
    return this.readConfig().dirs
  }

  listSharedDirs(): SkillDirEntry[] {
    return this.sharedDirs(this.readConfig()).map(({ name, path }) => ({ name, path }))
  }

  enabledSkillRoots(): string[] {
    const config = this.readConfig()
    return [
      this.skillsDir,
      ...config.dirs.filter((d) => !config.disabledDirs.includes(d.name)).map((d) => d.path),
      ...this.sharedDirs(config)
        .filter((d) => config.enabledDirs.includes(d.name))
        .map((d) => d.path)
    ]
  }

  addExternalDir(dir: SkillDirEntry): void {
    const name = dir.name.trim()
    if (!name) throw new Error('Directory name is required')
    if (name.includes(':')) throw new Error('Directory name cannot contain ":"')
    if (RESERVED_DIR_NAMES.has(name)) throw new Error(`Directory name "${name}" is reserved`)
    if (!this.deps.fs.exists(dir.path)) throw new Error(`Directory does not exist: ${dir.path}`)

    const stored = this.deps.fs.resolve(dir.path)
    if (this.realPath(stored) !== this.realPath(dir.path)) {
      throw new Error(
        `Directory path "${dir.path}" has ".." after a symbolic link, so it does not name one folder; choose the folder itself`
      )
    }
    if (this.samePath(stored, this.skillsDir)) {
      throw new Error('Cannot add the default skills directory')
    }

    const config = this.readConfig()
    const shared = this.sharedDirs(config).find((d) => this.samePath(d.path, stored))
    if (shared) {
      throw new Error(`${shared.label} is a shared skills directory that ShuviX lists by itself`)
    }
    if (config.dirs.some((d) => d.name === name)) {
      throw new Error(`Directory name "${name}" already exists`)
    }
    if (config.dirs.some((d) => this.samePath(d.path, stored))) {
      throw new Error(`Directory path "${dir.path}" already added`)
    }

    config.dirs.push({ name, path: stored })
    this.writeConfig(config)
  }

  removeExternalDir(rawName: string): boolean {
    const name = rawName.trim()
    const config = this.readConfig()
    if (!config.dirs.some((d) => d.name === name)) return false
    const prefix = `${name}:`
    config.dirs = config.dirs.filter((d) => d.name !== name)
    config.disabled = config.disabled.filter((n) => !n.startsWith(prefix))
    config.disabledDirs = config.disabledDirs.filter((d) => d !== name)
    this.writeConfig(config)
    return true
  }

  setGroupEnabled(dirName: string, isEnabled: boolean): void {
    const config = this.readConfig()
    if (this.isSharedKey(config, dirName)) {
      config.enabledDirs = config.enabledDirs.filter((n) => n !== dirName)
      if (isEnabled) config.enabledDirs.push(dirName)
    } else if (isEnabled) {
      config.disabledDirs = config.disabledDirs.filter((n) => n !== dirName)
    } else if (!config.disabledDirs.includes(dirName)) {
      config.disabledDirs.push(dirName)
    }
    this.writeConfig(config)
  }
}
