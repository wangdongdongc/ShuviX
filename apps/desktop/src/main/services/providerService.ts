/**
 * Desktop ProviderService — a thin synchronous-read + async-write facade over the shared
 * `@shuvix/app-storage` ProviderService. All rules, SQL, seed, CAS, events and credentials live
 * in the shared layer; desktop only supplies the encryption codec, pi-ai catalog, model registry
 * auth and LiteLLM resolver.
 */
import { getBuiltinModels } from '@earendil-works/pi-ai/providers/all'
import {
  ProviderService as SharedProviderService,
  ProviderSqliteRepository,
  type ProviderRepository,
  type ProviderSecretCodec,
  type ProviderCredentialPortView,
  type ProviderServiceOptions as SharedProviderServiceOptions
} from '@shuvix/app-storage'
import { databaseManager } from '../dao/database'
import { appEventBus } from '../utils/appEventBus'
import { createLogger } from '../logger'
import { litellmService } from './litellmService'
import { desktopProviderSecretCodec } from './providerCodec'
import { registerDesktopSharedProviderService } from './models/providerServiceSlot'
import type {
  ApiProtocol,
  AvailableModel,
  ModelCapabilitiesPatch,
  Provider,
  ProviderModel
} from '../types'
import type {
  ProviderAddInput,
  ProviderConfigUpdate,
  ProviderMutableResult,
  ProviderSyncResult
} from '@shuvix/app-storage'

const log = createLogger('ProviderService')

export interface DesktopProviderServiceOptions {
  /** Inject a shared service (tests / alternate hosts). */
  shared?: SharedProviderService
  repository?: SharedProviderServiceOptions['repository']
  codec?: ProviderSecretCodec
  now?: () => number
  notifyChanged?: () => void
  refreshRegistry?: () => Promise<void> | void
  getBuiltinModels?: SharedProviderServiceOptions['getBuiltinModels']
  fetchModels?: SharedProviderServiceOptions['fetchModels']
  modelsAuth?: SharedProviderServiceOptions['modelsAuth']
  capabilityResolver?: SharedProviderServiceOptions['capabilityResolver']
  onDiagnostic?: SharedProviderServiceOptions['onDiagnostic']
  seedBuiltins?: boolean
}

function lazyDesktopProviderRepository(): SharedProviderServiceOptions['repository'] {
  let repository: ProviderRepository | undefined
  const getRepository = (): ProviderRepository =>
    (repository ??= new ProviderSqliteRepository(databaseManager.getSharedBusinessExecutor()))
  return {
    loadAll: () => getRepository().loadAll(),
    transaction: (callback) => getRepository().transaction(callback)
  }
}

function defaultSharedServiceOptions(
  options: DesktopProviderServiceOptions
): SharedProviderServiceOptions {
  return {
    repository: options.repository ?? lazyDesktopProviderRepository(),
    codec: options.codec ?? desktopProviderSecretCodec,
    now: options.now,
    notifyChanged:
      options.notifyChanged ?? (() => appEventBus.publish({ type: 'providers.changed' })),
    refreshRegistry:
      options.refreshRegistry ??
      (async () => {
        const { refreshDesktopModelRegistryIfBuilt } = await import('./models')
        await refreshDesktopModelRegistryIfBuilt()
      }),
    getBuiltinModels:
      options.getBuiltinModels ??
      ((slug) => getBuiltinModels(slug as Parameters<typeof getBuiltinModels>[0])),
    fetchModels: options.fetchModels,
    modelsAuth:
      options.modelsAuth ??
      ({
        getAuth: async (providerId: string) => {
          const { getModelRegistry } = await import('./models')
          return getModelRegistry().models.getAuth(providerId)
        }
      } satisfies SharedProviderServiceOptions['modelsAuth']),
    capabilityResolver:
      options.capabilityResolver === undefined ? litellmService : options.capabilityResolver,
    onDiagnostic:
      options.onDiagnostic ??
      ((event) => {
        log.warn(
          `${event.operation}${event.providerId ? `[${event.providerId}]` : ''}: ${event.message}`
        )
      }),
    seedBuiltins: options.seedBuiltins
  }
}

export class ProviderService {
  readonly shared: SharedProviderService

  constructor(options: DesktopProviderServiceOptions = {}) {
    this.shared = options.shared ?? new SharedProviderService(defaultSharedServiceOptions(options))
  }

  initialize(): Promise<void> {
    return this.shared.initialize()
  }

  // ============ Provider reads (synchronous committed snapshot) ============

  listAll(): Provider[] {
    if (this.shared.hasPendingSideEffects()) void this.shared.retryPendingSideEffects()
    return this.shared.listAll() as Provider[]
  }

