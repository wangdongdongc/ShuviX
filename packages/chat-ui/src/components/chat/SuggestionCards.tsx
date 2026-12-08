import { createContext, useContext, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Loader2 } from 'lucide-react'
import {
  suggestionGroupKey,
  suggestionsOf,
  type AcceptSuggestionResult,
  type SuggestionGroupState
} from '@shuvix/chat-protocol/suggestions'
import type { InputOrigin } from '@shuvix/chat-protocol/types/inputOrigin'
import { suggestionImagesOf } from '@shuvix/chat-protocol/shownImages'
import { getHostApi } from '../../api/chatApi'
import { useChatDensity } from '../../host/chatHostContext'
import { useResolveMediaUrl } from '../../host/mediaUrl'
import { ShownImageView } from './ShownImagesBlock'
import type { AssistantBlock } from '../../stores/chatStore'

/**
 * 这条会话里每组提议的状态（`suggestionStatesOf` 的结果，Conversation 按整条消息列表算好往下给）。没有 Provider =
 * 不知道会话（比如别处借用这张卡）：卡片只读
 */
export const SuggestionContext = createContext<{
  sessionId: string
  states: ReadonlyMap<string, SuggestionGroupState>
} | null>(null)

/** 采纳被拒的原因 → 给人读的一句 */
function failureText(
  result: Extract<AcceptSuggestionResult, { success: false }>,
  t: (key: string, opts?: Record<string, unknown>) => string
): string {
  if (result.reason === 'closed') return t('suggestion.errorClosed')
  if (result.reason === 'not-found') return t('suggestion.errorNotFound')
  return t('suggestion.errorFailed', { error: result.error ?? '' })
}

/**
 * 一次 `suggest` 调用的提议卡片（画在助手卡片底部，不进步骤组）：无边框的极简横向卡片，不含额外标签或按钮，每张展示
 * 标题、可选说明和采纳后要发的那句话（全文）。点击卡片本身（或聚焦后按 Enter/Space）→ 主进程核对后把那句话作为用户
 * 回复发进会话（会话在跑就是 steer）。之后用户说了别的话，这组就关了。
 * 带图的那张在卡片顶部展示缩略图（快照在调用详情里，下标同参数）；点图是看图，不算采纳。
 *
 * 状态全从会话本身读（见 chat-protocol `suggestions.ts`）；这里只多一个「刚点过、会话里还没出现那条消息」的本地态。
 */
