/**
 * AgentService — 桌面 Sub-Agent 注册表宿主适配（业务逻辑单一真源见 `@shuvix/agent-runtime` `AgentRegistryCore`）。
 */
import { existsSync, mkdirSync, readFileSync } from 'fs'
import { basename, isAbsolute, join, resolve, sep } from 'path'
import { shell } from 'electron'
import i18next from 'i18next'
import {
  AgentRegistryCore,
  parseAgentDefinitionFile,
  type AgentListItem,
  type AgentProfile,
  type AgentProfileRegistry,
  type InvalidAgentFile,
  type ParsedAgentFile
} from '@shuvix/agent-runtime'
import { getBuiltinAgentsDir, getDefaultAgentsDir } from '../utils/paths'
import { appEventBus } from '../utils/appEventBus'
import { nodeRegistryFs } from '../utils/nodeRegistryFs'
import { createLogger } from '../logger'

const log = createLogger('AgentService')

export type { InvalidAgentFile }

class AgentService implements AgentProfileRegistry {
  private readonly userDir: string
  private metaFill: ((objectId: string) => Record<string, unknown> | undefined) | null = null
  private readonly core: AgentRegistryCore

  constructor() {
    this.userDir = getDefaultAgentsDir()
    this.core = new AgentRegistryCore({
      fs: nodeRegistryFs,
      getUserDir: () => this.userDir,
      getLanguage: () => i18next.language,
      readBuiltinMd: (fileName) => {
        try {
          return readFileSync(join(getBuiltinAgentsDir(), fileName), 'utf-8')
        } catch {
          return null
        }
      },
      builtinMdPath: (fileName) => join(getBuiltinAgentsDir(), fileName),
      getMetaFill: () => this.metaFill,
      onChanged: () => appEventBus.publish({ type: 'agent.changed' }),
      logger: {
        info: (msg) => log.info(msg),
        warn: (msg, err) => (err === undefined ? log.warn(msg) : log.warn(msg, err))
      }
    })
  }

  setMetaFill(fill: ((objectId: string) => Record<string, unknown> | undefined) | null): void {
    this.metaFill = fill
  }

  private ensureUserDir(): void {
    if (!existsSync(this.userDir)) {
      mkdirSync(this.userDir, { recursive: true })
    }
  }

  builtinSourceFile(name: string): string | null {
    return this.core.builtinSourceFile(name)
  }

  listAll(): AgentProfile[] {
    return this.core.listAll()
  }

  listForSettings(): AgentListItem[] {
    return this.core.listForSettings()
  }

  isSessionProfile(profile: AgentProfile): boolean {
    return this.core.isSessionProfile(profile)
  }

  getProfile(name: string): AgentProfile | undefined {
    return this.core.getProfile(name)
  }

  /**
   * 按路径 ref 即时加载 agent 定义（派发工具的路径形态；不经注册表/启用开关）。
   * 最终路径必须位于 baseDir 或 ~/.shuvix/agents 内。
   */
  loadAgentFromRef(refPath: string, baseDir?: string): AgentProfile {
    if (!isAbsolute(refPath) && !baseDir) {
      throw new Error('Relative agent paths require a project working directory')
    }
    const abs = isAbsolute(refPath) ? resolve(refPath) : resolve(baseDir!, refPath)
    const within = (dir: string): boolean => {
      const base = resolve(dir)
      return abs === base || abs.startsWith(base + sep)
    }
    if (!(baseDir && within(baseDir)) && !within(this.userDir)) {
      throw new Error(
        'Agent definition file must live inside the working directory or the global agents directory (~/.shuvix/agents)'
      )
    }
    const defaultName = basename(abs).replace(/\.md$/i, '') || 'agent'
    let raw: string
    try {
      raw = readFileSync(abs, 'utf-8')
    } catch {
      throw new Error(
        'file missing or invalid — expected markdown with YAML frontmatter (name / description / shuvix-tools) and the system prompt as body'
      )
    }
    const parsed = parseAgentDefinitionFile(
      raw,
      defaultName,
      (msg) => log.warn(msg),
      this.metaFill ? { fill: this.metaFill } : {}
    )
    if (!parsed) {
      throw new Error(
        'file missing or invalid — expected markdown with YAML frontmatter (name / description / shuvix-tools) and the system prompt as body'
      )
    }
    return { ...parsed, source: 'user', basePath: abs }
  }

  getSource(name: string, source: 'builtin' | 'user'): { text: string } | { error: string } {
    return this.core.getSource(name, source)
  }

  createAgentSource(text: string): { success: boolean; name?: string; error?: string } {
    return this.core.createAgentSource(text)
  }

  saveAgent(originalName: string, input: ParsedAgentFile): { success: boolean; error?: string } {
    return this.core.saveAgent(originalName, input)
  }

  createAgent(input: ParsedAgentFile): { success: boolean; name?: string; error?: string } {
    return this.core.createAgent(input)
  }

  deleteAgent(name: string): { success: boolean; error?: string } {
    return this.core.deleteAgent(name)
  }

  listInvalid(): InvalidAgentFile[] {
    return this.core.listInvalid()
  }

  deleteByFile(fileName: string): { success: boolean; error?: string } {
    return this.core.deleteByFile(fileName)
  }

  async openUserFolder(): Promise<void> {
    this.ensureUserDir()
    await shell.openPath(this.userDir)
  }

  getUserDir(): string {
    return this.userDir
  }
}

export const agentService = new AgentService()
