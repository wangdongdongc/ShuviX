import { useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { UserTextMessage } from '../../stores/chatStore'
import { SystemNoticeRow } from './SystemNoticeRow'
import { STREAM_PRE_CLASS } from './detailViewport'
import { RedactedText } from './RedactedText'

const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/

/** `YYYY-MM-DD` → 界面语言的完整日期（含星期）；不是日期就回 null */
function formatNoticeDate(date: string | undefined, language: string): string | null {
  const match = date === undefined ? null : ISO_DATE.exec(date)
  if (!match) return null
  const day = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]))
  if (Number.isNaN(day.getTime())) return null
  try {
    return new Intl.DateTimeFormat(language, { dateStyle: 'full' }).format(day)
  } catch {
    return date ?? null
  }
}

function formatDateNoticeDetail(msg: UserTextMessage, language: string): string {
  return (
    formatNoticeDate(msg.metadata?.noticeDate, language) ??
    msg.content.replace(/<\/?date-change>/g, '').trim()
  )
}

/**
 * 附着在用户气泡正上方右对齐的极简日期标注（无图标、无「日期变更」前缀；点击可展开原文）。
 * 正常跨天后发送消息时，日期通知与紧跟其后的用户消息合成同一项，不再单独占一行。
 */
export function InlineDateNotice({ msg }: { msg: UserTextMessage }): React.JSX.Element {
  const { i18n } = useTranslation()
  const [expanded, setExpanded] = useState(false)
  const detail = useMemo(() => formatDateNoticeDetail(msg, i18n.language), [msg, i18n.language])
  return (
    <div
      data-system-notice="date"
      data-notice-state={expanded ? 'expanded' : 'collapsed'}
      className="flex max-w-[85%] flex-col items-end"
    >
      <button
        type="button"
        onClick={() => setExpanded((v) => !v)}
        className="px-1 text-[11px] leading-4 text-text-tertiary hover:text-text-secondary transition-colors cursor-pointer"
      >
        {detail}
      </button>
      {expanded && (
        <pre className={`${STREAM_PRE_CLASS} mt-1 max-w-full text-left`}>
          <RedactedText text={msg.content} />
        </pre>
      )}
    </div>
  )
}

/**
 * 兜底的独立日期通知行 —— 仅在日期通知后面未紧跟普通用户消息（如孤立在末尾或其他通知前）时使用。
 * 去掉图标，保持与对话流一致的极简文字行形态，点击展开可看写给模型的原文。
 */
export function DateNoticeRow({ msg }: { msg: UserTextMessage }): React.JSX.Element {
  const { t, i18n } = useTranslation()
  const detail = useMemo(() => formatDateNoticeDetail(msg, i18n.language), [msg, i18n.language])
  return (
    <SystemNoticeRow kind="date" label={t('dateNotice.title')} detail={detail}>
      <pre className={`${STREAM_PRE_CLASS} my-1`}>
        <RedactedText text={msg.content} />
      </pre>
    </SystemNoticeRow>
  )
}
