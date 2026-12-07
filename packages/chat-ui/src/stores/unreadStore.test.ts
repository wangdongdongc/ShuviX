/**
 * useUnreadStore —— 收件箱已读 / 未读的前端镜像（拆成 unread / read 两张表 + 分隔线锚点 mark）。
 *
 *   UST-1  replaceAll 按 isSessionRead 拆表，重复补种清空旧残留键
 *   UST-2  set 处理未读 / 已读 / null 三种形态；对不存在键传 null 不触发多余通知
 *   UST-3  noteOpened 仅对 unread 且带 anchorAt 的会话设置 mark；对 read（含 anchorAt）、无 anchorAt 手动未读、null 均设 mark = null
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SessionUnread } from '@shuvix/chat-protocol/sessionUnread'
import { useUnreadStore } from './unreadStore'

const unread = (over: Partial<SessionUnread> = {}): SessionUnread => ({
  since: 100,
  failed: false,
  manual: false,
  ...over
})

beforeEach(() => {
  useUnreadStore.setState({ unread: {}, read: {}, mark: null })
})

describe('UST-1 replaceAll splits unread and read, clearing stale keys', () => {
  it('UST-1 splits entries by isSessionRead and drops previous keys on subsequent replaceAll', () => {
    const u1 = unread({ since: 100, anchorAt: 90 })
    const r1 = unread({ since: 200, anchorAt: 190, readAt: 250 })
    const rZero = unread({ since: 300, readAt: 0 })

    useUnreadStore.getState().replaceAll({ u1, r1, rZero })
    expect(useUnreadStore.getState().unread).toEqual({ u1 })
    expect(useUnreadStore.getState().read).toEqual({ r1, rZero })

    const u2 = unread({ since: 400 })
    useUnreadStore.getState().replaceAll({ u2 })
    expect(useUnreadStore.getState().unread).toEqual({ u2 })
    expect(useUnreadStore.getState().read).toEqual({})
  })
})

describe('UST-2 set transitions between unread, read, and removed', () => {
  it('UST-2 moves session across unread/read/null and avoids redundant notifications on missing null', () => {
    const u = unread({ since: 100, anchorAt: 90 })
    const r = unread({ since: 100, anchorAt: 90, readAt: 150 })

    useUnreadStore.getState().set('s1', u)
    expect(useUnreadStore.getState().unread).toEqual({ s1: u })
    expect(useUnreadStore.getState().read).toEqual({})

    useUnreadStore.getState().set('s1', r)
    expect(useUnreadStore.getState().unread).toEqual({})
    expect(useUnreadStore.getState().read).toEqual({ s1: r })

    useUnreadStore.getState().set('s1', u)
    expect(useUnreadStore.getState().unread).toEqual({ s1: u })
    expect(useUnreadStore.getState().read).toEqual({})

    useUnreadStore.getState().set('s1', null)
    expect(useUnreadStore.getState().unread).toEqual({})
    expect(useUnreadStore.getState().read).toEqual({})

    // 对不存在的键传 null：不触发订阅通知
    const listener = vi.fn()
    const unsub = useUnreadStore.subscribe(listener)
    try {
      useUnreadStore.getState().set('ghost', null)
      expect(listener).not.toHaveBeenCalled()
    } finally {
      unsub()
    }
  })
})

describe('UST-3 noteOpened sets mark only for unread with anchorAt', () => {
  it('UST-3 sets mark for unread+anchorAt, clears for read/manual-without-anchor/null', () => {
    useUnreadStore.getState().replaceAll({
      uAnchored: unread({ since: 100, anchorAt: 80 }),
      uManual: unread({ since: 200, manual: true }),
      rAnchored: unread({ since: 300, anchorAt: 280, readAt: 350 })
    })

    useUnreadStore.getState().noteOpened('uAnchored')
    expect(useUnreadStore.getState().mark).toEqual({ sessionId: 'uAnchored', at: 80 })

    // 已读（即使带 anchorAt）→ mark = null
    useUnreadStore.getState().noteOpened('rAnchored')
    expect(useUnreadStore.getState().mark).toBeNull()

    // 设回有值再测无 anchorAt 手动未读
    useUnreadStore.getState().noteOpened('uAnchored')
    expect(useUnreadStore.getState().mark).toEqual({ sessionId: 'uAnchored', at: 80 })
    useUnreadStore.getState().noteOpened('uManual')
    expect(useUnreadStore.getState().mark).toBeNull()

    // 设回有值再测 null
    useUnreadStore.getState().noteOpened('uAnchored')
    useUnreadStore.getState().noteOpened(null)
    expect(useUnreadStore.getState().mark).toBeNull()
  })
})
