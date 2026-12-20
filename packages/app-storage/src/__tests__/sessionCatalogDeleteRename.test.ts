import Database from 'better-sqlite3'
import type { SqliteDatabase, SqliteExecutor, SqliteValue } from '@earendil-works/chord/sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  SessionCatalogDao,
  SessionCatalogService,
  SessionDeleteIncompleteError,
  pendingDeletionFromPlan,
  type PendingSessionDeletion,
  type SessionDeletionPlan
} from '../index'

class TestSqliteDatabase implements SqliteDatabase {
  constructor(public readonly db: Database.Database) {}
  async exec(sql: string): Promise<void> {
    this.db.exec(sql)
  }
  async run(sql: string, ...params: SqliteValue[]): Promise<void> {
    this.db.prepare(sql).run(...params)
  }
  async runCounted(sql: string, ...params: SqliteValue[]): Promise<number> {
    return Number(this.db.prepare(sql).run(...params).changes)
  }
  async get<T extends object>(sql: string, ...params: SqliteValue[]): Promise<T | undefined> {
    return this.db.prepare(sql).get(...params) as T | undefined
  }
  async all<T extends object>(sql: string, ...params: SqliteValue[]): Promise<T[]> {
    return this.db.prepare(sql).all(...params) as T[]
  }
  async close(): Promise<void> {
    if (this.db.open) this.db.close()
  }
  async transaction<T>(callback: (transaction: SqliteExecutor) => Promise<T>): Promise<T> {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const result = await callback(this as SqliteExecutor)
      this.db.exec('COMMIT')
      return result
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }
}

const SCHEMA = `
CREATE TABLE projects (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, path TEXT NOT NULL, systemPrompt TEXT NOT NULL DEFAULT '',
  settings TEXT NOT NULL DEFAULT '{}', archivedAt INTEGER NOT NULL DEFAULT 0, createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL
);
CREATE TABLE sessions (
  id TEXT PRIMARY KEY, title TEXT NOT NULL, projectId TEXT DEFAULT NULL, parentId TEXT DEFAULT NULL,
  storageKind TEXT NOT NULL DEFAULT 'harness-v3-jsonl', settings TEXT NOT NULL DEFAULT '{}',
  createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL, lastActiveAt INTEGER NOT NULL
);`

let raw: Database.Database
let dao: SessionCatalogDao
let service: SessionCatalogService
let onChanged: ReturnType<typeof vi.fn<() => void>>
let clock: { now: number }
let pending: PendingSessionDeletion[]
let store: {
  list: ReturnType<typeof vi.fn<() => PendingSessionDeletion[]>>
  write: ReturnType<typeof vi.fn<(record: PendingSessionDeletion) => void>>
  remove: ReturnType<typeof vi.fn<(record: PendingSessionDeletion) => void>>
}

function insertProjectRow(id: string): void {
  raw
    .prepare(
      'INSERT INTO projects (id, name, path, systemPrompt, settings, archivedAt, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, 0, 1, 1)'
    )
    .run(id, id, `/work/${id}`, '', '{}')
}

function insertRawSession(
  id: string,
  over: { projectId?: string | null; parentId?: string | null; updatedAt?: number } = {}
): void {
  raw
    .prepare(
      `INSERT INTO sessions (id, title, projectId, parentId, storageKind, settings, createdAt, updatedAt, lastActiveAt)
       VALUES (?, ?, ?, ?, 'durable-sqlite-1', '{}', 1, ?, 3)`
    )
    .run(id, id, over.projectId ?? null, over.parentId ?? null, over.updatedAt ?? 20)
}

function ids(): string[] {
  return (raw.prepare('SELECT id FROM sessions ORDER BY id').all() as Array<{ id: string }>).map(
    (row) => row.id
  )
}

beforeEach(() => {
  raw = new Database(':memory:')
  raw.exec(SCHEMA)
  dao = new SessionCatalogDao(new TestSqliteDatabase(raw))
  onChanged = vi.fn()
  clock = { now: 700 }
  pending = []
  store = {
    list: vi.fn<() => PendingSessionDeletion[]>(() => pending.slice()),
    write: vi.fn<(record: PendingSessionDeletion) => void>((record) => {
      pending.push(record)
    }),
    remove: vi.fn<(record: PendingSessionDeletion) => void>((record) => {
      const index = pending.indexOf(record)
      if (index >= 0) pending.splice(index, 1)
    })
  }
  service = new SessionCatalogService(dao, {
    now: () => clock.now,
    onChanged,
    pendingDeletions: store,
    membership: { admitMembership: () => () => {} }
  })
})

afterEach(() => {
  if (raw.open) raw.close()
})

