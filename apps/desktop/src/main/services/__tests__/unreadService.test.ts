/**
 * unreadService —— 主进程收件箱已读 / 未读服务。
 *
 *   US-1  正常生命周期：后台跑完 → seen 写 readAt 保留 since → 再跑完恢复未读刷新 since/anchorAt/failed
 *   US-2  幂等防重复广播：已读再调 seen/markRead 无写入不广播；未进过收件箱的会话不建行不广播
 *   US-3  markAllRead 仅广播本次由未读变为已读的会话；无未读时零广播
 *   US-4  markUnread 全分支：已读恢复未读并广播；已未读/不存在/被排除（ephemeral、Chrome tab）无操作不广播
 *   US-5  list() 返回未读与已读历史全集；setUnreadTable(null) 时所有方法安全降级、list() 返回 {}
 *   US-6  forgetSession 清除记录并清理内部 runStartedAt（不广播）；DAO 抛错时捕获不向外抛出
 */
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ChatEvent } from '@shuvix/chat-protocol/events'
import type { SessionUnread } from '@shuvix/chat-protocol/sessionUnread'

const holder = vi.hoisted(() => ({
  db: null as unknown,
  sessions: new Set<string>(),
  ephemeral: new Set<string>(),
  chromeTabs: new Set<string>(),
  inFront: new Set<string>(),
  published: [] as Array<{ type: string; sessionId: string; unread: SessionUnread | null }>
}))

vi.mock('../../dao/database', () => {
  class BaseDao {
    protected get db(): { prepare: (sql: string) => unknown } {
      return holder.db as { prepare: (sql: string) => unknown }
    }
    protected stmt(sql: string): unknown {
      return (holder.db as { prepare: (sql: string) => unknown }).prepare(sql)
    }
  }
  return { BaseDao, databaseManager: { getDb: () => holder.db } }
})
vi.mock('../../logger', () => ({
  createLogger: () => ({ info: () => {}, warn: () => {}, error: () => {} })
}))
vi.mock('../../utils/appEventBus', () => ({
  appEventBus: {
    publish: (ev: { type: string; sessionId: string; unread: SessionUnread | null }) => {
      holder.published.push(ev)
    }
  }
}))
vi.mock('../sessionPresence', () => ({
  isSessionInFront: (id: string) => holder.inFront.has(id),
  onSessionInFront: () => () => {}
}))
vi.mock('../sessionRecords', () => ({
  sessionRecords: {
    findById: (id: string) => (holder.sessions.has(id) ? { id } : undefined),
    isEphemeral: (id: string) => holder.ephemeral.has(id),
    wasEphemeral: () => false,
    pickSettings: (id: string) =>
      holder.chromeTabs.has(id)
        ? { chromeTab: { installId: 'i1', runId: 'r1', tabId: 1 } }
        : { chromeTab: undefined }
  }
}))

import { migrations } from '../../dao/migrations'
import { SessionUnreadDao } from '../../dao/sessionUnreadDao'
import { setRunOriginReader, setUnreadTable, unreadService } from '../unreadService'

type Db = Parameters<(typeof migrations)[number]['up']>[0]

const startEvent = (sessionId: string): ChatEvent => ({ type: 'agent_start', sessionId })
const endEvent = (sessionId: string, reason: 'ok' | 'error' | 'aborted' = 'ok'): ChatEvent => ({
  type: 'agent_end',
  sessionId,
  reason
})

