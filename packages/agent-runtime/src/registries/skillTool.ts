/**
 * 宿主无关 `SkillTool` —— 按需加载已安装的 Skill 指令集（桌面与 iOS 单一真源）。
 *
 * 宿主只注入：
 * - `findModelInvocable(projectPath?)` / `findAll(projectPath?)`（来自共享 `SkillRegistryCore`）
 * - `scanSkillFiles(basePath)`（桌面用 ripgrep，iOS 采样目录或返回空数组）
 * - `label`（本地化标签）
 */
import { obj, str, type Schema } from '@earendil-works/pi-schema'
import type { SkillToolDetails } from '@shuvix/chat-protocol/types/chatMessage'
import { BaseTool } from '../tools/baseTool'
import type { ToolResult } from '../tools/toolResult'
import type { SkillEntry } from './skillRegistryCore'

const makeSkillParams = (hint: string): Schema<{ name: string }> =>
  obj({
    name: str({ description: `The name of the skill from available_skills${hint}` })
  })

type SkillParams = ReturnType<typeof makeSkillParams>

export type SkillShelf = 'enabled' | { readonly known: readonly string[] }

export interface SkillToolHost {
  readonly label: string
  findModelInvocable: (projectPath?: string) => SkillEntry[]
  findAll: (projectPath?: string) => SkillEntry[]
  scanSkillFiles?: (basePath: string) => Promise<string[]>
}

export class SharedSkillTool extends BaseTool<SkillParams> {
  readonly name = 'skill'
  readonly label: string
  readonly description: string
  readonly parameters: SkillParams

  private skills: SkillEntry[]
  private readonly projectPath?: string
  private readonly host: SkillToolHost

  get hasSkills(): boolean {
    return this.skills.length > 0
  }

  get skillNames(): string[] {
    return this.skills.map((s) => s.name)
  }

  constructor(host: SkillToolHost, shelf: SkillShelf, projectPath?: string) {
    super()
    this.host = host
    this.label = host.label
    this.projectPath = projectPath

    if (shelf === 'enabled') {
      this.skills = host.findModelInvocable(projectPath)
    } else {
      const wanted = new Set(shelf.known)
      this.skills = host.findAll(projectPath).filter((s) => wanted.has(s.name))
    }

    const examples = this.skills
      .slice(0, 3)
      .map((s) => `'${s.name}'`)
      .join(', ')
    this.parameters = makeSkillParams(examples ? ` (e.g., ${examples}, ...)` : '')

    if (this.skills.length === 0) {
      this.description =
        'Load a specialized skill that provides domain-specific instructions and workflows. No skills are currently available.'
    } else {
      const skillListXml = this.skills
        .map(
          (s) =>
            `  <skill>\n    <name>${s.name}</name>\n    <description>${s.description}</description>\n    <location>file://${s.basePath}</location>\n  </skill>`
        )
        .join('\n')

      this.description = [
        'Load a skill — instructions, workflows and bundled resources for one kind of task — when the task matches one listed below. Its content comes back in a `<skill_content name="...">` block.',
        '',
        '<available_skills>',
        skillListXml,
        '</available_skills>'
      ].join('\n')
    }
  }

  async preExecute(): Promise<void> {
    /* no-op */
  }

  protected async securityCheck(): Promise<void> {
    /* no-op */
  }

  protected async executeInternal(
    _toolCallId: string,
    params: { name: string }
  ): Promise<ToolResult<SkillToolDetails>> {
    const skillName = params.name.trim()

    let skill = this.skills.find((s) => s.name === skillName) ?? null
    if (!skill) {
      skill =
        this.host.findModelInvocable(this.projectPath).find((s) => s.name === skillName) ?? null
      if (skill) this.skills = [...this.skills, skill]
    }
    if (!skill) {
      return {
        content: [
          {
            type: 'text' as const,
            text: `Skill "${skillName}" not found. Available skills: ${this.skills.map((s) => s.name).join(', ') || 'none'}`
          }
        ],
        details: { type: 'skill', skillName, error: true }
      }
    }

    const files = this.host.scanSkillFiles
      ? await this.host.scanSkillFiles(skill.basePath).catch(() => [])
      : []
    const filesXml =
      files.length > 0
        ? `\n<skill_files>\n${files.map((f) => `<file>${f}</file>`).join('\n')}\n</skill_files>`
        : ''

    const output = [
      `<skill_content name="${skill.name}">`,
      `# Skill: ${skill.name}`,
      '',
      skill.content.trim(),
      '',
      `Base directory for this skill: ${skill.basePath}`,
      'Relative paths in this skill (e.g., scripts/, reference/) are relative to this base directory.',
      ...(files.length > 0 ? ['Note: file list is sampled.'] : []),
      filesXml,
      '</skill_content>'
    ].join('\n')

    return {
      content: [{ type: 'text' as const, text: output }],
      details: { type: 'skill', skillName: skill.name, dir: skill.basePath }
    }
  }
}