export function SuggestionCards({
  messageId,
  block
}: {
  messageId: string
  block: Extract<AssistantBlock, { type: 'tool' }>
}): React.JSX.Element | null {
  const { t } = useTranslation()
  const ctx = useContext(SuggestionContext)
  const [sending, setSending] = useState<number | null>(null)
  const [error, setError] = useState<string | null>(null)
  const touch = useChatDensity() === 'touch'
  // 取不到本地文件地址的宿主（Chrome 侧栏）不画图
  const canShowImages = useResolveMediaUrl() !== null
  const items = suggestionsOf(block.args)
  if (!items.some(Boolean)) return null
  const images = canShowImages ? suggestionImagesOf(block.details) : []

  const state: SuggestionGroupState = ctx?.states.get(
    suggestionGroupKey(messageId, block.toolCallId)
  ) ?? { status: 'closed' }
  // 宿主面（`getHostApi`）：Chrome 侧边栏只注入了会话通道，这里取到 null → 卡片只读（getChatApi 在那里会抛）
  const accept = getHostApi()?.suggestion?.accept
  const interactive = state.status === 'open' && !!ctx && !!accept
  const canAccept = interactive && sending === null

  const onAccept = async (index: number): Promise<void> => {
    if (!ctx || !accept || !canAccept) return
    setSending(index)
    setError(null)
    try {
      const result = await accept({
        sessionId: ctx.sessionId,
        messageId,
        toolCallId: block.toolCallId,
        index
      })
      if (!result.success) {
        setSending(null)
        setError(failureText(result, t))
      }
      // 成功：那条消息随会话视图到达，这组随之变成「已采纳」；在那之前卡片保持忙碌，免得再点一次
    } catch (e) {
      setSending(null)
      setError(t('suggestion.errorFailed', { error: e instanceof Error ? e.message : String(e) }))
    }
  }

  return (
    <div data-suggestions data-suggestion-state={state.status} className="mt-3 space-y-2">
      <div className="grid gap-2 grid-cols-[repeat(auto-fit,minmax(min(100%,13rem),1fr))]">
        {items.map((item, index) => {
          if (!item) return null
          const accepted = state.status === 'accepted' && state.index === index
          const isSendingThis = interactive && sending === index
          const dimmed =
            (state.status !== 'open' && !accepted) ||
            (interactive && sending !== null && !isSendingThis)
          const image = images[index]
          const cardStateClass =
            accepted || isSendingThis
              ? 'bg-accent/[0.08]'
              : canAccept
                ? 'group cursor-pointer bg-bg-tertiary/35 hover:bg-bg-tertiary/75 active:bg-bg-hover/70 active:scale-[0.99] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40'
                : 'bg-bg-tertiary/25'
          return (
            <div
              key={index}
              data-suggestion-index={index}
              data-suggestion-accepted={accepted || undefined}
              data-suggestion-accept={interactive ? '' : undefined}
              role={interactive ? 'button' : undefined}
              tabIndex={interactive && canAccept ? 0 : undefined}
              aria-disabled={interactive && !canAccept ? true : undefined}
              onClick={
                interactive
                  ? () => {
                      if (typeof window !== 'undefined' && window.getSelection()?.toString()) return
                      void onAccept(index)
                    }
                  : undefined
              }
              onKeyDown={
                interactive
                  ? (e) => {
                      if (e.target !== e.currentTarget) return
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault()
                        void onAccept(index)
                      }
                    }
                  : undefined
              }
              className={`flex flex-col rounded-xl px-3 py-2.5 transition-all duration-150 ${cardStateClass} ${
                dimmed ? 'opacity-50' : ''
              }`}
            >
              {image && (
                <div
                  data-suggestion-thumb-slot
                  className={`relative mb-2 w-full flex-shrink-0 ${touch ? 'h-24' : 'h-28'}`}
                >
                  <div data-suggestion-image className="absolute inset-0">
                    <ShownImageView image={image} variant="thumb" />
                  </div>
                </div>
              )}
              <div className="min-w-0 flex-1">
                <div className="flex items-start justify-between gap-2">
                  <div
                    className={`text-xs font-medium leading-snug break-words transition-colors ${
                      accepted || isSendingThis
                        ? 'text-text-primary'
                        : 'text-text-secondary group-hover:text-text-primary'
                    }`}
                  >
                    {item.title}
                  </div>
                  {isSendingThis && (
                    <Loader2 size={12} className="mt-0.5 flex-shrink-0 animate-spin text-accent" />
                  )}
                </div>
                {item.detail && (
                  <div className="mt-1 text-[11px] leading-relaxed text-text-tertiary break-words">
                    {item.detail}
                  </div>
                )}
                {/* 采纳时发出去的就是这句话：全文显示，用户点之前看得见自己在同意什么 */}
                <div
                  data-suggestion-message
                  className="mt-1 whitespace-pre-wrap break-words text-[11px] leading-relaxed text-text-tertiary/80"
                >
                  {item.message}
                </div>
              </div>
            </div>
          )
        })}
      </div>
      {error && (
        <div data-suggestion-error className="px-1 text-[11px] text-error">
          {error}
        </div>
      )}
    </div>
  )
}

/** 用户气泡下的「采纳的提议」小标签：这句话是点提议发出的，文字由 agent 写（本机窗口发的也标） */
export function SuggestionOriginTag({
  origin
}: {
  origin: InputOrigin | undefined
}): React.JSX.Element | null {
  const { t } = useTranslation()
  if (!origin || !('suggestion' in origin) || !origin.suggestion) return null
  return (
    <span
      data-origin-suggestion
      title={t('message.originSuggestionHint')}
      className="inline-flex items-center rounded-full bg-bg-tertiary/60 px-2 py-px text-[10px] font-medium text-text-secondary"
    >
      {t('message.originSuggestion')}
    </span>
  )
}
