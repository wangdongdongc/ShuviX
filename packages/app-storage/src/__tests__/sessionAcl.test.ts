import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import type { SqliteDatabase, SqliteExecutor, SqliteValue } from '@earendil-works/chord/sqlite'
import { canChangeAclAccess, type AclEntry } from '@shuvix/chat-protocol/sessionAcl'
import {
  AsyncSessionAclService,
  InMemorySessionAclDao,
  SessionAclSqliteDao,
  migrateAppDatabase,
  planDerivedAclReconcile,
  type AsyncSessionAclHostDeps,
  type DerivedPathEntry
} from '../index'

class NodeSqliteDb implements SqliteDatabase {
  constructor(private readonly raw: DatabaseSync) {}
  async exec(sql: string): Promise<void> {
    this.raw.exec(sql)
  }
  async run(sql: string, ...params: SqliteValue[]): Promise<void> {
    this.raw.prepare(sql).run(...(params as SQLInputValue[]))
  }
  async runCounted(sql: string, ...params: SqliteValue[]): Promise<number> {
    return Number(this.raw.prepare(sql).run(...(params as SQLInputValue[])).changes)
  }
  async get<T extends object>(sql: string, ...params: SqliteValue[]): Promise<T | undefined> {
    return this.raw.prepare(sql).get(...(params as SQLInputValue[])) as T | undefined
  }
  async all<T extends object>(sql: string, ...params: SqliteValue[]): Promise<T[]> {
    return this.raw.prepare(sql).all(...(params as SQLInputValue[])) as T[]
  }
  async close(): Promise<void> {
    if (this.raw.isOpen) this.raw.close()
  }
  async transaction<T>(callback: (tx: SqliteExecutor) => Promise<T>): Promise<T> {
    this.raw.exec('BEGIN IMMEDIATE')
    try {
      const result = await callback(this as unknown as SqliteExecutor)
      this.raw.exec('COMMIT')
      return result
    } catch (error) {
      this.raw.exec('ROLLBACK')
      throw error
    }
  }
}

