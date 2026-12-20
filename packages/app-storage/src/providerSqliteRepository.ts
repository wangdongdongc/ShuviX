import type { SqliteDatabase, SqliteExecutor } from '@earendil-works/chord/sqlite'
import {
  PROVIDER_MODEL_SQL_COLUMNS,
  PROVIDER_SQL_COLUMNS,
  ProviderWriteNotAppliedError,
  type ProviderModelPatch,
  type ProviderModelRow,
  type ProviderRepository,
  type ProviderStoragePatch,
  type ProviderStoreTx,
  type ProviderTableSnapshot,
  type StoredProviderRow
} from './providerCatalogCore'

export function decodeStoredProviderRow(row: Record<string, unknown>): StoredProviderRow {
  return {
    id: String(row.id),
    name: String(row.name ?? ''),
    displayName: String(row.displayName ?? ''),
    apiKey: String(row.apiKey ?? ''),
    baseUrl: String(row.baseUrl ?? ''),
    apiProtocol: String(row.apiProtocol ?? 'openai-completions'),
    metadata: String(row.metadata ?? '{}'),
    isBuiltin: Number(row.isBuiltin ?? 0),
    isEnabled: Number(row.isEnabled ?? 0),
    sortOrder: Number(row.sortOrder ?? 0),
    createdAt: Number(row.createdAt ?? 0),
    updatedAt: Number(row.updatedAt ?? 0),
    oauth: String(row.oauth ?? '')
  }
}

export function decodeProviderModelRow(row: Record<string, unknown>): ProviderModelRow {
  return {
    id: String(row.id),
    providerId: String(row.providerId ?? ''),
    modelId: String(row.modelId ?? ''),
    isEnabled: Number(row.isEnabled ?? 0),
    sortOrder: Number(row.sortOrder ?? 0),
    capabilities:
      row.capabilities === null || row.capabilities === undefined ? '' : String(row.capabilities)
  }
}

function buildProviderUpdate(patch: ProviderStoragePatch): {
  sql: string
  values: Array<string | number>
} | null {
  const sets: string[] = []
  const values: Array<string | number> = []
  const columns: Array<[keyof ProviderStoragePatch, string]> = [
    ['name', 'name'],
    ['displayName', 'displayName'],
    ['apiKey', 'apiKey'],
    ['baseUrl', 'baseUrl'],
    ['apiProtocol', 'apiProtocol'],
    ['metadata', 'metadata'],
    ['isEnabled', 'isEnabled'],
    ['sortOrder', 'sortOrder'],
    ['updatedAt', 'updatedAt'],
    ['oauth', 'oauth']
  ]
  for (const [key, column] of columns) {
    const value = patch[key]
    if (value === undefined) continue
    sets.push(`${column} = ?`)
    values.push(value)
  }
  if (sets.length === 0) return null
  return { sql: `UPDATE providers SET ${sets.join(', ')} WHERE id = ?`, values }
}

function buildModelUpdate(patch: ProviderModelPatch): {
  sql: string
  values: Array<string | number>
} | null {
  const sets: string[] = []
  const values: Array<string | number> = []
  if (patch.isEnabled !== undefined) {
    sets.push('isEnabled = ?')
    values.push(patch.isEnabled)
  }
  if (patch.sortOrder !== undefined) {
    sets.push('sortOrder = ?')
    values.push(patch.sortOrder)
  }
  if (patch.capabilities !== undefined) {
    sets.push('capabilities = ?')
    values.push(patch.capabilities)
  }
  if (sets.length === 0) return null
  return { sql: `UPDATE provider_models SET ${sets.join(', ')} WHERE id = ?`, values }
}

async function changedRows(executor: SqliteExecutor): Promise<number> {
  const row = await executor.get<{ changes: number }>('SELECT changes() AS changes')
  return Number(row?.changes ?? 0)
}

class SqliteProviderTx implements ProviderStoreTx {
  constructor(private readonly db: SqliteExecutor) {}

