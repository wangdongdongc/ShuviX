/**
 * 结果契约收口工具（`next`）的呈现解析与判定 —— 供 `stepGrouping`（独立成块、不折进步骤组）
 * 与 `chat-ui` 的 `NextResultCard` 共用。
 *
 * `next` 的调用参数即结构化结果（`NextTool` 将其拷贝到 `details.result`，重复调用不写 `details` 且
 * 返回 `Result already recorded…`）。常见形态有两类：
 *  1. 知识库管理员（`knowledge-writer`）：`{ accepted?, entries, taken?, folders?, report }`；
 *  2. 权限自动审查员（`permission-reviewer`）：`PermissionVerdict`（`decision / risk / summary / reason`）；
 *  3. 其它任意结果契约：通用键值结构化对象。
 */
import type { AssistantToolBlock } from './types/chatMessage'
import { isPermissionVerdict, type PermissionVerdict } from './types/permissionReview'

export const NEXT_TOOL_NAME = 'next'

const ALREADY_RECORDED_PREFIX = 'Result already recorded'

export type NextKnowledgeEntryChange = 'created' | 'updated' | 'deleted'

export interface NextKnowledgeEntry {
  entry: string
  change: NextKnowledgeEntryChange
}

export interface NextKnowledgeFolder {
  folder: string
  description: string
}

export interface ParsedKnowledgeNextResult {
  kind: 'knowledge'
  /** 提交/迁移有值，整理任务缺省 */
  accepted?: boolean
  entries: NextKnowledgeEntry[]
  taken: string[]
  folders: NextKnowledgeFolder[]
  report: string
  raw: Record<string, unknown>
}

export interface ParsedPermissionNextResult {
  kind: 'permission'
  verdict: PermissionVerdict
  raw: Record<string, unknown>
}

export interface ParsedGenericNextResult {
  kind: 'generic'
  fields: Array<{ key: string; value: unknown }>
  raw: Record<string, unknown>
}

export type ParsedNextResult =
  | ParsedKnowledgeNextResult
  | ParsedPermissionNextResult
  | ParsedGenericNextResult

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isKnowledgeChange(value: unknown): value is NextKnowledgeEntryChange {
  return value === 'created' || value === 'updated' || value === 'deleted'
}

/**
 * 从一次 `next` 调用块提取结构化结果对象：
 *  - 优先读 `details.result`（`NextTool` 校验通过后的权威载荷）；
 *  - 同批重复调用（`Result already recorded…` 且无 `details.result`）返回 undefined（保持普通步骤行，不重复渲染结果卡）；
 *  - 其余回退到 `block.args`（兼容不含 `details` 的历史记录）。
 */
export function nextRawPayloadOfBlock(
  block: AssistantToolBlock
): Record<string, unknown> | undefined {
  if (block.toolName !== NEXT_TOOL_NAME) return undefined
  if (isPlainRecord(block.details)) {
    const res = (block.details as { result?: unknown }).result
    if (isPlainRecord(res)) return res
  }
  if (typeof block.result === 'string' && block.result.startsWith(ALREADY_RECORDED_PREFIX)) {
    return undefined
  }
  return isPlainRecord(block.args) ? block.args : undefined
}

/**
 * 一次成功落定的 `next` 调用（仍在生成/执行、出错、跳过或同批重复调用的照普通工具行显示）。
 */
export function isSettledNextBlock(block: { type: string }): block is AssistantToolBlock {
  if (block.type !== 'tool') return false
  const tool = block as AssistantToolBlock
  if (tool.toolName !== NEXT_TOOL_NAME) return false
  if (tool.result === undefined || tool.isError || tool.skipped) return false
  return nextRawPayloadOfBlock(tool) !== undefined
}

/** 解析 `next` 的结果载荷为带判别的类型（知识库管理员 / 权限审查 / 通用契约） */
export function parseNextResult(raw: Record<string, unknown>): ParsedNextResult {
  if (isPermissionVerdict(raw)) {
    return { kind: 'permission', verdict: raw, raw }
  }

  if (typeof raw.report === 'string' && Array.isArray(raw.entries)) {
    const entries: NextKnowledgeEntry[] = []
    for (const item of raw.entries) {
      if (!isPlainRecord(item)) continue
      if (typeof item.entry === 'string' && isKnowledgeChange(item.change)) {
        entries.push({ entry: item.entry, change: item.change })
      }
    }
    const taken: string[] = []
    if (Array.isArray(raw.taken)) {
      for (const item of raw.taken) {
        if (typeof item === 'string' && item.trim() !== '') taken.push(item)
      }
    }
    const folders: NextKnowledgeFolder[] = []
    if (Array.isArray(raw.folders)) {
      for (const item of raw.folders) {
        if (!isPlainRecord(item)) continue
        if (typeof item.folder === 'string' && typeof item.description === 'string') {
          folders.push({ folder: item.folder, description: item.description })
        }
      }
    }
    return {
      kind: 'knowledge',
      ...(typeof raw.accepted === 'boolean' ? { accepted: raw.accepted } : {}),
      entries,
      taken,
      folders,
      report: raw.report,
      raw
    }
  }

  const fields = Object.entries(raw)
    .filter(([, value]) => value !== undefined)
    .map(([key, value]) => ({ key, value }))
  return { kind: 'generic', fields, raw }
}

/** 直接从落定的 `next` 工具块解析结构化呈现载荷 */
export function parsedNextResultOfBlock(block: AssistantToolBlock): ParsedNextResult | undefined {
  const raw = nextRawPayloadOfBlock(block)
  return raw ? parseNextResult(raw) : undefined
}
