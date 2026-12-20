import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import type { SqliteDatabase, SqliteExecutor, SqliteValue } from '@earendil-works/chord/sqlite'
import { describe, expect, it } from 'vitest'
import {
  AsyncFileLibrarySqliteDao,
  FileLibrarySqliteDao,
  InMemoryFileLibraryDao,
  buildLibraryTimelineEntries,
  buildLibraryTimelineView,
  buildSessionMentions,
  migrateAppDatabase,
  type SyncFileLibrarySqlite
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
  async transaction<T>(fn: (tx: SqliteExecutor) => Promise<T>): Promise<T> {
    return fn(this)
  }
  async close(): Promise<void> {
    if (this.raw.isOpen) this.raw.close()
  }
}

async function createV44Db(): Promise<{
  sync: SyncFileLibrarySqlite
  async: SqliteDatabase
  close: () => void
}> {
  const raw = new DatabaseSync(':memory:')
  const asyncDb = new NodeSqliteDb(raw)
  await migrateAppDatabase(asyncDb)
  const sync: SyncFileLibrarySqlite = {
    query: <T>(sql: string, params: readonly unknown[] = []): T[] =>
      raw.prepare(sql).all(...(params as SQLInputValue[])) as T[],
    run: (sql: string, params: readonly unknown[] = []) => {
      const res = raw.prepare(sql).run(...(params as SQLInputValue[]))
      return { changes: Number(res.changes ?? 0) }
    }
  }
  return { sync, async: asyncDb, close: () => raw.close() }
}

describe('FileLibrary shared SQLite + InMemory parity', () => {
  it('timeline dedupes per (item, session) and deletes session links identically across backends', async () => {
    const { sync, async: asyncDb, close } = await createV44Db()
    try {
      const syncDao = new FileLibrarySqliteDao(sync)
      const asyncDao = new AsyncFileLibrarySqliteDao(asyncDb)
      const memDao = new InMemoryFileLibraryDao()

      const item = {
        id: 'lib-1',
        name: 'diagram.png',
        storage: 'managed' as const,
        kind: 'image' as const,
        source: 'import' as const,
        sha256: 'abc123',
        size: 1024,
        mime: 'image/png',
        fileName: 'diagram.png',
        width: 800,
        height: 600,
        createdAt: 1000
      }
      const link = {
        itemId: 'lib-1',
        targetType: 'session' as const,
        targetId: 'sess-1',
        relation: 'sent' as const,
        origin: 'derived' as const,
        context: null,
        createdAt: 2000
      }

      syncDao.insertItem(item)
      syncDao.addLink(link)
      await memDao.insertItem(item)
      await memDao.addLink(link)

      const sqliteRows = await asyncDao.timeline(50)
      const memRows = await memDao.timeline(50)
      expect(sqliteRows).toEqual(memRows)

      const view = buildLibraryTimelineView(
        buildLibraryTimelineEntries(sqliteRows, () => true),
        (id) => (id === 'sess-1' ? { title: 'Main Chat', projectId: 'p1' } : undefined),
        (pid) => (pid === 'p1' ? 'ShuviX' : undefined)
      )
      expect(view.entries).toHaveLength(1)
      expect(view.sessions['sess-1']).toEqual({ title: 'Main Chat', projectName: 'ShuviX' })

      expect(await asyncDao.deleteLinksOfTarget('session', 'sess-1')).toBe(1)
      expect(await memDao.deleteLinksOfTarget('session', 'sess-1')).toBe(1)
      expect((await asyncDao.timeline(50))[0]?.sessionId).toBeNull()
      expect((await memDao.timeline(50))[0]?.sessionId).toBeNull()
    } finally {
      close()
    }
  })

  it('buildSessionMentions excludes current session, sorts by lastActiveAt DESC, and resolves project/parent', () => {
    const mentions = buildSessionMentions(
      [
        { id: 's1', title: 'Current', projectId: 'p1', lastActiveAt: 300 },
        { id: 's2', title: 'Older', projectId: 'p1', lastActiveAt: 100 },
        { id: 's3', title: 'Child', projectId: null, parentId: 's1', lastActiveAt: 200 }
      ],
      's1',
      (pid) => (pid === 'p1' ? 'Alpha' : undefined)
    )
    expect(mentions).toEqual([
      { id: 's3', title: 'Child', parentTitle: 'Current', lastActiveAt: 200 },
      { id: 's2', title: 'Older', projectName: 'Alpha', lastActiveAt: 100 }
    ])
  })
})
