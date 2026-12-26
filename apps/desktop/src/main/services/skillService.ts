/**
 * SkillService — 桌面 Skill 注册表宿主适配（业务逻辑单一真源见 `@shuvix/agent-runtime` `SkillRegistryCore`）。
 */
import { existsSync, mkdirSync } from 'fs'
import i18next from 'i18next'
import { SkillRegistryCore, type ParsedSkillMarkdown } from '@shuvix/agent-runtime'
import type { SlashCommand } from '@shuvix/chat-protocol/types/slashCommand'
import type { Skill, SkillDir, SkillGroup, SkillUpdateParams } from '../types'
import { getBuiltinSkillsDir, getDefaultSkillsDir, getSharedSkillsDirs } from '../utils/paths'
import { appEventBus } from '../utils/appEventBus'
import { nodeRegistryFs } from '../utils/nodeRegistryFs'
import { createLogger } from '../logger'

const log = createLogger('SkillService')

export type { ParsedSkillMarkdown }

class SkillService {
  private readonly skillsDir: string
  private readonly core: SkillRegistryCore

  constructor() {
    this.skillsDir = getDefaultSkillsDir()
    if (!existsSync(this.skillsDir)) {
      mkdirSync(this.skillsDir, { recursive: true })
    }
    this.core = new SkillRegistryCore({
      fs: nodeRegistryFs,
      getDefaultSkillsDir: () => this.skillsDir,
      getBuiltinSkillsDir: () => getBuiltinSkillsDir(),
      getSharedSkillsDirs: () => getSharedSkillsDirs(),
      t: (key) => i18next.t(key),
      onChanged: () => appEventBus.publish({ type: 'skill.changed' }),
      logger: {
        warn: (msg, err) => (err === undefined ? log.warn(msg) : log.warn(msg, err))
      }
    })
  }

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
    return this.core.isInsideWritableRoot(absPath)
  }

  noteFileWritten(absPath: string): void {
    this.core.noteFileWritten(absPath)
  }

  getDefaultSkillsDir(): string {
    return this.core.getDefaultSkillsDir()
  }

  listExternalDirs(): SkillDir[] {
    return this.core.listExternalDirs()
  }

  listSharedDirs(): SkillDir[] {
    return this.core.listSharedDirs()
  }

  enabledSkillRoots(): string[] {
    return this.core.enabledSkillRoots()
  }

  addExternalDir(dir: SkillDir): void {
    this.core.addExternalDir(dir)
  }

  removeExternalDir(rawName: string): boolean {
    return this.core.removeExternalDir(rawName)
  }

  setGroupEnabled(dirName: string, isEnabled: boolean): void {
    this.core.setGroupEnabled(dirName, isEnabled)
  }
}

export const skillService = new SkillService()