describe.each(['sqlite', 'memory'] as const)('AsyncSessionAclService (%s)', (mode) => {
  let raw: DatabaseSync | undefined
  let db: NodeSqliteDb | undefined
  let sessions: Map<string, { title: string; workdir: string }>
  let changed: string[]
  let service: AsyncSessionAclService

  beforeEach(async () => {
    sessions = new Map([
      ['s1', { title: 'Session 1', workdir: '/work/s1' }],
      ['s2', { title: 'Session 2', workdir: '/work/s2' }],
      ['child', { title: 'Child', workdir: '/work/s1' }]
    ])
    changed = []

    let repo: SessionAclSqliteDao | InMemorySessionAclDao
    if (mode === 'sqlite') {
      raw = new DatabaseSync(':memory:')
      db = new NodeSqliteDb(raw)
      await migrateAppDatabase(db)
      for (const [id, info] of sessions) {
        raw
          .prepare(
            'INSERT INTO sessions (id, title, projectId, parentId, settings, storageKind, createdAt, updatedAt, lastActiveAt) VALUES (?, ?, NULL, NULL, ?, ?, 1000, 1000, 1000)'
          )
          .run(id, info.title, '{}', 'durable-sqlite-1')
      }
      repo = new SessionAclSqliteDao(db)
    } else {
      repo = new InMemorySessionAclDao()
    }

    const derivePathEntries = (sessionId: string): DerivedPathEntry[] => {
      const info = sessions.get(sessionId)
      if (!info) return []
      return [
        { source: 'workdir', sourceKey: '', target: info.workdir, access: 'write' },
        { source: 'system', sourceKey: 'tmp', target: '/tmp', access: 'write' }
      ]
    }

    service = new AsyncSessionAclService(repo, {
      sessionExists: (id) => sessions.has(id),
      derivePathEntries,
      getSessionTitle: (id) => sessions.get(id)?.title,
      notifySessionConfigChanged: (id) => changed.push(id)
    })
    await service.initialize()
  })

  afterEach(() => {
    if (raw?.isOpen) raw.close()
  })

  it('reconciles derived rows, widens grants, edits workdir access, inherits on fork, and cleans cross-session targets on delete', async () => {
    await service.initializeSession('s1')
    expect(service.pathView('s1')).toEqual({
      read: ['/work/s1', '/tmp'],
      write: ['/work/s1', '/tmp']
    })

    // User can narrow workdir access to read; reconciliation preserves it
    const workdirRow = service.entries('s1').find((e) => e.source === 'workdir')!
    expect(await service.setAccess('s1', workdirRow.id, 'read')).toBe(true)
    expect(service.pathView('s1')).toEqual({
      read: ['/work/s1', '/tmp'],
      write: ['/tmp']
    })
    // Cannot remove derived rows
    expect(await service.remove('s1', workdirRow.id)).toBe(false)

    // Grant path read then widen to write
    const g1 = await service.grantPath('s1', '/extra', 'read')
    expect(g1?.access).toBe('read')
    const g2 = await service.grantPath('s1', '/extra', 'write')
    expect(g2?.id).toBe(g1?.id)
    expect(g2?.access).toBe('write')

    // Grant session interaction & display title
    const sg = await service.grantSession('s1', 's2', 'read')
    expect(sg?.kind).toBe('session')
    expect(service.entriesForDisplay('s1').find((e) => e.kind === 'session')?.targetTitle).toBe(
      'Session 2'
    )
    expect(service.sessionView('s1')).toEqual({ read: ['s2'], write: [] })

    // Fork inherits grants + workdir access ('read')
    await service.initializeSession('child', { sessionId: 's1', fork: true })
    expect(service.entries('child').find((e) => e.source === 'workdir')?.access).toBe('read')
    expect(service.pathView('child').write).toContain('/extra')
    expect(service.sessionView('child').read).toEqual(['s2'])

    // Reload from SQLite preserves exact state
    if (mode === 'sqlite' && db) {
      const reloaded = new AsyncSessionAclService(new SessionAclSqliteDao(db), {
        sessionExists: (id) => sessions.has(id),
        derivePathEntries: (sid) => {
          const info = sessions.get(sid)
          return info
            ? [
                { source: 'workdir', sourceKey: '', target: info.workdir, access: 'write' },
                { source: 'system', sourceKey: 'tmp', target: '/tmp', access: 'write' }
              ]
            : []
        },
        notifySessionConfigChanged: () => {}
      })
      await reloaded.initialize()
      expect(reloaded.entries('s1').find((e) => e.source === 'workdir')?.access).toBe('read')
      expect(reloaded.pathView('s1').write).toContain('/extra')
    }

    // Deleting s2 removes session grants targeting s2 from s1 and child
    changed.length = 0
    await service.deleteSession('s2')
    expect(service.sessionView('s1')).toEqual({ read: [], write: [] })
    expect(service.sessionView('child')).toEqual({ read: [], write: [] })
    expect(changed.sort()).toEqual(['child', 's1'])

    // Removing user grant works
    expect(await service.remove('s1', g1!.id)).toBe(true)
    expect(service.pathView('s1').write).not.toContain('/extra')
  })
})

