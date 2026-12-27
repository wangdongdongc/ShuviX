import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import type { SqliteDatabase, SqliteExecutor, SqliteValue } from '@earendil-works/chord/sqlite'
import { describe, expect, it, vi } from 'vitest'
import {
  AsyncDbCredentialSqliteDao,
  AsyncSshCredentialSqliteDao,
  InMemoryDbCredentialDao,
  InMemorySshCredentialDao,
  SshCredentialSqliteDao,
  migrateAppDatabase,
  type AsyncSecretBoxCodec,
  type SecretBoxCodec,
  type SshCredentialRecord,
  type SshCredentialSafeRecord,
  type SyncAuxSqlite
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

function createPrefixCodec(): SecretBoxCodec & {
  encryptSpy: ReturnType<typeof vi.fn<(plaintext: string) => string>>
} {
  const encryptSpy = vi.fn((plaintext: string) => (plaintext ? `enc:${plaintext}` : ''))
  return {
    encryptSpy,
    encrypt: (plaintext) => encryptSpy(plaintext),
    decryptOrEmpty: (stored) => (stored.startsWith('enc:') ? stored.slice(4) : '')
  }
}

function createAsyncPrefixCodec(): AsyncSecretBoxCodec & {
  encryptSpy: ReturnType<typeof vi.fn<(plaintext: string) => Promise<string>>>
} {
  const encryptSpy = vi.fn(async (plaintext: string) => (plaintext ? `aenc:${plaintext}` : ''))
  return {
    encryptSpy,
    encrypt: (plaintext) => encryptSpy(plaintext),
    decryptOrEmpty: async (stored) => (stored.startsWith('aenc:') ? stored.slice(5) : '')
  }
}

async function createMigratedDb(options?: { foreignKeys?: boolean }): Promise<{
  raw: DatabaseSync
  sync: SyncAuxSqlite
  async: SqliteDatabase
  close: () => void
}> {
  const raw = new DatabaseSync(':memory:')
  if (options?.foreignKeys) {
    raw.exec('PRAGMA foreign_keys = ON')
  }
  const asyncDb = new NodeSqliteDb(raw)
  await migrateAppDatabase(asyncDb)
  const sync: SyncAuxSqlite = {
    query: <T>(sql: string, params: readonly unknown[] = []): T[] =>
      raw.prepare(sql).all(...(params as SQLInputValue[])) as T[],
    run: (sql: string, params: readonly unknown[] = []) => {
      const res = raw.prepare(sql).run(...(params as SQLInputValue[]))
      return { changes: Number(res.changes ?? 0) }
    }
  }
  return { raw, sync, async: asyncDb, close: () => raw.close() }
}

interface UnifiedSshDao {
  findAllSafe(): Promise<SshCredentialSafeRecord[]>
  findById(id: string): Promise<SshCredentialRecord | undefined>
  insert(
    id: string,
    credential: Partial<SshCredentialRecord> & { name: string; host: string; username: string }
  ): Promise<void>
  update(id: string, fields: Partial<SshCredentialRecord>): Promise<void>
  deleteById(id: string): Promise<void>
}

interface SshBackendFixture {
  label: string
  create: (opts?: { foreignKeys?: boolean }) => Promise<{
    dao: UnifiedSshDao
    close: () => void
  }>
}

const SSH_BACKENDS: SshBackendFixture[] = [
  {
    label: 'SshCredentialSqliteDao',
    create: async (opts) => {
      const { sync, close } = await createMigratedDb(opts)
      const inner = new SshCredentialSqliteDao(sync, createPrefixCodec())
      return {
        dao: {
          findAllSafe: async () => inner.findAllSafe(),
          findById: async (id) => inner.findById(id),
          insert: async (id, cred) => inner.insert(id, cred),
          update: async (id, fields) => inner.update(id, fields),
          deleteById: async (id) => inner.deleteById(id)
        },
        close
      }
    }
  },
  {
    label: 'AsyncSshCredentialSqliteDao',
    create: async (opts) => {
      const { async: asyncDb, close } = await createMigratedDb(opts)
      const dao = new AsyncSshCredentialSqliteDao(asyncDb, createAsyncPrefixCodec())
      return { dao, close }
    }
  },
  {
    label: 'InMemorySshCredentialDao',
    create: async () => ({
      dao: new InMemorySshCredentialDao(),
      close: () => {}
    })
  }
]

describe('ST-01: migrateAppDatabase v44 baseline -> v45 ssh_credentials', () => {
  it('initializes empty database to user_version 45 with ssh_credentials table and is idempotent', async () => {
    const raw = new DatabaseSync(':memory:')
    const asyncDb = new NodeSqliteDb(raw)
    try {
      const version1 = await migrateAppDatabase(asyncDb)
      expect(version1).toBeGreaterThanOrEqual(45)

      const pragmaRow = raw.prepare('PRAGMA user_version').get() as { user_version: number }
      expect(pragmaRow.user_version).toBe(version1)

      const columns = raw.prepare('PRAGMA table_info(ssh_credentials)').all() as Array<{
        name: string
        type: string
        notnull: number
        pk: number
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

      // Re-running migration is idempotent
      const version2 = await migrateAppDatabase(asyncDb)
      expect(version2).toBe(version1)
    } finally {
      raw.close()
    }
  })
})

describe.each(SSH_BACKENDS)('SSH DAO parity ($label)', ({ create }) => {
  it('ST-03: supports full CRUD (key+passphrase, key-only, password, default port 22, trim, partial update, delete)', async () => {
    const { dao, close } = await create()
    try {
      await dao.insert('ssh-1', {
        name: '  prod-api  ',
        host: ' 10.0.0.10 ',
        username: ' deploy ',
        authType: 'key',
        privateKey: '-----BEGIN KEY-----\nabc\n-----END KEY-----',
        passphrase: 'pass-1',
        description: '  production api  '
      })
      await dao.insert('ssh-2', {
        name: 'staging',
        host: '10.0.0.11',
        port: 2222,
        username: 'ubuntu',
        authType: 'key',
        privateKey: 'key-no-pass'
      })
      await dao.insert('ssh-3', {
        name: 'legacy',
        host: '10.0.0.12',
        username: 'root',
        authType: 'password',
        password: 'pw-secret'
      })

      const safeList = await dao.findAllSafe()
      expect(safeList).toHaveLength(3)

      expect(safeList[0]).toMatchObject({
        id: 'ssh-1',
        name: 'prod-api',
        host: '10.0.0.10',
        port: 22,
        username: 'deploy',
        authType: 'key',
        hasPrivateKey: true,
        hasPassphrase: true,
        hasPassword: false,
        jumpHostId: null,
        description: 'production api'
      })
      expect(safeList[1]).toMatchObject({
        id: 'ssh-2',
        port: 2222,
        hasPrivateKey: true,
        hasPassphrase: false,
        hasPassword: false
      })
      expect(safeList[2]).toMatchObject({
        id: 'ssh-3',
        port: 22,
        authType: 'password',
        hasPrivateKey: false,
        hasPassphrase: false,
        hasPassword: true
      })

      const full1 = await dao.findById('ssh-1')
      expect(full1).toMatchObject({
        id: 'ssh-1',
        name: 'prod-api',
        privateKey: '-----BEGIN KEY-----\nabc\n-----END KEY-----',
        passphrase: 'pass-1',
        password: ''
      })

      // Partial update preserves untouched fields
      await dao.update('ssh-1', { port: 2200, description: '  updated desc  ' })
      const afterPartial = await dao.findById('ssh-1')
      expect(afterPartial).toMatchObject({
        name: 'prod-api',
        host: '10.0.0.10',
        port: 2200,
        privateKey: '-----BEGIN KEY-----\nabc\n-----END KEY-----',
        passphrase: 'pass-1',
        description: 'updated desc'
      })

      // Empty update is a no-op
      await dao.update('ssh-1', {})
      expect((await dao.findById('ssh-1'))?.port).toBe(2200)

      // Delete
      await dao.deleteById('ssh-2')
      expect(await dao.findById('ssh-2')).toBeUndefined()
      expect((await dao.findAllSafe()).map((r) => r.id)).toEqual(['ssh-1', 'ssh-3'])
    } finally {
      close()
    }
  })

  it('ST-05: trims alias, rejects empty/whitespace and duplicate names, allows keeping own name', async () => {
    const { dao, close } = await create()
    try {
      await expect(dao.insert('a', { name: '', host: 'h', username: 'u' })).rejects.toThrow(
        /alias is required/i
      )
      await expect(dao.insert('a', { name: '   ', host: 'h', username: 'u' })).rejects.toThrow(
        /alias is required/i
      )

      await dao.insert('a', { name: '  alpha  ', host: 'h1', username: 'u' })
      await dao.insert('b', { name: 'beta', host: 'h2', username: 'u' })

      await expect(dao.insert('c', { name: 'alpha', host: 'h3', username: 'u' })).rejects.toThrow(
        /already exists/i
      )
      await expect(dao.insert('c', { name: ' alpha ', host: 'h3', username: 'u' })).rejects.toThrow(
        /already exists/i
      )

      // Update rejects empty / whitespace / conflicting alias
      await expect(dao.update('a', { name: '   ' })).rejects.toThrow(/alias is required/i)
      await expect(dao.update('a', { name: 'beta' })).rejects.toThrow(/already exists/i)

      // Keeping own name (even with surrounding spaces) is allowed
      await expect(dao.update('a', { name: ' alpha ', host: 'h1-new' })).resolves.toBeUndefined()
      expect(await dao.findById('a')).toMatchObject({ name: 'alpha', host: 'h1-new' })
    } finally {
      close()
    }
  })

  it('ST-06: validates port boundaries (1 and 65535 allowed; 0, -1, 65536, 22.5, NaN rejected)', async () => {
    const { dao, close } = await create()
    try {
      await dao.insert('p-min', { name: 'min', host: 'h', username: 'u', port: 1 })
      await dao.insert('p-max', { name: 'max', host: 'h', username: 'u', port: 65535 })
      expect((await dao.findById('p-min'))?.port).toBe(1)
      expect((await dao.findById('p-max'))?.port).toBe(65535)

      for (const badPort of [0, -1, 65536, 22.5, Number.NaN]) {
        await expect(
          dao.insert(`bad-${String(badPort)}`, {
            name: `bad-${String(badPort)}`,
            host: 'h',
            username: 'u',
            port: badPort
          })
        ).rejects.toThrow(/Invalid SSH port/i)

        await expect(dao.update('p-min', { port: badPort })).rejects.toThrow(/Invalid SSH port/i)
      }
    } finally {
      close()
    }
  })

  it('ST-07: validates jumpHostId (valid ref, self-ref, 2/3-node cycle, missing host, 8-hop ok / 9-hop reject, clear)', async () => {
    const { dao, close } = await create()
    try {
      // Self-reference on insert
      await expect(
        dao.insert('self', { name: 'self', host: 'h', username: 'u', jumpHostId: 'self' })
      ).rejects.toThrow(/cannot reference itself/i)

      // Missing host on insert
      await expect(
        dao.insert('orphan', { name: 'orphan', host: 'h', username: 'u', jumpHostId: 'missing' })
      ).rejects.toThrow(/does not exist/i)

      // Valid chain: h1 <- h2 <- h3
      await dao.insert('h1', { name: 'h1', host: '1.1.1.1', username: 'u' })
      await dao.insert('h2', { name: 'h2', host: '1.1.1.2', username: 'u', jumpHostId: 'h1' })
      await dao.insert('h3', { name: 'h3', host: '1.1.1.3', username: 'u', jumpHostId: 'h2' })

      // Self-reference on update
      await expect(dao.update('h1', { jumpHostId: 'h1' })).rejects.toThrow(
        /cannot reference itself/i
      )
      // 2-node cycle: h1 -> h2 -> h1
      await expect(dao.update('h1', { jumpHostId: 'h2' })).rejects.toThrow(/cycle/i)
      // 3-node cycle: h1 -> h3 -> h2 -> h1
      await expect(dao.update('h1', { jumpHostId: 'h3' })).rejects.toThrow(/cycle/i)
      // Missing host on update
      await expect(dao.update('h2', { jumpHostId: 'nope' })).rejects.toThrow(/does not exist/i)

      // Build an 8-hop chain: n1 <- n2 <- ... <- n8 <- target8 (depth = 8 allowed)
      await dao.insert('n1', { name: 'n1', host: 'h', username: 'u' })
      for (let i = 2; i <= 8; i++) {
        await dao.insert(`n${i}`, {
          name: `n${i}`,
          host: 'h',
          username: 'u',
          jumpHostId: `n${i - 1}`
        })
      }
      await expect(
        dao.insert('target8', { name: 'target8', host: 'h', username: 'u', jumpHostId: 'n8' })
      ).resolves.toBeUndefined()

      // 9-hop chain: target9 -> target8 -> n8 -> ... -> n1 (depth = 9 rejected)
      await expect(
        dao.insert('target9', { name: 'target9', host: 'h', username: 'u', jumpHostId: 'target8' })
      ).rejects.toThrow(/maximum depth/i)

      // Clear jumpHostId with null and ''
      await dao.update('h3', { jumpHostId: null })
      expect((await dao.findById('h3'))?.jumpHostId).toBeNull()
      await dao.update('h2', { jumpHostId: '' })
      expect((await dao.findById('h2'))?.jumpHostId).toBeNull()
    } finally {
      close()
    }
  })

  it('ST-08: deleting a referenced jump host preserves child and nulls its jumpHostId', async () => {
    const { dao, close } = await create({ foreignKeys: true })
    try {
      await dao.insert('bastion', { name: 'bastion', host: '10.0.0.1', username: 'jump' })
      await dao.insert('app', {
        name: 'app',
        host: '10.0.0.2',
        username: 'deploy',
        jumpHostId: 'bastion'
      })

      await dao.deleteById('bastion')

      expect(await dao.findById('bastion')).toBeUndefined()
      const child = await dao.findById('app')
      expect(child).toBeDefined()
      expect(child?.jumpHostId).toBeNull()
    } finally {
      close()
    }
  })
})

describe('ST-04: SSH secret encryption at rest and findAllSafe redaction', () => {
  it('encrypts non-empty secrets, skips empty strings, and omits plaintext keys from findAllSafe (sync + async SQLite)', async () => {
    const { raw, sync, async: asyncDb, close } = await createMigratedDb()
    try {
      const syncCodec = createPrefixCodec()
      const syncDao = new SshCredentialSqliteDao(sync, syncCodec)

      syncDao.insert('s1', {
        name: 'sync-host',
        host: '10.1.0.1',
        username: 'root',
        authType: 'key',
        privateKey: 'KEY-SYNC',
        passphrase: '',
        password: ''
      })

      // Empty secrets must not call encrypt
      expect(syncCodec.encryptSpy).toHaveBeenCalledTimes(1)
      expect(syncCodec.encryptSpy).toHaveBeenCalledWith('KEY-SYNC')

      const rawSyncRow = raw
        .prepare('SELECT privateKey, passphrase, password FROM ssh_credentials WHERE id = ?')
        .get('s1') as { privateKey: string; passphrase: string; password: string }
      expect(rawSyncRow).toEqual({
        privateKey: 'enc:KEY-SYNC',
        passphrase: '',
        password: ''
      })

      const asyncCodec = createAsyncPrefixCodec()
      const asyncDao = new AsyncSshCredentialSqliteDao(asyncDb, asyncCodec)
      await asyncDao.insert('s2', {
        name: 'async-host',
        host: '10.1.0.2',
        username: 'admin',
        authType: 'password',
        privateKey: '',
        passphrase: '',
        password: 'PW-ASYNC'
      })

      expect(asyncCodec.encryptSpy).toHaveBeenCalledTimes(1)
      expect(asyncCodec.encryptSpy).toHaveBeenCalledWith('PW-ASYNC')

      const rawAsyncRow = raw
        .prepare('SELECT privateKey, passphrase, password FROM ssh_credentials WHERE id = ?')
        .get('s2') as { privateKey: string; passphrase: string; password: string }
      expect(rawAsyncRow).toEqual({
        privateKey: '',
        passphrase: '',
        password: 'aenc:PW-ASYNC'
      })

      for (const list of [syncDao.findAllSafe(), await asyncDao.findAllSafe()]) {
        expect(list).toHaveLength(2)
        for (const item of list) {
          expect('privateKey' in item).toBe(false)
          expect('passphrase' in item).toBe(false)
          expect('password' in item).toBe(false)
        }
        expect(list[0]).toMatchObject({
          id: 's1',
          hasPrivateKey: true,
          hasPassphrase: false,
          hasPassword: false
        })
        expect(list[1]).toMatchObject({
          id: 's2',
          hasPrivateKey: false,
          hasPassphrase: false,
          hasPassword: true
        })
      }
    } finally {
      close()
    }
  })

  it('InMemorySshCredentialDao findAllSafe omits plaintext keys and exposes only has* flags', async () => {
    const memDao = new InMemorySshCredentialDao()
    await memDao.insert('m1', {
      name: 'mem-host',
      host: '10.2.0.1',
      username: 'ops',
      authType: 'key',
      privateKey: 'MEM-KEY',
      passphrase: 'MEM-PASS'
    })
    const [safe] = await memDao.findAllSafe()
    expect('privateKey' in safe).toBe(false)
    expect('passphrase' in safe).toBe(false)
    expect('password' in safe).toBe(false)
    expect(safe).toMatchObject({
      hasPrivateKey: true,
      hasPassphrase: true,
      hasPassword: false
    })
  })
})

describe('ST-09 & ST-10: AsyncDbCredentialSqliteDao and InMemoryDbCredentialDao', () => {
  it('ST-09: encrypts password/token/connStr, returns authType in findAllSafe without secrets, and treats empty update as no-op', async () => {
    const { raw, async: asyncDb, close } = await createMigratedDb()
    try {
      const codec = createAsyncPrefixCodec()
      const sqliteDao = new AsyncDbCredentialSqliteDao(asyncDb, codec)
      const memDao = new InMemoryDbCredentialDao()

      for (const dao of [sqliteDao, memDao]) {
        await dao.insert('db-1', {
          name: 'analytics',
          dbType: 'postgresql',
          host: 'db.internal',
          port: 5432,
          username: 'reader',
          password: 'db-pw',
          database: 'prod',
          authType: 'token',
          token: 'tok-123',
          connStr: 'postgres://reader:db-pw@db.internal:5432/prod',
          readonly: true
        })

        const [safe] = await dao.findAllSafe()
        expect(safe).toMatchObject({
          id: 'db-1',
          name: 'analytics',
          dbType: 'postgresql',
          authType: 'token',
          readonly: true
        })
        expect('password' in safe).toBe(false)
        expect('token' in safe).toBe(false)
        expect('connStr' in safe).toBe(false)

        // Empty fields update is a no-op
        const beforeUpdatedAt = safe.updatedAt
        await dao.update('db-1', {})
        const [afterEmpty] = await dao.findAllSafe()
        expect(afterEmpty.name).toBe('analytics')
        if (dao === sqliteDao) {
          expect(afterEmpty.updatedAt).toBe(beforeUpdatedAt)
        }
      }

      // Verify raw SQLite row stores encrypted secrets
      const rawRow = raw
        .prepare('SELECT password, token, connStr, authType FROM db_credentials WHERE id = ?')
        .get('db-1') as { password: string; token: string; connStr: string; authType: string }
      expect(rawRow).toEqual({
        password: 'aenc:db-pw',
        token: 'aenc:tok-123',
        connStr: 'aenc:postgres://reader:db-pw@db.internal:5432/prod',
        authType: 'token'
      })

      // Updating secrets encrypts new values in SQLite
      await sqliteDao.update('db-1', {
        password: 'db-pw-2',
        token: 'tok-456',
        connStr: 'postgres://updated',
        authType: 'password'
      })
      const updatedRaw = raw
        .prepare('SELECT password, token, connStr, authType FROM db_credentials WHERE id = ?')
        .get('db-1') as { password: string; token: string; connStr: string; authType: string }
      expect(updatedRaw).toEqual({
        password: 'aenc:db-pw-2',
        token: 'aenc:tok-456',
        connStr: 'aenc:postgres://updated',
        authType: 'password'
      })
    } finally {
      close()
    }
  })

  it('ST-10: rejects duplicate name on update and allows keeping own name', async () => {
    const { async: asyncDb, close } = await createMigratedDb()
    try {
      const sqliteDao = new AsyncDbCredentialSqliteDao(asyncDb, createAsyncPrefixCodec())
      const memDao = new InMemoryDbCredentialDao()

      for (const dao of [sqliteDao, memDao]) {
        await dao.insert('db-a', { name: 'primary', dbType: 'postgresql' })
        await dao.insert('db-b', { name: 'replica', dbType: 'postgresql' })

        // Conflicting name with another row -> reject
        await expect(dao.update('db-a', { name: 'replica' })).rejects.toThrow(/already exists/i)

        // Keeping own name -> allow
        await expect(
          dao.update('db-a', { name: 'primary', host: 'new-host' })
        ).resolves.toBeUndefined()
        const rows = await dao.findAllSafe()
        expect(rows.find((r) => r.id === 'db-a')).toMatchObject({
          name: 'primary',
          host: 'new-host'
        })
      }
    } finally {
      close()
    }
  })
})
