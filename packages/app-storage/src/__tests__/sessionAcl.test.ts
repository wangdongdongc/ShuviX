import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import type { SqliteDatabase, SqliteExecutor, SqliteValue } from '@earendil-works/chord/sqlite'
import {
  AsyncSessionAclService,
  InMemorySessionAclDao,
  SessionAclSqliteDao,
  migrateAppDatabase,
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
