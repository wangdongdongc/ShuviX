/**
 * 固定内置能力服务器（inproc）的纯名字常量与判定 —— 零运行时依赖。
 *
 * 刻意不放在 `builtinMcp/index.ts`：后者会拉入 `browserServer` / `databaseServer` / `sshServer`
 * 及其下游（Electron、SQLite DAO），会导致仅需按名过滤的模块和单测意外加载原生模块。
 */

/** 固定内置能力服务器名（与 `BUILTIN_MCP_FACTORIES` 的键一一对应） */
export const FIXED_BUILTIN_MCP_SERVERS = [
  'ssh',
  'browser',
  'database',
  'chrome',
  'web_search'
] as const

/** 开启代码模式时自动挂载并收拢为 `callers: ['tools']` 的桌面内置 MCP 服务器（不含 `tab` 专用的 `chrome`） */
export const CODEMODE_BUILTIN_MCP_SERVERS = ['browser', 'ssh', 'database', 'web_search'] as const

const FIXED_BUILTIN_MCP_SET: ReadonlySet<string> = new Set(FIXED_BUILTIN_MCP_SERVERS)
const CODEMODE_BUILTIN_MCP_SET: ReadonlySet<string> = new Set(CODEMODE_BUILTIN_MCP_SERVERS)

/** 固定内置能力服务器（不提供给用户在项目/会话配置中点选，也不由 `tool_search` 发现） */
export function isFixedBuiltinMcpServer(name: string): boolean {
  return FIXED_BUILTIN_MCP_SET.has(name)
}

/** 桌面默认挂载并在开启代码模式时收拢为 `callers: ['tools']` 的内置 MCP（不含 `tab` 专用的 `chrome`） */
export function isCodemodeBuiltinMcpServer(name: string): boolean {
  return CODEMODE_BUILTIN_MCP_SET.has(name)
}

/** `mcp:<name>` 或 `-mcp:<name>` 是否指向固定内置能力服务器 */
export function isFixedBuiltinMcpToolEntry(entry: string): boolean {
  const bare = entry.startsWith('-') ? entry.slice(1) : entry
  return bare.startsWith('mcp:') && isFixedBuiltinMcpServer(bare.slice(4))
}
