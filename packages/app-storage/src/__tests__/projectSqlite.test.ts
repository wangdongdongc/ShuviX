import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import type { SqliteDatabase, SqliteExecutor, SqliteValue } from '@earendil-works/chord/sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ProjectDao } from '../projectDao'
import {
  ProjectHasMembersError,
  ProjectMembershipBlockedError,
  type ProjectRepository
} from '../projectTypes'
import { ProjectService } from '../projectService'
import {
  deferred,
  makeProject,
  makeProjectPorts,
  registerProjectRepositoryContract
} from './projectTestSupport'

function pending<T>(promise: Promise<T>): Promise<{ settled: boolean; value?: T }> {
  let settled = false
  void promise.then(
    () => {
      settled = true
    },
    () => {
      settled = true
    }
  )
  return Promise.resolve().then(() => ({ settled }))
}

/** Minimal SQLite adapter for shared-storage tests; no desktop host code is imported. */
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

const PROJECT_SCHEMA = `CREATE TABLE projects (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  path TEXT NOT NULL,
  systemPrompt TEXT NOT NULL DEFAULT '',
  dockerEnabled INTEGER NOT NULL DEFAULT 0,
  dockerImage TEXT NOT NULL DEFAULT '',
  settings TEXT NOT NULL DEFAULT '{}',
  archivedAt INTEGER NOT NULL DEFAULT 0,
  createdAt INTEGER NOT NULL,
  updatedAt INTEGER NOT NULL
)`

const SESSION_SCHEMA = `CREATE TABLE sessions (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL DEFAULT '',
  projectId TEXT DEFAULT NULL,
  parentId TEXT DEFAULT NULL,
  settings TEXT NOT NULL DEFAULT '{}',
  createdAt INTEGER NOT NULL DEFAULT 0,
  updatedAt INTEGER NOT NULL DEFAULT 0
)`

let root: string
let file: string
let db: Database.Database | undefined

async function open(
  withSchema = true
): Promise<{ raw: Database.Database; sql: TestSqliteDatabase; dao: ProjectDao }> {
  db?.close()
  db = new Database(file)
  if (withSchema) {
    db.exec(PROJECT_SCHEMA)
    db.exec(SESSION_SCHEMA)
  }
  const sql = new TestSqliteDatabase(db)
  return { raw: db, sql, dao: new ProjectDao(sql) }
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'shuvix-shared-project-dao-'))
  file = join(root, 'shuvix.sqlite')
})

afterEach(async () => {
  if (db) db.close()
  db = undefined
  await rm(root, { recursive: true, force: true })
})

