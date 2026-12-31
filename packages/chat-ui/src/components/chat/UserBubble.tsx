import { memo, useRef, useState } from 'react'
import { useClampedOverflow } from '../../hooks/useClampedOverflow'
import { useTranslation } from 'react-i18next'
import { Copy, Check, RotateCcw, ChevronDown, ChevronUp } from 'lucide-react'
import { copyToClipboard } from '../../utils/clipboard'
import type { UserTextMessage } from '../../stores/chatStore'
import { segmentContent, resolveTokensForCopy } from '@shuvix/chat-protocol/utils/inlineTokens'
import { imageSrc } from '@shuvix/chat-protocol/utils/imageSrc'
import { openImageViewer } from '../../stores/imageViewerStore'
import { TokenBadge, InvalidTokenBadge } from './InlineTokenBadge'
import { OriginBadge, hasOriginBadge } from './OriginBadge'
import { SuggestionOriginTag } from './SuggestionCards'
import { InlineDateNotice } from './DateNoticeRow'
import { InlineEnvChangeNotice } from './EnvChangeNoticeRow'
import { RedactedText } from './RedactedText'
import { useRestoreForCopy } from '../../hooks/useRedaction'
import { useChatDensity } from '../../host/chatHostContext'

interface UserBubbleProps {
  msg: UserTextMessage
  onRollback?: () => void
  /** 乐观占位：正在发送、后端还没落库 —— 压淡一档，落库后换成真实那条时恢复 */
  pending?: boolean
  /** 追加消息按实际排版预览前三行。 */
  compactPreview?: boolean
  /** 气泡右上方那一行的附加内容（排队气泡的档位标记） */
  metaSlot?: React.ReactNode
  /** 操作行末尾的附加内容，常驻显示（排队气泡的撤回） */
  actionSlot?: React.ReactNode
  /** 没有文字时气泡里显示的占位（排队气泡：只有图片的那条） */
  emptyText?: string
  /** 历史定位跳转落定后的短时高亮（仅高亮气泡本身，不波及行外空白） */
  highlighted?: boolean
  /** 紧贴在这条消息前的日期变更通知（贴在气泡正上方右对齐，不再单独占一行） */
  dateNotice?: UserTextMessage
  /** 紧贴在这条消息前的运行环境变更通知（贴在气泡正上方右对齐，不再单独占一行） */
  envChangeNotice?: UserTextMessage
}

/** 超过任一阈值即默认折叠（行数 / 字符数，字符兜底捕捉无换行长段落） */
const COLLAPSE_LINE_THRESHOLD = 15
const COLLAPSE_CHAR_THRESHOLD = 1200
/** 折叠态内容最大高度（px），需明显小于阈值行数渲染高度避免「差一点」的折叠 */
const COLLAPSED_MAX_HEIGHT = 300
/** 折叠态底部渐隐高度（px） */
const COLLAPSE_FADE_HEIGHT = 40

/**
 * 用户消息气泡 — 右对齐浅色气泡（与子智能体面板转写同形）：纯文本 + 内联 Token + 附图，
 * 不是本机窗口打的（远程、Chrome、别的会话……）气泡换成来源的配色，来源标识与「采纳的提议」标签在气泡右上方
 * （右缘与气泡对齐 —— 放在下方那行时，后面不可见的操作图标还占着位，短消息的标签就歪到了气泡左边）；
 * 操作（复制/回退）在气泡下方一行，桌面悬浮才显形，触屏密度（手机）没有悬浮：点一下气泡出现、再点收起。
 * 超长内容（长粘贴无法覆盖的手打长文/渠道来源/历史消息）默认折叠：截断 + 渐隐 + 展开按钮
 */
