/**
 * 迁移 v44 与 SessionUnreadDao —— 收件箱已读历史（表 session_unread 增加 readAt 列，读过写 readAt 不删行）。
 *
 * 在真的 SQLite（node:sqlite 内存库）上跑：
 *   DAO-1  迁移 v44 平滑兼容：从 v43 升级到 v44 后 readAt 列存在、旧行 readAt 为 NULL；DAO 读出不含 readAt 键
 *   DAO-2  迁移 v44 幂等重跑：user_version 拨回 43 再跑 runMigrations 不抛错、数据不丢失
 *   DAO-3  markReadBySessionId：未读 → 写 readAt 返回 1 保留其余字段；再调返回 0 不覆盖；不存在返回 0 不插行
 *   DAO-4  markAllRead：只改未读行，返回本次变已读的 id 集合，保留已有 readAt；空表或全已读返回 []
 *   DAO-5  markTurn 全分支（始终单行）：新会话 / 已读再跑完 / 原未读再跑完 / 手动未读再跑完
 *   DAO-6  markManual 全分支：新会话 / 已读恢复未读 / 已经未读被 WHERE 拦截不变
 *   DAO-7  deleteBySessionId 彻底清除（未读/已读），不影响其他行；大量已读行（50 条）全部持久化无截断
 *   DAO-8  markTurnRead 新行插入：写 since/anchorAt/failed/manual=0/readAt=at；anchorAt=null 时键省略、raw 列为 NULL；at=0 保留 readAt:0
 *   DAO-9  markTurnRead 冲突更新：覆盖未读/手动未读/已读等全部既有状态（manual 归 0、since/readAt 刷新），始终单行
 *   DAO-10 markTurn 与 markTurnRead 互转：已读行经 markTurn 恢复未读并清 readAt；手动未读经 markTurn 保留 since
 *   DAO-11 桌面 SessionUnreadDao.markTurnRead 与直接执行 SESSION_UNREAD_SQL.markTurnRead 结果一致
 */
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SESSION_UNREAD_SQL } from '@shuvix/app-storage'

const holder = vi.hoisted(() => ({ db: null as unknown }))

