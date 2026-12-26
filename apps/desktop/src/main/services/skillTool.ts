/**
 * 桌面 Skill 工具 —— 复用 `@shuvix/agent-runtime` 的 `SharedSkillTool`（与 iOS 单一真源），
 * 只注入桌面 `skillService` 与 ripgrep 文件采样。
 */
import { resolve } from 'path'
import { SharedSkillTool, type SkillShelf } from '@shuvix/agent-runtime'
import { rgFiles } from '../utils/toolUtils/ripgrep'
import { skillService } from './skillService'
import { t } from '../i18n'
import { registerBuiltinTool } from './toolRegistry'

export type { SkillShelf }

async function scanSkillFiles(basePath: string): Promise<string[]> {
  const limit = 10
  const result: string[] = []
  try {
    for await (const file of rgFiles({ cwd: basePath, hidden: true })) {
      if (file.includes('SKILL.md')) continue
      result.push(resolve(basePath, file))
      if (result.length >= limit) break
    }
  } catch {
    // ignore — rg may fail on missing directories
  }
  return result
}

export class SkillTool extends SharedSkillTool {
  constructor(shelf: SkillShelf, projectPath?: string) {
    super(
      {
        label: t('tool.skillLabel'),
        findModelInvocable: (p) => skillService.findModelInvocable(p),
        findAll: (p) => skillService.findAll(p),
        scanSkillFiles
      },
      shelf,
      projectPath
    )
  }
}

// 不再 hidden：档案 `shuvix-tools` 写 `skill` 才带技能工具（2026-10-28），agent md 属性卡的工具选择器
// 得列出它。没有 factory —— 它按 agent 装（agentHost），不是会话级的内置工具
registerBuiltinTool({
  name: 'skill',
  group: 'general',
  getLabel: () => t('tool.skillLabel'),
  getHint: () => t('tool.skillHint'),
  presentation: {
    icon: 'BookOpen',
    iconColor: '#34d399'
  }
})
