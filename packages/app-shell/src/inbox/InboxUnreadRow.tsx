/**
 * 收件箱里一条回复会话的行（未读与已读，docs/inbox-read-state-design.md §7）：行首蓝点（这一轮出错是红点）、
 * 标题加粗、行尾时间；悬停时时间换成「标为已读」✓。点行 = 打开会话（来到眼前即读过）。
 * 会话行只有单行（同常规会话展示），标题下不挂回复摘要。
 *
 * 已读的历史行（`item.read`）留在原处供回看：行首换成宿主给的那枚会话图标（`readIcon`），
 * 标题不加粗，悬停时时间换成「标为未读」。
 *
 * 未读行那个请求里有任务列表的：只读前 20 条回复会话的消息（按「会话 + 变成未读的时刻」记一次，不重复读），
 * 把列表画在标题下面（InboxTaskList.tsx）；已读行不展开任务列表。
 */

import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Check, CircleDot } from 'lucide-react'
import { getChatApi, RedactedText, RedactionSessionProvider } from '@shuvix/chat-ui'
import { taskListOfMessages, type TaskListSnapshot } from '@shuvix/chat-protocol/taskList'
import { unreadTimeLabel, type UnreadInboxItem } from './inboxItems'
import { InboxReplyTaskList } from './InboxTaskList'
import { GlyphCell, InboxLine, UnreadGlyph } from './InboxLine'

/** 任务列表读多少条会话的消息：读太多会把打开收件箱拖慢 */
const TASK_LIST_FETCH_LIMIT = 20

const replyKey = (item: UnreadInboxItem): string => `${item.session.id}\n${item.unread.since}`

/** 未读回复会话的任务列表（没有 = undefined）；key（会话 + 变成未读的时刻）→ 快照 */
export function useReplyTaskLists(
  items: UnreadInboxItem[]
): Record<string, TaskListSnapshot | undefined> {
  const [taskLists, setTaskLists] = useState<Record<string, TaskListSnapshot | undefined>>({})
  const requested = useRef(new Set<string>())
  useEffect(() => {
    for (const item of items.slice(0, TASK_LIST_FETCH_LIMIT)) {
      const key = replyKey(item)
      if (requested.current.has(key)) continue
      requested.current.add(key)
      getChatApi()
        .message.list(item.session.id)
        .then((messages) =>
          setTaskLists((prev) => ({ ...prev, [key]: taskListOfMessages(messages) }))
        )
        .catch(() => setTaskLists((prev) => ({ ...prev, [key]: undefined })))
    }
  }, [items])
  return taskLists
}

export interface InboxUnreadRowProps {
  item: UnreadInboxItem
  /** 未读回复会话的任务列表快照表（`useReplyTaskLists`） */
  taskLists: Record<string, TaskListSnapshot | undefined>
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
  taskLists,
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
  // 已读行不再展开任务列表
  const taskList = isRead ? undefined : taskLists[replyKey(item)]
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
              : 'text-text-secondary group-hover:text-text-primary'
            : 'font-semibold text-text-primary'
        }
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
