/**
 * Desktop host facade over the shared `ProviderOAuthCoordinator` (`@shuvix/agent-runtime`).
 *
 * All OAuth product rules (supported built-in slug resolution, single in-flight login per
 * provider, prompt lifecycle/ownership, confirmed OpenAI installation ID persistence,
 * cancellation/timeout/dispose/logout linearization, and secret-free error receipts) live in
 * `ProviderOAuthCoordinator`. Desktop only supplies its model registry, credential port,
 * confirmed settings DAO, and logger.
 */
import {
  ProviderOAuthCoordinator,
  type ProviderOAuthCoordinatorOptions,
  type ProviderOAuthCredentialPort,
  type ProviderOAuthDiagnostic,
  type ProviderOAuthLoginOptions,
  type ProviderOAuthLoginResult,
  type ProviderOAuthModelsPort,
  type ProviderOAuthSettingsPort,
  type ProviderOAuthStatus,
  type ProviderOAuthUiEvent
} from '@shuvix/agent-runtime'
import { getModelRegistry, providerCredentialPort } from './models'
import { settingsDao } from '../dao/settingsDao'
import { createLogger } from '../logger'

const log = createLogger('ProviderOAuth')

export type {
  ProviderOAuthDiagnostic,
  ProviderOAuthLoginOptions,
  ProviderOAuthLoginResult,
  ProviderOAuthStatus,
  ProviderOAuthUiEvent
}

export type ProviderOAuthPromptInput = 'manual_code' | 'text' | 'secret'

const desktopSettingsPort: ProviderOAuthSettingsPort = {
  get: (key) => settingsDao.findByKey(key),
  getOptimistic: (key) => settingsDao.findOptimistic(key),
  set: async (key, value) => {
    await settingsDao.upsert(key, value)
  }
}

function logDiagnostic(diag: ProviderOAuthDiagnostic): void {
  const target = diag.slug ?? diag.providerId ?? 'provider'
  if (diag.code) {
    log.warn(`${target} ${diag.operation} (${diag.code}): ${diag.message}`)
  } else {
    log.info(`${target} ${diag.operation}: ${diag.message}`)
  }
}

export interface DesktopProviderOAuthOptions {
  models?: () => ProviderOAuthModelsPort
  port?: () => ProviderOAuthCredentialPort
  credentialStore?: ProviderOAuthCoordinatorOptions['credentialStore']
  settings?: ProviderOAuthSettingsPort
  loginTimeoutMs?: number
  onDiagnostic?: (diagnostic: ProviderOAuthDiagnostic) => void
}

export class ProviderOAuthService {
  private readonly coordinator: ProviderOAuthCoordinator

  constructor(options: DesktopProviderOAuthOptions = {}) {
    this.coordinator = new ProviderOAuthCoordinator({
      models: options.models ?? (() => getModelRegistry().models),
      port: options.port ?? (() => providerCredentialPort),
      credentialStore: options.credentialStore ?? (() => getModelRegistry().credentialStore),
      settings: options.settings ?? desktopSettingsPort,
      loginTimeoutMs: options.loginTimeoutMs,
      onDiagnostic: options.onDiagnostic ?? logDiagnostic
    })
  }

  supports(providerRowId: string): boolean {
    return this.coordinator.supports(providerRowId)
  }

  status(providerRowId: string): Promise<ProviderOAuthStatus> {
    return this.coordinator.status(providerRowId)
  }

  login(
    providerRowId: string,
    notify: (event: ProviderOAuthUiEvent) => void,
    options?: ProviderOAuthLoginOptions
  ): Promise<ProviderOAuthLoginResult> {
    return this.coordinator.login(providerRowId, notify, options)
  }

  answerPrompt(providerRowId: string, promptId: string, value: string, owner?: string): boolean {
    return this.coordinator.answerPrompt(providerRowId, promptId, value, owner)
  }

  cancelLogin(providerRowId: string, owner?: string): boolean {
    return this.coordinator.cancelLogin(providerRowId, owner)
  }

  cancelForOwner(owner: string): void {
    this.coordinator.cancelForOwner(owner)
  }

  logout(providerRowId: string): Promise<void> {
    return this.coordinator.logout(providerRowId)
  }

  dispose(): void {
    this.coordinator.dispose()
  }
}

export const providerOAuthService = new ProviderOAuthService()
