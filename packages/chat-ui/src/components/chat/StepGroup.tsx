import { useCallback, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { buildToolSummary } from '@shuvix/chat-protocol/toolSummaries'
import { fallbackToolPresentation } from '@shuvix/chat-protocol/builtinMcpPresentations'
import { useChatStore } from '../../stores/chatStore'
import { clipLine } from '../../utils/clipLine'
import { CountBadge, StepRow } from './StepRow'
import { ReviewedMark } from './ReviewTag'
import { toolReviewOf, type ToolReviewNote } from '@shuvix/chat-protocol/types/toolReview'
import { PERMISSION_RISKS } from '@shuvix/chat-protocol/types/permissionReview'
import { ThinkingBlock } from './ThinkingBlock'
import { ToolCallBlock, renderToolIcon } from './ToolCallBlock'
import { BackgroundNoticeRow } from './BackgroundNoticeRow'
import { BACKGROUND_NOTICE_TOOL_NAME, backgroundNoticeOfArgs } from './conversationItems'
import { summarizeSystemNotice } from './systemNotice'
import { formatStepSequence, summarizeSteps, uniformToolName, type StepBlock } from './stepGrouping'

/**
 * 步骤合并行 — 一段相邻的步骤（思考 / 已完成的工具调用，不限同名）折叠成单行，
 * 展开后逐条列出原始的思考行 / 工具行。只有这一层，不再往上套。
 *
 * 两种面孔，同一副骨架：
 *  - 全是同一个工具：`[工具图标] 阅读  alpha.txt · beta.txt  [2]` —— 与从前的同名合并行一模一样，
 *    摘要去重后拼接，同工具不同动作（evaluate / screenshot）仍能一眼看出；
 *  - 混着思考或不同工具：`写入文件 · 阅读 ×2  test.txt  [5]` —— 不出图标，标签位换成「每种工具
 *    各几次」（按首次出现顺序），摘要位仍是各次调用摘要的去重拼接。思考不进标签：它几乎每步
 *    都有、只会把行撑满，计数徽章里仍算它一步，展开后照常逐行可见；全是思考的段才写「思考 ×n」。
 */
export function StepGroup({ blocks }: { blocks: StepBlock[] }): React.JSX.Element {
  const { t } = useTranslation()
  const [expanded, setExpanded] = useState(false)
  const presentations = useChatStore((s) => s.toolPresentations)

  const toolName = uniformToolName(blocks)
  // 宿主下发的表里没有的（内置 MCP 工具、退役的旧工具）走 chat-protocol 的兜底呈现
  const presentationOf = useCallback(
    (name: string) => {
      if (name === BACKGROUND_NOTICE_TOOL_NAME) {
        return { label: t('backgroundNotice.title') }
      }
      return presentations[name] ?? fallbackToolPresentation(name, t)
    },
    [presentations, t]
  )
  const uniformPresentation = toolName ? presentationOf(toolName) : undefined

  // 各次调用的摘要去重后拼接（思考没有摘要）；组内有成功调用时优先展示成功项，免得猜错的路径霸占摘要
  const detail = useMemo(() => {
    const collect = (includeErrors: boolean): string[] => {
      const seen = new Set<string>()
      for (const b of blocks) {
        if (b.type !== 'tool') continue
        if (!includeErrors && b.isError) continue
        if (b.toolName === BACKGROUND_NOTICE_TOOL_NAME) {
          const origin = backgroundNoticeOfArgs(b.args)
          if (origin) {
            for (const item of summarizeSystemNotice(origin.content)) {
              if (item.text) seen.add(item.text)
            }
          }
          continue
        }
        const first = buildToolSummary(b.toolName, b.args)?.split('\n')[0]?.trim()
        if (first) seen.add(first)
      }
      return [...seen]
    }
    const okItems = collect(false)
    const items = okItems.length > 0 ? okItems : collect(true)
    return clipLine(items.join(' · '), 60)
  }, [blocks])

  // 混合段的标签：每种工具各几次，`阅读 ×2 · 文本编辑`；思考不进标签，除非这一段只有思考
  const sequence = useMemo(() => {
    const labelOf = (b: StepBlock): string =>
      b.type === 'thinking' ? t('steps.thinking') : presentationOf(b.toolName)?.label || b.toolName
    const tools = blocks.filter((b) => b.type === 'tool')
    return formatStepSequence(summarizeSteps(tools.length > 0 ? tools : blocks, labelOf))
  }, [blocks, presentationOf, t])

  const rowProps = toolName
    ? {
        icon:
          toolName === BACKGROUND_NOTICE_TOOL_NAME
            ? undefined
            : renderToolIcon(uniformPresentation),
        label: uniformPresentation?.label || toolName,
        detail: detail ? <span className="font-mono">{detail}</span> : undefined
      }
    : {
        // 混合段不出图标：几种工具各有各的图标，再造一枚泛指的只是噪音；图标槽留空保持对齐
        label: sequence,
        detail: detail ? <span className="font-mono">{detail}</span> : undefined
      }
  // 折起来时，段里审查员放行过的调用也要看得见：挂风险最高的那一枚（展开后各行自己挂）
  const reviewed = useMemo(() => {
    let top: ToolReviewNote | undefined
    for (const b of blocks) {
      const note = b.type === 'tool' ? toolReviewOf(b.details) : undefined
      if (
        note &&
        (!top || PERMISSION_RISKS.indexOf(note.risk) > PERMISSION_RISKS.indexOf(top.risk))
      ) {
        top = note
      }
    }
    return top
  }, [blocks])
  const errorCount = useMemo(
    () => blocks.reduce((acc, b) => acc + (b.type === 'tool' && b.isError ? 1 : 0), 0),
    [blocks]
  )
  // `data-group-count`：计数徽章的语义锚点（e2e 据此定位，不认样式类）
  const count = <CountBadge count={blocks.length} data-group-count="" />
  const errorBadge =
    errorCount > 0 && !expanded ? (
      <span
        data-group-errors={errorCount}
        className="flex-shrink-0 rounded-full bg-error/10 px-1.5 text-[10px] leading-4 tabular-nums text-error/80"
      >
        {errorCount}×
      </span>
    ) : null
  const trailing =
    (reviewed && !expanded) || errorBadge ? (
      <>
        {reviewed && !expanded && <ReviewedMark note={reviewed} />}
        {errorBadge}
        {count}
      </>
    ) : (
      count
    )

  // `data-step-group` / `data-group-state` / `data-group-count`（根节点）：合并行在 DOM 上的语义锚点
  const rootData = {
    'data-step-group': '',
    'data-group-state': expanded ? 'expanded' : 'collapsed',
    'data-group-size': blocks.length
  }

  if (!expanded) {
    return (
      <div {...rootData}>
        <StepRow {...rowProps} trailing={trailing} expandable onClick={() => setExpanded(true)} />
      </div>
    )
  }

  return (
    <div {...rootData}>
      <StepRow {...rowProps} trailing={trailing} expandable onClick={() => setExpanded(false)} />
      <div className="ml-3 pl-2 border-l border-border-secondary/50 space-y-0.5">
        {blocks.map((b, idx) => {
          if (b.type === 'thinking') {
            return <ThinkingBlock key={`thinking-${idx}`} content={b.text} />
          }
          if (b.toolName === BACKGROUND_NOTICE_TOOL_NAME) {
            const origin = backgroundNoticeOfArgs(b.args)
            if (origin) return <BackgroundNoticeRow key={b.toolCallId} msg={origin} inline />
          }
          return (
            <ToolCallBlock
              key={b.toolCallId}
              toolName={b.toolName}
              toolCallId={b.toolCallId}
              args={b.args}
              result={b.result}
              details={b.details}
              status={b.isError ? 'error' : 'done'}
            />
          )
        })}
      </div>
    </div>
  )
}
