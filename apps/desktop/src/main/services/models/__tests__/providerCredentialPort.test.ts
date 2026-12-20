/**
 * providerCredentialPort —— 桌面模型层端口，跑在共享 ProviderService + 真 v44 SQL + 真桌面加密上。
 *
 * 读取来自共享已提交快照（同步、现读），写入 await 共享事务确认；加密仍是 utils/crypto 的
 * `$SHUVIX_ENC$v1$` 格式。PCP/ADR 原断言全部保留。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import type { SqliteDatabase, SqliteExecutor, SqliteValue } from '@earendil-works/chord/sqlite'

vi.mock('../../../utils/paths', async () => {
  const { mkdtempSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const dir = mkdtempSync(join(tmpdir(), 'shuvix-port-test-'))
  return { getUserConfigDir: () => dir }
})

import {
  ProviderService,
  ProviderSqliteRepository,
  type ProviderCredentialPortView,
  type ProviderSecretCodec
} from '@shuvix/app-storage'
import { createDbCredentialStore, createModelRegistry } from '@shuvix/agent-runtime'
import { migrations } from '../../../dao/migrations'
import { decrypt, encrypt } from '../../../utils/crypto'

type Db = Parameters<(typeof migrations)[number]['up']>[0]

const XAI_UUID = '0193a7c2-0000-7000-8000-0000000000a1'
const CUSTOM_UUID = '0193a7c2-0000-7000-8000-0000000000c1'
const ENC_PREFIX = '$SHUVIX_ENC$v1$'

const state = vi.hoisted(() => ({ db: null as unknown as DatabaseSync }))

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

const desktopCodec: ProviderSecretCodec = {
  encrypt: (plaintext) => encrypt(plaintext),
  decrypt: (ciphertext) => {
    try {
      return decrypt(ciphertext) || undefined
    } catch {
      return undefined
    }
  }
}

function createService(): ProviderService {
  return new ProviderService({
    repository: new ProviderSqliteRepository(new NodeSqliteDb(state.db)),
    codec: desktopCodec,
    seedBuiltins: false
  })
}

async function prepareService(): Promise<ProviderService> {
  const service = createService()
  await service.initialize()
  return service
}

function insertProvider(row: {
  id: string
  name: string
  isBuiltin: 0 | 1
  isEnabled?: 0 | 1
  apiKey?: string
  rawApiKey?: string
  displayName?: string
  baseUrl?: string
  apiProtocol?: string
  metadata?: string
  sortOrder?: number
}): void {
  state.db
    .prepare(
      `INSERT INTO providers (id, name, displayName, apiKey, baseUrl, apiProtocol, metadata, isBuiltin, isEnabled, sortOrder, createdAt, updatedAt)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 1)`
    )
    .run(
      row.id,
      row.name,
      row.displayName ?? '',
      row.rawApiKey ?? encrypt(row.apiKey ?? ''),
      row.baseUrl ?? '',
      row.apiProtocol ?? 'openai-completions',
      row.metadata ?? '{}',
      row.isBuiltin,
      row.isEnabled ?? 1,
      row.sortOrder ?? 0
    )
}

function insertModel(
  id: string,
  providerId: string,
  modelId: string,
  options: { isEnabled?: 0 | 1; capabilities?: string | null; sortOrder?: number } = {}
): void {
  state.db
    .prepare(
      'INSERT INTO provider_models (id, providerId, modelId, isEnabled, sortOrder, capabilities) VALUES (?, ?, ?, ?, ?, ?)'
    )
    .run(
      id,
      providerId,
      modelId,
      options.isEnabled ?? 1,
      options.sortOrder ?? 0,
      options.capabilities === undefined ? '{}' : options.capabilities
    )
}

function rawOAuthColumn(id: string): string {
  return (state.db.prepare('SELECT oauth FROM providers WHERE id = ?').get(id) as { oauth: string })
    .oauth
}

function rawApiKeyColumn(id: string): string {
  return (
    state.db.prepare('SELECT apiKey FROM providers WHERE id = ?').get(id) as { apiKey: string }
  ).apiKey
}

beforeEach(() => {
  state.db = new DatabaseSync(':memory:')
  for (const m of migrations) m.up(state.db as unknown as Db)
})

afterEach(() => {
  state.db.close()
})

describe('listProviders / listModels', () => {
  it('PCP-1 every row incl. disabled, booleans, decrypted key, no oauth column, findAll order', async () => {
    insertProvider({ id: 'openai', name: 'openai', isBuiltin: 1, isEnabled: 0, sortOrder: 1 })
    insertProvider({
      id: XAI_UUID,
      name: 'xai',
      displayName: 'xAI',
      isBuiltin: 1,
      apiKey: 'sk-xai',
      sortOrder: 0
    })
    insertProvider({
      id: CUSTOM_UUID,
      name: 'My Proxy',
      isBuiltin: 0,
      apiKey: 'sk-proxy',
      baseUrl: 'http://proxy.test/v1',
      apiProtocol: 'anthropic-messages',
      metadata: '{"customHeaders":{"X-Key":"v"}}',
      sortOrder: 5
    })
    const service = await prepareService()
    const port = service.credentialPort() as ProviderCredentialPortView
    await port.saveOAuth(XAI_UUID, '{"type":"oauth","access":"a","refresh":"r","expires":1}')

    const rows = service.credentialPort().listProviders()

    expect(rows.map((r) => r.id)).toEqual(service.listAll().map((p) => p.id))
    expect(rows.map((r) => r.id)).toEqual([CUSTOM_UUID, XAI_UUID, 'openai'])
    expect(rows).toEqual([
      {
        id: CUSTOM_UUID,
        name: 'My Proxy',
        displayName: '',
        isBuiltin: false,
        isEnabled: true,
        apiKey: 'sk-proxy',
        baseUrl: 'http://proxy.test/v1',
        apiProtocol: 'anthropic-messages',
        metadata: '{"customHeaders":{"X-Key":"v"}}'
      },
      {
        id: XAI_UUID,
        name: 'xai',
        displayName: 'xAI',
        isBuiltin: true,
        isEnabled: true,
        apiKey: 'sk-xai',
        baseUrl: '',
        apiProtocol: 'openai-completions',
        metadata: '{}'
      },
      {
        id: 'openai',
        name: 'openai',
        displayName: '',
        isBuiltin: true,
        isEnabled: false,
        apiKey: '',
        baseUrl: '',
        apiProtocol: 'openai-completions',
        metadata: '{}'
      }
    ])
    for (const row of rows) {
      expect(Object.keys(row)).not.toContain('oauth')
      expect(JSON.stringify(row)).not.toContain(ENC_PREFIX)
    }
  })

  it('PCP-2 a key that cannot be decrypted reads as "" and the other rows still list', async () => {
    insertProvider({ id: 'xai', name: 'xai', isBuiltin: 1, apiKey: 'sk-good' })
    insertProvider({
      id: 'openai',
      name: 'openai',
      isBuiltin: 1,
      rawApiKey: `${ENC_PREFIX}00:00:00`
    })

    const service = await prepareService()
    const rows = service.credentialPort().listProviders()

    expect(rows.find((r) => r.id === 'openai')?.apiKey).toBe('')
    expect(rows.find((r) => r.id === 'xai')?.apiKey).toBe('sk-good')
  })

  it('PCP-3 every model row of every provider incl. disabled; NULL capabilities → ""', async () => {
    insertProvider({ id: 'xai', name: 'xai', isBuiltin: 1 })
    insertProvider({ id: CUSTOM_UUID, name: 'P', isBuiltin: 0 })
    insertModel('m1', 'xai', 'grok-4.5', { capabilities: '{"reasoning":true}', sortOrder: 0 })
    insertModel('m2', CUSTOM_UUID, 'llama', { isEnabled: 0, capabilities: null, sortOrder: 1 })

    const service = await prepareService()
    const models = service.credentialPort().listModels()

    expect(models).toEqual([
      {
        providerId: 'xai',
        modelId: 'grok-4.5',
        isEnabled: true,
        capabilities: '{"reasoning":true}'
      },
      { providerId: CUSTOM_UUID, modelId: 'llama', isEnabled: false, capabilities: '' }
    ])
  })
})

describe('OAuth records', () => {
  beforeEach(() => {
    insertProvider({ id: XAI_UUID, name: 'xai', isBuiltin: 1, apiKey: 'sk-xai' })
  })

  it('PCP-4 saveOAuth → readOAuth returns the exact JSON text, extras included', async () => {
    const service = await prepareService()
    const port = service.credentialPort()
    const json = JSON.stringify({
      type: 'oauth',
      access: 'acc-1',
      refresh: 'ref-1',
      expires: 1_900_000_000_000,
      accountId: 'acct-42',
      enterprise: { url: 'https://corp.example', seats: 3 }
    })

    await port.saveOAuth(XAI_UUID, json)

    expect(port.readOAuth(XAI_UUID)).toBe(json)
  })

  it('PCP-5 at rest: the column is $SHUVIX_ENC$v1$ ciphertext without the tokens; decrypt = JSON', async () => {
    const service = await prepareService()
    const port = service.credentialPort()
    const json = '{"type":"oauth","access":"secret-access","refresh":"secret-refresh","expires":5}'

    await port.saveOAuth(XAI_UUID, json)

    const column = rawOAuthColumn(XAI_UUID)
    expect(column.startsWith(ENC_PREFIX)).toBe(true)
    expect(column).not.toContain('secret-access')
    expect(column).not.toContain('secret-refresh')
    expect(decrypt(column)).toBe(json)
  })

  it('PCP-6 a pre-1.0 record (no type) is read as is and the credential store reads it as OAuth', async () => {
    const legacy = JSON.stringify({ access: 'old-acc', refresh: 'old-ref', expires: 1234 })
    state.db.prepare('UPDATE providers SET oauth = ? WHERE id = ?').run(encrypt(legacy), XAI_UUID)
    const service = await prepareService()
    const port = service.credentialPort()

    expect(port.readOAuth(XAI_UUID)).toBe(legacy)
    const credential = await createDbCredentialStore(port).read('xai')
    expect(credential).toEqual({
      type: 'oauth',
      access: 'old-acc',
      refresh: 'old-ref',
      expires: 1234
    })
  })

  it('PCP-7 no record, or a record that cannot be decrypted → undefined (never throws)', async () => {
    const service = await prepareService()
    const port = service.credentialPort()
    expect(port.readOAuth(XAI_UUID)).toBeUndefined()
    expect(port.readOAuth('no-such-row')).toBeUndefined()

    state.db
      .prepare('UPDATE providers SET oauth = ? WHERE id = ?')
      .run(`${ENC_PREFIX}00:00:00`, XAI_UUID)
    const reloaded = await prepareService()
    expect(() => reloaded.credentialPort().readOAuth(XAI_UUID)).not.toThrow()
    expect(reloaded.credentialPort().readOAuth(XAI_UUID)).toBeUndefined()
  })

  it('PCP-8 clearOAuth removes the record only: the key stays, oauthConnected goes back to 0', async () => {
    const service = await prepareService()
    const port = service.credentialPort()
    await port.saveOAuth(XAI_UUID, '{"type":"oauth","access":"a","refresh":"r","expires":1}')
    expect(service.getById(XAI_UUID)?.oauthConnected).toBe(1)

    await port.clearOAuth(XAI_UUID)

    expect(port.readOAuth(XAI_UUID)).toBeUndefined()
    expect(rawOAuthColumn(XAI_UUID)).toBe('')
    expect(port.listProviders()[0].apiKey).toBe('sk-xai')
    expect(service.getById(XAI_UUID)?.oauthConnected).toBe(0)
  })

  it('PCP-9 saveApiKey stores the key encrypted and listProviders reads it back', async () => {
    const service = await prepareService()
    const port = service.credentialPort()

    await port.saveApiKey?.(XAI_UUID, 'sk-new')

    expect(rawApiKeyColumn(XAI_UUID).startsWith(ENC_PREFIX)).toBe(true)
    expect(rawApiKeyColumn(XAI_UUID)).not.toContain('sk-new')
    expect(port.listProviders()[0].apiKey).toBe('sk-new')
  })

  it('PCP-10 the renderer-facing view carries oauthConnected only, never the credential', async () => {
    const service = await prepareService()
    const port = service.credentialPort()
    await port.saveOAuth(
      XAI_UUID,
      '{"type":"oauth","access":"acc-x","refresh":"ref-x","expires":1}'
    )

    for (const view of [service.listAll()[0], service.getById(XAI_UUID)]) {
      expect(view?.oauthConnected).toBe(1)
      const text = JSON.stringify(view)
      expect(text).not.toContain('acc-x')
      expect(text).not.toContain('ref-x')
      expect(text).not.toContain(ENC_PREFIX)
      expect(Object.keys(view ?? {})).not.toContain('oauth')
    }
  })
})

describe('addressing through the port and the credential store', () => {
  const future = (): number => Date.now() + 60 * 60 * 1000

  beforeEach(() => {
    insertProvider({ id: XAI_UUID, name: 'xai', isBuiltin: 1, apiKey: 'sk-builtin' })
    insertProvider({ id: CUSTOM_UUID, name: 'XAI', isBuiltin: 0, apiKey: 'sk-custom' })
  })

  it('ADR-1 a builtin row with a uuid id is addressed by its slug, never by the uuid', async () => {
    const service = await prepareService()
    const port = service.credentialPort()
    await port.saveOAuth(
      XAI_UUID,
      JSON.stringify({ type: 'oauth', access: 'acc', refresh: 'ref', expires: future() })
    )
    const store = createDbCredentialStore(port)
    const registry = createModelRegistry({ port })

    expect(await store.read('xai')).toMatchObject({ type: 'oauth', access: 'acc' })
    expect(await store.read(XAI_UUID)).toBeUndefined()
    expect(await registry.models.checkAuth('xai')).toEqual({ source: 'OAuth', type: 'oauth' })
  })

  it('ADR-2 a custom row whose name spells the slug never gets the builtin OAuth; logout clears only the builtin', async () => {
    const service = await prepareService()
    const port = service.credentialPort()
    await port.saveOAuth(
      XAI_UUID,
      JSON.stringify({ type: 'oauth', access: 'acc', refresh: 'ref', expires: future() })
    )
    const registry = createModelRegistry({ port })

    const custom = await registry.models.getAuth(CUSTOM_UUID)
    expect(custom?.auth.apiKey).toBe('sk-custom')

    await port.saveOAuth(CUSTOM_UUID, '{"type":"oauth","access":"c","refresh":"c","expires":1}')
    await registry.models.logout('xai')

    expect(port.readOAuth(XAI_UUID)).toBeUndefined()
    expect(port.readOAuth(CUSTOM_UUID)).toBeDefined()
  })

  it('ADR-3 after logout the API key takes over again', async () => {
    const service = await prepareService()
    const port = service.credentialPort()
    await port.saveOAuth(
      XAI_UUID,
      JSON.stringify({ type: 'oauth', access: 'acc', refresh: 'ref', expires: future() })
    )
    const registry = createModelRegistry({ port })
    expect((await registry.models.checkAuth('xai'))?.type).toBe('oauth')

    await registry.models.logout('xai')

    expect((await registry.models.checkAuth('xai'))?.type).toBe('api_key')
    expect((await registry.models.getAuth('xai'))?.auth.apiKey).toBe('sk-builtin')
  })

  it('ADR-4 modelRefOf: builtin uuid row → slug, custom row → its row id, unknown row → undefined', async () => {
    const service = await prepareService()
    const registry = createModelRegistry({ port: service.credentialPort() })

    expect(registry.modelRefOf(XAI_UUID, 'grok-4.5')).toEqual({ provider: 'xai', id: 'grok-4.5' })
    expect(registry.modelRefOf(CUSTOM_UUID, 'llama')).toEqual({
      provider: CUSTOM_UUID,
      id: 'llama'
    })
    expect(registry.modelRefOf('no-such-row', 'x')).toBeUndefined()
  })
})
