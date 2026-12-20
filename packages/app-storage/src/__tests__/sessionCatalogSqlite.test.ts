import Database from 'better-sqlite3'
import type { SqliteDatabase, SqliteExecutor, SqliteValue } from '@earendil-works/chord/sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { KNOWLEDGE_PROJECT_ID } from '@shuvix/chat-protocol/knowledge'
import { HARNESS_V3_JSONL } from '@shuvix/chat-protocol/sessionStorageKind'
import {
  ProjectMembershipBlockedError,
  SessionCatalogDao,
  SessionCatalogService,
  SessionProjectConflictError,
  decodeSessionRow,
  encodeSessionRow,
  pendingDeletionFromPlan,
  pendingDeletionsForProject,
  planSessionDeletion,
  prepareNewSession,
  type PendingSessionDeletion,
  type Session,
  type SessionCatalogPorts,
  type SessionDeletionFence,
  type SessionSettings
} from '../index'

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

let raw: Database.Database
let sql: TestSqliteDatabase
let dao: SessionCatalogDao

function insertProject(id: string): void {
  raw
    .prepare(
      'INSERT INTO projects (id, name, path, systemPrompt, settings, archivedAt, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, 0, 1, 1)'
    )
    .run(id, id, `/work/${id}`, '', '{}')
}

