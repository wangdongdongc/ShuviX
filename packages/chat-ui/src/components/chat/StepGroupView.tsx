import { memo } from 'react'
import { MarkdownText } from './markdownComponents'
import { MarkdownMessageIdContext, messageIdOfTextBlock } from './markdownStreaming'
import { ThinkingBlock } from './ThinkingBlock'
import { ToolCallBlock } from './ToolCallBlock'
import { StepGroup } from './StepGroup'
import { ShownImagesBlock } from './ShownImagesBlock'
import { NextResultCard } from './NextResultCard'
import { useResolveMediaUrl } from '../../host/mediaUrl'
import { isLiveThinkingGenerating, liveToolMetaOf, type BlockGroup } from './stepGrouping'
import { isSettledNextBlock, parsedNextResultOfBlock } from '@shuvix/chat-protocol/nextResult'
import { isSettledShowImageBlock, shownImagesOfBlock } from '@shuvix/chat-protocol/shownImages'

/** 两个分组是否画出同样的东西：种类、key 相同，块逐个是同一个对象（块落盘后身份不变） */
function sameGroup(a: BlockGroup, b: BlockGroup): boolean {
  if (a === b) return true
  if (a.kind !== b.kind || a.key !== b.key) return false
  if (a.kind === 'stepGroup' && b.kind === 'stepGroup') {
    return a.blocks.length === b.blocks.length && a.blocks.every((x, i) => x === b.blocks[i])
  }
  return a.kind !== 'stepGroup' && b.kind !== 'stepGroup' && a.block === b.block
}

/**
 * 过程区的一行 —— 按分组种类分发：步骤合并行 / 思考 / 中间文本 / 摆给用户看的图 / 单次工具调用。
 * 主对话卡与子智能体内联转写共用这一份分发，免得几处各写一遍 switch 之后悄悄走散。
 * key 由调用方按 `group.key` 给。
 *
 * 按分组内容 memo：每落盘一步，分组数组整个重建（`groupConsecutiveSteps` 每次都产新对象），但没变的
 * 那些分组里块还是原来那几个对象 —— 比块的身份就知道这一行不用重画（中间文本不必重新解析 markdown）。
 */
export const StepGroupView = memo(StepGroupViewImpl, (prev, next) => {
  return prev.markdownClassName === next.markdownClassName && sameGroup(prev.group, next.group)
})

function StepGroupViewImpl({
  group,
  markdownClassName = 'markdown-body text-sm'
}: {
  group: BlockGroup
  /** 中间文本的正文类名 —— 子智能体转写用更小的字号 */
  markdownClassName?: string
}): React.JSX.Element {
  // 取不到本地文件地址的宿主（Chrome 侧栏）画不了摆给用户的图 —— 这时照普通工具行显示
  const canShowImages = useResolveMediaUrl() !== null
  if (group.kind === 'stepGroup') return <StepGroup blocks={group.blocks} />
  const block = group.block
  if (block.type === 'thinking') {
    return <ThinkingBlock content={block.text} isGenerating={isLiveThinkingGenerating(block)} />
  }
  if (block.type === 'text') {
    return (
      <div className={markdownClassName}>
        {/* 中间文本里的 ```artifact 引用按它所在那条回复取钉住的版本（AssistantBubble 记下的块 → 消息 id） */}
        <MarkdownMessageIdContext.Provider value={messageIdOfTextBlock(block)}>
          <MarkdownText text={block.text} />
        </MarkdownMessageIdContext.Provider>
      </div>
    )
  }
  // 摆给用户看的图：画成图片块（详情里没有可画的快照 —— 形状不对 —— 就照普通工具行显示）
  if (canShowImages && isSettledShowImageBlock(block)) {
    const items = shownImagesOfBlock(block)
    if (items.length > 0) return <ShownImagesBlock items={items} />
  }
  // 结果契约收口调用（`next`）：画成独立的结构化结果卡片
  if (isSettledNextBlock(block)) {
    const parsed = parsedNextResultOfBlock(block)
    if (parsed) return <NextResultCard parsed={parsed} />
  }
  const liveMeta = liveToolMetaOf(block)
  if (liveMeta) {
    return (
      <ToolCallBlock
        toolName={block.toolName}
        args={liveMeta.status === 'pending' ? block.args : undefined}
        streamingArgsText={liveMeta.streamingArgsText}
        status={liveMeta.status}
      />
    )
  }
  return (
    <ToolCallBlock
      toolName={block.toolName}
      toolCallId={block.toolCallId}
      args={block.args}
      result={block.result}
      details={block.details}
      // 未回填（result === undefined）且未标记 skipped 即仍在执行 —— 不按真值判，空串结果（只交回图片的工具）是已完成
      status={
        block.skipped
          ? 'skipped'
          : block.result === undefined
            ? 'running'
            : block.isError
              ? 'error'
              : 'done'
      }
    />
  )
}
