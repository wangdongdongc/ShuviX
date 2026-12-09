/**
 * 单个会话的完整上下文快照（后端维护、前端只读消费）。
 *
 * 所有口径（usedTokens / contextWindow / autoCompactThreshold / breakdown / promptSections）
 * 均由后端依据 durable 活上下文与有效配置统一计算，前后端严格一致。
 *
 * 宿主无关（ChatApi 契约的一部分），不依赖任何运行时。
 */

import type { SystemPromptSectionKey, SystemPromptStatus } from './systemPromptStatus'

/** 随人设冻结的提示词块 key（`composePersona` 写入 `<key>...</key>` 围栏） */
export const PERSONA_PROMPT_BLOCK_KEYS = [
  'document',
  'drawing',
  'extensions',
  'environment'
] as const

export type PersonaPromptBlockKey = (typeof PERSONA_PROMPT_BLOCK_KEYS)[number]

/** 上下文面板展示的系统提示词段落 key（包含独立段落与随人设冻结的提示词块） */
export type ContextPromptSectionKey = SystemPromptSectionKey | PersonaPromptBlockKey

/** 单个系统提示词段落的状态与估算大小 */
export interface ContextPromptSection {
  key: ContextPromptSectionKey
  /** 指令文件段落（`agents_md` / `claude_md`）对应的文件名，如 `CLAUDE.md` */
  file?: string
  /** 该段落是否已与磁盘/配置最新内容不一致 */
  stale: boolean
  /** 该段落的估算 token 数（冻结文本；未冻结或新增待加入段落为 0） */
  tokens: number
}

/** 活上下文按内容类别的 token 构成（单位：token；有真实 usage 时已按真实总量归一化，总和等于 usedTokens） */
export interface ContextBreakdown {
  /** 系统提示词（persona + 各冻结段落） */
  systemPrompt: number
  /** 当前会话暴露给模型的工具与 MCP 定义 schema */
  tools: number
  /** 对话消息（用户消息 + 助手正文/思考/工具调用参数 + 压缩摘要） */
  messages: number
  /** 工具执行返回结果（读文件、终端输出、搜索结果等） */
  toolResults: number
}

/** 最近一轮可计量 LLM 调用的 Prompt Cache 命中情况 */
export interface ContextCacheUsage {
  /** 新计算的非缓存输入 token */
  input: number
  /** 命中前缀缓存的输入 token */
  cacheRead: number
  /** 写入前缀缓存的输入 token */
  cacheWrite: number
  /** 命中率（0–1）：`cacheRead / (input + cacheRead + cacheWrite)`，分母为 0 时 null */
  hitRate: number | null
}

/** 单个会话的完整上下文状态 */
export interface SessionContextStatus {
  /** 当前已用上下文 token（最新一条活上下文 assistant 的真实总量；尚无计量时为估算之和，空会话为 0） */
  usedTokens: number
  /** `usedTokens` 是否来自真实模型回传的 usage（false 表示尚未完成带 usage 的一轮，采用估算） */
  measured: boolean
  /** 当前模型上下文窗口上限（未知时为 0） */
  contextWindow: number
  /** 自动压缩触发阈值（`contextWindow - reserveTokens`；禁用自动压缩或窗口未知时为 null） */
  autoCompactThreshold: number | null
  /** 活上下文按类别的 token 构成 */
  breakdown: ContextBreakdown
  /** 最近一轮 Prompt Cache 命中统计（无缓存上报时为 null） */
  cache: ContextCacheUsage | null
  /** 当前会话历史中已发生的压缩次数 */
  compactionCount: number
  /** 当前会话暴露给模型的工具总数 */
  toolCount: number
  /** 系统提示词是否已冻结 */
  promptFrozen: boolean
  /** 当前生效或发生变更的系统提示词段落列表（按 `SYSTEM_PROMPT_SECTION_ORDER` 排序） */
  promptSections: ContextPromptSection[]
  /** 原始系统提示词冻结/过期状态 */
  systemPrompt: SystemPromptStatus
}

/** 单个已变更系统提示词段落的对比结果（按需查询） */
export interface SystemPromptSectionDiff {
  key: SystemPromptSectionKey
  /** 指令文件段落对应的文件名，如 `CLAUDE.md` */
  file?: string
  /** 当前会话冻结的文本（新增段落时为 null） */
  frozen: string | null
  /** 磁盘/配置此刻渲染出的最新文本（被移除段落时为 null） */
  current: string | null
  /** `generateDiffString` 产出的行级统一差异文本（无差异时为空串） */
  diff: string
  /** 新增行数 */
  addedLines: number
  /** 删除行数 */
  removedLines: number
}

/** 空会话/尚未创建存储时的默认上下文快照 */
export function emptySessionContextStatus(
  contextWindow = 0,
  autoCompactThreshold: number | null = null
): SessionContextStatus {
  return {
    usedTokens: 0,
    measured: false,
    contextWindow,
    autoCompactThreshold,
    breakdown: {
      systemPrompt: 0,
      tools: 0,
      messages: 0,
      toolResults: 0
    },
    cache: null,
    compactionCount: 0,
    toolCount: 0,
    promptFrozen: false,
    promptSections: [],
    systemPrompt: { frozen: false, stale: [] }
  }
}
