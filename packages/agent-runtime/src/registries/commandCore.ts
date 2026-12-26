/**
 * `commandCore` —— 项目斜杠命令（`.claude/commands/`）发现、解析、展开与聚合核心（桌面与 iOS 单一真源）。
 *
 * 约定与 Claude Code 一致：
 * - 顶层 `review.md` → `commandId = "review"`
 * - 一层子目录 `opsx/explore.md` → `commandId = "opsx:explore"`
 * - 忽略点文件/点目录、非 `.md` 文件
 * - 模板含 `$ARGUMENTS` 时全部替换为参数；否则有参数时追加两换行后拼接
 * - 聚合顺序：项目命令 > 已启用 skill 命令（按 `commandId` 去重）
 */
import type { SlashCommand } from '@shuvix/chat-protocol/types/slashCommand'
import type { FileSystemPort } from '../fileTools/port'
import type { RegistryFsPort } from './fsPort'
import { posixJoin } from './fsPort'
import { parseSkillMarkdown } from './skillRegistryCore'

export interface ExpandedSlashCommand {
  commandId: string
  commandName: string
  args: string
  expandedText: string
  originalText: string
}

/** 解析单个命令 Markdown 文件（复用 skill frontmatter 解析规则，无 frontmatter 时全文作模板） */
export function parseSlashCommandFile(
  commandId: string,
  filePath: string,
  raw: string
): SlashCommand {
  const parsed = parseSkillMarkdown(raw)
  if (parsed) {
    return {
      commandId,
      name: parsed.name || commandId,
      description: parsed.description || '',
      template: parsed.content,
      filePath
    }
  }
  return {
    commandId,
    name: commandId,
    description: '',
    template: raw.trim(),
    filePath
  }
}

/** 同步扫描 `<projectPath>/.claude/commands`（桌面 Node fs / 内存 fs） */
export function discoverCommandsFromFs(
  fs: RegistryFsPort,
  projectPath: string,
  onWarn?: (message: string, err: unknown) => void
): SlashCommand[] {
  const commandsDir = fs.join(projectPath, '.claude', 'commands')
  if (!fs.exists(commandsDir)) return []

  const commands: SlashCommand[] = []
  try {
    for (const fileName of fs.listFiles(commandsDir)) {
      if (fileName.startsWith('.') || !fileName.endsWith('.md')) continue
      const commandId = fileName.slice(0, -3)
      if (!commandId) continue
      const filePath = fs.join(commandsDir, fileName)
      try {
        if (!fs.isFile(filePath)) continue
        const raw = fs.readText(filePath)
        if (raw !== null) commands.push(parseSlashCommandFile(commandId, filePath, raw))
      } catch (e) {
        onWarn?.(`加载命令文件失败: ${filePath}`, e)
      }
    }

    for (const dirName of fs.listDirs(commandsDir)) {
      if (dirName.startsWith('.')) continue
      const subDir = fs.join(commandsDir, dirName)
      try {
        for (const subFile of fs.listFiles(subDir)) {
          if (subFile.startsWith('.') || !subFile.endsWith('.md')) continue
          const stem = subFile.slice(0, -3)
          if (!stem) continue
          const commandId = `${dirName}:${stem}`
          const filePath = fs.join(subDir, subFile)
          try {
            if (!fs.isFile(filePath)) continue
            const raw = fs.readText(filePath)
            if (raw !== null) commands.push(parseSlashCommandFile(commandId, filePath, raw))
          } catch (e) {
            onWarn?.(`加载命令文件失败: ${filePath}`, e)
          }
        }
      } catch (e) {
        onWarn?.(`读取命令子目录失败: ${subDir}`, e)
      }
    }
  } catch (e) {
    onWarn?.(`读取命令目录失败: ${commandsDir}`, e)
  }

  return commands.sort((a, b) => a.commandId.localeCompare(b.commandId))
}

/** 异步扫描 `<projectPath>/.claude/commands`（iOS `FileSystemPort` / `shuvix-execd`） */
export async function discoverCommandsFromPort(
  port: FileSystemPort,
  projectPath: string,
  onWarn?: (message: string, err: unknown) => void
): Promise<SlashCommand[]> {
  const commandsDir = posixJoin(projectPath, '.claude', 'commands')
  let entries: Awaited<ReturnType<FileSystemPort['readdir']>>
  try {
    entries = await port.readdir(commandsDir)
  } catch {
    return []
  }

  const commands: SlashCommand[] = []
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue
    if (!entry.isDirectory && entry.name.endsWith('.md')) {
      const commandId = entry.name.slice(0, -3)
      if (!commandId) continue
      const filePath = posixJoin(commandsDir, entry.name)
      try {
        const raw = await port.readFile(filePath)
        commands.push(parseSlashCommandFile(commandId, filePath, raw))
      } catch (e) {
        onWarn?.(`加载命令文件失败: ${filePath}`, e)
      }
    } else if (entry.isDirectory) {
      const subDir = posixJoin(commandsDir, entry.name)
      try {
        const subEntries = await port.readdir(subDir)
        for (const sub of subEntries) {
          if (sub.isDirectory || sub.name.startsWith('.') || !sub.name.endsWith('.md')) continue
          const stem = sub.name.slice(0, -3)
          if (!stem) continue
          const commandId = `${entry.name}:${stem}`
          const filePath = posixJoin(subDir, sub.name)
          try {
            const raw = await port.readFile(filePath)
            commands.push(parseSlashCommandFile(commandId, filePath, raw))
          } catch (e) {
            onWarn?.(`加载命令文件失败: ${filePath}`, e)
          }
        }
      } catch (e) {
        onWarn?.(`读取命令子目录失败: ${subDir}`, e)
      }
    }
  }

  return commands.sort((a, b) => a.commandId.localeCompare(b.commandId))
}

/** 展开命令模板：替换 `$ARGUMENTS` 占位符，若模板中无占位符且有参数则追加到末尾 */
export function expandSlashCommand(command: SlashCommand, args: string): string {
  if (command.template.includes('$ARGUMENTS')) {
    return command.template.replaceAll('$ARGUMENTS', args)
  }
  if (args) return `${command.template}\n\n${args}`
  return command.template
}

/** 从用户输入解析 `/<commandId> [args]` 并匹配展开 */
export function matchAndExpandSlashCommand(
  commands: readonly SlashCommand[],
  text: string
): ExpandedSlashCommand | null {
  if (!text.startsWith('/')) return null
  const withoutSlash = text.slice(1)
  const spaceIdx = withoutSlash.search(/\s/)
  const commandId = spaceIdx === -1 ? withoutSlash : withoutSlash.slice(0, spaceIdx)
  const args = spaceIdx === -1 ? '' : withoutSlash.slice(spaceIdx + 1).trim()
  if (!commandId) return null

  const command = commands.find((c) => c.commandId === commandId)
  if (!command) return null
  return {
    commandId,
    commandName: command.name,
    args,
    expandedText: expandSlashCommand(command, args),
    originalText: text
  }
}

/** 聚合项目命令（优先）与已启用 skill 命令，按 `commandId` 去重 */
export function gatherSlashCommandsCore(
  projectCommands: readonly SlashCommand[],
  skillCommands: readonly SlashCommand[]
): SlashCommand[] {
  const taggedProject = projectCommands.map((c) => ({ ...c, kind: 'project' as const }))
  const taken = new Set(taggedProject.map((c) => c.commandId))
  const mergedSkills = skillCommands
    .filter((c) => !taken.has(c.commandId))
    .map((c) => ({ ...c, kind: c.kind ?? ('skill' as const) }))
  return [...taggedProject, ...mergedSkills]
}
