/**
 * Child-process fixture for D1 real two-process verification. Bundled by esbuild into a temp
 * directory; electron and dao/database import boundaries are replaced with temp stubs so the
 * child runs real utils/crypto, providerCodec, providerStartup and shared ProviderService against
 * a real v44 SQLite file in a temporary HOME.
 */
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import type { SqliteDatabase, SqliteExecutor, SqliteValue } from '@earendil-works/chord/sqlite'
import { ProviderService, ProviderSqliteRepository } from '@shuvix/app-storage'
import { migrations } from '../../../dao/migrations'
import { providerDao } from '../../../dao/providerDao'
import { installMasterKeyProtector, type MasterKeyProtector } from '../../../utils/crypto'
import { desktopProviderSecretCodec } from '../../providerCodec'
import { initializeDesktopProviders } from '../../providerStartup'

type Db = Parameters<(typeof migrations)[number]['up']>[0]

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

function openService(raw: DatabaseSync): ProviderService {
  const service = new ProviderService({
    repository: new ProviderSqliteRepository(new NodeSqliteDb(raw)),
    codec: desktopProviderSecretCodec,
    seedBuiltins: false,
    capabilityResolver: null,
    getBuiltinModels: () => []
  })
  return service
}

function cipherRows(raw: DatabaseSync): {
  v1Api: string
  v1Oauth: string
  v2Api: string
  v2Oauth: string
} {
  const row = (id: string): { apiKey: string; oauth: string } =>
    raw.prepare('SELECT apiKey, oauth FROM providers WHERE id = ?').get(id) as {
      apiKey: string
      oauth: string
    }
  const v1 = row(V1_ID)
  const v2 = row(V2_ID)
  const v2Oauth = row(V2_OAUTH_ID)
  return {
    v1Api: v1.apiKey,
    v1Oauth: v1.oauth,
    v2Api: v2.apiKey,
    v2Oauth: v2Oauth.oauth
  }
}

async function main(): Promise<void> {
  const [mode, dbFile] = process.argv.slice(2)
  if (!mode || !dbFile) throw new Error('usage: fixture <write|read|reverse> <dbFile>')
  const raw = new DatabaseSync(dbFile)
  try {
    if (mode === 'write') {
      for (const migration of migrations) migration.up(raw as unknown as Db)
      installMasterKeyProtector(null)
      const v1ApiCipher = await Promise.resolve(desktopProviderSecretCodec.encrypt(V1_API_KEY))
      const v1OauthCipher = await Promise.resolve(desktopProviderSecretCodec.encrypt(V1_OAUTH))
      installMasterKeyProtector(fakeProtector())
      const v2ApiCipher = await Promise.resolve(desktopProviderSecretCodec.encrypt(V2_API_KEY))
      const v2OauthCipher = await Promise.resolve(desktopProviderSecretCodec.encrypt(V2_OAUTH))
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
      process.stdout.write(
        JSON.stringify({
          v1ApiCipher,
          v1OauthCipher,
          v2ApiCipher,
          v2OauthCipher
        })
      )
      return
    }

    if (mode === 'read') {
      const service = openService(raw)
      await initializeDesktopProviders({ service, protector: fakeProtector() })
      const port = service.credentialPort()
      ;(globalThis as Record<string, unknown>).__SHUVIX_TEST_DB__ = raw
      const out = {
        v1ApiKey: service.getById(V1_ID)?.apiKey,
        v2ApiKey: service.getById(V2_ID)?.apiKey,
        v1OauthConnected: service.getById(V1_ID)?.oauthConnected,
        v2OauthConnected: service.getById(V2_OAUTH_ID)?.oauthConnected,
        v1Oauth: service.readOAuthCredential(V1_ID),
        v2Oauth: service.readOAuthCredential(V2_OAUTH_ID),
        portV1ApiKey: port.listProviders().find((row) => row.id === V1_ID)?.apiKey,
        portV2ApiKey: port.listProviders().find((row) => row.id === V2_ID)?.apiKey,
        portV1Oauth: port.readOAuth(V1_ID),
        portV2Oauth: port.readOAuth(V2_OAUTH_ID),
        daoV1ApiKey: providerDao.findById(V1_ID)?.apiKey,
        daoV2ApiKey: providerDao.findById(V2_ID)?.apiKey,
        daoV1OauthConnected: providerDao.findById(V1_ID)?.oauthConnected,
        daoV2OauthConnected: providerDao.findById(V2_OAUTH_ID)?.oauthConnected,
        disk: cipherRows(raw)
      }
      process.stdout.write(JSON.stringify(out))
      return
    }

    if (mode === 'reverse') {
      const service = openService(raw)
      await service.initialize()
      ;(globalThis as Record<string, unknown>).__SHUVIX_TEST_DB__ = raw
      const before = {
        v1ApiKey: service.getById(V1_ID)?.apiKey,
        v2ApiKey: service.getById(V2_ID)?.apiKey,
        v2Oauth: service.readOAuthCredential(V2_OAUTH_ID),
        portV2ApiKey: service
          .credentialPort()
          .listProviders()
          .find((row) => row.id === V2_ID)?.apiKey,
        daoV1ApiKey: providerDao.findById(V1_ID)?.apiKey,
        daoV2ApiKey: providerDao.findById(V2_ID)?.apiKey
      }
      installMasterKeyProtector(fakeProtector())
      const ciphers = cipherRows(raw)
      const decryptedV1 = await Promise.resolve(desktopProviderSecretCodec.decrypt(ciphers.v1Api))
      const decryptedV2 = await Promise.resolve(desktopProviderSecretCodec.decrypt(ciphers.v2Api))
      const decryptedV2Oauth = await Promise.resolve(
        desktopProviderSecretCodec.decrypt(ciphers.v2Oauth)
      )
      await service.initialize()
      const after = {
        v2ApiKey: service.getById(V2_ID)?.apiKey,
        v2Oauth: service.readOAuthCredential(V2_OAUTH_ID),
        portV2ApiKey: service
          .credentialPort()
          .listProviders()
          .find((row) => row.id === V2_ID)?.apiKey
      }
      process.stdout.write(
        JSON.stringify({ before, decryptedV1, decryptedV2, decryptedV2Oauth, after })
      )
      return
    }

    throw new Error(`unknown mode: ${mode}`)
  } finally {
    raw.close()
  }
}

main().catch((error) => {
  process.stderr.write(error instanceof Error ? (error.stack ?? error.message) : String(error))
  process.exitCode = 1
})
