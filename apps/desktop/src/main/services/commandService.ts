/**
 * CommandService（桌面薄适配层）—— 发现、解析、展开全部复用 `@shuvix/agent-runtime` 共享 `commandCore`。
 */
import {
  discoverCommandsFromFs,
  expandSlashCommand,
  matchAndExpandSlashCommand,
  type ExpandedSlashCommand
} from '@shuvix/agent-runtime'
import type { SlashCommand } from '@shuvix/chat-protocol/types/slashCommand'
import { createLogger } from '../logger'
import { nodeRegistryFs } from '../utils/nodeRegistryFs'

const log = createLogger('CommandService')

class CommandService {
  discoverCommands(projectPath: string): SlashCommand[] {
    return discoverCommandsFromFs(nodeRegistryFs, projectPath, (msg, err) => log.warn(msg, err))
  }

  expandCommand(command: SlashCommand, args: string): string {
    return expandSlashCommand(command, args)
  }

  matchAndExpand(workingDir: string | null, text: string): ExpandedSlashCommand | null {
    if (!text.startsWith('/')) return null
    const commands = workingDir ? this.discoverCommands(workingDir) : []
    return matchAndExpandSlashCommand(commands, text)
  }
}

export const commandService = new CommandService()
