/**
 * Guest 运行环境（Unkernel）专用轻量入口 —— 仅导出 `createSessionHost` 及其类型与纯文本提示词辅助函数，
 * 不引入 `outline`（web-tree-sitter）、`fileTools`（diff）或 `markdownFrontmatter`（yaml）等外部依赖，
 * 确保打包后的 `out/main/guestRuntimeWorker.js` 在无 `node_modules` 的 Unkernel Guest 中零依赖直接运行。
 */
export { createSessionHost, type SessionHost } from './durable/sessionHost'
export { localDate } from './durable/prompt/dateNotice'
export {
  renderEnvironment,
  type PromptBlocksCtx,
  type PromptBlockTexts
} from './agentProfile/promptBlocks'
export type { DurableSession } from './durable/durableSession'
export type { LockRecord } from './durable/lock'
export type { SpawnedAgentRecord } from './durable/agentRecord'
export type { AgentConfig, ModelCatalog, PromptHost, ToolHost } from './durable/seams'
export type { AgentMonitorRow } from './durable/monitorSnapshot'
export type { McpToolDeclaration } from './mcpManager'
