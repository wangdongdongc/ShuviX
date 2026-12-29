/**
 * SkillService — 桌面 Skill 注册表宿主适配（业务逻辑单一真源见 `@shuvix/agent-runtime` `SkillRegistryCore`）。
 *
 * 执行面 / 控制面分离：
 * - **内置技能（`builtin`）**：纯提示散文，随控制面应用包发布（`Resources/skills/<lang>/`），由控制面只读扫描；
 * - **用户 / 共用 / 外部 / 项目级技能**：现代 Skill 常附带可执行 CLI/脚本，属于**执行面资源**。
 *   - 桌面本机模式：默认执行环境即宿主机，同步/异步均直读本机目录（与既有行为完全一致）；
 *   - 外部 `shuvix-execd` 模式（Docker 双容器 / 宿主机独立 `execd`）：异步方法经 `getDefaultExecClient()`
 *     扫描与读写执行环境里的 `~/.shuvix/skills`、`~/.claude/skills`、`~/.agents/skills`、外部目录与
 *     `<project>/.claude/skills`；启用开关与外部目录清单仍保存在控制面 `.config.json`。
 */
import { existsSync, mkdirSync } from 'node:fs'
import { posix as posixPath } from 'node:path'
import i18next from 'i18next'
import {
  BUILTIN_SKILL_DIR_NAME,
  SHARED_SKILL_DIR_SPECS,
  SkillRegistryCore,
  parseSkillMarkdown,
  type ParsedSkillMarkdown,
  type SkillSource
} from '@shuvix/agent-runtime'
import { builtinSkillCopy } from '@shuvix/chat-protocol/builtinExtensionCopy'
import type { SlashCommand } from '@shuvix/chat-protocol/types/slashCommand'
import type { ExecClient, SysInfo } from '@shuvix/exec-client'
import type { Skill, SkillDir, SkillGroup, SkillUpdateParams } from '../types'
import { getBuiltinSkillsDir, getDefaultSkillsDir, getSharedSkillsDirs } from '../utils/paths'
import {
  getDefaultExecClient,
  isExternalDefaultExecd,
  peekDefaultExecSysInfo
} from '../utils/execd/defaultExecClient'
import { resolveDefaultExecdConfig } from '../utils/execd/defaultExecdConfig'
import { appEventBus } from '../utils/appEventBus'
import { nodeRegistryFs } from '../utils/nodeRegistryFs'
import { createLogger } from '../logger'

const log = createLogger('SkillService')

export type { ParsedSkillMarkdown }

interface SkillConfig {
  disabled: string[]
  disabledDirs: string[]
  enabledDirs: string[]
  dirs: SkillDir[]
}

interface SharedSkillDir {
  name: 'claude' | 'agents'
  path: string
  label: string
}

const RESERVED_DIR_NAMES = new Set<string>([
  'default',
  BUILTIN_SKILL_DIR_NAME,
  'project',
  ...SHARED_SKILL_DIR_SPECS.map((d) => d.name)
])

const MAX_SKILL_MD_BYTES = 512 * 1024
const encoder = new TextEncoder()
const decoder = new TextDecoder('utf-8')

function normalizePosix(p: string): string {
  const norm = posixPath.normalize(p)
  return norm.length > 1 ? norm.replace(/\/+$/, '') : norm
}

