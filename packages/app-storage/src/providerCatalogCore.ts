import type {
  ApiProtocol,
  AvailableModel,
  ModelCapabilities,
  ProviderInfo,
  ProviderModelInfo
} from '@shuvix/chat-protocol/types/provider'
import { API_PROTOCOL_OPTIONS } from '@shuvix/chat-protocol/types/provider'
import { BUILTIN_PROVIDERS } from '@shuvix/chat-protocol/providerCatalog'
import { parseOAuthCredentialJson, piProviderIdOf } from '@shuvix/chat-protocol/providerIdentity'
import { v7 as uuidv7 } from 'uuid'

export const PROVIDER_SQL_COLUMNS =
  'id, name, displayName, apiKey, baseUrl, apiProtocol, metadata, isBuiltin, isEnabled, sortOrder, createdAt, updatedAt, oauth'
export const PROVIDER_MODEL_SQL_COLUMNS =
  'id, providerId, modelId, isEnabled, sortOrder, capabilities'
export const PROVIDER_LEGACY_MIGRATION_KEY = 'provider.iosLegacyMigration.v1'

export class ProviderWriteNotAppliedError extends Error {
  constructor(id: string) {
    super(`Provider write was not applied: ${id}`)
    this.name = 'ProviderWriteNotAppliedError'
  }
}
export class ProviderStateConflictError extends Error {
  constructor(id: string) {
    super(`Provider state changed before write: ${id}`)
    this.name = 'ProviderStateConflictError'
  }
}
export class ProviderSyncConflictError extends Error {
  constructor(providerId: string) {
    super(`Provider changed during model sync: ${providerId}`)
    this.name = 'ProviderSyncConflictError'
  }
}
export class ProviderValidationError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ProviderValidationError'
  }
}
export class ProviderSecretUnavailableError extends Error {
  constructor(message = 'Provider secret key is unavailable') {
    super(message)
    this.name = 'ProviderSecretUnavailableError'
  }
}
export class ProviderLegacyMigrationError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ProviderLegacyMigrationError'
  }
}
export class ProviderLegacyMigrationConflictError extends ProviderLegacyMigrationError {
  constructor(message: string) {
    super(message)
    this.name = 'ProviderLegacyMigrationConflictError'
  }
}

/** Encrypted row matching frozen v44 `providers`. */
export interface StoredProviderRow {
  id: string
  name: string
  displayName: string
  apiKey: string
  baseUrl: string
  apiProtocol: string
  metadata: string
  isBuiltin: number
  isEnabled: number
  sortOrder: number
  createdAt: number
  updatedAt: number
  oauth: string
}

/** Row matching frozen v44 `provider_models`. */
export interface ProviderModelRow {
  id: string
  providerId: string
  modelId: string
  isEnabled: number
  sortOrder: number
  capabilities: string
}

