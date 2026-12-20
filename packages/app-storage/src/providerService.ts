import type { SqliteDatabase } from '@earendil-works/chord/sqlite'
import type {
  AvailableModel,
  ModelCapabilities,
  ProviderInfo,
  ProviderModelInfo
} from '@shuvix/chat-protocol/types/provider'
import { parseOAuthCredentialJson, piProviderIdOf } from '@shuvix/chat-protocol/providerIdentity'
import { ProviderAuthError, toSafeProviderAuthError } from '@shuvix/chat-protocol/providerErrors'
import {
  ProviderModelFetchError,
  fetchProviderModels,
  toSafeProviderModelFetchError
} from '@shuvix/chat-protocol/utils/providerModels'
import {
  PROVIDER_LEGACY_MIGRATION_KEY,
  ProviderLegacyMigrationConflictError,
  ProviderLegacyMigrationError,
  ProviderSecretUnavailableError,
  ProviderStateConflictError,
  ProviderSyncConflictError,
  ProviderValidationError,
  ProviderWriteNotAppliedError,
  availableModelsOf,
  builtinModelCapabilities,
  isCustomApiProtocol,
  isValidOAuthCredentialJson,
  missingBuiltinSeedRows,
  providerBaseConfigFingerprint,
  providerConfigFingerprint,
  providerCredentialStateFingerprint,
  providerDiscoveryProtocol,
  providerModelsFingerprint,
  providerRandomId,
  snapshotEntryOf,
  sortModels,
  sortProviders,
  type BuiltinCatalogModel,
  type ProviderCapabilityResolver,
  type ProviderModelPatch,
  type ProviderModelRow,
  type ProviderRepository,
  type ProviderSecretCodec,
  type ProviderSnapshotEntry,
  type ProviderStoragePatch,
  type ProviderStoreTx,
  type ProviderTableSnapshot,
  type StoredProviderRow
} from './providerCatalogCore'
import { planLegacyProviderImport } from './providerLegacyImport'
import { ProviderSqliteRepository } from './providerSqliteRepository'

export interface ProviderConfigUpdate {
  name?: string
  displayName?: string
  apiKey?: string
  baseUrl?: string
  apiProtocol?: string
  metadata?: string
  isEnabled?: number
  sortOrder?: number
}

export interface ProviderAddInput {
  name: string
  baseUrl: string
  apiKey: string
  apiProtocol: string
  metadata?: string
  displayName?: string
}

export interface ProviderServiceOptions {
  repository: ProviderRepository
  codec: ProviderSecretCodec
  now?: () => number
  /** Called once after an actual committed change (never for no-ops or failed writes). */
  notifyChanged?: () => void
  refreshRegistry?: () => Promise<void> | void
  getBuiltinModels?: (
    slug: string
  ) => Promise<readonly BuiltinCatalogModel[]> | readonly BuiltinCatalogModel[]
  fetchModels?: (params: {
    apiProtocol: string
    apiKey: string
    baseUrl?: string
  }) => Promise<string[]>
  modelsAuth?: {
    getAuth(providerId: string): Promise<{ auth?: { apiKey?: string } } | undefined>
  }
  capabilityResolver?: ProviderCapabilityResolver | null
  /** Native iOS legacy import payload; ignored once the SQL marker exists. */
  legacyImport?: { input: unknown } | null
  /** Default true for hosts; tests may seed fixtures themselves and skip builtin seeding. */
  seedBuiltins?: boolean
  onDiagnostic?: (event: { operation: string; providerId?: string; message: string }) => void
}

export interface ProviderMutableResult {
  success: boolean
  changed: boolean
}

export interface ProviderCredentialRowView {
  id: string
  name: string
  displayName: string
  isBuiltin: boolean
  isEnabled: boolean
  apiKey: string
  baseUrl: string
  apiProtocol: string
  metadata: string
}
export interface ProviderCredentialModelView {
  providerId: string
  modelId: string
  isEnabled: boolean
  capabilities: string
}
export interface ProviderCredentialPortView {
  listProviders(): ProviderCredentialRowView[]
  listModels(): ProviderCredentialModelView[]
  readOAuth(providerRowId: string): string | undefined
  saveOAuth(providerRowId: string, json: string): Promise<void>
  clearOAuth(providerRowId: string): Promise<void>
  saveApiKey(providerRowId: string, apiKey: string): Promise<void>
}

export interface ProviderSyncResult {
  providerId: string
  total: number
  added: number
}

function parseCapabilitiesObject(raw: string): Record<string, unknown> {
  if (!raw || raw.trim() === '') return {}
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new ProviderValidationError('Model capabilities are not valid JSON')
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new ProviderValidationError('Model capabilities must be a JSON object')
  }
  return parsed as Record<string, unknown>
}

function nonEmptyCaps(caps: ModelCapabilities | null): ModelCapabilities | null {
  return caps && Object.keys(caps).length > 0 ? caps : null
}

function safeDiagnosticMessage(error: unknown): string {
  if (
    error instanceof ProviderModelFetchError ||
    error instanceof ProviderAuthError ||
    error instanceof ProviderValidationError ||
    error instanceof ProviderWriteNotAppliedError ||
    error instanceof ProviderSyncConflictError ||
    error instanceof ProviderLegacyMigrationError
  ) {
    return error.message
  }
  if (error instanceof Error) return error.name || 'Error'
  return 'unknown error'
}

async function seedBuiltinsInTx(tx: ProviderStoreTx, now: number): Promise<Array<{ id: string }>> {
  const current = await tx.listProviders()
  const seedRows = missingBuiltinSeedRows(current, now)
  for (const seed of seedRows) {
    const affected = await tx.insertProvider(seed)
    if (affected !== 1) throw new ProviderWriteNotAppliedError(seed.id)
  }
  return seedRows.map((row) => ({ id: row.id }))
}

/** One shared seed transaction for hosts whose readiness ladder owns the startup seed point. */
export async function seedBuiltinProviders(
  database: SqliteDatabase,
  now: number = Date.now()
): Promise<{ inserted: number; ids: string[] }> {
  const repository = new ProviderSqliteRepository(database)
  const seeded = await repository.transaction(async (tx) => seedBuiltinsInTx(tx, now))
  return { inserted: seeded.length, ids: seeded.map((row) => row.id) }
}

export class ProviderService {
  private snapshot = new Map<string, ProviderSnapshotEntry>()
  private models = new Map<string, ProviderModelRow>()
  private ready = false
  private mutationTail: Promise<unknown> = Promise.resolve()
  private initPromise?: Promise<void>
  private pendingRegistryRefresh = false
  private retryInFlight: Promise<void> | undefined
  private credentialDecryptFailures = new Set<string>()
  private readonly now: () => number

  constructor(private readonly options: ProviderServiceOptions) {
    this.now = options.now ?? (() => Date.now())
  }

