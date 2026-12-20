/**
 * D1 startup order: real v44 SQLite file with v1 + v2 encrypted API keys/OAuth; real desktop
 * crypto + ProviderService + production initializeDesktopProviders helper. Fake keychain protector
 * only (XOR, same shape as utils/crypto tests), temp dirs, no user keychain.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import type { Context } from '@earendil-works/pi-ai'
import type { SqliteDatabase, SqliteExecutor, SqliteValue } from '@earendil-works/chord/sqlite'
import { ProviderSqliteRepository } from '@shuvix/app-storage'
import { migrations } from '../../dao/migrations'

type Db = Parameters<(typeof migrations)[number]['up']>[0]

const pathState = vi.hoisted(() => ({
  configDir: '',
  raw: null as DatabaseSync | null
}))

vi.mock('../../utils/paths', () => ({
  getUserConfigDir: () => pathState.configDir,
  getDataDir: () => pathState.configDir
}))
vi.mock('../../dao/database', () => {
  class BaseDao {
    protected get db(): DatabaseSync {
      if (!pathState.raw) throw new Error('test database is not open')
      return pathState.raw
    }
    protected stmt(sql: string): ReturnType<DatabaseSync['prepare']> {
      return this.db.prepare(sql)
    }
  }
  return {
    BaseDao,
    databaseManager: {
      getSharedBusinessExecutor: () => {
        throw new Error('tests inject SQLite repository')
      }
    }
  }
})
vi.mock('../litellmService', () => ({
  litellmService: { isReady: () => false, getModelCapabilities: () => null }
}))
vi.mock('../../logger', () => ({
  createLogger: () => ({
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn()
  })
}))

import type { MasterKeyProtector } from '../../utils/crypto'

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
  async transaction<T>(callback: (transaction: SqliteExecutor) => Promise<T>): Promise<T> {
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

function fakeProtector(): MasterKeyProtector {
  const mask = (b: Buffer): Buffer => Buffer.from(b.map((x) => x ^ 0x5a))
  return {
    available: () => true,
    protect: (key) => Buffer.concat([Buffer.from('KC1'), mask(key)]),
    unprotect: (blob) => mask(blob.subarray(3))
  }
}

const V1_ID = '0193a7c2-0000-7000-8000-0000000000d1'
const V2_ID = '0193a7c2-0000-7000-8000-0000000000d2'
const V2_OAUTH_ID = '0193a7c2-0000-7000-8000-0000000000d3'
const V1_API_KEY = 'fake-v1-api-key'
const V2_API_KEY = 'fake-v2-api-key'
const V1_OAUTH = JSON.stringify({
  type: 'oauth',
  access: 'fake-v1-access',
  refresh: 'fake-v1-refresh',
  expires: Date.now() + 60_000
})
const V2_OAUTH = JSON.stringify({
  type: 'oauth',
  access: 'fake-v2-access',
  refresh: 'fake-v2-refresh',
  expires: Date.now() + 60_000
})
const CTX: Context = {
  systemPrompt: 'SYS',
  messages: [{ role: 'user', content: 'hi', timestamp: 1 }]
}

interface SeededFixture {
  root: string
  dbFile: string
  v1ApiCipher: string
  v2ApiCipher: string
  v1OauthCipher: string
  v2OauthCipher: string
}

const roots: string[] = []

async function createFixture(): Promise<SeededFixture> {
  const root = mkdtempSync(join(tmpdir(), 'shuvix-provider-startup-'))
  roots.push(root)
  const configDir = join(root, 'config')
  mkdirSync(configDir, { recursive: true })
  pathState.configDir = configDir
  delete process.env.SHUVIX_ENCRYPTION
  vi.resetModules()
  const crypto = await import('../../utils/crypto')
  crypto.installMasterKeyProtector(null)
  const v1ApiCipher = crypto.encrypt(V1_API_KEY)
  const v1OauthCipher = crypto.encrypt(V1_OAUTH)
  expect(v1ApiCipher.startsWith('$SHUVIX_ENC$v1$')).toBe(true)
  expect(v1OauthCipher.startsWith('$SHUVIX_ENC$v1$')).toBe(true)

  crypto.installMasterKeyProtector(fakeProtector())
  const v2ApiCipher = crypto.encrypt(V2_API_KEY)
  const v2OauthCipher = crypto.encrypt(V2_OAUTH)
  expect(v2ApiCipher.startsWith('$SHUVIX_ENC$v2$')).toBe(true)
  expect(v2OauthCipher.startsWith('$SHUVIX_ENC$v2$')).toBe(true)

  const dbFile = join(root, 'shuvix.db')
  const raw = new DatabaseSync(dbFile)
  for (const migration of migrations) migration.up(raw as unknown as Db)
  const insertProvider = raw.prepare(
    `INSERT INTO providers (id, name, displayName, apiKey, baseUrl, apiProtocol, metadata, isBuiltin, isEnabled, sortOrder, createdAt, updatedAt, oauth)
     VALUES (?, ?, ?, ?, ?, ?, '{}', 0, 1, ?, 1000, 1000, ?)`
  )
  insertProvider.run(
    V1_ID,
    'V1 Provider',
    'V1 Provider',
    v1ApiCipher,
    'http://v1.local/v1',
    'openai-completions',
    0,
    v1OauthCipher
  )
  insertProvider.run(
    V2_ID,
    'V2 Provider',
    'V2 Provider',
    v2ApiCipher,
    'http://v2.local/v1',
    'openai-completions',
    1,
    ''
  )
  insertProvider.run(
    V2_OAUTH_ID,
    'V2 OAuth Provider',
    'V2 OAuth Provider',
    '',
    'http://v2-oauth.local/v1',
    'openai-completions',
    2,
    v2OauthCipher
  )
  const insertModel = raw.prepare(
    `INSERT INTO provider_models (id, providerId, modelId, isEnabled, sortOrder, capabilities)
     VALUES (?, ?, ?, 1, ?, '{"functionCalling":true}')`
  )
  insertModel.run('m-v1', V1_ID, 'v1-model', 0)
  insertModel.run('m-v2', V2_ID, 'v2-model', 0)
  raw
    .prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)')
    .run('general.defaultProvider', V2_ID)
  raw
    .prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)')
    .run('general.defaultModel', 'v2-model')
  raw.close()
  return { root, dbFile, v1ApiCipher, v2ApiCipher, v1OauthCipher, v2OauthCipher }
}

const CHILD_FIXTURE = fileURLToPath(
  new URL('./support/providerStartupChildFixture.ts', import.meta.url)
)

function childEnv(home: string, userData: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    SHUVIX_TEST_USER_DATA: userData
  }
  delete env.SHUVIX_ENCRYPTION
  return env
}

async function bundleChildFixture(root: string): Promise<string> {
  const electronStub = join(root, 'stub-electron.js')
  writeFileSync(
    electronStub,
    `export const app = {
  getPath: (name) => (name === 'userData' ? process.env.SHUVIX_TEST_USER_DATA : process.env.SHUVIX_TEST_USER_DATA),
  getAppPath: () => process.env.SHUVIX_TEST_USER_DATA,
  getVersion: () => '0.0.0-test',
  isPackaged: false
}
export const ipcMain = { handle() {}, on() {} }
export const BrowserWindow = { fromWebContents: () => null, getAllWindows: () => [] }
export const webContents = { fromId: () => undefined }
export const safeStorage = {
  isEncryptionAvailable: () => false,
  encryptString: () => Buffer.alloc(0),
  decryptString: () => Buffer.alloc(0)
}
export const session = { defaultSession: {}, fromPartition: () => ({}) }
export default { app, safeStorage, session }
`
  )
  const databaseStub = join(root, 'stub-database.js')
  writeFileSync(
    databaseStub,
    `export class BaseDao {
  get db() {
    const db = globalThis.__SHUVIX_TEST_DB__
    if (!db) throw new Error('child fixture database is not open')
    return db
  }
  stmt(sql) {
    return this.db.prepare(sql)
  }
}
export const databaseManager = {
  getSharedBusinessExecutor() {
    throw new Error('child fixture injects SQLite repository')
  }
}
`
  )
  const bundlePath = join(root, 'provider-startup-fixture.cjs')
  await build({
    entryPoints: [CHILD_FIXTURE],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node20',
    outfile: bundlePath,
    logLevel: 'silent',
    plugins: [
      {
        name: 'stub-host-boundaries',
        setup(buildApi) {
          buildApi.onResolve({ filter: /^electron$/ }, () => ({ path: electronStub }))
          buildApi.onResolve({ filter: /\?raw$/ }, (args) => ({
            path: args.path,
            namespace: 'raw-asset'
          }))
          buildApi.onLoad({ filter: /.*/, namespace: 'raw-asset' }, () => ({
            contents: 'export default ""',
            loader: 'js'
          }))
          buildApi.onResolve({ filter: /^\.\/database$/ }, (args) => {
            if (
              args.importer
                .replace(/\\/g, '/')
                .endsWith('/apps/desktop/src/main/dao/providerDao.ts')
            ) {
              return { path: databaseStub }
            }
            return undefined
          })
        }
      }
    ]
  })
  return bundlePath
}

