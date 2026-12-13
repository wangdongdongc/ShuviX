/**
 * 单个会话的完整上下文快照计算（`DurableSession.contextStatus` 的实现核心）。
 *
 * 与 `monitorSnapshot.ts`（PIN-04 `contextTokensOf`）、`lock.ts`（`promptStatus`）及
 * `settings.ts`（`compactionReserveTokens`）共用同一套口径：
 *  - `usedTokens`：优先取活上下文里最新一条可计量 assistant 的真实 `usage` 总量（与自动压缩判定同源）；
 *    尚无计量时退回到活上下文内容的估算之和；
 *  - `breakdown`：拆分为 `systemPrompt` / `tools` / `messages` / `toolResults` 四桶，存在真实
 *    `usedTokens` 时用最大余数法按比例归一化，保证四桶之和严格等于 `usedTokens`；
 *  - `autoCompactThreshold`：直接由当前模型的 `contextWindow` 与有效 `compaction.reserveTokens` 得出；
 *  - `promptSections`：合并冻结的 `AgentStateDoc` 段落文本估算与 `promptStatus` 的 `stale` 状态。
 */

import {
  AgentDoc,
  AssistantEntry,
  CompactionEntry,
  type ConversationId,
  type Cursor,
  type EntryRecord,
  type Harness,
  type Registry,
  type ToolRegistration
} from '@earendil-works/pi-durable'
import type { AssistantMessage, Message, Usage } from '@earendil-works/pi-ai'
import { countTokens as countO200kTokens } from 'gpt-tokenizer/encoding/o200k_base'
import {
  instructionFileOf,
  SYSTEM_PROMPT_SECTION_ORDER,
  type StaleSystemPromptSection,
  type SystemPromptSectionKey,
  type SystemPromptStatus
} from '@shuvix/chat-protocol/systemPromptStatus'
import {
  PERSONA_PROMPT_BLOCK_KEYS,
  type ContextBreakdown,
  type ContextCacheUsage,
  type ContextPromptSection,
  type PersonaPromptBlockKey,
  type SessionContextStatus
} from '@shuvix/chat-protocol/contextStatus'
import { AgentStateDoc } from './docs'
import { backgroundContext as BG } from './context'
import { SHUVIX_BUILTIN_EXTENSION, type LockRecord } from './lock'
import { compactionReserveTokens } from './settings'

const ENTRY_PAGE = 200
/** 与 `monitorSnapshot.ts` 一致：出错 / 中止的 assistant 不代表活上下文占用 */
const EXCLUDED_STOP_REASONS = new Set<string>(['error', 'aborted'])
/** 一张内联图片的大致 token 估算（与主流视觉模型典型分块一致） */
const IMAGE_BLOCK_TOKENS = 1200
/** 每个工具定义除 JSON schema 外的大致包装开销 */
const TOOL_OVERHEAD_TOKENS = 20
/** 会话未建锁（如重启后打开的历史会话）且某工具定义未加载进 registry 时的单工具兜底估算 */
const FALLBACK_TOOL_SCHEMA_TOKENS = 220

function finite(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0
}

/** 与 durable `calculateContextTokens` / `monitorSnapshot.ts` 同源 */
function contextTokensOf(usage: Partial<Usage> | undefined): number {
  if (usage === undefined) return 0
  return (
    finite(usage.totalTokens) ||
    finite(usage.input) + finite(usage.output) + finite(usage.cacheRead) + finite(usage.cacheWrite)
  )
}

/** 文本级 BPE token 计数 LRU 缓存（冻结系统提示词、工具 schema 与历史条目反复查询零开销） */
const TOKEN_CACHE_MAX = 512
/** 单条超过 200K 字符的超大工具输出不进常驻缓存，避免占内存 */
const TOKEN_CACHE_MAX_LEN = 200_000
const tokenCountCache = new Map<string, number>()
const EMPTY_SPECIAL_SET = new Set<string>()

/**
 * 基于 `gpt-tokenizer`（`o200k_base` BPE 词表）的精确 token 计数：
 *  - 对代码、JSON Schema、中英文混排均与现代 LLM BPE 切分高度一致；
 *  - `disallowedSpecial: EMPTY_SPECIAL_SET` 确保正文或工具输出里出现 `<|endoftext|>` 等字面特殊标记时按普通文本计数、不抛错。
 */
