export const DEFAULT_CONTEXT_WINDOW = 128000
export const DEFAULT_MAX_TOKENS = 16384

export function isTokenCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

/** Missing limits are optional. Equal limits are valid for explicit user overrides. */
export function tokenLimitError(
  input: unknown,
  output: unknown
): 'invalid' | 'exceeds' | undefined {
  if ((input != null && !isTokenCount(input)) || (output != null && !isTokenCount(output))) {
    return 'invalid'
  }
  if (isTokenCount(output) && output > (isTokenCount(input) ? input : DEFAULT_CONTEXT_WINDOW)) {
    return 'exceeds'
  }
  return undefined
}