function runChild(
  bundlePath: string,
  mode: 'write' | 'read' | 'reverse',
  dbFile: string,
  home: string,
  userData: string
): Record<string, any> {
  const output = execFileSync(process.execPath, [bundlePath, mode, dbFile], {
    env: childEnv(home, userData),
    encoding: 'utf8'
  })
  return JSON.parse(output.trim()) as Record<string, any>
}

beforeEach(() => {
  vi.unstubAllGlobals()
  delete process.env.SHUVIX_ENCRYPTION
})

afterEach(() => {
  pathState.raw = null
  vi.unstubAllGlobals()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
  pathState.configDir = ''
})

describe('D1 startup protector ordering', () => {
  it('production initializeDesktopProviders installs protector first: v1+v2 API keys/OAuth decrypt, model request uses v2 key, disk ciphers unchanged', async () => {
    const fixture = await createFixture()

    vi.resetModules()
    const { ProviderService } = await import('../providerService')
    const { initializeDesktopProviders } = await import('../providerStartup')
    const raw = new DatabaseSync(fixture.dbFile)
    pathState.raw = raw
    try {
      const repository = new ProviderSqliteRepository(new NodeSqliteDb(raw))
      const service = new ProviderService({
        repository,
        seedBuiltins: false,
        getBuiltinModels: () => [],
        capabilityResolver: null
      })
      await initializeDesktopProviders({ service, protector: fakeProtector() })

      expect(service.getById(V1_ID)).toMatchObject({
        apiKey: V1_API_KEY,
        oauthConnected: 1
      })
      expect(service.getById(V2_ID)).toMatchObject({
        apiKey: V2_API_KEY,
        oauthConnected: 0
      })
      expect(service.getById(V2_OAUTH_ID)).toMatchObject({
        apiKey: '',
        oauthConnected: 1
      })
      expect(service.readOAuthCredential(V1_ID)).toBe(V1_OAUTH)
      expect(service.readOAuthCredential(V2_OAUTH_ID)).toBe(V2_OAUTH)

      const port = service.credentialPort()
      expect(port.listProviders().find((r) => r.id === V1_ID)?.apiKey).toBe(V1_API_KEY)
      expect(port.listProviders().find((r) => r.id === V2_ID)?.apiKey).toBe(V2_API_KEY)
      expect(port.readOAuth(V1_ID)).toBe(V1_OAUTH)
      expect(port.readOAuth(V2_OAUTH_ID)).toBe(V2_OAUTH)

      // Read-only desktop providerDao sees the same restored v1/v2 keys and OAuth JSON.
      const { providerDao } = await import('../../dao/providerDao')
      expect(providerDao.findById(V1_ID)).toMatchObject({
        apiKey: V1_API_KEY,
        oauthConnected: 1
      })
      expect(providerDao.findById(V2_ID)).toMatchObject({
        apiKey: V2_API_KEY,
        oauthConnected: 0
      })
      expect(providerDao.findById(V2_OAUTH_ID)?.oauthConnected).toBe(1)

      // Real model layer request actually uses the restored v2 API key.
      const { createModelRegistry } = await import('@shuvix/agent-runtime')
      const registry = createModelRegistry({ port })
      const model = registry.models.getModel(V2_ID, 'v2-model')
      expect(model).toBeDefined()
      const fetchMock = vi.fn(async () => new Response('{"error":"unauthorized"}', { status: 401 }))
      vi.stubGlobal('fetch', fetchMock)
      const result = await registry.models.streamSimple(model!, CTX).result()
      expect(result.stopReason).toBe('error')
      expect(fetchMock, String(result.errorMessage)).toHaveBeenCalledTimes(1)
      const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
      expect(url).toBe('http://v2.local/v1/chat/completions')
      expect(new Headers(init.headers).get('authorization')).toBe(`Bearer ${V2_API_KEY}`)

      // Disk historical ciphers are not rewritten.
      const rows = raw
        .prepare('SELECT id, apiKey, oauth FROM providers WHERE id IN (?, ?, ?) ORDER BY id')
        .all(V1_ID, V2_ID, V2_OAUTH_ID) as Array<{ id: string; apiKey: string; oauth: string }>
      expect(rows.find((row) => row.id === V1_ID)).toEqual({
        id: V1_ID,
        apiKey: fixture.v1ApiCipher,
        oauth: fixture.v1OauthCipher
      })
      expect(rows.find((row) => row.id === V2_ID)).toEqual({
        id: V2_ID,
        apiKey: fixture.v2ApiCipher,
        oauth: ''
      })
      expect(rows.find((row) => row.id === V2_OAUTH_ID)).toEqual({
        id: V2_OAUTH_ID,
        apiKey: '',
        oauth: fixture.v2OauthCipher
      })
      expect(fixture.v1ApiCipher.startsWith('$SHUVIX_ENC$v1$')).toBe(true)
      expect(fixture.v2ApiCipher.startsWith('$SHUVIX_ENC$v2$')).toBe(true)
    } finally {
      raw.close()
    }
  })

  it('reverse control: initialize before installing protector leaves v2 snapshot empty, while the disk cipher still decrypts after installing protector', async () => {
    const fixture = await createFixture()

    vi.resetModules()
    const { ProviderService } = await import('../providerService')
    const raw = new DatabaseSync(fixture.dbFile)
    pathState.raw = raw
    try {
      const repository = new ProviderSqliteRepository(new NodeSqliteDb(raw))
      const service = new ProviderService({
        repository,
        seedBuiltins: false,
        getBuiltinModels: () => [],
        capabilityResolver: null
      })
      await service.initialize()
      const { providerDao } = await import('../../dao/providerDao')
      expect(providerDao.findById(V1_ID)?.apiKey).toBe(V1_API_KEY)
      expect(providerDao.findById(V2_ID)?.apiKey).toBe('')
      expect(service.getById(V1_ID)).toMatchObject({ apiKey: V1_API_KEY, oauthConnected: 1 })
      expect(service.getById(V2_ID)?.apiKey).toBe('')
      expect(service.readOAuthCredential(V2_ID)).toBeUndefined()
      expect(
        service
          .credentialPort()
          .listProviders()
          .find((r) => r.id === V2_ID)?.apiKey
      ).toBe('')

      const crypto = await import('../../utils/crypto')
      crypto.installMasterKeyProtector(fakeProtector())
      expect(crypto.decrypt(fixture.v2ApiCipher)).toBe(V2_API_KEY)
      expect(crypto.decrypt(fixture.v2OauthCipher)).toBe(V2_OAUTH)
      // Re-running initialize does not refresh the already-committed snapshot.
      await service.initialize()
      expect(service.getById(V2_ID)?.apiKey).toBe('')
      expect(service.readOAuthCredential(V2_OAUTH_ID)).toBeUndefined()
    } finally {
      raw.close()
    }
  })
})

