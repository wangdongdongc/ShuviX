import { projectContextIdOf } from '@shuvix/chat-protocol/botSession'
import { gatherSlashCommandsCore } from '@shuvix/agent-runtime'
import { defineHandler } from './registry'
import { commandService } from '../services/commandService'
import { skillService } from '../services/skillService'
import { sessionRecords } from '../services/sessionRecords'
import { projectDao } from '../dao/projectDao'
import type { SlashCommand } from '@shuvix/chat-protocol/types/slashCommand'

async function gatherSlashCommands(projectPath: string | null): Promise<SlashCommand[]> {
  const projectCommands = projectPath ? commandService.discoverCommands(projectPath) : []
  const skillCommands = await skillService.findEnabledAsCommandsAsync(projectPath ?? undefined)
  return gatherSlashCommandsCore(projectCommands, skillCommands)
}

/**
 * 斜杠命令相关 IPC 处理器
 */
export function registerCommandHandlers(): void {
  /**
   * 获取斜杠命令列表
   * - 已激活会话：解析出 projectPath，包含项目命令 + 全部 skill 命令
   * - 无会话（欢迎页）：projectPath 为 null，仅返回不依赖项目的命令（如全局/内置/外部 skill）
   */
  defineHandler('command:list', async (_ctx, params: { sessionId: string | null }) => {
    let projectPath: string | null = null
    if (params.sessionId) {
      // bot 会话引用的工作项目同样有项目命令
      const projectId = projectContextIdOf(
        sessionRecords.pick(params.sessionId, ['projectId', 'settings'])
      )
      if (projectId) projectPath = projectDao.pick(projectId, ['path'])?.path ?? null
    }
    return await gatherSlashCommands(projectPath)
  })
}