export function estimateTextTokens(text: string | null | undefined): number {
  if (!text) return 0
  const cached = tokenCountCache.get(text)
  if (cached !== undefined) {
    // LRU 提鲜
    tokenCountCache.delete(text)
    tokenCountCache.set(text, cached)
    return cached
  }
  let count: number
  try {
    count = countO200kTokens(text, { disallowedSpecial: EMPTY_SPECIAL_SET })
  } catch {
    // 极端异常兜底
    count = Math.max(1, Math.round(text.length * 0.35))
  }
  const result = Math.max(1, count)
  if (text.length <= TOKEN_CACHE_MAX_LEN) {
    if (tokenCountCache.size >= TOKEN_CACHE_MAX) {
      const oldest = tokenCountCache.keys().next().value
      if (oldest !== undefined) tokenCountCache.delete(oldest)
    }
    tokenCountCache.set(text, result)
  }
  return result
}

/** 估算单个工具定义（name + description + JSON Schema parameters）占用的 token */
export function estimateToolTokens(
  tool: Pick<ToolRegistration, 'name' | 'description' | 'parameters'>
): number {
  let raw = tool.name + '\n' + (tool.description ?? '')
  if (tool.parameters !== undefined) {
    try {
      raw += '\n' + JSON.stringify(tool.parameters)
    } catch {
      // ignore unserializable schema
    }
  }
  return estimateTextTokens(raw) + TOOL_OVERHEAD_TOKENS
}

/** 估算单条 pi-ai Message 的 token（兼容 text / thinking / toolCall / image 块） */
export function estimateMessageTokens(message: Message): number {
  const content = (message as { content?: unknown }).content
  if (typeof content === 'string') return estimateTextTokens(content)
  if (!Array.isArray(content)) return 0
  let total = 0
  for (const part of content) {
    if (typeof part !== 'object' || part === null) continue
    const rec = part as Record<string, unknown>
    const type = rec.type
    if (type === 'text' && typeof rec.text === 'string') {
      total += estimateTextTokens(rec.text)
    } else if (type === 'thinking' && typeof rec.thinking === 'string') {
      total += estimateTextTokens(rec.thinking)
    } else if (type === 'toolCall') {
      const name = typeof rec.name === 'string' ? rec.name : ''
      let argsStr = ''
      if (rec.arguments !== undefined) {
        try {
          argsStr = JSON.stringify(rec.arguments)
        } catch {
          argsStr = ''
        }
      }
      total += estimateTextTokens(name + ' ' + argsStr) + 8
    } else if (type === 'image') {
      total += IMAGE_BLOCK_TOKENS
    }
  }
  return total
}

/**
 * 将四个原始估算桶按比例归一化，使总和严格等于 `targetTotal`（最大余数法）。
 * 当原始估算总和为 0 且 `targetTotal > 0` 时，全部归入 `messages` 兜底。
 */
export function calibrateBreakdown(raw: ContextBreakdown, targetTotal: number): ContextBreakdown {
  const target = Math.max(0, Math.round(targetTotal))
  if (target === 0) {
    return { systemPrompt: 0, tools: 0, messages: 0, toolResults: 0 }
  }
  const keys: (keyof ContextBreakdown)[] = ['systemPrompt', 'tools', 'messages', 'toolResults']
  const rawValues = keys.map((k) => Math.max(0, raw[k]))
  const rawSum = rawValues.reduce((a, b) => a + b, 0)
  if (rawSum === 0) {
    return { systemPrompt: 0, tools: 0, messages: target, toolResults: 0 }
  }
  const exact = rawValues.map((v) => (v * target) / rawSum)
  const floored = exact.map((v) => Math.floor(v))
  const remainder = target - floored.reduce((a, b) => a + b, 0)
  const order = exact
    .map((v, idx) => ({ idx, frac: v - floored[idx] }))
    .sort((a, b) => b.frac - a.frac)
  for (let i = 0; i < remainder && i < order.length; i++) {
    floored[order[i].idx]++
  }
  return {
    systemPrompt: floored[0],
    tools: floored[1],
    messages: floored[2],
    toolResults: floored[3]
  }
}

function assistantOf(entry: EntryRecord): AssistantMessage | undefined {
  if (entry.kind !== AssistantEntry.kind) return undefined
  const message = entry.model?.[0]
  return message !== undefined && message.role === 'assistant'
    ? (message as AssistantMessage)
    : undefined
}

/** 从已安装的扩展快照与可选兜底工具集中构建 `name → tool` 查表 */
function collectToolDefinitions(
  registry: Registry<ToolRegistration>,
  lock: LockRecord | undefined,
  fallbackTools?: readonly Pick<ToolRegistration, 'name' | 'description' | 'parameters'>[]
): Map<string, Pick<ToolRegistration, 'name' | 'description' | 'parameters'>> {
  const byName = new Map<string, Pick<ToolRegistration, 'name' | 'description' | 'parameters'>>()
  if (fallbackTools) {
    for (const tool of fallbackTools) byName.set(tool.name, tool)
  }
  const snapshot = registry.snapshot()
  const extNames = lock
    ? [SHUVIX_BUILTIN_EXTENSION, ...lock.extensions]
    : [SHUVIX_BUILTIN_EXTENSION]
  for (const extName of extNames) {
    const ext = snapshot.extension(extName)
    if (!ext?.tools) continue
    for (const tool of ext.tools) {
      byName.set(tool.name, tool)
    }
  }
  return byName
}

