import { useCallback, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Loader2, ShieldAlert } from 'lucide-react'
import { buildToolSummary } from '@shuvix/chat-protocol/toolSummaries'
import { fallbackToolPresentation } from '@shuvix/chat-protocol/builtinMcpPresentations'
import { useChatStore } from '../../stores/chatStore'
import { useVirtuosoScrollAnchor } from '../../hooks/useVirtuosoScrollAnchor'
import { clipLine } from '../../utils/clipLine'
import { CountBadge, StepRow } from './StepRow'
import { ReviewedMark, ReviewingIcon } from './ReviewTag'
import { toolReviewOf, type ToolReviewNote } from '@shuvix/chat-protocol/types/toolReview'
import { PERMISSION_RISKS } from '@shuvix/chat-protocol/types/permissionReview'
import { ThinkingBlock } from './ThinkingBlock'
import { ToolCallBlock, renderToolIcon } from './ToolCallBlock'
import { BackgroundNoticeRow } from './BackgroundNoticeRow'
import { BACKGROUND_NOTICE_TOOL_NAME, backgroundNoticeOfArgs } from './conversationItems'
import { summarizeSystemNotice } from './systemNotice'
import {
  formatStepSequence,
  isLiveThinkingGenerating,
  liveToolMetaOf,
  selectVisibleSummarySteps,
  summarizeSteps,
  uniformToolName,
  type StepBlock
} from './stepGrouping'

/**
 * 步骤合并行 — 一段相邻的步骤（思考 / 已完成的工具调用，不限同名）折叠成单行，
 * 展开后逐条列出原始的思考行 / 工具行。只有这一层，不再往上套。
 *
 * 两种面孔，同一副骨架：
 *  - 全是同一个工具：`[工具图标] 阅读  alpha.txt · beta.txt  [2]` —— 与从前的同名合并行一模一样，
 *    摘要去重后拼接，同工具不同动作（evaluate / screenshot）仍能一眼看出；
 *  - 混着思考或不同工具：`写入文件 · 阅读 ×2  test.txt  [5]` —— 不出图标，标签位换成「每种工具
 *    各几次」（按首次出现顺序），摘要位仍是各次调用摘要的去重拼接。思考与纯流程性工具（任务列表、
 *    工具搜索、加载技能、提议）不进折叠标签与摘要：它们只会把行撑满，计数徽章里仍算步数，展开后
 *    照常逐行可见；整段没有实质工具时再依次回退到全部工具 / 思考。
 */
