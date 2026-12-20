import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import type { SqliteDatabase, SqliteExecutor, SqliteValue } from '@earendil-works/chord/sqlite'
import { KNOWLEDGE_BUILTIN_PROJECT_ID } from '@shuvix/chat-protocol/knowledge'
import {
  AsyncSessionDayPromptService,
  AsyncSessionUnreadController,
  InMemorySessionDayPromptDao,
  InMemorySessionUnreadStore,
  SessionDayPromptSqliteDao,
  SessionPresenceTracker,
  SessionUnreadSqliteDao,
  localDayKey,
  migrateAppDatabase,
  type Session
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

describe.each(['sqlite', 'memory'] as const)('AsyncSessionUnreadController (%s)', (mode) => {
  let raw: DatabaseSync | undefined
  let db: NodeSqliteDb | undefined
  let sessions: Map<string, Session>
  let inFront: Set<string>
  let published: Array<{ sessionId: string; unread: unknown }>
  let clock: number
  let controller: AsyncSessionUnreadController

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

    let repo: SessionUnreadSqliteDao | InMemorySessionUnreadStore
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
      pickChromeTabSettings: (id) => {
        const s = sessions.get(id)
        return s ? { chromeTab: s.settings.chromeTab } : undefined
      },
      isSessionInFront: (id) => inFront.has(id),
      publish: (sessionId, unread) => published.push({ sessionId, unread }),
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

    // In-front turn end does not mark unread
    inFront.add('s2')
    controller.observe({ type: 'agent_start', sessionId: 's2' })
    await controller.observe({ type: 'agent_end', sessionId: 's2', reason: 'ok' })
    expect(controller.list()['s2']).toBeUndefined()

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

    // Reload from SQLite preserves exact state
    if (mode === 'sqlite' && db) {
      const reloaded = new AsyncSessionUnreadController(new SessionUnreadSqliteDao(db), {
        isSessionRow: (id) => sessions.has(id),
        isSessionInFront: () => false,
        publish: () => {}
      })
      await reloaded.initialize()
      expect(reloaded.list()['s1']).toEqual(controller.list()['s1'])
    }

    // forgetSession removes row
    await controller.forgetSession('s1')
    expect(controller.list()['s1']).toBeUndefined()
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