/**
 * 从冻结的 `stored.persona` 末尾按 `composePersona` 的逆序剥离 `<document>` / `<drawing>` /
 * `<extensions>` / `<environment>` 提示词块，返回纯档案正文与实际存在的块列表（按固定正序）。
 * 仅匹配位于末尾的完整围栏块，避免误伤档案正文中可能出现的示例标签。
 */
export function splitPersonaBlocks(persona: string): {
  body: string
  blocks: Array<{ key: PersonaPromptBlockKey; text: string }>
} {
  let rest = persona.trimEnd()
  const found: Array<{ key: PersonaPromptBlockKey; text: string }> = []
  for (let i = PERSONA_PROMPT_BLOCK_KEYS.length - 1; i >= 0; i--) {
    const key = PERSONA_PROMPT_BLOCK_KEYS[i]
    const closeTag = `\n</${key}>`
    if (!rest.endsWith(closeTag)) continue
    const openMarker = `<${key}>\n`
    const openIdx = rest.lastIndexOf(openMarker)
    if (openIdx === -1) continue
    // 必须是字符串开头或前面紧跟空行（\n\n），与 composePersona 拼接格式严格一致
    if (openIdx > 0 && rest.slice(openIdx - 2, openIdx) !== '\n\n') continue
    const blockText = rest.slice(openIdx)
    found.push({ key, text: blockText })
    rest = openIdx > 0 ? rest.slice(0, openIdx - 2).trimEnd() : ''
  }
  found.reverse()
  return { body: rest, blocks: found }
}

export interface ComputeContextStatusDeps {
  harness: Harness
  conversationId: ConversationId
  registry: Registry<ToolRegistration>
  lock: LockRecord | undefined
  promptStatus: SystemPromptStatus
  contextWindow: number
  compactionEnabled: boolean
  reserveTokens?: number
  /** 后台预压缩提前量（`backgroundTokens > 0` 时自动压缩在 `contextWindow - reserveTokens - backgroundTokens` 启动） */
  backgroundTokens?: number
  /** 会话未建锁时用于匹配历史工具定义的内置工具表（纯内存、无 MCP 连接开销） */
  fallbackTools?: readonly Pick<ToolRegistration, 'name' | 'description' | 'parameters'>[]
}