  async listProviders(): Promise<StoredProviderRow[]> {
    const rows = await this.db.all<Record<string, unknown>>(
      `SELECT ${PROVIDER_SQL_COLUMNS} FROM providers`
    )
    return rows.map(decodeStoredProviderRow)
  }
  async findProvider(id: string): Promise<StoredProviderRow | undefined> {
    const row = await this.db.get<Record<string, unknown>>(
      `SELECT ${PROVIDER_SQL_COLUMNS} FROM providers WHERE id = ?`,
      id
    )
    return row ? decodeStoredProviderRow(row) : undefined
  }
  async insertProvider(row: StoredProviderRow): Promise<number> {
    await this.db.run(
      `INSERT INTO providers (${PROVIDER_SQL_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      row.id,
      row.name,
      row.displayName,
      row.apiKey,
      row.baseUrl,
      row.apiProtocol,
      row.metadata,
      row.isBuiltin,
      row.isEnabled,
      row.sortOrder,
      row.createdAt,
      row.updatedAt,
      row.oauth
    )
    return changedRows(this.db)
  }
  async updateProvider(id: string, patch: ProviderStoragePatch): Promise<number> {
    const update = buildProviderUpdate(patch)
    if (!update) return 0
    await this.db.run(update.sql, ...update.values, id)
    return changedRows(this.db)
  }
  async deleteProvider(id: string): Promise<number> {
    await this.db.run('DELETE FROM providers WHERE id = ?', id)
    return changedRows(this.db)
  }
  async listModels(providerId?: string): Promise<ProviderModelRow[]> {
    const rows = providerId
      ? await this.db.all<Record<string, unknown>>(
          `SELECT ${PROVIDER_MODEL_SQL_COLUMNS} FROM provider_models WHERE providerId = ?`,
          providerId
        )
      : await this.db.all<Record<string, unknown>>(
          `SELECT ${PROVIDER_MODEL_SQL_COLUMNS} FROM provider_models`
        )
    return rows.map(decodeProviderModelRow)
  }
  async findModel(id: string): Promise<ProviderModelRow | undefined> {
    const row = await this.db.get<Record<string, unknown>>(
      `SELECT ${PROVIDER_MODEL_SQL_COLUMNS} FROM provider_models WHERE id = ?`,
      id
    )
    return row ? decodeProviderModelRow(row) : undefined
  }
  async insertModel(row: ProviderModelRow): Promise<number> {
    await this.db.run(
      `INSERT INTO provider_models (${PROVIDER_MODEL_SQL_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?)`,
      row.id,
      row.providerId,
      row.modelId,
      row.isEnabled,
      row.sortOrder,
      row.capabilities
    )
    return changedRows(this.db)
  }
  async updateModel(id: string, patch: ProviderModelPatch): Promise<number> {
    const update = buildModelUpdate(patch)
    if (!update) return 0
    await this.db.run(update.sql, ...update.values, id)
    return changedRows(this.db)
  }
  async deleteModel(id: string): Promise<number> {
    await this.db.run('DELETE FROM provider_models WHERE id = ?', id)
    return changedRows(this.db)
  }
  async getSetting(key: string): Promise<string | undefined> {
    const row = await this.db.get<{ value: string }>(
      'SELECT value FROM settings WHERE key = ?',
      key
    )
    return row?.value
  }
  async setSetting(key: string, value: string): Promise<void> {
    await this.db.run('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)', key, value)
    const changes = await changedRows(this.db)
    const persisted = await this.db.get<{ value: string }>(
      'SELECT value FROM settings WHERE key = ?',
      key
    )
    if (changes !== 1 || !persisted || persisted.value !== value) {
      throw new ProviderWriteNotAppliedError(`settings:${key}`)
    }
  }
}

/** Shared SQL and row mapping for provider tables (desktop sync DB and native iOS async SQLite). */
export class ProviderSqliteRepository implements ProviderRepository {
  constructor(private readonly db: SqliteDatabase) {}

  async loadAll(): Promise<ProviderTableSnapshot> {
    const providerRows = await this.db.all<Record<string, unknown>>(
      `SELECT ${PROVIDER_SQL_COLUMNS} FROM providers`
    )
    const modelRows = await this.db.all<Record<string, unknown>>(
      `SELECT ${PROVIDER_MODEL_SQL_COLUMNS} FROM provider_models`
    )
    return {
      providers: providerRows.map(decodeStoredProviderRow),
      models: modelRows.map(decodeProviderModelRow)
    }
  }

  async transaction<T>(callback: (tx: ProviderStoreTx) => Promise<T>): Promise<T> {
    return this.db.transaction(async (transaction) => callback(new SqliteProviderTx(transaction)))
  }
}
