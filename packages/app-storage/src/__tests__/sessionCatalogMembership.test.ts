import Database from 'better-sqlite3'
import type { SqliteDatabase, SqliteExecutor, SqliteValue } from '@earendil-works/chord/sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { KNOWLEDGE_PROJECT_ID } from '@shuvix/chat-protocol/knowledge'
import {
  ProjectDao,
  ProjectMembershipBlockedError,
  ProjectService,
  SessionCatalogDao,
  SessionCatalogService,
  SessionProjectConflictError,
  SessionProjectMembershipNotAllowedError,
  type SessionSettings
} from '../index'
import { makeProjectPorts } from './projectTestSupport'

type MembershipAdmit = (
  targets: ReadonlyArray<string | null | undefined>,
  options?: {
    sources?: ReadonlyArray<string | null | undefined>
    trustedVirtualCarriers?: ReadonlyArray<string | null | undefined>
  }
) => () => void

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
let sql: TestSqliteDatabase
let dao: SessionCatalogDao
let projectDao: ProjectDao
let projectService: ProjectService
let ports: ReturnType<typeof makeProjectPorts>
let clock: { now: number }
let onChanged: ReturnType<typeof vi.fn<() => void>>
let admitSpy: ReturnType<typeof vi.fn<MembershipAdmit>>
let realAdmit: MembershipAdmit
let service: SessionCatalogService

async function insertProjectRow(id: string): Promise<void> {
  raw
    .prepare(
      'INSERT INTO projects (id, name, path, systemPrompt, settings, archivedAt, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, 0, 1, 1)'
    )
    .run(id, id, `/work/${id}`, '', '{}')
  await projectService.init()
}

