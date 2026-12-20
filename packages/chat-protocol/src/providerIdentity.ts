/** Shared provider identity and stored-OAuth parsing rules used by the model layer and storage. */

export interface ProviderIdentityRow {
  id: string
  name: string
  displayName?: string
  isBuiltin: boolean
}

/** pi provider id of a row: builtin slug (case-insensitive name), custom row id. */
export function piProviderIdOf(
  row: Pick<ProviderIdentityRow, 'id' | 'name' | 'isBuiltin'>
): string | undefined {
  if (!row.isBuiltin) return row.id
  const slug = (row.name ?? '').trim().toLowerCase()
  return slug || undefined
}

/** A builtin row answering to the slug wins over a custom row whose id happens to equal it. */
export function rowForProviderId<T extends Pick<ProviderIdentityRow, 'id' | 'name' | 'isBuiltin'>>(
  rows: readonly T[],
  providerId: string
): T | undefined {
  return (
    rows.find((row) => row.isBuiltin && piProviderIdOf(row) === providerId) ??
    rows.find((row) => !row.isBuiltin && row.id === providerId)
  )
}

/** User-facing label of a custom row (display name, else name). */
export function customProviderLabel(
  row: Pick<ProviderIdentityRow, 'name' | 'displayName'>
): string {
  return row.displayName?.trim() || row.name?.trim() || 'custom provider'
}

export interface ParsedOAuthCredentialRecord {
  type: 'oauth'
  access: string
  refresh: string
  expires: number
  [key: string]: unknown
}

/**
 * Stored OAuth JSON -> credential. Requires non-empty access/refresh; missing/invalid expires
 * reads as 0; records without a type predate pi 1.0 and still read as OAuth; every extra field
 * is preserved. Unreadable/corrupt records read as undefined ("not logged in").
 */
export function parseOAuthCredentialJson(
  json: string | undefined
): ParsedOAuthCredentialRecord | undefined {
  if (!json) return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(json)
  } catch {
    return undefined
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined
  const record = parsed as Record<string, unknown>
  if (record.type !== undefined && record.type !== 'oauth') return undefined
  const { access, refresh, expires } = record
  if (typeof access !== 'string' || !access || typeof refresh !== 'string' || !refresh) {
    return undefined
  }
  return {
    ...record,
    type: 'oauth',
    access,
    refresh,
    expires: typeof expires === 'number' && Number.isFinite(expires) ? expires : 0
  }
}