describe('AsyncSessionAclService ephemeral sessions (in-memory ACL only)', () => {
  it('SAC-EPH-01 isEphemeralSession 为 true 时派生 reconcile 与手动 grant 只写内存、不写 repo，且不丢后续派生变化', async () => {
    const dao = new InMemorySessionAclDao()
    const applyReconcile = vi.spyOn(dao, 'applyReconcile')
    const insert = vi.spyOn(dao, 'insert')
    const insertBatch = vi.spyOn(dao, 'insertBatch')
    const deleteBySession = vi.spyOn(dao, 'deleteBySession')
    const updateAccess = vi.spyOn(dao, 'updateAccess')

    const derived: DerivedPathEntry[] = [
      { source: 'workdir', sourceKey: '', target: '/work/eph', access: 'write' }
    ]
    const deps: AsyncSessionAclHostDeps = {
      isEphemeralSession: (id) => id === 'eph',
      sessionExists: () => true,
      derivePathEntries: () => derived.map((d) => ({ ...d })),
      notifySessionConfigChanged: () => {}
    }
    const service = new AsyncSessionAclService(dao, deps)
    await service.initialize()

    await service.reconcileSession('eph')
    await service.grantPath('eph', '/granted/one', 'read')
    await service.grantPath('eph', '/granted/two', 'write')

    const entries = service.entries('eph')
    expect(entries.some((e) => e.source === 'workdir' && e.target === '/work/eph')).toBe(true)
    expect(service.pathView('eph').write).toEqual(
      expect.arrayContaining(['/work/eph', '/granted/two'])
    )
    expect(service.pathView('eph').read).toEqual(
      expect.arrayContaining(['/work/eph', '/granted/one', '/granted/two'])
    )

    const grantedOne = entries.find((e) => e.target === '/granted/one')!
    expect(await service.setAccess('eph', grantedOne.id, 'write')).toBe(true)
    expect(service.pathView('eph').write).toContain('/granted/one')

    derived.push({
      source: 'knowledge',
      sourceKey: 'notes',
      target: '/kb/notes',
      access: 'write'
    })
    await service.reconcileSession('eph')
    expect(
      service.entries('eph').some((e) => e.target === '/kb/notes' && e.source === 'knowledge')
    ).toBe(true)
    expect(service.pathView('eph').write).toEqual(
      expect.arrayContaining(['/work/eph', '/granted/one', '/granted/two'])
    )

    expect(await dao.findAll()).toEqual([])
    expect(applyReconcile).not.toHaveBeenCalled()
    expect(insert).not.toHaveBeenCalled()
    expect(insertBatch).not.toHaveBeenCalled()
    expect(deleteBySession).not.toHaveBeenCalled()
    expect(updateAccess).not.toHaveBeenCalled()
  })

  it('SAC-EPH-02 ephemeral deleteSession 只清内存不调 repo 删除，普通会话对照仍持久化', async () => {
    const dao = new InMemorySessionAclDao()
    const deleteBySession = vi.spyOn(dao, 'deleteBySession')
    const alive = new Set(['eph', 'norm'])
    const derivedFor = (id: string): DerivedPathEntry[] => [
      { source: 'workdir', sourceKey: '', target: `/work/${id}`, access: 'write' }
    ]
    const deps: AsyncSessionAclHostDeps = {
      isEphemeralSession: (id) => id === 'eph',
      sessionExists: (id) => alive.has(id),
      derivePathEntries: derivedFor,
      notifySessionConfigChanged: () => {}
    }
    const service = new AsyncSessionAclService(dao, deps)
    await service.initialize()

    for (const id of ['eph', 'norm']) {
      await service.reconcileSession(id)
      await service.grantPath(id, `/granted/${id}`, 'write')
    }

    expect((await dao.findBySession('norm')).length).toBeGreaterThan(0)
    expect(await dao.findBySession('eph')).toEqual([])

    await service.deleteSession('eph')
    alive.delete('eph')
    expect(service.entries('eph')).toEqual([])
    expect(deleteBySession).not.toHaveBeenCalledWith('eph')

    await service.deleteSession('norm')
    alive.delete('norm')
    expect(deleteBySession).toHaveBeenCalledWith('norm')
    expect(await dao.findBySession('norm')).toEqual([])
    expect(service.entries('norm')).toEqual([])
  })
})

