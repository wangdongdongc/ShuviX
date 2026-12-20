import { installMasterKeyProtector, type MasterKeyProtector } from '../utils/crypto'

export interface InitializeDesktopProvidersOptions {
  service?: { initialize(): Promise<void> }
  protector?: MasterKeyProtector
}

/**
 * Production startup constraint: install the system key protector before ProviderService decrypts
 * v1/v2 credentials into its committed snapshot. Extracted so the real order is testable without
 * touching the user's keychain.
 */
export async function initializeDesktopProviders(
  options: InitializeDesktopProvidersOptions = {}
): Promise<void> {
  const protector =
    options.protector ?? (await import('../utils/keyProtector')).safeStorageProtector
  installMasterKeyProtector(protector)
  if (options.service) {
    await options.service.initialize()
    return
  }
  const { providerService } = await import('./providerService')
  await providerService.initialize()
}
