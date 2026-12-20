import Database from 'better-sqlite3'
import type { SqliteDatabase, SqliteExecutor, SqliteValue } from '@earendil-works/chord/sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  ProjectMembershipBlockedError,
  SessionCatalogDao,
  SessionCatalogService,
  SessionProjectConflictError
} from '../index'

class TestSqliteDatabase implements SqliteDatabase {
  readonly executions: Array<{ sql: string; changes: number }> = []

  constructor(public readonly db: Database.Database) {}
  async exec(sql: string): Promise<void> {
    this.db.exec(sql)
  }
  async run(sql: string, ...params: SqliteValue[]): Promise<void> {
    const changes = Number(this.db.prepare(sql).run(...params).changes)
    this.executions.push({ sql, changes })
  }
  async runCounted(sql: string, ...params: SqliteValue[]): Promise<number> {
    const changes = Number(this.db.prepare(sql).run(...params).changes)
    this.executions.push({ sql, changes })
    return changes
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
let sql: TestSqliteDatabase
let dao: SessionCatalogDao
let service: SessionCatalogService
let clock: { now: number }
let onChanged: ReturnType<typeof vi.fn<() => void>>
let releases: Array<ReturnType<typeof vi.fn>>
let admitCalls: Array<{ targets: unknown; options: unknown }>

function insertProjectRow(id: string): void {
  raw
    .prepare(
      'INSERT INTO projects (id, name, path, systemPrompt, settings, archivedAt, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, 0, 1, 1)'
    )
    .run(id, id, `/work/${id}`, '', '{}')
}

function insertRawSession(
  id: string,
  over: {
    projectId?: string | null
    parentId?: string | null
    settings?: Record<string, unknown> | string
    title?: string
    createdAt?: number
    updatedAt?: number
    lastActiveAt?: number
  } = {}
): void {
  raw
    .prepare(
      `INSERT INTO sessions (id, title, projectId, parentId, storageKind, settings, createdAt, updatedAt, lastActiveAt)
       VALUES (?, ?, ?, ?, 'durable-sqlite-1', ?, ?, ?, ?)`
    )
    .run(
      id,
      over.title ?? id,
      over.projectId ?? null,
      over.parentId ?? null,
      typeof over.settings === 'string' ? over.settings : JSON.stringify(over.settings ?? {}),
      over.createdAt ?? 1,
      over.updatedAt ?? 20,
      over.lastActiveAt ?? 3
    )
}

function rowOf(id: string): Record<string, unknown> | undefined {
  return raw.prepare('SELECT * FROM sessions WHERE id = ?').get(id) as
    | Record<string, unknown>
    | undefined
}

function settingsOf(id: string): Record<string, unknown> {
  const row = rowOf(id)
  return row ? (JSON.parse(String(row.settings)) as Record<string, unknown>) : {}
}

beforeEach(() => {
  raw = new Database(':memory:')
  raw.exec(SCHEMA)
  sql = new TestSqliteDatabase(raw)
  dao = new SessionCatalogDao(sql)
  clock = { now: 500 }
  onChanged = vi.fn()
  releases = []
  admitCalls = []
  service = new SessionCatalogService(dao, {
    now: () => clock.now,
    onChanged,
    membership: {
      admitMembership: (targets, options) => {
        admitCalls.push({ targets, options })
        const release = vi.fn()
        releases.push(release)
        return (): void => {
          release()
        }
      }
    }
  })
})

afterEach(() => {
  if (raw.open) raw.close()
})

describe('WRT-01 write confirmations with RAISE(IGNORE) (async DAO + service)', () => {
  it('insert 0 行抛错、无行/无事件、释放 lease；rename/updateSettings/updateProjectId 0 行返回 false 无半更新无事件', async () => {
    insertProjectRow('p1')
    insertRawSession('s1', {
      projectId: null,
      settings: { enabledTools: ['mcp:a'] },
      updatedAt: 20
    })
    const before = rowOf('s1')

    // insert RAISE(IGNORE)
    raw.exec(
      `CREATE TRIGGER ignore_insert BEFORE INSERT ON sessions BEGIN SELECT RAISE(IGNORE); END`
    )
    await expect(
      service.createSession({ id: 'new-null', defaultTitle: 'N', projectId: null })
    ).rejects.toThrow(/was not inserted/)
    await expect(
      service.createSession({ id: 'new-proj', defaultTitle: 'P', projectId: 'p1' })
    ).rejects.toBeInstanceOf(ProjectMembershipBlockedError)
    expect(rowOf('new-null')).toBeUndefined()
    expect(rowOf('new-proj')).toBeUndefined()
    expect(onChanged).not.toHaveBeenCalled()
    expect(releases.every((release) => release.mock.calls.length === 1)).toBe(true)
    raw.exec('DROP TRIGGER ignore_insert')

    // rename RAISE(IGNORE)
    raw.exec(`CREATE TRIGGER ignore_rename BEFORE UPDATE ON sessions
      WHEN OLD.id = 's1' BEGIN SELECT RAISE(IGNORE); END`)
    await expect(service.renameSession('s1', 'Changed', 'user')).resolves.toBe(false)
    expect(rowOf('s1')).toEqual(before)
    expect(onChanged).not.toHaveBeenCalled()
    await expect(dao.rename('s1', 'Changed', 'auto', 999)).resolves.toBe(false)
    expect(rowOf('s1')).toEqual(before)
    raw.exec('DROP TRIGGER ignore_rename')

    // updateSettings RAISE(IGNORE)
    raw.exec(`CREATE TRIGGER ignore_settings BEFORE UPDATE ON sessions
      WHEN OLD.id = 's1' BEGIN SELECT RAISE(IGNORE); END`)
    await expect(service.updateSettings('s1', { enabledTools: ['mcp:b'] })).resolves.toBe(false)
    expect(rowOf('s1')).toEqual(before)
    expect(onChanged).not.toHaveBeenCalled()
    await expect(dao.updateSettings('s1', { enabledTools: ['mcp:b'] }, 999)).resolves.toBe(false)
    expect(rowOf('s1')).toEqual(before)
    raw.exec('DROP TRIGGER ignore_settings')

    // updateProjectId RAISE(IGNORE)
    insertRawSession('move', { projectId: null, updatedAt: 20 })
    const moveBefore = rowOf('move')
    raw.exec(`CREATE TRIGGER ignore_move BEFORE UPDATE ON sessions
      WHEN OLD.id = 'move' BEGIN SELECT RAISE(IGNORE); END`)
    await expect(service.changeProject('move', 'p1')).resolves.toBe(false)
    expect(rowOf('move')).toEqual(moveBefore)
    expect(onChanged).not.toHaveBeenCalled()
    await expect(dao.updateProjectId('move', 'p1', 999)).resolves.toBe(false)
    expect(rowOf('move')).toEqual(moveBefore)
    expect(releases.every((release) => release.mock.calls.length === 1)).toBe(true)
  })
})

describe('WRT-02 tree move write confirmations', () => {
  function seedTree(): void {
    insertProjectRow('p1')
    insertProjectRow('p2')
    insertRawSession('root', { projectId: 'p1', createdAt: 1, updatedAt: 20, lastActiveAt: 3 })
    insertRawSession('child', {
      projectId: 'p1',
      parentId: 'root',
      createdAt: 2,
      updatedAt: 20,
      lastActiveAt: 4
    })
  }

  it('根/子 project UPDATE 或根 settings patch RAISE(IGNORE) 任一 0 行 -> 整树回滚、抛错、无事件、lease 释放', async () => {
    seedTree()
    const updates = [
      { id: 'root', expectedProjectId: 'p1', settingsPatch: { notebookPath: 'n.md' } },
      { id: 'child', expectedProjectId: 'p1' }
    ]

    // 根项目更新 0 行
    raw.exec(`CREATE TRIGGER ignore_root BEFORE UPDATE ON sessions
      WHEN OLD.id = 'root' AND NEW.projectId = 'p2' BEGIN SELECT RAISE(IGNORE); END`)
    await expect(service.moveProjectRows(updates, 'p2')).rejects.toBeInstanceOf(
      SessionProjectConflictError
    )
    expect(rowOf('root')).toMatchObject({ projectId: 'p1', updatedAt: 20 })
    expect(settingsOf('root')).toEqual({})
    expect(rowOf('child')).toMatchObject({ projectId: 'p1', updatedAt: 20 })
    expect(onChanged).not.toHaveBeenCalled()
    expect(releases.at(-1)).toHaveBeenCalledTimes(1)
    raw.exec('DROP TRIGGER ignore_root')

    // 子项目更新 0 行 -> 根也回滚
    raw.exec(`CREATE TRIGGER ignore_child BEFORE UPDATE ON sessions
      WHEN OLD.id = 'child' AND NEW.projectId = 'p2' BEGIN SELECT RAISE(IGNORE); END`)
    await expect(service.moveProjectRows(updates, 'p2')).rejects.toBeInstanceOf(
      SessionProjectConflictError
    )
    expect(rowOf('root')).toMatchObject({ projectId: 'p1', updatedAt: 20 })
    expect(settingsOf('root')).toEqual({})
    expect(rowOf('child')).toMatchObject({ projectId: 'p1', updatedAt: 20 })
    expect(onChanged).not.toHaveBeenCalled()
    expect(releases.at(-1)).toHaveBeenCalledTimes(1)
    raw.exec('DROP TRIGGER ignore_child')

    // 根 settings patch 0 行 -> 归属与 patch 都回滚
    raw.exec(`CREATE TRIGGER ignore_patch BEFORE UPDATE OF settings ON sessions
      WHEN OLD.id = 'root' AND NEW.settings <> OLD.settings BEGIN SELECT RAISE(IGNORE); END`)
    await expect(service.moveProjectRows(updates, 'p2')).rejects.toBeInstanceOf(
      SessionProjectConflictError
    )
    expect(rowOf('root')).toMatchObject({ projectId: 'p1', updatedAt: 20 })
    expect(settingsOf('root')).toEqual({})
    expect(rowOf('child')).toMatchObject({ projectId: 'p1', updatedAt: 20 })
    expect(onChanged).not.toHaveBeenCalled()
    expect(releases.at(-1)).toHaveBeenCalledTimes(1)
    raw.exec('DROP TRIGGER ignore_patch')
  })

  it('正常路径：每条成员行与 settings patch 各 1 行生效、同一 now，createdAt/lastActiveAt 不被污染', async () => {
    seedTree()
    clock.now = 900
    sql.executions.length = 0
    await service.moveProjectRows(
      [
        { id: 'root', expectedProjectId: 'p1', settingsPatch: { notebookPath: 'n.md' } },
        { id: 'child', expectedProjectId: 'p1' }
      ],
      'p2'
    )
    expect(onChanged).toHaveBeenCalledTimes(1)
    expect(releases.at(-1)).toHaveBeenCalledTimes(1)

    const updates = sql.executions.filter((entry) => /^UPDATE sessions/i.test(entry.sql))
    expect(updates).toHaveLength(3)
    expect(updates.every((entry) => entry.changes === 1)).toBe(true)
    expect(rowOf('root')).toMatchObject({
      projectId: 'p2',
      createdAt: 1,
      updatedAt: 900,
      lastActiveAt: 3
    })
    expect(settingsOf('root')).toEqual({ notebookPath: 'n.md' })
    expect(rowOf('child')).toMatchObject({
      projectId: 'p2',
      createdAt: 2,
      updatedAt: 900,
      lastActiveAt: 4
    })
    expect(settingsOf('child')).toEqual({})
  })
})