describe('planDerivedAclReconcile widgetDir 旧路径行清理与 resource 派生行', () => {
  const SID = 's1'
  const WIDGET_URI = 'shuvix://widget/my-w'
  const derivedResource: DerivedPathEntry = {
    kind: 'resource',
    source: 'widgetDir',
    sourceKey: 'my-w',
    target: WIDGET_URI,
    access: 'write'
  }

  const makeRow = (over: Partial<AclEntry> & Pick<AclEntry, 'id'>): AclEntry => ({
    sessionId: SID,
    kind: 'path',
    source: 'widgetDir',
    sourceKey: 'my-w',
    target: '/widgets/my-w',
    access: 'write',
    createdAt: 100,
    updatedAt: 100,
    ...over
  })

  const fixtureRows = (): {
    L1: AclEntry
    L2: AclEntry
    G1: AclEntry
    G2: AclEntry
    U1: AclEntry
    existing: AclEntry[]
  } => {
    const L1 = makeRow({ id: 'L1', kind: 'path', source: 'widgetDir' })
    const L2 = makeRow({ id: 'L2', kind: 'path', source: 'widget' })
    const G1 = makeRow({
      id: 'G1',
      kind: 'widget',
      source: 'user',
      sourceKey: '',
      target: 'my-w',
      access: 'read'
    })
    const G2 = makeRow({
      id: 'G2',
      kind: 'widget',
      source: 'widget',
      sourceKey: 'my-w',
      target: 'my-w'
    })
    const U1 = makeRow({
      id: 'U1',
      kind: 'resource',
      source: 'user',
      sourceKey: '',
      target: WIDGET_URI
    })
    return { L1, L2, G1, G2, U1, existing: [L1, L2, G1, G2, U1] }
  }

  const applyPlanToList = (
    rows: AclEntry[],
    plan: ReturnType<typeof planDerivedAclReconcile>
  ): AclEntry[] => {
    const deleted = new Set(plan.toDelete)
    const updated = new Map(plan.toUpdate.map((u) => [u.id, u]))
    const next: AclEntry[] = []
    for (const row of rows) {
      if (deleted.has(row.id)) continue
      const u = updated.get(row.id)
      next.push(u ? { ...row, access: u.access, updatedAt: u.updatedAt } : row)
    }
    next.push(...plan.toInsert)
    return next
  }

  it('REC-WD-01 旧 path widgetDir / path widget 行被删，新 resource 行插入，G1/G2/U1 原样保留', () => {
    const { L1, L2, G1, G2, U1, existing } = fixtureRows()
    const plan = planDerivedAclReconcile(existing, SID, [derivedResource], 5000, () => 'new-id-1')

    expect(plan.toDelete).toEqual([L1.id, L2.id])
    expect(plan.toUpdate).toEqual([])
    expect(plan.toInsert).toEqual([
      {
        id: 'new-id-1',
        sessionId: SID,
        kind: 'resource',
        target: WIDGET_URI,
        access: 'write',
        source: 'widgetDir',
        sourceKey: 'my-w',
        createdAt: 5000,
        updatedAt: 5000
      }
    ])

    const applied = applyPlanToList(existing, plan)
    expect(applied).toContainEqual(G1)
    expect(applied).toContainEqual(G2)
    expect(applied).toContainEqual(U1)
  })

  it('REC-WD-02 已正确的 resource 派生行幂等；access 漂移原地改回 write；derived 空只删 R1 不碰 G1', () => {
    const G1 = makeRow({
      id: 'G1',
      kind: 'widget',
      source: 'user',
      sourceKey: '',
      target: 'my-w',
      access: 'read'
    })
    const R1 = makeRow({
      id: 'R1',
      kind: 'resource',
      source: 'widgetDir',
      sourceKey: 'my-w',
      target: WIDGET_URI,
      access: 'write'
    })

    expect(planDerivedAclReconcile([R1, G1], SID, [derivedResource], 5000, () => 'x')).toEqual({
      toDelete: [],
      toUpdate: [],
      toInsert: []
    })

    const drifted = { ...R1, access: 'read' as const }
    const driftPlan = planDerivedAclReconcile(
      [drifted, G1],
      SID,
      [derivedResource],
      5000,
      () => 'x'
    )
    expect(driftPlan.toDelete).toEqual([])
    expect(driftPlan.toInsert).toEqual([])
    expect(driftPlan.toUpdate).toEqual([{ id: R1.id, access: 'write', updatedAt: 5000 }])
    expect(applyPlanToList([drifted, G1], driftPlan)).toContainEqual({ ...R1, updatedAt: 5000 })

    const emptyDerived = planDerivedAclReconcile([R1, G1], SID, [], 5000, () => 'x')
    expect(emptyDerived.toDelete).toEqual([R1.id])
    expect(emptyDerived.toUpdate).toEqual([])
    expect(emptyDerived.toInsert).toEqual([])
    expect(applyPlanToList([R1, G1], emptyDerived)).toEqual([G1])
  })

  it('REC-WD-03 真内存 SQLite 应用 reconcile：旧 path 行删除、新 resource 行落库、G1 保留、二次 plan 为空', async () => {
    const raw = new DatabaseSync(':memory:')
    const db = new NodeSqliteDb(raw)
    try {
      await migrateAppDatabase(db)
      raw
        .prepare(
          'INSERT INTO sessions (id, title, projectId, parentId, settings, storageKind, createdAt, updatedAt, lastActiveAt) VALUES (?, ?, NULL, NULL, ?, ?, 1000, 1000, 1000)'
        )
        .run(SID, 'Session 1', '{}', 'durable-sqlite-1')

      const { G1, existing } = fixtureRows()
      const dao = new SessionAclSqliteDao(db)
      await dao.insertBatch(existing)

      const plan1 = planDerivedAclReconcile(
        await dao.findBySession(SID),
        SID,
        [derivedResource],
        5000,
        () => 'rec-res-1'
      )
      await dao.applyReconcile(SID, plan1)

      const stored = await dao.findBySession(SID)
      const ids = stored.map((r) => r.id)
      expect(ids).not.toContain('L1')
      expect(ids).not.toContain('L2')
      expect(ids).toContain('G1')
      expect(ids).toContain('rec-res-1')
      expect(stored.find((r) => r.id === 'G1')).toEqual(G1)
      expect(stored.find((r) => r.id === 'rec-res-1')).toEqual(
        expect.objectContaining({
          kind: 'resource',
          source: 'widgetDir',
          target: WIDGET_URI,
          access: 'write'
        })
      )

      const plan2 = planDerivedAclReconcile(stored, SID, [derivedResource], 6000, () => 'unused-id')
      expect(plan2).toEqual({ toDelete: [], toUpdate: [], toInsert: [] })
    } finally {
      await db.close()
    }
  })
})