export const UserBubble = memo(function UserBubble({
  msg,
  onRollback,
  pending = false,
  compactPreview = false,
  metaSlot,
  actionSlot,
  emptyText,
  highlighted = false,
  dateNotice,
  envChangeNotice
}: UserBubbleProps): React.JSX.Element {
  const { t } = useTranslation()
  const [copied, setCopied] = useState(false)
  const [expanded, setExpanded] = useState(false)
  const touch = useChatDensity() === 'touch'
  // 触屏：操作图标点气泡才出（每条消息下面都常驻一排图标太吵）
  const [showActions, setShowActions] = useState(false)
  const restore = useRestoreForCopy()

  const handleCopy = (): void => {
    // 复制还原用户原文：paste token 展开为完整粘贴内容，cmd/at 用人读 displayText；脱敏的占位符换回真值
    copyToClipboard(restore(resolveTokensForCopy(msg.content, msg.metadata?.inlineTokens)))
    setCopied(true)
    setTimeout(() => setCopied(false), 2000)
  }

  // 使用 segmentContent 将消息拆分为 text / token / invalid_token 段
  const segments = segmentContent(msg.content, msg.metadata?.inlineTokens)

  const lineCount = msg.content.split('\n').length
  const textRef = useRef<HTMLDivElement>(null)
  const previewClamped = compactPreview && !expanded
  const overflowing = useClampedOverflow(textRef, msg.content, previewClamped)
  const isLong = compactPreview
    ? overflowing
    : lineCount > COLLAPSE_LINE_THRESHOLD || msg.content.length > COLLAPSE_CHAR_THRESHOLD
  const collapsed = !compactPreview && isLong && !expanded
  // 折叠态把 3+ 连续换行压成 2（仅影响显示，展开/复制/发送均为原文）
  const displaySegments = collapsed
    ? segments.map((seg) =>
        seg.type === 'text' ? { ...seg, text: seg.text.replace(/\n{3,}/g, '\n\n') } : seg
      )
    : segments

  // 折叠渐隐用遮罩而非叠加渐变层：气泡有自己的底色，叠 bg-primary 渐变会露馅
  const fadeMask = `linear-gradient(to bottom, #000 calc(100% - ${COLLAPSE_FADE_HEIGHT}px), transparent)`

  const origin = msg.metadata?.origin
  const showOrigin = hasOriginBadge(origin)
  // 右上方那行有没有东西：来源只标非本机的（同 OriginBadge），提议只标采纳来的
  const fromSuggestion = !!origin && 'suggestion' in origin && !!origin.suggestion
  const hasMeta = showOrigin || fromSuggestion || !!metaSlot
  // 操作图标：统一 32×32px 热区；触屏/点击气泡可切出（不依赖 hover），桌面仍可悬停直接显现
  const iconCls = showActions
    ? 'h-8 w-8 flex items-center justify-center rounded-lg hover:text-text-primary hover:bg-bg-hover/50 active:bg-bg-active transition-colors'
    : touch
      ? 'h-8 w-8 flex items-center justify-center rounded-lg active:bg-bg-hover'
      : 'opacity-0 group-hover:opacity-100 h-8 w-8 flex items-center justify-center rounded-lg hover:text-text-primary hover:bg-bg-hover/50 active:bg-bg-active transition-all'
  const iconSize = 15
  const actionsShown = !touch || showActions

  return (
    <div
      data-msg-pending={pending || undefined}
      className={`group flex flex-col items-end gap-1 px-4 pt-4 pb-2 transition-opacity ${
        pending ? 'opacity-60' : ''
      }`}
    >
      {dateNotice && <InlineDateNotice msg={dateNotice} />}
      {envChangeNotice && <InlineEnvChangeNotice msg={envChangeNotice} />}

      {/* 这条消息的右上方（附图也在它下面）：来源（本机窗口打的不标）与「采纳的提议」（文字由 agent 写） */}
      {hasMeta && (
        <div data-user-meta="" className="flex max-w-[85%] items-center justify-end gap-1">
          <SuggestionOriginTag origin={origin} />
          {origin && <OriginBadge origin={origin} />}
          {metaSlot}
        </div>
      )}

      {/* 图片 */}
      {msg.metadata?.images && msg.metadata.images.length > 0 && (
        <div className="flex flex-wrap justify-end gap-2">
          {msg.metadata.images.map((img, idx) => (
            <button
              key={idx}
              type="button"
              data-user-image={idx}
              className="block cursor-zoom-in rounded-lg"
              onClick={() => {
                const images = msg.metadata?.images ?? []
                openImageViewer(
                  images.map((im, i) => ({
                    src: imageSrc(im),
                    mimeType: im.mimeType,
                    name: t('message.attachment', { index: i + 1 })
                  })),
                  idx
                )
              }}
            >
              <img
                src={imageSrc(img)}
                alt={t('message.attachment', { index: idx + 1 })}
                className={`max-w-[240px] max-h-[180px] rounded-xl border border-border-secondary/35 object-contain transition-shadow duration-500 ${
                  highlighted && !msg.content && !emptyText ? 'ring-2 ring-accent/50' : ''
                }`}
              />
            </button>
          ))}
        </div>
      )}

      {/* 气泡 */}
      <div className="flex w-full justify-end">
        <div
          data-user-bubble=""
          data-jump-highlight={highlighted ? '' : undefined}
          onClick={() => {
            // 正在选字时不翻转操作栏；点气泡本身时切换显露（让无 hover 的 iPad 也能随时操作）
            if (window.getSelection()?.toString()) return
            setShowActions((v) => !v)
          }}
          className={`max-w-[85%] rounded-2xl text-text-primary px-3.5 py-2 transition-[box-shadow,background-color] duration-500 ${
            highlighted ? 'bg-bg-tertiary/90 ring-2 ring-accent/45 shadow-sm' : 'bg-bg-tertiary/55'
          }`}
          data-origin-tone={origin && showOrigin ? origin.kind : undefined}
        >
          <div
            ref={compactPreview ? textRef : undefined}
            className={`whitespace-pre-wrap break-words leading-relaxed${previewClamped ? ' line-clamp-3' : ''}`}
            style={{
              fontSize: 'var(--app-font-size, 14px)',
              ...(collapsed
                ? {
                    maxHeight: `${COLLAPSED_MAX_HEIGHT}px`,
                    overflow: 'hidden',
                    maskImage: fadeMask,
                    WebkitMaskImage: fadeMask
                  }
                : {})
            }}
          >
            {displaySegments.map((seg, idx) => {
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
            {!msg.content && emptyText && <span className="text-text-tertiary">{emptyText}</span>}
          </div>
        </div>
      </div>

      {/* 气泡下方的操作行：桌面端展开键与操作图标一同随悬浮/点击显隐；触屏端展开键常驻，操作图标点过气泡才出 */}
      <div data-user-actions="" className="flex items-center gap-1 text-text-tertiary">
        {isLong && (
          <button
            type="button"
            aria-expanded={expanded}
            onClick={() => setExpanded((v) => !v)}
            className={`${
              !touch && !showActions
                ? 'opacity-0 group-hover:opacity-100 focus-visible:opacity-100 '
                : ''
            }mr-1 flex items-center gap-1 text-xs hover:text-text-secondary transition-all`}
          >
            {expanded ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
            {expanded
              ? t('message.collapseLines')
              : compactPreview
                ? t('pendingInputs.showFullText')
                : t('message.expandLines', { lines: lineCount })}
          </button>
        )}
        {/* 复制 */}
        {actionsShown && msg.content && (
          <button
            onClick={handleCopy}
            className={iconCls}
            title={t('message.copy')}
            aria-label={t('message.copy')}
          >
            {copied ? <Check size={iconSize} className="text-success" /> : <Copy size={iconSize} />}
          </button>
        )}
        {/* 回退 */}
        {actionsShown && onRollback && (
          <button
            onClick={onRollback}
            className={iconCls}
            title={t('message.rollback')}
            aria-label={t('message.rollback')}
          >
            <RotateCcw size={iconSize} />
          </button>
        )}
        {actionSlot}
      </div>
    </div>
  )
})
