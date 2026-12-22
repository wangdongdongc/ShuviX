/**
 * 代码模式（`codemode`）设置键与布尔解析语义 —— 桌面、iOS 与共享设置页唯一真源：
 * - `session.codemode`：不为 `'false'` 时为新创建的 root agent 启用持久化代码模式（默认开启）
 * - `session.codemodeMcpOnly`：为 `'true'` 且启用代码模式时，将 MCP / 组件工具标为 `callers: ['tools']`（默认关闭）
 */

export const CODEMODE_ENABLED_KEY = 'session.codemode'
export const CODEMODE_MCP_ONLY_KEY = 'session.codemodeMcpOnly'

export function isCodemodeEnabledSetting(raw: string | null | undefined): boolean {
  return raw !== 'false'
}

export function isCodemodeMcpOnlySetting(raw: string | null | undefined): boolean {
  return raw === 'true'
}