export async function computeSessionContextStatus(
  deps: ComputeContextStatusDeps
): Promise<SessionContextStatus> {
  const { harness, conversationId, registry, lock, promptStatus, contextWindow } = deps

  // 1. 冻结的系统提示词段落（含随人设冻结的提示词块）+ stale 状态合并
  const stored = await harness.snapshot(AgentStateDoc, conversationId, BG)
  const staleMap = new Map<SystemPromptSectionKey, StaleSystemPromptSection>(
    promptStatus.stale.map((entry) => [entry.key, entry])
  )
  const promptSections: ContextPromptSection[] = []
  if (promptStatus.frozen && stored?.persona !== undefined) {
    for (const key of SYSTEM_PROMPT_SECTION_ORDER) {
      const staleEntry = staleMap.get(key)
      if (key === 'persona') {
        const { body, blocks } = splitPersonaBlocks(stored.persona)
        const bodyTokens = estimateTextTokens(body)
        if (bodyTokens > 0 || staleEntry !== undefined || blocks.length === 0) {
          promptSections.push({
            key: 'persona',
            stale: staleEntry !== undefined,
            tokens: bodyTokens
          })
        }
        for (const block of blocks) {
          promptSections.push({
            key: block.key,
            stale: false,
            tokens: estimateTextTokens(block.text)
          })
        }
        continue
      }
      const frozenText = stored.sections?.[key]
      if (typeof frozenText === 'string' && frozenText.trim().length > 0) {
        const file = staleEntry?.file ?? instructionFileOf(frozenText)
        promptSections.push({
          key,
          ...(file !== undefined ? { file } : {}),
          stale: staleEntry !== undefined,
          tokens: estimateTextTokens(frozenText)
        })
      } else if (staleEntry !== undefined) {
        promptSections.push({
          key,
          ...(staleEntry.file !== undefined ? { file: staleEntry.file } : {}),
          stale: true,
          tokens: 0
        })
      }
    }
  }
  const rawSystemPrompt = promptSections.reduce((sum, s) => sum + s.tokens, 0)

  // 2. 当前暴露给模型的工具定义估算：
  //    优先读锁上的 toolNames；未建锁（如重启后打开的历史会话）时回退到持久化的 `AgentDoc.tools`。
  //    定义优先从 registry 拿，其次从 fallbackTools 拿；仍未加载的（如未连接的 MCP 工具）按单工具兜底估算。
  const agentDoc =
    lock === undefined ? await harness.snapshot(AgentDoc, conversationId, BG) : undefined
  const activeToolNames: readonly string[] =
    lock !== undefined
      ? lock.toolNames
      : Array.isArray(agentDoc?.tools)
        ? agentDoc.tools.filter((n): n is string => typeof n === 'string')
        : []
  const toolCount = activeToolNames.length
  const toolDefs =
    toolCount > 0 ? collectToolDefinitions(registry, lock, deps.fallbackTools) : undefined
  let rawTools = 0
  if (toolDefs) {
    for (const name of activeToolNames) {
      const def = toolDefs.get(name)
      rawTools += def ? estimateToolTokens(def) : FALLBACK_TOOL_SCHEMA_TOKENS
    }
  }

  // 3. 扫描对话条目：活上下文明细 + 最新真实 usage + 缓存命中 + 历史压缩次数
  let rawMessages = 0
  let rawToolResults = 0
  let measuredUsedTokens = 0
  let cache: ContextCacheUsage | null = null
  let compactionCount = 0
  let hasActiveEntries = false

  const conversation = await harness.conversation(conversationId, BG)
  if (conversation !== undefined) {
    let inActiveContext = true
    let contextDone = false
    let cacheDone = false
    let cursor: Cursor | undefined
    do {
      const page = await conversation.entries({}, ENTRY_PAGE, cursor, BG)
      for (const entry of page.items) {
        if (entry.kind === CompactionEntry.kind) {
          compactionCount++
        }
        if (inActiveContext) {
          hasActiveEntries = true
          if (entry.model) {
            for (const msg of entry.model) {
              const est = estimateMessageTokens(msg)
              if (msg.role === 'toolResult') rawToolResults += est
              else rawMessages += est
            }
          }
          const assistant = assistantOf(entry)
          if (assistant !== undefined) {
            const usage = assistant.usage as Partial<Usage> | undefined
            if (!cacheDone && usage !== undefined) {
              const input = finite(usage.input)
              const cacheRead = finite(usage.cacheRead)
              const cacheWrite = finite(usage.cacheWrite)
              if (input + cacheRead + cacheWrite + finite(usage.output) > 0) {
                if (cacheRead > 0 || cacheWrite > 0) {
                  const denom = input + cacheRead + cacheWrite
                  cache = {
                    input,
                    cacheRead,
                    cacheWrite,
                    hitRate: denom > 0 ? cacheRead / denom : null
                  }
                }
                cacheDone = true
              }
            }
            if (!contextDone && !EXCLUDED_STOP_REASONS.has(assistant.stopReason)) {
              const tokens = contextTokensOf(usage)
              if (tokens > 0) {
                measuredUsedTokens = tokens
                contextDone = true
              }
            }
          }
          if (entry.head !== undefined) {
            inActiveContext = false
          }
        }
      }
      cursor = page.next
    } while (cursor !== undefined)
  }

  // 4. 汇总与归一化
  const rawBreakdown: ContextBreakdown = {
    systemPrompt: rawSystemPrompt,
    tools: rawTools,
    messages: rawMessages,
    toolResults: rawToolResults
  }
  const rawSum = rawSystemPrompt + rawTools + rawMessages + rawToolResults
  const measured = measuredUsedTokens > 0
  const usedTokens = measured
    ? measuredUsedTokens
    : hasActiveEntries || promptStatus.frozen
      ? rawSum
      : 0
  const breakdown =
    usedTokens === 0
      ? { systemPrompt: 0, tools: 0, messages: 0, toolResults: 0 }
      : measured
        ? calibrateBreakdown(rawBreakdown, measuredUsedTokens)
        : rawBreakdown

  // 5. 自动压缩阈值（与 pi-durable `thresholdCompaction` 同口径：启用后台预压缩时为 `window - reserve - background`）
  const effectiveReserve = deps.reserveTokens ?? compactionReserveTokens(contextWindow)
  const effectiveBackground = deps.backgroundTokens ?? compactionReserveTokens(contextWindow)
  const autoCompactThreshold =
    deps.compactionEnabled && contextWindow > 0
      ? Math.max(0, contextWindow - effectiveReserve - Math.max(0, effectiveBackground))
      : null

  return {
    usedTokens,
    measured,
    contextWindow,
    autoCompactThreshold,
    breakdown,
    cache,
    compactionCount,
    toolCount,
    promptFrozen: promptStatus.frozen,
    promptSections,
    systemPrompt: promptStatus
  }
}
