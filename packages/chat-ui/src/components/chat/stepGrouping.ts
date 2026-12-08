// 规则的唯一一份在 chat-protocol（主进程的子会话大纲也用它，§19.7）；这里转出，旧引用不断
import type { AssistantBlock, AssistantToolBlock } from '@shuvix/chat-protocol/types/chatMessage'

export {
  PROCEDURAL_STEP_TOOLS,
  formatStepSequence,
  groupConsecutiveSteps,
  isProceduralStepTool,
  selectVisibleSummarySteps,
  summarizeSteps,
  uniformToolName,
  type BlockGroup,
  type StepBlock,
  type StepSequenceItem
} from '@shuvix/chat-protocol/utils/stepGrouping'

/** 流式缓冲中的思考块元信息（前端合成，不污染协议类型） */
const liveThinkingMeta = new WeakMap<object, { isGenerating: boolean }>()

export interface LiveToolStepMeta {
  status: 'pending' | 'generating'
  streamingArgsText?: string
}

/** 流式缓冲中的工具块元信息（前端合成，不污染协议类型） */
const liveToolMeta = new WeakMap<object, LiveToolStepMeta>()

export function makeLiveThinkingBlock(
  text: string,
  isGenerating: boolean
): Extract<AssistantBlock, { type: 'thinking' }> {
  const block: Extract<AssistantBlock, { type: 'thinking' }> = { type: 'thinking', text }
  liveThinkingMeta.set(block, { isGenerating })
  return block
}

export function isLiveThinkingGenerating(
  block: Extract<AssistantBlock, { type: 'thinking' }>
): boolean {
  return liveThinkingMeta.get(block)?.isGenerating === true
}

export function makeLiveToolBlock(
  toolName: string,
  opts: {
    key: string
    status: 'pending' | 'generating'
    args?: Record<string, unknown>
    streamingArgsText?: string
  }
): AssistantToolBlock {
  const block: AssistantToolBlock = {
    type: 'tool',
    toolCallId: opts.key,
    toolName,
    args: opts.args ?? {}
  }
  liveToolMeta.set(block, { status: opts.status, streamingArgsText: opts.streamingArgsText })
  return block
}

export function liveToolMetaOf(block: AssistantToolBlock): LiveToolStepMeta | undefined {
  return liveToolMeta.get(block)
}
