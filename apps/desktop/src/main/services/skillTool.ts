/**
 * 桌面 Skill 工具 —— 复用 `@shuvix/agent-runtime` 的 `SharedSkillTool`（与 iOS 单一真源），
 * 只注入桌面 `skillService` 与文件采样：
 * - 内置技能（`source === 'builtin'`）位于控制面随包目录，走控制面本机 `node:fs/promises` 采样，
 *   并以只读 `shuvix://skill/<dir>/...` 逻辑地址暴露给模型（不暴露控制面物理路径）；
 * - 用户 / 共用 / 外部 / 项目级技能位于执行面，经 `shuvix-execd`（`rgFiles`）采样，返回执行面真实路径。
 */
import { readdir } from 'node:fs/promises'
import { basename, join, posix as posixPath, relative, resolve } from 'node:path'
import { SharedSkillTool, type SkillShelf, type SkillSource } from '@shuvix/agent-runtime'
import { skillResourceUri } from '@shuvix/chat-protocol/resourceUri'
import type { ExecClient } from '@shuvix/exec-client'
import { isExternalDefaultExecd } from '../utils/execd/defaultExecClient'
import { rgFiles } from '../utils/toolUtils/ripgrep'
import { skillService } from './skillService'
import { t } from '../i18n'
import { registerBuiltinTool } from './toolRegistry'
import type { Skill } from '../types'

export type { SkillShelf }

const MAX_SAMPLED_FILES = 10

/** 控制面随包内置技能目录的轻量递归采样：返回 shuvix://skill/<dir>/<rel> 逻辑 URI，不暴露物理路径 */
async function scanControlPlaneSkillFiles(basePath: string): Promise<string[]> {
  const result: string[] = []
  const skillDirName = basename(basePath)
  async function walk(dir: string): Promise<void> {
    if (result.length >= MAX_SAMPLED_FILES) return
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      if (result.length >= MAX_SAMPLED_FILES) return
      if (entry.name === '.git') continue
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        await walk(full)
      } else if (entry.isFile()) {
        if (entry.name === 'SKILL.md') continue
        result.push(skillResourceUri(skillDirName, relative(basePath, full).replace(/\\/g, '/')))
      }
    }
  }
  await walk(basePath)
  return result
}

async function scanSkillFiles(
  basePath: string,
  source: SkillSource,
  execClient?: ExecClient
): Promise<string[]> {
  if (source === 'builtin') {
    return await scanControlPlaneSkillFiles(basePath)
  }
  const result: string[] = []
  const remote = Boolean(execClient) || isExternalDefaultExecd()
  try {
    for await (const file of rgFiles({
      cwd: basePath,
      hidden: true,
      ...(execClient ? { client: execClient } : {}),
      ...(remote ? { isRemote: true } : {})
    })) {
      if (file.includes('SKILL.md')) continue
      result.push(remote ? posixPath.resolve(basePath, file) : resolve(basePath, file))
      if (result.length >= MAX_SAMPLED_FILES) break
    }
  } catch {
    // ignore — directory may be missing or unreadable
  }
  return result
}

export interface SkillToolOptions {
  initialSkills?: Skill[]
  execClient?: ExecClient
  envId?: string
}

export class SkillTool extends SharedSkillTool {
  constructor(shelf: SkillShelf, projectPath?: string, opts?: SkillToolOptions) {
    super(
      {
        label: t('tool.skillLabel'),
        findModelInvocable: (p) => skillService.findModelInvocable(p),
        findAll: (p) => skillService.findAll(p),
        ...(opts?.initialSkills ? { initialSkills: opts.initialSkills } : {}),
        refreshModelInvocable: (p) =>
          typeof skillService.findModelInvocableAsync === 'function'
            ? skillService.findModelInvocableAsync(p, opts?.execClient, opts?.envId)
            : Promise.resolve(skillService.findModelInvocable(p)),
        scanSkillFiles: (basePath, source) => scanSkillFiles(basePath, source, opts?.execClient),
        skillRootUri: (skill) =>
          skill.source === 'builtin' ? skillResourceUri(basename(skill.basePath)) : undefined
      },
      shelf,
      projectPath
    )
  }
}

/** 异步构造桌面 SkillTool：在外部执行环境 / 远端会话下先经 shuvix-execd 扫描技能，再同步挂载货架 */
export async function createSkillTool(
  shelf: SkillShelf,
  projectPath?: string,
  execClient?: ExecClient,
  envId?: string
): Promise<SkillTool> {
  // 兼容单测中只 mock 同步 findModelInvocable / findAll 的 skillService 替身
  const hasAsync =
    typeof skillService.findModelInvocableAsync === 'function' &&
    typeof skillService.findAllAsync === 'function'
  if (!hasAsync) {
    return new SkillTool(shelf, projectPath, { execClient, envId })
  }
  let initialSkills: Skill[]
  if (shelf === 'enabled') {
    initialSkills = await skillService.findModelInvocableAsync(projectPath, execClient, envId)
  } else {
    const wanted = new Set(shelf.known)
    initialSkills = (await skillService.findAllAsync(projectPath, execClient, envId)).filter((s) =>
      wanted.has(s.name)
    )
  }
  return new SkillTool(shelf, projectPath, { initialSkills, execClient, envId })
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
