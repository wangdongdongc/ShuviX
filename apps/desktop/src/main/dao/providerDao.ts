import {
  PROVIDER_MODEL_SQL_COLUMNS,
  PROVIDER_SQL_COLUMNS,
  availableModelsOf,
  decodeProviderModelRow,
  decodeStoredProviderRow,
  snapshotEntryOf,
  sortModels,
  sortProviders
} from '@shuvix/app-storage'
import { BaseDao } from './database'
import { decryptOrEmpty } from '../utils/crypto'
import type { Provider, ProviderModel } from './types'
import type { AvailableModel } from '../types'

function toProviderView(row: Record<string, unknown>): Provider {
  const stored = decodeStoredProviderRow(row)
  return snapshotEntryOf(stored, decryptOrEmpty(stored.apiKey), undefined).view as Provider
}

/**
 * Provider DAO — read-only synchronous view of the same committed SQLite database.
 *
 * All writes live in the shared ProviderService. Active read entry points reuse the shared row
 * decoders, filtering, ordering and view mapping so the desktop sync path cannot drift from the
 * cross-host rules.
 */
export class ProviderDao extends BaseDao {
  findAll(): Provider[] {
    const rows = this.stmt(`SELECT ${PROVIDER_SQL_COLUMNS} FROM providers`).all() as Array<
      Record<string, unknown>
    >
    const stored = rows.map(decodeStoredProviderRow)
    return sortProviders(stored).map(
      (row) => snapshotEntryOf(row, decryptOrEmpty(row.apiKey), undefined).view as Provider
    )
  }

  findEnabled(): Provider[] {
    return this.findAll().filter((provider) => provider.isEnabled === 1)
  }

  findById(id: string): Provider | undefined {
    const row = this.stmt(`SELECT ${PROVIDER_SQL_COLUMNS} FROM providers WHERE id = ?`).get(id) as
      | Record<string, unknown>
      | undefined
    return row ? toProviderView(row) : undefined
  }

  pick<K extends keyof Provider>(id: string, fields: K[]): Pick<Provider, K> | undefined {
    const provider = this.findById(id)
    if (!provider) return undefined
    const out: Partial<Provider> = {}
    for (const field of fields) {
      ;(out as Record<string, unknown>)[field] = provider[field]
    }
    return out as Pick<Provider, K>
  }

  findAllModels(): ProviderModel[] {
    const rows = this.stmt(
      `SELECT ${PROVIDER_MODEL_SQL_COLUMNS} FROM provider_models`
    ).all() as Array<Record<string, unknown>>
    return sortModels(rows.map(decodeProviderModelRow)) as ProviderModel[]
  }

  findModelsByProvider(providerId: string): ProviderModel[] {
    const rows = this.stmt(
      `SELECT ${PROVIDER_MODEL_SQL_COLUMNS} FROM provider_models WHERE providerId = ?`
    ).all(providerId) as Array<Record<string, unknown>>
    return sortModels(rows.map(decodeProviderModelRow)) as ProviderModel[]
  }

  findEnabledModels(providerId: string): ProviderModel[] {
    return this.findModelsByProvider(providerId).filter((model) => model.isEnabled === 1)
  }

  findAllEnabledModels(): AvailableModel[] {
    const providerRows = this.stmt(`SELECT ${PROVIDER_SQL_COLUMNS} FROM providers`).all() as Array<
      Record<string, unknown>
    >
    const modelRows = this.stmt(
      `SELECT ${PROVIDER_MODEL_SQL_COLUMNS} FROM provider_models`
    ).all() as Array<Record<string, unknown>>
    return availableModelsOf(
      providerRows.map(decodeStoredProviderRow),
      modelRows.map(decodeProviderModelRow)
    ) as AvailableModel[]
  }
}

export const providerDao = new ProviderDao()
