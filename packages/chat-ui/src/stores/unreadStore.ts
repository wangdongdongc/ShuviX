/**
 * 收件箱的已读 / 未读在前端的镜像（docs/inbox-read-state-design.md）。真源在主进程（session_unread 表）：
 * 这里只跟着 `session.unreadChanged` 事件改、靠 `session.unread` 补种，自己从不判定谁读没读。
 *
 * 状态拆成两张表：
 * - `unread`：只放当前未读（`readAt` 缺省）的会话 —— 侧栏红蓝点、行菜单、角标计数、分隔线锚点只看它；
 * - `read`：曾经进入过收件箱、已经读过（带 `readAt`）的会话 —— 收件箱与未读混排供回看。
 *
 * 另记一样只属于这个前端的东西：**这一次打开的会话从哪里起是新内容**（`mark`）。打开一条未读会话的那一刻主进程
 * 就把它标成已读了，它从 `unread` 挪到 `read`；分隔线要画的是「这次打开之前没看过的部分」，所以切进来时先记下锚点，
 * 离开这条会话就不再画。
 */

import { create } from 'zustand'
import { isSessionRead, type SessionUnread } from '@shuvix/chat-protocol/sessionUnread'

interface UnreadState {
  /** 会话 id → 未读（只有当前未读的会话在表里） */
  unread: Record<string, SessionUnread>
  /** 会话 id → 已读历史（曾经进过收件箱且已读，供收件箱原地回看） */
  read: Record<string, SessionUnread>
  /** 此刻展示的会话从哪一刻起是新内容（切进来时它是未读、且有锚点才有） */
  mark: { sessionId: string; at: number } | null
  /** 整份换成主进程的（补种：同时包含未读与已读历史） */
  replaceAll: (entries: Record<string, SessionUnread>) => void
  /** 一条会话的状态变了（事件）：带 readAt = 已读，不带 = 未读，null = 移除 */
  set: (sessionId: string, entry: SessionUnread | null) => void
  /** 切到一条会话时：它此刻未读且有锚点 → 记下；否则清掉 */
  noteOpened: (sessionId: string | null) => void
}

export const useUnreadStore = create<UnreadState>((set, get) => ({
  unread: {},
  read: {},
  mark: null,
  replaceAll: (entries) => {
    const unread: Record<string, SessionUnread> = {}
    const read: Record<string, SessionUnread> = {}
    for (const [id, entry] of Object.entries(entries)) {
      if (isSessionRead(entry)) read[id] = entry
      else unread[id] = entry
    }
    set({ unread, read })
  },
  set: (sessionId, entry) =>
    set((state) => {
      if (entry === null) {
        if (!(sessionId in state.unread) && !(sessionId in state.read)) return state
        const nextUnread = { ...state.unread }
        const nextRead = { ...state.read }
        delete nextUnread[sessionId]
        delete nextRead[sessionId]
        return { unread: nextUnread, read: nextRead }
      }
      if (isSessionRead(entry)) {
        const nextUnread = { ...state.unread }
        delete nextUnread[sessionId]
        return { unread: nextUnread, read: { ...state.read, [sessionId]: entry } }
      }
      const nextRead = { ...state.read }
      delete nextRead[sessionId]
      return { unread: { ...state.unread, [sessionId]: entry }, read: nextRead }
    }),
  noteOpened: (sessionId) => {
    const anchorAt = sessionId ? get().unread[sessionId]?.anchorAt : undefined
    const mark = sessionId && anchorAt !== undefined ? { sessionId, at: anchorAt } : null
    const prev = get().mark
    if (prev?.sessionId === mark?.sessionId && prev?.at === mark?.at) return
    set({ mark })
  }
}))
