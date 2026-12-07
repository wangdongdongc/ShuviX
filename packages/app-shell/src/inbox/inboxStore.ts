/**
 * 收件箱的数据来源（此刻在运行 / 在等你 / 回复（未读与已读历史），见 inboxItems.ts）。
 *
 * 收件箱是左侧栏的一种视图（2026-11-16 起），与会话并排常驻：点一行 = 中间打开那条会话，收件箱不动。
 * 已读状态由主进程在 session_unread 表中保留（`readAt`），与未读按 `since` 倒序混排，打开未读后原地变已读样式不跳位。
 */

import { useMemo } from 'react'
import {
  selectAllPendingCounts,
  selectBgRunKinds,
  selectStreamingSessions,
  taskRunKind,
  useBgTaskStore,
  useChatStore,
  useUnreadStore
} from '@shuvix/chat-ui'
import { inboxSectionsOf, type InboxSections } from './inboxItems'

/**
 * 收件箱的各节（侧栏那一行的计数与收件箱面板共用这一份）。
 * 侧栏计数只取 `waiting.length + unread.length`，`read` 不计入未读数。
 */
export function useInboxSections(): InboxSections {
  const sessions = useChatStore((s) => s.sessions)
  const streaming = useChatStore(selectStreamingSessions)
  const askCounts = useChatStore(selectAllPendingCounts)
  // 在跑的是哪一种：侧栏用的同一个选择器，两处的记号才不会对不上
  const backgroundRunKinds = useBgTaskStore(selectBgRunKinds)
  const tasks = useBgTaskStore((s) => s.tasks)
  const unread = useUnreadStore((s) => s.unread)
  const read = useUnreadStore((s) => s.read)
  const backgroundCommands = useMemo(() => {
    const commands: Record<string, string[]> = {}
    const open = Object.values(tasks)
      .filter((task) => taskRunKind(task) === 'resident')
      .sort((a, b) => a.startedAt - b.startedAt)
    for (const task of open) {
      if (task.subject.kind === 'bash') (commands[task.sessionId] ??= []).push(task.subject.command)
    }
    return commands
  }, [tasks])
  return useMemo(
    () =>
      inboxSectionsOf({
        sessions,
        streaming,
        askCounts,
        backgroundRunKinds,
        backgroundCommands,
        unread,
        read
      }),
    [sessions, streaming, askCounts, backgroundRunKinds, backgroundCommands, unread, read]
  )
}