describe('DEL-01 mixed scope / missing / already-deleted ids', () => {
  it('deleteByIds 只返回实际删除 ids；scope 外/缺失/上一轮已删不失败不冒充；事件只在 >0 时一次', async () => {
    insertProjectRow('p1')
    insertProjectRow('p2')
    insertRawSession('a', { projectId: 'p1' })
    insertRawSession('b', { projectId: 'p1' })
    insertRawSession('c', { projectId: 'p2' })

    const first = await dao.deleteByIds(['a', 'b', 'c', 'missing', 'gone'], 'p1')
    expect(first.sort()).toEqual(['a', 'b'])
    expect(ids()).toEqual(['c'])

    // 再删已删/缺失/scope 外：返回 []，不失败
    await expect(dao.deleteByIds(['a', 'b', 'c', 'missing'], 'p1')).resolves.toEqual([])
    expect(ids()).toEqual(['c'])
    await expect(dao.deleteByIds([], 'p1')).resolves.toEqual([])

    // service 版本：有删除 -> onChanged 恰一次；无删除 -> 无事件
    insertRawSession('d', { projectId: 'p1' })
    const planned = (idList: string[]): SessionDeletionPlan => ({
      rootSessionId: 'd',
      scopeProjectId: 'p1',
      sessionIds: idList
    })
    const deleted = await service.deletePreparedDeletion(planned(['d', 'c', 'missing']))
    expect(deleted).toEqual(['d'])
    expect(ids()).toEqual(['c'])
    expect(onChanged).toHaveBeenCalledTimes(1)
    await expect(service.deletePreparedDeletion(planned(['d', 'c']))).resolves.toEqual([])
    expect(ids()).toEqual(['c'])
    expect(onChanged).toHaveBeenCalledTimes(1)
  })
})

describe('DEL-02 incomplete delete rollback / pending retry', () => {
  it('scope 内目标 RAISE(IGNORE) 一条未生效 -> SessionDeleteIncompleteError、整笔回滚、无事件、pending 保留；重试成功并清理 pending', async () => {
    insertProjectRow('p1')
    insertRawSession('a', { projectId: 'p1' })
    insertRawSession('b', { projectId: 'p1', parentId: 'a' })
    insertRawSession('c', { projectId: 'p2' })

    raw.exec(`CREATE TRIGGER ignore_delete_b BEFORE DELETE ON sessions
      WHEN OLD.id = 'b' BEGIN SELECT RAISE(IGNORE); END`)

    const error = await service
      .deletePreparedDeletion({
        rootSessionId: 'a',
        scopeProjectId: 'p1',
        sessionIds: ['a', 'b', 'c']
      })
      .catch((caught) => caught)
    expect(error).toBeInstanceOf(SessionDeleteIncompleteError)
    expect([...(error as SessionDeleteIncompleteError).sessionIds].sort()).toEqual(['a', 'b'])
    // 整笔事务回滚：a 也不删；c 本来就不在 scope
    expect(ids()).toEqual(['a', 'b', 'c'])
    expect(onChanged).not.toHaveBeenCalled()

    // 直接 DAO 同样回滚
    await expect(dao.deleteByIds(['a', 'b'], 'p1')).rejects.toBeInstanceOf(
      SessionDeleteIncompleteError
    )
    expect(ids()).toEqual(['a', 'b', 'c'])

    // pending 记录保留（最小字段：sessionIds/scopeProjectId/createdAt）
    const plan: SessionDeletionPlan = {
      rootSessionId: 'a',
      scopeProjectId: 'p1',
      sessionIds: ['b', 'a']
    }
    await service.prepareDeletion('a', { scopeProjectId: 'p1' })
    expect(pending).toHaveLength(1)
    const record = pending[0]!
    expect(Object.keys(record).sort()).toEqual(['createdAt', 'scopeProjectId', 'sessionIds'])
    expect(record).not.toHaveProperty('rootSessionId')
    expect(record).toEqual(pendingDeletionFromPlan(plan, 700))
    expect(await service.listPendingDeletionsForProject('p1')).toEqual([record])

    // 撤掉触发器重试：成功、恰一次事件；清 pending 后不再列出
    raw.exec('DROP TRIGGER ignore_delete_b')
    const retried = await service.deletePreparedDeletion(plan)
    expect(retried.sort()).toEqual(['a', 'b'])
    expect(ids()).toEqual(['c'])
    expect(onChanged).toHaveBeenCalledTimes(1)
    await service.clearPendingDeletion(record)
    expect(pending).toEqual([])
    expect(await service.listPendingDeletionsForProject('p1')).toEqual([])
  })
})

describe('REN-01 shared rename results', () => {
  it('存在 true / 缺失 false 无事件；带 titleOrigin 与不带均正确', async () => {
    insertRawSession('s1', { projectId: null })
    await expect(service.renameSession('s1', 'Renamed', 'user')).resolves.toBe(true)
    expect(onChanged).toHaveBeenCalledTimes(1)
    const row = raw.prepare('SELECT title, settings FROM sessions WHERE id = ?').get('s1') as {
      title: string
      settings: string
    }
    expect(row.title).toBe('Renamed')
    expect(JSON.parse(row.settings)).toEqual({ titleOrigin: 'user' })

    await expect(service.renameSession('s1', 'No Origin')).resolves.toBe(true)
    expect(onChanged).toHaveBeenCalledTimes(2)
    const after = raw.prepare('SELECT title, settings FROM sessions WHERE id = ?').get('s1') as {
      title: string
      settings: string
    }
    expect(after.title).toBe('No Origin')
    expect(JSON.parse(after.settings)).toEqual({ titleOrigin: 'user' })

    await expect(service.renameSession('missing', 'X', 'auto')).resolves.toBe(false)
    expect(onChanged).toHaveBeenCalledTimes(2)
  })
})