describe('ProjectDao · 真实 SQLite 行映射', () => {
  it('PD-01 全字段往返：嵌套 settings / 空数组 / Unicode / 多行 prompt；原始 SQL 中 settings 是 JSON 文本，时间戳保持整数', async () => {
    const { raw, dao } = await open()
    const project = makeProject({
      id: 'p1',
      name: '项目 😀',
      path: '/work/p1',
      systemPrompt: '第一行\n第二行\t「引用」',
      settings: {
        defaultAgent: 'coding',
        enabledTools: [],
        knowledgeBases: ['project', '个人库'],
        tool: { envVars: [{ key: 'LOCALE', value: '中文', sensitive: false }] }
      },
      archivedAt: 123,
      createdAt: 1000,
      updatedAt: 2000
    })

    await dao.insert(project)
    expect(await dao.findById('p1')).toEqual(project)
    expect(await dao.findByPath('/work/p1')).toEqual(project)
    expect(await dao.findAll()).toEqual([project])

    const rawRow = raw.prepare('SELECT * FROM projects WHERE id = ?').get('p1') as Record<
      string,
      unknown
    >
    expect(rawRow.settings).toBe(JSON.stringify(project.settings))
    expect(typeof rawRow.settings).toBe('string')
    expect(rawRow.createdAt).toBe(1000)
    expect(rawRow.archivedAt).toBe(123)
    expect(rawRow.systemPrompt).toBe(project.systemPrompt)
  })

  it('PD-02 findAll 含隐藏/归档并按 updatedAt DESC；findById/findByPath 精确命中及缺失', async () => {
    const { dao } = await open()
    const old = makeProject({ id: 'old', updatedAt: 10 })
    const hidden = makeProject({ id: '__knowledge__', updatedAt: 30 })
    const archived = makeProject({ id: 'archived', archivedAt: 5, updatedAt: 20 })
    await dao.insert(old)
    await dao.insert(hidden)
    await dao.insert(archived)

    expect((await dao.findAll()).map((p) => p.id)).toEqual(['__knowledge__', 'archived', 'old'])
    expect(await dao.findById('missing')).toBeUndefined()
    expect(await dao.findByPath('/not-there')).toBeUndefined()
  })

  it('PD-03 旧 systemPrompt 信封读空、非信封 JSON 原文保留、坏 settings JSON 回 {}、空白不 trim', async () => {
    const { raw, dao } = await open()
    const insertRaw = (id: string, prompt: string, settings: string): void => {
      raw
        .prepare(
          'INSERT INTO projects (id, name, path, systemPrompt, settings, archivedAt, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, 0, 1, 1)'
        )
        .run(id, id, `/work/${id}`, prompt, settings)
    }
    insertRaw('legacy', '{"sections":[{"title":"x"}]}', '{}')
    insertRaw('json-text', '{"notSections":1}', '{}')
    insertRaw('bad-settings', 'plain', '{broken')
    insertRaw('whitespace', '  keep spaces  ', '{}')

    expect((await dao.findById('legacy'))?.systemPrompt).toBe('')
    expect((await dao.findById('json-text'))?.systemPrompt).toBe('{"notSections":1}')
    expect((await dao.findById('bad-settings'))?.settings).toEqual({})
    expect((await dao.findById('bad-settings'))?.systemPrompt).toBe('plain')
    expect((await dao.findById('whitespace'))?.systemPrompt).toBe('  keep spaces  ')
  })

  it('PD-04 部分更新只改指定列并写 updatedAt；空 patch 不执行 SQL、不 bump 时间', async () => {
    const { raw, sql, dao } = await open()
    const original = makeProject({
      id: 'p1',
      name: 'Old',
      path: '/old',
      systemPrompt: 'keep',
      settings: { enabledTools: ['mcp:a'] },
      archivedAt: 0,
      createdAt: 100,
      updatedAt: 200
    })
    await dao.insert(original)

    await dao.update('p1', { name: 'New', archivedAt: 300 }, 500)
    const updated = await dao.findById('p1')
    expect(updated).toEqual({ ...original, name: 'New', archivedAt: 300, updatedAt: 500 })

    const runSpy = vi.spyOn(sql, 'run')
    await dao.update('p1', {}, 999)
    expect(runSpy).not.toHaveBeenCalled()
    const afterEmpty = raw.prepare('SELECT updatedAt FROM projects WHERE id = ?').get('p1') as {
      updatedAt: number
    }
    expect(afterEmpty.updatedAt).toBe(500)
  })

  it('PD-05 deleteById 只删 projects 行：有成员抛 ProjectHasMembersError 且全部保留；触发器失败回滚；清空成员后只删项目行，从不 DELETE FROM sessions', async () => {
    const { raw, sql, dao } = await open()
    await dao.insert(makeProject({ id: 'p1' }))
    await dao.insert(makeProject({ id: 'p2' }))
    raw
      .prepare('INSERT INTO sessions (id, projectId, settings) VALUES (?, ?, ?)')
      .run('s1', 'p1', '{}')
    raw
      .prepare('INSERT INTO sessions (id, projectId, settings) VALUES (?, ?, ?)')
      .run('s2', 'p2', '{}')
    raw
      .prepare('INSERT INTO sessions (id, projectId, settings) VALUES (?, ?, ?)')
      .run('bot', null, JSON.stringify({ bot: 'scout', workProject: 'p1' }))

    // 1) 有成员：DAO 拒绝删除，项目与所有会话行原样保留
    await expect(dao.deleteById('p1')).rejects.toBeInstanceOf(ProjectHasMembersError)
    expect(await dao.findById('p1')).toBeDefined()
    expect(
      raw.prepare('SELECT id, projectId FROM sessions ORDER BY id').all() as Array<{
        id: string
        projectId: string | null
      }>
    ).toEqual([
      { id: 'bot', projectId: null },
      { id: 's1', projectId: 'p1' },
      { id: 's2', projectId: 'p2' }
    ])

    // 2) 成员清空（测试旁路把 s1 移出项目，行本身保留），删项目触发器失败只回滚项目删除
    raw.prepare('UPDATE sessions SET projectId = NULL WHERE id = ?').run('s1')
    raw.exec(`CREATE TRIGGER block_project_delete BEFORE DELETE ON projects
      WHEN OLD.id = 'p1'
      BEGIN SELECT RAISE(ABORT, 'delete blocked'); END`)
    await expect(dao.deleteById('p1')).rejects.toThrow(/delete blocked/)
    expect(await dao.findById('p1')).toBeDefined()
    expect(await dao.findById('p2')).toBeDefined()
    expect(
      (raw.prepare('SELECT id FROM sessions ORDER BY id').all() as Array<{ id: string }>).map(
        (row) => row.id
      )
    ).toEqual(['bot', 's1', 's2'])

    // 3) 触发器恢复后只删 projects 行；其他项目与 bot 行保留
    raw.exec('DROP TRIGGER block_project_delete')
    await dao.deleteById('p1')

    expect(await dao.findById('p1')).toBeUndefined()
    expect(await dao.findById('p2')).toBeDefined()
    expect(
      (raw.prepare('SELECT id FROM sessions ORDER BY id').all() as Array<{ id: string }>).map(
        (row) => row.id
      )
    ).toEqual(['bot', 's1', 's2'])

    // DAO 任何路径都没有直接删 sessions / 级联 messages
    expect(
      sql.statements.filter((statement) => /DELETE\s+FROM\s+sessions/i.test(statement))
    ).toEqual([])
    expect(sql.statements.some((statement) => /DELETE\s+FROM\s+messages/i.test(statement))).toBe(
      false
    )
  })

  it('PD-06 缺表错误原样传播、不降级；关闭重开后内容一致', async () => {
    const { dao } = await open(false)
    await expect(dao.findAll()).rejects.toThrow(/no such table: projects/)

    const reopened = await open(true)
    await reopened.dao.insert(makeProject({ id: 'persisted', name: '持久化' }))
    reopened.raw.close()
    db = new Database(file)
    const dao2 = new ProjectDao(new TestSqliteDatabase(db))
    expect((await dao2.findById('persisted'))?.name).toBe('持久化')
  })
})

