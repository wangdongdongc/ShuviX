import { projectContextIdOf } from '@shuvix/chat-protocol/botSession'
import { HOST_ENVIRONMENT_ID, workspaceModeOfEnv } from '@shuvix/chat-protocol/runtimeEnvironment'
import { gatherSlashCommandsCore } from '@shuvix/agent-runtime'
import { defineHandler } from './registry'
import { commandService } from '../services/commandService'
import { skillService } from '../services/skillService'
import { sessionRecords } from '../services/sessionRecords'
import { expectedRemoteWorkspaceCwd, sessionRuntimeEnvId } from '../services/sessionExecEnv'
import { runtimeEnvStore } from '../services/runtimeEnv'
import { projectDao } from '../dao/projectDao'
import { resolveDefaultRuntimeEnvId } from './runtimeEnvHandlers'
import type { SlashCommand } from '@shuvix/chat-protocol/types/slashCommand'

async function gatherSlashCommands(
  projectPath: string | null,
  skillProjectPath: string | null,
  envId?: string
): Promise<SlashCommand[]> {
  const projectCommands = projectPath ? commandService.discoverCommands(projectPath) : []
  const skillCommands = await skillService.findEnabledAsCommandsAsync(
    skillProjectPath ?? undefined,
    undefined,
    envId
  )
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
    let skillProjectPath: string | null = null
    let envId: string
    if (params.sessionId) {
      // bot 会话引用的工作项目同样有项目命令；技能按会话绑定的运行环境拉取
      const projectId = projectContextIdOf(
        sessionRecords.pick(params.sessionId, ['projectId', 'settings'])
      )
      if (projectId) projectPath = projectDao.pick(projectId, ['path'])?.path ?? null
      envId = sessionRuntimeEnvId(params.sessionId)
      if (projectPath) {
        const env = envId !== HOST_ENVIRONMENT_ID ? runtimeEnvStore.get(envId) : undefined
        skillProjectPath =
          env && workspaceModeOfEnv(env) === 'mounted'
            ? expectedRemoteWorkspaceCwd(params.sessionId)
            : projectPath
      }
    } else {
      envId = resolveDefaultRuntimeEnvId()
    }
    return await gatherSlashCommands(projectPath, skillProjectPath, envId)
  })
}
