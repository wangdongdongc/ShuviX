import { BUILTIN_PROVIDERS } from '@shuvix/chat-protocol/providerCatalog'
import {
  ProviderLegacyMigrationConflictError,
  ProviderLegacyMigrationError,
  buildBuiltinSeedRow,
  isCustomApiProtocol,
  isValidOAuthCredentialJson
} from './providerCatalogCore'

export interface ImportedProviderDraft {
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
  oauth?: string
}
export interface ImportedModelDraft {
  id: string
  providerId: string
  modelId: string
  isEnabled: number
  sortOrder: number
  capabilities: string
}
export interface LegacyProviderImportPlan {
  providers: ImportedProviderDraft[]
  models: ImportedModelDraft[]
}
export interface LegacyProviderImportInput {
  providers?: unknown
  models?: unknown
  oauthRecords?: unknown
}

interface ParsedRawProvider {
  id: string
  originalName: string
  displayName: string
  apiKey: string
  baseUrl: string
  apiProtocol: string
  metadata: string
  builtin: boolean
  isEnabled: number
  sortOrder: number
  createdAt: number
  updatedAt: number
}

function requireString(value: unknown, path: string, allowEmpty = true): string {
  if (value === undefined || value === null) {
    if (allowEmpty) return ''
    throw new ProviderLegacyMigrationError(`${path} must be a string`)
  }
  if (typeof value !== 'string') throw new ProviderLegacyMigrationError(`${path} must be a string`)
  if (!allowEmpty && value.trim().length === 0) {
    throw new ProviderLegacyMigrationError(`${path} must not be empty`)
  }
  return value
}
function optionalNumber(value: unknown, path: string, fallback: number): number {
  if (value === undefined || value === null) return fallback
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new ProviderLegacyMigrationError(`${path} must be a finite number`)
  }
  return value
}
function optionalFlag(value: unknown, path: string, fallback: 0 | 1): number {
  if (value === undefined || value === null) return fallback
  if (value === 0 || value === false) return 0
  if (value === 1 || value === true) return 1
  throw new ProviderLegacyMigrationError(`${path} must be 0 or 1`)
}
function normalizeCapabilities(value: unknown, path: string): string {
  if (value === undefined || value === null) return '{}'
  if (typeof value !== 'string') {
    throw new ProviderLegacyMigrationError(`${path} must be a string`)
  }
  if (value.trim() === '') return '{}'
  try {
    const parsed: unknown = JSON.parse(value)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('not object')
    }
  } catch {
    throw new ProviderLegacyMigrationError(`${path} must be a JSON object`)
  }
  return value
}

function uniqueConflictName(base: string, used: Set<string>): string {
  let suffix = 2
  while (used.has(`${base} (${suffix})`)) suffix += 1
  const next = `${base} (${suffix})`
  used.add(next)
  return next
}

/**
 * Validate legacy iOS provider state before any DB write. Builtin rows keep their slugs and any
 * historical protocol string (including non-custom pi Api slugs). All unique old custom names are
 * reserved first; only genuinely conflicting custom rows receive deterministic suffixes, so a
 * duplicate cannot steal a later row's original unique name. Display names, descriptions, IDs,
 * models and credential references are preserved.
 */
