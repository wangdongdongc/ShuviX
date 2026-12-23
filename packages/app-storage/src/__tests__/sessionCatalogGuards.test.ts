import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import type { SqliteDatabase, SqliteExecutor, SqliteValue } from '@earendil-works/chord/sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  APP_SCHEMA_MIGRATIONS,
  APP_SCHEMA_VERSION,
  ProjectDao,
  ProjectHasMembersError,
  ProjectMembershipBlockedError,
  ProjectService,
  SessionCatalogDao,
  SessionCatalogService,
  SessionProjectConflictError,
  migrateAppDatabase,
  prepareNewSession
} from '../index'
import { makeProjectPorts } from './projectTestSupport'

class AsyncAdapter implements SqliteDatabase {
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

interface Conn {
  raw: Database.Database
  projectDao: ProjectDao
  sessionDao: SessionCatalogDao
}

let root: string
let file: string
let a: Database.Database | undefined
let b: Database.Database | undefined

function connect(): Conn {
  const raw = new Database(file)
  const sql = new AsyncAdapter(raw)
  return { raw, projectDao: new ProjectDao(sql), sessionDao: new SessionCatalogDao(sql) }
}

function insertProject(conn: Conn, id: string): void {
  conn.raw
    .prepare(
      'INSERT OR REPLACE INTO projects (id, name, path, systemPrompt, settings, archivedAt, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, 0, 1, 1)'
    )
    .run(id, id, `/work/${id}`, '', '{}')
}

function insertSession(
  conn: Conn,
  id: string,
  over: { projectId?: string | null; parentId?: string | null } = {}
): void {
  conn.raw
    .prepare(
      `INSERT INTO sessions (id, title, projectId, parentId, storageKind, settings, createdAt, updatedAt, lastActiveAt)
       VALUES (?, ?, ?, ?, 'durable-sqlite-1', '{}', 1, 20, 3)`
    )
    .run(id, id, over.projectId ?? null, over.parentId ?? null)
}

function projectIds(conn: Conn, projectId: string): string[] {
  return (
    conn.raw
      .prepare('SELECT id FROM sessions WHERE projectId = ? ORDER BY id')
      .all(projectId) as Array<{
      id: string
    }>
  ).map((row) => row.id)
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'shuvix-catalog-guards-'))
  file = join(root, 'shuvix.sqlite')
  a = new Database(file)
  b = new Database(file)
  a.exec(SCHEMA)
})

afterEach(async () => {
  if (a?.open) a.close()
  if (b?.open) b.close()
  a = undefined
  b = undefined
  await rm(root, { recursive: true, force: true })
})

describe('E · frozen v44 baseline plus sequential post-baseline migrations', () => {
  it('基线冻结在 v44，增量迁移从 v45 顺序衔接；migrateAppDatabase 升到最新版且幂等', async () => {
    expect(APP_SCHEMA_VERSION).toBe(44)
    expect(APP_SCHEMA_MIGRATIONS.map((m) => m.version)).toEqual(
      APP_SCHEMA_MIGRATIONS.map((_, i) => APP_SCHEMA_VERSION + 1 + i)
    )
    const latest = APP_SCHEMA_MIGRATIONS.at(-1)?.version ?? APP_SCHEMA_VERSION
    const raw = new Database(':memory:')
    try {
      const version = await migrateAppDatabase(new AsyncAdapter(raw))
      expect(version).toBe(latest)
      expect(raw.pragma('user_version', { simple: true })).toBe(latest)
      expect(
        raw.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='sessions'").get()
      ).toBeDefined()
      expect(
        raw
          .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='ssh_credentials'")
          .get()
      ).toBeDefined()
      expect(await migrateAppDatabase(new AsyncAdapter(raw))).toBe(latest)
      expect(raw.pragma('user_version', { simple: true })).toBe(latest)
    } finally {
      raw.close()
    }
  })
})

