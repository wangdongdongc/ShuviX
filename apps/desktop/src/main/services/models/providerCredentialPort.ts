/**
 * Desktop model-layer credential port — delegates every read/write to the shared ProviderService.
 *
 * Reads are synchronous from the shared committed snapshot (live: the next request sees the latest
 * committed credential). Writes return/await the shared service's commit confirmation and reject on
 * stale snapshots, encryption failures or zero-row writes. OAuth JSON / API keys never leave the
 * main process; the renderer-facing `ProviderInfo` carries only `oauthConnected`.
 */
import type { ProviderCredentialPort } from '@shuvix/agent-runtime'
import type { ProviderService as SharedProviderService } from '@shuvix/app-storage'
import { getRegisteredSharedProviderService } from './providerServiceSlot'

export function createProviderCredentialPort(
  service: SharedProviderService = getRegisteredSharedProviderService()
): ProviderCredentialPort {
  return service.credentialPort()
}

export const providerCredentialPort: ProviderCredentialPort = {
  listProviders: () => getRegisteredSharedProviderService().credentialPort().listProviders(),
  listModels: () => getRegisteredSharedProviderService().credentialPort().listModels(),
  readOAuth: (providerRowId) =>
    getRegisteredSharedProviderService().credentialPort().readOAuth(providerRowId),
  saveOAuth: (providerRowId, json) =>
    getRegisteredSharedProviderService().credentialPort().saveOAuth(providerRowId, json),
  clearOAuth: (providerRowId) =>
    getRegisteredSharedProviderService().credentialPort().clearOAuth(providerRowId),
  saveApiKey: (providerRowId, apiKey) =>
    getRegisteredSharedProviderService().credentialPort().saveApiKey(providerRowId, apiKey)
}
