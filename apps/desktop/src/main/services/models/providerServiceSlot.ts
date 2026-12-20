import type { ProviderService as SharedProviderService } from '@shuvix/app-storage'

/**
 * Lightweight holder so model-layer modules can reach the shared ProviderService without
 * importing providerService.ts (which pulls database/electron initialization) at module load.
 */
let registered: SharedProviderService | undefined

export function registerDesktopSharedProviderService(service: SharedProviderService): void {
  registered = service
}

export function getRegisteredSharedProviderService(): SharedProviderService {
  if (!registered) {
    throw new Error('ProviderService has not been initialized')
  }
  return registered
}