describe('unreadService', () => {
  let dao: SessionUnreadDao

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(10_000)

    const db = new DatabaseSync(':memory:')
    for (const m of migrations) {
      if (m.version === 44) {
        const cols = db.prepare('PRAGMA table_info(session_unread)').all() as Array<{
          name: string
        }>
        if (!cols.some((c) => c.name === 'readAt')) {
          db.exec('ALTER TABLE session_unread ADD COLUMN readAt INTEGER')
        }
      } else {
        m.up(db as unknown as Db)
      }
    }
    holder.db = db
    holder.sessions = new Set(['s1', 's2', 's3'])
    holder.ephemeral = new Set()
    holder.chromeTabs = new Set()
    holder.inFront = new Set()
    holder.published = []

    dao = new SessionUnreadDao()
    setUnreadTable(dao)
    setRunOriginReader(null)
  })

  afterEach(() => {
    setUnreadTable(null)
    setRunOriginReader(null)
    holder.db = null
    vi.useRealTimers()
  })

  it('US-1 lifecycle: turn end → seen writes readAt & keeps since → next turn error restores unread', () => {
    vi.setSystemTime(10_000)
    unreadService.observe(startEvent('s1'))
    vi.setSystemTime(12_000)
    unreadService.observe(endEvent('s1', 'ok'))

    expect(holder.published).toEqual([
      {
        type: 'session.unreadChanged',
        sessionId: 's1',
        unread: { since: 12_000, anchorAt: 10_000, failed: false, manual: false }
      }
    ])
    expect(holder.published[0].unread?.readAt).toBeUndefined()

    holder.published = []
    vi.setSystemTime(15_000)
    unreadService.seen('s1')

    expect(holder.published).toEqual([
      {
        type: 'session.unreadChanged',
        sessionId: 's1',
        unread: { since: 12_000, anchorAt: 10_000, failed: false, manual: false, readAt: 15_000 }
      }
    ])

    holder.published = []
    vi.setSystemTime(20_000)
    unreadService.observe(startEvent('s1'))
    vi.setSystemTime(25_000)
    unreadService.observe(endEvent('s1', 'error'))

    expect(holder.published).toEqual([
      {
        type: 'session.unreadChanged',
        sessionId: 's1',
        unread: { since: 25_000, anchorAt: 20_000, failed: true, manual: false }
      }
    ])
    expect(holder.published[0].unread?.readAt).toBeUndefined()
  })

  it('US-2 seen / markRead are idempotent and do not broadcast or insert for read / unseen sessions', () => {
    unreadService.observe(startEvent('s1'))
    vi.setSystemTime(11_000)
    unreadService.observe(endEvent('s1', 'ok'))
    vi.setSystemTime(12_000)
    unreadService.seen('s1')
    holder.published = []

    const markReadSpy = vi.spyOn(dao, 'markReadBySessionId')
    vi.setSystemTime(13_000)
    unreadService.seen('s1')
    unreadService.markRead('s1')
    expect(markReadSpy).toHaveBeenCalledTimes(2)
    expect(holder.published).toEqual([])
    expect(dao.findBySessionId('s1')?.readAt).toBe(12_000)

    // 从未进过收件箱的会话
    unreadService.seen('s2')
    unreadService.markRead('s2')
    expect(dao.findBySessionId('s2')).toBeNull()
    expect(holder.published).toEqual([])
  })

  it('US-3 markAllRead broadcasts only sessions transitioning from unread to read; zero when none unread', () => {
    // 空表 → 零广播
    unreadService.markAllRead()
    expect(holder.published).toEqual([])

    dao.markTurn('s1', 100, 90, false)
    dao.markTurn('s2', 200, 190, false)
    dao.markTurn('s3', 300, 290, false)
    dao.markReadBySessionId('s3', 350)

    vi.setSystemTime(500)
    unreadService.markAllRead()
    expect(new Set(holder.published.map((e) => e.sessionId))).toEqual(new Set(['s1', 's2']))
    expect(holder.published).toHaveLength(2)
    for (const ev of holder.published) {
      expect(ev.type).toBe('session.unreadChanged')
      expect(ev.unread?.readAt).toBe(500)
    }

    // 仅有已读历史时再调 → 零广播
    holder.published = []
    unreadService.markAllRead()
    expect(holder.published).toEqual([])
  })

  it('US-4 markUnread covers read→unread, already-unread, missing, ephemeral, and Chrome tab sessions', () => {
    // 已读会话恢复未读并广播
    dao.markTurn('s1', 100, 90, true)
    dao.markReadBySessionId('s1', 150)
    vi.setSystemTime(500)
    unreadService.markUnread('s1')
    expect(holder.published).toEqual([
      {
        type: 'session.unreadChanged',
        sessionId: 's1',
        unread: { since: 500, failed: false, manual: true }
      }
    ])

    // 已经未读的会话 → 无操作不广播
    holder.published = []
    vi.setSystemTime(600)
    unreadService.markUnread('s1')
    expect(holder.published).toEqual([])
    expect(dao.findBySessionId('s1')?.since).toBe(500)

    // 不存在的会话 → 无操作不广播
    unreadService.markUnread('missing')
    expect(dao.findBySessionId('missing')).toBeNull()
    expect(holder.published).toEqual([])

    // ephemeral 会话 → 无操作不广播
    holder.sessions.add('eph')
    holder.ephemeral.add('eph')
    unreadService.markUnread('eph')
    expect(dao.findBySessionId('eph')).toBeNull()
    expect(holder.published).toEqual([])

    // Chrome tab 会话 → 无操作不广播
    holder.sessions.add('tab')
    holder.chromeTabs.add('tab')
    unreadService.markUnread('tab')
    expect(dao.findBySessionId('tab')).toBeNull()
    expect(holder.published).toEqual([])
  })

  it('US-5 list() returns both unread and read history; setUnreadTable(null) degrades safely', () => {
    dao.markTurn('s1', 100, 90, false)
    dao.markTurn('s2', 200, 190, false)
    dao.markReadBySessionId('s2', 250)

    expect(unreadService.list()).toEqual({
      s1: { since: 100, anchorAt: 90, failed: false, manual: false },
      s2: { since: 200, anchorAt: 190, failed: false, manual: false, readAt: 250 }
    })

    setUnreadTable(null)
    expect(unreadService.list()).toEqual({})
    expect(() => unreadService.observe(startEvent('s1'))).not.toThrow()
    expect(() => unreadService.observe(endEvent('s1', 'ok'))).not.toThrow()
    expect(() => unreadService.seen('s1')).not.toThrow()
    expect(() => unreadService.markRead('s1')).not.toThrow()
    expect(() => unreadService.markAllRead()).not.toThrow()
    expect(() => unreadService.markUnread('s1')).not.toThrow()
    expect(() => unreadService.forgetSession('s1')).not.toThrow()
    expect(holder.published).toEqual([])
  })

  it('US-6 forgetSession removes unread/read rows and clears runStartedAt without broadcasting; catches DAO errors', () => {
    dao.markTurn('s1', 100, 90, false)
    dao.markTurn('s2', 200, 190, false)
    dao.markReadBySessionId('s2', 250)

    // s3 开始了一轮，但在结束前被 forgetSession → runStartedAt 应被清掉
    vi.setSystemTime(1000)
    unreadService.observe(startEvent('s3'))
    unreadService.forgetSession('s1')
    unreadService.forgetSession('s2')
    unreadService.forgetSession('s3')

    expect(dao.findBySessionId('s1')).toBeNull()
    expect(dao.findBySessionId('s2')).toBeNull()
    expect(holder.published).toEqual([])

    // 若随后收到 s3 的 agent_end，因为 runStartedAt 已被清，anchorAt 应缺省
    vi.setSystemTime(2000)
    unreadService.observe(endEvent('s3', 'ok'))
    const s3 = dao.findBySessionId('s3')!
    expect(s3).toEqual({ since: 2000, failed: false, manual: false })
    expect(Object.prototype.hasOwnProperty.call(s3, 'anchorAt')).toBe(false)

    // DAO 抛错时捕获不向外抛出
    vi.spyOn(dao, 'deleteBySessionId').mockImplementation(() => {
      throw new Error('db locked')
    })
    expect(() => unreadService.forgetSession('s3')).not.toThrow()
  })
})