describe('E · dual connection guards', () => {
  it('项目删除先提交后旧快照 insert/updateProjectId/moveProjectRows 均被条件 SQL 拒绝且无孤儿', async () => {
    const connA = connect()
    const connB = connect()
    const serviceA = new ProjectService(connA.projectDao, makeProjectPorts())
    const serviceB = new ProjectService(connB.projectDao, makeProjectPorts())
    await serviceA.init()
    const created = await serviceA.create({ path: '/work/p1' })
    await serviceB.init()
    await serviceA.delete(created.id)
    expect(await connA.projectDao.findById(created.id)).toBeUndefined()
    expect(serviceB.getById(created.id)?.id).toBe(created.id)

    const staleCatalog = new SessionCatalogService(connB.sessionDao, {
      now: () => 1_000,
      membership: serviceB
    })
    await expect(
      staleCatalog.createSession({
        id: 'orphan-insert',
        defaultTitle: 'Orphan',
        projectId: created.id
      })
    ).rejects.toBeInstanceOf(ProjectMembershipBlockedError)
    await connB.sessionDao.insert(prepareNewSession({ id: 'normal', defaultTitle: 'N', now: 1 }))
    await expect(staleCatalog.changeProject('normal', created.id)).resolves.toBe(false)
    await connB.sessionDao.insert(prepareNewSession({ id: 'root', defaultTitle: 'R', now: 1 }))
    await connB.sessionDao.insert(
      prepareNewSession({ id: 'child', defaultTitle: 'C', parentId: 'root', now: 1 })
    )
    await expect(
      staleCatalog.moveProjectRows(
        [
          { id: 'root', expectedProjectId: null },
          { id: 'child', expectedProjectId: null }
        ],
        created.id,
        { sources: [null] }
      )
    ).rejects.toBeInstanceOf(ProjectMembershipBlockedError)
    expect(projectIds(connA, created.id)).toEqual([])
    expect(
      (connA.raw.prepare('SELECT id FROM sessions ORDER BY id').all() as Array<{ id: string }>).map(
        (row) => row.id
      )
    ).toEqual(['child', 'normal', 'root'])
  })

  it('成员先提交：ProjectDao.deleteById 与 ProjectService.delete 拒绝并保留；清理成员后重试成功且只删项目行', async () => {
    const connA = connect()
    insertProject(connA, 'p1')
    insertSession(connA, 'member', { projectId: 'p1' })

    await expect(connA.projectDao.deleteById('p1')).rejects.toBeInstanceOf(ProjectHasMembersError)
    expect(await connA.projectDao.findById('p1')).toBeDefined()
    expect(projectIds(connA, 'p1')).toEqual(['member'])

    // ProjectService：宿主 listMembers 先返回空 -> 最终边界 DAO 发现成员并拒绝
    const ports = makeProjectPorts()
    const service = new ProjectService(connA.projectDao, ports)
    await service.init()
    ports.sessions.listMembers.mockResolvedValueOnce([])
    await expect(service.delete('p1')).rejects.toBeInstanceOf(ProjectHasMembersError)
    expect(await connA.projectDao.findById('p1')).toBeDefined()
    expect(projectIds(connA, 'p1')).toEqual(['member'])
    expect(ports.publish).not.toHaveBeenCalled()

    // 清理成员后重试：只删项目行、恰一次事件
    ports.sessions.listMembers.mockImplementation(async (projectId) =>
      projectIds(connA, projectId).map((id) => ({ id, parentId: null }))
    )
    ports.sessions.deleteSession.mockImplementation(async (id) => {
      connA.raw.prepare('DELETE FROM sessions WHERE id = ?').run(id)
    })
    await service.delete('p1')
    expect(await connA.projectDao.findById('p1')).toBeUndefined()
    expect(projectIds(connA, 'p1')).toEqual([])
    expect(ports.publish).toHaveBeenCalledTimes(1)
  })

  it('树移动竞态：另一连接先改子会话归属 -> SessionProjectConflictError 整树回滚无半迁', async () => {
    const connA = connect()
    const connB = connect()
    insertProject(connA, 'p1')
    insertProject(connA, 'p2')
    insertSession(connA, 'root', { projectId: 'p1' })
    insertSession(connA, 'child', { projectId: 'p1', parentId: 'root' })

    expect(
      await connB.sessionDao.updateProjectId('child', 'p2', 100, { expectedProjectId: 'p1' })
    ).toBe(true)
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
    expect(projectIds(connA, 'p2')).toEqual(['child'])
    expect(projectIds(connA, 'p1')).toEqual(['root'])
    expect(
      JSON.parse(
        String(
          (
            connA.raw.prepare('SELECT settings FROM sessions WHERE id = ?').get('root') as {
              settings: string
            }
          ).settings
        )
      )
    ).toEqual({})
  })
})
