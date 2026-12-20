import { Capacitor } from '@capacitor/core'
import {
  ProviderService,
  ProviderSqliteRepository,
  type ProviderModelPatch,
  type ProviderModelRow,
  type ProviderRepository,
  type ProviderSecretCodec,
  type ProviderServiceOptions,
  type ProviderSnapshotEntry,
  type ProviderStoragePatch,
  type ProviderStoreTx,
  type ProviderTableSnapshot,
  type StoredProviderRow
} from '@shuvix/app-storage'
import { readHostText, writeHostText } from './iosNativeFs'
import { openIosAppDatabase } from './iosAppDatabase'
import { createIosProviderSecretCodec } from './iosProviderSecrets'

export const IOS_PROVIDERS_FILE = 'ios-providers.json'

interface PreviewProviderTables {
  providers: StoredProviderRow[]
  models: ProviderModelRow[]
  settings: Record<string, string>
}

class PreviewProviderTx implements ProviderStoreTx {
  dirty = false

  constructor(private readonly state: PreviewProviderTables) {}

  async listProviders(): Promise<StoredProviderRow[]> {
    return this.state.providers.map((row) => ({ ...row }))
  }
  async findProvider(id: string): Promise<StoredProviderRow | undefined> {
    const row = this.state.providers.find((candidate) => candidate.id === id)
    return row ? { ...row } : undefined
  }
  async insertProvider(row: StoredProviderRow): Promise<number> {
    if (this.state.providers.some((candidate) => candidate.id === row.id)) return 0
    if (this.state.providers.some((candidate) => candidate.name === row.name)) return 0
    this.state.providers.push({ ...row })
    this.dirty = true
    return 1
  }
  async updateProvider(id: string, patch: ProviderStoragePatch): Promise<number> {
    const target = this.state.providers.find((candidate) => candidate.id === id)
    if (!target) return 0
    for (const key of Object.keys(patch) as Array<keyof ProviderStoragePatch>) {
      const value = patch[key]
      if (value !== undefined) (target as unknown as Record<string, unknown>)[key] = value
    }
    this.dirty = true
    return 1
  }
  async deleteProvider(id: string): Promise<number> {
    const before = this.state.providers.length
    this.state.providers = this.state.providers.filter((row) => row.id !== id)
    if (before === this.state.providers.length) return 0
    this.dirty = true
    return 1
  }
  async listModels(providerId?: string): Promise<ProviderModelRow[]> {
    return this.state.models
      .filter((row) => providerId === undefined || row.providerId === providerId)
      .map((row) => ({ ...row }))
  }
  async findModel(id: string): Promise<ProviderModelRow | undefined> {
    const row = this.state.models.find((candidate) => candidate.id === id)
    return row ? { ...row } : undefined
  }
  async insertModel(row: ProviderModelRow): Promise<number> {
    if (this.state.models.some((candidate) => candidate.id === row.id)) return 0
    this.state.models.push({ ...row })
    this.dirty = true
    return 1
  }
  async updateModel(id: string, patch: ProviderModelPatch): Promise<number> {
    const target = this.state.models.find((candidate) => candidate.id === id)
    if (!target) return 0
    if (patch.isEnabled !== undefined) target.isEnabled = patch.isEnabled
    if (patch.sortOrder !== undefined) target.sortOrder = patch.sortOrder
    if (patch.capabilities !== undefined) target.capabilities = patch.capabilities
    this.dirty = true
    return 1
  }
  async deleteModel(id: string): Promise<number> {
    const before = this.state.models.length
    this.state.models = this.state.models.filter((row) => row.id !== id)
    if (before === this.state.models.length) return 0
    this.dirty = true
    return 1
  }
  async getSetting(key: string): Promise<string | undefined> {
    return this.state.settings[key]
  }
  async setSetting(key: string, value: string): Promise<void> {
    if (this.state.settings[key] === value) return
    this.state.settings[key] = value
    this.dirty = true
  }
}

function emptyPreviewState(): PreviewProviderTables {
  return { providers: [], models: [], settings: {} }
}

function parsePreviewState(raw: string): PreviewProviderTables {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new Error('Invalid preview provider storage')
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Invalid preview provider storage')
  }
  const record = parsed as Record<string, unknown>
  const providers = record.providers ?? []
  const models = record.models ?? []
  const settings = record.settings ?? {}
  if (
    !Array.isArray(providers) ||
    !providers.every((row) => row && typeof row === 'object' && !Array.isArray(row)) ||
    !Array.isArray(models) ||
    !models.every((row) => row && typeof row === 'object' && !Array.isArray(row)) ||
    !settings ||
    typeof settings !== 'object' ||
    Array.isArray(settings) ||
    !Object.values(settings).every((value) => typeof value === 'string')
  ) {
    throw new Error('Invalid preview provider storage')
  }
  return {
    providers: providers as StoredProviderRow[],
    models: models as ProviderModelRow[],
    settings: { ...(settings as Record<string, string>) }
  }
}

/** Preview-only JSON repository; native iOS always uses the shared SQLite ProviderSqliteRepository. */
export class JsonPreviewProviderRepository implements ProviderRepository {
  private tail: Promise<void> = Promise.resolve()

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const run = this.tail.then(operation, operation)
    this.tail = run.then(
      () => undefined,
      () => undefined
    )
    return run
  }

  private async readState(): Promise<PreviewProviderTables> {
    const raw = await readHostText(IOS_PROVIDERS_FILE)
    return raw === null ? emptyPreviewState() : parsePreviewState(raw)
  }

  async loadAll(): Promise<ProviderTableSnapshot> {
    return this.enqueue(async () => {
      const state = await this.readState()
      return {
        providers: state.providers.map((row) => ({ ...row })),
        models: state.models.map((row) => ({ ...row }))
      }
    })
  }

  async transaction<T>(callback: (tx: ProviderStoreTx) => Promise<T>): Promise<T> {
    return this.enqueue(async () => {
      const next = await this.readState()
      const tx = new PreviewProviderTx(next)
      const result = await callback(tx)
      if (tx.dirty) {
        await writeHostText(IOS_PROVIDERS_FILE, JSON.stringify(next, null, 2))
      }
      return result
    })
  }
}

export interface CreateIosProviderServiceOptions {
  legacyImport?: unknown
  notifyChanged?: () => void
  refreshRegistry?: () => Promise<void> | void
  getBuiltinModels?: ProviderServiceOptions['getBuiltinModels']
  modelsAuth?: ProviderServiceOptions['modelsAuth']
  capabilityResolver?: ProviderServiceOptions['capabilityResolver']
  onDiagnostic?: ProviderServiceOptions['onDiagnostic']
  repository?: ProviderRepository
  codec?: ProviderSecretCodec
}

export async function createIosProviderService(
  options: CreateIosProviderServiceOptions = {}
): Promise<ProviderService> {
  const native = Capacitor.isNativePlatform()
  const repository =
    options.repository ??
    (native
      ? new ProviderSqliteRepository(await openIosAppDatabase())
      : new JsonPreviewProviderRepository())
  const codec = options.codec ?? createIosProviderSecretCodec()
  const service = new ProviderService({
    repository,
    codec,
    legacyImport: { input: options.legacyImport ?? {} },
    notifyChanged: options.notifyChanged,
    refreshRegistry: options.refreshRegistry,
    getBuiltinModels: options.getBuiltinModels,
    modelsAuth: options.modelsAuth,
    capabilityResolver: options.capabilityResolver,
    onDiagnostic: options.onDiagnostic
  })
  await service.initialize()
  return service
}

export type { ProviderSnapshotEntry }
