/**
 * 输入框的内置命令 `/compact` —— 纯逻辑，InputArea 用。
 *
 * `/compact` 不是项目命令也不是技能：它不展开成 cmd Token、不当普通消息发给模型，
 * 而是交给宿主（`agent.compact`）在空闲态手动触发一次上下文压缩。
 * 可选附带一段保留重点（例如 `/compact 保留接口契约与报错堆栈`），作为摘要指令传给宿主。
 */

/** 命令名（输入框里写 `/compact`） */
export const COMPACT_COMMAND_ID = 'compact'

/**
 * 把 `/compact` 合并进内置命令列表（排在已有内置命令之后、项目命令/技能之前；
 * 同名的项目命令 / 技能让位，避免弹层里出现两行 `/compact`）。
 */
export function withCompactCommand<C extends { commandId: string; kind?: string }>(
  commands: C[],
  compact: C | null
): C[] {
  if (!compact) return commands
  const rest = commands.filter((c) => c.commandId !== compact.commandId)
  const firstNonBuiltin = rest.findIndex((c) => c.kind !== 'builtin')
  if (firstNonBuiltin === -1) return [...rest, compact]
  return [...rest.slice(0, firstNonBuiltin), compact, ...rest.slice(firstNonBuiltin)]
}

/**
 * 输入框里此刻是不是一条 `/compact`：芯片态（芯片是内置的 compact，`text` 是芯片后面的保留重点），
 * 或直输态（整段是 `/compact` 或 `/compact 重点`）。
 * 是 → 保留重点原文（去掉首尾空白，空串表示无附加指令）；不是 → null。
 * `/compacts`、`/compact-x` 不算。
 */
export function compactCommandArgs(input: {
  chip: { commandId: string; kind?: string } | null
  text: string
}): string | null {
  if (input.chip) {
    return input.chip.kind === 'builtin' && input.chip.commandId === COMPACT_COMMAND_ID
      ? input.text.trim()
      : null
  }
  const match = /^\/compact(?:\s+([\s\S]*))?$/.exec(input.text.trim())
  return match ? (match[1] ?? '').trim() : null
}