  listEnabled(): Provider[] {
    if (this.shared.hasPendingSideEffects()) void this.shared.retryPendingSideEffects()
    return this.shared.listEnabled() as Provider[]
  }

  getById(id: string): Provider | undefined {
    if (this.shared.hasPendingSideEffects()) void this.shared.retryPendingSideEffects()
    return this.shared.getById(id) as Provider | undefined
  }

  // ============ Provider writes ============

  async updateConfig(id: string, config: ProviderConfigUpdate): Promise<ProviderMutableResult> {
    return this.shared.updateProviderConfig(id, config)
  }

  async toggleEnabled(id: string, isEnabled: boolean): Promise<ProviderMutableResult> {
    return this.shared.setProviderEnabled(id, isEnabled)
  }

  async addCustomProvider(params: ProviderAddInput): Promise<Provider> {
    return (await this.shared.addProvider(params)) as Provider
  }

  async deleteProvider(id: string): Promise<boolean> {
    return this.shared.deleteProvider(id)
  }

  // ============ Model reads ============

  listModels(providerId: string): ProviderModel[] {
    if (this.shared.hasPendingSideEffects()) void this.shared.retryPendingSideEffects()
    return this.shared.listModels(providerId) as ProviderModel[]
  }

  listEnabledModels(providerId: string): ProviderModel[] {
    if (this.shared.hasPendingSideEffects()) void this.shared.retryPendingSideEffects()
    return this.shared.listEnabledModels(providerId) as ProviderModel[]
  }

  listAvailableModels(): AvailableModel[] {
    if (this.shared.hasPendingSideEffects()) void this.shared.retryPendingSideEffects()
    return this.shared.listAvailableModels() as AvailableModel[]
  }

  // ============ Model writes ============

  async toggleModelEnabled(id: string, isEnabled: boolean): Promise<ProviderMutableResult> {
    return this.shared.setProviderModelEnabled(id, isEnabled)
  }

  async batchToggleModels(
    updates: Array<{ id: string; isEnabled: boolean }>
  ): Promise<ProviderMutableResult> {
    return this.shared.batchSetProviderModelsEnabled(updates)
  }

  async addModel(providerId: string, modelId: string): Promise<ProviderMutableResult> {
    return this.shared.addProviderModel(providerId, modelId)
  }

  async deleteModel(id: string): Promise<boolean> {
    return this.shared.deleteProviderModel(id)
  }

  async patchCapabilities(id: string, patch: ModelCapabilitiesPatch): Promise<boolean> {
    return this.shared.patchProviderModelCapabilities(id, patch)
  }

  async fillMissingCapabilities(
    providerId: string,
    providerName?: string,
    baseUrl?: string
  ): Promise<number> {
    return this.shared.fillMissingCapabilitiesForProvider(providerId, providerName, baseUrl)
  }

  async fillAllMissingCapabilities(): Promise<number> {
    return this.shared.fillAllMissingCapabilities()
  }

  // ============ Model sync ============

  async syncBuiltinModels(
    providerId: string,
    slug: string
  ): Promise<{ total: number; added: number }> {
    return this.shared.syncBuiltinProviderModels(providerId, slug)
  }

  async syncAllBuiltinModels(): Promise<
    Array<{ providerId: string; name: string; displayName: string; total: number; added: number }>
  > {
    const results = await this.shared.syncAllBuiltinModels()
    for (const result of results) {
      if (result.total > 0) {
        log.info(
          `同步 ${result.displayName || result.name}: ${result.total} 个模型（新增 ${result.added}）`
        )
      }
    }
    return results
  }

  async syncModelsFromProvider(providerId: string): Promise<ProviderSyncResult> {
    return this.shared.syncModelsFromProvider(providerId)
  }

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
    return this.shared.importProviderConfigs(exportedProviders, providerNames, modelKeys)
  }

  credentialPort(): ProviderCredentialPortView {
    return this.shared.credentialPort()
  }

  readOAuthCredential(providerRowId: string): string | undefined {
    return this.shared.readOAuthCredential(providerRowId)
  }

  resolveRequestApiKey(providerRowId: string): Promise<string | undefined> {
    return this.shared.resolveRequestApiKey(providerRowId)
  }

  /** Retry a failed post-commit registry refresh without writing or re-broadcasting. */
  retryPendingSideEffects(): Promise<void> {
    return this.shared.retryPendingSideEffects()
  }

  hasPendingSideEffects(): boolean {
    return this.shared.hasPendingSideEffects()
  }
}

export const providerService = new ProviderService({ seedBuiltins: false })
registerDesktopSharedProviderService(providerService.shared)
export function getSharedProviderService(): SharedProviderService {
  return providerService.shared
}

export type { ApiProtocol }
