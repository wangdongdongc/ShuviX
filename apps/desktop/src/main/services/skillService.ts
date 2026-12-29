/**
 * SkillService — 桌面 Skill 注册表宿主适配（业务逻辑单一真源见 `@shuvix/agent-runtime` `SkillRegistryCore`）。
 *
 * 执行面 / 控制面分离（按 `envId` 彻底隔离）：
 * - **内置技能（`builtin`）**：纯提示散文，随控制面应用包发布（`Resources/skills/<lang>/`），由控制面只读扫描，
 *   开关存放在控制面顶层 `.config.json` 中，跨一切执行环境共享；
 * - **用户 / 共用 / 外部 / 项目级技能**：现代 Skill 常附带可执行 CLI/脚本，归属于各自执行环境（`envId`）：
 *   - 默认环境（`HOST_ENVIRONMENT_ID = 'host'`）：桌面本机走本地目录，外部 `shuvix-execd` 模式走 `getDefaultExecClient()`；
 *   - 非默认运行环境（如 `unkernel` 或后续自定义 `remote`）：经 `runtimeDriverRegistry` 持有对应环境的 `ExecClient` 扫描/读写，
 *     且 UI 查询（`listByEnvAsync`）绝不隐式冷启动已停止的 VM；
 *   - 启用开关与外部目录清单按 `envId` 存放在控制面 `.config.json`（默认环境沿用顶层字段，向后兼容零迁移）。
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
import { HOST_ENVIRONMENT_ID } from '@shuvix/chat-protocol/runtimeEnvironment'
import type { SlashCommand } from '@shuvix/chat-protocol/types/slashCommand'
import type { ExecClient, SysInfo } from '@shuvix/exec-client'
import type { EnvSkillsResult, Skill, SkillDir, SkillGroup, SkillUpdateParams } from '../types'
import { getBuiltinSkillsDir, getDefaultSkillsDir, getSharedSkillsDirs } from '../utils/paths'
import {
  getDefaultExecClient,
  isExternalDefaultExecd,
  peekDefaultExecSysInfo
} from '../utils/execd/defaultExecClient'
import { resolveDefaultExecdConfig } from '../utils/execd/defaultExecdConfig'
import { appEventBus } from '../utils/appEventBus'
import { nodeRegistryFs } from '../utils/nodeRegistryFs'
import { runtimeEnvStore } from './runtimeEnv'
import { runtimeDriverRegistry } from './runtimeEnv/driver'
import { createLogger } from '../logger'

const log = createLogger('SkillService')

export type { ParsedSkillMarkdown }

interface EnvSkillConfig {
  disabled: string[]
  disabledDirs: string[]
  enabledDirs: string[]
  dirs: SkillDir[]
}

interface SkillConfigFile extends EnvSkillConfig {
  environments?: Record<string, EnvSkillConfig>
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

function normalizeEnvId(envId?: string): string {
  const trimmed = envId?.trim()
  return trimmed || HOST_ENVIRONMENT_ID
}

function emptyEnvConfig(): EnvSkillConfig {
  return { disabled: [], disabledDirs: [], enabledDirs: [], dirs: [] }
}

function sanitizeEnvConfig(raw: Partial<EnvSkillConfig> | undefined): EnvSkillConfig {
  return {
    disabled: Array.isArray(raw?.disabled) ? [...raw.disabled] : [],
    disabledDirs: Array.isArray(raw?.disabledDirs) ? [...raw.disabledDirs] : [],
    enabledDirs: Array.isArray(raw?.enabledDirs) ? [...raw.enabledDirs] : [],
    dirs: Array.isArray(raw?.dirs) ? raw.dirs.map((d) => ({ name: d.name, path: d.path })) : []
  }
}

function buildSkillFromRaw(
  raw: string,
  basePath: string,
  dirEntryName: string,
  source: SkillSource,
  config: EnvSkillConfig,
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
  config: EnvSkillConfig,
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
  private readonly cachedExecdHomeByEnv = new Map<string, string>()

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

  // ─── 控制面配置（内置开关 + 按 envId 隔离的执行面开关与外部目录清单） ──

  private readConfigFile(): SkillConfigFile {
    const configPath = nodeRegistryFs.join(this.controlConfigDir, '.config.json')
    try {
      const text = nodeRegistryFs.readText(configPath)
      if (text !== null) {
        const raw = JSON.parse(text) as Partial<SkillConfigFile>
        const environments: Record<string, EnvSkillConfig> = {}
        if (raw.environments && typeof raw.environments === 'object') {
          for (const [id, cfg] of Object.entries(raw.environments)) {
            if (id && id !== HOST_ENVIRONMENT_ID && cfg && typeof cfg === 'object') {
              environments[id] = sanitizeEnvConfig(cfg)
            }
          }
        }
        return {
          ...sanitizeEnvConfig(raw),
          ...(Object.keys(environments).length > 0 ? { environments } : {})
        }
      }
    } catch (e) {
      log.warn('读取 skills 配置失败:', e)
    }
    return emptyEnvConfig()
  }

  private writeConfigFile(file: SkillConfigFile): void {
    const configPath = nodeRegistryFs.join(this.controlConfigDir, '.config.json')
    nodeRegistryFs.writeText(configPath, JSON.stringify(file, null, 2))
    appEventBus.publish({ type: 'skill.changed' })
  }

  private envConfigOf(file: SkillConfigFile, envId: string): EnvSkillConfig {
    if (envId === HOST_ENVIRONMENT_ID) return file
    return file.environments?.[envId] ?? emptyEnvConfig()
  }

  private withEnvConfig(
    file: SkillConfigFile,
    envId: string,
    mutate: (cfg: EnvSkillConfig) => void
  ): SkillConfigFile {
    if (envId === HOST_ENVIRONMENT_ID) {
      const next: SkillConfigFile = {
        ...sanitizeEnvConfig(file),
        ...(file.environments ? { environments: { ...file.environments } } : {})
      }
      mutate(next)
      return next
    }
    const environments = { ...(file.environments ?? {}) }
    const nextEnv = sanitizeEnvConfig(environments[envId])
    mutate(nextEnv)
    environments[envId] = nextEnv
    return {
      ...sanitizeEnvConfig(file),
      environments
    }
  }

  /** 删除运行环境时同步清除该环境专属的技能配置 */
  removeEnvConfig(envId: string): void {
    const id = normalizeEnvId(envId)
    if (id === HOST_ENVIRONMENT_ID) return
    const file = this.readConfigFile()
    if (!file.environments || !(id in file.environments)) return
    const nextEnvs = { ...file.environments }
    delete nextEnvs[id]
    this.cachedExecdHomeByEnv.delete(id)
    const nextFile: SkillConfigFile = {
      ...sanitizeEnvConfig(file),
      ...(Object.keys(nextEnvs).length > 0 ? { environments: nextEnvs } : {})
    }
    this.writeConfigFile(nextFile)
  }

  // ─── 执行面路径与 ExecClient 解析 ────────────────────────

  private usesExecdForEnv(envId: string): boolean {
    return envId !== HOST_ENVIRONMENT_ID || isExternalDefaultExecd()
  }

  private resolveExecHomeDir(envId: string, sysInfo?: SysInfo | null): string {
    const fromSys = sysInfo?.home_dir?.trim()
    if (fromSys) {
      this.cachedExecdHomeByEnv.set(envId, fromSys)
      return normalizePosix(fromSys)
    }
    if (envId === HOST_ENVIRONMENT_ID) {
      const peek = peekDefaultExecSysInfo()?.home_dir?.trim()
      if (peek) {
        this.cachedExecdHomeByEnv.set(envId, peek)
        return normalizePosix(peek)
      }
    }
    const cached = this.cachedExecdHomeByEnv.get(envId)
    if (cached) return normalizePosix(cached)
    return envId === HOST_ENVIRONMENT_ID ? '/home/shuvix' : '/root'
  }

  private resolveExecDefaultSkillsDir(envId: string, sysInfo?: SysInfo | null): string {
    if (envId === HOST_ENVIRONMENT_ID) {
      const explicit = resolveDefaultExecdConfig()?.skillsDir
      if (explicit) return normalizePosix(explicit)
    }
    return posixPath.join(this.resolveExecHomeDir(envId, sysInfo), '.shuvix', 'skills')
  }

  private resolveExecSharedDirs(
    envId: string,
    config: EnvSkillConfig,
    sysInfo?: SysInfo | null
  ): SharedSkillDir[] {
    const home = this.resolveExecHomeDir(envId, sysInfo)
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
    config: EnvSkillConfig,
    shared: readonly SharedSkillDir[]
  ): (dirName: string) => boolean {
    const sharedSet = new Set<string>(shared.map((d) => d.name))
    return (dirName) =>
      sharedSet.has(dirName)
        ? config.enabledDirs.includes(dirName)
        : !config.disabledDirs.includes(dirName)
  }

  /**
   * 解析指定运行环境的 ExecClient（仅当 usesExecdForEnv(envId) 为 true 时调用）：
   * - 默认外部环境：尝试连接 `getDefaultExecClient()`；
   * - 非默认环境（如 unkernel）：读取 driver 现有连接；**未运行时返回 offline，绝不隐式冷启动 VM**。
   */
  private async resolveClientForEnv(
    envId: string,
    overrideClient?: ExecClient
  ): Promise<
    { ok: true; client: ExecClient } | { ok: false; state: 'offline' | 'error'; error?: string }
  > {
    if (overrideClient) return { ok: true, client: overrideClient }
    if (envId === HOST_ENVIRONMENT_ID) {
      try {
        const client = await getDefaultExecClient()
        return { ok: true, client }
      } catch (err) {
        return {
          ok: false,
          state: 'error',
          error: err instanceof Error ? err.message : String(err)
        }
      }
    }
    const env = runtimeEnvStore.get(envId)
    if (!env) {
      return { ok: false, state: 'error', error: `Runtime environment not found: ${envId}` }
    }
    const driver = runtimeDriverRegistry.get(env.kind)
    const client = driver?.getClient(envId)
    if (!client || client.isClosed) {
      return { ok: false, state: 'offline' }
    }
    return { ok: true, client }
  }

  private scanControlBuiltinSkills(topConfig: EnvSkillConfig): Skill[] {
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
      out.push(
        buildSkillFromRaw(raw, basePath, entry, 'builtin', topConfig, BUILTIN_SKILL_DIR_NAME)
      )
    }
    return out
  }

  // ─── 纯控制面：内置技能列表（资料库 → 配置 → 内置技能） ───

  findBuiltinGrouped(): SkillGroup[] {
    const topConfig = this.readConfigFile()
    const builtinSkills = this.scanControlBuiltinSkills(topConfig).sort((a, b) =>
      a.name.localeCompare(b.name)
    )
    if (builtinSkills.length === 0) return []
    return [
      {
        dirName: BUILTIN_SKILL_DIR_NAME,
        dirPath: getBuiltinSkillsDir(),
        isDefault: false,
        isShared: false,
        isEnabled: !topConfig.disabledDirs.includes(BUILTIN_SKILL_DIR_NAME),
        skills: builtinSkills
      }
    ]
  }

  // ─── 执行环境面：按 envId 列出该环境的自定义技能（不含 builtin） ──

  async listByEnvAsync(envId?: string, overrideClient?: ExecClient): Promise<EnvSkillsResult> {
    const id = normalizeEnvId(envId)
    const file = this.readConfigFile()
    const envConfig = this.envConfigOf(file, id)

    if (!this.usesExecdForEnv(id) && !overrideClient) {
      const all = this.core.findAllGrouped()
      const groups = all.filter((g) => g.dirName !== BUILTIN_SKILL_DIR_NAME)
      return {
        envId: id,
        state: 'ready',
        defaultDir: this.core.getDefaultSkillsDir(),
        groups
      }
    }

    const resolved = await this.resolveClientForEnv(id, overrideClient)
    if (!resolved.ok) {
      // 离线/断连态仍返回已登记的外部目录条目（空技能列表），便于用户清理无效目录
      const offlineExternal: SkillGroup[] = envConfig.dirs.map((d) => ({
        dirName: d.name,
        dirPath: d.path,
        isDefault: false,
        isShared: false,
        isEnabled: !envConfig.disabledDirs.includes(d.name),
        skills: []
      }))
      return {
        envId: id,
        state: resolved.state,
        groups: offlineExternal,
        ...(resolved.error ? { error: resolved.error } : {})
      }
    }

    const client = resolved.client
    const defaultDir = this.resolveExecDefaultSkillsDir(id, client.info)
    const sharedDirs = this.resolveExecSharedDirs(id, envConfig, client.info)
    const isGroupEnabled = this.groupSwitch(envConfig, sharedDirs)

    const [defaultSkills, sharedBuckets, externalBuckets] = await Promise.all([
      scanExecSkillsDir(client, defaultDir, 'default', envConfig),
      Promise.all(
        sharedDirs.map(async (d) => ({
          dir: d,
          skills: await scanExecSkillsDir(client, d.path, 'shared', envConfig, d.name)
        }))
      ),
      Promise.all(
        envConfig.dirs.map(async (d) => ({
          dir: d,
          skills: await scanExecSkillsDir(client, d.path, 'external', envConfig, d.name)
        }))
      )
    ])

    const groups: SkillGroup[] = [
      {
        dirName: 'default',
        dirPath: defaultDir,
        isDefault: true,
        isShared: false,
        isEnabled: isGroupEnabled('default'),
        skills: defaultSkills.sort((a, b) => a.name.localeCompare(b.name))
      }
    ]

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

    return {
      envId: id,
      state: 'ready',
      defaultDir,
      groups
    }
  }

  // ─── 同步接口（本机模式与既有单测完全兼容） ──────────────────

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

  isInsideWritableRoot(absPath: string, envId?: string): boolean {
    const id = normalizeEnvId(envId)
    if (!this.usesExecdForEnv(id)) return this.core.isInsideWritableRoot(absPath)
    const file = this.readConfigFile()
    const envConfig = this.envConfigOf(file, id)
    const norm = normalizePosix(absPath)
    const roots = [
      this.resolveExecDefaultSkillsDir(id),
      ...envConfig.dirs.map((d) => normalizePosix(d.path)),
      ...this.resolveExecSharedDirs(id, envConfig).map((d) => normalizePosix(d.path))
    ]
    return roots.some((root) => norm.startsWith(root.endsWith('/') ? root : `${root}/`))
  }

  noteFileWritten(absPath: string, envId?: string): void {
    const id = normalizeEnvId(envId)
    if (!this.isInsideWritableRoot(absPath, id)) return
    this.core.noteFileWritten(absPath)
    if (this.usesExecdForEnv(id)) {
      appEventBus.publish({ type: 'skill.changed' })
    }
  }

  getDefaultSkillsDir(envId?: string): string {
    const id = normalizeEnvId(envId)
    return this.usesExecdForEnv(id)
      ? this.resolveExecDefaultSkillsDir(id)
      : this.core.getDefaultSkillsDir()
  }

  listExternalDirs(envId?: string): SkillDir[] {
    const id = normalizeEnvId(envId)
    if (id === HOST_ENVIRONMENT_ID) return this.core.listExternalDirs()
    return this.envConfigOf(this.readConfigFile(), id).dirs
  }

  listSharedDirs(envId?: string): SkillDir[] {
    const id = normalizeEnvId(envId)
    if (!this.usesExecdForEnv(id)) return this.core.listSharedDirs()
    const envConfig = this.envConfigOf(this.readConfigFile(), id)
    return this.resolveExecSharedDirs(id, envConfig).map(({ name, path }) => ({ name, path }))
  }

  enabledSkillRoots(envId?: string): string[] {
    const id = normalizeEnvId(envId)
    if (!this.usesExecdForEnv(id)) return this.core.enabledSkillRoots()
    const envConfig = this.envConfigOf(this.readConfigFile(), id)
    return [
      this.resolveExecDefaultSkillsDir(id),
      ...envConfig.dirs.filter((d) => !envConfig.disabledDirs.includes(d.name)).map((d) => d.path),
      ...this.resolveExecSharedDirs(id, envConfig)
        .filter((d) => envConfig.enabledDirs.includes(d.name))
        .map((d) => d.path)
    ]
  }

  addExternalDir(dir: SkillDir): void {
    this.core.addExternalDir(dir)
  }

  removeExternalDir(rawName: string, envId?: string): boolean {
    const id = normalizeEnvId(envId)
    if (id === HOST_ENVIRONMENT_ID) {
      return this.core.removeExternalDir(rawName)
    }
    const name = rawName.trim()
    const file = this.readConfigFile()
    const envConfig = this.envConfigOf(file, id)
    if (!envConfig.dirs.some((d) => d.name === name)) return false
    const prefix = `${name}:`
    const nextFile = this.withEnvConfig(file, id, (cfg) => {
      cfg.dirs = cfg.dirs.filter((d) => d.name !== name)
      cfg.disabled = cfg.disabled.filter((n) => !n.startsWith(prefix))
      cfg.disabledDirs = cfg.disabledDirs.filter((d) => d !== name)
    })
    this.writeConfigFile(nextFile)
    return true
  }

  setGroupEnabled(dirName: string, isEnabled: boolean, envId?: string): void {
    const id = normalizeEnvId(envId)
    if (dirName === BUILTIN_SKILL_DIR_NAME) {
      if (!isExternalDefaultExecd()) {
        this.core.setGroupEnabled(dirName, isEnabled)
        return
      }
      const file = this.readConfigFile()
      const nextFile = this.withEnvConfig(file, HOST_ENVIRONMENT_ID, (cfg) => {
        if (isEnabled) {
          cfg.disabledDirs = cfg.disabledDirs.filter((n) => n !== BUILTIN_SKILL_DIR_NAME)
        } else if (!cfg.disabledDirs.includes(BUILTIN_SKILL_DIR_NAME)) {
          cfg.disabledDirs.push(BUILTIN_SKILL_DIR_NAME)
        }
      })
      this.writeConfigFile(nextFile)
      return
    }

    if (id === HOST_ENVIRONMENT_ID && !isExternalDefaultExecd()) {
      this.core.setGroupEnabled(dirName, isEnabled)
      return
    }

    const file = this.readConfigFile()
    const envConfig = this.envConfigOf(file, id)
    const isShared = this.resolveExecSharedDirs(id, envConfig).some((d) => d.name === dirName)
    const nextFile = this.withEnvConfig(file, id, (cfg) => {
      if (isShared) {
        cfg.enabledDirs = cfg.enabledDirs.filter((n) => n !== dirName)
        if (isEnabled) cfg.enabledDirs.push(dirName)
      } else if (isEnabled) {
        cfg.disabledDirs = cfg.disabledDirs.filter((n) => n !== dirName)
      } else if (!cfg.disabledDirs.includes(dirName)) {
        cfg.disabledDirs.push(dirName)
      }
    })
    this.writeConfigFile(nextFile)
  }

  // ─── 异步执行面接口（双容器 / 宿主机独立 execd / 多运行环境通用） ──

  async getDefaultSkillsDirAsync(envId?: string, overrideClient?: ExecClient): Promise<string> {
    const id = normalizeEnvId(envId)
    if (!this.usesExecdForEnv(id) && !overrideClient) return this.core.getDefaultSkillsDir()
    const resolved = await this.resolveClientForEnv(id, overrideClient)
    return this.resolveExecDefaultSkillsDir(id, resolved.ok ? resolved.client.info : null)
  }

  async findAllAsync(
    projectPath?: string,
    projectExecClient?: ExecClient,
    envId?: string
  ): Promise<Skill[]> {
    const id = normalizeEnvId(envId)
    if (id === HOST_ENVIRONMENT_ID && !isExternalDefaultExecd() && !projectExecClient) {
      return this.core.findAll(projectPath)
    }

    const file = this.readConfigFile()
    const envConfig = this.envConfigOf(file, id)
    const allSkills: Skill[] = []

    if (id === HOST_ENVIRONMENT_ID && !isExternalDefaultExecd()) {
      // 本机默认环境 + 显式传入远端 projectExecClient：全局走本机，项目级经 projectExecClient 扫描
      allSkills.push(...this.core.findAll())
      if (projectPath && projectExecClient) {
        const projectSkillsDir = posixPath.join(projectPath, '.claude', 'skills')
        const projectSkills = await scanExecSkillsDir(
          projectExecClient,
          projectSkillsDir,
          'project',
          envConfig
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

    // 控制面内置技能（跨所有执行环境共享）
    allSkills.push(...this.scanControlBuiltinSkills(file))

    const resolved = await this.resolveClientForEnv(id, projectExecClient)
    const envClient = resolved.ok ? resolved.client : null

    if (envClient) {
      const defaultDir = this.resolveExecDefaultSkillsDir(id, envClient.info)
      const sharedDirs = this.resolveExecSharedDirs(id, envConfig, envClient.info)

      const [defaultSkills, ...otherBuckets] = await Promise.all([
        scanExecSkillsDir(envClient, defaultDir, 'default', envConfig),
        ...sharedDirs.map((d) => scanExecSkillsDir(envClient, d.path, 'shared', envConfig, d.name)),
        ...envConfig.dirs.map((d) =>
          scanExecSkillsDir(envClient, d.path, 'external', envConfig, d.name)
        )
      ])
      allSkills.push(...defaultSkills)
      for (const bucket of otherBuckets) allSkills.push(...bucket)
    }

    const projClient = projectExecClient ?? envClient
    if (projectPath && projClient) {
      const projectSkillsDir = posixPath.join(projectPath, '.claude', 'skills')
      const projectSkills = await scanExecSkillsDir(
        projClient,
        projectSkillsDir,
        'project',
        envConfig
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

  async findAllGroupedAsync(
    projectPath?: string,
    projectExecClient?: ExecClient,
    envId?: string
  ): Promise<SkillGroup[]> {
    const id = normalizeEnvId(envId)
    if (id === HOST_ENVIRONMENT_ID && !isExternalDefaultExecd() && !projectExecClient) {
      return this.core.findAllGrouped(projectPath)
    }

    const file = this.readConfigFile()
    const envConfig = this.envConfigOf(file, id)
    const groups: SkillGroup[] = [...this.findBuiltinGrouped()]

    if (id === HOST_ENVIRONMENT_ID && !isExternalDefaultExecd()) {
      groups.push(...this.core.findAllGrouped().filter((g) => g.dirName !== BUILTIN_SKILL_DIR_NAME))
    } else {
      const envRes = await this.listByEnvAsync(id, projectExecClient)
      if (envRes.state === 'ready') {
        groups.push(...envRes.groups)
      } else {
        groups.push({
          dirName: 'default',
          dirPath: this.resolveExecDefaultSkillsDir(id),
          isDefault: true,
          isShared: false,
          isEnabled: !envConfig.disabledDirs.includes('default'),
          skills: []
        })
        groups.push(...envRes.groups)
      }
    }

    const resolved = projectExecClient
      ? { ok: true as const, client: projectExecClient }
      : this.usesExecdForEnv(id)
        ? await this.resolveClientForEnv(id)
        : null
    const projClient = resolved && resolved.ok ? resolved.client : null
    if (projectPath && projClient) {
      const projectSkillsDir = posixPath.join(projectPath, '.claude', 'skills')
      const projectSkills = await scanExecSkillsDir(
        projClient,
        projectSkillsDir,
        'project',
        envConfig
      )
      if (projectSkills.length > 0) {
        groups.push({
          dirName: 'project',
          dirPath: projectSkillsDir,
          isDefault: false,
          isShared: false,
          isEnabled: !envConfig.disabledDirs.includes('project'),
          skills: projectSkills.sort((a, b) => a.name.localeCompare(b.name))
        })
      }
    }

    return groups
  }

  async findEnabledAsync(
    projectPath?: string,
    projectExecClient?: ExecClient,
    envId?: string
  ): Promise<Skill[]> {
    const id = normalizeEnvId(envId)
    if (id === HOST_ENVIRONMENT_ID && !isExternalDefaultExecd() && !projectExecClient) {
      return this.core.findEnabled(projectPath)
    }
    const file = this.readConfigFile()
    const envConfig = this.envConfigOf(file, id)
    const shared: SharedSkillDir[] = this.usesExecdForEnv(id)
      ? this.resolveExecSharedDirs(id, envConfig)
      : this.core.listSharedDirs().map((d) => ({
          name: d.name as 'claude' | 'agents',
          path: d.path,
          label: SHARED_SKILL_DIR_SPECS.find((s) => s.name === d.name)?.label ?? d.path
        }))
    const isEnvGroupEnabled = this.groupSwitch(envConfig, shared)
    const isBuiltinGroupEnabled = !file.disabledDirs.includes(BUILTIN_SKILL_DIR_NAME)

    const all = await this.findAllAsync(projectPath, projectExecClient, id)
    return all.filter((s) => {
      if (!s.isEnabled) return false
      if (s.source === 'builtin') return isBuiltinGroupEnabled
      const groupKey =
        s.source === 'default' ? 'default' : s.source === 'project' ? 'project' : (s.dirName ?? '')
      return isEnvGroupEnabled(groupKey)
    })
  }

  async findModelInvocableAsync(
    projectPath?: string,
    projectExecClient?: ExecClient,
    envId?: string
  ): Promise<Skill[]> {
    const enabled = await this.findEnabledAsync(projectPath, projectExecClient, envId)
    return enabled.filter((s) => !s.disableModelInvocation)
  }

  async findEnabledAsCommandsAsync(
    projectPath?: string,
    projectExecClient?: ExecClient,
    envId?: string
  ): Promise<SlashCommand[]> {
    const id = normalizeEnvId(envId)
    if (id === HOST_ENVIRONMENT_ID && !isExternalDefaultExecd() && !projectExecClient) {
      return this.core.findEnabledAsCommands(projectPath)
    }
    const enabled = await this.findEnabledAsync(projectPath, projectExecClient, id)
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
    projectExecClient?: ExecClient,
    envId?: string
  ): Promise<Skill | null> {
    const all = await this.findAllAsync(projectPath, projectExecClient, envId)
    return all.find((s) => s.name === name) ?? null
  }

  async updateAsync(params: SkillUpdateParams): Promise<void> {
    const isBuiltin = params.name.startsWith(`${BUILTIN_SKILL_DIR_NAME}:`)
    const id = isBuiltin ? HOST_ENVIRONMENT_ID : normalizeEnvId(params.envId)

    if (id === HOST_ENVIRONMENT_ID && !isExternalDefaultExecd()) {
      this.core.update(params)
      return
    }

    if (params.isEnabled !== undefined) {
      const file = this.readConfigFile()
      const nextFile = this.withEnvConfig(file, id, (cfg) => {
        if (params.isEnabled) {
          cfg.disabled = cfg.disabled.filter((n) => n !== params.name)
        } else if (!cfg.disabled.includes(params.name)) {
          cfg.disabled.push(params.name)
        }
      })
      this.writeConfigFile(nextFile)
    }

    if (params.description !== undefined || params.content !== undefined) {
      const skill = await this.findByNameAsync(params.name, undefined, undefined, id)
      if (!skill) throw new Error(`Skill "${params.name}" not found`)
      if (skill.source !== 'default') {
        throw new Error(
          skill.source === 'builtin'
            ? 'Cannot edit built-in skills (bundled with the app)'
            : 'Cannot edit skills from external directories'
        )
      }

      const resolved = await this.resolveClientForEnv(id)
      if (!resolved.ok) {
        throw new Error(resolved.error ?? `Runtime environment "${id}" is not running`)
      }
      const desc = params.description ?? skill.description
      const content = params.content ?? skill.content
      const md = `---\nname: ${params.name}\ndescription: "${desc}"\n---\n\n${content}`
      await resolved.client.writeBytes(
        posixPath.join(skill.basePath, 'SKILL.md'),
        encoder.encode(md),
        {
          createDirs: true,
          atomic: true
        }
      )
      appEventBus.publish({ type: 'skill.changed' })
    }
  }

  async deleteDefaultSkillAsync(name: string, envId?: string): Promise<void> {
    const id = normalizeEnvId(envId)
    if (id === HOST_ENVIRONMENT_ID && !isExternalDefaultExecd()) {
      this.core.deleteDefaultSkill(name)
      return
    }
    const skill = await this.findByNameAsync(name, undefined, undefined, id)
    if (!skill || skill.source !== 'default') {
      throw new Error(`Skill "${name}" not found in the default skills directory`)
    }
    const resolved = await this.resolveClientForEnv(id)
    if (!resolved.ok) {
      throw new Error(resolved.error ?? `Runtime environment "${id}" is not running`)
    }
    const parent = this.resolveExecDefaultSkillsDir(id, resolved.client.info)
    const dir = normalizePosix(skill.basePath)
    if (posixPath.dirname(dir) !== parent || dir === parent) {
      throw new Error(`Refusing to delete outside the default skills directory: ${dir}`)
    }
    await resolved.client.remove(dir, { recursive: true }).catch(() => undefined)

    const file = this.readConfigFile()
    const nextFile = this.withEnvConfig(file, id, (cfg) => {
      cfg.disabled = cfg.disabled.filter((n) => n !== name)
    })
    this.writeConfigFile(nextFile)
  }

  async addExternalDirAsync(dir: SkillDir, envId?: string): Promise<void> {
    const id = normalizeEnvId(envId)
    if (id === HOST_ENVIRONMENT_ID && !isExternalDefaultExecd()) {
      this.core.addExternalDir(dir)
      return
    }
    const name = dir.name.trim()
    if (!name) throw new Error('Directory name is required')
    if (name.includes(':')) throw new Error('Directory name cannot contain ":"')
    if (RESERVED_DIR_NAMES.has(name)) throw new Error(`Directory name "${name}" is reserved`)

    const resolved = await this.resolveClientForEnv(id)
    if (!resolved.ok) {
      throw new Error(resolved.error ?? `Runtime environment "${id}" is not running`)
    }
    const client = resolved.client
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

    const defaultDir = this.resolveExecDefaultSkillsDir(id, client.info)
    const realDefaultDir = await client.realpath(defaultDir, true).catch(() => defaultDir)
    if (stored === defaultDir || realStored === realDefaultDir) {
      throw new Error('Cannot add the default skills directory')
    }

    const file = this.readConfigFile()
    const envConfig = this.envConfigOf(file, id)
    const sharedDirs = this.resolveExecSharedDirs(id, envConfig, client.info)
    for (const d of sharedDirs) {
      const normShared = normalizePosix(d.path)
      const realShared = await client.realpath(normShared, true).catch(() => normShared)
      if (normShared === stored || realShared === realStored) {
        throw new Error(`${d.label} is a shared skills directory that ShuviX lists by itself`)
      }
    }
    if (envConfig.dirs.some((d) => d.name === name)) {
      throw new Error(`Directory name "${name}" already exists`)
    }
    for (const d of envConfig.dirs) {
      const normExisting = normalizePosix(d.path)
      const realExisting = await client.realpath(normExisting, true).catch(() => normExisting)
      if (normExisting === stored || realExisting === realStored) {
        throw new Error(`Directory path "${dir.path}" already added`)
      }
    }

    const nextFile = this.withEnvConfig(file, id, (cfg) => {
      cfg.dirs.push({ name, path: stored })
    })
    this.writeConfigFile(nextFile)
  }
}

export const skillService = new SkillService()
