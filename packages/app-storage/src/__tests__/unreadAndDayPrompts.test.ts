import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import type { SqliteDatabase, SqliteExecutor, SqliteValue } from '@earendil-works/chord/sqlite'
import { KNOWLEDGE_BUILTIN_PROJECT_ID } from '@shuvix/chat-protocol/knowledge'
import type { SessionUnread } from '@shuvix/chat-protocol/sessionUnread'
import type { InputOrigin } from '@shuvix/chat-protocol/types/inputOrigin'
import {
  AsyncSessionDayPromptService,
  AsyncSessionUnreadController,
  EphemeralSessionStore,
  InMemorySessionDayPromptDao,
  InMemorySessionUnreadStore,
  SESSION_UNREAD_SQL,
  SessionDayPromptSqliteDao,
  SessionPresenceTracker,
  SessionUnreadSqliteDao,
  SyncSessionUnreadController,
  decodeSessionUnreadRow,
  isSessionOnCalendar,
  localDayKey,
  migrateAppDatabase,
  type AsyncSessionUnreadRepository,
  type Session,
  type SessionUnreadRow,
  type SyncSessionUnreadStore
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

function makeSession(id: string, overrides: Partial<Session> = {}): Session {
  return {
    id,
    title: id,
    projectId: null,
    parentId: null,
    storageKind: 'durable-sqlite-1',
    settings: {},
    createdAt: 1000,
    updatedAt: 1000,
    lastActiveAt: 1000,
    ...overrides
  }
}

describe('SessionPresenceTracker', () => {
  it('combines local and remote visibility and fires onSessionInFront when visible', () => {
    const tracker = new SessionPresenceTracker()
    const seen: string[] = []
    const off = tracker.onSessionInFront((sid) => seen.push(sid))

    tracker.setLocalInFrontChecker((sid) => sid === 's-local')
    expect(tracker.isSessionInFront('s-local')).toBe(true)
    expect(tracker.isSessionInFront('s-remote')).toBe(false)

    tracker.noteShown('s-local')
    tracker.noteShown('s-remote')
    expect(seen).toEqual(['s-local'])

    tracker.noteRemoteShown('ws:1', 's-remote', true)
    expect(tracker.isSessionInFront('s-remote')).toBe(true)
    tracker.noteShown('s-remote')
    expect(seen).toEqual(['s-local', 's-remote'])

    tracker.forgetRemoteClient('ws:1')
    expect(tracker.isSessionInFront('s-remote')).toBe(false)
    off()
  })
})

/** node:sqlite + SESSION_UNREAD_SQL backed SyncSessionUnreadStore for controller unit tests. */
function createSqliteSyncStore(raw: DatabaseSync): SyncSessionUnreadStore {
  raw.exec(`CREATE TABLE session_unread (
    sessionId TEXT PRIMARY KEY,
    since INTEGER NOT NULL,
    anchorAt INTEGER,
    failed INTEGER NOT NULL DEFAULT 0,
    manual INTEGER NOT NULL DEFAULT 0,
    readAt INTEGER
  )`)
  return {
    findAll() {
      const rows = raw.prepare(SESSION_UNREAD_SQL.findAll).all() as unknown as SessionUnreadRow[]
      const result: Record<string, SessionUnread> = {}
      for (const row of rows) result[row.sessionId] = decodeSessionUnreadRow(row)
      return result
    },
    findBySessionId(sessionId) {
      const row = raw.prepare(SESSION_UNREAD_SQL.findBySessionId).get(sessionId) as unknown as
        | SessionUnreadRow
        | undefined
      return row ? decodeSessionUnreadRow(row) : null
    },
    markTurn(sessionId, at, anchorAt, failed) {
      raw.prepare(SESSION_UNREAD_SQL.markTurn).run(sessionId, at, anchorAt, failed ? 1 : 0)
    },
    markTurnRead(sessionId, at, anchorAt, failed) {
      raw.prepare(SESSION_UNREAD_SQL.markTurnRead).run(sessionId, at, anchorAt, failed ? 1 : 0, at)
    },
    markManual(sessionId, at) {
      raw.prepare(SESSION_UNREAD_SQL.markManual).run(sessionId, at)
    },
    markReadBySessionId(sessionId, readAt) {
      return Number(
        raw.prepare(SESSION_UNREAD_SQL.markReadBySessionId).run(readAt, sessionId).changes
      )
    },
    markAllRead(readAt) {
      const ids = (
        raw.prepare(SESSION_UNREAD_SQL.listUnreadIds).all() as unknown as Array<{
          sessionId: string
        }>
      ).map((r) => r.sessionId)
      if (ids.length > 0) raw.prepare(SESSION_UNREAD_SQL.markAllRead).run(readAt)
      return ids
    },
    deleteBySessionId(sessionId) {
      return Number(raw.prepare(SESSION_UNREAD_SQL.deleteBySessionId).run(sessionId).changes)
    }
  }
}

describe.each(['sqlite', 'memory'] as const)('Session unread stores (%s)', (mode) => {
  let raw: DatabaseSync | undefined
  let repo: AsyncSessionUnreadRepository

  beforeEach(async () => {
    if (mode === 'sqlite') {
      raw = new DatabaseSync(':memory:')
      const db = new NodeSqliteDb(raw)
      await migrateAppDatabase(db)
      repo = new SessionUnreadSqliteDao(db)
    } else {
      raw = undefined
      repo = new InMemorySessionUnreadStore()
    }
  })

  afterEach(() => {
    if (raw?.isOpen) raw.close()
  })

  it('AS-1 markTurnRead inserts and overwrites rows identically to the shared contract', async () => {
    const has = (obj: object, key: string): boolean =>
      Object.prototype.hasOwnProperty.call(obj, key)

    await repo.markTurnRead('r1', 1000, 900, false)
    expect(await repo.findBySessionId('r1')).toStrictEqual({
      since: 1000,
      anchorAt: 900,
      failed: false,
      manual: false,
      readAt: 1000
    })

    await repo.markTurnRead('r2', 1100, null, true)
    const r2 = (await repo.findBySessionId('r2'))!
    expect(r2).toStrictEqual({
      since: 1100,
      failed: true,
      manual: false,
      readAt: 1100
    })
    expect(has(r2, 'anchorAt')).toBe(false)

    await repo.markTurnRead('zero', 0, null, false)
    const zero = (await repo.findBySessionId('zero'))!
    expect(zero).toStrictEqual({ since: 0, failed: false, manual: false, readAt: 0 })
    expect(has(zero, 'readAt')).toBe(true)
    expect(has(zero, 'anchorAt')).toBe(false)

    // Conflict branches: unread, manual, manual+null anchor, read→read, null-anchor clears
    await repo.markTurn('s', 100, 90, false)
    await repo.markTurnRead('s', 200, 180, true)
    expect(await repo.findBySessionId('s')).toStrictEqual({
      since: 200,
      anchorAt: 180,
      failed: true,
      manual: false,
      readAt: 200
    })

    await repo.markManual('m', 500)
    await repo.markTurnRead('m', 600, 580, false)
    expect(await repo.findBySessionId('m')).toStrictEqual({
      since: 600,
      anchorAt: 580,
      failed: false,
      manual: false,
      readAt: 600
    })

    await repo.markManual('m2', 500)
    await repo.markTurnRead('m2', 600, null, false)
    expect(await repo.findBySessionId('m2')).toStrictEqual({
      since: 600,
      failed: false,
      manual: false,
      readAt: 600
    })

    await repo.markTurnRead('old', 100, 90, true)
    await repo.markTurnRead('old', 300, 280, false)
    expect(await repo.findBySessionId('old')).toStrictEqual({
      since: 300,
      anchorAt: 280,
      failed: false,
      manual: false,
      readAt: 300
    })

    await repo.markTurn('u1', 70, 60, true)
    await repo.markTurnRead('u1', 450, null, true)
    const u1 = (await repo.findBySessionId('u1'))!
    expect(u1).toStrictEqual({ since: 450, failed: true, manual: false, readAt: 450 })
    expect(has(u1, 'anchorAt')).toBe(false)

    const all = await repo.findAll()
    expect(Object.keys(all)).toHaveLength(8)
    expect(all['zero']).toStrictEqual(zero)

    if (mode === 'sqlite' && raw) {
      const rawRow = raw
        .prepare(
          'SELECT since, anchorAt, failed, manual, readAt FROM session_unread WHERE sessionId = ?'
        )
        .get('m') as Record<string, unknown>
      expect({ ...rawRow }).toStrictEqual({
        since: 600,
        anchorAt: 580,
        failed: 0,
        manual: 0,
        readAt: 600
      })
    }
  })

  it('AS-2 markTurn preserves earliest since/anchor rules and clears readAt on all branches', async () => {
    const has = (obj: object, key: string): boolean =>
      Object.prototype.hasOwnProperty.call(obj, key)

    await repo.markTurn('new-a', 100, 90, false)
    await repo.markTurn('new-b', 100, null, false)
    const na = (await repo.findBySessionId('new-a'))!
    const nb = (await repo.findBySessionId('new-b'))!
    expect(na).toStrictEqual({ since: 100, anchorAt: 90, failed: false, manual: false })
    expect(nb).toStrictEqual({ since: 100, failed: false, manual: false })
    expect(has(na, 'readAt')).toBe(false)
    expect(has(nb, 'readAt')).toBe(false)

    await repo.markTurn('u1', 100, 90, false)
    await repo.markTurn('u1', 200, 180, true)
    await repo.markTurn('u2', 100, 90, false)
    await repo.markTurn('u2', 200, null, false)
    expect(await repo.findBySessionId('u1')).toStrictEqual({
      since: 100,
      anchorAt: 90,
      failed: true,
      manual: false
    })
    expect(await repo.findBySessionId('u2')).toStrictEqual({
      since: 100,
      anchorAt: 90,
      failed: false,
      manual: false
    })

    await repo.markTurn('u3', 100, null, false)
    await repo.markTurn('u3', 200, 180, false)
    expect(await repo.findBySessionId('u3')).toStrictEqual({
      since: 100,
      anchorAt: 180,
      failed: false,
      manual: false
    })

    // manual=1 branch: SQL keeps session_unread.since (500) and takes excluded.anchorAt
    await repo.markManual('m1', 500)
    await repo.markTurn('m1', 600, 580, true)
    expect(await repo.findBySessionId('m1')).toStrictEqual({
      since: 500,
      anchorAt: 580,
      failed: true,
      manual: false
    })

    await repo.markManual('m2', 500)
    await repo.markTurn('m2', 600, null, true)
    const m2 = (await repo.findBySessionId('m2'))!
    expect(m2).toStrictEqual({ since: 500, failed: true, manual: false })
    expect(has(m2, 'anchorAt')).toBe(false)

    await repo.markTurnRead('r', 200, 180, true)
    await repo.markTurn('r', 300, null, false)
    const r = (await repo.findBySessionId('r'))!
    expect(r).toStrictEqual({ since: 300, failed: false, manual: false })
    expect(has(r, 'readAt')).toBe(false)

    expect(await repo.findAll()).toStrictEqual({
      'new-a': na,
      'new-b': nb,
      u1: { since: 100, anchorAt: 90, failed: true, manual: false },
      u2: { since: 100, anchorAt: 90, failed: false, manual: false },
      u3: { since: 100, anchorAt: 180, failed: false, manual: false },
      m1: { since: 500, anchorAt: 580, failed: true, manual: false },
      m2: { since: 500, failed: true, manual: false },
      r: { since: 300, failed: false, manual: false }
    })
  })
})

describe.each(['sqlite', 'memory'] as const)('AsyncSessionUnreadController (%s)', (mode) => {
  let raw: DatabaseSync | undefined
  let db: NodeSqliteDb | undefined
  let sessions: Map<string, Session>
  let inFront: Set<string>
  let published: Array<{ sessionId: string; unread: unknown }>
  let clock: number
  let ephIds: Set<string>
  let origins: Map<string, InputOrigin>
  let onErrorSpy: ReturnType<typeof vi.fn<(message: string, error: unknown) => void>>
  let controller: AsyncSessionUnreadController
  let repo: SessionUnreadSqliteDao | InMemorySessionUnreadStore

  beforeEach(async () => {
    sessions = new Map([
      ['s1', makeSession('s1')],
      ['s2', makeSession('s2')],
      [
        'tab1',
        makeSession('tab1', {
          settings: { chromeTab: { installId: 'inst-1', runId: 'run-1', tabId: 1 } }
        })
      ]
    ])
    inFront = new Set()
    published = []
    clock = 10_000
    ephIds = new Set<string>()
    origins = new Map<string, InputOrigin>()
    onErrorSpy = vi.fn<(message: string, error: unknown) => void>()
    db = undefined
    if (mode === 'sqlite') {
      raw = new DatabaseSync(':memory:')
      db = new NodeSqliteDb(raw)
      await migrateAppDatabase(db)
      for (const s of sessions.values()) {
        raw
          .prepare(
            'INSERT INTO sessions (id, title, projectId, parentId, settings, storageKind, createdAt, updatedAt, lastActiveAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
          )
          .run(
            s.id,
            s.title,
            s.projectId ?? null,
            s.parentId ?? null,
            JSON.stringify(s.settings),
            s.storageKind ?? null,
            s.createdAt,
            s.updatedAt,
            s.lastActiveAt
          )
      }
      repo = new SessionUnreadSqliteDao(db)
    } else {
      repo = new InMemorySessionUnreadStore()
    }

    controller = new AsyncSessionUnreadController(repo, {
      isSessionRow: (id) => sessions.has(id),
      isEphemeral: (id) => ephIds.has(id),
      pickChromeTabSettings: (id) => {
        const s = sessions.get(id)
        return s ? { chromeTab: s.settings.chromeTab } : undefined
      },
      getRunOrigin: (id) => origins.get(id),
      isSessionInFront: (id) => inFront.has(id),
      publish: (sessionId, unread) => published.push({ sessionId, unread }),
      onError: onErrorSpy,
      now: () => clock
    })
    await controller.initialize()
  })

  afterEach(() => {
    if (raw?.isOpen) raw.close()
  })

  it('marks unread on background turn end, preserves anchorAt, marks read on seen, and cleans up on forget', async () => {
    controller.observe({ type: 'agent_start', sessionId: 's1' })
    clock = 15_000
    await controller.observe({ type: 'agent_end', sessionId: 's1', reason: 'ok' })

    expect(controller.list()['s1']).toEqual({
      since: 15_000,
      anchorAt: 10_000,
      failed: false,
      manual: false
    })
    expect(published).toHaveLength(1)

    // In-front turn end enters inbox as already read
    inFront.add('s2')
    clock = 16_000
    controller.observe({ type: 'agent_start', sessionId: 's2' })
    clock = 16_500
    await controller.observe({ type: 'agent_end', sessionId: 's2', reason: 'ok' })
    expect(controller.list()['s2']).toStrictEqual({
      since: 16_500,
      anchorAt: 16_000,
      failed: false,
      manual: false,
      readAt: 16_500
    })
    expect(published).toHaveLength(2)
    expect(published[1]).toStrictEqual({
      sessionId: 's2',
      unread: {
        since: 16_500,
        anchorAt: 16_000,
        failed: false,
        manual: false,
        readAt: 16_500
      }
    })

    // Chrome tab session excluded
    controller.observe({ type: 'agent_start', sessionId: 'tab1' })
    await controller.observe({ type: 'agent_end', sessionId: 'tab1', reason: 'ok' })
    expect(controller.list()['tab1']).toBeUndefined()

    // Mark read sets readAt and keeps since
    clock = 20_000
    await controller.seen('s1')
    expect(controller.list()['s1']).toEqual({
      since: 15_000,
      anchorAt: 10_000,
      failed: false,
      manual: false,
      readAt: 20_000
    })

    // Manual markUnread clears readAt/anchorAt and sets manual: true
    clock = 25_000
    await controller.markUnread('s1')
    expect(controller.list()['s1']).toEqual({
      since: 25_000,
      failed: false,
      manual: true
    })

    // markAllRead marks every unread row read
    clock = 30_000
    await controller.markAllRead()
    expect(controller.list()['s1']?.readAt).toBe(30_000)
    expect(controller.list()['s2']?.readAt).toBe(16_500)

    // Reload from SQLite preserves exact state
    if (mode === 'sqlite' && db) {
      const reloaded = new AsyncSessionUnreadController(new SessionUnreadSqliteDao(db), {
        isSessionRow: (id) => sessions.has(id),
        isSessionInFront: () => false,
        publish: () => {}
      })
      await reloaded.initialize()
      expect(reloaded.list()['s1']).toEqual(controller.list()['s1'])
      expect(reloaded.list()['s2']).toEqual(controller.list()['s2'])
    }

    // forgetSession removes row
    await controller.forgetSession('s1')
    expect(controller.list()['s1']).toBeUndefined()
  })

  it('AC-1 inFront ok/error turns write via repo.markTurnRead and publish once each', async () => {
    const readSpy = vi.spyOn(repo, 'markTurnRead')
    const turnSpy = vi.spyOn(repo, 'markTurn')
    inFront.add('s1')
    inFront.add('s2')

    clock = 10_000
    controller.observe({ type: 'agent_start', sessionId: 's1' })
    clock = 12_000
    await controller.observe({ type: 'agent_end', sessionId: 's1', reason: 'ok' })
    expect(controller.list()['s1']).toStrictEqual({
      since: 12_000,
      anchorAt: 10_000,
      failed: false,
      manual: false,
      readAt: 12_000
    })

    clock = 20_000
    controller.observe({ type: 'agent_start', sessionId: 's2' })
    clock = 23_000
    await controller.observe({ type: 'agent_end', sessionId: 's2', reason: 'error' })
    expect(controller.list()['s2']).toStrictEqual({
      since: 23_000,
      anchorAt: 20_000,
      failed: true,
      manual: false,
      readAt: 23_000
    })

    expect(readSpy).toHaveBeenCalledTimes(2)
    expect(readSpy).toHaveBeenNthCalledWith(1, 's1', 12_000, 10_000, false)
    expect(readSpy).toHaveBeenNthCalledWith(2, 's2', 23_000, 20_000, true)
    expect(turnSpy).not.toHaveBeenCalled()
    expect(published).toHaveLength(2)
    expect(controller.list()).toStrictEqual(await repo.findAll())
  })

  it('AC-2 replays unread↔read transitions and overwrites manual unread via markTurnRead', async () => {
    clock = 1_000
    controller.observe({ type: 'agent_start', sessionId: 's1' })
    clock = 2_000
    await controller.observe({ type: 'agent_end', sessionId: 's1', reason: 'ok' })
    expect(controller.list()['s1']).toStrictEqual({
      since: 2_000,
      anchorAt: 1_000,
      failed: false,
      manual: false
    })

    inFront.add('s1')
    clock = 5_000
    controller.observe({ type: 'agent_start', sessionId: 's1' })
    clock = 8_000
    await controller.observe({ type: 'agent_end', sessionId: 's1', reason: 'ok' })
    expect(controller.list()['s1']).toStrictEqual({
      since: 8_000,
      anchorAt: 5_000,
      failed: false,
      manual: false,
      readAt: 8_000
    })

    clock = 10_000
    controller.observe({ type: 'agent_start', sessionId: 's1' })
    clock = 12_000
    await controller.observe({ type: 'agent_end', sessionId: 's1', reason: 'ok' })
    expect(controller.list()['s1']).toStrictEqual({
      since: 12_000,
      anchorAt: 10_000,
      failed: false,
      manual: false,
      readAt: 12_000
    })

    inFront.delete('s1')
    clock = 20_000
    controller.observe({ type: 'agent_start', sessionId: 's1' })
    clock = 25_000
    await controller.observe({ type: 'agent_end', sessionId: 's1', reason: 'error' })
    expect(controller.list()['s1']).toStrictEqual({
      since: 25_000,
      anchorAt: 20_000,
      failed: true,
      manual: false
    })
    expect(Object.prototype.hasOwnProperty.call(controller.list()['s1'], 'readAt')).toBe(false)
    expect(published).toHaveLength(4)

    sessions.set('s-man', makeSession('s-man'))
    await repo.markManual('s-man', 500)
    await controller.initialize()
    inFront.add('s-man')
    clock = 30_000
    controller.observe({ type: 'agent_start', sessionId: 's-man' })
    clock = 31_000
    await controller.observe({ type: 'agent_end', sessionId: 's-man', reason: 'ok' })
    expect(controller.list()['s-man']).toStrictEqual({
      since: 31_000,
      anchorAt: 30_000,
      failed: false,
      manual: false,
      readAt: 31_000
    })
    expect(controller.list()).toStrictEqual(await repo.findAll())
  })

  it('AC-3 omits anchorAt when no agent_start or runStartedAt already consumed', async () => {
    sessions.set('s3', makeSession('s3'))
    const readSpy = vi.spyOn(repo, 'markTurnRead')
    inFront.add('s1')
    inFront.add('s2')
    inFront.add('s3')

    clock = 7_777
    await controller.observe({ type: 'agent_end', sessionId: 's1', reason: 'ok' })
    const s1 = controller.list()['s1']
    expect(s1).toStrictEqual({ since: 7_777, failed: false, manual: false, readAt: 7_777 })
    expect(Object.prototype.hasOwnProperty.call(s1, 'anchorAt')).toBe(false)

    clock = 8_888
    await controller.observe({ type: 'agent_end', sessionId: 's2', reason: 'error' })
    expect(controller.list()['s2']).toStrictEqual({
      since: 8_888,
      failed: true,
      manual: false,
      readAt: 8_888
    })

    clock = 10_000
    controller.observe({ type: 'agent_start', sessionId: 's3' })
    clock = 11_000
    await controller.observe({ type: 'agent_end', sessionId: 's3', reason: 'ok' })
    clock = 12_000
    await controller.observe({ type: 'agent_end', sessionId: 's3', reason: 'ok' })
    expect(controller.list()['s3']).toStrictEqual({
      since: 12_000,
      failed: false,
      manual: false,
      readAt: 12_000
    })
    expect(readSpy).toHaveBeenNthCalledWith(1, 's1', 7_777, null, false)
    expect(readSpy).toHaveBeenNthCalledWith(2, 's2', 8_888, null, true)
    expect(readSpy).toHaveBeenNthCalledWith(3, 's3', 11_000, 10_000, false)
    expect(readSpy).toHaveBeenNthCalledWith(4, 's3', 12_000, null, false)
    expect(controller.list()).toStrictEqual(await repo.findAll())
  })

  it('AC-4 exclusion matrix writes nothing and publishes nothing under inFront true/false', async () => {
    sessions.set('eph-1', makeSession('eph-1'))
    ephIds.add('eph-1')
    sessions.set(
      'ct-1',
      makeSession('ct-1', {
        settings: { chromeTab: { installId: 'i', runId: 'r', tabId: 0 } }
      })
    )
    sessions.set('drv-p', makeSession('drv-p'))
    sessions.set('drv-s', makeSession('drv-s'))

    await repo.markTurn('s1', 111, 100, false)
    await repo.markTurn('s2', 222, 200, true)
    await controller.initialize()
    const beforeList = controller.list()
    const beforeAll = await repo.findAll()

    const turnSpy = vi.spyOn(repo, 'markTurn')
    const readSpy = vi.spyOn(repo, 'markTurnRead')
    const cases: Array<{ id: string; reason: 'ok' | 'error' | 'aborted'; origin?: InputOrigin }> = [
      { id: 's1', reason: 'aborted' },
      { id: 'not-in-sessions', reason: 'ok' },
      { id: 'eph-1', reason: 'ok' },
      { id: 'eph-1', reason: 'error' },
      { id: 'ct-1', reason: 'ok' },
      { id: 'drv-p', reason: 'ok', origin: { kind: 'parent-session', sessionId: 'p' } },
      { id: 'drv-p', reason: 'error', origin: { kind: 'parent-session', sessionId: 'p' } },
      {
        id: 'drv-s',
        reason: 'ok',
        origin: { kind: 'session', sessionId: 'q', unattended: true }
      }
    ]

    for (const front of [false, true]) {
      for (const withStart of [false, true]) {
        for (const c of cases) {
          if (front) inFront.add(c.id)
          else inFront.delete(c.id)
          if (c.origin) origins.set(c.id, c.origin)
          else origins.delete(c.id)
          if (withStart) {
            clock += 10
            controller.observe({ type: 'agent_start', sessionId: c.id })
          }
          clock += 50
          await controller.observe({ type: 'agent_end', sessionId: c.id, reason: c.reason })
        }
      }
    }

    expect(turnSpy).not.toHaveBeenCalled()
    expect(readSpy).not.toHaveBeenCalled()
    expect(published).toHaveLength(0)
    expect(controller.list()).toStrictEqual(beforeList)
    expect(await repo.findAll()).toStrictEqual(beforeAll)
  })

  it('AC-5 non-driving origins and invalid chromeTab still write read rows under inFront', async () => {
    sessions.set('trig', makeSession('trig'))
    sessions.set('loc', makeSession('loc'))
    sessions.set(
      'tab-neg',
      makeSession('tab-neg', {
        settings: { chromeTab: { installId: 'i', runId: 'r', tabId: -1 } }
      })
    )
    origins.set('trig', { kind: 'trigger', trigger: 't', bot: 'b' })
    origins.set('loc', { kind: 'local' })

    const expected = {
      since: 2_000,
      anchorAt: 1_000,
      failed: false,
      manual: false,
      readAt: 2_000
    }
    for (const id of ['trig', 'loc', 's1', 'tab-neg']) {
      inFront.add(id)
      clock = 1_000
      controller.observe({ type: 'agent_start', sessionId: id })
      clock = 2_000
      await controller.observe({ type: 'agent_end', sessionId: id, reason: 'ok' })
      expect(controller.list()[id]).toStrictEqual(expected)
    }
    expect(published).toHaveLength(4)
    expect(controller.list()).toStrictEqual(await repo.findAll())
  })

  it('AC-6 serializes queued writes and captures at at observe time', async () => {
    const readSpy = vi.spyOn(repo, 'markTurnRead')
    inFront.add('s1')

    clock = 1_000
    controller.observe({ type: 'agent_start', sessionId: 's1' })
    clock = 1_500
    const pA = controller.observe({ type: 'agent_end', sessionId: 's1', reason: 'ok' })

    inFront.delete('s1')
    clock = 2_000
    controller.observe({ type: 'agent_start', sessionId: 's1' })
    clock = 2_500
    const pB = controller.observe({ type: 'agent_end', sessionId: 's1', reason: 'ok' })

    clock = 9_000
    await Promise.all([pA, pB])
    await controller.flush()

    expect(readSpy).toHaveBeenCalledWith('s1', 1_500, 1_000, false)
    expect(published).toHaveLength(2)
    expect(published[0]).toStrictEqual({
      sessionId: 's1',
      unread: { since: 1_500, anchorAt: 1_000, failed: false, manual: false, readAt: 1_500 }
    })
    expect(published[1]).toStrictEqual({
      sessionId: 's1',
      unread: { since: 2_500, anchorAt: 2_000, failed: false, manual: false }
    })
    expect(controller.list()['s1']).toStrictEqual({
      since: 2_500,
      anchorAt: 2_000,
      failed: false,
      manual: false
    })
    expect(controller.list()).toStrictEqual(await repo.findAll())
  })

  it('AC-7 degrades via onError without rejecting or publishing when markTurnRead fails once', async () => {
    const boom = new Error('disk full')
    const readSpy = vi.spyOn(repo, 'markTurnRead').mockRejectedValueOnce(boom)
    inFront.add('s1')

    clock = 1_000
    controller.observe({ type: 'agent_start', sessionId: 's1' })
    clock = 2_000
    await controller.observe({ type: 'agent_end', sessionId: 's1', reason: 'ok' })

    expect(readSpy).toHaveBeenCalledTimes(1)
    expect(onErrorSpy).toHaveBeenCalledTimes(1)
    expect(String(onErrorSpy.mock.calls[0][0])).toContain('s1')
    expect(onErrorSpy.mock.calls[0][1]).toBe(boom)
    expect(published).toHaveLength(0)
    expect(controller.list()).toStrictEqual({})
    expect(await repo.findAll()).toStrictEqual({})
    readSpy.mockRestore()

    clock = 3_000
    controller.observe({ type: 'agent_start', sessionId: 's1' })
    clock = 4_000
    await controller.observe({ type: 'agent_end', sessionId: 's1', reason: 'ok' })
    expect(published).toHaveLength(1)
    expect(controller.list()['s1']).toStrictEqual({
      since: 4_000,
      anchorAt: 3_000,
      failed: false,
      manual: false,
      readAt: 4_000
    })
    expect(controller.list()).toStrictEqual(await repo.findAll())
  })

  it.runIf(mode === 'sqlite')(
    'AC-8 reloads persisted read and unread rows identically',
    async () => {
      inFront.add('s1')
      clock = 1_000
      controller.observe({ type: 'agent_start', sessionId: 's1' })
      clock = 1_500
      await controller.observe({ type: 'agent_end', sessionId: 's1', reason: 'ok' })

      clock = 2_000
      controller.observe({ type: 'agent_start', sessionId: 's2' })
      clock = 2_500
      await controller.observe({ type: 'agent_end', sessionId: 's2', reason: 'error' })

      const reloaded = new AsyncSessionUnreadController(new SessionUnreadSqliteDao(db!), {
        isSessionRow: (id) => sessions.has(id),
        isSessionInFront: (id) => inFront.has(id),
        publish: () => {}
      })
      await reloaded.initialize()
      expect(reloaded.list()).toStrictEqual(controller.list())
      expect(reloaded.list()).toStrictEqual(await repo.findAll())
    }
  )
})

describe('SyncSessionUnreadController', () => {
  let raw: DatabaseSync
  let store: SyncSessionUnreadStore
  let sessions: Map<string, Session>
  let inFront: Set<string>
  let ephIds: Set<string>
  let origins: Map<string, InputOrigin>
  let published: Array<{ sessionId: string; unread: SessionUnread | null }>
  let clock: number
  let controller: SyncSessionUnreadController

  beforeEach(() => {
    raw = new DatabaseSync(':memory:')
    store = createSqliteSyncStore(raw)
    sessions = new Map([
      ['s1', makeSession('s1')],
      ['s2', makeSession('s2')],
      ['s3', makeSession('s3')],
      ['s4', makeSession('s4')]
    ])
    inFront = new Set()
    ephIds = new Set()
    origins = new Map()
    published = []
    clock = 0
    controller = new SyncSessionUnreadController(store, {
      isSessionRow: (id) => sessions.has(id),
      isEphemeral: (id) => ephIds.has(id),
      pickChromeTabSettings: (id) => {
        const s = sessions.get(id)
        return s ? { chromeTab: s.settings.chromeTab } : undefined
      },
      getRunOrigin: (id) => origins.get(id),
      isSessionInFront: (id) => inFront.has(id),
      publish: (sessionId, unread) => {
        published.push({ sessionId, unread })
      },
      now: () => clock
    })
  })

  afterEach(() => {
    if (raw.isOpen) raw.close()
  })

  it('SC-1 inFront ok/error turns call markTurnRead once each and never markTurn', () => {
    const readSpy = vi.spyOn(store, 'markTurnRead')
    const turnSpy = vi.spyOn(store, 'markTurn')
    inFront.add('s1')
    inFront.add('s2')

    clock = 10_000
    controller.observe({ type: 'agent_start', sessionId: 's1' })
    clock = 12_000
    controller.observe({ type: 'agent_end', sessionId: 's1', reason: 'ok' })
    expect(controller.list()['s1']).toStrictEqual({
      since: 12_000,
      anchorAt: 10_000,
      failed: false,
      manual: false,
      readAt: 12_000
    })

    clock = 20_000
    controller.observe({ type: 'agent_start', sessionId: 's2' })
    clock = 23_000
    controller.observe({ type: 'agent_end', sessionId: 's2', reason: 'error' })
    expect(controller.list()['s2']).toStrictEqual({
      since: 23_000,
      anchorAt: 20_000,
      failed: true,
      manual: false,
      readAt: 23_000
    })

    expect(readSpy).toHaveBeenCalledTimes(2)
    expect(readSpy).toHaveBeenNthCalledWith(1, 's1', 12_000, 10_000, false)
    expect(readSpy).toHaveBeenNthCalledWith(2, 's2', 23_000, 20_000, true)
    expect(turnSpy).not.toHaveBeenCalled()
    expect(published).toStrictEqual([
      { sessionId: 's1', unread: controller.list()['s1'] },
      { sessionId: 's2', unread: controller.list()['s2'] }
    ])
  })

  it('SC-2 transitions unread → inFront read → read → background unread on one row', () => {
    clock = 1_000
    controller.observe({ type: 'agent_start', sessionId: 's1' })
    clock = 2_000
    controller.observe({ type: 'agent_end', sessionId: 's1', reason: 'ok' })
    expect(controller.list()['s1']).toStrictEqual({
      since: 2_000,
      anchorAt: 1_000,
      failed: false,
      manual: false
    })

    inFront.add('s1')
    clock = 5_000
    controller.observe({ type: 'agent_start', sessionId: 's1' })
    clock = 8_000
    controller.observe({ type: 'agent_end', sessionId: 's1', reason: 'ok' })
    expect(controller.list()['s1']).toStrictEqual({
      since: 8_000,
      anchorAt: 5_000,
      failed: false,
      manual: false,
      readAt: 8_000
    })

    clock = 10_000
    controller.observe({ type: 'agent_start', sessionId: 's1' })
    clock = 12_000
    controller.observe({ type: 'agent_end', sessionId: 's1', reason: 'ok' })
    expect(controller.list()['s1']).toStrictEqual({
      since: 12_000,
      anchorAt: 10_000,
      failed: false,
      manual: false,
      readAt: 12_000
    })

    inFront.delete('s1')
    clock = 20_000
    controller.observe({ type: 'agent_start', sessionId: 's1' })
    clock = 25_000
    controller.observe({ type: 'agent_end', sessionId: 's1', reason: 'error' })
    expect(controller.list()['s1']).toStrictEqual({
      since: 25_000,
      anchorAt: 20_000,
      failed: true,
      manual: false
    })
    expect(Object.prototype.hasOwnProperty.call(controller.list()['s1'], 'readAt')).toBe(false)

    expect(published).toHaveLength(4)
    expect(published.map((p) => p.unread)).toStrictEqual([
      { since: 2_000, anchorAt: 1_000, failed: false, manual: false },
      { since: 8_000, anchorAt: 5_000, failed: false, manual: false, readAt: 8_000 },
      { since: 12_000, anchorAt: 10_000, failed: false, manual: false, readAt: 12_000 },
      { since: 25_000, anchorAt: 20_000, failed: true, manual: false }
    ])
    expect(published.every((p) => p.sessionId === 's1')).toBe(true)
    expect(Object.keys(controller.list())).toStrictEqual(['s1'])
  })

  it('SC-3 inFront turn read overwrites manual unread row', () => {
    store.markManual('s1', 500)
    published.length = 0
    inFront.add('s1')
    clock = 1_000
    controller.observe({ type: 'agent_start', sessionId: 's1' })
    clock = 1_500
    controller.observe({ type: 'agent_end', sessionId: 's1', reason: 'ok' })

    expect(controller.list()['s1']).toStrictEqual({
      since: 1_500,
      anchorAt: 1_000,
      failed: false,
      manual: false,
      readAt: 1_500
    })
    expect(published).toHaveLength(1)
    expect(published[0].unread).toStrictEqual(controller.list()['s1'])
  })

  it('SC-4 omits anchorAt when no agent_start or runStartedAt already consumed', () => {
    const readSpy = vi.spyOn(store, 'markTurnRead')
    for (const id of ['s1', 's2', 's3']) inFront.add(id)

    clock = 7_777
    controller.observe({ type: 'agent_end', sessionId: 's1', reason: 'ok' })
    const s1 = controller.list()['s1']
    expect(s1).toStrictEqual({ since: 7_777, failed: false, manual: false, readAt: 7_777 })
    expect(Object.prototype.hasOwnProperty.call(s1, 'anchorAt')).toBe(false)

    clock = 8_888
    controller.observe({ type: 'agent_end', sessionId: 's2', reason: 'error' })
    expect(controller.list()['s2']).toStrictEqual({
      since: 8_888,
      failed: true,
      manual: false,
      readAt: 8_888
    })

    clock = 10_000
    controller.observe({ type: 'agent_start', sessionId: 's3' })
    clock = 11_000
    controller.observe({ type: 'agent_end', sessionId: 's3', reason: 'ok' })
    clock = 12_000
    controller.observe({ type: 'agent_end', sessionId: 's3', reason: 'ok' })
    expect(controller.list()['s3']).toStrictEqual({
      since: 12_000,
      failed: false,
      manual: false,
      readAt: 12_000
    })

    expect(readSpy).toHaveBeenNthCalledWith(1, 's1', 7_777, null, false)
    expect(readSpy).toHaveBeenNthCalledWith(2, 's2', 8_888, null, true)
    expect(readSpy).toHaveBeenNthCalledWith(3, 's3', 11_000, 10_000, false)
    expect(readSpy).toHaveBeenNthCalledWith(4, 's3', 12_000, null, false)
  })

  it('SC-5 exclusions (aborted, non-row, ephemeral, chromeTab, driven) never write or publish', () => {
    sessions.set('eph-1', makeSession('eph-1'))
    ephIds.add('eph-1')
    sessions.set(
      'ct-1',
      makeSession('ct-1', {
        settings: { chromeTab: { installId: 'i', runId: 'r', tabId: 0 } }
      })
    )
    sessions.set('drv-p', makeSession('drv-p'))
    sessions.set('drv-s', makeSession('drv-s'))

    store.markTurn('s1', 111, 100, false)
    store.markTurn('s2', 222, 200, true)
    const before = store.findAll()

    const turnSpy = vi.spyOn(store, 'markTurn')
    const readSpy = vi.spyOn(store, 'markTurnRead')
    const cases: Array<{ id: string; reason: 'ok' | 'error' | 'aborted'; origin?: InputOrigin }> = [
      { id: 's1', reason: 'aborted' },
      { id: 'not-in-sessions', reason: 'ok' },
      { id: 'eph-1', reason: 'ok' },
      { id: 'eph-1', reason: 'error' },
      { id: 'ct-1', reason: 'ok' },
      { id: 'drv-p', reason: 'ok', origin: { kind: 'parent-session', sessionId: 'p' } },
      { id: 'drv-p', reason: 'error', origin: { kind: 'parent-session', sessionId: 'p' } },
      {
        id: 'drv-s',
        reason: 'ok',
        origin: { kind: 'session', sessionId: 'q', unattended: true }
      }
    ]

    for (const front of [false, true]) {
      for (const withStart of [false, true]) {
        for (const c of cases) {
          if (front) inFront.add(c.id)
          else inFront.delete(c.id)
          if (c.origin) origins.set(c.id, c.origin)
          else origins.delete(c.id)
          if (withStart) {
            clock += 10
            controller.observe({ type: 'agent_start', sessionId: c.id })
          }
          clock += 50
          controller.observe({ type: 'agent_end', sessionId: c.id, reason: c.reason })
        }
      }
    }

    expect(turnSpy).not.toHaveBeenCalled()
    expect(readSpy).not.toHaveBeenCalled()
    expect(published).toHaveLength(0)
    expect(store.findAll()).toStrictEqual(before)
  })

  it('SC-6 non-driving origins and invalid chromeTab write read rows under inFront', () => {
    sessions.set('trig', makeSession('trig'))
    sessions.set('loc', makeSession('loc'))
    sessions.set(
      'tab-neg',
      makeSession('tab-neg', {
        settings: { chromeTab: { installId: 'i', runId: 'r', tabId: -1 } }
      })
    )
    origins.set('trig', { kind: 'trigger', trigger: 't', bot: 'b' })
    origins.set('loc', { kind: 'local' })

    const expected = {
      since: 2_000,
      anchorAt: 1_000,
      failed: false,
      manual: false,
      readAt: 2_000
    }
    for (const id of ['trig', 'loc', 's1', 'tab-neg']) {
      inFront.add(id)
      clock = 1_000
      controller.observe({ type: 'agent_start', sessionId: id })
      clock = 2_000
      controller.observe({ type: 'agent_end', sessionId: id, reason: 'ok' })
      expect(controller.list()[id]).toStrictEqual(expected)
    }
    expect(published).toHaveLength(4)
  })

  it('SC-7 samples inFront at agent_end time, keeps interleaved anchors separate, ignores ask_count', () => {
    clock = 1_000
    controller.observe({ type: 'agent_start', sessionId: 's1' })
    inFront.add('s1')
    clock = 2_000
    controller.observe({ type: 'agent_end', sessionId: 's1', reason: 'ok' })
    expect(controller.list()['s1']).toStrictEqual({
      since: 2_000,
      anchorAt: 1_000,
      failed: false,
      manual: false,
      readAt: 2_000
    })

    inFront.add('s2')
    clock = 3_000
    controller.observe({ type: 'agent_start', sessionId: 's2' })
    inFront.delete('s2')
    clock = 4_000
    controller.observe({ type: 'agent_end', sessionId: 's2', reason: 'ok' })
    expect(controller.list()['s2']).toStrictEqual({
      since: 4_000,
      anchorAt: 3_000,
      failed: false,
      manual: false
    })
    expect(Object.prototype.hasOwnProperty.call(controller.list()['s2'], 'readAt')).toBe(false)

    inFront.add('s3')
    inFront.add('s4')
    clock = 5_000
    controller.observe({ type: 'agent_start', sessionId: 's3' })
    clock = 6_000
    controller.observe({ type: 'agent_start', sessionId: 's4' })
    clock = 6_500
    controller.observe({ type: 'ask_count', sessionId: 's3', count: 2 })
    expect(published).toHaveLength(2)
    clock = 7_000
    controller.observe({ type: 'agent_end', sessionId: 's3', reason: 'ok' })
    clock = 8_000
    controller.observe({ type: 'agent_end', sessionId: 's4', reason: 'ok' })

    expect(controller.list()['s3']).toStrictEqual({
      since: 7_000,
      anchorAt: 5_000,
      failed: false,
      manual: false,
      readAt: 7_000
    })
    expect(controller.list()['s4']).toStrictEqual({
      since: 8_000,
      anchorAt: 6_000,
      failed: false,
      manual: false,
      readAt: 8_000
    })
    expect(published).toHaveLength(4)
  })

  it('SC-8 setStore(null) under inFront neither throws, publishes nor backfills after reattach', () => {
    controller.setStore(null)
    inFront.add('s1')
    clock = 1_000
    expect(() => controller.observe({ type: 'agent_start', sessionId: 's1' })).not.toThrow()
    clock = 2_000
    expect(() =>
      controller.observe({ type: 'agent_end', sessionId: 's1', reason: 'ok' })
    ).not.toThrow()
    expect(published).toHaveLength(0)

    controller.setStore(store)
    expect(controller.list()).toStrictEqual({})
    expect(store.findAll()).toStrictEqual({})
    expect(published).toHaveLength(0)
  })
})

describe.each(['sqlite', 'memory'] as const)('AsyncSessionDayPromptService (%s)', (mode) => {
  let raw: DatabaseSync | undefined
  let sessions: Map<string, Session>
  let touched: string[]
  let service: AsyncSessionDayPromptService

  beforeEach(async () => {
    sessions = new Map([
      ['s1', makeSession('s1', { lastActiveAt: 2000 })],
      ['s2', makeSession('s2', { lastActiveAt: 5000 })],
      ['hidden', makeSession('hidden', { projectId: KNOWLEDGE_BUILTIN_PROJECT_ID })],
      [
        'tab1',
        makeSession('tab1', {
          settings: { chromeTab: { installId: 'inst-1', runId: 'run-1', tabId: 1 } }
        })
      ]
    ])
    touched = []

    let repo: SessionDayPromptSqliteDao | InMemorySessionDayPromptDao
    if (mode === 'sqlite') {
      raw = new DatabaseSync(':memory:')
      const sqliteDb = new NodeSqliteDb(raw)
      await migrateAppDatabase(sqliteDb)
      for (const s of sessions.values()) {
        raw
          .prepare(
            'INSERT INTO sessions (id, title, projectId, parentId, settings, storageKind, createdAt, updatedAt, lastActiveAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
          )
          .run(
            s.id,
            s.title,
            s.projectId ?? null,
            s.parentId ?? null,
            JSON.stringify(s.settings),
            s.storageKind ?? null,
            s.createdAt,
            s.updatedAt,
            s.lastActiveAt
          )
      }
      repo = new SessionDayPromptSqliteDao(sqliteDb)
    } else {
      repo = new InMemorySessionDayPromptDao((id) => sessions.get(id))
    }

    service = new AsyncSessionDayPromptService(repo, {
      pickChromeTabSettings: (id) => {
        const s = sessions.get(id)
        return s ? { chromeTab: s.settings.chromeTab } : undefined
      },
      touchActive: (id) => {
        touched.push(id)
      }
    })
  })

  afterEach(() => {
    if (raw?.isOpen) raw.close()
  })

  it('records created & user entries, filters hidden/chromeTab sessions, and queries calendar accurately', async () => {
    const t1 = new Date(2026, 9, 15, 9, 0, 0).getTime()
    const t2 = new Date(2026, 9, 15, 11, 0, 0).getTime()
    const day = localDayKey(t1)

    await service.recordSessionCreated('s1', t1)
    await service.recordUserEntry('s1', 10, t1 + 1000, 'local')
    await service.recordUserEntry('s1', 10, t1 + 2000, 'local') // duplicate ignored
    await service.recordUserEntry('s2', 20, t2, 'trigger')
    await service.recordUserEntry('hidden', 30, t2, 'local')
    await service.recordUserEntry('tab1', 40, t2, 'chrome')

    expect(touched).toEqual(['s1', 's2', 'hidden'])
    expect(await service.daysInMonth(2026, 10)).toEqual([day])
    expect((await service.sessionsOnDay(day)).map((s) => s.id)).toEqual(['s2', 's1'])
    expect(await service.activeSessionsOnDay(day)).toBe(1) // s1 only (s2 is trigger, hidden excluded)
    expect(await service.firstEntryOnDay('s1', day)).toBe('10')
    expect(await service.firstEntryOnDay('tab1', day)).toBeNull()

    const between = await service.sessionsActiveBetween(day, day)
    expect(between.map((r) => ({ id: r.session.id, origins: r.origins }))).toEqual([
      { id: 's2', origins: ['trigger'] },
      { id: 's1', origins: ['local'] }
    ])

    await service.forgetSession('s1')
    expect((await service.sessionsOnDay(day)).map((s) => s.id)).toEqual(['s2'])
  })
})

describe('ST-U01 & ST-C01 知识库管理员临时会话的未读与日历隔离', () => {
  const LIBRARIAN_SETTINGS = {
    knowledgeLibrarian: {
      bundle: 'kb-notes',
      baseAlias: 'notes',
      label: 'Notes',
      folderDescriptions: true
    }
  }

  it('ST-U01 SyncSessionUnreadController：注入 isEphemeral 时，活跃与已退役管理员临时会话均不写未读、不 publish；普通持久会话正常', () => {
    const raw = new DatabaseSync(':memory:')
    try {
      const store = createSqliteSyncStore(raw)
      const ephemeral = new EphemeralSessionStore<Session>()
      const persisted = new Map<string, Session>([['normal-1', makeSession('normal-1')]])
      const libActive = makeSession('lib-active', { settings: LIBRARIAN_SETTINGS })
      const libRetired = makeSession('lib-retired', { settings: LIBRARIAN_SETTINGS })
      ephemeral.rows.set(libActive.id, libActive)
      ephemeral.rows.set(libRetired.id, libRetired)
      ephemeral.rows.delete(libRetired.id)
      ephemeral.retired.add(libRetired.id)

      const published: Array<{ id: string; unread: SessionUnread | null }> = []
      let clock = 10_000
      const controller = new SyncSessionUnreadController(store, {
        // 即使会话查询能看到临时会话，isEphemeral 仍必须拦截未读写入
        isSessionRow: (id) => persisted.has(id) || ephemeral.has(id) || ephemeral.retired.has(id),
        isEphemeral: (id) => ephemeral.has(id) || ephemeral.retired.has(id),
        isSessionInFront: () => false,
        publish: (id, unread) => published.push({ id, unread }),
        now: () => clock
      })

      for (const id of [libActive.id, libRetired.id]) {
        clock += 100
        controller.observe({ type: 'agent_start', sessionId: id })
        clock += 200
        controller.observe({ type: 'agent_end', sessionId: id, reason: 'ok' })
        clock += 100
        controller.observe({ type: 'agent_start', sessionId: id })
        clock += 200
        controller.observe({ type: 'agent_end', sessionId: id, reason: 'error' })
        controller.markUnread(id)
      }

      expect(controller.list()).toStrictEqual({})
      expect(store.findAll()).toStrictEqual({})
      expect(published).toHaveLength(0)

      // 对照：普通持久会话正常记未读与 publish
      clock = 20_000
      controller.observe({ type: 'agent_start', sessionId: 'normal-1' })
      clock = 21_000
      controller.observe({ type: 'agent_end', sessionId: 'normal-1', reason: 'ok' })
      expect(controller.list()['normal-1']).toStrictEqual({
        since: 21_000,
        anchorAt: 20_000,
        failed: false,
        manual: false
      })
      expect(published).toHaveLength(1)
      expect(published[0].id).toBe('normal-1')
    } finally {
      raw.close()
    }
  })

  it.each(['sqlite', 'memory'] as const)(
    'ST-U01 AsyncSessionUnreadController (%s)：注入 isEphemeral 时，活跃与已退役管理员临时会话均不写未读、不 publish；普通持久会话正常',
    async (mode) => {
      let raw: DatabaseSync | undefined
      let repo: AsyncSessionUnreadRepository
      if (mode === 'sqlite') {
        raw = new DatabaseSync(':memory:')
        const db = new NodeSqliteDb(raw)
        await migrateAppDatabase(db)
        repo = new SessionUnreadSqliteDao(db)
      } else {
        repo = new InMemorySessionUnreadStore()
      }

      try {
        const ephemeral = new EphemeralSessionStore<Session>()
        const persisted = new Map<string, Session>([['normal-1', makeSession('normal-1')]])
        const libActive = makeSession('lib-active', { settings: LIBRARIAN_SETTINGS })
        const libRetired = makeSession('lib-retired', { settings: LIBRARIAN_SETTINGS })
        ephemeral.rows.set(libActive.id, libActive)
        ephemeral.rows.set(libRetired.id, libRetired)
        ephemeral.rows.delete(libRetired.id)
        ephemeral.retired.add(libRetired.id)

        const published: Array<{ id: string; unread: SessionUnread | null }> = []
        let clock = 10_000
        const controller = new AsyncSessionUnreadController(repo, {
          isSessionRow: (id) => persisted.has(id) || ephemeral.has(id) || ephemeral.retired.has(id),
          isEphemeral: (id) => ephemeral.has(id) || ephemeral.retired.has(id),
          isSessionInFront: () => false,
          publish: (id, unread) => published.push({ id, unread }),
          now: () => clock
        })
        await controller.initialize()

        for (const id of [libActive.id, libRetired.id]) {
          clock += 100
          await controller.observe({ type: 'agent_start', sessionId: id })
          clock += 200
          await controller.observe({ type: 'agent_end', sessionId: id, reason: 'ok' })
          clock += 100
          await controller.observe({ type: 'agent_start', sessionId: id })
          clock += 200
          await controller.observe({ type: 'agent_end', sessionId: id, reason: 'error' })
          await controller.markUnread(id)
        }
        await controller.flush()

        expect(controller.list()).toStrictEqual({})
        expect(await repo.findAll()).toStrictEqual({})
        expect(published).toHaveLength(0)

        // 对照：普通持久会话正常记未读与 publish
        clock = 30_000
        await controller.observe({ type: 'agent_start', sessionId: 'normal-1' })
        clock = 31_000
        await controller.observe({ type: 'agent_end', sessionId: 'normal-1', reason: 'ok' })
        await controller.flush()
        expect(controller.list()['normal-1']).toStrictEqual({
          since: 31_000,
          anchorAt: 30_000,
          failed: false,
          manual: false
        })
        expect(published).toHaveLength(1)
        expect(published[0].id).toBe('normal-1')
      } finally {
        if (raw?.isOpen) raw.close()
      }
    }
  )

  it.each(['sqlite', 'memory'] as const)(
    'ST-C01 isSessionOnCalendar & AsyncSessionDayPromptService (%s)：拒绝临时管理员会话入账且不调 touchActive；普通持久会话正常',
    async (mode) => {
      const ephemeral = new EphemeralSessionStore<Session>()
      const libActive = makeSession('lib-active', { settings: LIBRARIAN_SETTINGS })
      const libRetired = makeSession('lib-retired', { settings: LIBRARIAN_SETTINGS })
      const normal = makeSession('normal-1', { lastActiveAt: 4000 })
      ephemeral.rows.set(libActive.id, libActive)
      ephemeral.rows.set(libRetired.id, libRetired)
      ephemeral.rows.delete(libRetired.id)
      ephemeral.retired.add(libRetired.id)
      const persisted = new Map<string, Session>([[normal.id, normal]])

      let raw: DatabaseSync | undefined
      let repo: SessionDayPromptSqliteDao | InMemorySessionDayPromptDao
      if (mode === 'sqlite') {
        raw = new DatabaseSync(':memory:')
        const sqliteDb = new NodeSqliteDb(raw)
        await migrateAppDatabase(sqliteDb)
        raw
          .prepare(
            'INSERT INTO sessions (id, title, projectId, parentId, settings, storageKind, createdAt, updatedAt, lastActiveAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
          )
          .run(
            normal.id,
            normal.title,
            normal.projectId ?? null,
            normal.parentId ?? null,
            JSON.stringify(normal.settings),
            normal.storageKind ?? null,
            normal.createdAt,
            normal.updatedAt,
            normal.lastActiveAt
          )
        repo = new SessionDayPromptSqliteDao(sqliteDb)
      } else {
        repo = new InMemorySessionDayPromptDao((id) => persisted.get(id))
      }

      try {
        const touched: string[] = []
        const deps = {
          isEphemeral: (id: string) => ephemeral.has(id) || ephemeral.retired.has(id),
          pickChromeTabSettings: (id: string) => {
            const s = persisted.get(id) ?? ephemeral.rows.get(id)
            return s ? { chromeTab: s.settings.chromeTab } : undefined
          },
          touchActive: (id: string) => {
            touched.push(id)
          }
        }
        const service = new AsyncSessionDayPromptService(repo, deps)

        expect(isSessionOnCalendar(deps, libActive.id)).toBe(false)
        expect(isSessionOnCalendar(deps, libRetired.id)).toBe(false)
        expect(isSessionOnCalendar(deps, normal.id)).toBe(true)

        const ts = new Date(2026, 9, 20, 10, 0, 0).getTime()
        const day = localDayKey(ts)

        expect(await service.recordSessionCreated(libActive.id, ts)).toBe(false)
        expect(await service.recordUserEntry(libActive.id, 1, ts + 1000, 'local')).toBe(false)
        expect(await service.recordSessionCreated(libRetired.id, ts)).toBe(false)
        expect(await service.recordUserEntry(libRetired.id, 2, ts + 2000, 'local')).toBe(false)
        expect(touched).toEqual([])
        expect(await service.daysInMonth(2026, 10)).toEqual([])
        expect(await service.sessionsOnDay(day)).toEqual([])
        expect(await service.activeSessionsOnDay(day)).toBe(0)
        expect(await service.firstEntryOnDay(libActive.id, day)).toBeNull()

        // 对照：普通持久会话正常入账并触发 touchActive
        expect(await service.recordSessionCreated(normal.id, ts)).toBe(true)
        expect(await service.recordUserEntry(normal.id, 10, ts + 3000, 'local')).toBe(true)
        expect(touched).toEqual([normal.id])
        expect(await service.daysInMonth(2026, 10)).toEqual([day])
        expect((await service.sessionsOnDay(day)).map((s) => s.id)).toEqual([normal.id])
        expect(await service.activeSessionsOnDay(day)).toBe(1)
        expect(await service.firstEntryOnDay(normal.id, day)).toBe('10')
      } finally {
        if (raw?.isOpen) raw.close()
      }
    }
  )
})
