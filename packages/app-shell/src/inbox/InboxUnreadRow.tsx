/**
 * 收件箱「新回复」那一节的一行（R1，docs/inbox-read-state-design.md §7）：行首蓝点（这一轮出错是红点）、
 * 标题加粗、最后那张回复的一句、行尾时间；悬停时时间换成「标为已读」✓。点行 = 打开会话（来到眼前即读过）；摘录只是
 * 索引，列表里看到它不算读过。
 *
 * 已读的历史行（`item.read`）留在原处供回看：行首换成宿主给的那枚会话图标（`readIcon`），
 * 标题不加粗，悬停时时间换成「标为未读」。
 *
 * 摘录要读那条会话的消息：只读收件箱里列出来的前 20 条，按「会话 + 变成未读的时刻」记一次，不重复读。
 *
 * 那个请求里有任务列表的（2026-11-14）：同一份消息折出来的列表画在标题下面，替掉那一句摘录（InboxTaskList.tsx）。
 */

import { useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Check, CircleDot } from 'lucide-react'
import { getChatApi, RedactedText, RedactionSessionProvider } from '@shuvix/chat-ui'
import { taskListOfMessages, type TaskListSnapshot } from '@shuvix/chat-protocol/taskList'
import { lastReplyText, unreadTimeLabel, type UnreadInboxItem } from './inboxItems'
import { InboxReplyTaskList } from './InboxTaskList'
import { GlyphCell, InboxLine, UnreadGlyph } from './InboxLine'

/** 摘录读多少条会话：收件箱里的新回复一般没几条，读太多会把打开收件箱拖慢 */
const EXCERPT_LIMIT = 20

const excerptKey = (item: UnreadInboxItem): string => `${item.session.id}\n${item.unread.since}`

/** 一行新回复从那条会话的消息里读出来的东西：最后那张回复的一句（没有字 = null）、那个请求的任务列表（没有 = undefined） */
export interface ReplyExcerpt {
  text: string | null
  taskList: TaskListSnapshot | undefined
}

const NO_EXCERPT: ReplyExcerpt = { text: null, taskList: undefined }

/** 「新回复」各行的摘录状态：已读到的摘录表 + 正在拉取中的 key（用于占位，防止异步回包时列表跳动） */
export interface ReplyExcerptsState {
  excerpts: Record<string, ReplyExcerpt>
  loading: ReadonlySet<string>
}

/** 「新回复」各行的摘录：key（会话 + 变成未读的时刻）→ 摘录；还没读到的不在表里 */
export function useReplyExcerpts(items: UnreadInboxItem[]): ReplyExcerptsState {
  const [excerpts, setExcerpts] = useState<Record<string, ReplyExcerpt>>({})
  const requested = useRef(new Set<string>())
  const targetKeys = useMemo(() => items.slice(0, EXCERPT_LIMIT).map(excerptKey), [items])
  useEffect(() => {
    for (const item of items.slice(0, EXCERPT_LIMIT)) {
      const key = excerptKey(item)
      if (requested.current.has(key)) continue
      requested.current.add(key)
      getChatApi()
        .message.list(item.session.id)
        .then((messages) =>
          setExcerpts((prev) => ({
            ...prev,
            [key]: { text: lastReplyText(messages), taskList: taskListOfMessages(messages) }
          }))
        )
        .catch(() => setExcerpts((prev) => ({ ...prev, [key]: NO_EXCERPT })))
    }
  }, [items])
  const loading = useMemo(() => {
    const set = new Set<string>()
    for (const key of targetKeys) {
      if (!(key in excerpts)) set.add(key)
    }
    return set
  }, [targetKeys, excerpts])
  return { excerpts, loading }
}

