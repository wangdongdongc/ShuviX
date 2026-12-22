/**
 * ST-02: 桌面端 `runMigrations` 全量（v0 → v45）与增量（v44 → v45）升级至 v45，
 * 以及重复执行幂等返回 0。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DatabaseSync } from 'node:sqlite'

vi.mock('../../logger', () => ({
  createLogger: () => ({ info: () => {}, warn: () => {}, error: () => {} })
}))

import { migrations, runMigrations } from '../migrations'

type Db = Parameters<(typeof migrations)[number]['up']>[0]
type Row = Record<string, unknown>

afterEach(() => {
  vi.restoreAllMocks()
})

function betterSqliteShim(db: DatabaseSync): Parameters<typeof runMigrations>[0] {
  return {
    prepare: (sql: string) => db.prepare(sql),
    exec: (sql: string) => db.exec(sql),
    pragma: (source: string, opts?: { simple?: boolean }) => {
      if (source.includes('=')) {
        db.exec(`PRAGMA ${source}`)
        return []
      }
      const row = db.prepare(`PRAGMA ${source}`).get() as Row
      return opts?.simple ? Object.values(row)[0] : [row]
    },
    transaction: (fn: () => void) => () => {
      db.exec('BEGIN')
      try {
        fn()
        db.exec('COMMIT')
      } catch (err) {
        db.exec('ROLLBACK')
        throw err
      }
    }
  } as unknown as Parameters<typeof runMigrations>[0]
}

const userVersion = (db: DatabaseSync): number =>
  (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version

describe('ST-02: desktop runMigrations to v45 (ssh_credentials)', () => {
  it('upgrades a fresh database from v0 to v45 and returns 0 on rerun', () => {
    const db = new DatabaseSync(':memory:')
    try {
      const shim = betterSqliteShim(db)
      const applied = runMigrations(shim)
      const latest = migrations.at(-1)!.version

      expect(latest).toBeGreaterThanOrEqual(45)
      expect(applied).toBe(latest)
      expect(userVersion(db)).toBe(latest)

      const columns = db.prepare('PRAGMA table_info(ssh_credentials)').all() as Array<{
        name: string
      }>
      expect(columns.map((c) => c.name)).toEqual([
        'id',
        'name',
        'host',
        'port',
        'username',
        'authType',
        'privateKey',
        'passphrase',
        'password',
        'jumpHostId',
        'description',
        'createdAt',
        'updatedAt'
      ])

      // Rerun is idempotent and applies 0 migrations
      expect(runMigrations(shim)).toBe(0)
      expect(userVersion(db)).toBe(latest)
    } finally {
      db.close()
    }
  })

  it('upgrades incrementally from v44 to v45 preserving existing rows and returns 0 on rerun', () => {
    const db = new DatabaseSync(':memory:')
    try {
      for (const m of migrations) {
        if (m.version > 44) break
        m.up(db as unknown as Db)
      }
      db.exec('PRAGMA user_version = 44')
      db.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run('general.theme', 'dark')

      const shim = betterSqliteShim(db)
      const latest = migrations.at(-1)!.version
      expect(runMigrations(shim)).toBe(latest - 44)
      expect(userVersion(db)).toBe(latest)

      const tableExists = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'ssh_credentials'")
        .get() as { name: string } | undefined
      expect(tableExists?.name).toBe('ssh_credentials')

      const setting = db
        .prepare('SELECT value FROM settings WHERE key = ?')
        .get('general.theme') as { value: string } | undefined
      expect(setting?.value).toBe('dark')

      expect(runMigrations(shim)).toBe(0)
    } finally {
      db.close()
    }
  })
})
