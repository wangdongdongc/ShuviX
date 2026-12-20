import { rm } from 'node:fs/promises'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import type { SqliteDatabase, SqliteExecutor, SqliteValue } from '@earendil-works/chord/sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  ProjectDao,
  ProjectHasMembersError,
  ProjectMembershipBlockedError,
  ProjectService,
  SessionCatalogDao,
  SessionCatalogService,
  SessionProjectConflictError,
  prepareNewSession,
  type ProjectRepository
} from '../index'
import { deferred, makeProjectPorts } from './projectTestSupport'

class TestSqliteDatabase implements SqliteDatabase {
  readonly statements: string[] = []

  constructor(public readonly db: Database.Database) {}

  private record(sql: string): void {
    this.statements.push(sql)
  }

  async exec(sql: string): Promise<void> {
    this.record(sql)
    this.db.exec(sql)
  }

  async run(sql: string, ...params: SqliteValue[]): Promise<void> {
    this.record(sql)
    this.db.prepare(sql).run(...params)
  }

  async runCounted(sql: string, ...params: SqliteValue[]): Promise<number> {
    this.record(sql)
    return Number(this.db.prepare(sql).run(...params).changes)
  }

  async get<T extends object>(sql: string, ...params: SqliteValue[]): Promise<T | undefined> {
    this.record(sql)
    return this.db.prepare(sql).get(...params) as T | undefined
  }

  async all<T extends object>(sql: string, ...params: SqliteValue[]): Promise<T[]> {
    this.record(sql)
    return this.db.prepare(sql).all(...params) as T[]
  }

  async close(): Promise<void> {
    if (this.db.open) this.db.close()
  }

  async transaction<T>(callback: (transaction: SqliteExecutor) => Promise<T>): Promise<T> {
    this.record('BEGIN IMMEDIATE')
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const result = await callback(this as SqliteExecutor)
      this.record('COMMIT')
      this.db.exec('COMMIT')
      return result
    } catch (error) {
      this.record('ROLLBACK')
      this.db.exec('ROLLBACK')
      throw error
    }
  }
}

const SCHEMA = `
CREATE TABLE projects (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  path TEXT NOT NULL,
  systemPrompt TEXT NOT NULL DEFAULT '',
  settings TEXT NOT NULL DEFAULT '{}',
  archivedAt INTEGER NOT NULL DEFAULT 0,
  createdAt INTEGER NOT NULL,
  updatedAt INTEGER NOT NULL
);
CREATE TABLE sessions (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  projectId TEXT DEFAULT NULL,
  parentId TEXT DEFAULT NULL,
  storageKind TEXT NOT NULL DEFAULT 'harness-v3-jsonl',
  settings TEXT NOT NULL DEFAULT '{}',
  createdAt INTEGER NOT NULL,
  updatedAt INTEGER NOT NULL,
  lastActiveAt INTEGER NOT NULL
);`

interface Connection {
  raw: Database.Database
  sql: TestSqliteDatabase
  projectDao: ProjectDao
  sessionDao: SessionCatalogDao
}

let root: string
let file: string
let dbA: Database.Database | undefined
let dbB: Database.Database | undefined

function openConnection(path = file): Connection {
  const raw = new Database(path)
  const sql = new TestSqliteDatabase(raw)
  return {
    raw,
    sql,
    projectDao: new ProjectDao(sql),
    sessionDao: new SessionCatalogDao(sql)
  }
}

function insertProjectRow(conn: Connection, id: string): void {
  conn.raw
    .prepare(
      'INSERT OR REPLACE INTO projects (id, name, path, systemPrompt, settings, archivedAt, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, 0, 1, 1)'
    )
    .run(id, id, `/work/${id}`, '', '{}')
}

function insertSessionRow(
  conn: Connection,
  id: string,
  over: {
    projectId?: string | null
    parentId?: string | null
    settings?: string
    updatedAt?: number
  } = {}
): void {
  conn.raw
    .prepare(
      `INSERT INTO sessions (id, title, projectId, parentId, storageKind, settings, createdAt, updatedAt, lastActiveAt)
       VALUES (?, ?, ?, ?, 'harness-v3-jsonl', ?, 1, ?, 1)`
    )
    .run(
      id,
      id,
      over.projectId ?? null,
      over.parentId ?? null,
      over.settings ?? '{}',
      over.updatedAt ?? 1
    )
}

function sessionProjectIds(conn: Connection): Array<{ id: string; projectId: string | null }> {
  return conn.raw.prepare('SELECT id, projectId FROM sessions ORDER BY id').all() as Array<{
    id: string
    projectId: string | null
  }>
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'shuvix-session-catalog-dc-'))
  file = join(root, 'shuvix.sqlite')
  dbA = new Database(file)
  dbB = new Database(file)
  dbA.exec(SCHEMA)
})

afterEach(async () => {
  if (dbA?.open) dbA.close()
  if (dbB?.open) dbB.close()
  dbA = undefined
  dbB = undefined
  await rm(root, { recursive: true, force: true })
})