export interface InboxUnreadRowProps {
  item: UnreadInboxItem
  excerpts: Record<string, ReplyExcerpt>
  /** 正在拉取摘录的 key 集合：拉取期间先占住一行预览高度，避免逐条回包导致列表跳动 */
  loadingExcerpts?: ReadonlySet<string>
  now: number
  /** 挂在父会话下面 */
  indent?: boolean
  /** 行尾的其它控件（父会话行上的子会话圆点） */
  trailing?: React.ReactNode
  /** 这条会话正开在中间 */
  selected?: boolean
  /** 专注模式下淡化（非当前选中行） */
  dim?: boolean
  /** 已读行（`item.read`）行首画的会话图标 */
  readIcon?: React.ReactNode
  onOpen: (sessionId: string) => void
  /** 宿主给不出「标为已读」（没有 `session.markRead`）时不传，✓ 不出现 */
  onMarkRead?: (sessionId: string) => void
  /** 宿主给不出「标为未读」（没有 `session.markUnread`）时不传 */
  onMarkUnread?: (sessionId: string) => void
}

export function InboxUnreadRow({
  item,
  excerpts,
  loadingExcerpts,
  now,
  indent = false,
  trailing,
  selected = false,
  dim = false,
  readIcon,
  onOpen,
  onMarkRead,
  onMarkUnread
}: InboxUnreadRowProps): React.JSX.Element {
  const { t } = useTranslation()
  const { session, unread } = item
  const isRead = !!item.read
  const key = excerptKey(item)
  const excerpt = excerpts[key]
  const isLoading = !excerpt && !!loadingExcerpts?.has(key)
  // 已读行不再展开计划 / 任务列表，回退展示单行回复摘录
  const taskList = isRead ? undefined : excerpt?.taskList
  const preview = isLoading ? (
    <span aria-hidden="true" data-inbox-preview-loading="" className="flex h-[1lh] items-center">
      <span className="h-[0.75em] w-3/5 max-w-[180px] rounded bg-text-tertiary/12 animate-pulse motion-reduce:animate-none" />
    </span>
  ) : !taskList && excerpt?.text ? (
    <RedactedText text={excerpt.text} />
  ) : null
  return (
    <RedactionSessionProvider sessionId={session.id}>
      <InboxLine
        attrs={{
          'data-inbox-unread': session.id,
          'data-inbox-failed': !isRead && unread.failed ? '' : undefined,
          'data-inbox-read': isRead ? '' : undefined
        }}
        leading={
          isRead && readIcon ? (
            <GlyphCell>{readIcon}</GlyphCell>
          ) : (
            <UnreadGlyph
              failed={!!unread.failed}
              label={unread.failed ? t('inbox.failed') : t('inbox.unreadSection')}
            />
          )
        }
        title={<RedactedText text={session.title} />}
        titleClassName={
          isRead
            ? selected
              ? 'font-medium text-text-primary'
              : 'font-medium text-text-primary/85 group-hover:text-text-primary'
            : 'font-semibold text-text-primary'
        }
        preview={preview}
        below={taskList ? <InboxReplyTaskList sessionId={session.id} snapshot={taskList} /> : null}
        meta={unreadTimeLabel(unread.since, now)}
        hoverMeta={
          !isRead && onMarkRead ? (
            <button
              type="button"
              data-inbox-mark-read={session.id}
              onClick={() => onMarkRead(session.id)}
              title={t('inbox.markRead')}
              aria-label={t('inbox.markRead')}
              className="flex h-6 w-6 items-center justify-center rounded-md bg-bg-primary text-text-secondary transition-colors hover:text-text-primary"
            >
              <Check size={14} aria-hidden="true" />
            </button>
          ) : isRead && onMarkUnread ? (
            <button
              type="button"
              data-inbox-mark-unread={session.id}
              onClick={() => onMarkUnread(session.id)}
              title={t('sidebar.markUnread')}
              aria-label={t('sidebar.markUnread')}
              className="flex h-6 w-6 items-center justify-center rounded-md bg-bg-primary text-text-secondary transition-colors hover:text-text-primary"
            >
              <CircleDot size={14} aria-hidden="true" />
            </button>
          ) : undefined
        }
        trailing={trailing}
        indent={indent}
        selected={selected}
        dim={dim}
        onOpen={() => onOpen(session.id)}
      />
    </RedactionSessionProvider>
  )
}