export interface ProviderTableSnapshot {
  providers: StoredProviderRow[]
  models: ProviderModelRow[]
}
export interface ProviderStoragePatch {
  name?: string
  displayName?: string
  apiKey?: string
  baseUrl?: string
  apiProtocol?: string
  metadata?: string
  isEnabled?: number
  sortOrder?: number
  updatedAt?: number
  oauth?: string
}
export interface ProviderModelPatch {
  isEnabled?: number
  sortOrder?: number
  capabilities?: string
}
export interface ProviderStoreTx {
  listProviders(): Promise<StoredProviderRow[]>
  findProvider(id: string): Promise<StoredProviderRow | undefined>
  insertProvider(row: StoredProviderRow): Promise<number>
  updateProvider(id: string, patch: ProviderStoragePatch): Promise<number>
  deleteProvider(id: string): Promise<number>
  listModels(providerId?: string): Promise<ProviderModelRow[]>
  findModel(id: string): Promise<ProviderModelRow | undefined>
  insertModel(row: ProviderModelRow): Promise<number>
  updateModel(id: string, patch: ProviderModelPatch): Promise<number>
  deleteModel(id: string): Promise<number>
  getSetting(key: string): Promise<string | undefined>
  setSetting(key: string, value: string): Promise<void>
}
export interface ProviderRepository {
  loadAll(): Promise<ProviderTableSnapshot>
  transaction<T>(callback: (tx: ProviderStoreTx) => Promise<T>): Promise<T>
}
export interface ProviderSecretCodec {
  encrypt(plaintext: string): Promise<string> | string
  decrypt(ciphertext: string): Promise<string | undefined> | string | undefined
}
export interface ProviderSnapshotEntry {
  stored: StoredProviderRow
  view: ProviderInfo
  oauthRaw?: string
}
export interface BuiltinCatalogModel {
  id: string
  reasoning?: boolean
  input?: readonly string[] | string
  contextWindow?: number
  maxTokens?: number
}
export interface ProviderCapabilityResolver {
  isReady(): boolean
  getModelCapabilities(
    modelId: string,
    providerName?: string,
    baseUrl?: string
  ): ModelCapabilities | null
}