describe('SESS-DC-01 stale host snapshot vs committed project deletion', () => {
  it('项目删除先提交后，旧 ProjectService 快照下 insert / updateProjectId / moveProjectRows 均被条件 SQL 拒绝且无孤儿', async () => {
    const connA = openConnection()
    const connB = openConnection()
    const ports = makeProjectPorts()
    const serviceA = new ProjectService(connA.projectDao, ports)
    const serviceB = new ProjectService(connB.projectDao, makeProjectPorts())
    await serviceA.init()
    await serviceB.init()
    await serviceA.create({ path: '/work/p1' })
    const created = serviceA.getById((await connA.projectDao.findAll())[0]!.id)!
    await serviceB.init()

    // A 删除项目并提交（B 的 ProjectService 快照仍认为它存在）
    await serviceA.delete(created.id)
    expect(await connA.projectDao.findById(created.id)).toBeUndefined()
    expect(serviceB.getById(created.id)?.id).toBe(created.id)

    const catalogB = new SessionCatalogService(connB.sessionDao, {
      now: () => 5_000,
      membership: serviceB
    })

    // insert 条件 SQL 拒绝
    await expect(
      catalogB.createSession({
        id: 'orphan-insert',
        defaultTitle: 'Orphan',
        projectId: created.id
      })
    ).rejects.toBeInstanceOf(ProjectMembershipBlockedError)
    expect(await connB.sessionDao.findById('orphan-insert')).toBeUndefined()

    // updateProjectId 条件 SQL 拒绝
    await connB.sessionDao.insert(prepareNewSession({ id: 'normal', defaultTitle: 'N', now: 1 }))
    await expect(catalogB.changeProject('normal', created.id)).resolves.toBe(false)
    expect((await connB.sessionDao.findById('normal'))?.projectId).toBeNull()

    // moveProjectRows 条件 SQL 拒绝且事务回滚
    await connB.sessionDao.insert(prepareNewSession({ id: 'root', defaultTitle: 'R', now: 1 }))
    await connB.sessionDao.insert(prepareNewSession({ id: 'child', defaultTitle: 'C', now: 1 }))
    await expect(
      catalogB.moveProjectRows(
        [
          { id: 'root', expectedProjectId: null },
          { id: 'child', expectedProjectId: null }
        ],
        created.id,
        { sources: [null] }
      )
    ).rejects.toBeInstanceOf(ProjectMembershipBlockedError)
    expect(sessionProjectIds(connA)).toEqual([
      { id: 'child', projectId: null },
      { id: 'normal', projectId: null },
      { id: 'root', projectId: null }
    ])
  })
})

describe('SESS-DC-02 member first / late member final boundary', () => {
  it('成员先写则 ProjectDao.deleteById 抛 ProjectHasMembersError，项目/成员保留；延迟迟到成员也被最终边界拒绝，清理后重试成功', async () => {
    const connA = openConnection()
    const connB = openConnection()
    insertProjectRow(connA, 'p1')
    insertSessionRow(connA, 'member', { projectId: 'p1' })

    // 直接 DAO：成员存在 -> 拒绝，项目与成员保留
    await expect(connA.projectDao.deleteById('p1')).rejects.toBeInstanceOf(ProjectHasMembersError)
    expect(await connA.projectDao.findById('p1')).toBeDefined()
    expect(sessionProjectIds(connA)).toEqual([{ id: 'member', projectId: 'p1' }])

    // ProjectService：首次 lifecycle 删除 member 后，独立连接在最终边界前插入迟到成员
    const ports = makeProjectPorts()
    const gate = deferred<void>()
    const started = deferred<void>()
    let gated = false
    const repository: ProjectRepository = {
      findAll: () => connA.projectDao.findAll(),
      findById: (id) => connA.projectDao.findById(id),
      findByPath: (path) => connA.projectDao.findByPath(path),
      insert: (project) => connA.projectDao.insert(project),
      update: (id, fields, updatedAt) => connA.projectDao.update(id, fields, updatedAt),
      updateMany: (updates) => connA.projectDao.updateMany(updates),
      deleteById: async (id) => {
        if (!gated) {
          gated = true
          started.resolve()
          await gate.promise
        }
        return await connA.projectDao.deleteById(id)
      }
    }
    const service = new ProjectService(repository, ports)
    await service.init()
    ports.sessions.listMembers.mockImplementation(async (projectId) =>
      sessionProjectIds(connA)
        .filter((row) => row.projectId === projectId)
        .map((row) => ({ id: row.id, parentId: null }))
    )
    ports.sessions.deleteSession.mockImplementation(async (id) => {
      connA.raw.prepare('DELETE FROM sessions WHERE id = ?').run(id)
    })

    const deleting = service.delete('p1')
    await started.promise
    // member 已被 lifecycle 删除；另一连接此刻写入迟到成员
    expect(sessionProjectIds(connA)).toEqual([])
    insertSessionRow(connB, 'late', { projectId: 'p1' })
    gate.resolve()
    await expect(deleting).rejects.toBeInstanceOf(ProjectHasMembersError)
    expect(await connA.projectDao.findById('p1')).toBeDefined()
    expect(sessionProjectIds(connA)).toEqual([{ id: 'late', projectId: 'p1' }])
    expect(ports.publish).not.toHaveBeenCalled()

    // 重试：lifecycle 清理迟到成员 -> 只删项目行，成功恰 1 次事件
    await service.delete('p1')
    expect(await connA.projectDao.findById('p1')).toBeUndefined()
    expect(sessionProjectIds(connA)).toEqual([])
    expect(ports.publish).toHaveBeenCalledTimes(1)
  })
})