export function planLegacyProviderImport(
  input: unknown,
  options: { now: number }
): LegacyProviderImportPlan {
  if (input === undefined || input === null) input = {}
  if (typeof input !== 'object' || Array.isArray(input)) {
    throw new ProviderLegacyMigrationError('Legacy provider state must be an object')
  }
  const source = input as LegacyProviderImportInput
  const rawProviders = source.providers === undefined ? [] : source.providers
  const rawModels = source.models === undefined ? [] : source.models
  const rawOauth = source.oauthRecords === undefined ? {} : source.oauthRecords
  if (!Array.isArray(rawProviders)) {
    throw new ProviderLegacyMigrationError('Legacy providers must be an array')
  }
  if (!Array.isArray(rawModels)) {
    throw new ProviderLegacyMigrationError('Legacy models must be an array')
  }
  if (!rawOauth || typeof rawOauth !== 'object' || Array.isArray(rawOauth)) {
    throw new ProviderLegacyMigrationError('Legacy oauthRecords must be an object')
  }

  const seenIds = new Set<string>()
  const legacyBuiltinNames = new Set<string>()
  const parsedRaw: ParsedRawProvider[] = []

  rawProviders.forEach((raw, index) => {
    const path = `providers[${index}]`
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new ProviderLegacyMigrationError(`${path} must be an object`)
    }
    const row = raw as Record<string, unknown>
    const id = requireString(row.id, `${path}.id`, false)
    if (seenIds.has(id)) {
      throw new ProviderLegacyMigrationConflictError(`Duplicate provider id: ${id}`)
    }
    seenIds.add(id)

    const originalName = requireString(row.name, `${path}.name`, false)
    const builtin = optionalFlag(row.isBuiltin, `${path}.isBuiltin`, 0) === 1
    const isEnabled = optionalFlag(row.isEnabled, `${path}.isEnabled`, builtin ? 0 : 1)
    const sortOrder = optionalNumber(row.sortOrder, `${path}.sortOrder`, index)
    const createdAt = optionalNumber(row.createdAt, `${path}.createdAt`, options.now)
    const updatedAt = optionalNumber(row.updatedAt, `${path}.updatedAt`, options.now)
    const displayNameRaw = requireString(row.displayName, `${path}.displayName`, true)
    const apiKey = requireString(row.apiKey, `${path}.apiKey`, true)
    const baseUrl = requireString(row.baseUrl, `${path}.baseUrl`, true)
    const metadata = requireString(row.metadata, `${path}.metadata`, true) || '{}'

    const rawProtocol = row.apiProtocol
    let apiProtocol: string
    if (rawProtocol === undefined || rawProtocol === null || rawProtocol === '') {
      apiProtocol = 'openai-completions'
    } else if (typeof rawProtocol !== 'string') {
      throw new ProviderLegacyMigrationError(`${path}.apiProtocol must be a string`)
    } else if (builtin) {
      apiProtocol = rawProtocol
    } else {
      if (!isCustomApiProtocol(rawProtocol)) {
        throw new ProviderLegacyMigrationError(`${path}.apiProtocol is not supported`)
      }
      apiProtocol = rawProtocol
    }

    if (builtin) {
      if (legacyBuiltinNames.has(originalName)) {
        throw new ProviderLegacyMigrationConflictError(
          `Duplicate builtin provider name: ${originalName}`
        )
      }
      legacyBuiltinNames.add(originalName)
    }

    parsedRaw.push({
      id,
      originalName,
      displayName: displayNameRaw || originalName,
      apiKey,
      baseUrl,
      apiProtocol,
      metadata,
      builtin,
      isEnabled,
      sortOrder,
      createdAt,
      updatedAt
    })
  })

  const reservedCatalogNames = new Set(BUILTIN_PROVIDERS.map((provider) => provider.name))
  const reservedBuiltinNames = new Set<string>([...reservedCatalogNames, ...legacyBuiltinNames])
  const usedNames = new Set<string>(reservedBuiltinNames)
  for (const raw of parsedRaw) {
    if (!raw.builtin) usedNames.add(raw.originalName)
  }
  const seenCustomNames = new Map<string, number>()
  const providers: ImportedProviderDraft[] = []
  for (const raw of parsedRaw) {
    let name: string
    if (raw.builtin) {
      name = raw.originalName
    } else {
      const seenCount = seenCustomNames.get(raw.originalName) ?? 0
      seenCustomNames.set(raw.originalName, seenCount + 1)
      if (!reservedBuiltinNames.has(raw.originalName) && seenCount === 0) {
        name = raw.originalName
      } else {
        name = uniqueConflictName(raw.originalName, usedNames)
      }
    }
    providers.push({
      id: raw.id,
      name,
      displayName: raw.displayName,
      apiKey: raw.apiKey,
      baseUrl: raw.baseUrl,
      apiProtocol: raw.apiProtocol,
      metadata: raw.metadata,
      isBuiltin: raw.builtin ? 1 : 0,
      isEnabled: raw.isEnabled,
      sortOrder: raw.sortOrder,
      createdAt: raw.createdAt,
      updatedAt: raw.updatedAt
    })
  }

  for (const builtin of BUILTIN_PROVIDERS) {
    if (legacyBuiltinNames.has(builtin.name)) continue
    const seed = buildBuiltinSeedRow(
      builtin,
      BUILTIN_PROVIDERS.findIndex((entry) => entry.name === builtin.name),
      options.now
    )
    if (seenIds.has(seed.id)) {
      throw new ProviderLegacyMigrationConflictError(
        `Provider id conflicts with builtin seed: ${seed.id}`
      )
    }
    seenIds.add(seed.id)
    legacyBuiltinNames.add(seed.name)
    providers.push({
      id: seed.id,
      name: seed.name,
      displayName: seed.displayName,
      apiKey: seed.apiKey,
      baseUrl: seed.baseUrl,
      apiProtocol: seed.apiProtocol,
      metadata: seed.metadata,
      isBuiltin: seed.isBuiltin,
      isEnabled: seed.isEnabled,
      sortOrder: seed.sortOrder,
      createdAt: seed.createdAt,
      updatedAt: seed.updatedAt
    })
  }

  const models: ImportedModelDraft[] = []
  const seenModelIds = new Set<string>()
  const seenProviderModel = new Set<string>()
  rawModels.forEach((raw, index) => {
    const path = `models[${index}]`
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new ProviderLegacyMigrationError(`${path} must be an object`)
    }
    const row = raw as Record<string, unknown>
    const id = requireString(row.id, `${path}.id`, false)
    if (seenModelIds.has(id)) {
      throw new ProviderLegacyMigrationConflictError(`Duplicate provider model id: ${id}`)
    }
    seenModelIds.add(id)
    const providerId = requireString(row.providerId, `${path}.providerId`, false)
    if (!seenIds.has(providerId)) {
      throw new ProviderLegacyMigrationConflictError(
        `Orphan provider model: ${id} references missing provider ${providerId}`
      )
    }
    const modelId = requireString(row.modelId, `${path}.modelId`, false)
    const key = `${providerId}\u0000${modelId}`
    if (seenProviderModel.has(key)) {
      throw new ProviderLegacyMigrationConflictError(
        `Duplicate provider model: ${providerId}/${modelId}`
      )
    }
    seenProviderModel.add(key)
    models.push({
      id,
      providerId,
      modelId,
      isEnabled: optionalFlag(row.isEnabled, `${path}.isEnabled`, 0),
      sortOrder: optionalNumber(row.sortOrder, `${path}.sortOrder`, index),
      capabilities: normalizeCapabilities(row.capabilities, `${path}.capabilities`)
    })
  })

  const byId = new Map(providers.map((provider) => [provider.id, provider]))
  for (const [providerId, rawRecord] of Object.entries(rawOauth)) {
    if (!seenIds.has(providerId) || !byId.has(providerId)) {
      throw new ProviderLegacyMigrationConflictError(
        `Orphan OAuth credential for missing provider: ${providerId}`
      )
    }
    if (typeof rawRecord !== 'string') {
      throw new ProviderLegacyMigrationError(`oauthRecords[${providerId}] must be a JSON string`)
    }
    if (rawRecord === '') continue
    if (!isValidOAuthCredentialJson(rawRecord)) {
      throw new ProviderLegacyMigrationError(
        `oauthRecords[${providerId}] is not a valid OAuth credential`
      )
    }
    byId.get(providerId)!.oauth = rawRecord
  }

  return { providers, models }
}
