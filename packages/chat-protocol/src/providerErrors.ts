/** Fixed, host-shared safe provider auth error categories (no upstream message/cause/attrs). */
export type ProviderAuthErrorCode = 'auth' | 'oauth'

export class ProviderAuthError extends Error {
  readonly code: ProviderAuthErrorCode

  constructor(code: ProviderAuthErrorCode) {
    super(
      code === 'oauth'
        ? 'Provider OAuth credential refresh failed'
        : 'Provider credential resolution failed'
    )
    this.name = 'ProviderAuthError'
    this.code = code
  }
}

/** Preserve only the fixed auth/oauth category from an arbitrary upstream error object. */
export function toSafeProviderAuthError(error: unknown): ProviderAuthError {
  let code: ProviderAuthErrorCode = 'auth'
  if (error && typeof error === 'object' && 'code' in error) {
    const candidate = (error as { code?: unknown }).code
    if (candidate === 'oauth') code = 'oauth'
  }
  return new ProviderAuthError(code)
}
