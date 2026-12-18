/**
 * 工具参数中的 Redaction 占位符在执行前还原（宿主无关，桌面与 iOS 共用）。
 * 无法解密或还原失败时统一阻止调用，避免把占位符当成真值写进文件或发给命令。
 */
import type { ToolExecutionResult } from '@earendil-works/pi-durable'
import type { RestoreCommandOptions, SessionRedaction } from '../durable/sessionRedaction'
import { toolErrorResult } from './toolResult'

/** 参数里有一段要交给 shell 的命令的工具；真值按占位符所在的引号环境转义。 */
export const REDACTION_COMMAND_TOOLS: Readonly<Record<string, RestoreCommandOptions>> = {
  bash: { field: 'command', dialect: 'posix' },
  mcp__ssh__exec: { field: 'command', dialect: 'posix' },
  powershell: { field: 'command', dialect: 'powershell' }
}

export interface RestoreToolArgumentsOptions {
  redaction: SessionRedaction | undefined
  sessionId: string
  toolName: string
  /** POSIX 命令还原前初始化共享 shell parser；宿主无需命令分析时可省略 */
  prepareCommand?: () => Promise<void>
  onError?: (message: string) => void
}

export type RestoreToolArgumentsOutcome =
  | { args: unknown; restored: string[] }
  | { blocked: ToolExecutionResult }

export async function restoreToolArguments(
  rawArgs: unknown,
  options: RestoreToolArgumentsOptions
): Promise<RestoreToolArgumentsOutcome> {
  const { redaction, sessionId, toolName } = options
  if (!redaction) return { args: rawArgs, restored: [] }
  try {
    const command = REDACTION_COMMAND_TOOLS[toolName]
    if (command?.dialect === 'posix') await options.prepareCommand?.()
    const outcome = await redaction.restoreJson(rawArgs, command)
    if (outcome.unavailable.length > 0) {
      return {
        blocked: toolErrorResult(
          new Error(
            `This call was not run: it uses ${outcome.unavailable.join(', ')}, whose real value is not ` +
              'available on this machine (the key that protects it could not be opened). Read the source ' +
              'again to get a placeholder that can be used.'
          )
        )
      }
    }
    return { args: outcome.value, restored: outcome.restored }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    options.onError?.(
      `session ${sessionId}: restoring placeholders in ${toolName} arguments failed; the call is blocked: ${message}`
    )
    return { blocked: toolErrorResult(error) }
  }
}
