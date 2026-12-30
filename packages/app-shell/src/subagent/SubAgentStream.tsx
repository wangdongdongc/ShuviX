/**
 * 派生 agent 的转写视图 —— 它在界面上唯一的家。
 *
 * 曾经有两份几乎一样的实现：对话流里那张工具卡内联一份（SubAgentInlineView），右侧
 * 子代理面板一份。现在只剩这一份，装在后台任务面板的派生 agent 详情里 —— 对话流里的
 * 工具卡退化成普通形态（参数 + 结果文本），实时状态挂在摘要行尾。
 * 见 docs/background-task-hub-design.md §6。
 *
 * 已落盘的转写与主对话卡走同一套分组：`buildVisibleItems` 把连续的 assistant 消息并成一段（一次 LLM 调用
 * 一条 entry，模型多半一次只调一个工具 —— 按条渲染的话「read → read → grep」是三张各自只有一步的卡，步骤合并
 * 永远凑不成一段），段内块按原序摊平交给 `groupConsecutiveSteps` → `StepGroupView`。两步都是主对话的原件，
 * 不另抄一份规则：合并两份实现时留下的是面板那份逐块各画一行的老样子，主对话一改呈现，这里就悄悄落后过一次。
 */
import { memo, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import ReactMarkdown from 'react-markdown'
import { ChevronDown, ChevronRight, Send, Settings } from 'lucide-react'
import {
  getSessionChannelApi,
  TokenBadge,
  InvalidTokenBadge,
  type SubSessionState
} from '@shuvix/chat-ui'
import { useChatStore, type ChatMessage, type AssistantMessage } from '@shuvix/chat-ui'
import { isImeComposing } from '@shuvix/chat-ui'
import { markdownComponents, markdownRemarkPlugins, markdownRehypePlugins } from '@shuvix/chat-ui'
import { MarkdownSourceContext, MarkdownStreamingContext } from '@shuvix/chat-ui'
import { ThinkingBlock } from '@shuvix/chat-ui'
import { RedactedText, RedactionSessionProvider } from '@shuvix/chat-ui'
import { trimPartialPlaceholder } from '@shuvix/chat-protocol/utils/redactionPlaceholders'
import {
  StepGroupView,
  groupConsecutiveSteps,
  makeLiveToolBlock,
  buildVisibleItems
} from '@shuvix/chat-ui'
import { segmentContent, parseSlashCommandInput } from '@shuvix/chat-protocol/utils/inlineTokens'
import { hasThinkingContent } from '@shuvix/chat-protocol/utils/thinking'
import {
  DATE_NOTICE_KIND,
  EMPTY_REPLY_NOTICE_KIND,
  GOAL_NOTICE_TAGS
} from '@shuvix/chat-protocol/systemNoticeContract'
import type { InlineToken } from '@shuvix/chat-protocol/types/chatMessage'

/**
 * 提示元信息行 — 展示子智能体的 system / user 指令。设计为「安静的元信息」而非醒目横幅：
 * 无底色填充、中性微型标签 + 仅靠小号弱化色图标作类别提示，点击展开看全文。
 * 既让用户清晰看到所有指令，又不喧宾夺主（让位给下方转写正文）。
 */
function PromptCard({
  icon,
  label,
  content,
  defaultExpanded = false,
  inlineTokens
}: {
  /** 类别图标（自带弱化色：System 琥珀 / User 蓝，作唯一颜色提示） */
  icon: React.ReactNode
  label: string
  content: string
  defaultExpanded?: boolean
  /** prompt 含内联 Token（slash 命令 / skill）时，按 segmentContent 拆分渲染命令标签 + 文本 */
  inlineTokens?: Record<string, InlineToken>
}): React.JSX.Element {
  const [expanded, setExpanded] = useState(defaultExpanded)
  if (!content) return <></>
  // 含内联 Token 时整条按 segments 渲染（标签内联）；否则走原纯文本路径
  const segments =
    inlineTokens && Object.keys(inlineTokens).length > 0
      ? segmentContent(content, inlineTokens)
      : null
  const renderSegments = (): React.ReactNode =>
    segments?.map((seg, i) => {
      if (seg.type === 'text') {
        return (
          <span key={i}>
            <RedactedText text={seg.text} />
          </span>
        )
      }
      if (seg.type === 'token') return <TokenBadge key={i} segment={seg} />
      return <InvalidTokenBadge key={i} segment={seg} />
    })
  return (
    <div className="border-b border-border-secondary/20 last:border-b-0">
      <button
        onClick={() => setExpanded((v) => !v)}
        className="group w-full flex items-center gap-1.5 px-2.5 h-6 text-[10px] transition-colors hover:bg-bg-secondary/40"
      >
        {/* 弱化色小图标——本行唯一的颜色，作 System/User 类别提示 */}
        <span className="flex-shrink-0 flex items-center opacity-70">{icon}</span>
        {/* 中性微型标签（固定宽对齐摘要起点）；不再用醒目 accent 色 */}
        <span className="flex-shrink-0 w-10 whitespace-nowrap text-left uppercase tracking-wider text-[9px] font-medium text-text-tertiary">
          {label}
        </span>
        {/* 摘要常显（展开时也保留），便于折叠态/展开态都能一眼看到首行 */}
        <span className="flex-1 min-w-0 truncate text-left text-text-tertiary/55 group-hover:text-text-tertiary/80 transition-colors">
          {segments ? renderSegments() : <RedactedText text={content.split('\n')[0] ?? ''} />}
        </span>
        {expanded ? (
          <ChevronDown size={11} className="flex-shrink-0 text-text-tertiary/40" />
        ) : (
          <ChevronRight size={11} className="flex-shrink-0 text-text-tertiary/40" />
        )}
      </button>
      {expanded &&
        (segments ? (
          <div className="px-3 py-2 text-[11px] text-text-secondary whitespace-pre-wrap break-words overflow-auto max-h-[40vh] leading-relaxed bg-bg-secondary/30">
            {renderSegments()}
          </div>
        ) : (
          <pre className="px-3 py-2 text-[11px] text-text-secondary whitespace-pre-wrap break-words overflow-auto max-h-[40vh] leading-relaxed bg-bg-secondary/30">
            <RedactedText text={content} />
          </pre>
        ))}
    </div>
  )
}

/**
 * 用户消息气泡 — 右对齐 accent 浅底圆角，含内联 Token（slash/skill）标签，与主对话框用户气泡同形。
 * 子会话的「起始指令（User）」与「后续追问」共用同一气泡，使子会话转写读起来就是一段对话。
 */
function UserBubble({
  content,
  inlineTokens
}: {
  content: string
  inlineTokens?: Record<string, InlineToken>
}): React.JSX.Element | null {
  if (!content) return null
  const segments = segmentContent(content, inlineTokens)
  return (
    <div className="flex justify-end">
      <div className="max-w-[85%] rounded-xl bg-bg-tertiary/55 text-text-primary text-xs px-2.5 py-1.5 whitespace-pre-wrap break-words">
        {segments.map((seg, idx) => {
          if (seg.type === 'text') {
            return (
              <span key={idx}>
                <RedactedText text={seg.text} />
              </span>
            )
          }
          if (seg.type === 'token') return <TokenBadge key={idx} segment={seg} />
          return <InvalidTokenBadge key={idx} segment={seg} />
        })}
      </div>
    </div>
  )
}

/**
 * 视图里那条「派发时的任务 prompt」（PIN-15）：子对话的第一条用户条目就是它（结果契约在它末尾追加了一段）。
 * 起始指令已经由 register 的 `prompt` 气泡画过（带内联 Token 标签、不带契约段），转写里跳过这一条；只认
 * 第一条用户条目，且正文就是 prompt（或 prompt + 空行 + 契约段）—— 之后同样文字的追问照常显示。没有 prompt
 * （没有登记条目，从视图渲染）→ 一条都不跳。
 */
export function withoutSpawnPrompt(messages: ChatMessage[], prompt: string): ChatMessage[] {
  if (!prompt) return messages
  const index = messages.findIndex((m) => m.role === 'user')
  if (index < 0) return messages
  const first = messages[index]!
  if (first.type !== 'text') return messages
  if (first.content !== prompt && !first.content.startsWith(`${prompt}\n\n`)) return messages
  return [...messages.slice(0, index), ...messages.slice(index + 1)]
}

/** 用户追问 / 错误行（视图逐项共享，没变的不重渲染） */
const SubMessageBubble = memo(function SubMessageBubble({
  msg
}: {
  msg: ChatMessage
}): React.JSX.Element | null {
  const { t } = useTranslation()
  // 系统写的 user 消息（空回复追问 / 后台完成 / 日期 / 目标）不是谁说的话：一行淡色标签，不画成用户气泡。
  // 子会话设不了目标，目标通知照理不会出现在这里；万一出现也只是一句「目标」，不说成后台任务完成
  if (msg.role === 'user' && msg.type === 'text' && msg.metadata?.isSystemNotice) {
    const kind = msg.metadata.noticeKind
    const label =
      kind === EMPTY_REPLY_NOTICE_KIND
        ? t('emptyReplyNotice.title')
        : kind === DATE_NOTICE_KIND
          ? t('dateNotice.title')
          : kind !== undefined && (GOAL_NOTICE_TAGS as readonly string[]).includes(kind)
            ? t('goal.notice.generic')
            : t('backgroundNotice.title')
    return (
      <div className="text-[11px] text-text-tertiary break-words" data-system-notice={kind ?? ''}>
        {label}
      </div>
    )
  }
  // 用户后续追问：复用 UserBubble（与起始指令同形）
  if (msg.role === 'user' && msg.type === 'text') {
    const tokens = (msg.metadata as { inlineTokens?: Record<string, InlineToken> } | null)
      ?.inlineTokens
    return <UserBubble content={msg.content} inlineTokens={tokens} />
  }
  if (msg.type === 'error_event') {
    return (
      <div className="text-[11px] text-error/90 break-words">
        <RedactedText text={msg.content} />
      </div>
    )
  }
  return null
})

/**
 * 一段连续的 assistant 消息 —— 块摊平后按主对话卡的规则分组（相邻的思考 / 已完成工具调用合并成一行 + 计数）。
 * 交回 Fragment：每个分组都是转写区的直接子节点，`focusLast` 的「只亮最后一块」按分组算，不按整段。
 * 视图逐项共享消息对象，所以逐条比引用就知道这一段变没变。
 */
const SubAssistantRun = memo(
  function SubAssistantRun({ msgs }: { msgs: AssistantMessage[] }): React.JSX.Element {
    const groups = useMemo(() => groupConsecutiveSteps(msgs.flatMap((m) => m.blocks)), [msgs])
    return (
      <>
        {groups.map((group) => (
          <StepGroupView key={group.key} group={group} markdownClassName="markdown-body text-xs" />
        ))}
      </>
    )
  },
  (prev, next) =>
    prev.msgs.length === next.msgs.length && prev.msgs.every((m, i) => m === next.msgs[i])
)

/** 子会话流式内容视图（消息列表 + 当前流式 text/thinking/tool 调用） */
export const SubSessionStream = memo(function SubSessionStream({
  sub,
  focusLast
}: {
  sub: SubSessionState
  /** 专注模式下进一步聚焦：淡化转写区除最后一块外的所有内容（最新输出常亮，hover 临时点亮其余） */
  focusLast: boolean
}): React.JSX.Element {
  const { t } = useTranslation()
  const scrollerRef = useRef<HTMLDivElement>(null)
  // 起始指令由 register 的 prompt 气泡画（PIN-15）：转写里跳过视图里的那一条
  const messages = useMemo(
    () => withoutSpawnPrompt(sub.messages, sub.prompt),
    [sub.messages, sub.prompt]
  )
  // 段的 key 按轮次记（见 buildVisibleItems）：段只在尾部长，展开着的合并行不被重挂
  const items = useMemo(() => buildVisibleItems(messages, false), [messages])
  // 实时卡里已经开始执行的工具（视图的 toolRuns 里有它、还没落盘成一条消息）：正在跑 / 刚跑完的工具卡
  const liveRuns = useMemo(() => {
    if (sub.toolExecutions.length === 0) return sub.toolExecutions
    const committed = new Set<string>()
    for (const m of sub.messages) {
      if (m.role !== 'assistant') continue
      for (const block of m.blocks) if (block.type === 'tool') committed.add(block.toolCallId)
    }
    return sub.toolExecutions.filter((run) => !committed.has(run.toolCallId))
  }, [sub.messages, sub.toolExecutions])
  // 底部未落盘的实时工具（执行中 / 待执行 / 参数生成中）合成一组步骤：并行多调用在跑时也折成一行，
  // 与落盘后的 SubAssistantRun 合并行一致，不拆成多行后再收拢
  const liveToolBlocks = useMemo(() => {
    const blocks: AssistantMessage['blocks'] = liveRuns.map((run) => ({
      type: 'tool',
      toolCallId: run.toolCallId,
      toolName: run.toolName,
      args: run.args,
      ...(run.result !== undefined ? { result: run.result } : {}),
      ...(run.status === 'error' ? { isError: true } : {}),
      ...(run.details !== undefined ? { details: run.details } : {})
    }))
    sub.completedStreamingToolCalls.forEach((tc, i) => {
      blocks.push(
        makeLiveToolBlock(tc.toolName, {
          key: `completed-tc-${i}`,
          status: 'pending',
          args: tc.args
        })
      )
    })
    if (sub.streamingToolCall) {
      blocks.push(
        makeLiveToolBlock(sub.streamingToolCall.toolName, {
          key: 'streaming-tc',
          status: 'generating',
          streamingArgsText: sub.streamingToolCall.argsText
        })
      )
    }
    return blocks
  }, [liveRuns, sub.completedStreamingToolCalls, sub.streamingToolCall])
  const liveToolGroups = useMemo(() => groupConsecutiveSteps(liveToolBlocks), [liveToolBlocks])
  // 在跑：本轮还没收尾（register / 子 agent 的 agent_start 之后、sub_session_end 之前），或视图说它忙 ——
  // 视图比余项新时以视图为准（PIN-14：状态还停在 done 而它已经在跑了）
  const busy = sub.status === 'running' || sub.view?.run.state === 'busy'

  // 新增内容自动滚到底部
  useEffect(() => {
    const el = scrollerRef.current
    if (el) el.scrollTop = el.scrollHeight
  }, [messages.length, sub.streamingContent, sub.streamingThinking, liveRuns.length])

  return (
    // 子 agent 跑在父会话里，占位符查父会话的对照表
    <RedactionSessionProvider sessionId={sub.parentSessionId}>
      <div
        ref={scrollerRef}
        className="max-h-[480px] overflow-y-auto overflow-x-hidden no-scrollbar px-3 py-1.5 space-y-1 text-text-secondary"
      >
        {/* System 指令：安静的元信息行（无底色，仅小号弱化色图标），点击展开看全文。
          -mx-3 -mt-2 边到边、底部细分隔线与转写区隔开。focusLast：非最新输出，淡化、hover 点亮。 */}
        <div
          className={`-mx-3 -mt-2 mb-1.5 border-b border-border-secondary/30 ${
            focusLast ? 'opacity-40 transition-opacity duration-200 hover:opacity-100' : ''
          }`}
        >
          <PromptCard
            icon={<Settings size={10} className="text-amber-500/70" />}
            label="System"
            content={sub.systemPrompt}
          />
        </div>

        {/* 转写区收紧行距（含共享 ToolCallBlock/ThinkingBlock），字号与主对话框一致。
          focusLast（专注模式）：直接子块除最后一块外淡化，最新输出常亮，hover 临时点亮其余。 */}
        <div
          className={`space-y-0.5 ${
            focusLast
              ? '[&>*]:opacity-40 [&>*]:transition-opacity [&>*]:duration-200 [&>*:last-child]:opacity-100 [&>*:hover]:opacity-100'
              : ''
          }`}
        >
          {/* 起始 User 指令（注入上下文 + 用户 prompt）：与下方追问同款用户气泡，使转写读起来就是一段对话 */}
          {sub.contextNote && <UserBubble content={sub.contextNote} />}
          <UserBubble content={sub.prompt} inlineTokens={sub.promptInlineTokens} />

          {/* 已落盘的消息：连续的 assistant 消息并成一段，按主对话卡的规则合并步骤 */}
          {items.map((item) => {
            // 压缩摘要自成一项、不带 msgs（派生 agent 不压缩，这里只是不把它丢掉）
            const run = item.msgs ?? (item.msg.role === 'assistant' ? [item.msg] : null)
            return run ? (
              <SubAssistantRun key={item.key} msgs={run} />
            ) : (
              <SubMessageBubble key={item.key} msg={item.msg} />
            )
          })}

          {/* 流式 thinking */}
          {hasThinkingContent(sub.streamingThinking) && (
            <ThinkingBlock
              content={sub.streamingThinking}
              isGenerating={sub.isStreaming && !sub.streamingContent}
            />
          )}

          {/* 流式 text */}
          {sub.streamingContent && (
            <div className="markdown-body text-xs">
              {/* 与 AssistantBubble 同一对上下文：没有它们，代码块会以为自己写完了 —— 交互图会在半截时
                挂上、每来一片就整块重载，mermaid 会把半截源码当成写坏了的图 */}
              <MarkdownStreamingContext.Provider value={sub.isStreaming}>
                <MarkdownSourceContext.Provider
                  value={sub.isStreaming ? sub.streamingContent : null}
                >
                  <ReactMarkdown
                    remarkPlugins={markdownRemarkPlugins}
                    rehypePlugins={markdownRehypePlugins}
                    components={markdownComponents}
                  >
                    {sub.isStreaming
                      ? trimPartialPlaceholder(sub.streamingContent)
                      : sub.streamingContent}
                  </ReactMarkdown>
                </MarkdownSourceContext.Provider>
              </MarkdownStreamingContext.Provider>
              {sub.isStreaming && (
                <span className="inline-block w-2 h-4 ml-0.5 bg-accent/70 animate-pulse rounded-sm" />
              )}
            </div>
          )}

          {/* 未落盘的实时工具（执行中 / 生成中）：合并为一行步骤组；落盘之后由上面的 SubAssistantRun 接着画 */}
          {liveToolGroups.map((group) => (
            <StepGroupView
              key={group.key}
              group={group}
              markdownClassName="markdown-body text-xs"
            />
          ))}

          {/* 结束态结果（如果无流式消息且已结束，显示 result 作为 fallback） */}
          {!busy && sub.messages.length === 0 && !sub.streamingContent && sub.result && (
            /* 实心 tertiary（不带 alpha）：会话面板内 bg-primary/secondary 被对调，
               半透明 tertiary 叠在卡片上差值会腰斩到 ~5/255 */
            <pre className="text-[11px] text-text-secondary bg-bg-tertiary rounded px-2 py-1 whitespace-pre-wrap break-words">
              {sub.result}
            </pre>
          )}

          {/* 空状态兜底 */}
          {messages.length === 0 &&
            !sub.streamingContent &&
            !sub.streamingThinking &&
            !sub.streamingToolCall &&
            liveRuns.length === 0 &&
            busy && (
              <div className="text-[11px] text-text-tertiary italic">
                {t('panel.subAgentStatusRunning')}…
              </div>
            )}
        </div>

        {/* 追问输入框置于转写末尾（随内容滚动，非固定贴底）：仅本轮结束后出现，滚到底即可见 */}
        {!busy && <SubAgentReplyInput subSessionId={sub.subSessionId} />}
      </div>
    </RedactionSessionProvider>
  )
})

/**
 * 子代理追问输入框 —— 复用笔记本输入的磨砂风格，但更简：单行、仅一个发送按钮、整体更矮，
 * 输入框与按钮压缩在同一行。发送走 agent.subAgentPrompt（fire-and-forget，复用该子会话 Agent）。
 * 仅在子代理本轮结束后渲染（调用方据 status 控制），故无需在飞态禁用逻辑。
 */
function SubAgentReplyInput({ subSessionId }: { subSessionId: string }): React.JSX.Element {
  const { t } = useTranslation()
  const [text, setText] = useState('')
  const slashCommands = useChatStore((s) => s.slashCommands)

  const send = (): void => {
    const v = text.trim()
    if (!v) return
    setText('')

    // 斜杠命令展开（与主输入框共用 parseSlashCommandInput）：识别 /cmd 参数 → 构造内联 Token，
    // 发送含标记的展示文本 + tokens；后端解析为发给子 Agent 的真实指令，面板渲染命令标签。
    const parsed = parseSlashCommandInput(v, slashCommands, { sessionId: subSessionId })

    void getSessionChannelApi().agent.subAgentPrompt({
      subSessionId,
      text: parsed?.contentText ?? v,
      inlineTokens: parsed?.inlineTokens
    })
  }

  return (
    <div className="flex items-center gap-0.5 rounded-md border border-border-secondary/40 bg-bg-primary/60 pl-2 pr-0.5">
      <textarea
        value={text}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          // 输入法组字中的回车是「确认选词」，不能当成发送
          if (isImeComposing(e)) return
          if (e.key === 'Enter' && !e.shiftKey) {
            e.preventDefault()
            send()
          }
        }}
        rows={1}
        placeholder={t('panel.subAgentReplyPlaceholder')}
        className="flex-1 resize-none bg-transparent py-1 text-[11px] leading-4 outline-none placeholder:text-text-tertiary/60"
      />
      <button
        onClick={send}
        disabled={!text.trim()}
        className="flex-shrink-0 p-0.5 rounded text-accent hover:bg-bg-hover disabled:text-text-tertiary/40 disabled:hover:bg-transparent transition-colors"
        title={t('panel.subAgentReplySend')}
      >
        <Send size={12} />
      </button>
    </div>
  )
}