export function StepGroup({ blocks }: { blocks: StepBlock[] }): React.JSX.Element {
  const { t } = useTranslation()
  const [expanded, setExpanded] = useState(false)
  const rootRef = useRef<HTMLDivElement | null>(null)
  const captureAnchor = useVirtuosoScrollAnchor(rootRef)
  const presentations = useChatStore((s) => s.toolPresentations)

  // 组内当前仍在执行的步骤（未落定且未跳过的工具调用，或正在生成的思考块）
  const activeBlock = useMemo(() => {
    for (let i = blocks.length - 1; i >= 0; i--) {
      const b = blocks[i]
      if (b.type === 'tool' && b.result === undefined && !b.skipped) return b
      if (b.type === 'thinking' && isLiveThinkingGenerating(b)) return b
    }
    return undefined
  }, [blocks])
  const runningToolIds = useMemo(
    () =>
      blocks
        .filter(
          (b): b is Extract<StepBlock, { type: 'tool' }> =>
            b.type === 'tool' && b.result === undefined && !b.skipped && !liveToolMetaOf(b)
        )
        .map((b) => b.toolCallId),
    [blocks]
  )
  const hasPendingInput = useChatStore((s) => {
    if (runningToolIds.length === 0 || !s.activeSessionId) return false
    const pending = s.sessionPendingInputs[s.activeSessionId]
    if (!pending || pending.length === 0) return false
    return runningToolIds.some((id) => pending.some((r) => r.id === id))
  })
  const isReviewing = useChatStore((s) => {
    if (runningToolIds.length === 0 || !s.activeSessionId) return false
    const execs = s.sessionToolExecutions[s.activeSessionId]
    if (!execs || execs.length === 0) return false
    return runningToolIds.some((id) =>
      execs.some((te) => te.toolCallId === id && te.reviewing && te.status === 'running')
    )
  })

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

  // 参与折叠行标签与摘要的步骤：优先实质工具，无实质工具时回退到全部工具 / 思考
  const summaryBlocks = useMemo(() => selectVisibleSummarySteps(blocks), [blocks])

  // 各次调用的摘要去重后拼接（思考与被隐藏的纯流程工具不进摘要）；组内有成功调用时优先展示成功项，免得猜错的路径霸占摘要
  const detail = useMemo(() => {
    const collect = (includeErrors: boolean): string[] => {
      const seen = new Set<string>()
      for (const b of summaryBlocks) {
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
  }, [summaryBlocks])

  // 混合段的标签：每种工具各几次，`阅读 ×2 · 文本编辑`；思考与纯流程工具不进标签，整段无实质工具时回退
  const sequence = useMemo(() => {
    const labelOf = (b: StepBlock): string =>
      b.type === 'thinking' ? t('steps.thinking') : presentationOf(b.toolName)?.label || b.toolName
    return formatStepSequence(summarizeSteps(summaryBlocks, labelOf))
  }, [summaryBlocks, presentationOf, t])

  // 进行中且折叠时，摘要位优先显示当前正在跑的步骤，让用户一眼知道正在干什么
  const liveDetail = (() => {
    if (!activeBlock || expanded) return undefined
    if (activeBlock.type === 'thinking') return t('steps.thinking')
    const summary = buildToolSummary(activeBlock.toolName, activeBlock.args)?.split('\n')[0]?.trim()
    if (summary) return clipLine(summary, 60)
    // 同名工具组里标签位已显示该工具名，摘要位不再重复输出同一个标签
    if (toolName === activeBlock.toolName) return undefined
    return presentationOf(activeBlock.toolName)?.label || activeBlock.toolName
  })()

  const liveLead = hasPendingInput ? (
    <ShieldAlert data-step-pending-input="" size={11} className="text-warning" />
  ) : isReviewing ? (
    <ReviewingIcon />
  ) : activeBlock ? (
    <Loader2 size={11} className="animate-spin text-accent" />
  ) : undefined

  const shownDetail = liveDetail ?? detail

  const rowProps = toolName
    ? {
        lead: liveLead,
        icon:
          toolName === BACKGROUND_NOTICE_TOOL_NAME
            ? undefined
            : renderToolIcon(uniformPresentation),
        label: uniformPresentation?.label || toolName,
        detail: shownDetail ? <span className="font-mono">{shownDetail}</span> : undefined
      }
    : {
        // 混合段不出图标：几种工具各有各的图标，再造一枚泛指的只是噪音；有运行中步骤时显示状态图标
        lead: liveLead,
        label: sequence,
        detail: shownDetail ? <span className="font-mono">{shownDetail}</span> : undefined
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

  // 原地展开/收起：钉住折叠行顶边（收起时若行顶已滚出视口上沿则落回距顶 12px），
  // 抵消超高展开区塌缩时 Virtuoso 与浏览器的滚动补偿，避免把人弹到很远的对话位置
  const toggleExpanded = (): void => {
    captureAnchor(expanded) // 收起（当前 expanded=true）时把滚出上沿的行头带回视口内
    setExpanded(!expanded)
  }

  return (
    <div ref={rootRef} {...rootData} style={{ overflowAnchor: 'none' }}>
      <StepRow {...rowProps} trailing={trailing} expandable onClick={toggleExpanded} />
      {expanded && (
        <div className="mt-1 mb-1.5 rounded-xl bg-bg-tertiary/30 px-2.5 py-1.5 space-y-0.5">
          {blocks.map((b, idx) => {
            if (b.type === 'thinking') {
              return (
                <ThinkingBlock
                  key={`thinking-${idx}`}
                  content={b.text}
                  isGenerating={isLiveThinkingGenerating(b)}
                />
              )
            }
            if (b.toolName === BACKGROUND_NOTICE_TOOL_NAME) {
              const origin = backgroundNoticeOfArgs(b.args)
              if (origin) return <BackgroundNoticeRow key={b.toolCallId} msg={origin} inline />
            }
            const liveMeta = liveToolMetaOf(b)
            if (liveMeta) {
              return (
                <ToolCallBlock
                  key={b.toolCallId}
                  toolName={b.toolName}
                  args={liveMeta.status === 'pending' ? b.args : undefined}
                  streamingArgsText={liveMeta.streamingArgsText}
                  status={liveMeta.status}
                />
              )
            }
            return (
              <ToolCallBlock
                key={b.toolCallId}
                toolName={b.toolName}
                toolCallId={b.toolCallId}
                args={b.args}
                result={b.result}
                details={b.details}
                status={
                  b.skipped
                    ? 'skipped'
                    : b.result === undefined
                      ? 'running'
                      : b.isError
                        ? 'error'
                        : 'done'
                }
              />
            )
          })}
        </div>
      )}
    </div>
  )
}
