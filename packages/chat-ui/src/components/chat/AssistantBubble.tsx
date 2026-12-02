import { memo, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import {
  Copy,
  Check,
  ChevronDown,
  ChevronRight,
  Code,
  FileText,
  GitBranch,
  RefreshCw,
  Volume2,
  Square,
  Loader2
} from 'lucide-react'
import { copyToClipboard } from '../../utils/clipboard'
import { useRestoreForCopy } from '../../hooks/useRedaction'
import {
  PLACEHOLDER_PATTERN,
  categoryOfPlaceholder,
  trimPartialPlaceholder
} from '@shuvix/chat-protocol/utils/redactionPlaceholders'
import { RedactedText } from './RedactedText'
import { hasThinkingContent } from '@shuvix/chat-protocol/utils/thinking'
import { imageSrc } from '@shuvix/chat-protocol/utils/imageSrc'
import { MarkdownText } from './markdownComponents'
import {
  MarkdownMessageIdContext,
  MarkdownSourceContext,
  MarkdownStreamingContext,
  noteTextBlockMessage
} from './markdownStreaming'
import { ToolCallBlock } from './ToolCallBlock'
import { StepGroupView } from './StepGroupView'
import { CountBadge, StepRow } from './StepRow'
import { BACKGROUND_NOTICE_TOOL_NAME } from './conversationItems'
import {
  formatStepSequence,
  groupConsecutiveSteps,
  makeLiveThinkingBlock,
  makeLiveToolBlock,
  summarizeSteps,
  type StepBlock
} from './stepGrouping'
import { fallbackToolPresentation } from '@shuvix/chat-protocol/builtinMcpPresentations'
import { isSettledShowImageBlock } from '@shuvix/chat-protocol/shownImages'
import { toolAnswersOf } from '@shuvix/chat-protocol/types/toolAnswer'
import { SuggestionCards } from './SuggestionCards'
import { SUGGEST_TOOL_NAME, isSettledSuggestBlock } from '@shuvix/chat-protocol/suggestions'
import {
  useChatStore,
  selectStreamingContent,
  selectStreamingThinking,
  selectStreamingToolCall,
  selectCompletedStreamingToolCalls,
  selectMcpConnecting,
  type AssistantBlock,
  type AssistantMessage
} from '../../stores/chatStore'
import { useTtsPlayback } from '../../hooks/useTtsPlayback'
import { useChatDensity } from '../../host/chatHostContext'

/** 已落定的卡不读流式状态时给的常量（引用稳定，不触发重渲染） */
const NO_TOOL_CALLS: ReturnType<typeof selectCompletedStreamingToolCalls> = []
const NO_SERVERS: ReturnType<typeof selectMcpConnecting> = []

/** 正文里两条回复的文字之间（显示源码、复制、朗读拿到的都是这一份） */
const ANSWER_PART_SEPARATOR = '\n\n'

/** 这条消息没有别的工具调用（只调了 suggest，或什么工具都没调）：它的文字还算在答复里 */
function callsOnlySuggest(msg: AssistantMessage): boolean {
  return msg.blocks.every((b) => b.type !== 'tool' || b.toolName === SUGGEST_TOOL_NAME)
}

interface AssistantBubbleProps {
  /**
   * 一张卡覆盖的连续 assistant 消息（= 连续的 assistant entry）。
   * 卡尾那几条（工具调用只有 suggest 或没有工具调用）的 text 块是「正文」，其余全部进过程区。
   */
  msgs: AssistantMessage[]
  isStreaming?: boolean
  /** 重新生成此消息（以这张卡的代表消息 id 调用；不给 = 不显示按钮）。传稳定的引用，免得 memo 每次都失效 */
  onRegenerate?: (assistantMsgId: string) => void
  /**
   * 从这张卡分支出一条新会话（以卡的最后一条消息 id 调用 —— fork 带着到它为止、连同它的工具结果的对话；
   * 不给 = 不显示按钮）。传稳定的引用
   */
  onFork?: (assistantMsgId: string) => void
}

/**
 * 朗读的文本：脱敏的占位符读成它的类别（「API key」），既不念出 `{{REDACTED_API_KEY_…}}`，也不把真值交给朗读服务
 * （它可能在别的机器上）。
 */
function speakableText(
  text: string,
  t: (key: string, opts?: { defaultValue: string }) => string
): string {
  return text.replace(new RegExp(PLACEHOLDER_PATTERN, 'g'), (p) => {
    const category = categoryOfPlaceholder(p)
    return t(`redaction.category.${category}`, { defaultValue: category })
  })
}

/**
 * 助手消息卡 —— 过程（思考 / 工具 / 中间文本）在上，终答正文在下。
 *
 * 「一张卡 = 一次 agent 循环」是**呈现**上的分组，不是数据形状：会话树里一次循环
 * 是若干条 assistant entry（每次 LLM 调用一条），由 Conversation.buildVisibleItems
 * 把连续的几条合成一张卡传进来。数据侧一条 entry 一条消息，各自带 blocks。
 *
 * 流式模式下正文/思考/工具调用从 store 的流式状态读取（末条是占位卡）。
 */
export const AssistantBubble = memo(function AssistantBubble({
  msgs,
  isStreaming,
  onRegenerate,
  onFork
}: AssistantBubbleProps): React.JSX.Element {
  const { t } = useTranslation()
  const [copied, setCopied] = useState(false)
  const [showRaw, setShowRaw] = useState(false)
  const [processExpanded, setProcessExpanded] = useState(false)
  const toolPresentations = useChatStore((s) => s.toolPresentations)
  const anchor = msgs[msgs.length - 1]
  // 压缩摘要由 MessageRenderer 分流给 CompactionNoticeRow，走不到这张卡
  const { isPlaying, isLoading, playingMessageId, speak, stop } = useTtsPlayback()
  const isThisPlaying = isPlaying && playingMessageId === anchor.id
  const isThisLoading = isLoading && playingMessageId === anchor.id

  // 流式状态**只有流式卡读**：运行中的会话每秒推来十来次更新，已落定的卡若也订阅，每次都跟着重渲染
  // （memo 拦不住订阅）—— 卡里每段中间文本重新解析、每个代码块重新高亮，一轮越长越卡，滚回这一轮里
  // 时最明显。已落定的卡读常量，订阅的值永远不变，也就不再被这股更新带着重画
  const storeStreamingContent = useChatStore((s) => (isStreaming ? selectStreamingContent(s) : ''))
  const storeStreamingThinking = useChatStore((s) =>
    isStreaming ? selectStreamingThinking(s) : ''
  )
  const streamingToolCall = useChatStore((s) => (isStreaming ? selectStreamingToolCall(s) : null))
  const completedStreamingToolCalls = useChatStore((s) =>
    isStreaming ? selectCompletedStreamingToolCalls(s) : NO_TOOL_CALLS
  )
  const mcpConnecting = useChatStore((s) => (isStreaming ? selectMcpConnecting(s) : NO_SERVERS))

  // 过程区的块 / 终答正文：卡尾连续几条「没有别的工具调用」的消息，它们的 text 块下沉为正文；
  // 其余（含中间轮自己的 text）按原序留在过程区。
  // suggest 不算一步工作：模型常把整段回复和 suggest 写在同一次调用里，工具立刻返回后再补一句收尾 —— 若只把
  // 最后一条算作正文，显示源码、复制、朗读都只拿到那一句
  // 落定的提议（suggest 调用）另外画成卡片，在卡片最底下、终答之后 —— 读完回复才轮到它们，也不能被并进步骤组
  // 折起来（那等于没提）。调用本身和别的工具一样留在过程区：用户要看得到 AI 做过的每一步。
  // 还在执行 / 出错的调用只有这一行，没有卡片
  const { processBlocks, leadParts, answerText, suggestionBlocks } = useMemo(() => {
    const last = msgs[msgs.length - 1]
    let answerStart = msgs.length
    while (answerStart > 0 && callsOnlySuggest(msgs[answerStart - 1])) answerStart--
    const textOf = (m: AssistantMessage): string =>
      m.blocks
        .filter((b): b is Extract<AssistantBlock, { type: 'text' }> => b.type === 'text')
        .map((b) => b.text)
        .join('')
    const process: AssistantBlock[] = []
    const lead: Array<{ messageId: string; text: string }> = []
    const suggestions: Array<{
      messageId: string
      block: Extract<AssistantBlock, { type: 'tool' }>
    }> = []
    msgs.forEach((m, index) => {
      const inAnswer = index >= answerStart
      if (inAnswer && m !== last) {
        const part = textOf(m)
        if (part.trim() !== '') lead.push({ messageId: m.id, text: part })
      }
      for (const b of m.blocks) {
        if (b.type === 'tool' && isSettledSuggestBlock(b)) {
          suggestions.push({ messageId: m.id, block: b })
        }
        if (inAnswer && b.type === 'text') continue
        // 中间文本里的 ```artifact 引用要按它所在那条回复取钉住的版本（StepGroupView 按块查回 id）
        if (b.type === 'text') noteTextBlockMessage(b, m.id)
        process.push(b)
      }
    })
    return {
      processBlocks: process,
      leadParts: lead,
      answerText: answerStart < msgs.length ? textOf(last) : '',
      suggestionBlocks: suggestions
    }
  }, [msgs])

  // 流式正文的最后一帧，按「当时这张卡拿着的是哪一组消息」记下来。
  //
  // 一次 LLM 调用落盘时，store 在同一次 set 里清空流式正文、upsert 那张卡；但卡的新消息要经
  // Virtuoso 传进来，比 store 订阅晚一次渲染。中间那一帧这张卡还拿着旧的 msgs（仍是流式占位），
  // 正文却已经是空串 —— 正文容器被卸下，下一帧换成新节点：里面的交互图整块重载、加载时的动作
  // 再跑一遍（chat-interactive e2e 的 E-4b 抓到的），mermaid 重画，展开的东西折回去。
  // 所以只要 msgs 还是记下时的那一组，就接着显示那一帧；msgs 一换（新消息到了）就放手 ——
  // 换成的要么是终答（走 answerText），要么是带着这段中间文本的工具卡（文本在过程区里）。
  // 新出生的流式卡（下一轮占位）没有记下的东西，不会把上一段正文重复显示一遍。
  const [held, setHeld] = useState<{ msgs: AssistantMessage[]; content: string } | null>(null)
  if (
    isStreaming &&
    storeStreamingContent &&
    (held?.content !== storeStreamingContent || held.msgs !== msgs)
  ) {
    setHeld({ msgs, content: storeStreamingContent })
  }
  // 流式结尾还没写完的占位符先不显示（写完了再作为脱敏标记出现）
  const displayContent = isStreaming
    ? trimPartialPlaceholder(
        storeStreamingContent || (held && held.msgs === msgs ? held.content : '')
      )
    : answerText
  // 整段答复：显示源码、复制、朗读都对着它；画的时候仍一条回复一段（引用块要按各自那条回复取钉住的版本）
  const fullAnswer = [
    ...leadParts.map((p) => p.text),
    ...(displayContent ? [displayContent] : [])
  ].join(ANSWER_PART_SEPARATOR)
  const restore = useRestoreForCopy()
  // 落盘后的思考已经是过程区里的块（按原序），这里只补流式期间还在缓冲里的那段
  const liveThinking =
    isStreaming && hasThinkingContent(storeStreamingThinking) ? storeStreamingThinking : null

  // 当还没有流式正文时，把流式思考与流式工具调用一并纳入过程块，随前序步骤无缝折叠进同一个 StepGroup；
  // 只有流式正文已经出现后才在正文下方显示后续工具调用，保持时间顺序不倒挂。
  const foldLiveTools = !displayContent
  const effectiveProcessBlocks = useMemo(() => {
    if (!isStreaming) return processBlocks
    const extra: AssistantBlock[] = []
    if (liveThinking) {
      extra.push(
        makeLiveThinkingBlock(
          liveThinking,
          !displayContent && !streamingToolCall && completedStreamingToolCalls.length === 0
        )
      )
    }
    if (foldLiveTools) {
      completedStreamingToolCalls.forEach((tc, i) => {
        extra.push(
          makeLiveToolBlock(tc.toolName, {
            key: `completed-tc-${i}`,
            status: 'pending',
            args: tc.args
          })
        )
      })
      if (streamingToolCall) {
        extra.push(
          makeLiveToolBlock(streamingToolCall.toolName, {
            key: 'streaming-tc',
            status: 'generating',
            streamingArgsText: streamingToolCall.argsText
          })
        )
      }
    }
    return extra.length > 0 ? [...processBlocks, ...extra] : processBlocks
  }, [
    isStreaming,
    processBlocks,
    liveThinking,
    displayContent,
    foldLiveTools,
    completedStreamingToolCalls,
    streamingToolCall
  ])

  // 相邻的步骤（思考 / 工具调用，含运行中）合并为一行 + 次数；中间文本与 show_image 切段，其余块原样透传
  const blockGroups = useMemo(
    () => groupConsecutiveSteps(effectiveProcessBlocks),
    [effectiveProcessBlocks]
  )

  // 终答后二次收口：当本轮已落定且有终答正文、过程区经一级合并后仍有 ≥3 行且总步骤 ≥6（确属长过程），
  // 且不含必须直出的内容（show_image、ask/人工审批、运行中调用、带 artifact/svg/interactive 的中间文本）时，
  // 默认收成单行摘要，点击可一键展开全部过程
  const processSummary = useMemo(() => {
    if (blockGroups.length < 3) return null
    for (const b of processBlocks) {
      if (b.type === 'text') {
        if (/```(?:artifact|svg|interactive)\b/i.test(b.text)) return null
        continue
      }
      if (b.type !== 'tool') continue
      if (b.result === undefined) return null
      if (b.toolName === 'ask' || toolAnswersOf(b.details).length > 0) return null
      if (isSettledShowImageBlock(b)) return null
    }
    const stepBlocks = processBlocks.filter(
      (b): b is StepBlock => b.type === 'thinking' || b.type === 'tool'
    )
    const stepCount = stepBlocks.length
    if (stepCount < 6) return null
    const toolBlocks = stepBlocks.filter((b) => b.type === 'tool')
    if (toolBlocks.length === 0) return null
    const errorCount = toolBlocks.reduce((acc, b) => acc + (b.isError ? 1 : 0), 0)
    const labelOf = (b: StepBlock): string => {
      if (b.type === 'thinking') return t('steps.thinking')
      if (b.toolName === BACKGROUND_NOTICE_TOOL_NAME) return t('backgroundNotice.title')
      const pres = toolPresentations[b.toolName] ?? fallbackToolPresentation(b.toolName, t)
      return pres?.label || b.toolName
    }
    const sequence = formatStepSequence(summarizeSteps(toolBlocks, labelOf))
    return { stepCount, errorCount, sequence }
  }, [blockGroups.length, processBlocks, toolPresentations, t])

  // 操作行的按钮：桌面悬浮才显形；触屏密度（手机）没有悬浮，常驻、点按区放大（与 Claude 的 App 一样，每条回复下面
  // 都有一排）
  const touch = useChatDensity() === 'touch'
  const actionCls = touch
    ? 'h-8 w-8 flex items-center justify-center rounded active:bg-bg-hover'
    : 'opacity-0 group-hover:opacity-100 p-0.5 rounded hover:text-text-secondary transition-opacity'
  const actionIcon = touch ? 15 : 12

  const handleCopy = (): void => {
    // 复制出去的是界面上看到的样子：脱敏的占位符换回真值
    copyToClipboard(restore(fullAnswer))
    setCopied(true)
    setTimeout(() => setCopied(false), 2000)
  }

  return (
    <div className="group relative px-4 py-3">
      {/* 内容 */}
      <div className="min-w-0">
        {/* 创建运行时期间的 MCP 惰性连接：这几秒没有任何流式内容，卡里一片空白像是出了 bug ——
            写明在等什么。agent_created 之后这一行就没了 */}
        {isStreaming && mcpConnecting.length > 0 && (
          <div
            data-mcp-connecting
            className="flex items-center gap-1.5 mb-1 text-[11px] text-text-tertiary"
          >
            <Loader2 size={12} className="animate-spin flex-shrink-0" />
            <span>{t('chat.mcpConnecting', { names: mcpConnecting.join(', ') })}</span>
          </div>
        )}
        {/* 过程区（步骤 + 思考）— 不画左侧竖线，靠字号/低对比度与终答正文拉开层级；终答出现后柔和降噪，悬停恢复；
            多行过程在终答落定后自动二次收口为单行摘要，点击展开 */}
        {blockGroups.length > 0 &&
          (() => {
            const hasFinalAnswer = fullAnswer.trim().length > 0
            const collapsible = !isStreaming && hasFinalAnswer && processSummary !== null
            const collapsed = collapsible && !processExpanded
            return (
              <div
                data-process-rail=""
                {...(collapsible
                  ? {
                      'data-process-summary': '',
                      'data-process-state': collapsed ? 'collapsed' : 'expanded'
                    }
                  : {})}
                className={`transition-opacity ${
                  hasFinalAnswer
                    ? `mb-3.5${!isStreaming ? ' opacity-85 hover:opacity-100' : ''}`
                    : 'mb-1'
                }`}
              >
                {collapsible && processSummary && (
                  <div data-process-toggle="">
                    <StepRow
                      icon={
                        collapsed ? (
                          <ChevronRight size={12} className="text-text-tertiary" />
                        ) : (
                          <ChevronDown size={12} className="text-text-tertiary" />
                        )
                      }
                      label={processSummary.sequence}
                      trailing={
                        <>
                          {collapsed && processSummary.errorCount > 0 && (
                            <span
                              data-process-errors={processSummary.errorCount}
                              className="flex-shrink-0 rounded-full bg-error/10 px-1.5 text-[10px] leading-4 tabular-nums text-error/80"
                            >
                              {processSummary.errorCount}×
                            </span>
                          )}
                          <CountBadge count={processSummary.stepCount} data-process-count="" />
                        </>
                      }
                      expandable
                      onClick={() => setProcessExpanded((v) => !v)}
                    />
                  </div>
                )}
                {!collapsed && blockGroups.length > 0 && (
                  <div className={`space-y-0.5${collapsible ? ' mt-0.5' : ''}`}>
                    {blockGroups.map((group) => (
                      <StepGroupView key={group.key} group={group} />
                    ))}
                  </div>
                )}
              </div>
            )
          })()}

        {/* 终答正文：Markdown / 原始文本双形态 */}
        {showRaw && fullAnswer && (
          <pre className="code-surface text-sm text-text-primary font-mono">
            <RedactedText text={fullAnswer} />
          </pre>
        )}
        {!showRaw &&
          leadParts.map((part, index) => (
            <div
              key={part.messageId}
              className={`markdown-body text-sm${index < leadParts.length - 1 || displayContent ? ' mb-2.5' : ''}`}
            >
              <MarkdownMessageIdContext.Provider value={part.messageId}>
                <MarkdownText text={part.text} />
              </MarkdownMessageIdContext.Provider>
            </div>
          ))}
        {!showRaw && displayContent && (
          <div className="markdown-body text-sm">
            {/* 代码块自己看不出消息写没写完（mermaid 写完才出错误卡、才能导出），由这一层告诉它 */}
            <MarkdownStreamingContext.Provider value={!!isStreaming}>
              {/* 交互图要确切知道自己的围栏闭合没有，靠节点位置切回这段源文本 */}
              <MarkdownSourceContext.Provider value={isStreaming ? displayContent : null}>
                {/* 引用块按这条回复取它写下时钉住的版本；流式中还没有条目 id，照当前内容显示 */}
                <MarkdownMessageIdContext.Provider value={isStreaming ? null : anchor.id}>
                  <MarkdownText text={displayContent} />
                </MarkdownMessageIdContext.Provider>
              </MarkdownSourceContext.Provider>
            </MarkdownStreamingContext.Provider>
            {isStreaming && displayContent && !streamingToolCall && (
              <span className="inline-block w-2 h-4 ml-0.5 bg-accent/70 animate-pulse rounded-sm" />
            )}
          </div>
        )}

        {/* 已完成生成的工具调用（等待执行；仅在流式正文已输出后显示于正文下方，否则已并入过程区） */}
        {isStreaming &&
          !foldLiveTools &&
          completedStreamingToolCalls.map((tc, i) => (
            <ToolCallBlock
              key={`completed-tc-${i}`}
              toolName={tc.toolName}
              args={tc.args}
              status="pending"
            />
          ))}

        {/* 当前正在生成的工具调用（同上） */}
        {isStreaming && !foldLiveTools && streamingToolCall && (
          <ToolCallBlock
            toolName={streamingToolCall.toolName}
            streamingArgsText={streamingToolCall.argsText}
            status="generating"
          />
        )}

        {/* 提议列表：回答结束后才展示，在终答之后、操作行之前 */}
        {!isStreaming &&
          suggestionBlocks.map(({ messageId, block }) => (
            <SuggestionCards
              key={`${messageId}:${block.toolCallId}`}
              messageId={messageId}
              block={block}
            />
          ))}

        {/* 图片（持久化 metadata；流式期间实时卡不带图） */}
        {(() => {
          const images = isStreaming ? undefined : anchor.metadata?.images
          if (!images || images.length === 0) return null
          return (
            <div className="flex flex-wrap gap-2 mt-2">
              {images.map((img, idx) => (
                <img
                  key={idx}
                  src={imageSrc(img)}
                  alt={t('message.generatedImage', {
                    index: idx + 1,
                    defaultValue: `Generated image ${idx + 1}`
                  })}
                  // 不超过对话列：手机上 400px 比整列还宽
                  className="max-w-[min(400px,100%)] max-h-[400px] rounded-lg border border-border-primary object-contain"
                />
              ))}
            </div>
          )
        })()}

        {/* 操作行 —— 收在正文左下角，与用户消息气泡下方那行同形。
            仅在这条消息真有可操作项时渲染：流式期间全部按钮都不满足条件，
            渲染出来只会在每张卡底部留一条空行。触屏常驻（-ml 让第一颗图标与正文左缘对齐） */}
        {!isStreaming && (fullAnswer || onRegenerate || onFork) && (
          <div
            data-message-actions=""
            className={`flex items-center text-text-tertiary ${touch ? 'gap-1 mt-1 -ml-2' : 'gap-1 mt-1.5'}`}
          >
            {/* 复制 */}
            {fullAnswer && (
              <button
                onClick={handleCopy}
                className={actionCls}
                title={t('message.copy')}
                aria-label={t('message.copy')}
              >
                {copied ? (
                  <Check size={actionIcon} className="text-success" />
                ) : (
                  <Copy size={actionIcon} />
                )}
              </button>
            )}
            {/* TTS 朗读 */}
            {fullAnswer && (
              <button
                onClick={() =>
                  isThisPlaying || isThisLoading
                    ? stop()
                    : speak(speakableText(fullAnswer, t).slice(0, 4000), anchor.id)
                }
                className={actionCls}
                title={isThisPlaying || isThisLoading ? t('message.stopTts') : t('message.playTts')}
                aria-label={
                  isThisPlaying || isThisLoading ? t('message.stopTts') : t('message.playTts')
                }
              >
                {isThisLoading ? (
                  <Loader2 size={actionIcon} className="animate-spin" />
                ) : isThisPlaying ? (
                  <Square size={actionIcon} />
                ) : (
                  <Volume2 size={actionIcon} />
                )}
              </button>
            )}
            {/* 原始/渲染 切换 */}
            {fullAnswer && (
              <button
                onClick={() => setShowRaw(!showRaw)}
                className={actionCls}
                title={showRaw ? t('message.showRendered') : t('message.showSource')}
                aria-label={showRaw ? t('message.showRendered') : t('message.showSource')}
              >
                {showRaw ? <FileText size={actionIcon} /> : <Code size={actionIcon} />}
              </button>
            )}
            {/* 重新生成 */}
            {onRegenerate && (
              <button
                onClick={() => onRegenerate(anchor.id)}
                className={actionCls}
                title={t('message.regenerate')}
                aria-label={t('message.regenerate')}
              >
                <RefreshCw size={actionIcon} />
              </button>
            )}
            {/* 从这里分支出新会话 */}
            {onFork && (
              <button
                onClick={() => onFork(anchor.id)}
                className={actionCls}
                title={t('message.fork')}
                aria-label={t('message.fork')}
                data-fork-reply
              >
                <GitBranch size={actionIcon} />
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  )
})