describe('ProjectService + 真实 ProjectDao 契约', () => {
  registerProjectRepositoryContract(async () => {
    const { dao } = await open()
    const ports = makeProjectPorts()
    const service = new ProjectService(dao, ports)
    await service.init()
    return {
      service,
      publish: ports.publish,
      now: ports.now,
      restart: async () => {
        const restarted = new ProjectService(dao, ports)
        await restarted.init()
        return restarted
      }
    }
  })

  it('DEL-05 deleteSession 宿主清理挂起时没有 SQL 写锁：独立连接 busy_timeout=0 下 BEGIN IMMEDIATE + 写 sentinel 立即成功，项目行仍可读', async () => {
    const { raw, dao } = await open()
    await dao.insert(makeProject({ id: 'p1', name: 'P1' }))
    raw.prepare('CREATE TABLE sentinel (value TEXT NOT NULL)').run()

    const gate = deferred<void>()
    const ports = makeProjectPorts()
    let members: Array<{ id: string; parentId: string | null }> = [{ id: 's1', parentId: null }]
    ports.sessions.listMembers.mockImplementation(async () => members.map((m) => ({ ...m })))
    ports.sessions.deleteSession.mockImplementation(async (id) => {
      await gate.promise
      members = members.filter((member) => member.id !== id)
    })
    const service = new ProjectService(dao, ports)
    await service.init()

    const deleting = service.delete('p1')
    await vi.waitFor(() =>
      expect(ports.sessions.deleteSession).toHaveBeenCalledWith('s1', { projectId: 'p1' })
    )

    // Independent connection proves the shared service is not holding a SQLite write transaction
    // while host runtime/filesystem cleanup is in progress. busy_timeout=0 means any lock would
    // fail immediately instead of waiting.
    const other = new Database(file)
    try {
      other.pragma('busy_timeout = 0')
      other.exec('BEGIN IMMEDIATE')
      other.prepare('INSERT INTO sentinel (value) VALUES (?)').run('during-cleanup')
      other.exec('COMMIT')
    } finally {
      other.close()
    }
    expect(await dao.findById('p1')).toBeDefined()
    expect(ports.publish).not.toHaveBeenCalled()

    gate.resolve(undefined)
    await deleting
    expect(await dao.findById('p1')).toBeUndefined()
    expect(
      (raw.prepare('SELECT value FROM sentinel').all() as Array<{ value: string }>).map(
        (row) => row.value
      )
    ).toEqual(['during-cleanup'])
    expect(ports.publish).toHaveBeenCalledTimes(1)
  })

  it('DEL-02 真实双连接：清理挂起时独立连接插入新成员 / 移入成员 / 派生 child，释放后按当前列表清理并删项目，无写锁', async () => {
    const { raw, sql, dao } = await open()
    await dao.insert(makeProject({ id: 'p1', name: 'P1' }))
    await dao.insert(makeProject({ id: 'p2', name: 'P2' }))
    raw.prepare('CREATE TABLE sentinel (value TEXT NOT NULL)').run()
    const transcriptDir = join(root, 'sessions')
    await mkdir(transcriptDir, { recursive: true })
    const transcript = (id: string): string => join(transcriptDir, `${id}.jsonl`)
    await writeFile(transcript('s1'), 's1')
    await writeFile(transcript('s2'), 's2')
    await writeFile(transcript('s3'), 's3')
    await writeFile(transcript('s4'), 's4')
    await writeFile(transcript('keep'), 'keep')
    raw
      .prepare('INSERT INTO sessions (id, projectId, parentId) VALUES (?, ?, ?)')
      .run('s1', 'p1', null)
    raw
      .prepare('INSERT INTO sessions (id, projectId, parentId) VALUES (?, ?, ?)')
      .run('s2', 'p2', null)
    raw
      .prepare('INSERT INTO sessions (id, projectId, parentId) VALUES (?, ?, ?)')
      .run('keep', 'p2', null)

    const gate = deferred<void>()
    const ports = makeProjectPorts()
    const calls: Array<{ id: string; scope: { projectId: string } }> = []
    ports.sessions.listMembers.mockImplementation(async (projectId) =>
      (
        raw
          .prepare('SELECT id, parentId FROM sessions WHERE projectId = ? ORDER BY id')
          .all(projectId) as Array<{ id: string; parentId: string | null }>
      ).map((row) => ({
        id: row.id,
        parentId: row.parentId
      }))
    )
    ports.sessions.deleteSession.mockImplementation(async (id, scope) => {
      calls.push({ id, scope })
      if (id === 's1') await gate.promise
      raw.prepare('DELETE FROM sessions WHERE id = ?').run(id)
      await rm(transcript(id), { force: true })
    })
    const service = new ProjectService(dao, ports)
    await service.init()
    let inPublish: boolean | undefined
    ports.publish.mockImplementation(() => {
      inPublish = service.getById('p1') !== undefined
    })

    const deleting = service.delete('p1')
    await vi.waitFor(() => expect(calls).toEqual([{ id: 's1', scope: { projectId: 'p1' } }]))
    expect(ports.publish).not.toHaveBeenCalled()

    // 独立连接：清理挂起期间不持写锁；插入新成员 s3、派生 s1 的 child s4、把 p2 的 s2 移入 p1
    const other = new Database(file)
    try {
      other.pragma('busy_timeout = 0')
      other.exec('BEGIN IMMEDIATE')
      other.prepare('INSERT INTO sentinel (value) VALUES (?)').run('during-cleanup')
      other
        .prepare('INSERT INTO sessions (id, projectId, parentId) VALUES (?, ?, ?)')
        .run('s3', 'p1', null)
      other
        .prepare('INSERT INTO sessions (id, projectId, parentId) VALUES (?, ?, ?)')
        .run('s4', 'p1', 's1')
      other.prepare('UPDATE sessions SET projectId = ? WHERE id = ?').run('p1', 's2')
      other.exec('COMMIT')
    } finally {
      other.close()
    }
    expect(await dao.findById('p1')).toBeDefined()
    expect(await dao.findById('p2')).toBeDefined()

    gate.resolve(undefined)
    await deleting

    expect(calls.map((call) => call.id).sort()).toEqual(['s1', 's2', 's3', 's4'])
    expect(calls.every((call) => call.scope.projectId === 'p1')).toBe(true)
    expect(await dao.findById('p1')).toBeUndefined()
    expect(await dao.findById('p2')).toBeDefined()
    expect(
      (raw.prepare('SELECT id FROM sessions ORDER BY id').all() as Array<{ id: string }>).map(
        (row) => row.id
      )
    ).toEqual(['keep'])
    expect(existsSync(transcript('s1'))).toBe(false)
    expect(existsSync(transcript('s2'))).toBe(false)
    expect(existsSync(transcript('s3'))).toBe(false)
    expect(existsSync(transcript('s4'))).toBe(false)
    expect(existsSync(transcript('keep'))).toBe(true)
    expect(
      (raw.prepare('SELECT value FROM sentinel').all() as Array<{ value: string }>).map(
        (row) => row.value
      )
    ).toEqual(['during-cleanup'])
    expect(ports.publish).toHaveBeenCalledTimes(1)
    expect(inPublish).toBe(false)
    expect(
      sql.statements.filter((statement) => /DELETE\s+FROM\s+sessions/i.test(statement))
    ).toEqual([])
  })

  it('DEL-02e 迟到成员清理失败：项目保留、迟到成员行与转写完整可重试，0 事件；重试成功后恰 1 次事件', async () => {
    const { raw, dao } = await open()
    await dao.insert(makeProject({ id: 'p1', name: 'P1' }))
    const transcriptDir = join(root, 'sessions')
    await mkdir(transcriptDir, { recursive: true })
    const transcript = (id: string): string => join(transcriptDir, `${id}.jsonl`)
    await writeFile(transcript('s1'), 's1')
    await writeFile(transcript('late'), 'late')
    raw
      .prepare('INSERT INTO sessions (id, projectId, parentId) VALUES (?, ?, ?)')
      .run('s1', 'p1', null)
    const gate = deferred<void>()
    const ports = makeProjectPorts()
    ports.sessions.listMembers.mockImplementation(async (projectId) =>
      (
        raw
          .prepare('SELECT id, parentId FROM sessions WHERE projectId = ? ORDER BY id')
          .all(projectId) as Array<{ id: string; parentId: string | null }>
      ).map((row) => ({
        id: row.id,
        parentId: row.parentId
      }))
    )
    let failLate = true
    ports.sessions.deleteSession.mockImplementation(async (id, scope) => {
      expect(scope).toEqual({ projectId: 'p1' })
      if (id === 's1') await gate.promise
      if (id === 'late' && failLate) {
        failLate = false
        throw new Error('late cleanup failed')
      }
      raw.prepare('DELETE FROM sessions WHERE id = ?').run(id)
      await rm(transcript(id), { force: true })
    })
    const service = new ProjectService(dao, ports)
    await service.init()
    const deleting = service.delete('p1')
    await vi.waitFor(() => expect(ports.sessions.deleteSession).toHaveBeenCalledTimes(1))
    const other = new Database(file)
    try {
      other
        .prepare('INSERT INTO sessions (id, projectId, parentId) VALUES (?, ?, ?)')
        .run('late', 'p1', null)
    } finally {
      other.close()
    }
    gate.resolve(undefined)
    await expect(deleting).rejects.toThrow('late cleanup failed')
    expect(await dao.findById('p1')).toBeDefined()
    expect(
      (raw.prepare('SELECT id FROM sessions ORDER BY id').all() as Array<{ id: string }>).map(
        (row) => row.id
      )
    ).toEqual(['late'])
    expect(existsSync(transcript('late'))).toBe(true)
    expect(ports.publish).not.toHaveBeenCalled()

    await service.delete('p1')
    expect(await dao.findById('p1')).toBeUndefined()
    expect(raw.prepare('SELECT id FROM sessions').all() as Array<{ id: string }>).toEqual([])
    expect(existsSync(transcript('late'))).toBe(false)
    expect(ports.publish).toHaveBeenCalledTimes(1)
  })

  it('SET-05 真实 SQLite updateMany 第 2 条被触发器拒绝：整批回滚、快照旧、0 事件；重试成功恰 1 次事件', async () => {
    const { raw, dao } = await open()
    const ports = makeProjectPorts()
    const service = new ProjectService(dao, ports)
    await service.init()
    await dao.insert(makeProject({ id: 'a', name: 'A', updatedAt: 10 }))
    await dao.insert(makeProject({ id: 'b', name: 'B', updatedAt: 10 }))
    await service.init()
    ports.publish.mockClear()
    raw.exec(`CREATE TRIGGER block_project_update BEFORE UPDATE ON projects
      WHEN NEW.id = 'b'
      BEGIN SELECT RAISE(ABORT, 'update blocked'); END`)

    await expect(
      service.updateMany([
        { id: 'a', params: { name: 'A2' } },
        { id: 'b', params: { name: 'B2' } }
      ])
    ).rejects.toThrow(/update blocked/)
    expect(ports.publish).not.toHaveBeenCalled()
    expect((await dao.findById('a'))?.name).toBe('A')
    expect((await dao.findById('b'))?.name).toBe('B')
    expect(service.getById('a')?.name).toBe('A')
    expect(service.getById('b')?.name).toBe('B')

    raw.exec('DROP TRIGGER block_project_update')
    const snapshots: string[] = []
    ports.publish.mockImplementation(() => {
      snapshots.push(`${service.getById('a')?.name}/${service.getById('b')?.name}`)
    })
    await service.updateMany([
      { id: 'a', params: { name: 'A2' } },
      { id: 'b', params: { name: 'B2' } }
    ])
    expect(ports.publish).toHaveBeenCalledTimes(1)
    expect(snapshots).toEqual(['A2/B2'])
    expect((await dao.findById('a'))?.name).toBe('A2')
    expect((await dao.findById('b'))?.name).toBe('B2')
  })

  it('DEL-04 真实 SQLite 项目存储删除失败（触发器）：项目保留、0 事件、可重试且恰 1 次成功事件', async () => {
    const { raw, dao } = await open()
    await dao.insert(makeProject({ id: 'p1', name: 'P1' }))
    const ports = makeProjectPorts()
    const service = new ProjectService(dao, ports)
    await service.init()
    ports.publish.mockClear()
    raw.exec(`CREATE TRIGGER block_project_delete BEFORE DELETE ON projects
      WHEN OLD.id = 'p1'
      BEGIN SELECT RAISE(ABORT, 'delete blocked'); END`)

    await expect(service.delete('p1')).rejects.toThrow(/delete blocked/)
    expect(await dao.findById('p1')).toBeDefined()
    expect(service.getById('p1')).toBeDefined()
    expect(ports.publish).not.toHaveBeenCalled()

    raw.exec('DROP TRIGGER block_project_delete')
    await service.delete('p1')
    expect(await dao.findById('p1')).toBeUndefined()
    expect(ports.publish).toHaveBeenCalledTimes(1)
  })

  it('ADM-SQL-01 最终提交边界出现迟到成员：DAO 拒绝、项目与迟到行/转写保留、0 事件；清理后重试恰 1 次事件', async () => {
    const { raw, sql, dao } = await open()
    await dao.insert(makeProject({ id: 'p1', name: 'P1', path: '/work/p1' }))
    await dao.insert(makeProject({ id: 'p2', name: 'P2', path: '/work/p2' }))
    raw
      .prepare('INSERT INTO sessions (id, projectId, parentId) VALUES (?, ?, ?)')
      .run('s1', 'p1', null)
    raw
      .prepare('INSERT INTO sessions (id, projectId, parentId) VALUES (?, ?, ?)')
      .run('s2', 'p2', null)
    const transcriptDir = join(root, 'sessions')
    await mkdir(transcriptDir, { recursive: true })
    const transcript = (id: string): string => join(transcriptDir, `${id}.jsonl`)
    await writeFile(transcript('s1'), 's1')
    await writeFile(transcript('late'), 'late')

    const deleteStarted = deferred<void>()
    const gate = deferred<void>()
    let gated = false
    const repository: ProjectRepository = {
      findAll: () => dao.findAll(),
      findById: (id) => dao.findById(id),
      findByPath: (path) => dao.findByPath(path),
      insert: (project) => dao.insert(project),
      update: (id, fields, updatedAt) => dao.update(id, fields, updatedAt),
      updateMany: (updates) => dao.updateMany(updates),
      deleteById: async (id) => {
        if (!gated) {
          gated = true
          deleteStarted.resolve()
          await gate.promise
        }
        return await dao.deleteById(id)
      }
    }
    const ports = makeProjectPorts()
    const calls: Array<{ id: string; scope: { projectId: string } }> = []
    ports.sessions.listMembers.mockImplementation(async (projectId) =>
      (
        raw
          .prepare('SELECT id, parentId FROM sessions WHERE projectId = ? ORDER BY id')
          .all(projectId) as Array<{ id: string; parentId: string | null }>
      ).map((row) => ({ id: row.id, parentId: row.parentId }))
    )
    ports.sessions.deleteSession.mockImplementation(async (id, scope) => {
      calls.push({ id, scope })
      raw.prepare('DELETE FROM sessions WHERE id = ?').run(id)
      await rm(transcript(id), { force: true })
    })
    const service = new ProjectService(repository, ports)
    await service.init()

    const deleting = service.delete('p1')
    await deleteStarted.promise
    // 已通过最终 listMembers，停在 repository.deleteById 前
    expect(calls).toEqual([{ id: 's1', scope: { projectId: 'p1' } }])
    expect(existsSync(transcript('s1'))).toBe(false)
    expect(ports.publish).not.toHaveBeenCalled()
    expect(() => service.admitMembership(['p1'])).toThrow(ProjectMembershipBlockedError)
    const unrelated = service.admitMembership(['p2', null])
    unrelated()

    // 独立连接插入迟到成员与转写（绕过准入的外部写）
    const other = new Database(file)
    try {
      other.pragma('busy_timeout = 0')
      other
        .prepare('INSERT INTO sessions (id, projectId, parentId) VALUES (?, ?, ?)')
        .run('late', 'p1', null)
      await writeFile(transcript('late'), 'late')
    } finally {
      other.close()
    }

    gate.resolve(undefined)
    await expect(deleting).rejects.toBeInstanceOf(ProjectHasMembersError)
    expect(ports.publish).not.toHaveBeenCalled()
    expect(await dao.findById('p1')).toBeDefined()
    expect(await dao.findById('p2')).toBeDefined()
    expect(
      raw.prepare('SELECT id, projectId FROM sessions ORDER BY id').all() as Array<{
        id: string
        projectId: string | null
      }>
    ).toEqual([
      { id: 'late', projectId: 'p1' },
      { id: 's2', projectId: 'p2' }
    ])
    expect(existsSync(transcript('late'))).toBe(true)
    expect(
      sql.statements.filter((statement) => /DELETE\s+FROM\s+sessions/i.test(statement))
    ).toEqual([])

    // 重新 init 无半删
    const reloaded = new ProjectService(dao, ports)
    await reloaded.init()
    expect(reloaded.getById('p1')?.id).toBe('p1')
    expect(await dao.findById('p1')).toBeDefined()
    expect(
      (
        raw.prepare('SELECT id FROM sessions WHERE projectId = ?').all('p1') as Array<{
          id: string
        }>
      ).map((row) => row.id)
    ).toEqual(['late'])

    // 重试：重新列出并经生命周期清理迟到成员，然后删项目，恰 1 次成功事件
    calls.length = 0
    ports.publish.mockClear()
    await service.delete('p1')
    expect(calls).toEqual([{ id: 'late', scope: { projectId: 'p1' } }])
    expect(ports.publish).toHaveBeenCalledTimes(1)
    expect(await dao.findById('p1')).toBeUndefined()
    expect(await dao.findById('p2')).toBeDefined()
    expect(raw.prepare('SELECT id FROM sessions ORDER BY id').all()).toEqual([{ id: 's2' }])
    expect(existsSync(transcript('late'))).toBe(false)
    expect(
      sql.statements.filter((statement) => /DELETE\s+FROM\s+sessions/i.test(statement))
    ).toEqual([])

    const finalReload = new ProjectService(dao, ports)
    await finalReload.init()
    expect(finalReload.getById('p1')).toBeUndefined()
    expect(finalReload.getById('p2')?.id).toBe('p2')
    expect(
      (
        raw.prepare('SELECT id FROM sessions WHERE projectId = ?').all('p1') as Array<{
          id: string
        }>
      ).length
    ).toBe(0)
  })

  it('SNAP-04 真实 SQLite：宿主快照写挂起期间公开快照仍是旧路径、0 事件；成功后才公开新路径且恰 1 次事件', async () => {
    const { raw, dao } = await open()
    await dao.insert(makeProject({ id: 'p1', name: 'P1', path: '/old' }))
    const ports = makeProjectPorts()
    const started = deferred<void>()
    const gate = deferred<void>()
    ports.updateBotWorkingDirectory.mockImplementation(async () => {
      started.resolve()
      await gate.promise
    })
    const service = new ProjectService(dao, ports)
    await service.init()
    ports.publish.mockClear()
    const publishedPaths: Array<string | undefined> = []
    ports.publish.mockImplementation(() => {
      publishedPaths.push(service.getById('p1')?.path)
    })

    const updating = service.update('p1', { path: '/new' })
    await started.promise
    // 项目 SQL 行已提交新路径
    expect(await dao.findById('p1')).toMatchObject({ path: '/new' })
    // 公开快照保持旧路径
    expect(await pending(updating)).toEqual({ settled: false })
    expect(service.getById('p1')?.path).toBe('/old')
    expect(service.list().find((project) => project.id === 'p1')?.path).toBe('/old')
    expect(service.pick('p1', ['path'])).toEqual({ path: '/old' })
    expect(service.findAll().find((project) => project.id === 'p1')?.path).toBe('/old')
    expect(service.findAllActive().find((project) => project.id === 'p1')?.path).toBe('/old')
    expect(ports.publish).not.toHaveBeenCalled()

    gate.resolve(undefined)
    await expect(updating).resolves.toMatchObject({
      success: true,
      changed: true,
      project: { id: 'p1', path: '/new' }
    })
    expect(service.getById('p1')?.path).toBe('/new')
    expect(await dao.findById('p1')).toMatchObject({ path: '/new' })
    expect(ports.publish).toHaveBeenCalledTimes(1)
    expect(publishedPaths).toEqual(['/new'])
    expect(raw.prepare('SELECT path FROM projects WHERE id = ?').get('p1')).toEqual({
      path: '/new'
    })
  })

  it('SNAP-01 真实 SQLite 路径更新触发器失败：不写 bot 快照、0 事件；删除后快照仍是已提交旧路径', async () => {
    const { raw, dao } = await open()
    await dao.insert(makeProject({ id: 'p1', name: 'P1', path: '/old', updatedAt: 10 }))
    const ports = makeProjectPorts()
    const snapshots = new Map([
      ['B', '/old'],
      ['C', '/old']
    ])
    ports.updateBotWorkingDirectory.mockImplementation(async (_projectId, path) => {
      snapshots.set('B', path)
      snapshots.set('C', path)
    })
    const service = new ProjectService(dao, ports)
    await service.init()
    ports.publish.mockClear()
    raw.exec(`CREATE TRIGGER block_path_update BEFORE UPDATE ON projects
      WHEN OLD.id = 'p1' AND NEW.path = '/new'
      BEGIN SELECT RAISE(ABORT, 'path blocked'); END`)

    await expect(service.update('p1', { path: '/new' })).rejects.toThrow(/path blocked/)
    expect(await dao.findById('p1')).toMatchObject({ path: '/old', updatedAt: 10 })
    expect(service.getById('p1')).toMatchObject({ path: '/old', updatedAt: 10 })
    expect(ports.updateBotWorkingDirectory).not.toHaveBeenCalled()
    expect([...snapshots.values()]).toEqual(['/old', '/old'])
    expect(ports.publish).not.toHaveBeenCalled()

    raw.exec('DROP TRIGGER block_path_update')
    await service.delete('p1')
    expect(await dao.findById('p1')).toBeUndefined()
    expect(ports.updateBotWorkingDirectory).toHaveBeenLastCalledWith('p1', '/old')
    expect([...snapshots.values()]).toEqual(['/old', '/old'])
    expect(ports.publish).toHaveBeenCalledTimes(1)
  })
})