describe('D1 real two-process verification', () => {
  it('child process 1 writes v1/v2 rows and OAuth; child process 2 starts with production helper order and reads via service/port/DAO', async () => {
    const root = mkdtempSync(join(tmpdir(), 'shuvix-provider-startup-child-'))
    roots.push(root)
    const home = join(root, 'home')
    const userData = join(root, 'userData')
    mkdirSync(home, { recursive: true })
    mkdirSync(userData, { recursive: true })
    const dbFile = join(root, 'shuvix.db')
    const bundlePath = await bundleChildFixture(root)

    const written = runChild(bundlePath, 'write', dbFile, home, userData)
    expect(written.v1ApiCipher.startsWith('$SHUVIX_ENC$v1$')).toBe(true)
    expect(written.v1OauthCipher.startsWith('$SHUVIX_ENC$v1$')).toBe(true)
    expect(written.v2ApiCipher.startsWith('$SHUVIX_ENC$v2$')).toBe(true)
    expect(written.v2OauthCipher.startsWith('$SHUVIX_ENC$v2$')).toBe(true)
    expect(existsSync(join(home, '.shuvix', '.session-state'))).toBe(true)
    expect(existsSync(join(home, '.shuvix', '.session-state-v2'))).toBe(true)

    const read = runChild(bundlePath, 'read', dbFile, home, userData)
    expect(read).toMatchObject({
      v1ApiKey: V1_API_KEY,
      v2ApiKey: V2_API_KEY,
      v1OauthConnected: 1,
      v2OauthConnected: 1,
      portV1ApiKey: V1_API_KEY,
      portV2ApiKey: V2_API_KEY,
      daoV1ApiKey: V1_API_KEY,
      daoV2ApiKey: V2_API_KEY,
      daoV1OauthConnected: 1,
      daoV2OauthConnected: 1
    })
    const v1Oauth = JSON.parse(String(read.v1Oauth))
    const v2Oauth = JSON.parse(String(read.v2Oauth))
    expect(v1Oauth).toMatchObject({ access: 'fake-v1-access', refresh: 'fake-v1-refresh' })
    expect(v2Oauth).toMatchObject({ access: 'fake-v2-access', refresh: 'fake-v2-refresh' })
    expect(read.portV1Oauth).toBe(read.v1Oauth)
    expect(read.portV2Oauth).toBe(read.v2Oauth)
    expect(read.disk).toEqual({
      v1Api: written.v1ApiCipher,
      v1Oauth: written.v1OauthCipher,
      v2Api: written.v2ApiCipher,
      v2Oauth: written.v2OauthCipher
    })
  })

  it('reverse two-process control: initialize before protector leaves v2 snapshot/port/DAO empty; protector then decrypts disk cipher; re-initialize still empty', async () => {
    const root = mkdtempSync(join(tmpdir(), 'shuvix-provider-startup-child-rev-'))
    roots.push(root)
    const home = join(root, 'home')
    const userData = join(root, 'userData')
    mkdirSync(home, { recursive: true })
    mkdirSync(userData, { recursive: true })
    const dbFile = join(root, 'shuvix.db')
    const bundlePath = await bundleChildFixture(root)
    const written = runChild(bundlePath, 'write', dbFile, home, userData)

    const reverse = runChild(bundlePath, 'reverse', dbFile, home, userData)
    expect(reverse.before).toMatchObject({
      v1ApiKey: V1_API_KEY,
      v2ApiKey: '',
      portV2ApiKey: '',
      daoV1ApiKey: V1_API_KEY,
      daoV2ApiKey: ''
    })
    expect(reverse.before.v2Oauth).toBeUndefined()
    expect(reverse.decryptedV1).toBe(V1_API_KEY)
    expect(reverse.decryptedV2).toBe(V2_API_KEY)
    expect(JSON.parse(String(reverse.decryptedV2Oauth))).toMatchObject({
      access: 'fake-v2-access',
      refresh: 'fake-v2-refresh'
    })
    expect(reverse.after).toMatchObject({
      v2ApiKey: '',
      portV2ApiKey: ''
    })
    expect(reverse.after.v2Oauth).toBeUndefined()
    const raw = new DatabaseSync(dbFile, { readOnly: true })
    try {
      const row = raw.prepare('SELECT apiKey, oauth FROM providers WHERE id = ?').get(V2_ID) as {
        apiKey: string
        oauth: string
      }
      expect(row.apiKey).toBe(written.v2ApiCipher)
      expect(row.oauth).toBe('')
      const oauthRow = raw.prepare('SELECT oauth FROM providers WHERE id = ?').get(V2_OAUTH_ID) as {
        oauth: string
      }
      expect(oauthRow.oauth).toBe(written.v2OauthCipher)
    } finally {
      raw.close()
    }
  })
})
