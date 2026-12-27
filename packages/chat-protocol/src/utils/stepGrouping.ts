/**
 * 相邻步骤的折叠规则（界面的 StepGroup 与主进程的子会话大纲共用一份，docs/sub-session-design.md §19.7）——
 * 纯函数，只依赖消息块的类型：父会话在大纲里看到的折叠，与用户点进子会话看到的一致。
 */
import type { AssistantBlock, AssistantToolBlock } from '../types/chatMessage'
import { isSettledNextBlock } from '../nextResult'
import { isSettledShowImageBlock } from '../shownImages'
import { SUGGEST_TOOL_NAME } from '../suggestions'
import { LEGACY_TASK_LIST_TOOL_NAME, TASK_LIST_TOOL_NAME } from '../taskList'
import { toolAnswersOf } from '../types/toolAnswer'
import { clipLine } from './clipLine'

/** 能并进合并行的块：思考，或已成功完成的工具调用 */
export type StepBlock = Extract<AssistantBlock, { type: 'thinking' }> | AssistantToolBlock

/** 分组结果 — 单个块，或一段相邻的步骤（思考 / 已完成的工具调用，不限同名） */
export type BlockGroup =
  | { kind: 'single'; block: AssistantBlock; key: string }
  | { kind: 'stepGroup'; key: string; blocks: StepBlock[] }

/**
 * 可并进步骤组的块：思考块与工具调用（含出错、已审批及运行中调用，所有工具一视同仁）。
 *
 * 运行中的调用与偶发工具失败不再劈碎连续步骤组，而是直接并入组内（折叠行头实时显示加载/待审批态与当前步骤摘要），
 * 避免每跑一步弹出单行、完成后又缩回导致的跳版。`show_image` 与中间文本仍保持独立并切开一段。
 * 「已完成」按契约认 `result !== undefined`（chatMessage.ts：未回填即仍在执行），不按真值：
 * 只交回图片的工具投影出的 result 是空串，按真值判会让它永远是「运行中」。
 */
export interface GroupStepsOptions {
  /** 是否将运行中（result === undefined）的工具调用单独拆行而不并入步骤组（子会话大纲用；界面默认并入步骤组） */
  keepRunningSeparate?: boolean
  /** 是否将已完成的 `ask` 单独拆行而不并入步骤组（子会话大纲用；界面默认折叠进步骤组） */
  keepAskSeparate?: boolean
  /** 是否将带人工审批决定的调用单独拆行而不并入步骤组（子会话大纲用；界面默认折叠进步骤组） */
  keepAnswersSeparate?: boolean
  /** 是否将出错的工具调用单独拆行而不并入步骤组（子会话纯文本大纲无角标，需直出 FAILED 行；界面默认并入步骤组） */
  keepErrorsSeparate?: boolean
}

function groupableStep(block: AssistantBlock, options?: GroupStepsOptions): StepBlock | null {
  if (block.type === 'thinking') return block
  if (block.type !== 'tool') return null
  if (!block.toolName) return null
  if (options?.keepRunningSeparate && block.result === undefined && !block.skipped) return null
  if (options?.keepErrorsSeparate && block.isError) return null
  // 带审批决定的调用与 `ask` 默认随其他工具一起折叠（仅大纲等调用方按需单独保留）
  if (options?.keepAnswersSeparate && toolAnswersOf(block.details).length > 0) return null
  if (options?.keepAskSeparate && block.toolName === 'ask') return null
  // 摆给用户的图不是过程步骤：并进计数徽章就等于没给用户看（和中间文本一样切开一段）
  if (isSettledShowImageBlock(block)) return null
  // 结果契约收口调用（`next`）本身就是本轮的最终结论：独立成卡片，不折进过程步骤组
  if (isSettledNextBlock(block)) return null
  return block
}

/**
 * 合并相邻的步骤 —— 连续的「思考 → read → read → edit」折叠成一行 + 计数，展开才逐条列出。
 * 这是原先「相邻同名工具调用合并」的推广：同名不再是条件，一段里可以混着思考与不同的工具；
 * 全是同一个工具时行的形态与从前完全一样（图标 + 工具名 + 去重摘要 + 次数）。
 * 顺序保持不变，单个步骤、中间文本与不可合并的工具调用原样透传。
 */