describe('planDerivedAclReconcile document 资源行对账', () => {
  const SID = 's1'
  const derivedDoc: DerivedPathEntry = {
    kind: 'resource',
    source: 'document',
    sourceKey: '',
    target: 'shuvix://agent/a1',
    access: 'write'
  }
  const makeDocRow = (over: Partial<AclEntry> & Pick<AclEntry, 'id'>): AclEntry => ({
    sessionId: SID,
    kind: 'resource',
    source: 'document',
    sourceKey: '',
    target: 'shuvix://agent/a1',
    access: 'write',
    createdAt: 100,
    updatedAt: 100,
    ...over
  })

  it('RDC-D1 旧物理路径 document 行替换为 resource document 行', () => {
    const legacy = makeDocRow({
      id: 'old-path-doc',
      kind: 'path',
      target: '/phys/agents/a1.md',
      access: 'read'
    })
    const plan = planDerivedAclReconcile([legacy], SID, [derivedDoc], 5000, () => 'new-doc-id')
    expect(plan.toDelete).toEqual([legacy.id])
    expect(plan.toDelete).toHaveLength(1)
    expect(plan.toInsert).toHaveLength(1)
    expect(plan.toInsert[0]).toMatchObject({
      id: 'new-doc-id',
      sessionId: SID,
      kind: 'resource',
      source: 'document',
      sourceKey: '',
      target: 'shuvix://agent/a1',
      access: 'write'
    })
    expect(plan.toUpdate).toEqual([])
  })

  it('RDC-D2 用户把 resource document 行改成 read 后对账保持不变', () => {
    const narrowed = makeDocRow({ id: 'doc-read', access: 'read' })
    expect(canChangeAclAccess(narrowed)).toBe(true)
    const plan = planDerivedAclReconcile([narrowed], SID, [derivedDoc], 5000, () => 'unused')
    expect(plan.toUpdate).toEqual([])
    expect(plan.toDelete).toEqual([])
    expect(plan.toInsert).toEqual([])
  })

  it('RDC-D3 并存的 user path 行不会被对账删除', () => {
    const userRow = makeDocRow({
      id: 'user-path',
      kind: 'path',
      source: 'user',
      target: '/data/a.md',
      access: 'read'
    })
    const plan = planDerivedAclReconcile([userRow], SID, [derivedDoc], 5000, () => 'doc-1')
    expect(plan.toDelete).toEqual([])
    expect(plan.toUpdate).toEqual([])
    expect(plan.toInsert).toHaveLength(1)
  })
})