function insertRawSession(
  id: string,
  over: {
    projectId?: string | null
    parentId?: string | null
    settings?: SessionSettings | string
    updatedAt?: number
    lastActiveAt?: number
    createdAt?: number
  } = {}
): void {
  raw
    .prepare(
      `INSERT INTO sessions (id, title, projectId, parentId, storageKind, settings, createdAt, updatedAt, lastActiveAt)
       VALUES (?, ?, ?, ?, 'durable-sqlite-1', ?, ?, ?, ?)`
    )
    .run(
      id,
      id,
      over.projectId ?? null,
      over.parentId ?? null,
      typeof over.settings === 'string' ? over.settings : JSON.stringify(over.settings ?? {}),
      over.createdAt ?? 1,
      over.updatedAt ?? 2,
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

async function initServices(): Promise<void> {
  projectService = new ProjectService(projectDao, ports)
  await projectService.init()
  realAdmit = projectService.admitMembership.bind(projectService)
  admitSpy = vi.fn<MembershipAdmit>((targets, options) => realAdmit(targets, options))
  service = new SessionCatalogService(dao, {
    now: () => clock.now,
    onChanged,
    membership: { admitMembership: admitSpy }
  })
}

beforeEach(async () => {
  raw = new Database(':memory:')
  raw.exec(SCHEMA)
  sql = new TestSqliteDatabase(raw)
  dao = new SessionCatalogDao(sql)
  projectDao = new ProjectDao(sql)
  ports = makeProjectPorts()
  ports.sessions.listMembers.mockImplementation(async (projectId) =>
    (
      raw
        .prepare('SELECT id, parentId FROM sessions WHERE projectId = ? ORDER BY id')
        .all(projectId) as Array<{
        id: string
        parentId: string | null
      }>
    ).map((row) => ({ id: row.id, parentId: row.parentId }))
  )
  ports.sessions.deleteSession.mockImplementation(async (id) => {
    raw.prepare('DELETE FROM sessions WHERE id = ?').run(id)
  })
  clock = { now: 1_000 }
  onChanged = vi.fn()
  await initServices()
})

afterEach(() => {
  vi.restoreAllMocks()
  if (raw.open) raw.close()
})

describe('MEM-01 bot / workProject sessions cannot become project members', () => {
  it('DAO 与真实 ProjectService 场景下 changeProject / updateProjectId 返回 false 且行/updatedAt/事件不变', async () => {
    await insertProjectRow('p1')
    insertRawSession('bot', { settings: { bot: 'scout' }, updatedAt: 20 })
    insertRawSession('ref', { settings: { workProject: 'p1' }, updatedAt: 20 })
    const admitCallsBefore = admitSpy.mock.calls.length

    await expect(dao.updateProjectId('bot', 'p1', 500)).resolves.toBe(false)
    await expect(dao.updateProjectId('ref', 'p1', 500)).resolves.toBe(false)
    expect(rowOf('bot')).toMatchObject({ projectId: null, updatedAt: 20 })
    expect(rowOf('ref')).toMatchObject({ projectId: null, updatedAt: 20 })

    await expect(service.changeProject('bot', 'p1')).resolves.toBe(false)
    await expect(service.changeProject('ref', 'p1')).resolves.toBe(false)
    expect(rowOf('bot')).toMatchObject({ projectId: null, updatedAt: 20 })
    expect(rowOf('ref')).toMatchObject({ projectId: null, updatedAt: 20 })
    expect(onChanged).not.toHaveBeenCalled()
    expect(admitSpy.mock.calls.length).toBe(admitCallsBefore)

    // 即使当前行是 legacy 成员（projectId 指向真实项目），也不允许再改归属
    insertRawSession('bot-member', {
      projectId: 'p1',
      settings: { bot: 'scout' },
      updatedAt: 20
    })
    await expect(dao.updateProjectId('bot-member', null, 600)).resolves.toBe(false)
    await expect(service.changeProject('bot-member', null)).resolves.toBe(false)
    expect(rowOf('bot-member')).toMatchObject({ projectId: 'p1', updatedAt: 20 })
    expect(onChanged).not.toHaveBeenCalled()
  })

  it('树移动对含 bot/ref 行的树整棵拒绝：SessionProjectMembershipNotAllowedError、无部分行/无事件/无准入调用', async () => {
    await insertProjectRow('p1')
    await insertProjectRow('p2')
    insertRawSession('root', { projectId: 'p1', updatedAt: 20 })
    insertRawSession('child', { parentId: 'root', settings: { bot: 'scout' }, updatedAt: 20 })
    insertRawSession('ref-root', {
      projectId: 'p1',
      settings: { workProject: 'p1' },
      updatedAt: 20
    })

    const admitCallsBefore = admitSpy.mock.calls.length
    await expect(
      service.moveProjectRows(
        [
          { id: 'root', expectedProjectId: 'p1', settingsPatch: { notebookPath: 'n.md' } },
          { id: 'child', expectedProjectId: null }
        ],
        'p2'
      )
    ).rejects.toBeInstanceOf(SessionProjectMembershipNotAllowedError)
    expect(rowOf('root')).toMatchObject({ projectId: 'p1', updatedAt: 20 })
    expect(settingsOf('root')).toEqual({})
    expect(rowOf('child')).toMatchObject({ projectId: null, updatedAt: 20 })
    expect(onChanged).not.toHaveBeenCalled()
    expect(admitSpy.mock.calls.length).toBe(admitCallsBefore)

    await expect(
      service.moveProjectRows([{ id: 'ref-root', expectedProjectId: 'p1' }], 'p2')
    ).rejects.toBeInstanceOf(SessionProjectMembershipNotAllowedError)
    expect(rowOf('ref-root')).toMatchObject({ projectId: 'p1', updatedAt: 20 })

    // DAO 直接树移动：先改普通根再遇到 bot 子行 -> 整树回滚
    await expect(
      dao.moveProjectRows(
        [
          { id: 'root', expectedProjectId: 'p1' },
          { id: 'child', expectedProjectId: null }
        ],
        'p2',
        700
      )
    ).rejects.toBeInstanceOf(SessionProjectMembershipNotAllowedError)
    expect(rowOf('root')).toMatchObject({ projectId: 'p1', updatedAt: 20 })
    expect(rowOf('child')).toMatchObject({ projectId: null, updatedAt: 20 })
  })

  it('共享 createSession：带 bot/workProject 且非空 projectId 拒绝且不落行；projectId null 的 bot/ref 允许', async () => {
    await insertProjectRow('p1')
    const admitCallsBefore = admitSpy.mock.calls.length
    for (const [id, settings] of [
      ['bot-proj', { bot: 'scout' }],
      ['ref-proj', { workProject: 'p1' }]
    ] as const) {
      await expect(
        service.createSession({
          id,
          defaultTitle: id,
          projectId: 'p1',
          settings: settings as SessionSettings
        })
      ).rejects.toBeInstanceOf(SessionProjectMembershipNotAllowedError)
      expect(rowOf(id)).toBeUndefined()
    }
    expect(onChanged).not.toHaveBeenCalled()
    expect(admitSpy.mock.calls.length).toBe(admitCallsBefore)

    const bot = await service.createSession({
      id: 'bot-temp',
      defaultTitle: 'Bot',
      projectId: null,
      settings: { bot: 'scout' }
    })
    expect(bot.projectId).toBeNull()
    const ref = await service.createSession({
      id: 'ref-temp',
      defaultTitle: 'Ref',
      settings: { workProject: 'p1' }
    })
    expect(ref.projectId).toBeNull()
    expect(onChanged).toHaveBeenCalledTimes(2)
  })
})

describe('MEM-02 legal regular session moves / trusted hidden / legacy orphan / deleted project', () => {
  it('普通会话：null 与真实项目可移（仅 bump updatedAt）；缺失项目拒绝；expected 不符拒绝保留后来归属', async () => {
    await insertProjectRow('p1')
    await insertProjectRow('p2')
    insertRawSession('s', { projectId: null, updatedAt: 20, lastActiveAt: 30 })

    clock.now = 500
    await expect(service.changeProject('s', 'p1')).resolves.toBe(true)
    expect(rowOf('s')).toMatchObject({ projectId: 'p1', updatedAt: 500, lastActiveAt: 30 })
    await expect(service.changeProject('s', null)).resolves.toBe(true)
    expect(rowOf('s')).toMatchObject({ projectId: null, updatedAt: 500, lastActiveAt: 30 })
    await expect(service.changeProject('s', 'p2')).resolves.toBe(true)
    expect(onChanged).toHaveBeenCalledTimes(3)

    // 缺失项目：service 准入拒绝/DAO 条件 SQL false，行保留
    onChanged.mockClear()
    await expect(service.changeProject('s', 'missing')).rejects.toBeInstanceOf(
      ProjectMembershipBlockedError
    )
    expect(await dao.updateProjectId('s', 'missing', 600)).toBe(false)
    expect(rowOf('s')).toMatchObject({ projectId: 'p2', updatedAt: 500 })
    expect(onChanged).not.toHaveBeenCalled()

    // expected 来源不符：冲突、保留后来归属（p2）
    await expect(
      service.changeProject('s', null, { expectedProjectId: 'p1' })
    ).rejects.toBeInstanceOf(SessionProjectConflictError)
    expect(await dao.updateProjectId('s', null, 700, { expectedProjectId: 'p1' })).toBe(false)
    expect(rowOf('s')).toMatchObject({ projectId: 'p2', updatedAt: 500 })
    expect(onChanged).not.toHaveBeenCalled()
  })

  it('trusted hidden 仅精确已知 hidden 且显式 trusted 允许；legacy 孤儿可迁出到 null/真实项目', async () => {
    await insertProjectRow('p2')
    insertRawSession('s', { projectId: null })
    insertRawSession('orphan-null', { projectId: 'gone' })
    insertRawSession('orphan-p2', { projectId: 'gone' })

    await expect(service.changeProject('s', KNOWLEDGE_PROJECT_ID)).rejects.toBeInstanceOf(
      ProjectMembershipBlockedError
    )
    expect(await dao.updateProjectId('s', KNOWLEDGE_PROJECT_ID, 100)).toBe(false)
    await expect(
      service.changeProject('s', '__bots', { trustedVirtualCarriers: ['__bots'] })
    ).rejects.toBeInstanceOf(ProjectMembershipBlockedError)
    expect(
      await dao.updateProjectId('s', '__bots', 100, { trustedVirtualCarrierId: '__bots' })
    ).toBe(false)

    expect(
      await service.changeProject('s', KNOWLEDGE_PROJECT_ID, {
        trustedVirtualCarriers: [KNOWLEDGE_PROJECT_ID]
      })
    ).toBe(true)
    expect(rowOf('s')).toMatchObject({ projectId: KNOWLEDGE_PROJECT_ID })
    expect(onChanged).toHaveBeenCalledTimes(1)

    // legacy 孤儿：来源不存在不是阻断因素，迁出 null / 真实 p2 成功
    await expect(service.changeProject('orphan-null', null)).resolves.toBe(true)
    expect(rowOf('orphan-null')).toMatchObject({ projectId: null })
    await expect(service.changeProject('orphan-p2', 'p2')).resolves.toBe(true)
    expect(rowOf('orphan-p2')).toMatchObject({ projectId: 'p2' })
  })

  it('项目删除提交后旧快照移动失败无孤儿；DA0 条件 SQL 同样拒绝', async () => {
    await insertProjectRow('p1')
    insertRawSession('s', { projectId: null })
    // 先建一个持有旧快照的 ProjectService
    const stale = new ProjectService(projectDao, makeProjectPorts())
    await stale.init()
    await projectService.delete('p1')
    expect(raw.prepare('SELECT id FROM projects WHERE id = ?').get('p1')).toBeUndefined()

    const staleCatalog = new SessionCatalogService(dao, {
      now: () => 2_000,
      onChanged,
      membership: { admitMembership: stale.admitMembership.bind(stale) }
    })
    // stale 准入仍认为 p1 存在（旧快照），但条件 SQL 拒绝更新 -> false，无孤儿
    await expect(staleCatalog.changeProject('s', 'p1')).resolves.toBe(false)
    expect(rowOf('s')).toMatchObject({ projectId: null })
    await expect(dao.updateProjectId('s', 'p1', 2_000)).resolves.toBe(false)
    expect(raw.prepare('SELECT id FROM sessions WHERE projectId = ?').all('p1')).toEqual([])
    expect(onChanged).not.toHaveBeenCalled()
  })
})

describe('MEM-03 bot workProject reference survives project deletion', () => {
  it('ProjectService.delete 只按成员 projectId 清理，不碰 bot 引用行；bot 存活且引用/快照保留', async () => {
    await insertProjectRow('p1')
    insertRawSession('member', { projectId: 'p1', settings: { enabledTools: [] } })
    insertRawSession('bot', {
      projectId: null,
      settings: {
        bot: 'scout',
        workProject: 'p1',
        workingDirectory: '/work/p1'
      }
    })

    await projectService.delete('p1')
    expect(raw.prepare('SELECT id FROM projects WHERE id = ?').get('p1')).toBeUndefined()
    expect(rowOf('member')).toBeUndefined()
    expect(rowOf('bot')).toMatchObject({ projectId: null })
    expect(settingsOf('bot')).toEqual({
      bot: 'scout',
      workProject: 'p1',
      workingDirectory: '/work/p1'
    })
    expect(ports.publish).toHaveBeenCalledTimes(1)
    // bot 行仍不能变成项目成员
    await insertProjectRow('p2')
    expect(await service.changeProject('bot', 'p2')).toBe(false)
    expect(await dao.updateProjectId('bot', 'p2', 300)).toBe(false)
    expect(rowOf('bot')).toMatchObject({ projectId: null })
  })
})