describe('SESS-DC-03 delete transaction / scope / independent short write', () => {
  it('deleteById 同事务检查+删除、触发器失败回滚、scope 删除只删 scope 行、删除挂起期间独立连接短写不被阻塞', async () => {
    const connA = openConnection()
    const connB = openConnection()
    insertProjectRow(connA, 'p1')
    insertProjectRow(connA, 'p2')
    insertSessionRow(connA, 'in-scope', { projectId: 'p1' })
    insertSessionRow(connA, 'out-scope', { projectId: 'p2' })

    // scope 删除：只删 scope 行
    expect(await connA.sessionDao.deleteById('out-scope', 'p1')).toBe(false)
    expect(await connA.sessionDao.findById('out-scope')).toBeDefined()
    expect(await connA.sessionDao.deleteById('in-scope', 'p1')).toBe(true)
    expect(await connA.sessionDao.findById('in-scope')).toBeUndefined()

    // 删除项目触发器失败：项目保留
    connA.raw.exec(`CREATE TRIGGER block_project_delete BEFORE DELETE ON projects
      WHEN OLD.id = 'p1' BEGIN SELECT RAISE(ABORT, 'project delete blocked'); END`)
    await expect(connA.projectDao.deleteById('p1')).rejects.toThrow(/project delete blocked/)
    expect(await connA.projectDao.findById('p1')).toBeDefined()
    connA.raw.exec('DROP TRIGGER block_project_delete')

    // 删除挂起期间独立连接短写不被长锁阻塞（lifecycle 挂起，不在 SQL 事务里）
    insertSessionRow(connA, 'root', { projectId: 'p1' })
    connA.raw.exec('CREATE TABLE sentinel (value TEXT NOT NULL)')
    const ports = makeProjectPorts()
    const gate = deferred<void>()
    const deleteStarted = deferred<void>()
    ports.sessions.listMembers.mockImplementation(async (projectId) =>
      sessionProjectIds(connA)
        .filter((row) => row.projectId === projectId)
        .map((row) => ({ id: row.id, parentId: null }))
    )
    ports.sessions.deleteSession.mockImplementation(async (id) => {
      deleteStarted.resolve()
      await gate.promise
      connA.raw.prepare('DELETE FROM sessions WHERE id = ?').run(id)
    })
    const service = new ProjectService(connA.projectDao, ports)
    await service.init()
    const deleting = service.delete('p1')
    await deleteStarted.promise

    // 独立连接短写立即成功（busy_timeout=0 下若持写锁会立刻失败）
    const independent = new Database(file)
    try {
      independent.pragma('busy_timeout = 0')
      independent.exec('BEGIN IMMEDIATE')
      independent.prepare('INSERT INTO sentinel (value) VALUES (?)').run('during-cleanup')
      independent.exec('COMMIT')
    } finally {
      independent.close()
    }
    expect(await connA.projectDao.findById('p1')).toBeDefined()
    expect(ports.publish).not.toHaveBeenCalled()

    gate.resolve()
    await deleting
    expect(await connA.projectDao.findById('p1')).toBeUndefined()
    expect(connB.raw.prepare('SELECT value FROM sentinel').all()).toEqual([
      { value: 'during-cleanup' }
    ])
    expect(ports.publish).toHaveBeenCalledTimes(1)
  })
})

describe('SESS-DC-04 tree move race', () => {
  it('另一连接先改子会话归属 → moveProjectRows 抛 SessionProjectConflictError，整树回滚无半迁', async () => {
    const connA = openConnection()
    const connB = openConnection()
    insertProjectRow(connA, 'p1')
    insertProjectRow(connA, 'p2')
    insertSessionRow(connA, 'root', { projectId: 'p1' })
    insertSessionRow(connA, 'child', { projectId: 'p1', parentId: 'root' })

    // 另一连接先把 child 改到 p2（root 仍在 p1）
    expect(
      await connB.sessionDao.updateProjectId('child', 'p2', 100, { expectedProjectId: 'p1' })
    ).toBe(true)
    expect(sessionProjectIds(connA)).toEqual([
      { id: 'child', projectId: 'p2' },
      { id: 'root', projectId: 'p1' }
    ])

    await expect(
      connA.sessionDao.moveProjectRows(
        [
          { id: 'root', expectedProjectId: 'p1', settingsPatch: { notebookPath: 'x.md' } },
          { id: 'child', expectedProjectId: 'p1' }
        ],
        'p2',
        200
      )
    ).rejects.toBeInstanceOf(SessionProjectConflictError)
    expect(sessionProjectIds(connA)).toEqual([
      { id: 'child', projectId: 'p2' },
      { id: 'root', projectId: 'p1' }
    ])
    expect((await connA.sessionDao.findById('root'))?.settings).toEqual({})
  })
})