vi.mock('../database', () => {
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

import { migrations, runMigrations } from '../migrations'
import { SessionUnreadDao } from '../sessionUnreadDao'

type Db = Parameters<(typeof migrations)[number]['up']>[0]
type Row = Record<string, unknown>

/** runMigrations 用到的 better-sqlite3 薄壳（支持 PRAGMA 返回多行，如 table_info） */
function betterSqliteShim(db: DatabaseSync): Parameters<typeof runMigrations>[0] {
  return {
    prepare: (sql: string) => db.prepare(sql),
    exec: (sql: string) => db.exec(sql),
    pragma: (source: string, opts?: { simple?: boolean }) => {
      if (source.includes('=')) {
        db.exec(`PRAGMA ${source}`)
        return []
      }
      if (opts?.simple) {
        const row = db.prepare(`PRAGMA ${source}`).get() as Row
        return Object.values(row)[0]
      }
      return db.prepare(`PRAGMA ${source}`).all()
    },
    transaction: (fn: () => void) => () => {
      db.exec('BEGIN')
      try {
        fn()
        db.exec('COMMIT')
      } catch (err) {
        db.exec('ROLLBACK')
        throw err
      }
    }
  } as unknown as Parameters<typeof runMigrations>[0]
}

function createDbAt(maxVersion: number): DatabaseSync {
  const db = new DatabaseSync(':memory:')
  const shim = betterSqliteShim(db)
  for (const m of migrations) {
    if (m.version > maxVersion) break
    m.up(shim as unknown as Db)
  }
  db.exec(`PRAGMA user_version = ${maxVersion}`)
  return db
}

const rawAll = (db: DatabaseSync): Row[] =>
  db.prepare('SELECT * FROM session_unread ORDER BY sessionId').all() as Row[]

const rowCount = (db: DatabaseSync): number =>
  (db.prepare('SELECT COUNT(*) AS n FROM session_unread').get() as { n: number }).n

describe('迁移 v44：session_unread.readAt', () => {
  afterEach(() => {
    holder.db = null
  })

  it('DAO-1 upgrading v43 → v44 adds readAt (NULL on legacy rows); DAO omits readAt key', () => {
    const db = createDbAt(43)
    const colsBefore = db.prepare('PRAGMA table_info(session_unread)').all() as Array<{
      name: string
    }>
    expect(colsBefore.some((c) => c.name === 'readAt')).toBe(false)

    db.prepare(
      'INSERT INTO session_unread (sessionId, since, anchorAt, failed, manual) VALUES (?, ?, ?, ?, ?)'
    ).run('s-old', 1000, 900, 1, 0)

    const ran = runMigrations(betterSqliteShim(db))
    expect(ran).toBeGreaterThanOrEqual(1)

    const colsAfter = db.prepare('PRAGMA table_info(session_unread)').all() as Array<{
      name: string
      type: string
    }>
    expect(colsAfter.find((c) => c.name === 'readAt')?.type).toBe('INTEGER')

    const raw = db.prepare('SELECT * FROM session_unread WHERE sessionId = ?').get('s-old') as Row
    expect(raw.readAt).toBeNull()

    holder.db = db
    const dao = new SessionUnreadDao()
    const one = dao.findBySessionId('s-old')
    expect(one).toEqual({ since: 1000, anchorAt: 900, failed: true, manual: false })
    expect(Object.prototype.hasOwnProperty.call(one, 'readAt')).toBe(false)

    const all = dao.findAll()
    expect(all['s-old']).toEqual({ since: 1000, anchorAt: 900, failed: true, manual: false })
    expect(Object.prototype.hasOwnProperty.call(all['s-old'], 'readAt')).toBe(false)
  })

  it('DAO-2 rewinding user_version to 43 and re-running runMigrations is idempotent and keeps rows', () => {
    const db = createDbAt(44)
    holder.db = db
    const dao = new SessionUnreadDao()
    dao.markTurn('s1', 2000, 1900, false)
    dao.markReadBySessionId('s1', 3000)

    db.exec('PRAGMA user_version = 43')
    expect(() => runMigrations(betterSqliteShim(db))).not.toThrow()
    expect(dao.findBySessionId('s1')).toEqual({
      since: 2000,
      anchorAt: 1900,
      failed: false,
      manual: false,
      readAt: 3000
    })
  })
})

describe('SessionUnreadDao', () => {
  let db: DatabaseSync
  let dao: SessionUnreadDao

  beforeEach(() => {
    db = createDbAt(migrations.at(-1)!.version)
    holder.db = db
    dao = new SessionUnreadDao()
  })

  afterEach(() => {
    holder.db = null
  })

  it('DAO-3 markReadBySessionId writes readAt without deleting; idempotent; missing returns 0', () => {
    dao.markTurn('s1', 1000, 950, true)

    expect(dao.markReadBySessionId('s1', 2000)).toBe(1)
    expect(rowCount(db)).toBe(1)
    expect(dao.findBySessionId('s1')).toEqual({
      since: 1000,
      anchorAt: 950,
      failed: true,
      manual: false,
      readAt: 2000
    })

    // 再次调用：不覆盖 readAt，返回 0
    expect(dao.markReadBySessionId('s1', 9999)).toBe(0)
    expect(dao.findBySessionId('s1')?.readAt).toBe(2000)

    // 不存在的会话：返回 0，不插行
    expect(dao.markReadBySessionId('ghost', 5000)).toBe(0)
    expect(dao.findBySessionId('ghost')).toBeNull()
    expect(rowCount(db)).toBe(1)
  })

  it('DAO-4 markAllRead updates only unread rows and returns their ids; empty / all-read → []', () => {
    expect(dao.markAllRead(500)).toEqual([])

    dao.markTurn('A', 10, 5, false)
    dao.markTurn('B', 20, 15, true)
    dao.markTurn('C', 30, 25, false)
    dao.markReadBySessionId('C', 100)

    const changed = dao.markAllRead(500)
    expect(new Set(changed)).toEqual(new Set(['A', 'B']))
    expect(changed).toHaveLength(2)

    expect(dao.findBySessionId('A')).toEqual({
      since: 10,
      anchorAt: 5,
      failed: false,
      manual: false,
      readAt: 500
    })
    expect(dao.findBySessionId('B')).toEqual({
      since: 20,
      anchorAt: 15,
      failed: true,
      manual: false,
      readAt: 500
    })
    expect(dao.findBySessionId('C')?.readAt).toBe(100)

    // 全已读时再调返回 []
    expect(dao.markAllRead(600)).toEqual([])
  })

  it('DAO-5 markTurn covers all branches while keeping a single row per session', () => {
    // 1. 新会话
    dao.markTurn('s1', 100, 90, false)
    const afterInsert = dao.findBySessionId('s1')!
    expect(afterInsert).toEqual({ since: 100, anchorAt: 90, failed: false, manual: false })
    expect(Object.prototype.hasOwnProperty.call(afterInsert, 'readAt')).toBe(false)
    expect(rowCount(db)).toBe(1)

    // 3a. 原本未读（manual=0）再跑完一轮 → 保留最早 since 与 anchorAt，failed 更新为最新
    dao.markTurn('s1', 200, 180, true)
    expect(dao.findBySessionId('s1')).toEqual({
      since: 100,
      anchorAt: 90,
      failed: true,
      manual: false
    })
    expect(rowCount(db)).toBe(1)

    // 3b. 原本未读（manual=0, anchorAt=null）再跑完一轮 → 补新 anchorAt
    dao.markTurn('s-no-anchor', 100, null, false)
    dao.markTurn('s-no-anchor', 200, 180, false)
    expect(dao.findBySessionId('s-no-anchor')).toEqual({
      since: 100,
      anchorAt: 180,
      failed: false,
      manual: false
    })

    // 2. 已读会话再跑完一轮 → 恢复未读，清空 readAt，刷新 since/anchorAt/failed，manual=0
    dao.markReadBySessionId('s1', 300)
    dao.markTurn('s1', 400, 380, false)
    const afterReUnread = dao.findBySessionId('s1')!
    expect(afterReUnread).toEqual({ since: 400, anchorAt: 380, failed: false, manual: false })
    expect(Object.prototype.hasOwnProperty.call(afterReUnread, 'readAt')).toBe(false)
    expect(rawAll(db).filter((r) => r.sessionId === 's1')).toHaveLength(1)

    // 4. 原本手动未读（manual=1, anchorAt=null）再跑完一轮 → 保留原 since、填入新 anchorAt、manual 清为 false
    dao.markManual('s-manual', 500)
    dao.markTurn('s-manual', 600, 580, true)
    expect(dao.findBySessionId('s-manual')).toEqual({
      since: 500,
      anchorAt: 580,
      failed: true,
      manual: false
    })
  })

  it('DAO-6 markManual covers new session, read→unread restoration, and already-unread no-op', () => {
    // 1. 新会话
    dao.markManual('s-new', 100)
    const inserted = dao.findBySessionId('s-new')!
    expect(inserted).toEqual({ since: 100, failed: false, manual: true })
    expect(Object.prototype.hasOwnProperty.call(inserted, 'anchorAt')).toBe(false)
    expect(Object.prototype.hasOwnProperty.call(inserted, 'readAt')).toBe(false)

    // 2. 已读会话（曾有 anchorAt 与 failed=true）→ 恢复未读，清 anchorAt/failed/readAt，刷新 since，manual=true
    dao.markTurn('s-read', 200, 190, true)
    dao.markReadBySessionId('s-read', 250)
    dao.markManual('s-read', 300)
    const restored = dao.findBySessionId('s-read')!
    expect(restored).toEqual({ since: 300, failed: false, manual: true })
    expect(Object.prototype.hasOwnProperty.call(restored, 'anchorAt')).toBe(false)
    expect(Object.prototype.hasOwnProperty.call(restored, 'readAt')).toBe(false)

    // 3. 已经未读的会话 → WHERE readAt IS NOT NULL 拦截，原字段完全不变
    dao.markTurn('s-live', 400, 390, true)
    dao.markManual('s-live', 999)
    expect(dao.findBySessionId('s-live')).toEqual({
      since: 400,
      anchorAt: 390,
      failed: true,
      manual: false
    })
  })

  it('DAO-7 deleteBySessionId removes unread or read rows without touching others; 50 read rows persist without cap', () => {
    dao.markTurn('u1', 10, 5, false)
    dao.markTurn('r1', 20, 15, false)
    dao.markReadBySessionId('r1', 25)
    dao.markTurn('keep', 30, 25, false)

    expect(dao.deleteBySessionId('u1')).toBe(1)
    expect(dao.deleteBySessionId('r1')).toBe(1)
    expect(dao.deleteBySessionId('missing')).toBe(0)
    expect(dao.findBySessionId('u1')).toBeNull()
    expect(dao.findBySessionId('r1')).toBeNull()
    expect(dao.findBySessionId('keep')).not.toBeNull()

    for (let i = 0; i < 50; i++) {
      dao.markTurn(`hist-${i}`, 1000 + i, 900 + i, false)
      dao.markReadBySessionId(`hist-${i}`, 2000 + i)
    }
    const all = dao.findAll()
    expect(Object.keys(all)).toHaveLength(51)
    for (let i = 0; i < 50; i++) {
      expect(all[`hist-${i}`]?.readAt).toBe(2000 + i)
    }
  })

  const rawById = (id: string): Row =>
    db.prepare('SELECT * FROM session_unread WHERE sessionId = ?').get(id) as Row

  it('DAO-8 markTurnRead inserts new rows with readAt=since=at and omits anchorAt when null', () => {
    dao.markTurnRead('r1', 1000, 900, false)
    const r1 = dao.findBySessionId('r1')
    expect(r1).toStrictEqual({
      since: 1000,
      anchorAt: 900,
      failed: false,
      manual: false,
      readAt: 1000
    })
    expect(Object.prototype.hasOwnProperty.call(r1, 'readAt')).toBe(true)

    dao.markTurnRead('r2', 1100, null, true)
    const r2 = dao.findBySessionId('r2')
    expect(r2).toStrictEqual({
      since: 1100,
      failed: true,
      manual: false,
      readAt: 1100
    })
    expect(Object.prototype.hasOwnProperty.call(r2, 'anchorAt')).toBe(false)
    expect(rawById('r2').anchorAt).toBeNull()
    expect(rawById('r2').failed).toBe(1)

    dao.markTurnRead('zero', 0, null, false)
    const zero = dao.findBySessionId('zero')
    expect(zero).toStrictEqual({
      since: 0,
      failed: false,
      manual: false,
      readAt: 0
    })
    expect(Object.prototype.hasOwnProperty.call(zero, 'readAt')).toBe(true)
    expect(Object.prototype.hasOwnProperty.call(zero, 'anchorAt')).toBe(false)

    expect(rowCount(db)).toBe(3)
  })

  it('DAO-9 markTurnRead overwrites every existing state (read/unread/manual) and keeps one row per session', () => {
    // ① 普通未读 → 已读，刷新 since/anchorAt/failed/readAt
    dao.markTurn('s', 100, 90, false)
    dao.markTurnRead('s', 200, 180, true)
    expect(dao.findBySessionId('s')).toStrictEqual({
      since: 200,
      anchorAt: 180,
      failed: true,
      manual: false,
      readAt: 200
    })

    // ② 手动未读 → manual 归 0
    dao.markManual('m', 500)
    dao.markTurnRead('m', 600, 580, false)
    expect(dao.findBySessionId('m')).toStrictEqual({
      since: 600,
      anchorAt: 580,
      failed: false,
      manual: false,
      readAt: 600
    })
    expect(rawById('m').manual).toBe(0)

    // ③ 手动未读 + anchorAt=null → 清掉旧 anchorAt
    dao.markManual('m2', 500)
    dao.markTurnRead('m2', 600, null, false)
    const m2 = dao.findBySessionId('m2')
    expect(m2).toStrictEqual({ since: 600, failed: false, manual: false, readAt: 600 })
    expect(Object.prototype.hasOwnProperty.call(m2, 'anchorAt')).toBe(false)

    // ④ 已读行再写已读 → 覆盖旧 readAt/since/anchorAt/failed
    dao.markTurnRead('old', 100, 90, true)
    dao.markTurnRead('old', 300, 280, false)
    expect(dao.findBySessionId('old')).toStrictEqual({
      since: 300,
      anchorAt: 280,
      failed: false,
      manual: false,
      readAt: 300
    })

    // ⑤ 已读且带 anchorAt → 传 null 清 anchorAt
    dao.markTurn('e1', 50, 40, false)
    dao.markReadBySessionId('e1', 80)
    dao.markTurnRead('e1', 400, null, false)
    const e1 = dao.findBySessionId('e1')
    expect(e1).toStrictEqual({ since: 400, failed: false, manual: false, readAt: 400 })
    expect(Object.prototype.hasOwnProperty.call(e1, 'anchorAt')).toBe(false)
    expect(rawById('e1').anchorAt).toBeNull()

    // ⑥ 未读且带 anchorAt → 传 null 清 anchorAt
    dao.markTurn('u1', 70, 60, true)
    dao.markTurnRead('u1', 450, null, true)
    const u1 = dao.findBySessionId('u1')
    expect(u1).toStrictEqual({ since: 450, failed: true, manual: false, readAt: 450 })
    expect(Object.prototype.hasOwnProperty.call(u1, 'anchorAt')).toBe(false)
    expect(rawById('u1').anchorAt).toBeNull()

    for (const id of ['s', 'm', 'm2', 'old', 'e1', 'u1']) {
      expect(rawAll(db).filter((r) => r.sessionId === id)).toHaveLength(1)
    }
    expect(rowCount(db)).toBe(6)
  })

  it('DAO-10 markTurn and markTurnRead round-trip clears or preserves readAt/anchorAt/since per branch', () => {
    // ① 已读（带 anchorAt）→ markTurn 恢复未读并清 readAt
    dao.markTurnRead('t1', 200, 180, true)
    dao.markTurn('t1', 300, 280, false)
    const t1 = dao.findBySessionId('t1')
    expect(t1).toStrictEqual({ since: 300, anchorAt: 280, failed: false, manual: false })
    expect(Object.prototype.hasOwnProperty.call(t1, 'readAt')).toBe(false)
    expect(rawById('t1').readAt).toBeNull()

    // ② 已读 → markTurn(anchorAt=null) 恢复未读且 anchorAt 键省略
    dao.markTurnRead('t2', 200, 180, false)
    dao.markTurn('t2', 300, null, false)
    const t2 = dao.findBySessionId('t2')
    expect(t2).toStrictEqual({ since: 300, failed: false, manual: false })
    expect(Object.prototype.hasOwnProperty.call(t2, 'readAt')).toBe(false)
    expect(Object.prototype.hasOwnProperty.call(t2, 'anchorAt')).toBe(false)
    expect(rawById('t2').readAt).toBeNull()

    // ③ 手动未读 → markTurn 保留手动 since、填入/清空 anchorAt、manual 归 0
    dao.markManual('t3', 500)
    dao.markTurn('t3', 600, null, true)
    expect(dao.findBySessionId('t3')).toStrictEqual({
      since: 500,
      failed: true,
      manual: false
    })
    expect(rawById('t3').manual).toBe(0)
  })

  it('DAO-11 SessionUnreadDao.markTurnRead matches direct SESSION_UNREAD_SQL.markTurnRead (insert & conflict)', () => {
    const cols = 'since, anchorAt, failed, manual, readAt'
    const rawCols = (id: string): Row =>
      db.prepare(`SELECT ${cols} FROM session_unread WHERE sessionId = ?`).get(id) as Row

    // 新行插入一致
    dao.markTurnRead('dao-1', 1000, 900, true)
    db.prepare(SESSION_UNREAD_SQL.markTurnRead).run('sql-1', 1000, 900, 1, 1000)
    expect(rawCols('dao-1')).toStrictEqual(rawCols('sql-1'))
    expect(dao.findBySessionId('dao-1')).toStrictEqual(dao.findBySessionId('sql-1'))

    // 冲突更新一致（覆盖既有手动未读行）
    dao.markManual('dao-2', 50)
    db.prepare(SESSION_UNREAD_SQL.markManual).run('sql-2', 50)
    dao.markTurnRead('dao-2', 2000, null, false)
    db.prepare(SESSION_UNREAD_SQL.markTurnRead).run('sql-2', 2000, null, 0, 2000)
    expect(rawCols('dao-2')).toStrictEqual(rawCols('sql-2'))
    expect(dao.findBySessionId('dao-2')).toStrictEqual(dao.findBySessionId('sql-2'))
  })
})