export function groupConsecutiveSteps(
  blocks: readonly AssistantBlock[],
  options?: GroupStepsOptions
): BlockGroup[] {
  const out: BlockGroup[] = []
  let i = 0
  const keyOf = (block: AssistantBlock, idx: number): string =>
    block.type === 'tool' ? block.toolCallId : `${block.type}-${idx}`
  while (i < blocks.length) {
    const head = groupableStep(blocks[i], options)
    if (!head) {
      out.push({ kind: 'single', block: blocks[i], key: keyOf(blocks[i], i) })
      i += 1
      continue
    }
    const run: StepBlock[] = [head]
    let j = i + 1
    while (j < blocks.length) {
      const next = groupableStep(blocks[j], options)
      if (!next) break
      run.push(next)
      j += 1
    }
    if (run.length > 1) {
      out.push({ kind: 'stepGroup', key: keyOf(blocks[i], i), blocks: run })
    } else {
      out.push({ kind: 'single', block: blocks[i], key: keyOf(blocks[i], i) })
    }
    i = j
  }
  return out
}

/** 一段步骤若全是同一个工具的调用，返回该工具名；混着思考或不同工具则为 null */
export function uniformToolName(blocks: readonly StepBlock[]): string | null {
  let name: string | null = null
  for (const b of blocks) {
    if (b.type !== 'tool') return null
    if (name === null) name = b.toolName
    else if (b.toolName !== name) return null
  }
  return name
}

/** 步骤摘要的一项 —— 同一种步骤出现的次数（`read ×3`） */
export interface StepSequenceItem {
  label: string
  count: number
}

/**
 * 把一段步骤归纳成「每种步骤各出现几次」，按首次出现的顺序排列。
 *
 * 按种类聚合而不是按相邻去重：智能体的过程多半是「思考 → 调用 → 思考 → 调用」交替，
 * 相邻去重对它无能为力，摘要行会变成一串重复的「思考 · 会话 · 思考 · 执行命令 · …」；
 * 先后顺序留给展开态逐行去看，一行摘要只回答「做了哪几类事、各多少次」。
 * 标签由调用方给（工具取 presentation 的显示名、思考取 i18n 文案），这里只管归纳，
 * 所以不牵扯 store 与 i18n，可以直接拿静态数组钉住行为。
 */
export function summarizeSteps(
  blocks: readonly StepBlock[],
  labelOf: (block: StepBlock) => string
): StepSequenceItem[] {
  const byLabel = new Map<string, StepSequenceItem>()
  for (const block of blocks) {
    const label = labelOf(block)
    const item = byLabel.get(label)
    if (item) item.count += 1
    else byLabel.set(label, { label, count: 1 })
  }
  return [...byLabel.values()]
}

/**
 * 纯流程性工具名：在步骤合并行的折叠态（标签与摘要）中隐藏，展开后照常逐行可见，计数徽章仍计入。
 *  - `update_plan` / `mcp__plan__update`：对话底部已有常驻任务列表卡片；
 *  - `tool_search` / `skill`：按需启用能力与载入技能说明的前置流程；
 *  - `suggest`：回答底部已有独立提议卡片。
 */
export const PROCEDURAL_STEP_TOOLS: ReadonlySet<string> = new Set([
  TASK_LIST_TOOL_NAME,
  LEGACY_TASK_LIST_TOOL_NAME,
  'tool_search',
  'skill',
  SUGGEST_TOOL_NAME
])

/** 该工具是否属于纯流程性步骤（折叠态不占据标签与摘要空间） */
export function isProceduralStepTool(toolName: string): boolean {
  return PROCEDURAL_STEP_TOOLS.has(toolName)
}

/**
 * 选出参与折叠行呈现（标签与摘要）的步骤子集：
 *  1. 优先只保留非流程性的实质工具调用（隐藏思考与纯流程工具）；
 *  2. 若整段没有实质工具（全是纯流程工具，或纯流程工具混思考），回退到全部工具调用；
 *  3. 若整段没有工具调用（全是思考），回退到原始全部块。
 */
export function selectVisibleSummarySteps(blocks: readonly StepBlock[]): readonly StepBlock[] {
  const substantive = blocks.filter((b) => b.type === 'tool' && !isProceduralStepTool(b.toolName))
  if (substantive.length > 0) return substantive
  const tools = blocks.filter((b) => b.type === 'tool')
  if (tools.length > 0) return tools
  return blocks
}

/** 步骤摘要 → 一行文本：`思考 ×3 · read ×2 · grep`，超长按字符截断（与工具行摘要同一上限） */
export function formatStepSequence(sequence: readonly StepSequenceItem[], maxLen = 60): string {
  const joined = sequence.map((s) => (s.count > 1 ? `${s.label} ×${s.count}` : s.label)).join(' · ')
  return clipLine(joined, maxLen)
}
