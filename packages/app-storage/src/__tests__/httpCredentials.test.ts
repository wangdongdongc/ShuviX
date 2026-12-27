import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import type { SqliteDatabase, SqliteExecutor, SqliteValue } from '@earendil-works/chord/sqlite'
import { describe, expect, it, vi } from 'vitest'
import {
  AsyncHttpCredentialSqliteDao,
  HttpCredentialSqliteDao,
  InMemoryHttpCredentialStore,
  buildHttpCredentialHeaders,
  createHttpCredentialAuthResolver,
  findMatchingHttpCredential,
  matchesHttpPathPrefix,
  migrateAppDatabase,
  normalizeHttpCredentialHost,
  normalizeHttpCredentialPathPrefix,
  resolveHttpCredentialHeadersForUrl,
  testHttpCredentialConnection,
  type AsyncSecretBoxCodec,
  type HttpCredentialInsertInput,
  type HttpTestPerformRequestArgs,
  type HttpCredentialRecord,
  type HttpCredentialSafeRecord,
  type HttpCredentialUpdateInput,
  type SecretBoxCodec,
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

interface UnifiedHttpDao {
  findAll(): Promise<HttpCredentialRecord[]>
  findAllSafe(): Promise<HttpCredentialSafeRecord[]>
  findById(id: string): Promise<HttpCredentialRecord | undefined>
  insert(id: string, input: HttpCredentialInsertInput): Promise<void>
  update(id: string, fields: HttpCredentialUpdateInput): Promise<void>
  deleteById(id: string): Promise<void>
}

interface DaoFixture {
  label: string
  dao: UnifiedHttpDao
  raw?: DatabaseSync
  queries: string[]
  readRawSecret: (id: string) => string | undefined
}

function createCodec(): SecretBoxCodec & AsyncSecretBoxCodec {
  return {
    encrypt: (v: string): string => `enc:${Buffer.from(v, 'utf8').toString('base64')}`,
    decryptOrEmpty: (v: string): string =>
      v.startsWith('enc:') ? Buffer.from(v.slice(4), 'base64').toString('utf8') : ''
  }
}

async function createDaoFixtures(): Promise<{
  fixtures: DaoFixture[]
  closeAll: () => Promise<void>
}> {
  const cleanups: Array<() => void> = []
  const fixtures: DaoFixture[] = []
  const codec = createCodec()

  const raw1 = new DatabaseSync(':memory:')
  await migrateAppDatabase(new NodeSqliteDb(raw1))
  const queries1: string[] = []
  const sync1: SyncAuxSqlite = {
    query: <T>(sql: string, params: readonly unknown[] = []): T[] => {
      queries1.push(sql)
      return raw1.prepare(sql).all(...(params as SQLInputValue[])) as T[]
    },
    run: (sql: string, params: readonly unknown[] = []): { changes: number } => {
      const res = raw1.prepare(sql).run(...(params as SQLInputValue[]))
      return { changes: Number(res.changes ?? 0) }
    }
  }
  const syncDao = new HttpCredentialSqliteDao(sync1, codec)
  cleanups.push(() => raw1.close())
  fixtures.push({
    label: 'HttpCredentialSqliteDao',
    dao: {
      findAll: async () => syncDao.findAll(),
      findAllSafe: async () => syncDao.findAllSafe(),
      findById: async (id) => syncDao.findById(id),
      insert: async (id, input) => syncDao.insert(id, input),
      update: async (id, fields) => syncDao.update(id, fields),
      deleteById: async (id) => syncDao.deleteById(id)
    },
    raw: raw1,
    queries: queries1,
    readRawSecret: (id) =>
      (
        raw1.prepare('SELECT secret FROM http_credentials WHERE id = ?').get(id) as
          | { secret: string }
          | undefined
      )?.secret
  })

  const raw2 = new DatabaseSync(':memory:')
  const nodeDb = new NodeSqliteDb(raw2)
  await migrateAppDatabase(nodeDb)
  const queries2: string[] = []
  const recordingDb: SqliteDatabase = {
    ...nodeDb,
    exec: (sql) => nodeDb.exec(sql),
    run: (sql, ...params) => nodeDb.run(sql, ...params),
    runCounted: (sql, ...params) => nodeDb.runCounted(sql, ...params),
    get: (sql, ...params) => nodeDb.get(sql, ...params),
    all: (sql, ...params) => {
      queries2.push(sql)
      return nodeDb.all(sql, ...params)
    },
    transaction: (fn) => nodeDb.transaction(fn),
    close: () => nodeDb.close()
  }
  const asyncDao = new AsyncHttpCredentialSqliteDao(recordingDb, codec)
  cleanups.push(() => raw2.close())
  fixtures.push({
    label: 'AsyncHttpCredentialSqliteDao',
    dao: asyncDao,
    raw: raw2,
    queries: queries2,
    readRawSecret: (id) =>
      (
        raw2.prepare('SELECT secret FROM http_credentials WHERE id = ?').get(id) as
          | { secret: string }
          | undefined
      )?.secret
  })

  fixtures.push({
    label: 'InMemoryHttpCredentialStore',
    dao: new InMemoryHttpCredentialStore(codec),
    queries: [],
    readRawSecret: () => undefined
  })

  return { fixtures, closeAll: async () => cleanups.forEach((fn) => fn()) }
}

function makeRecord(overrides: Partial<HttpCredentialRecord> = {}): HttpCredentialRecord {
  return {
    id: 'r1',
    name: 'r1',
    kind: 'bearer',
    host: 'git.corp',
    pathPrefix: '',
    username: '',
    headerName: '',
    secret: 'tok',
    httpsOnly: true,
    enabled: true,
    description: '',
    createdAt: 1,
    updatedAt: 1,
    ...overrides
  }
}

describe('httpCredentials', () => {
  it('HC-01 migrates to v46 with http_credentials columns and unique scope index idempotently', async () => {
    const raw = new DatabaseSync(':memory:')
    const db = new NodeSqliteDb(raw)
    try {
      expect(await migrateAppDatabase(db)).toBeGreaterThanOrEqual(46)
      expect(
        (raw.prepare('PRAGMA user_version').get() as { user_version: number }).user_version
      ).toBeGreaterThanOrEqual(46)
      const cols = (
        raw.prepare('PRAGMA table_info(http_credentials)').all() as Array<{ name: string }>
      ).map((c) => c.name)
      expect(cols).toEqual([
        'id',
        'name',
        'kind',
        'host',
        'pathPrefix',
        'username',
        'headerName',
        'secret',
        'httpsOnly',
        'enabled',
        'description',
        'createdAt',
        'updatedAt'
      ])
      const indexes = raw.prepare('PRAGMA index_list(http_credentials)').all() as Array<{
        name: string
        unique: number
      }>
      expect(indexes).toContainEqual(
        expect.objectContaining({ name: 'idx_http_credentials_scope', unique: 1 })
      )
      expect(await migrateAppDatabase(db)).toBeGreaterThanOrEqual(46)
    } finally {
      raw.close()
    }
  })

  it('HC-02 preserves existing ssh_credentials rows across idempotent migration', async () => {
    const raw = new DatabaseSync(':memory:')
    const db = new NodeSqliteDb(raw)
    try {
      const v = await migrateAppDatabase(db)
      raw
        .prepare(
          `INSERT INTO ssh_credentials (id, name, host, port, username, authType, privateKey, passphrase, password, description, createdAt, updatedAt)
         VALUES ('s1', 'prod', '10.0.0.1', 2222, 'root', 'password', '', '', 'pw', 'desc', 11, 12)`
        )
        .run()
      expect(await migrateAppDatabase(db)).toBe(v)
      const row = raw.prepare('SELECT * FROM ssh_credentials WHERE id = ?').get('s1') as Record<
        string,
        unknown
      >
      expect(row).toMatchObject({
        name: 'prod',
        host: '10.0.0.1',
        port: 2222,
        username: 'root',
        password: 'pw',
        description: 'desc'
      })
    } finally {
      raw.close()
    }
  })

  it('HC-03 stores encrypted secret and decrypts via findById/findAll across all three stores', async () => {
    const { fixtures, closeAll } = await createDaoFixtures()
    try {
      for (const f of fixtures) {
        await f.dao.insert('h1', {
          name: `${f.label}-a`,
          host: 'git.corp',
          secret: 'plain-tok-123'
        })
        expect((await f.dao.findById('h1'))?.secret).toBe('plain-tok-123')
        expect((await f.dao.findAll())[0]?.secret).toBe('plain-tok-123')
        if (f.raw) {
          expect(f.readRawSecret('h1')).toBe(
            `enc:${Buffer.from('plain-tok-123').toString('base64')}`
          )
          expect(f.readRawSecret('h1')).not.toContain('plain-tok-123')
        }
      }
    } finally {
      await closeAll()
    }
  })

  it('HC-04 findAllSafe never selects or leaks secret and reports hasSecret', async () => {
    const { fixtures, closeAll } = await createDaoFixtures()
    try {
      for (const f of fixtures) {
        await f.dao.insert('h1', {
          name: `${f.label}-safe`,
          host: 'git.corp',
          secret: 's3cr3t-plain'
        })
        f.queries.length = 0
        const safe = await f.dao.findAllSafe()
        expect(safe).toHaveLength(1)
        expect(safe[0]).not.toHaveProperty('secret')
        expect(safe[0].hasSecret).toBe(true)
        expect(JSON.stringify(safe)).not.toContain('s3cr3t-plain')
        expect(JSON.stringify(safe)).not.toContain(Buffer.from('s3cr3t-plain').toString('base64'))
        for (const sql of f.queries) {
          expect(sql.replace(/\s+/g, ' ').toUpperCase()).not.toContain('SELECT *')
        }
      }
    } finally {
      await closeAll()
    }
  })

  it('HC-05 normalizes defaults, updates fields and deletes across all three stores', async () => {
    const { fixtures, closeAll } = await createDaoFixtures()
    try {
      for (const f of fixtures) {
        await f.dao.insert('h1', { name: 'def', host: 'git.corp', secret: 'tok' })
        await f.dao.insert('h2', {
          name: 'hdr',
          kind: 'header',
          host: 'git.corp',
          pathPrefix: 'team',
          secret: 'tok2'
        })
        const r1 = await f.dao.findById('h1')
        expect(r1).toMatchObject({ kind: 'bearer', httpsOnly: true, enabled: true })
        expect((await f.dao.findById('h2'))?.headerName).toBe('PRIVATE-TOKEN')
        await f.dao.update('h1', { enabled: false, httpsOnly: false, description: 'updated' })
        expect(await f.dao.findById('h1')).toMatchObject({
          enabled: false,
          httpsOnly: false,
          description: 'updated'
        })
        await f.dao.deleteById('h1')
        expect(await f.dao.findById('h1')).toBeUndefined()
      }
    } finally {
      await closeAll()
    }
  })

  it('HC-06 preserves ciphertext on empty/undefined secret update and rejects missing id', async () => {
    const { fixtures, closeAll } = await createDaoFixtures()
    try {
      for (const f of fixtures) {
        await f.dao.insert('h1', { name: 'sec', host: 'git.corp', secret: 'orig-secret' })
        const beforeRaw = f.readRawSecret('h1')
        await f.dao.update('h1', { secret: '' })
        expect((await f.dao.findById('h1'))?.secret).toBe('orig-secret')
        expect(f.readRawSecret('h1')).toBe(beforeRaw)
        await f.dao.update('h1', { secret: undefined, description: 'd2' })
        expect((await f.dao.findById('h1'))?.secret).toBe('orig-secret')
        await f.dao.update('h1', { secret: 'new-secret' })
        expect((await f.dao.findById('h1'))?.secret).toBe('new-secret')
        if (f.raw)
          expect(f.readRawSecret('h1')).toBe(`enc:${Buffer.from('new-secret').toString('base64')}`)
        await expect(f.dao.update('missing', { description: 'x' })).rejects.toThrow(/not found/i)
      }
    } finally {
      await closeAll()
    }
  })

  it('HC-07 enforces unique name and (host, pathPrefix) scope but allows distinct prefixes', async () => {
    const { fixtures, closeAll } = await createDaoFixtures()
    try {
      for (const f of fixtures) {
        await f.dao.insert('a', {
          name: 'dup-name',
          host: 'git.corp',
          pathPrefix: 'team/a',
          secret: 's1'
        })
        await f.dao.insert('b', {
          name: 'other-name',
          host: 'git.corp',
          pathPrefix: 'team/b',
          secret: 's2'
        })
        await expect(
          f.dao.insert('c', { name: 'dup-name', host: 'git.other', secret: 's3' })
        ).rejects.toThrow(/already exists/)
        await expect(
          f.dao.insert('d', {
            name: 'third-name',
            host: 'git.corp',
            pathPrefix: 'team/a',
            secret: 's4'
          })
        ).rejects.toThrow()
        await expect(f.dao.update('b', { name: 'dup-name' })).rejects.toThrow(/already exists/)
      }
    } finally {
      await closeAll()
    }
  })

  it('HC-08 rejects invalid name, empty secret, missing basic username and bad headerName', async () => {
    const { fixtures, closeAll } = await createDaoFixtures()
    try {
      for (const f of fixtures) {
        await expect(
          f.dao.insert('x1', { name: ' ', host: 'git.corp', secret: 's' })
        ).rejects.toThrow()
        await expect(
          f.dao.insert('x2', { name: 'ok', host: 'git.corp', secret: '' })
        ).rejects.toThrow()
        await expect(
          f.dao.insert('x3', { name: 'ok', kind: 'basic', host: 'git.corp', secret: 's' })
        ).rejects.toThrow()
        for (const [i, headerName] of ['bad name', 'bad:name', 'bad\r\nname'].entries()) {
          await expect(
            f.dao.insert(`xh${i}`, {
              name: `h${i}`,
              kind: 'header',
              headerName,
              host: 'git.corp',
              secret: 's'
            })
          ).rejects.toThrow()
        }
      }
    } finally {
      await closeAll()
    }
  })

  it('HC-09 normalizeHttpCredentialHost normalizes host/port/urlPath and rejects invalid inputs', () => {
    expect(normalizeHttpCredentialHost('Git.Corp')).toEqual({
      host: 'git.corp',
      urlPath: undefined
    })
    expect(normalizeHttpCredentialHost('git.corp:8443')).toEqual({
      host: 'git.corp:8443',
      urlPath: undefined
    })
    expect(normalizeHttpCredentialHost('https://Git.Corp/team/sub')).toEqual({
      host: 'git.corp',
      urlPath: '/team/sub'
    })
    expect(normalizeHttpCredentialHost('https://git.corp:443')).toEqual({
      host: 'git.corp',
      urlPath: undefined
    })
    for (const bad of ['', '   ', 'ssh://git.corp']) {
      expect(() => normalizeHttpCredentialHost(bad)).toThrow()
    }
  })

  it('HC-10 normalizeHttpCredentialPathPrefix normalizes slashes and rejects traversal/query/hash/spaces', () => {
    expect(normalizeHttpCredentialPathPrefix(undefined)).toBe('')
    expect(normalizeHttpCredentialPathPrefix('')).toBe('')
    expect(normalizeHttpCredentialPathPrefix('/')).toBe('')
    expect(normalizeHttpCredentialPathPrefix('team/')).toBe('/team')
    expect(normalizeHttpCredentialPathPrefix('  /team/sub/  ')).toBe('/team/sub')
    for (const bad of ['a b', 'a/../b', '..', 'a?x', 'a#b']) {
      expect(() => normalizeHttpCredentialPathPrefix(bad)).toThrow()
    }
  })

  it('HC-11 matchesHttpPathPrefix respects segment boundaries', () => {
    expect(matchesHttpPathPrefix('/anything', '')).toBe(true)
    expect(matchesHttpPathPrefix('/team', '/team')).toBe(true)
    expect(matchesHttpPathPrefix('/team/a', '/team')).toBe(true)
    expect(matchesHttpPathPrefix('/team2', '/team')).toBe(false)
    expect(matchesHttpPathPrefix('/a/bc', '/a/b')).toBe(false)
  })

  it('HC-12 findMatchingHttpCredential skips disabled, prefers longest prefix and matches exact host', () => {
    const records = [
      makeRecord({ id: 'root', pathPrefix: '' }),
      makeRecord({ id: 'team', pathPrefix: '/team' }),
      makeRecord({ id: 'deep', pathPrefix: '/team/sub' }),
      makeRecord({ id: 'disabled', pathPrefix: '/team/sub/deep', enabled: false })
    ]
    expect(findMatchingHttpCredential(records, 'https://GIT.CORP/team/sub/deep')?.id).toBe('deep')
    expect(findMatchingHttpCredential(records, 'https://git.corp/team/sub2')?.id).toBe('team')
    expect(findMatchingHttpCredential(records, 'https://git.corp/other')?.id).toBe('root')
    expect(findMatchingHttpCredential(records, 'https://git.corp:8443/other')).toBeUndefined()
    expect(findMatchingHttpCredential(records, 'not a url')).toBeUndefined()
    expect(findMatchingHttpCredential(records, 'ssh://git.corp/team')).toBeUndefined()
  })

  it('HC-13 resolveHttpCredentialHeadersForUrl enforces httpsOnly except localhost and supports http when allowed', () => {
    const records = [makeRecord({ secret: 'tok' })]
    expect(() => resolveHttpCredentialHeadersForUrl(records, 'http://git.corp/repo')).toThrow(
      /HTTPS-only/
    )
    for (const [u, host] of [
      ['http://localhost/x', 'localhost'],
      ['http://127.0.0.1/x', '127.0.0.1'],
      ['http://[::1]:8080/x', '[::1]:8080']
    ]) {
      expect(resolveHttpCredentialHeadersForUrl([makeRecord({ host, secret: 'tok' })], u)).toEqual({
        authorization: 'Bearer tok'
      })
    }
    expect(resolveHttpCredentialHeadersForUrl(records, 'https://other.corp/x')).toBeUndefined()
    const intranet = [makeRecord({ host: 'intranet.corp', httpsOnly: false })]
    expect(resolveHttpCredentialHeadersForUrl(intranet, 'http://intranet.corp/x')).toEqual({
      authorization: 'Bearer tok'
    })
  })

  it('HC-14 buildHttpCredentialHeaders builds bearer/basic/header and rejects CRLF or bad header name', () => {
    expect(
      buildHttpCredentialHeaders({ kind: 'bearer', username: '', headerName: '', secret: 't' })
    ).toEqual({
      authorization: 'Bearer t'
    })
    const expectedB64 = Buffer.from('用户:密码🔑', 'utf8').toString('base64')
    expect(
      buildHttpCredentialHeaders({
        kind: 'basic',
        username: '用户',
        headerName: '',
        secret: '密码🔑'
      })
    ).toEqual({ authorization: `Basic ${expectedB64}` })
    expect(
      buildHttpCredentialHeaders({
        kind: 'header',
        username: '',
        headerName: 'X-Auth-Token',
        secret: 't'
      })
    ).toEqual({ 'X-Auth-Token': 't' })
    expect(() =>
      buildHttpCredentialHeaders({ kind: 'bearer', username: '', headerName: '', secret: 'a\r\nb' })
    ).toThrow()
    expect(() =>
      buildHttpCredentialHeaders({ kind: 'basic', username: 'u\n', headerName: '', secret: 's' })
    ).toThrow()
    expect(() =>
      buildHttpCredentialHeaders({
        kind: 'header',
        username: '',
        headerName: 'Bad Header',
        secret: 's'
      })
    ).toThrow()
  })

  it('HC-15 createHttpCredentialAuthResolver reads store live on every call without caching', async () => {
    let current = [makeRecord({ secret: 'first' })]
    const store = { findAll: vi.fn(async () => current) }
    const resolve = createHttpCredentialAuthResolver(store)
    expect(await resolve('https://git.corp/a')).toEqual({ authorization: 'Bearer first' })
    current = [makeRecord({ secret: 'second' })]
    expect(await resolve('https://git.corp/a')).toEqual({ authorization: 'Bearer second' })
    expect(await resolve('https://unmatched.corp/a')).toBeUndefined()
    expect(store.findAll).toHaveBeenCalledTimes(3)
  })

  it('HC-16 testHttpCredentialConnection prefers form secret and falls back to saved secret/username', async () => {
    const saved = makeRecord({ kind: 'basic', username: 'savedUser', secret: 'saved-pass' })
    const findById = vi.fn(async () => saved)
    const performRequest = vi.fn(async (_args: { headers: Record<string, string> }) => ({
      status: 200
    }))
    const fresh = await testHttpCredentialConnection(
      { kind: 'bearer', host: 'git.corp', secret: 'form-secret' },
      { findById },
      performRequest
    )
    expect(fresh.success).toBe(true)
    expect(performRequest.mock.calls[0]?.[0].headers).toEqual({
      authorization: 'Bearer form-secret'
    })

    const reused = await testHttpCredentialConnection(
      { id: 'r1', kind: 'basic', host: 'git.corp', secret: '' },
      { findById },
      performRequest
    )
    expect(findById).toHaveBeenCalledWith('r1')
    expect(performRequest.mock.calls[1]?.[0].headers).toEqual({
      authorization: `Basic ${Buffer.from('savedUser:saved-pass', 'utf8').toString('base64')}`
    })
    expect(JSON.stringify(fresh) + JSON.stringify(reused)).not.toContain('saved-pass')
    expect(JSON.stringify(fresh)).not.toContain('form-secret')
  })

  it('HC-17 fails without performing request when no secret is available', async () => {
    const performRequest = vi.fn(async () => ({ status: 200 }))
    const res = await testHttpCredentialConnection(
      { kind: 'bearer', host: 'git.corp', secret: '' },
      { findById: async () => undefined },
      performRequest
    )
    expect(res.success).toBe(false)
    expect(res.error).toContain('Secret is required')
    expect(performRequest).not.toHaveBeenCalled()
  })

  it('HC-18 builds probe URLs for repo, pathPrefix root and bare host with GET and 15s timeout', async () => {
    const performRequest = vi.fn(async (_args: HttpTestPerformRequestArgs) => ({ status: 200 }))
    const store = { findById: async () => undefined }
    await testHttpCredentialConnection(
      {
        kind: 'bearer',
        host: 'git.corp',
        pathPrefix: '/team',
        secret: 's',
        testRepoPath: '/owner/repo.git/'
      },
      store,
      performRequest
    )
    await testHttpCredentialConnection(
      { kind: 'bearer', host: 'git.corp', pathPrefix: 'team', secret: 's' },
      store,
      performRequest
    )
    await testHttpCredentialConnection(
      { kind: 'bearer', host: 'git.corp', secret: 's' },
      store,
      performRequest
    )
    expect(performRequest.mock.calls.map((c) => c[0])).toEqual([
      {
        url: 'https://git.corp/team/owner/repo.git/info/refs?service=git-upload-pack',
        method: 'GET',
        headers: { authorization: 'Bearer s' },
        timeoutMs: 15000
      },
      {
        url: 'https://git.corp/team/',
        method: 'GET',
        headers: { authorization: 'Bearer s' },
        timeoutMs: 15000
      },
      {
        url: 'https://git.corp/',
        method: 'GET',
        headers: { authorization: 'Bearer s' },
        timeoutMs: 15000
      }
    ])
  })

  it('HC-19 blocks non-local plain HTTP when httpsOnly and allows localhost or httpsOnly false', async () => {
    const performRequest = vi.fn(async () => ({ status: 200 }))
    const store = { findById: async () => undefined }
    const blocked = await testHttpCredentialConnection(
      { scheme: 'http', httpsOnly: true, kind: 'bearer', host: 'git.corp', secret: 's' },
      store,
      performRequest
    )
    expect(blocked.success).toBe(false)
    expect(blocked.error).toContain('HTTPS-only')
    expect(performRequest).not.toHaveBeenCalled()
    for (const host of ['localhost', '127.0.0.1']) {
      expect(
        (
          await testHttpCredentialConnection(
            { scheme: 'http', httpsOnly: true, kind: 'bearer', host, secret: 's' },
            store,
            performRequest
          )
        ).success
      ).toBe(true)
    }
    expect(
      (
        await testHttpCredentialConnection(
          { scheme: 'http', httpsOnly: false, kind: 'bearer', host: 'git.corp', secret: 's' },
          store,
          performRequest
        )
      ).success
    ).toBe(true)
  })

  it('HC-20 allows IPv6 [::1] and [::1]:8080 over plain HTTP with httpsOnly true', async () => {
    const performRequest = vi.fn(async () => ({ status: 200 }))
    for (const host of ['[::1]', '[::1]:8080']) {
      const res = await testHttpCredentialConnection(
        { scheme: 'http', httpsOnly: true, kind: 'bearer', host, secret: 's' },
        { findById: async () => undefined },
        performRequest
      )
      expect(res.success).toBe(true)
    }
    expect(performRequest).toHaveBeenCalledTimes(2)
  })

  it('HC-21 maps HTTP 200, 401/403 and 404 statuses to expected test results', async () => {
    const store = { findById: async () => undefined }
    for (const status of [200, 401, 403, 404]) {
      const res = await testHttpCredentialConnection(
        { kind: 'bearer', host: 'git.corp', secret: 's' },
        store,
        async () => ({ status })
      )
      if (status === 200) expect(res).toMatchObject({ success: true, reachable: true, status: 200 })
      if (status === 401 || status === 403) {
        expect(res).toMatchObject({ success: false, reachable: true, status })
        expect(res.error).toContain('Authentication failed')
      }
      if (status === 404) {
        expect(res).toMatchObject({ success: false, reachable: true, status: 404 })
        expect(res.error).toContain('not rejected')
      }
    }
  })

  it('HC-22 redacts every occurrence of secret in thrown error messages and returns latencyMs', async () => {
    const secret = 'tok-super-secret'
    const res = await testHttpCredentialConnection(
      { kind: 'bearer', host: 'git.corp', secret },
      { findById: async () => undefined },
      async () => {
        throw new Error(`auth failed for ${secret}: retry with ${secret} at https://u:${secret}@h`)
      }
    )
    expect(res.success).toBe(false)
    expect(res.error).not.toContain(secret)
    expect(res.error).toBe('auth failed for ***: retry with *** at https://u:***@h')
    expect(typeof res.latencyMs).toBe('number')
  })
})