  private credentialPortView?: ProviderCredentialPortView

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const run = this.mutationTail.then(operation, operation)
    this.mutationTail = run.then(
      () => undefined,
      () => undefined
    )
    return run
  }

  private report(operation: string, error: unknown, providerId?: string): void {
    const message = safeDiagnosticMessage(error)
    try {
      this.options.onDiagnostic?.({ operation, providerId, message })
    } catch {
      // Diagnostics must never affect the committed operation.
    }
  }

  private async postCommit(providerIds?: string[]): Promise<void> {
    if (this.options.refreshRegistry) {
      try {
        await this.options.refreshRegistry()
        this.pendingRegistryRefresh = false
      } catch (error) {
        this.pendingRegistryRefresh = true
        this.report('refresh-registry', error, providerIds?.[0])
      }
    }
    try {
      this.options.notifyChanged?.()
    } catch (error) {
      this.report('notify-changed', error, providerIds?.[0])
    }
  }

  /** Retry a registry refresh that failed after an already-committed write. Never throws. */
  async retryPendingSideEffects(): Promise<void> {
    if (!this.pendingRegistryRefresh || !this.options.refreshRegistry) return
    if (this.retryInFlight) {
      await this.retryInFlight
      if (!this.pendingRegistryRefresh) return
    }
    if (this.retryInFlight) return this.retryInFlight
    const holder: { current?: Promise<void> } = {}
    const run = (async () => {
      try {
        await this.options.refreshRegistry!()
        this.pendingRegistryRefresh = false
      } catch (error) {
        this.report('refresh-registry', error)
      } finally {
        if (this.retryInFlight === holder.current) this.retryInFlight = undefined
      }
    })()
    holder.current = run
    this.retryInFlight = run
    return run
  }

  hasPendingSideEffects(): boolean {
    return this.pendingRegistryRefresh
  }

  private async encryptSecret(plain: string, label: string): Promise<string> {
    if (!plain) return ''
    let encrypted: string
    try {
      encrypted = await this.options.codec.encrypt(plain)
    } catch {
      throw new ProviderValidationError(`${label} encryption failed`)
    }
    if (typeof encrypted !== 'string' || encrypted.length === 0) {
      throw new ProviderValidationError(`${label} encryption failed`)
    }
    return encrypted
  }

  private async decryptSecret(cipher: string): Promise<string | undefined> {
    if (!cipher) return undefined
    let plain: string | undefined
    try {
      plain = await this.options.codec.decrypt(cipher)
    } catch (error) {
      if (error instanceof ProviderSecretUnavailableError) throw error
      throw new ProviderValidationError('Provider credential decryption failed')
    }
    return typeof plain === 'string' && plain.length > 0 ? plain : undefined
  }

  initialize(): Promise<void> {
    if (this.initPromise) return this.initPromise
    this.initPromise = this.enqueue(async () => {
      const result = await this.options.repository.transaction(async (tx) => {
        if (this.options.legacyImport) {
          const marker = await tx.getSetting(PROVIDER_LEGACY_MIGRATION_KEY)
          if (marker !== undefined && marker !== 'done') {
            throw new ProviderLegacyMigrationError('Invalid provider legacy migration marker')
          }
          if (marker === undefined) {
            const existingProviders = await tx.listProviders()
            const existingModels = await tx.listModels()
            if (existingProviders.length > 0 || existingModels.length > 0) {
              throw new ProviderLegacyMigrationConflictError(
                'Provider tables contain rows without the legacy migration marker'
              )
            }
            const plan = planLegacyProviderImport(this.options.legacyImport.input, {
              now: this.now()
            })
            for (const draft of plan.providers) {
              const apiKeyCipher = await this.encryptSecret(draft.apiKey, 'provider API key')
              const oauthCipher = draft.oauth
                ? await this.encryptSecret(draft.oauth, 'provider OAuth credential')
                : ''
              const row: StoredProviderRow = {
                id: draft.id,
                name: draft.name,
                displayName: draft.displayName,
                apiKey: apiKeyCipher,
                baseUrl: draft.baseUrl,
                apiProtocol: draft.apiProtocol,
                metadata: draft.metadata,
                isBuiltin: draft.isBuiltin,
                isEnabled: draft.isEnabled,
                sortOrder: draft.sortOrder,
                createdAt: draft.createdAt,
                updatedAt: draft.updatedAt,
                oauth: oauthCipher
              }
              const affected = await tx.insertProvider(row)
              if (affected !== 1) throw new ProviderWriteNotAppliedError(row.id)
            }
            for (const draft of plan.models) {
              const affected = await tx.insertModel({ ...draft })
              if (affected !== 1) throw new ProviderWriteNotAppliedError(draft.id)
            }
            await tx.setSetting(PROVIDER_LEGACY_MIGRATION_KEY, 'done')
            const persistedMarker = await tx.getSetting(PROVIDER_LEGACY_MIGRATION_KEY)
            if (persistedMarker !== 'done') {
              throw new ProviderLegacyMigrationError('Legacy migration marker was not persisted')
            }
          }
        }

        if (this.options.seedBuiltins !== false) {
          await seedBuiltinsInTx(tx, this.now())
        }
        return { providers: await tx.listProviders(), models: await tx.listModels() }
      })
      await this.replaceSnapshot(result)
      this.ready = true
    }).catch((error) => {
      this.initPromise = undefined
      throw error
    })
    return this.initPromise
  }

  isReady(): boolean {
    return this.ready
  }

  hasCredentialDecryptFailures(): boolean {
    return this.credentialDecryptFailures.size > 0
  }

  private decryptFailureKey(providerId: string, field: 'apiKey' | 'oauth'): string {
    return `${providerId}\u0000${field}`
  }

  private hasDecryptFailure(providerId: string, field: 'apiKey' | 'oauth'): boolean {
    return this.credentialDecryptFailures.has(this.decryptFailureKey(providerId, field))
  }

  private clearDecryptFailure(providerId: string, field: 'apiKey' | 'oauth'): void {
    this.credentialDecryptFailures.delete(this.decryptFailureKey(providerId, field))
  }

  private async decryptSecretForSnapshot(
    cipher: string,
    providerId: string,
    field: 'apiKey' | 'oauth'
  ): Promise<string | undefined> {
    if (!cipher) return undefined
    try {
      return await this.decryptSecret(cipher)
    } catch (error) {
      if (error instanceof ProviderSecretUnavailableError) throw error
      // A corrupt ciphertext only invalidates that credential field; other rows still load.
      this.credentialDecryptFailures.add(this.decryptFailureKey(providerId, field))
      this.report(`decrypt-${field}`, error, providerId)
      return undefined
    }
  }

  private async replaceSnapshot(snapshot: ProviderTableSnapshot): Promise<void> {
    this.credentialDecryptFailures = new Set<string>()
    const entries = new Map<string, ProviderSnapshotEntry>()
    for (const stored of snapshot.providers) {
      const apiKeyPlain = stored.apiKey
        ? await this.decryptSecretForSnapshot(stored.apiKey, stored.id, 'apiKey')
        : undefined
      const oauthRaw = stored.oauth
        ? await this.decryptSecretForSnapshot(stored.oauth, stored.id, 'oauth')
        : undefined
      entries.set(stored.id, snapshotEntryOf(stored, apiKeyPlain ?? '', oauthRaw))
    }
    this.snapshot = entries
    this.models = new Map(snapshot.models.map((row) => [row.id, { ...row }]))
  }

  private setEntry(stored: StoredProviderRow, apiKey: string, oauthRaw: string | undefined): void {
    this.snapshot.set(stored.id, snapshotEntryOf(stored, apiKey, oauthRaw))
  }

  private replaceModelsForProvider(providerId: string, rows: readonly ProviderModelRow[]): void {
    for (const [id, row] of [...this.models]) {
      if (row.providerId === providerId) this.models.delete(id)
    }
    for (const row of rows) this.models.set(row.id, { ...row })
  }

  private assertSnapshotMatchesRow(
    providerId: string,
    current: StoredProviderRow,
    entry: ProviderSnapshotEntry
  ): void {
    if (providerConfigFingerprint(current) !== providerConfigFingerprint(entry.stored)) {
      throw new ProviderStateConflictError(providerId)
    }
  }

  private assertSyncTargetUnchanged(
    providerId: string,
    current: StoredProviderRow,
    capturedBaseConfig: string,
    expectedCredentialState: string,
    capturedModelsFingerprint: string,
    currentModels: readonly ProviderModelRow[]
  ): void {
    if (providerBaseConfigFingerprint(current) !== capturedBaseConfig) {
      throw new ProviderSyncConflictError(providerId)
    }
    if (providerCredentialStateFingerprint(current) !== expectedCredentialState) {
      throw new ProviderSyncConflictError(providerId)
    }
    if (providerModelsFingerprint(currentModels) !== capturedModelsFingerprint) {
      throw new ProviderSyncConflictError(providerId)
    }
  }

  // ============ Synchronous snapshot reads ============

  listAll(): ProviderInfo[] {
    const stored = [...this.snapshot.values()].map((entry) => entry.stored)
    return sortProviders(stored).map((row) => ({
      ...this.snapshot.get(row.id)!.view
    }))
  }

  listEnabled(): ProviderInfo[] {
    return this.listAll().filter((provider) => provider.isEnabled === 1)
  }

  getById(id: string): ProviderInfo | undefined {
    const entry = this.snapshot.get(id)
    return entry ? { ...entry.view } : undefined
  }

  listModels(providerId: string): ProviderModelInfo[] {
    const rows = [...this.models.values()].filter((row) => row.providerId === providerId)
    return sortModels(rows).map((row) => ({ ...row }))
  }

  listEnabledModels(providerId: string): ProviderModelInfo[] {
    return this.listModels(providerId).filter((row) => row.isEnabled === 1)
  }

  listAvailableModels(): AvailableModel[] {
    return availableModelsOf(
      [...this.snapshot.values()].map((entry) => entry.view),
      [...this.models.values()]
    )
  }

  getModelById(id: string): ProviderModelInfo | undefined {
    const row = this.models.get(id)
    return row ? { ...row } : undefined
  }

  readOAuthCredential(providerRowId: string): string | undefined {
    return this.snapshot.get(providerRowId)?.oauthRaw
  }

  /** Structural view matching @shuvix/agent-runtime's ProviderCredentialPort. */
  credentialPort(): ProviderCredentialPortView {
    if (this.credentialPortView) return this.credentialPortView
    this.credentialPortView = {
      listProviders: () =>
        sortProviders([...this.snapshot.values()].map((entry) => entry.stored)).map((stored) =>
          credentialProviderRow(this.snapshot.get(stored.id)!)
        ),
      listModels: () =>
        [...this.models.values()]
          .sort((a, b) => a.sortOrder - b.sortOrder || a.id.localeCompare(b.id))
          .map((row) => ({
            providerId: row.providerId,
            modelId: row.modelId,
            isEnabled: row.isEnabled === 1,
            capabilities: row.capabilities
          })),
      readOAuth: (providerRowId: string) => this.readOAuthCredential(providerRowId),
      saveOAuth: (providerRowId: string, json: string) =>
        this.saveOAuthCredential(providerRowId, json),
      clearOAuth: (providerRowId: string) => this.clearOAuthCredential(providerRowId),
      saveApiKey: (providerRowId: string, apiKey: string) =>
        this.saveApiKeyCredential(providerRowId, apiKey)
    }
    return this.credentialPortView
  }

  // ============ Provider writes ============

  async updateProviderConfig(
    id: string,
    config: ProviderConfigUpdate
  ): Promise<ProviderMutableResult> {
    return this.enqueue(async () => {
      const now = this.now()
      const outcome = await this.options.repository.transaction(async (tx) => {
        const current = await tx.findProvider(id)
        if (!current) return { success: false, changed: false } as const
        const entry = this.snapshot.get(id)
        if (!entry) throw new ProviderValidationError('Provider snapshot unavailable')
        this.assertSnapshotMatchesRow(id, current, entry)

        const patch: ProviderStoragePatch = {}
        let nextApiKeyPlain = entry.view.apiKey
        let changed = false
        let repairedApiKey = false

        if (config.name !== undefined) {
          if (typeof config.name !== 'string') {
            throw new ProviderValidationError('Provider name must be a string')
          }
          const name = config.name.trim()
          if (!name) throw new ProviderValidationError('Provider name cannot be empty')
          if (name !== current.name) {
            if (current.isBuiltin === 1) {
              throw new ProviderValidationError('Builtin provider name cannot be changed')
            }
            const all = await tx.listProviders()
            if (all.some((row) => row.id !== id && row.name === name)) {
              throw new Error(`提供商名称"${name}"已存在`)
            }
            patch.name = name
            changed = true
          }
        }
        if (config.displayName !== undefined) {
          if (typeof config.displayName !== 'string') {
            throw new ProviderValidationError('Provider displayName must be a string')
          }
          if (config.displayName !== current.displayName) {
            patch.displayName = config.displayName
            changed = true
          }
        }
        if (config.apiKey !== undefined) {
          if (typeof config.apiKey !== 'string') {
            throw new ProviderValidationError('Provider API key must be a string')
          }
          const apiKeyCorrupt = this.hasDecryptFailure(id, 'apiKey')
          if (config.apiKey !== entry.view.apiKey || apiKeyCorrupt) {
            patch.apiKey = await this.encryptSecret(config.apiKey, 'provider API key')
            nextApiKeyPlain = config.apiKey
            changed = true
            repairedApiKey = apiKeyCorrupt
          }
        }
        if (config.baseUrl !== undefined) {
          if (typeof config.baseUrl !== 'string') {
            throw new ProviderValidationError('Provider baseUrl must be a string')
          }
          if (config.baseUrl !== current.baseUrl) {
            patch.baseUrl = config.baseUrl
            changed = true
          }
        }
        if (config.apiProtocol !== undefined) {
          if (typeof config.apiProtocol !== 'string' || !config.apiProtocol) {
            throw new ProviderValidationError('Provider apiProtocol is not supported')
          }
          if (config.apiProtocol !== current.apiProtocol) {
            if (current.isBuiltin !== 1 && !isCustomApiProtocol(config.apiProtocol)) {
              throw new ProviderValidationError('Provider apiProtocol is not supported')
            }
            patch.apiProtocol = config.apiProtocol
            changed = true
          }
        }
        if (config.metadata !== undefined) {
          if (typeof config.metadata !== 'string') {
            throw new ProviderValidationError('Provider metadata must be a string')
          }
          if (config.metadata !== current.metadata) {
            patch.metadata = config.metadata
            changed = true
          }
        }
        if (config.isEnabled !== undefined) {
          if (config.isEnabled !== 0 && config.isEnabled !== 1) {
            throw new ProviderValidationError('Provider isEnabled must be 0 or 1')
          }
          if (config.isEnabled !== current.isEnabled) {
            patch.isEnabled = config.isEnabled
            changed = true
          }
        }
        if (config.sortOrder !== undefined) {
          if (!Number.isFinite(config.sortOrder)) {
            throw new ProviderValidationError('Provider sortOrder must be a finite number')
          }
          if (config.sortOrder !== current.sortOrder) {
            patch.sortOrder = config.sortOrder
            changed = true
          }
        }
        if (!changed) return { success: true, changed: false } as const

        patch.updatedAt = now
        const affected = await tx.updateProvider(id, patch)
        if (affected !== 1) throw new ProviderWriteNotAppliedError(id)
        const updated: StoredProviderRow = {
          ...current,
          name: patch.name ?? current.name,
          displayName: patch.displayName ?? current.displayName,
          apiKey: patch.apiKey ?? current.apiKey,
          baseUrl: patch.baseUrl ?? current.baseUrl,
          apiProtocol: patch.apiProtocol ?? current.apiProtocol,
          metadata: patch.metadata ?? current.metadata,
          isEnabled: patch.isEnabled ?? current.isEnabled,
          sortOrder: patch.sortOrder ?? current.sortOrder,
          updatedAt: now
        }
        return {
          success: true,
          changed: true,
          stored: updated,
          apiKey: nextApiKeyPlain,
          oauthRaw: entry.oauthRaw,
          repairedApiKey
        } as const
      })

      if (outcome.changed && 'stored' in outcome) {
        this.setEntry(outcome.stored, outcome.apiKey, outcome.oauthRaw)
        if (outcome.repairedApiKey) this.clearDecryptFailure(id, 'apiKey')
        await this.postCommit([id])
        return { success: outcome.success, changed: true }
      }
      return { success: outcome.success, changed: false }
    })
  }

  async setProviderEnabled(id: string, isEnabled: boolean): Promise<ProviderMutableResult> {
    return this.enqueue(async () => {
      const now = this.now()
      const target = isEnabled ? 1 : 0
      const outcome = await this.options.repository.transaction(async (tx) => {
        const current = await tx.findProvider(id)
        if (!current) return { success: false, changed: false } as const
        const entry = this.snapshot.get(id)
        if (!entry) throw new ProviderValidationError('Provider snapshot unavailable')
        this.assertSnapshotMatchesRow(id, current, entry)
        if (current.isEnabled === target) return { success: true, changed: false } as const
        const affected = await tx.updateProvider(id, { isEnabled: target, updatedAt: now })
        if (affected !== 1) throw new ProviderWriteNotAppliedError(id)
        return {
          success: true,
          changed: true,
          stored: { ...current, isEnabled: target, updatedAt: now },
          apiKey: entry.view.apiKey,
          oauthRaw: entry.oauthRaw
        } as const
      })
      if (outcome.changed && 'stored' in outcome) {
        this.setEntry(outcome.stored, outcome.apiKey, outcome.oauthRaw)
        await this.postCommit([id])
        return { success: true, changed: true }
      }
      return { success: outcome.success, changed: false }
    })
  }

  async addProvider(params: ProviderAddInput): Promise<ProviderInfo> {
    return this.enqueue(async () => {
      if (!params || typeof params !== 'object') {
        throw new ProviderValidationError('Provider parameters are required')
      }
      const name = typeof params.name === 'string' ? params.name.trim() : ''
      if (!name) throw new ProviderValidationError('Provider name cannot be empty')
      if (!isCustomApiProtocol(params.apiProtocol)) {
        throw new ProviderValidationError('Provider apiProtocol is not supported')
      }
      const baseUrl =
        typeof params.baseUrl === 'string' ? params.baseUrl.trim().replace(/\/+$/, '') : ''
      const apiKey = typeof params.apiKey === 'string' ? params.apiKey : ''
      if (params.metadata !== undefined && typeof params.metadata !== 'string') {
        throw new ProviderValidationError('Provider metadata must be a string')
      }
      if (params.displayName !== undefined && typeof params.displayName !== 'string') {
        throw new ProviderValidationError('Provider displayName must be a string')
      }
      const now = this.now()
      const outcome = await this.options.repository.transaction(async (tx) => {
        const existing = await tx.listProviders()
        if (existing.some((row) => row.name === name)) {
          throw new Error(`提供商名称"${name}"已存在`)
        }
        const id = providerRandomId()
        const sortOrder =
          existing.length === 0 ? 0 : Math.max(...existing.map((row) => row.sortOrder)) + 1
        const apiKeyCipher = await this.encryptSecret(apiKey, 'provider API key')
        const stored: StoredProviderRow = {
          id,
          name,
          displayName: params.displayName ?? '',
          apiKey: apiKeyCipher,
          baseUrl,
          apiProtocol: params.apiProtocol,
          metadata: params.metadata ?? '{}',
          isBuiltin: 0,
          isEnabled: 1,
          sortOrder,
          createdAt: now,
          updatedAt: now,
          oauth: ''
        }
        const affected = await tx.insertProvider(stored)
        if (affected !== 1) throw new ProviderWriteNotAppliedError(id)
        return { stored, apiKey }
      })
      this.setEntry(outcome.stored, outcome.apiKey, undefined)
      await this.postCommit([outcome.stored.id])
      return { ...this.snapshot.get(outcome.stored.id)!.view }
    })
  }

  async deleteProvider(id: string): Promise<boolean> {
    return this.enqueue(async () => {
      const deleted = await this.options.repository.transaction(async (tx) => {
        const current = await tx.findProvider(id)
        if (!current) return false
        if (current.isBuiltin === 1) return false
        const models = await tx.listModels(id)
        for (const model of models) {
          const affected = await tx.deleteModel(model.id)
          if (affected !== 1) throw new ProviderWriteNotAppliedError(model.id)
        }
        const affected = await tx.deleteProvider(id)
        if (affected !== 1) throw new ProviderWriteNotAppliedError(id)
        return true
      })
      if (!deleted) return false
      this.snapshot.delete(id)
      for (const [modelRowId, row] of [...this.models]) {
        if (row.providerId === id) this.models.delete(modelRowId)
      }
      const failurePrefix = `${id}\u0000`
      for (const key of [...this.credentialDecryptFailures]) {
        if (key.startsWith(failurePrefix)) this.credentialDecryptFailures.delete(key)
      }
      await this.postCommit([id])
      return true
    })
  }

  // ============ Model writes ============

  async addProviderModel(providerId: string, modelId: string): Promise<ProviderMutableResult> {
    return this.enqueue(async () => {
      const trimmedModelId = typeof modelId === 'string' ? modelId.trim() : ''
      if (!providerId || !trimmedModelId) return { success: false, changed: false }
      const outcome = await this.options.repository.transaction(async (tx) => {
        const provider = await tx.findProvider(providerId)
        if (!provider) return { success: false, changed: false } as const
        const existing = (await tx.listModels(providerId)).filter(
          (row) => row.modelId === trimmedModelId
        )
        if (existing.length > 0) return { success: true, changed: false } as const
        const allModels = await tx.listModels(providerId)
        const sortOrder =
          allModels.length === 0 ? 0 : Math.max(...allModels.map((row) => row.sortOrder)) + 1
        const caps = this.resolveCapabilities(trimmedModelId, provider.name, provider.baseUrl)
        const row: ProviderModelRow = {
          id: providerRandomId(),
          providerId,
          modelId: trimmedModelId,
          isEnabled: 1,
          sortOrder,
          capabilities: caps ? JSON.stringify(caps) : '{}'
        }
        const affected = await tx.insertModel(row)
        if (affected !== 1) throw new ProviderWriteNotAppliedError(row.id)
        return { success: true, changed: true, row } as const
      })
      if (outcome.changed && 'row' in outcome) {
        this.models.set(outcome.row.id, { ...outcome.row })
        await this.postCommit([providerId])
        return { success: true, changed: true }
      }
      return { success: outcome.success, changed: false }
    })
  }

  async deleteProviderModel(id: string): Promise<boolean> {
    return this.enqueue(async () => {
      const deleted = await this.options.repository.transaction(async (tx) => {
        const row = await tx.findModel(id)
        if (!row) return false
        const affected = await tx.deleteModel(id)
        if (affected !== 1) throw new ProviderWriteNotAppliedError(id)
        return row
      })
      if (!deleted) return false
      this.models.delete(id)
      await this.postCommit([deleted.providerId])
      return true
    })
  }

  async setProviderModelEnabled(id: string, isEnabled: boolean): Promise<ProviderMutableResult> {
    return this.enqueue(async () => {
      const target = isEnabled ? 1 : 0
      const outcome = await this.options.repository.transaction(async (tx) => {
        const row = await tx.findModel(id)
        if (!row) return { success: false, changed: false } as const
        if (row.isEnabled === target) return { success: true, changed: false } as const
        const affected = await tx.updateModel(id, { isEnabled: target })
        if (affected !== 1) throw new ProviderWriteNotAppliedError(id)
        return {
          success: true,
          changed: true,
          row: { ...row, isEnabled: target }
        } as const
      })
      if (outcome.changed && 'row' in outcome) {
        this.models.set(outcome.row.id, { ...outcome.row })
        await this.postCommit([outcome.row.providerId])
        return { success: true, changed: true }
      }
      return { success: outcome.success, changed: false }
    })
  }

  async batchSetProviderModelsEnabled(
    updates: ReadonlyArray<{ id: string; isEnabled: boolean }>
  ): Promise<ProviderMutableResult> {
    return this.enqueue(async () => {
      if (updates.length === 0) return { success: true, changed: false }
      const outcome = await this.options.repository.transaction(async (tx) => {
        const currentModels = await tx.listModels()
        const byId = new Map(currentModels.map((row) => [row.id, row]))
        const requested = new Map<string, number>()
        for (const update of updates) {
          if (!byId.has(update.id)) return { success: false, changed: false } as const
          requested.set(update.id, update.isEnabled ? 1 : 0)
        }
        const changedRows: ProviderModelRow[] = []
        const providers = new Set<string>()
        for (const [id, target] of requested) {
          const row = byId.get(id)!
          if (row.isEnabled === target) continue
          const affected = await tx.updateModel(id, { isEnabled: target })
          if (affected !== 1) throw new ProviderWriteNotAppliedError(id)
          const updated = { ...row, isEnabled: target }
          changedRows.push(updated)
          providers.add(row.providerId)
        }
        return { success: true, changed: changedRows.length > 0, changedRows, providers } as const
      })
      if (!outcome.success || outcome.changed === false) {
        return { success: outcome.success, changed: false }
      }
      for (const row of outcome.changedRows) this.models.set(row.id, { ...row })
      await this.postCommit([...outcome.providers])
      return { success: true, changed: true }
    })
  }

  async patchProviderModelCapabilities(
    id: string,
    patch: Partial<ModelCapabilities> | Record<string, unknown>
  ): Promise<boolean> {
    return this.enqueue(async () => {
      const outcome = await this.options.repository.transaction(async (tx) => {
        const row = await tx.findModel(id)
        if (!row) return { found: false, changed: false } as const
        const current = parseCapabilitiesObject(row.capabilities)
        const next: Record<string, unknown> = { ...current }
        for (const [key, value] of Object.entries(patch ?? {})) {
          if (value !== undefined) next[key] = value
        }
        const nextJson = JSON.stringify(next)
        if (nextJson === JSON.stringify(current)) return { found: true, changed: false } as const
        const affected = await tx.updateModel(id, { capabilities: nextJson })
        if (affected !== 1) throw new ProviderWriteNotAppliedError(id)
        return {
          found: true,
          changed: true,
          row: { ...row, capabilities: nextJson }
        } as const
      })
      if (!outcome.found) return false
      if (!outcome.changed || !('row' in outcome)) return true
      this.models.set(outcome.row.id, { ...outcome.row })
      await this.postCommit([outcome.row.providerId])
      return true
    })
  }

  // ============ Capabilities and model sync ============

  private resolveCapabilities(
    modelId: string,
    providerName: string,
    baseUrl?: string
  ): ModelCapabilities | null {
    const resolver = this.options.capabilityResolver
    if (!resolver?.isReady()) return null
    try {
      return nonEmptyCaps(
        resolver.getModelCapabilities(modelId, providerName.toLowerCase(), baseUrl)
      )
    } catch (error) {
      this.report('litellm-capabilities', error)
      return null
    }
  }

  private async fillMissingInTx(
    tx: ProviderStoreTx,
    provider: StoredProviderRow,
    providerNameOverride?: string,
    baseUrlOverride?: string
  ): Promise<{ patched: number; models: ProviderModelRow[] }> {
    if (!this.options.capabilityResolver?.isReady()) {
      return { patched: 0, models: await tx.listModels(provider.id) }
    }
    const rows = await tx.listModels(provider.id)
    const providerName = providerNameOverride ?? provider.name
    const baseUrl = baseUrlOverride ?? provider.baseUrl
    let patched = 0
    for (const row of rows) {
      let current: Record<string, unknown>
      try {
        current = parseCapabilitiesObject(row.capabilities)
      } catch (error) {
        this.report('capabilities-parse', error, provider.id)
        continue
      }
      if (Object.keys(current).length > 0) continue
      const caps = this.resolveCapabilities(row.modelId, providerName, baseUrl)
      if (!caps) continue
      const nextJson = JSON.stringify(caps)
      if (nextJson === row.capabilities) continue
      const affected = await tx.updateModel(row.id, { capabilities: nextJson })
      if (affected !== 1) throw new ProviderWriteNotAppliedError(row.id)
      row.capabilities = nextJson
      patched += 1
    }
    return { patched, models: rows }
  }

  /** Fill empty model capabilities for one provider using the shared LiteLLM rules. */
  async fillMissingCapabilitiesForProvider(
    providerId: string,
    providerName?: string,
    baseUrl?: string
  ): Promise<number> {
    return this.enqueue(async () => {
      const outcome = await this.options.repository.transaction(async (tx) => {
        const provider = await tx.findProvider(providerId)
        if (!provider) return { found: false, patched: 0, models: [] as ProviderModelRow[] }
        const result = await this.fillMissingInTx(tx, provider, providerName, baseUrl)
        return { found: true, ...result }
      })
      if (!outcome.found) return 0
      if (outcome.patched > 0) {
        this.replaceModelsForProvider(providerId, outcome.models)
        await this.postCommit([providerId])
      }
      return outcome.patched
    })
  }

  /** Fill all empty model capabilities once; emits exactly one change event if rows changed. */
  async fillAllMissingCapabilities(): Promise<number> {
    return this.enqueue(async () => {
      const outcome = await this.options.repository.transaction(async (tx) => {
        const providers = await tx.listProviders()
        const changedProviderIds: string[] = []
        const changedModels: ProviderModelRow[] = []
        let patched = 0
        for (const provider of providers) {
          const result = await this.fillMissingInTx(tx, provider)
          if (result.patched > 0) {
            patched += result.patched
            changedProviderIds.push(provider.id)
            changedModels.push(...result.models.filter((row) => row.providerId === provider.id))
          }
        }
        return { patched, changedProviderIds, changedModels }
      })
      if (outcome.patched === 0) return 0
      for (const row of outcome.changedModels) this.models.set(row.id, { ...row })
      await this.postCommit(outcome.changedProviderIds)
      return outcome.patched
    })
  }

  private async loadBuiltinCatalog(slug: string): Promise<BuiltinCatalogModel[]> {
    if (!this.options.getBuiltinModels) return []
    const models = await this.options.getBuiltinModels(slug)
    return models ? [...models] : []
  }

  private async applyBuiltinCatalogInTx(
    tx: ProviderStoreTx,
    provider: StoredProviderRow,
    catalog: readonly BuiltinCatalogModel[]
  ): Promise<{
    total: number
    added: number
    changed: boolean
    allModels: ProviderModelRow[]
  }> {
    const uniqueCatalog: BuiltinCatalogModel[] = []
    const seen = new Set<string>()
    for (const model of catalog) {
      if (!model || typeof model.id !== 'string') continue
      const id = model.id.trim()
      if (!id || seen.has(id)) continue
      seen.add(id)
      uniqueCatalog.push({ ...model, id })
    }
    if (uniqueCatalog.length === 0) {
      return { total: 0, added: 0, changed: false, allModels: await tx.listModels(provider.id) }
    }
    const existing = await tx.listModels(provider.id)
    const byModelId = new Map<string, ProviderModelRow[]>()
    for (const row of existing) {
      const list = byModelId.get(row.modelId) ?? []
      list.push(row)
      byModelId.set(row.modelId, list)
    }
    let added = 0
    let changed = false
    for (let index = 0; index < uniqueCatalog.length; index += 1) {
      const catalogModel = uniqueCatalog[index]
      const capabilities = JSON.stringify(builtinModelCapabilities(catalogModel))
      const rows = byModelId.get(catalogModel.id)
      if (!rows || rows.length === 0) {
        const row: ProviderModelRow = {
          id: providerRandomId(),
          providerId: provider.id,
          modelId: catalogModel.id,
          isEnabled: 0,
          sortOrder: index,
          capabilities
        }
        const affected = await tx.insertModel(row)
        if (affected !== 1) throw new ProviderWriteNotAppliedError(row.id)
        byModelId.set(catalogModel.id, [row])
        added += 1
        changed = true
        continue
      }
      for (let i = 0; i < rows.length; i += 1) {
        const row = rows[i]
        if (row.sortOrder === index && row.capabilities === capabilities) continue
        const affected = await tx.updateModel(row.id, {
          sortOrder: index,
          capabilities
        })
        if (affected !== 1) throw new ProviderWriteNotAppliedError(row.id)
        rows[i] = { ...row, sortOrder: index, capabilities }
        changed = true
      }
    }
    return {
      total: uniqueCatalog.length,
      added,
      changed,
      allModels: await tx.listModels(provider.id)
    }
  }

  /** Sync one builtin provider from the host's builtin catalog (no network, preserves extras). */
  async syncBuiltinProviderModels(
    providerId: string,
    slug: string
  ): Promise<{ total: number; added: number }> {
    const captured = this.snapshot.get(providerId)?.stored
    const capturedBase = captured ? providerBaseConfigFingerprint(captured) : undefined
    const capturedCredential = captured ? providerCredentialStateFingerprint(captured) : undefined
    const capturedModelsFingerprint = providerModelsFingerprint(
      [...this.models.values()].filter((row) => row.providerId === providerId)
    )
    const catalog = await this.loadBuiltinCatalog(slug)
    if (catalog.length === 0) return { total: 0, added: 0 }
    const outcome = await this.enqueue(async () => {
      const applied = await this.options.repository.transaction(async (tx) => {
        const provider = await tx.findProvider(providerId)
        if (!provider) throw new ProviderValidationError(`未找到提供商：${providerId}`)
        if (captured && capturedBase && capturedCredential) {
          const currentModels = await tx.listModels(providerId)
          this.assertSyncTargetUnchanged(
            providerId,
            provider,
            capturedBase,
            capturedCredential,
            capturedModelsFingerprint,
            currentModels
          )
        }
        return this.applyBuiltinCatalogInTx(tx, provider, catalog)
      })
      this.replaceModelsForProvider(providerId, applied.allModels)
      if (applied.changed) await this.postCommit([providerId])
      return applied
    })
    return { total: outcome.total, added: outcome.added }
  }

  /** Sync all builtin providers, collecting their results and broadcasting once if anything changed. */
  async syncAllBuiltinModels(): Promise<
    Array<{ providerId: string; name: string; displayName: string; total: number; added: number }>
  > {
    await this.mutationTail
    const builtins = sortProviders(
      [...this.snapshot.values()].map((entry) => entry.stored).filter((row) => row.isBuiltin === 1)
    )
    const prepared: Array<{ providerId: string; slug: string; catalog: BuiltinCatalogModel[] }> = []
    for (const provider of builtins) {
      const catalog = await this.loadBuiltinCatalog(provider.name)
      if (catalog.length > 0) {
        prepared.push({ providerId: provider.id, slug: provider.name, catalog })
      }
    }
    if (prepared.length === 0) return []
    const outcome = await this.enqueue(async () => {
      const result = await this.options.repository.transaction(async (tx) => {
        const providers = await tx.listProviders()
        const byId = new Map(providers.map((row) => [row.id, row]))
        const results: Array<{
          providerId: string
          name: string
          displayName: string
          total: number
          added: number
        }> = []
        const changedProviderIds: string[] = []
        let changed = false
        for (const item of prepared) {
          const provider = byId.get(item.providerId)
          if (!provider || provider.isBuiltin !== 1) continue
          const applied = await this.applyBuiltinCatalogInTx(tx, provider, item.catalog)
          if (applied.total === 0) continue
          results.push({
            providerId: provider.id,
            name: provider.name,
            displayName: provider.displayName,
            total: applied.total,
            added: applied.added
          })
          if (applied.changed) {
            changed = true
            changedProviderIds.push(provider.id)
          }
        }
        return { results, changed, changedProviderIds, allModels: await tx.listModels() }
      })
      if (result.changed) {
        this.models = new Map(result.allModels.map((row) => [row.id, { ...row }]))
        await this.postCommit(result.changedProviderIds)
      }
      return result
    })
    return outcome.results
  }

  async resolveRequestApiKey(providerId: string): Promise<string | undefined> {
    const entry = this.snapshot.get(providerId)
    if (!entry || !this.options.modelsAuth) return undefined
    const piId = piProviderIdOf({
      id: entry.stored.id,
      name: entry.stored.name,
      isBuiltin: entry.stored.isBuiltin === 1
    })
    if (!piId) return undefined
    try {
      const resolved = await this.options.modelsAuth.getAuth(piId)
      const key = resolved?.auth?.apiKey
      return typeof key === 'string' && key.length > 0 ? key : undefined
    } catch (error) {
      throw toSafeProviderAuthError(error)
    }
  }

  private async applyRemoteSyncInTx(
    tx: ProviderStoreTx,
    provider: StoredProviderRow,
    fetchedModelIds: readonly string[]
  ): Promise<{
    total: number
    added: number
    changed: boolean
    allModels: ProviderModelRow[]
  }> {
    const uniqueIds: string[] = []
    const seen = new Set<string>()
    for (const raw of fetchedModelIds) {
      if (typeof raw !== 'string') continue
      const id = raw.trim()
      if (!id || seen.has(id)) continue
      seen.add(id)
      uniqueIds.push(id)
    }
    const existing = await tx.listModels(provider.id)
    const byModelId = new Map<string, ProviderModelRow[]>()
    for (const row of existing) {
      const list = byModelId.get(row.modelId) ?? []
      list.push(row)
      byModelId.set(row.modelId, list)
    }
    let added = 0
    let changed = false
    for (let index = 0; index < uniqueIds.length; index += 1) {
      const modelId = uniqueIds[index]
      const rows = byModelId.get(modelId)
      if (!rows || rows.length === 0) {
        const caps = this.resolveCapabilities(modelId, provider.name, provider.baseUrl)
        const row: ProviderModelRow = {
          id: providerRandomId(),
          providerId: provider.id,
          modelId,
          isEnabled: 0,
          sortOrder: index,
          capabilities: caps ? JSON.stringify(caps) : '{}'
        }
        const affected = await tx.insertModel(row)
        if (affected !== 1) throw new ProviderWriteNotAppliedError(row.id)
        byModelId.set(modelId, [row])
        added += 1
        changed = true
        continue
      }
      for (let i = 0; i < rows.length; i += 1) {
        const row = rows[i]
        if (row.sortOrder === index) continue
        const affected = await tx.updateModel(row.id, { sortOrder: index })
        if (affected !== 1) throw new ProviderWriteNotAppliedError(row.id)
        rows[i] = { ...row, sortOrder: index }
        changed = true
      }
    }
    // Old desktop filled empty capabilities after upsert, including pre-existing/out-of-catalog rows.
    const finalRows = await tx.listModels(provider.id)
    if (this.options.capabilityResolver?.isReady()) {
      for (const row of finalRows) {
        let current: Record<string, unknown>
        try {
          current = parseCapabilitiesObject(row.capabilities)
        } catch (error) {
          this.report('capabilities-parse', error, provider.id)
          continue
        }
        if (Object.keys(current).length > 0) continue
        const caps = this.resolveCapabilities(row.modelId, provider.name, provider.baseUrl)
        if (!caps) continue
        const nextJson = JSON.stringify(caps)
        if (nextJson === row.capabilities) continue
        const affected = await tx.updateModel(row.id, { capabilities: nextJson })
        if (affected !== 1) throw new ProviderWriteNotAppliedError(row.id)
        row.capabilities = nextJson
        changed = true
      }
    }
    return {
      total: uniqueIds.length,
      added,
      changed,
      allModels: await tx.listModels(provider.id)
    }
  }

  /** Sync models: OAuth builtins use the pi catalog; others fetch /models outside any DB lock. */
  async syncModelsFromProvider(providerId: string): Promise<ProviderSyncResult> {
    await this.mutationTail
    const entry = this.snapshot.get(providerId)
    if (!entry) throw new Error(`未找到提供商：${providerId}`)
    const capturedStored = entry.stored
    const capturedBase = providerBaseConfigFingerprint(capturedStored)
    const capturedCredential = providerCredentialStateFingerprint(capturedStored)
    const capturedModelsFingerprint = providerModelsFingerprint(
      [...this.models.values()].filter((row) => row.providerId === providerId)
    )

    if (capturedStored.isBuiltin === 1 && entry.view.oauthConnected === 1) {
      const catalog = await this.loadBuiltinCatalog(capturedStored.name)
      if (catalog.length === 0) return { providerId, total: 0, added: 0 }
      const applied = await this.enqueue(async () => {
        const outcome = await this.options.repository.transaction(async (tx) => {
          const current = await tx.findProvider(providerId)
          if (!current) throw new ProviderSyncConflictError(providerId)
          const currentModels = await tx.listModels(providerId)
          this.assertSyncTargetUnchanged(
            providerId,
            current,
            capturedBase,
            capturedCredential,
            capturedModelsFingerprint,
            currentModels
          )
          return this.applyBuiltinCatalogInTx(tx, current, catalog)
        })
        this.replaceModelsForProvider(providerId, outcome.allModels)
        if (outcome.changed) await this.postCommit([providerId])
        return outcome
      })
      return { providerId, total: applied.total, added: applied.added }
    }

    const resolvedKey = await this.resolveRequestApiKey(providerId)
    const apiKey = resolvedKey || entry.view.apiKey.trim()
    if (!apiKey) throw new Error('请先配置 API Key 或完成订阅登录')
    const afterAuthEntry = this.snapshot.get(providerId)
    if (!afterAuthEntry) throw new ProviderSyncConflictError(providerId)
    if (providerBaseConfigFingerprint(afterAuthEntry.stored) !== capturedBase) {
      throw new ProviderSyncConflictError(providerId)
    }
    const afterAuthCredential = providerCredentialStateFingerprint(afterAuthEntry.stored)
    let baselineCredential = capturedCredential
    if (afterAuthCredential !== capturedCredential) {
      const oauthChanged = afterAuthEntry.stored.oauth !== capturedStored.oauth
      const apiKeyChanged = afterAuthEntry.stored.apiKey !== capturedStored.apiKey
      if (oauthChanged === apiKeyChanged) {
        // Both changed (or an impossible difference): not attributable to this auth resolution.
        throw new ProviderSyncConflictError(providerId)
      }
      if (oauthChanged) {
        const oauth = parseOAuthCredentialJson(afterAuthEntry.oauthRaw)
        if (!resolvedKey || !oauth || oauth.access !== resolvedKey) {
          throw new ProviderSyncConflictError(providerId)
        }
      } else if (!resolvedKey || afterAuthEntry.view.apiKey.trim() !== resolvedKey) {
        throw new ProviderSyncConflictError(providerId)
      }
      baselineCredential = afterAuthCredential
    }

    const protocol = providerDiscoveryProtocol(capturedStored)
    const fetchModels = this.options.fetchModels ?? fetchProviderModels
    let fetchedModelIds: string[]
    try {
      fetchedModelIds = await fetchModels({
        apiProtocol: protocol,
        apiKey,
        baseUrl: capturedStored.baseUrl
      })
    } catch (error) {
      const safe = toSafeProviderModelFetchError(error)
      this.report('sync-models', safe, providerId)
      throw safe
    }

    const outcome = await this.enqueue(async () => {
      const applied = await this.options.repository.transaction(async (tx) => {
        const current = await tx.findProvider(providerId)
        if (!current) throw new ProviderSyncConflictError(providerId)
        const currentModels = await tx.listModels(providerId)
        this.assertSyncTargetUnchanged(
          providerId,
          current,
          capturedBase,
          baselineCredential,
          capturedModelsFingerprint,
          currentModels
        )
        return this.applyRemoteSyncInTx(tx, current, fetchedModelIds)
      })
      this.replaceModelsForProvider(providerId, applied.allModels)
      if (applied.changed) await this.postCommit([providerId])
      return applied
    })
    return { providerId, total: outcome.total, added: outcome.added }
  }

  // ============ Config-share provider import ============

  /**
   * Import selected providers one transaction per provider so one failure cannot discard other
   * committed providers; broadcasts once only when at least one provider actually changed.
   */
  async importProviderConfigs(
    exportedProviders: readonly {
      name: string
      displayName: string
      apiProtocol: string
      baseUrl: string | null
      apiKey: string | null
      metadata: Record<string, unknown> | null
      isBuiltin: boolean
      models: Array<{ modelId: string; capabilities: Record<string, unknown> | null }>
    }[],
    providerNames: Iterable<string>,
    modelKeys: Iterable<string>
  ): Promise<Array<{ name: string; ok: boolean; error?: string }>> {
    const selectedProviders = new Set(providerNames)
    const selectedModels = new Set(modelKeys)
    const results: Array<{ name: string; ok: boolean; error?: string }> = []
    const changedProviderIds: string[] = []

    for (const exported of exportedProviders) {
      if (!selectedProviders.has(exported.name)) continue
      if (typeof exported.name !== 'string' || !exported.name.trim()) {
        results.push({
          name: String(exported.name ?? ''),
          ok: false,
          error: 'Provider name cannot be empty'
        })
        continue
      }
      try {
        const changed = await this.enqueue(async () => {
          const now = this.now()
          const outcome = await this.options.repository.transaction(async (tx) => {
            const allProviders = await tx.listProviders()
            const existing = allProviders.find((row) => row.name === exported.name)
            let provider = existing
            let providerId: string
            let plainApiKey: string
            let oauthRaw: string | undefined
            let changed = false

            if (!provider) {
              if (!isCustomApiProtocol(exported.apiProtocol)) {
                throw new ProviderValidationError('Provider apiProtocol is not supported')
              }
              providerId = providerRandomId()
              plainApiKey = exported.apiKey ?? ''
              const cipher = await this.encryptSecret(plainApiKey, 'provider API key')
              const sortOrder =
                allProviders.length === 0
                  ? 0
                  : Math.max(...allProviders.map((row) => row.sortOrder)) + 1
              provider = {
                id: providerId,
                name: exported.name,
                displayName: exported.displayName ?? '',
                apiKey: cipher,
                baseUrl: exported.baseUrl ?? '',
                apiProtocol: exported.apiProtocol,
                metadata: JSON.stringify(exported.metadata ?? {}),
                isBuiltin: 0,
                isEnabled: 1,
                sortOrder,
                createdAt: now,
                updatedAt: now,
                oauth: ''
              }
              const affected = await tx.insertProvider(provider)
              if (affected !== 1) throw new ProviderWriteNotAppliedError(provider.id)
              changed = true
            } else {
              providerId = provider.id
              const entry = this.snapshot.get(providerId)
              if (!entry) throw new ProviderValidationError('Provider snapshot unavailable')
              this.assertSnapshotMatchesRow(providerId, provider, entry)
              plainApiKey = entry.view.apiKey
              oauthRaw = entry.oauthRaw
              const patch: ProviderStoragePatch = {}
              if (provider.isBuiltin === 1) {
                if (exported.apiKey !== null && exported.apiKey !== entry.view.apiKey) {
                  patch.apiKey = await this.encryptSecret(exported.apiKey, 'provider API key')
                  plainApiKey = exported.apiKey
                  changed = true
                }
                if (exported.baseUrl && exported.baseUrl !== provider.baseUrl) {
                  patch.baseUrl = exported.baseUrl
                  changed = true
                }
              } else {
                if (exported.apiKey !== null && exported.apiKey !== entry.view.apiKey) {
                  patch.apiKey = await this.encryptSecret(exported.apiKey, 'provider API key')
                  plainApiKey = exported.apiKey
                  changed = true
                }
                if (exported.baseUrl !== null && exported.baseUrl !== provider.baseUrl) {
                  patch.baseUrl = exported.baseUrl
                  changed = true
                }
                if (exported.apiProtocol !== provider.apiProtocol) {
                  if (!isCustomApiProtocol(exported.apiProtocol)) {
                    throw new ProviderValidationError('Provider apiProtocol is not supported')
                  }
                  patch.apiProtocol = exported.apiProtocol
                  changed = true
                }
                if (exported.metadata !== null) {
                  const metadata = JSON.stringify(exported.metadata)
                  if (metadata !== provider.metadata) {
                    patch.metadata = metadata
                    changed = true
                  }
                }
              }
              if (provider.isEnabled !== 1) {
                patch.isEnabled = 1
                changed = true
              }
              if (Object.keys(patch).length > 0) {
                patch.updatedAt = now
                const affected = await tx.updateProvider(providerId, patch)
                if (affected !== 1) throw new ProviderWriteNotAppliedError(providerId)
                provider = {
                  ...provider,
                  apiKey: patch.apiKey ?? provider.apiKey,
                  baseUrl: patch.baseUrl ?? provider.baseUrl,
                  apiProtocol: patch.apiProtocol ?? provider.apiProtocol,
                  metadata: patch.metadata ?? provider.metadata,
                  isEnabled: patch.isEnabled ?? provider.isEnabled,
                  updatedAt: now
                }
              }
            }

            const modelRows = await tx.listModels(providerId)
            const modelByModelId = new Map(modelRows.map((row) => [row.modelId, row]))
            let nextSortOrder =
              modelRows.length === 0 ? 0 : Math.max(...modelRows.map((row) => row.sortOrder)) + 1
            for (const model of exported.models ?? []) {
              if (!model || typeof model.modelId !== 'string' || !model.modelId.trim()) {
                if (model && typeof model.modelId === 'string') {
                  const key = `${exported.name}::${model.modelId}`
                  if (!selectedModels.has(key)) continue
                }
                throw new ProviderValidationError('Model id is required')
              }
              const selectionKey = `${exported.name}::${model.modelId}`
              if (!selectedModels.has(selectionKey)) continue
              const existingModel = modelByModelId.get(model.modelId)
              if (!existingModel) {
                const capabilities =
                  model.capabilities &&
                  typeof model.capabilities === 'object' &&
                  !Array.isArray(model.capabilities)
                    ? JSON.stringify(model.capabilities)
                    : '{}'
                const row: ProviderModelRow = {
                  id: providerRandomId(),
                  providerId,
                  modelId: model.modelId,
                  isEnabled: 1,
                  sortOrder: nextSortOrder,
                  capabilities
                }
                nextSortOrder += 1
                const affected = await tx.insertModel(row)
                if (affected !== 1) throw new ProviderWriteNotAppliedError(row.id)
                modelByModelId.set(row.modelId, row)
                changed = true
              } else {
                const patch: ProviderModelPatch = {}
                if (existingModel.isEnabled !== 1) {
                  patch.isEnabled = 1
                  changed = true
                }
                if (
                  model.capabilities &&
                  typeof model.capabilities === 'object' &&
                  !Array.isArray(model.capabilities)
                ) {
                  const current = parseCapabilitiesObject(existingModel.capabilities)
                  const next = { ...current, ...model.capabilities }
                  const nextJson = JSON.stringify(next)
                  if (nextJson !== JSON.stringify(current)) {
                    patch.capabilities = nextJson
                    changed = true
                  }
                }
                if (Object.keys(patch).length > 0) {
                  const affected = await tx.updateModel(existingModel.id, patch)
                  if (affected !== 1) throw new ProviderWriteNotAppliedError(existingModel.id)
                }
              }
            }

            return {
              changed,
              provider,
              apiKey: plainApiKey,
              oauthRaw,
              models: await tx.listModels(providerId),
              providerId
            }
          })

          if (!outcome.changed) return false
          this.setEntry(outcome.provider, outcome.apiKey, outcome.oauthRaw)
          this.replaceModelsForProvider(outcome.providerId, outcome.models)
          changedProviderIds.push(outcome.providerId)
          return true
        })
        results.push({ name: exported.name, ok: true })
        void changed
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        this.report('import-provider', error)
        results.push({ name: exported.name, ok: false, error: message })
      }
    }

    if (changedProviderIds.length > 0) await this.postCommit(changedProviderIds)
    return results
  }

  // ============ OAuth / API key credential writes ============

  async saveOAuthCredential(providerRowId: string, json: string): Promise<void> {
    if (typeof json !== 'string' || !isValidOAuthCredentialJson(json)) {
      throw new ProviderValidationError('Invalid OAuth credential JSON')
    }
    return this.enqueue(async () => {
      const outcome = await this.options.repository.transaction(async (tx) => {
        const current = await tx.findProvider(providerRowId)
        if (!current) throw new ProviderWriteNotAppliedError(providerRowId)
        const entry = this.snapshot.get(providerRowId)
        if (!entry) throw new ProviderValidationError('Provider snapshot unavailable')
        this.assertSnapshotMatchesRow(providerRowId, current, entry)
        if (
          current.oauth &&
          entry.oauthRaw === json &&
          !this.hasDecryptFailure(providerRowId, 'oauth')
        ) {
          return { changed: false } as const
        }
        const cipher = await this.encryptSecret(json, 'provider OAuth credential')
        const now = this.now()
        const affected = await tx.updateProvider(providerRowId, {
          oauth: cipher,
          updatedAt: now
        })
        if (affected !== 1) throw new ProviderWriteNotAppliedError(providerRowId)
        return {
          changed: true,
          stored: { ...current, oauth: cipher, updatedAt: now },
          apiKey: entry.view.apiKey
        } as const
      })
      if (outcome.changed && 'stored' in outcome) {
        this.setEntry(outcome.stored, outcome.apiKey, json)
        this.clearDecryptFailure(providerRowId, 'oauth')
        await this.postCommit([providerRowId])
      }
    })
  }

  async clearOAuthCredential(providerRowId: string): Promise<void> {
    return this.enqueue(async () => {
      const outcome = await this.options.repository.transaction(async (tx) => {
        const current = await tx.findProvider(providerRowId)
        if (!current) throw new ProviderWriteNotAppliedError(providerRowId)
        const entry = this.snapshot.get(providerRowId)
        if (!entry) throw new ProviderValidationError('Provider snapshot unavailable')
        this.assertSnapshotMatchesRow(providerRowId, current, entry)
        if (!current.oauth && !entry.oauthRaw && !this.hasDecryptFailure(providerRowId, 'oauth')) {
          return { changed: false } as const
        }
        const now = this.now()
        const affected = await tx.updateProvider(providerRowId, { oauth: '', updatedAt: now })
        if (affected !== 1) throw new ProviderWriteNotAppliedError(providerRowId)
        return {
          changed: true,
          stored: { ...current, oauth: '', updatedAt: now },
          apiKey: entry.view.apiKey
        } as const
      })
      if (outcome.changed && 'stored' in outcome) {
        this.setEntry(outcome.stored, outcome.apiKey, undefined)
        this.clearDecryptFailure(providerRowId, 'oauth')
        await this.postCommit([providerRowId])
      }
    })
  }

  async saveApiKeyCredential(providerRowId: string, apiKey: string): Promise<void> {
    if (typeof apiKey !== 'string') {
      throw new ProviderValidationError('Provider API key must be a string')
    }
    return this.enqueue(async () => {
      const outcome = await this.options.repository.transaction(async (tx) => {
        const current = await tx.findProvider(providerRowId)
        if (!current) throw new ProviderWriteNotAppliedError(providerRowId)
        const entry = this.snapshot.get(providerRowId)
        if (!entry) throw new ProviderValidationError('Provider snapshot unavailable')
        this.assertSnapshotMatchesRow(providerRowId, current, entry)
        if (entry.view.apiKey === apiKey && !this.hasDecryptFailure(providerRowId, 'apiKey')) {
          return { changed: false } as const
        }
        const cipher = await this.encryptSecret(apiKey, 'provider API key')
        const now = this.now()
        const affected = await tx.updateProvider(providerRowId, {
          apiKey: cipher,
          updatedAt: now
        })
        if (affected !== 1) throw new ProviderWriteNotAppliedError(providerRowId)
        return {
          changed: true,
          stored: { ...current, apiKey: cipher, updatedAt: now },
          oauthRaw: entry.oauthRaw
        } as const
      })
      if (outcome.changed && 'stored' in outcome) {
        this.setEntry(outcome.stored, apiKey, outcome.oauthRaw)
        this.clearDecryptFailure(providerRowId, 'apiKey')
        await this.postCommit([providerRowId])
      }
    })
  }
}

function credentialProviderRow(entry: ProviderSnapshotEntry): ProviderCredentialRowView {
  return {
    id: entry.stored.id,
    name: entry.stored.name,
    displayName: entry.stored.displayName,
    isBuiltin: entry.stored.isBuiltin === 1,
    isEnabled: entry.stored.isEnabled === 1,
    apiKey: entry.view.apiKey,
    baseUrl: entry.stored.baseUrl,
    apiProtocol: entry.stored.apiProtocol,
    metadata: entry.stored.metadata
  }
}
