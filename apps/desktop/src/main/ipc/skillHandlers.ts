import { dialog } from 'electron'
import { defineHandler } from './registry'
import { skillService } from '../services/skillService'
import { dropExternalSkillCarrier, openSkillNote } from '../services/skillNotes'
import type { SkillUpdateParams, SkillDir } from '../types'

/**
 * Skill 相关 IPC 处理器（基于文件系统 ~/.shuvix/skills/）
 */
export function registerSkillHandlers(): void {
  /** 获取所有 Skill */
  defineHandler('skill:list', async () => {
    return await skillService.findAllAsync()
  })

  /** 获取按目录分组的 Skill 列表 */
  defineHandler('skill:listGrouped', async () => {
    return await skillService.findAllGroupedAsync()
  })

  /** 更新 Skill */
  defineHandler('skill:update', async (_ctx, params: SkillUpdateParams) => {
    await skillService.updateAsync(params)
    return { success: true }
  })

  /** 删除默认目录中的 Skill（移除整个子目录） */
  defineHandler('skill:deleteDefault', async (_ctx, name: string) => {
    await skillService.deleteDefaultSkillAsync(name)
    return { success: true }
  })

  /** 解析 SKILL.md 文本 → { name, description, content } */
  defineHandler('skill:parseMarkdown', (_ctx, text: string) => {
    return skillService.parseSkillMarkdown(text)
  })

  /** 获取默认 skills 目录路径（外部执行环境模式下为执行面路径） */
  defineHandler('skill:getDefaultDir', async () => {
    return await skillService.getDefaultSkillsDirAsync()
  })

  // ============ 目录管理 ============

  /** 获取外部 skill 源目录列表 */
  defineHandler('skill:listExternalDirs', () => {
    return skillService.listExternalDirs()
  })

  /** 弹出文件夹选择器（仅返回路径，不执行添加） */
  defineHandler('skill:pickExternalDir', async (ctx) => {
    // 网络客户端（浏览器）：目录选择器会弹在这台电脑上 —— 拒掉（phase D）
    if (ctx.client.kind !== 'window') return { success: false, reason: 'unavailable' }
    const result = await dialog.showOpenDialog({
      properties: ['openDirectory', 'showHiddenFiles'],
      title: 'Select Skill Source Directory'
    })
    if (result.canceled || result.filePaths.length === 0) {
      return { success: false, reason: 'canceled' }
    }
    return { success: true, path: result.filePaths[0] }
  })

  /** 添加外部 skill 源目录 */
  defineHandler('skill:addExternalDir', async (_ctx, dir: SkillDir) => {
    try {
      await skillService.addExternalDirAsync(dir)
      return { success: true }
    } catch (e: unknown) {
      return { success: false, reason: e instanceof Error ? e.message : String(e) }
    }
  })

  /**
   * 移除外部 skill 源目录 —— 连同它的笔记本承载项目与那些会话一起清掉：目录都不在了，
   * 那些会话指向的文件已经与本应用无关
   */
  defineHandler('skill:removeExternalDir', async (_ctx, name: string) => {
    // 只在真的移除了一条外部目录时删承载项目：共用目录的组键（claude / agents）也拼得出同形的
    // 承载 id，名字对得上不等于该删
    if (skillService.removeExternalDir(name)) await dropExternalSkillCarrier(name.trim())
    return { success: true }
  })

  /** 打开 / 复用一个技能的 SKILL.md 笔记本（按技能标识认；内置那份是只读的） */
  defineHandler('skill:openNote', (_ctx, params: { name: string; title?: string }) =>
    openSkillNote(params.name, params.title)
  )

  /** 切换分组总开关（关闭后整组 skills 失效） */
  defineHandler(
    'skill:setGroupEnabled',
    (_ctx, params: { dirName: string; isEnabled: boolean }) => {
      skillService.setGroupEnabled(params.dirName, params.isEnabled)
      return { success: true }
    }
  )
}