function insertRaw(
  id: string,
  over: {
    projectId?: string | null
    parentId?: string | null
    storageKind?: string
    settings?: string
    createdAt?: number
    updatedAt?: number
    lastActiveAt?: number
    title?: string
  } = {}
): void {
  raw
    .prepare(
      `INSERT INTO sessions (id, title, projectId, parentId, storageKind, settings, createdAt, updatedAt, lastActiveAt)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      id,
      over.title ?? `title ${id}`,
      over.projectId ?? null,
      over.parentId ?? null,
      over.storageKind ?? HARNESS_V3_JSONL,
      over.settings ?? '{}',
      over.createdAt ?? 100,
      over.updatedAt ?? 200,
      over.lastActiveAt ?? 300
    )
}

function makeSession(id: string, over: Partial<Session> = {}): Session {
  return prepareNewSession({
    id,
    defaultTitle: `title ${id}`,
    now: 500,
    ...over
  })
}

function makeService(portOverrides: Partial<SessionCatalogPorts> = {}): {
  service: SessionCatalogService
  clock: { now: number }
  onChanged: ReturnType<typeof vi.fn>
} {
  const clock = { now: 1_000 }
  const onChanged = vi.fn()
  const service = new SessionCatalogService(dao, {
    now: () => clock.now,
    onChanged,
    ...portOverrides
  })
  return { service, clock, onChanged }
}

type AdmitFn = (
  targets: ReadonlyArray<string | null | undefined>,
  options?: { trustedVirtualCarriers?: ReadonlyArray<string | null | undefined> }
) => () => void

function membershipSpy(allow: (id: string, trusted: string[]) => boolean = () => true): {
  admitMembership: ReturnType<typeof vi.fn<AdmitFn>>
  releases: Array<ReturnType<typeof vi.fn>>
  calls: Array<{ targets: unknown; options: unknown }>
} {
  const releases: Array<ReturnType<typeof vi.fn>> = []
  const calls: Array<{ targets: unknown; options: unknown }> = []
  const admitMembership = vi.fn<AdmitFn>((targets, options) => {
    calls.push({ targets, options })
    for (const target of targets) {
      if (typeof target !== 'string') continue
      const trusted = (options?.trustedVirtualCarriers ?? []).filter(
        (id): id is string => typeof id === 'string'
      )
      if (!allow(target, trusted)) throw new ProjectMembershipBlockedError(target)
    }
    const release = vi.fn()
    releases.push(release)
    return release
  })
  return { admitMembership, releases, calls }
}

beforeEach(() => {
  raw = new Database(':memory:')
  raw.exec(SCHEMA)
  sql = new TestSqliteDatabase(raw)
  dao = new SessionCatalogDao(sql)
})

afterEach(() => {
  if (raw.open) raw.close()
})

describe('SESS-SQL-01 row codec / queries / pick / settings / bad JSON / unknown storageKind', () => {
  it('行编解码往返、查询排序、pick/pickSettings、坏 JSON 与未知 storageKind 原样', async () => {
    const encoded = encodeSessionRow({
      id: 'enc',
      title: 'Encoded',
      projectId: null,
      parentId: null,
      storageKind: 'future-kind-9',
      settings: { enabledTools: ['mcp:a'], triggerRun: true },
      createdAt: 1,
      updatedAt: 2,
      lastActiveAt: 3
    })
    expect(encoded).toMatchObject({
      id: 'enc',
      projectId: null,
      parentId: null,
      storageKind: 'future-kind-9',
      createdAt: 1,
      updatedAt: 2,
      lastActiveAt: 3
    })
    expect(decodeSessionRow(encoded)).toMatchObject({
      storageKind: 'future-kind-9',
      settings: { enabledTools: ['mcp:a'], triggerRun: true }
    })

    insertProject('p1')
    await dao.insert({
      ...makeSession('a', {
        projectId: 'p1',
        title: 'A',
        settings: { workingDirectory: '/w', tempDirOwner: 'o1', notebookPath: 'n/a.md' }
      }),
      storageKind: HARNESS_V3_JSONL,
      lastActiveAt: 10,
      createdAt: 1
    })
    await dao.insert({
      ...makeSession('b', {
        projectId: 'p1',
        parentId: 'a',
        title: 'B',
        settings: { notebookPath: 'n/b.md' }
      }),
      storageKind: HARNESS_V3_JSONL,
      lastActiveAt: 30,
      createdAt: 5
    })
    await dao.insert({
      ...makeSession('c', {
        parentId: 'a',
        title: 'C',
        settings: { chromeTab: { installId: 'i', runId: 'r', tabId: 1 } }
      }),
      storageKind: HARNESS_V3_JSONL,
      lastActiveAt: 20,
      createdAt: 3
    })
    insertRaw('bad', {
      projectId: 'p1',
      settings: '{bad',
      lastActiveAt: 40,
      createdAt: 0
    })
    insertRaw('unknown', {
      projectId: 'p1',
      storageKind: 'durable-sqlite-9',
      settings: JSON.stringify({ notebookPath: 'x.md' }),
      lastActiveAt: 50
    })

    // 排序与查询
    expect((await dao.findAll()).map((row) => row.id)).toEqual(['unknown', 'bad', 'b', 'c', 'a'])
    expect((await dao.findByProjectId('p1')).map((row) => row.id)).toEqual([
      'unknown',
      'bad',
      'b',
      'a'
    ])
    expect((await dao.findChildren('a')).map((row) => row.id)).toEqual(['c', 'b'])
    expect((await dao.findByProjectAndNotebookPath('p1', 'n/a.md'))?.id).toBe('a')
    expect(
      (await dao.findByStorageKindWithNotebookPath(HARNESS_V3_JSONL)).map((r) => r.id)
    ).toEqual(['a', 'b'])
    expect((await dao.findByStorageKindWithChromeTab(HARNESS_V3_JSONL)).map((r) => r.id)).toEqual([
      'c'
    ])
    expect(await dao.existsWithWorkingDirectory('/w')).toBe(true)
    expect(await dao.existsWithTempDirOwner('o1')).toBe(true)
    expect(await dao.existsWithWorkingDirectory('/nope')).toBe(false)
    expect(await dao.existsWithTempDirOwner('nope')).toBe(false)

    // 坏 JSON 读回 {}，其他行正常；未知 storageKind 原样
    expect((await dao.findById('bad'))?.settings).toEqual({})
    expect((await dao.findById('a'))?.settings).toMatchObject({
      workingDirectory: '/w',
      notebookPath: 'n/a.md'
    })
    expect((await dao.findById('unknown'))?.storageKind).toBe('durable-sqlite-9')
    expect((await dao.findById('unknown'))?.settings.notebookPath).toBe('x.md')

    // pick / pickSettings
    expect(await dao.pick('a', ['title', 'settings'])).toMatchObject({
      title: 'A',
      settings: { workingDirectory: '/w', notebookPath: 'n/a.md' }
    })
    expect(await dao.pick('a', ['id'])).toEqual({ id: 'a' })
    expect(await dao.pick('missing', ['id'])).toBeUndefined()
    expect(
      await dao.pickSettings('a', [
        'workingDirectory',
        'tempDirOwner',
        'missingKey'
      ] as unknown as Array<keyof SessionSettings>)
    ).toEqual({ workingDirectory: '/w', tempDirOwner: 'o1', missingKey: null })
    await expect(dao.pickSettings('bad', ['workingDirectory'])).rejects.toThrow(/malformed JSON/i)
  })
})

describe('SESS-SQL-02 membership SQL existence', () => {
  it('insert 成员存在性、trusted 精确 hidden；updateProjectId 目标存在 + expected、缺失/不符保留、legacy 孤儿迁出', async () => {
    insertProject('p1')
    const session = makeSession('s', { projectId: 'missing' })
    await expect(dao.insert(session)).rejects.toBeInstanceOf(ProjectMembershipBlockedError)
    expect(await dao.findById('s')).toBeUndefined()

    // null 项目 id 通过
    await dao.insert(makeSession('null-proj', { projectId: null }))
    expect(await dao.findById('null-proj')).toBeDefined()

    // trusted 精确 hidden 通过；形似 / 非 hidden 拒绝
    await dao.insert(makeSession('hidden', { projectId: KNOWLEDGE_PROJECT_ID }), {
      trustedVirtualCarrierId: KNOWLEDGE_PROJECT_ID
    })
    expect(await dao.findById('hidden')).toBeDefined()
    await expect(
      dao.insert(makeSession('lookalike', { projectId: '__bots' }), {
        trustedVirtualCarrierId: '__bots'
      })
    ).rejects.toBeInstanceOf(ProjectMembershipBlockedError)
    await expect(
      dao.insert(makeSession('wrong-trusted', { projectId: KNOWLEDGE_PROJECT_ID }), {
        trustedVirtualCarrierId: 'p1'
      })
    ).rejects.toBeInstanceOf(ProjectMembershipBlockedError)

    // updateProjectId：目标存在 + expected 匹配
    await dao.insert(makeSession('u', { projectId: null }))
    expect(await dao.updateProjectId('u', 'p1', 100, { expectedProjectId: null })).toBe(true)
    expect((await dao.findById('u'))?.projectId).toBe('p1')
    expect((await dao.findById('u'))?.updatedAt).toBe(100)
    // 缺失目标 / expected 不符：false 且保留
    expect(await dao.updateProjectId('u', 'missing', 200, { expectedProjectId: 'p1' })).toBe(false)
    expect(await dao.updateProjectId('u', null, 300, { expectedProjectId: 'p2' })).toBe(false)
    expect((await dao.findById('u'))?.projectId).toBe('p1')
    // missing row false
    expect(await dao.updateProjectId('nope', 'p1', 400)).toBe(false)

    // legacy 孤儿（来源不存在）迁出 null / 有效项目成功
    insertRaw('orphan-null', { projectId: 'gone' })
    insertRaw('orphan-p1', { projectId: 'gone' })
    expect(await dao.updateProjectId('orphan-null', null, 500, { expectedProjectId: 'gone' })).toBe(
      true
    )
    expect((await dao.findById('orphan-null'))?.projectId).toBeNull()
    expect(await dao.updateProjectId('orphan-p1', 'p1', 600, { expectedProjectId: 'gone' })).toBe(
      true
    )
    expect((await dao.findById('orphan-p1'))?.projectId).toBe('p1')

    // 目标 hidden 需 trusted 精确匹配
    expect(
      await dao.updateProjectId('orphan-null', KNOWLEDGE_PROJECT_ID, 700, {
        expectedProjectId: null
      })
    ).toBe(false)
    expect(
      await dao.updateProjectId('orphan-null', KNOWLEDGE_PROJECT_ID, 700, {
        expectedProjectId: null,
        trustedVirtualCarrierId: KNOWLEDGE_PROJECT_ID
      })
    ).toBe(true)
    expect((await dao.findById('orphan-null'))?.projectId).toBe(KNOWLEDGE_PROJECT_ID)
  })
})

describe('SESS-SQL-03 moveProjectRows atomic tree + service lease/events', () => {
  it('根+子+settingsPatch 同事务；冲突/目标缺失/触发器故障整树回滚；service lease 释放并只在成功时 onChanged', async () => {
    insertProject('p1')
    insertProject('p2')
    await dao.insert(makeSession('root', { projectId: 'p1' }))
    await dao.insert(makeSession('child', { projectId: 'p1', parentId: 'root' }))
    const membership = membershipSpy()
    const { service, onChanged } = makeService({ membership })

    await service.moveProjectRows(
      [
        { id: 'root', expectedProjectId: 'p1', settingsPatch: { notebookPath: 'new/note.md' } },
        { id: 'child', expectedProjectId: 'p1' }
      ],
      'p2',
      { sources: ['p1'] }
    )
    expect(onChanged).toHaveBeenCalledTimes(1)
    expect(membership.releases).toHaveLength(1)
    expect(membership.releases[0]).toHaveBeenCalledTimes(1)
    expect(membership.calls[0]).toEqual({
      targets: ['p2'],
      options: { sources: ['p1'], trustedVirtualCarriers: undefined }
    })
    expect(await dao.findById('root')).toMatchObject({
      projectId: 'p2',
      settings: { notebookPath: 'new/note.md' }
    })
    expect(await dao.findById('child')).toMatchObject({
      projectId: 'p2',
      settings: {}
    })

    // 冲突：child expected 不匹配 -> 整树回滚、SessionProjectConflictError、lease 释放、无事件
    await dao.updateProjectId('root', 'p1', 1, { expectedProjectId: 'p2' })
    await dao.updateProjectId('child', 'p1', 1, { expectedProjectId: 'p2' })
    onChanged.mockClear()
    membership.releases.length = 0
    await expect(
      service.moveProjectRows(
        [
          { id: 'root', expectedProjectId: 'p1', settingsPatch: { notebookPath: 'should/not.md' } },
          { id: 'child', expectedProjectId: 'p2' }
        ],
        'p2',
        { sources: ['p1'] }
      )
    ).rejects.toBeInstanceOf(SessionProjectConflictError)
    expect((await dao.findById('root'))?.projectId).toBe('p1')
    // 冲突时 settingsPatch 不半更新（保留上一轮已提交的 notebookPath 值，不是本次的 should/not.md）
    expect((await dao.findById('root'))?.settings).toEqual({
      notebookPath: 'new/note.md'
    })
    expect((await dao.findById('child'))?.projectId).toBe('p1')
    expect(onChanged).not.toHaveBeenCalled()
    expect(membership.releases[0]).toHaveBeenCalledTimes(1)

    // 目标缺失：整树回滚、ProjectMembershipBlockedError
    await expect(
      dao.moveProjectRows(
        [
          { id: 'root', expectedProjectId: 'p1' },
          { id: 'child', expectedProjectId: 'p1' }
        ],
        'missing-project',
        800
      )
    ).rejects.toBeInstanceOf(ProjectMembershipBlockedError)
    expect((await dao.findById('root'))?.projectId).toBe('p1')
    expect((await dao.findById('child'))?.projectId).toBe('p1')

    // 触发器故障：第二条 UPDATE 失败 -> 整树回滚
    raw.exec(`CREATE TRIGGER block_child_move BEFORE UPDATE ON sessions
      WHEN OLD.id = 'child' AND NEW.projectId = 'p2'
      BEGIN SELECT RAISE(ABORT, 'child move blocked'); END`)
    await expect(
      dao.moveProjectRows(
        [
          { id: 'root', expectedProjectId: 'p1' },
          { id: 'child', expectedProjectId: 'p1' }
        ],
        'p2',
        900
      )
    ).rejects.toThrow(/child move blocked/)
    expect((await dao.findById('root'))?.projectId).toBe('p1')
    expect((await dao.findById('child'))?.projectId).toBe('p1')
  })
})

describe('SESS-SQL-04 deletion plan / deleteByIds / events', () => {
  it('planSessionDeletion 后序、scope 过滤、缺失/越 scope null、环安全；deleteByIds scope 返回实际 id、失败回滚；0/>0 事件', async () => {
    const root: Session = makeSession('root', { projectId: 'p1', createdAt: 1 })
    const c1: Session = makeSession('c1', { projectId: 'p1', parentId: 'root', createdAt: 2 })
    const c2: Session = makeSession('c2', { projectId: 'p1', parentId: 'root', createdAt: 3 })
    const gc: Session = makeSession('gc', { projectId: 'p1', parentId: 'c1', createdAt: 4 })
    const other: Session = makeSession('other', { projectId: 'p2', parentId: 'root', createdAt: 5 })
    const children = new Map<string, Session[]>([
      ['root', [c1, other, c2]],
      ['c1', [gc]],
      ['c2', []],
      ['gc', []],
      ['other', []]
    ])
    const plan = planSessionDeletion(root, (id) => children.get(id) ?? [], 'p1')
    expect(plan).toEqual({
      rootSessionId: 'root',
      scopeProjectId: 'p1',
      sessionIds: ['gc', 'c1', 'c2', 'root']
    })
    expect(planSessionDeletion(root, (id) => children.get(id) ?? [], 'p2')).toBeNull()
    expect(planSessionDeletion(undefined, () => [])).toBeNull()
    // 环安全
    const a: Session = makeSession('a', { parentId: 'b' })
    const b: Session = makeSession('b', { parentId: 'a' })
    const cyc = new Map<string, Session[]>([
      ['a', [b]],
      ['b', [a]]
    ])
    expect(planSessionDeletion(a, (id) => cyc.get(id) ?? [])?.sessionIds).toEqual(['b', 'a'])

    // 真实数据库 scope 删除
    insertProject('p1')
    insertProject('p2')
    await dao.insert(makeSession('p1-root', { projectId: 'p1', parentId: null }))
    await dao.insert(makeSession('p1-child', { projectId: 'p1', parentId: 'p1-root' }))
    await dao.insert(makeSession('p2-child', { projectId: 'p2', parentId: 'p1-root' }))
    const { service, onChanged } = makeService()

    // ids 含 scope 外行：只删仍在 scope 的行，返回实际 id
    const deleted = await service.deletePreparedDeletion({
      rootSessionId: 'p1-root',
      scopeProjectId: 'p1',
      sessionIds: ['p2-child', 'p1-child', 'p1-root']
    })
    expect(deleted.sort()).toEqual(['p1-child', 'p1-root'])
    expect(onChanged).toHaveBeenCalledTimes(1)
    expect(await dao.findById('p2-child')).toBeDefined()
    expect(await dao.findById('p1-root')).toBeUndefined()

    // 0 删除：不再事件
    onChanged.mockClear()
    await expect(
      service.deletePreparedDeletion({
        rootSessionId: 'p2-child',
        scopeProjectId: 'p1',
        sessionIds: ['p2-child']
      })
    ).resolves.toEqual([])
    expect(onChanged).not.toHaveBeenCalled()

    // 失败回滚：触发器拒绝第二条删除 -> 第一条也不删
    insertProject('p3')
    await dao.insert(makeSession('d1', { projectId: 'p3' }))
    await dao.insert(makeSession('d2', { projectId: 'p3' }))
    raw.exec(`CREATE TRIGGER block_delete_d2 BEFORE DELETE ON sessions
      WHEN OLD.id = 'd2'
      BEGIN SELECT RAISE(ABORT, 'delete blocked'); END`)
    await expect(dao.deleteByIds(['d1', 'd2'], 'p3')).rejects.toThrow(/delete blocked/)
    expect(await dao.findById('d1')).toBeDefined()
    expect(await dao.findById('d2')).toBeDefined()
  })
})

describe('SESS-SQL-05 prepareDeletion fence / pending store / minimal record', () => {
  it('先 seal 再写 pending；seal 抛错不写；pending 写抛错 release 并抛出；越 scope 不 seal；pending 记录极小；查询/覆盖/清理/最终删除', async () => {
    insertProject('p1')
    insertProject('p2')
    await dao.insert(makeSession('root', { projectId: 'p1', parentId: null, createdAt: 1 }))
    await dao.insert(makeSession('child', { projectId: 'p1', parentId: 'root', createdAt: 2 }))
    await dao.insert(makeSession('grand', { projectId: 'p1', parentId: 'child', createdAt: 3 }))
    await dao.insert(makeSession('cross', { projectId: 'p2', parentId: 'root', createdAt: 4 }))

    const order: string[] = []
    const records: PendingSessionDeletion[] = []
    const store = {
      list: vi.fn(() => records.slice()),
      write: vi.fn((record: PendingSessionDeletion) => {
        order.push('write')
        records.push(record)
      }),
      remove: vi.fn((record: PendingSessionDeletion) => {
        const index = records.indexOf(record)
        if (index >= 0) records.splice(index, 1)
      })
    }
    const fenceSeal = vi.fn((plan: { sessionIds: string[] }) => {
      order.push(`seal:${plan.sessionIds.join(',')}`)
    })
    const fenceRelease = vi.fn(() => {
      order.push('release')
    })
    const fence: SessionDeletionFence = {
      seal: fenceSeal,
      release: fenceRelease
    }
    const { service, onChanged } = makeService({ pendingDeletions: store })

    const plan = await service.prepareDeletion('root', { scopeProjectId: 'p1', fence })
    expect(plan).toEqual({
      rootSessionId: 'root',
      scopeProjectId: 'p1',
      sessionIds: ['grand', 'child', 'root']
    })
    expect(order).toEqual(['seal:grand,child,root', 'write'])
    expect(records).toHaveLength(1)
    const record = records[0]!
    expect(Object.keys(record).sort()).toEqual(['createdAt', 'scopeProjectId', 'sessionIds'])
    expect(record).toMatchObject({
      sessionIds: ['grand', 'child', 'root'],
      scopeProjectId: 'p1',
      createdAt: 1_000
    })
    expect(record).not.toHaveProperty('rootSessionId')
    expect(pendingDeletionFromPlan(plan!, 77)).toEqual({
      sessionIds: ['grand', 'child', 'root'],
      scopeProjectId: 'p1',
      createdAt: 77
    })
    expect(
      pendingDeletionsForProject([record, { sessionIds: ['x'], scopeProjectId: 'p2' }], 'p1')
    ).toEqual([record])
    await expect(service.listPendingDeletionsForProject('p1')).resolves.toEqual([record])
    await expect(service.listPendingDeletionsForProject('p2')).resolves.toEqual([])
    expect(service.pendingCovers(record, 'child')).toBe(true)
    expect(service.pendingCovers(record, 'cross')).toBe(false)

    // 越 scope 不 seal/不写
    fenceSeal.mockClear()
    store.write.mockClear()
    await expect(
      service.prepareDeletion('root', { scopeProjectId: 'p2', fence })
    ).resolves.toBeNull()
    expect(fenceSeal).not.toHaveBeenCalled()
    expect(store.write).not.toHaveBeenCalled()

    // seal 抛错：不写 pending
    const sealError = new Error('seal failed')
    fenceSeal.mockImplementationOnce(() => {
      throw sealError
    })
    await expect(service.prepareDeletion('root', { scopeProjectId: 'p1', fence })).rejects.toBe(
      sealError
    )
    expect(store.write).not.toHaveBeenCalled()

    // pending 写抛错：release(plan) 并抛出
    const writeError = new Error('pending write failed')
    store.write.mockImplementationOnce(() => {
      throw writeError
    })
    fenceRelease.mockClear()
    await expect(service.prepareDeletion('root', { scopeProjectId: 'p1', fence })).rejects.toBe(
      writeError
    )
    expect(fenceRelease).toHaveBeenCalledWith(plan)

    // clearPendingDeletion 移除
    await service.clearPendingDeletion(record)
    expect(records).toEqual([])
    expect(store.remove).toHaveBeenCalledWith(record)

    // deletePreparedDeletion 按 scope 删实际 id，成功才 onChanged
    onChanged.mockClear()
    const actualDeleted = await service.deletePreparedDeletion(plan!)
    expect(actualDeleted.sort()).toEqual(['child', 'grand', 'root'])
    expect(onChanged).toHaveBeenCalledTimes(1)
    expect(await dao.findById('grand')).toBeUndefined()
    expect(await dao.findById('cross')).toBeDefined()
    onChanged.mockClear()
    await expect(
      service.deletePreparedDeletion({
        rootSessionId: 'cross',
        scopeProjectId: 'p1',
        sessionIds: []
      })
    ).resolves.toEqual([])
    expect(onChanged).not.toHaveBeenCalled()
  })
})