export function providerRandomId(): string {
  return uuidv7()
}
export { piProviderIdOf }
export function isCustomApiProtocol(value: unknown): value is ApiProtocol {
  return typeof value === 'string' && API_PROTOCOL_OPTIONS.some((option) => option.value === value)
}
export function builtinProviderOfName(
  name: string
): (typeof BUILTIN_PROVIDERS)[number] | undefined {
  const normalized = name.trim().toLowerCase()
  return BUILTIN_PROVIDERS.find((provider) => provider.name === normalized)
}
export function providerDiscoveryProtocol(provider: {
  name: string
  isBuiltin: number
  apiProtocol: string
}): string {
  if (provider.isBuiltin === 1) {
    const builtin = builtinProviderOfName(provider.name)
    if (builtin) return builtin.defaultApi
  }
  return provider.apiProtocol || 'openai-completions'
}
export function providerBaseConfigFingerprint(row: StoredProviderRow): string {
  return JSON.stringify({
    id: row.id,
    name: row.name,
    displayName: row.displayName,
    baseUrl: row.baseUrl,
    apiProtocol: row.apiProtocol,
    metadata: row.metadata,
    isBuiltin: row.isBuiltin,
    isEnabled: row.isEnabled,
    sortOrder: row.sortOrder
  })
}
export function providerCredentialStateFingerprint(row: StoredProviderRow): string {
  return JSON.stringify({ apiKey: row.apiKey, oauth: row.oauth })
}
export function providerConfigIdentityFingerprint(row: StoredProviderRow): string {
  return JSON.stringify({
    id: row.id,
    name: row.name,
    displayName: row.displayName,
    apiKey: row.apiKey,
    baseUrl: row.baseUrl,
    apiProtocol: row.apiProtocol,
    metadata: row.metadata,
    isBuiltin: row.isBuiltin
  })
}
export function providerConfigFingerprint(row: StoredProviderRow): string {
  return JSON.stringify({
    ...JSON.parse(providerBaseConfigFingerprint(row)),
    apiKey: row.apiKey,
    oauth: row.oauth
  })
}
export function providerModelsFingerprint(models: readonly ProviderModelRow[]): string {
  const sorted = [...models].sort((a, b) => a.id.localeCompare(b.id))
  return JSON.stringify(
    sorted.map((row) => ({
      id: row.id,
      providerId: row.providerId,
      modelId: row.modelId,
      isEnabled: row.isEnabled,
      sortOrder: row.sortOrder,
      capabilities: row.capabilities
    }))
  )
}
export function sortProviders<T extends { id: string; isBuiltin: number; sortOrder: number }>(
  rows: readonly T[]
): T[] {
  return [...rows].sort(
    (a, b) => a.isBuiltin - b.isBuiltin || a.sortOrder - b.sortOrder || a.id.localeCompare(b.id)
  )
}
export function sortModels(rows: readonly ProviderModelRow[]): ProviderModelRow[] {
  return [...rows].sort((a, b) => a.sortOrder - b.sortOrder || a.id.localeCompare(b.id))
}
export function availableModelsOf(
  providers: readonly {
    id: string
    displayName: string
    name: string
    isEnabled: number
    sortOrder: number
  }[],
  models: readonly ProviderModelRow[]
): AvailableModel[] {
  const enabled = new Map(providers.filter((p) => p.isEnabled === 1).map((p) => [p.id, p]))
  const listed = models
    .filter((m) => m.isEnabled === 1 && enabled.has(m.providerId))
    .sort((a, b) => {
      const pa = enabled.get(a.providerId)!
      const pb = enabled.get(b.providerId)!
      return pa.sortOrder - pb.sortOrder || a.sortOrder - b.sortOrder || a.id.localeCompare(b.id)
    })
  return listed.map((model) => {
    const provider = enabled.get(model.providerId)!
    return {
      id: model.id,
      providerId: model.providerId,
      modelId: model.modelId,
      isEnabled: model.isEnabled,
      sortOrder: model.sortOrder,
      capabilities: model.capabilities,
      providerName: provider.displayName || provider.name
    } satisfies AvailableModel & ProviderModelInfo
  })
}
export function builtinModelCapabilities(model: BuiltinCatalogModel): ModelCapabilities {
  return {
    reasoning: Boolean(model.reasoning),
    vision: Array.isArray(model.input)
      ? model.input.includes('image')
      : typeof model.input === 'string'
        ? model.input.includes('image')
        : false,
    maxInputTokens: model.contextWindow,
    maxOutputTokens: model.maxTokens
  }
}
export function buildBuiltinSeedRow(
  builtin: (typeof BUILTIN_PROVIDERS)[number],
  sortOrder: number,
  now: number
): StoredProviderRow {
  return {
    id: builtin.name,
    name: builtin.name,
    displayName: builtin.displayName,
    apiKey: '',
    baseUrl: builtin.baseUrl,
    apiProtocol: 'openai-completions',
    metadata: '{}',
    isBuiltin: 1,
    isEnabled: 0,
    sortOrder,
    createdAt: now,
    updatedAt: now,
    oauth: ''
  }
}
export function missingBuiltinSeedRows(
  existingProviders: readonly StoredProviderRow[],
  now: number
): StoredProviderRow[] {
  const names = new Set(existingProviders.map((row) => row.name))
  const ids = new Set(existingProviders.map((row) => row.id))
  const out: StoredProviderRow[] = []
  BUILTIN_PROVIDERS.forEach((builtin, index) => {
    if (names.has(builtin.name)) return
    const row = buildBuiltinSeedRow(builtin, index, now)
    if (ids.has(row.id)) {
      throw new ProviderLegacyMigrationConflictError(
        `Provider id conflicts with builtin seed: ${row.id}`
      )
    }
    out.push(row)
  })
  return out
}
export function isValidOAuthCredentialJson(raw: string): boolean {
  return parseOAuthCredentialJson(raw) !== undefined
}
export function snapshotEntryOf(
  stored: StoredProviderRow,
  apiKey: string,
  oauthRaw: string | undefined
): ProviderSnapshotEntry {
  return {
    stored,
    oauthRaw,
    view: {
      id: stored.id,
      name: stored.name,
      displayName: stored.displayName,
      apiKey,
      baseUrl: stored.baseUrl,
      apiProtocol: stored.apiProtocol as ApiProtocol,
      metadata: stored.metadata,
      isBuiltin: stored.isBuiltin,
      isEnabled: stored.isEnabled,
      sortOrder: stored.sortOrder,
      createdAt: stored.createdAt,
      updatedAt: stored.updatedAt,
      oauthConnected: stored.oauth ? 1 : 0
    }
  }
}