function buildSkillFromRaw(
  raw: string,
  basePath: string,
  dirEntryName: string,
  source: SkillSource,
  config: SkillConfig,
  dirName?: string
): Skill {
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

async function readExecTextFile(client: ExecClient, filePath: string): Promise<string | null> {
  try {
    const res = await client.readBytes(filePath, 0, MAX_SKILL_MD_BYTES)
    if (res.eof) {
      return decoder.decode(res.data)
    }
    const chunks: Uint8Array[] = [res.data]
    let total = res.data.byteLength
    let offset = res.data.byteLength
    while (offset < res.total_size && total < 2 * 1024 * 1024) {
      const next = await client.readBytes(filePath, offset, MAX_SKILL_MD_BYTES)
      if (next.data.byteLength === 0) break
      chunks.push(next.data)
      total += next.data.byteLength
      offset += next.data.byteLength
      if (next.eof) break
    }
    const merged = new Uint8Array(total)
    let pos = 0
    for (const c of chunks) {
      merged.set(c, pos)
      pos += c.byteLength
    }
    return decoder.decode(merged)
  } catch {
    return null
  }
}

async function scanExecSkillsDir(
  client: ExecClient,
  dir: string,
  source: SkillSource,
  config: SkillConfig,
  dirName?: string
): Promise<Skill[]> {
  let entries: Awaited<ReturnType<ExecClient['readdir']>>
  try {
    entries = await client.readdir(dir)
  } catch {
    return []
  }

  const dirs = entries.filter((e) => e.is_dir && !e.name.startsWith('.'))
  const loaded = await Promise.all(
    dirs.map(async (entry) => {
      const basePath = posixPath.join(dir, entry.name)
      const mdPath = posixPath.join(basePath, 'SKILL.md')
      const raw = await readExecTextFile(client, mdPath)
      if (raw === null) return null
      return buildSkillFromRaw(raw, basePath, entry.name, source, config, dirName)
    })
  )
  return loaded.filter((s): s is Skill => s !== null)
}

class SkillService {
  private readonly controlConfigDir: string
  private readonly core: SkillRegistryCore
  private cachedExecdHomeDir: string | null = null

  constructor() {
    this.controlConfigDir = getDefaultSkillsDir()
    if (!existsSync(this.controlConfigDir)) {
      mkdirSync(this.controlConfigDir, { recursive: true })
    }
    this.core = new SkillRegistryCore({
      fs: nodeRegistryFs,
      getDefaultSkillsDir: () => this.controlConfigDir,
      getBuiltinSkillsDir: () => getBuiltinSkillsDir(),
      getSharedSkillsDirs: () => getSharedSkillsDirs(),
      t: (key) => i18next.t(key),
      onChanged: () => appEventBus.publish({ type: 'skill.changed' }),
      logger: {
        warn: (msg, err) => (err === undefined ? log.warn(msg) : log.warn(msg, err))
      }
    })
  }

  // ─── 控制面配置（开关与外部目录清单） ────────────────────

  private readControlConfig(): SkillConfig {
    const configPath = nodeRegistryFs.join(this.controlConfigDir, '.config.json')
    try {
      const text = nodeRegistryFs.readText(configPath)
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
      log.warn('读取 skills 配置失败:', e)
    }
    return { disabled: [], disabledDirs: [], enabledDirs: [], dirs: [] }
  }

  private writeControlConfig(config: SkillConfig): void {
    const configPath = nodeRegistryFs.join(this.controlConfigDir, '.config.json')
    nodeRegistryFs.writeText(configPath, JSON.stringify(config, null, 2))
    appEventBus.publish({ type: 'skill.changed' })
  }

  // ─── 执行面路径解析 ─────────────────────────────────────

  private resolveExecHomeDir(sysInfo?: SysInfo | null): string {
    const home =
      sysInfo?.home_dir?.trim() ||
      peekDefaultExecSysInfo()?.home_dir?.trim() ||
      this.cachedExecdHomeDir ||
      '/home/shuvix'
    if (sysInfo?.home_dir?.trim()) {
      this.cachedExecdHomeDir = sysInfo.home_dir.trim()
    }
    return normalizePosix(home)
  }

  private resolveExecDefaultSkillsDir(sysInfo?: SysInfo | null): string {
    const explicit = resolveDefaultExecdConfig()?.skillsDir
    if (explicit) return normalizePosix(explicit)
    return posixPath.join(this.resolveExecHomeDir(sysInfo), '.shuvix', 'skills')
  }

  private resolveExecSharedDirs(config: SkillConfig, sysInfo?: SysInfo | null): SharedSkillDir[] {
    const home = this.resolveExecHomeDir(sysInfo)
    const map: Record<'claude' | 'agents', string> = {
      claude: posixPath.join(home, '.claude', 'skills'),
      agents: posixPath.join(home, '.agents', 'skills')
    }
    const out: SharedSkillDir[] = []
    for (const spec of SHARED_SKILL_DIR_SPECS) {
      const p = map[spec.name]
      if (config.dirs.some((x) => x.name === spec.name || normalizePosix(x.path) === p)) continue
      out.push({ ...spec, path: p })
    }
    return out
  }

  private groupSwitch(
    config: SkillConfig,
    shared: readonly SharedSkillDir[]
  ): (dirName: string) => boolean {
    const sharedSet = new Set<string>(shared.map((d) => d.name))
    return (dirName) =>
      sharedSet.has(dirName)
        ? config.enabledDirs.includes(dirName)
        : !config.disabledDirs.includes(dirName)
  }

  private scanControlBuiltinSkills(config: SkillConfig): Skill[] {
    const builtinDir = getBuiltinSkillsDir()
    if (!nodeRegistryFs.exists(builtinDir)) return []
    let entries: string[]
    try {
      entries = nodeRegistryFs.listDirs(builtinDir)
    } catch {
      return []
    }
    const out: Skill[] = []
    for (const entry of entries) {
      if (entry.startsWith('.')) continue
      const basePath = nodeRegistryFs.join(builtinDir, entry)
      const mdPath = nodeRegistryFs.join(basePath, 'SKILL.md')
      if (!nodeRegistryFs.exists(mdPath)) continue
      const raw = nodeRegistryFs.readText(mdPath)
      if (raw === null) continue
      out.push(buildSkillFromRaw(raw, basePath, entry, 'builtin', config, BUILTIN_SKILL_DIR_NAME))
    }
    return out
  }

  // ─── 同步接口（本机模式与单测完全兼容） ──────────────────

  parseSkillMarkdown(text: string): ParsedSkillMarkdown | null {
    return this.core.parseSkillMarkdown(text)
  }

  findAll(projectPath?: string): Skill[] {
    return this.core.findAll(projectPath)
  }

  findAllGrouped(projectPath?: string): SkillGroup[] {
    return this.core.findAllGrouped(projectPath)
  }

  findEnabled(projectPath?: string): Skill[] {
    return this.core.findEnabled(projectPath)
  }

  findModelInvocable(projectPath?: string): Skill[] {
    return this.core.findModelInvocable(projectPath)
  }

  findEnabledAsCommands(projectPath?: string): SlashCommand[] {
    return this.core.findEnabledAsCommands(projectPath)
  }

  findByName(name: string, projectPath?: string): Skill | null {
    return this.core.findByName(name, projectPath)
  }

  update(params: SkillUpdateParams): void {
    this.core.update(params)
  }

  deleteDefaultSkill(name: string): void {
    this.core.deleteDefaultSkill(name)
  }

  isInsideWritableRoot(absPath: string): boolean {
    if (!isExternalDefaultExecd()) return this.core.isInsideWritableRoot(absPath)
    const config = this.readControlConfig()
    const norm = normalizePosix(absPath)
    const roots = [
      this.resolveExecDefaultSkillsDir(),
      ...config.dirs.map((d) => normalizePosix(d.path)),
      ...this.resolveExecSharedDirs(config).map((d) => normalizePosix(d.path))
    ]
    return roots.some((root) => norm.startsWith(root.endsWith('/') ? root : `${root}/`))
  }

  noteFileWritten(absPath: string): void {
    if (!this.isInsideWritableRoot(absPath)) return
    this.core.noteFileWritten(absPath)
    if (isExternalDefaultExecd()) {
      appEventBus.publish({ type: 'skill.changed' })
    }
  }

  getDefaultSkillsDir(): string {
    return isExternalDefaultExecd()
      ? this.resolveExecDefaultSkillsDir()
      : this.core.getDefaultSkillsDir()
  }

  listExternalDirs(): SkillDir[] {
    return this.core.listExternalDirs()
  }

  listSharedDirs(): SkillDir[] {
    if (!isExternalDefaultExecd()) return this.core.listSharedDirs()
    const config = this.readControlConfig()
    return this.resolveExecSharedDirs(config).map(({ name, path }) => ({ name, path }))
  }

  enabledSkillRoots(): string[] {
    if (!isExternalDefaultExecd()) return this.core.enabledSkillRoots()
    const config = this.readControlConfig()
    return [
      this.resolveExecDefaultSkillsDir(),
      ...config.dirs.filter((d) => !config.disabledDirs.includes(d.name)).map((d) => d.path),
      ...this.resolveExecSharedDirs(config)
        .filter((d) => config.enabledDirs.includes(d.name))
        .map((d) => d.path)
    ]
  }

  addExternalDir(dir: SkillDir): void {
    this.core.addExternalDir(dir)
  }

  removeExternalDir(rawName: string): boolean {
    return this.core.removeExternalDir(rawName)
  }

  setGroupEnabled(dirName: string, isEnabled: boolean): void {
    if (!isExternalDefaultExecd()) {
      this.core.setGroupEnabled(dirName, isEnabled)
      return
    }
    const config = this.readControlConfig()
    const isShared = this.resolveExecSharedDirs(config).some((d) => d.name === dirName)
    if (isShared) {
      config.enabledDirs = config.enabledDirs.filter((n) => n !== dirName)
      if (isEnabled) config.enabledDirs.push(dirName)
    } else if (isEnabled) {
      config.disabledDirs = config.disabledDirs.filter((n) => n !== dirName)
    } else if (!config.disabledDirs.includes(dirName)) {
      config.disabledDirs.push(dirName)
    }
    this.writeControlConfig(config)
  }

  // ─── 异步执行面接口（双容器 / 宿主机独立 execd / 远端会话通用） ──

  async getDefaultSkillsDirAsync(): Promise<string> {
    if (!isExternalDefaultExecd()) return this.core.getDefaultSkillsDir()
    try {
      const client = await getDefaultExecClient()
      return this.resolveExecDefaultSkillsDir(client.info)
    } catch {
      return this.resolveExecDefaultSkillsDir()
    }
  }

  async findAllAsync(projectPath?: string, projectExecClient?: ExecClient): Promise<Skill[]> {
    if (!isExternalDefaultExecd() && !projectExecClient) {
      return this.core.findAll(projectPath)
    }

    const config = this.readControlConfig()
    const allSkills: Skill[] = []

    if (!isExternalDefaultExecd()) {
      // 本机默认环境 + 远端会话项目目录：全局走本机，项目级走该会话的 ExecClient
      allSkills.push(...this.core.findAll())
      if (projectPath && projectExecClient) {
        const projectSkillsDir = posixPath.join(projectPath, '.claude', 'skills')
        const projectSkills = await scanExecSkillsDir(
          projectExecClient,
          projectSkillsDir,
          'project',
          config
        )
        if (projectSkills.length > 0) {
          const projectNames = new Set(projectSkills.map((s) => s.name))
          return [...allSkills.filter((s) => !projectNames.has(s.name)), ...projectSkills].sort(
            (a, b) => a.name.localeCompare(b.name)
          )
        }
      }
      return allSkills.sort((a, b) => a.name.localeCompare(b.name))
    }

    // 外部默认执行环境（双容器 / 宿主机独立 shuvix-execd）
    allSkills.push(...this.scanControlBuiltinSkills(config))

    let defaultClient: ExecClient | null = null
    try {
      defaultClient = await getDefaultExecClient()
    } catch (err) {
      log.warn('连接执行环境扫描 skills 失败:', err)
    }

    if (defaultClient) {
      const defaultDir = this.resolveExecDefaultSkillsDir(defaultClient.info)
      const sharedDirs = this.resolveExecSharedDirs(config, defaultClient.info)

      const [defaultSkills, ...otherBuckets] = await Promise.all([
        scanExecSkillsDir(defaultClient, defaultDir, 'default', config),
        ...sharedDirs.map((d) =>
          scanExecSkillsDir(defaultClient!, d.path, 'shared', config, d.name)
        ),
        ...config.dirs.map((d) =>
          scanExecSkillsDir(defaultClient!, d.path, 'external', config, d.name)
        )
      ])
      allSkills.push(...defaultSkills)
      for (const bucket of otherBuckets) allSkills.push(...bucket)
    }

    const projClient = projectExecClient ?? defaultClient
    if (projectPath && projClient) {
      const projectSkillsDir = posixPath.join(projectPath, '.claude', 'skills')
      const projectSkills = await scanExecSkillsDir(projClient, projectSkillsDir, 'project', config)
      if (projectSkills.length > 0) {
        const projectNames = new Set(projectSkills.map((s) => s.name))
        return [...allSkills.filter((s) => !projectNames.has(s.name)), ...projectSkills].sort(
          (a, b) => a.name.localeCompare(b.name)
        )
      }
    }

    return allSkills.sort((a, b) => a.name.localeCompare(b.name))
  }

  async findAllGroupedAsync(
    projectPath?: string,
    projectExecClient?: ExecClient
  ): Promise<SkillGroup[]> {
    if (!isExternalDefaultExecd() && !projectExecClient) {
      return this.core.findAllGrouped(projectPath)
    }

    const config = this.readControlConfig()
    const groups: SkillGroup[] = []

    let defaultClient: ExecClient | null = null
    if (isExternalDefaultExecd()) {
      try {
        defaultClient = await getDefaultExecClient()
      } catch (err) {
        log.warn('连接执行环境分组扫描 skills 失败:', err)
      }
    }

    const defaultDir = isExternalDefaultExecd()
      ? this.resolveExecDefaultSkillsDir(defaultClient?.info)
      : this.core.getDefaultSkillsDir()
    const sharedDirs = isExternalDefaultExecd()
      ? this.resolveExecSharedDirs(config, defaultClient?.info)
      : this.core.listSharedDirs().map((d) => ({
          name: d.name as 'claude' | 'agents',
          path: d.path,
          label: SHARED_SKILL_DIR_SPECS.find((s) => s.name === d.name)?.label ?? d.path
        }))
    const isGroupEnabled = this.groupSwitch(config, sharedDirs)

    const builtinSkills = this.scanControlBuiltinSkills(config).sort((a, b) =>
      a.name.localeCompare(b.name)
    )
    if (builtinSkills.length > 0) {
      groups.push({
        dirName: BUILTIN_SKILL_DIR_NAME,
        dirPath: getBuiltinSkillsDir(),
        isDefault: false,
        isShared: false,
        isEnabled: isGroupEnabled(BUILTIN_SKILL_DIR_NAME),
        skills: builtinSkills
      })
    }

    if (defaultClient) {
      const [defaultSkills, sharedBuckets, externalBuckets] = await Promise.all([
        scanExecSkillsDir(defaultClient, defaultDir, 'default', config),
        Promise.all(
          sharedDirs.map(async (d) => ({
            dir: d,
            skills: await scanExecSkillsDir(defaultClient!, d.path, 'shared', config, d.name)
          }))
        ),
        Promise.all(
          config.dirs.map(async (d) => ({
            dir: d,
            skills: await scanExecSkillsDir(defaultClient!, d.path, 'external', config, d.name)
          }))
        )
      ])

      groups.push({
        dirName: 'default',
        dirPath: defaultDir,
        isDefault: true,
        isShared: false,
        isEnabled: isGroupEnabled('default'),
        skills: defaultSkills.sort((a, b) => a.name.localeCompare(b.name))
      })

      for (const { dir, skills } of sharedBuckets) {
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

      for (const { dir, skills } of externalBuckets) {
        groups.push({
          dirName: dir.name,
          dirPath: dir.path,
          isDefault: false,
          isShared: false,
          isEnabled: isGroupEnabled(dir.name),
          skills: skills.sort((a, b) => a.name.localeCompare(b.name))
        })
      }
    } else if (isExternalDefaultExecd()) {
      groups.push({
        dirName: 'default',
        dirPath: defaultDir,
        isDefault: true,
        isShared: false,
        isEnabled: isGroupEnabled('default'),
        skills: []
      })
    } else {
      // 本机默认环境 + 远端会话（projectExecClient 非空）：全局沿用本机分组（跳过上面已加的 builtin），再追加远端项目级技能
      groups.push(...this.core.findAllGrouped().filter((g) => g.dirName !== BUILTIN_SKILL_DIR_NAME))
    }

    const projClient = projectExecClient ?? defaultClient
    if (projectPath && projClient) {
      const projectSkillsDir = posixPath.join(projectPath, '.claude', 'skills')
      const projectSkills = await scanExecSkillsDir(projClient, projectSkillsDir, 'project', config)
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

  async findEnabledAsync(projectPath?: string, projectExecClient?: ExecClient): Promise<Skill[]> {
    if (!isExternalDefaultExecd() && !projectExecClient) {
      return this.core.findEnabled(projectPath)
    }
    const config = this.readControlConfig()
    const shared: SharedSkillDir[] = isExternalDefaultExecd()
      ? this.resolveExecSharedDirs(config)
      : this.core.listSharedDirs().map((d) => ({
          name: d.name as 'claude' | 'agents',
          path: d.path,
          label: SHARED_SKILL_DIR_SPECS.find((s) => s.name === d.name)?.label ?? d.path
        }))
    const isGroupEnabled = this.groupSwitch(config, shared)
    const all = await this.findAllAsync(projectPath, projectExecClient)
    return all.filter((s) => {
      if (!s.isEnabled) return false
      const groupKey =
        s.source === 'default' ? 'default' : s.source === 'project' ? 'project' : (s.dirName ?? '')
      return isGroupEnabled(groupKey)
    })
  }

  async findModelInvocableAsync(
    projectPath?: string,
    projectExecClient?: ExecClient
  ): Promise<Skill[]> {
    const enabled = await this.findEnabledAsync(projectPath, projectExecClient)
    return enabled.filter((s) => !s.disableModelInvocation)
  }

  async findEnabledAsCommandsAsync(
    projectPath?: string,
    projectExecClient?: ExecClient
  ): Promise<SlashCommand[]> {
    if (!isExternalDefaultExecd() && !projectExecClient) {
      return this.core.findEnabledAsCommands(projectPath)
    }
    const enabled = await this.findEnabledAsync(projectPath, projectExecClient)
    return enabled
      .filter((s) => s.userInvocable !== false)
      .map((s) => {
        const baseDir = s.basePath
        const body = s.content.trim()
        const template = `Base directory for this skill: ${baseDir}\n\n${body}`.replaceAll(
          '${CLAUDE_SKILL_DIR}',
          baseDir
        )
        const copy =
          s.source === 'builtin' ? builtinSkillCopy(s.name, (k) => i18next.t(k)) : undefined
        const description = copy?.hint ?? s.description
        return {
          commandId: s.name,
          name: s.name,
          description,
          template,
          filePath: posixPath.join(baseDir, 'SKILL.md'),
          kind: 'skill'
        }
      })
  }

  async findByNameAsync(
    name: string,
    projectPath?: string,
    projectExecClient?: ExecClient
  ): Promise<Skill | null> {
    const all = await this.findAllAsync(projectPath, projectExecClient)
    return all.find((s) => s.name === name) ?? null
  }

  async updateAsync(params: SkillUpdateParams): Promise<void> {
    if (!isExternalDefaultExecd()) {
      this.core.update(params)
      return
    }
    if (params.isEnabled !== undefined) {
      const config = this.readControlConfig()
      if (params.isEnabled) {
        config.disabled = config.disabled.filter((n) => n !== params.name)
      } else if (!config.disabled.includes(params.name)) {
        config.disabled.push(params.name)
      }
      this.writeControlConfig(config)
    }

    if (params.description !== undefined || params.content !== undefined) {
      const skill = await this.findByNameAsync(params.name)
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
      const client = await getDefaultExecClient()
      await client.writeBytes(posixPath.join(skill.basePath, 'SKILL.md'), encoder.encode(md), {
        createDirs: true,
        atomic: true
      })
      appEventBus.publish({ type: 'skill.changed' })
    }
  }

  async deleteDefaultSkillAsync(name: string): Promise<void> {
    if (!isExternalDefaultExecd()) {
      this.core.deleteDefaultSkill(name)
      return
    }
    const skill = await this.findByNameAsync(name)
    if (!skill || skill.source !== 'default') {
      throw new Error(`Skill "${name}" not found in the default skills directory`)
    }
    const client = await getDefaultExecClient()
    const parent = this.resolveExecDefaultSkillsDir(client.info)
    const dir = normalizePosix(skill.basePath)
    if (posixPath.dirname(dir) !== parent || dir === parent) {
      throw new Error(`Refusing to delete outside the default skills directory: ${dir}`)
    }
    await client.remove(dir, { recursive: true }).catch(() => undefined)

    const config = this.readControlConfig()
    config.disabled = config.disabled.filter((n) => n !== name)
    this.writeControlConfig(config)
  }

  async addExternalDirAsync(dir: SkillDir): Promise<void> {
    if (!isExternalDefaultExecd()) {
      this.core.addExternalDir(dir)
      return
    }
    const name = dir.name.trim()
    if (!name) throw new Error('Directory name is required')
    if (name.includes(':')) throw new Error('Directory name cannot contain ":"')
    if (RESERVED_DIR_NAMES.has(name)) throw new Error(`Directory name "${name}" is reserved`)

    const client = await getDefaultExecClient()
    const st = await client.stat(dir.path)
    if (!st.exists || !st.is_dir) {
      throw new Error(`Directory does not exist: ${dir.path}`)
    }

    const stored = normalizePosix(dir.path)
    const [realStored, realRaw] = await Promise.all([
      client.realpath(stored, true).catch(() => stored),
      client.realpath(dir.path, true).catch(() => dir.path)
    ])
    if (realStored !== realRaw) {
      throw new Error(
        `Directory path "${dir.path}" has ".." after a symbolic link, so it does not name one folder; choose the folder itself`
      )
    }

    const defaultDir = this.resolveExecDefaultSkillsDir(client.info)
    const realDefaultDir = await client.realpath(defaultDir, true).catch(() => defaultDir)
    if (stored === defaultDir || realStored === realDefaultDir) {
      throw new Error('Cannot add the default skills directory')
    }

    const config = this.readControlConfig()
    const sharedDirs = this.resolveExecSharedDirs(config, client.info)
    for (const d of sharedDirs) {
      const normShared = normalizePosix(d.path)
      const realShared = await client.realpath(normShared, true).catch(() => normShared)
      if (normShared === stored || realShared === realStored) {
        throw new Error(`${d.label} is a shared skills directory that ShuviX lists by itself`)
      }
    }
    if (config.dirs.some((d) => d.name === name)) {
      throw new Error(`Directory name "${name}" already exists`)
    }
    for (const d of config.dirs) {
      const normExisting = normalizePosix(d.path)
      const realExisting = await client.realpath(normExisting, true).catch(() => normExisting)
      if (normExisting === stored || realExisting === realStored) {
        throw new Error(`Directory path "${dir.path}" already added`)
      }
    }

    config.dirs.push({ name, path: stored })
    this.writeControlConfig(config)
  }
}

export const skillService = new SkillService()
