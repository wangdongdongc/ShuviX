import { dialog } from 'electron'
import { defineHandler } from './registry'
import { skillService } from '../services/skillService'
import { dropExternalSkillCarrier, openSkillNote } from '../services/skillNotes'
import type { SkillUpdateParams, SkillDir } from '../types'

/**
 * Skill 相关 IPC 处理器：
 * - 控制面内置技能：`skill:listBuiltin`（纯控制面，零 execd 依赖）；
 * - 执行环境技能：`skill:listByEnv` 及带可选 `envId` 的读写/开关/外部目录操作（缺省 `'host'`）。
 */
export function registerSkillHandlers(): void {
  /** 获取所有 Skill（默认环境，兼容既有调用方） */
  defineHandler('skill:list', async () => {
    return await skillService.findAllAsync()
  })

  /** 获取按目录分组的 Skill 列表（默认环境，兼容既有调用方） */
  defineHandler('skill:listGrouped', async () => {
    return await skillService.findAllGroupedAsync()
  })

  /** 仅获取控制面内置技能分组（侧栏资料库 → 内置技能） */
  defineHandler('skill:listBuiltin', () => {
    return skillService.findBuiltinGrouped()
  })

  /** 获取指定运行环境的自定义技能快照（侧栏资料库 → 环境） */
  defineHandler('skill:listByEnv', async (_ctx, params?: { envId?: string }) => {
    return await skillService.listByEnvAsync(params?.envId)
  })

  /** 更新 Skill（启用开关或默认技能内容；支持按 envId 隔离） */
  defineHandler('skill:update', async (_ctx, params: SkillUpdateParams) => {
    await skillService.updateAsync(params)
    return { success: true }
  })

  /** 删除默认目录中的 Skill（移除整个子目录；兼容传 string 或 { name, envId }） */
  defineHandler(
    'skill:deleteDefault',
    async (_ctx, arg: string | { name: string; envId?: string }) => {
      const name = typeof arg === 'string' ? arg : arg.name
      const envId = typeof arg === 'string' ? undefined : arg.envId
      await skillService.deleteDefaultSkillAsync(name, envId)
      return { success: true }
    }
  )

  /** 解析 SKILL.md 文本 → { name, description, content } */
  defineHandler('skill:parseMarkdown', (_ctx, text: string) => {
    return skillService.parseSkillMarkdown(text)
  })

  /** 获取默认 skills 目录路径（可选 envId） */
  defineHandler('skill:getDefaultDir', async (_ctx, envId?: string) => {
    return await skillService.getDefaultSkillsDirAsync(envId)
  })

  // ============ 目录管理 ============

  /** 获取外部 skill 源目录列表（可选 envId） */
  defineHandler('skill:listExternalDirs', (_ctx, envId?: string) => {
    return skillService.listExternalDirs(envId)
  })

  /** 弹出文件夹选择器（仅返回路径，不执行添加；仅桌面窗口本机 host 环境可用） */
  defineHandler('skill:pickExternalDir', async (ctx) => {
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

  /** 添加外部 skill 源目录（支持可选 envId） */
  defineHandler('skill:addExternalDir', async (_ctx, dir: SkillDir & { envId?: string }) => {
    try {
      await skillService.addExternalDirAsync({ name: dir.name, path: dir.path }, dir.envId)
      return { success: true }
    } catch (e: unknown) {
      return { success: false, reason: e instanceof Error ? e.message : String(e) }
    }
  })

  /**
   * 移除外部 skill 源目录 —— 连同它的笔记本承载项目与那些会话一起清掉（兼容传 string 或 { name, envId }）
   */
  defineHandler(
    'skill:removeExternalDir',
    async (_ctx, arg: string | { name: string; envId?: string }) => {
      const name = typeof arg === 'string' ? arg : arg.name
      const envId = typeof arg === 'string' ? undefined : arg.envId
      if (skillService.removeExternalDir(name, envId)) {
        await dropExternalSkillCarrier(name.trim(), envId)
      }
      return { success: true }
    }
  )

  /** 打开 / 复用一个技能的 SKILL.md 笔记本（支持可选 envId；内置那份只读） */
  defineHandler(
    'skill:openNote',
    (_ctx, params: { name: string; title?: string; envId?: string }) =>
      openSkillNote(params.name, params.title, params.envId)
  )

  /** 切换分组总开关（支持可选 envId） */
  defineHandler(
    'skill:setGroupEnabled',
    (_ctx, params: { dirName: string; isEnabled: boolean; envId?: string }) => {
      skillService.setGroupEnabled(params.dirName, params.isEnabled, params.envId)
      return { success: true }
    }
  )
}
