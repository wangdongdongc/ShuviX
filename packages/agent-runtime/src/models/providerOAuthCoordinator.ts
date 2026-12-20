/**
 * Shared OAuth subscription sign-in coordinator for desktop and iOS hosts.
 *
 * The coordinator owns product rules that used to be duplicated between the desktop
 * `providerOAuthService` and the iOS host bridge: supported built-in provider resolution,
 * per-provider single interactive sign-in, prompt ownership/cleanup, installation ID,
 * cancellation/timeout/dispose/logout linearization, and fixed secret-free public errors.
 *
 * The OAuth protocols and token refresh stay in pi-ai; persistence uses the production
 * credential store / 1A ProviderService credential port. Hosts keep only true platform
 * seams: flow registration + network scope, system browser opening, manual input/prompt
 * delivery, initiating-client lifecycle, and settings storage.
 */
import type {
  AuthEvent,
  AuthInteraction,
  AuthPrompt,
  Credential,
  Models
} from '@earendil-works/pi-ai'
import { parseOAuthCredentialJson, piProviderIdOf } from '@shuvix/chat-protocol/providerIdentity'
import type { CoordinatedCredentialStore } from './credentialStore'
import type { ProviderCredentialPort, ProviderRow } from './port'

export const PROVIDER_OAUTH_DEVICE_ID_KEY = 'provider.oauthDeviceId'
export const DEFAULT_PROVIDER_OAUTH_SLUGS = ['xai', 'kimi-coding', 'openai'] as const
const DEFAULT_OAUTH_SLUG_SET: ReadonlySet<string> = new Set(DEFAULT_PROVIDER_OAUTH_SLUGS)
const DEFAULT_LOGIN_TIMEOUT_MS = 15 * 60 * 1000
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export type ProviderOAuthPromptInput = 'manual_code' | 'text' | 'secret'

/** Wire/UI event shape consumed by the shared provider settings UI on both hosts. */
export type ProviderOAuthUiEvent =
  | {
      providerId: string
      kind: 'device_code'
      userCode: string
      verificationUri: string
      expiresInSeconds?: number
    }
  | { providerId: string; kind: 'auth_url'; url: string }
  | {
      providerId: string
      kind: 'prompt'
      promptId: string
      input: ProviderOAuthPromptInput
      message: string
      placeholder?: string
    }
  | { providerId: string; kind: 'prompt_closed'; promptId: string }
  | { providerId: string; kind: 'message'; message: string }
  | { providerId: string; kind: 'finished' }

export interface ProviderOAuthStatus {
  supported: boolean
  slug?: string
  connected: boolean
  expiresAt: number | null
  pending: boolean
}

export type ProviderOAuthErrorCode =
  | 'unsupported'
  | 'busy'
  | 'logout-in-progress'
  | 'validation'
  | 'cancelled'
  | 'timeout'
  | 'network'
  | 'http'
  | 'persistence'
  | 'failed'
  | 'disposed'

export interface ProviderOAuthLoginResult {
  success: boolean
  error?: string
  cancelled?: boolean
  code?: ProviderOAuthErrorCode
}

export interface ProviderOAuthDiagnostic {
  operation:
    | 'oauth-login'
    | 'oauth-logout'
    | 'oauth-status'
    | 'oauth-device-id'
    | 'oauth-external-open'
  providerId?: string
  slug?: string
  code?: ProviderOAuthErrorCode
  message: string
}

export interface ProviderOAuthSettingsPort {
  /** Confirmed value only (SettingsStore.get / desktop settingsDao.findByKey). */
  get(key: string): string | undefined
  getOptimistic(key: string): string | undefined
  set(key: string, value: string): Promise<void>
}

/**
 * Models view used by the coordinator. Real pi-ai `Models` provides `getProvider` and the
 * credential store; narrow fakes may only implement login/logout/checkAuth.
 */
export type ProviderOAuthModelsPort = Pick<Models, 'getProvider' | 'checkAuth'>

export type ProviderOAuthCredentialPort = Pick<
  ProviderCredentialPort,
  'listProviders' | 'readOAuth' | 'clearOAuth'
>

export interface ProviderOAuthCoordinatorOptions {
  /** Lazy model registry view so a host can build the registry after the coordinator. */
  models: () => ProviderOAuthModelsPort
  /** 1A shared provider credential port (list/read/clear OAuth). */
  port: () => ProviderOAuthCredentialPort
  /** Explicit shared seam from ModelRegistry (`registry.credentialStore`). Required. */
  credentialStore: () => CoordinatedCredentialStore
  /** Host setting store (desktop settingsDao / iOS SettingsStore). */
  settings: ProviderOAuthSettingsPort
  /**
   * Platform-supported subset of the official built-in flows. Unknown slugs are ignored:
   * product support can only be narrowed by a host, never expanded to non-whitelisted providers.
   */
  supportedSlugs?: readonly string[]
  /** Platform default browser opener (per-login option can override for initiating-client gating). */
  openExternal?: (url: string) => void | Promise<unknown>
  /** Safe diagnostics callback: receives only fixed messages/categories, never raw flow errors. */
  onDiagnostic?: (event: ProviderOAuthDiagnostic) => void
  /** Interactive login timeout; defaults to 15 minutes. 0 disables the timer. */
  loginTimeoutMs?: number
}

export interface ProviderOAuthLoginOptions {
  /** Override browser opening for this initiating client (desktop checks window kind/alive). */
  openExternal?: (url: string) => void | Promise<unknown>
  /** Initiating client identity used to scope prompt answers / cancellation. */
  owner?: string
}

/** Fixed, user-safe message for a coordinator error category. */
export function providerOAuthSafeMessage(code: ProviderOAuthErrorCode): string {
  switch (code) {
    case 'unsupported':
      return 'This provider does not support subscription sign-in.'
    case 'busy':
      return 'A sign-in is already in progress for this provider.'
    case 'logout-in-progress':
      return 'Sign-out is in progress for this provider.'
    case 'validation':
      return 'Sign-in could not be completed with the current input.'
    case 'cancelled':
      return 'Sign-in was cancelled.'
    case 'timeout':
      return 'Sign-in timed out.'
    case 'network':
      return 'Sign-in failed due to a network error.'
    case 'http':
      return 'Sign-in was rejected by the provider.'
    case 'persistence':
      return 'The OAuth credential could not be saved.'
    case 'disposed':
      return 'Sign-in is unavailable.'
    default:
      return 'Sign-in failed.'
  }
}

/**
 * Safe error raised by coordinator-owned failures. The constructor never accepts a free-form
 * message: only coordinator-created trusted local errors (private brand below) may carry a
 * specific fixed local validation message.
 */
export class ProviderOAuthError extends Error {
  readonly code: ProviderOAuthErrorCode

  constructor(code: ProviderOAuthErrorCode, _ignored?: string) {
    super(providerOAuthSafeMessage(code))
    this.name = 'ProviderOAuthError'
    this.code = code
  }
}

const TRUSTED_OAUTH_MESSAGE = Symbol('shuvix.trustedOAuthMessage')

type TrustedOAuthError = ProviderOAuthError & { [TRUSTED_OAUTH_MESSAGE]?: string }

function localOAuthError(code: ProviderOAuthErrorCode, message: string): ProviderOAuthError {
  const error = new ProviderOAuthError(code)
  error.message = message
  Object.defineProperty(error, TRUSTED_OAUTH_MESSAGE, {
    value: message,
    enumerable: false,
    configurable: false
  })
  return error
}

function trustedOAuthMessage(error: ProviderOAuthError): string | undefined {
  const message = (error as TrustedOAuthError)[TRUSTED_OAUTH_MESSAGE]
  return typeof message === 'string' && message.length > 0 ? message : undefined
}

interface PendingPrompt {
  id: string
  resolve: (value: string) => void
  close: (reason: Error) => void
  detach: () => void
}

type LoginPhase = 'flow' | 'write'

interface ActiveLogin {
  providerId: string
  slug: string
  owner?: string
  controller: AbortController
  notify: (event: ProviderOAuthUiEvent) => void
  openExternal?: (url: string) => void | Promise<unknown>
  pendingPrompt?: PendingPrompt
  finishEmitted: boolean
  phase: LoginPhase
  validationError?: ProviderOAuthError
  abortReason?: 'cancelled' | 'timeout'
  cancelRequested?: boolean
  deviceId?: string
  timer?: ReturnType<typeof setTimeout>
  onControllerAbort?: () => void
  done: Promise<void>
  resolveDone: () => void
}

interface OAuthFlowLike {
  login(
    interaction: AuthInteraction,
    options?: { getDeviceId?: () => string; agentName?: string }
  ): Promise<unknown>
}

function createUuid(): string {
  const c = globalThis.crypto
  if (c && typeof c.randomUUID === 'function') return c.randomUUID()
  if (c && typeof c.getRandomValues === 'function') {
    const bytes = new Uint8Array(16)
    c.getRandomValues(bytes)
    bytes[6] = (bytes[6]! & 0x0f) | 0x40
    bytes[8] = (bytes[8]! & 0x3f) | 0x80
    const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
  }
  throw new ProviderOAuthError('failed', 'Secure random generation is unavailable.')
}

function httpUrl(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  try {
    const parsed = new URL(value)
    return parsed.protocol === 'https:' || parsed.protocol === 'http:' ? value : undefined
  } catch {
    return undefined
  }
}

function normalizedOAuthCredential(value: unknown): Credential | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  try {
    const parsed = parseOAuthCredentialJson(JSON.stringify(value))
    return parsed ? (parsed as unknown as Credential) : undefined
  } catch {
    return undefined
  }
}

function abortReason(signal: AbortSignal): unknown {
  return signal.reason !== undefined ? signal.reason : new Error('Operation aborted')
}

/** Race a flow promise against the flow-phase signal; the abandoned promise stays observed. */
function raceFlowWithAbort<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    void operation.catch(() => {})
    return Promise.reject(abortReason(signal))
  }
  return new Promise<T>((resolve, reject) => {
    let settled = false
    const cleanup = (): void => {
      signal.removeEventListener('abort', onAbort)
    }
    const onAbort = (): void => {
      if (settled) return
      settled = true
      cleanup()
      void operation.catch(() => {})
      reject(abortReason(signal))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    void operation.then(
      (value) => {
        if (settled) return
        settled = true
        cleanup()
        resolve(value)
      },
      (error: unknown) => {
        if (settled) return
        settled = true
        cleanup()
        reject(error)
      }
    )
    if (signal.aborted) onAbort()
  })
}

async function awaitWithAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    void promise.catch(() => {})
    return Promise.reject(abortReason(signal))
  }
  return await new Promise<T>((resolve, reject) => {
    let settled = false
    const cleanup = (): void => {
      signal.removeEventListener('abort', onAbort)
    }
    const onAbort = (): void => {
      if (settled) return
      settled = true
      cleanup()
      void promise.catch(() => {})
      reject(abortReason(signal))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    void promise.then(
      (value) => {
        if (settled) return
        settled = true
        cleanup()
        resolve(value)
      },
      (error: unknown) => {
        if (settled) return
        settled = true
        cleanup()
        reject(error)
      }
    )
    if (signal.aborted) onAbort()
  })
}

interface DeviceIdState {
  cached?: string
  write?: { id: string; promise: Promise<boolean> }
}

const deviceIdStates = new WeakMap<object, DeviceIdState>()

export class ProviderOAuthCoordinator {
  private readonly supportedSlugs: ReadonlySet<string>
  private readonly loginTimeoutMs: number
  private readonly activeLogins = new Map<string, ActiveLogin>()
  private readonly logoutChains = new Map<string, Promise<void>>()
  private disposed = false

  constructor(private readonly options: ProviderOAuthCoordinatorOptions) {
    const requested = options.supportedSlugs ?? DEFAULT_PROVIDER_OAUTH_SLUGS
    this.supportedSlugs = new Set(
      requested
        .map((slug) => slug.trim().toLowerCase())
        .filter((slug) => DEFAULT_OAUTH_SLUG_SET.has(slug))
    )
    this.loginTimeoutMs = options.loginTimeoutMs ?? DEFAULT_LOGIN_TIMEOUT_MS
  }

  private diagnose(event: ProviderOAuthDiagnostic): void {
    try {
      this.options.onDiagnostic?.(event)
    } catch {
      // Diagnostics must never break sign-in or cleanup.
    }
  }

  private findRow(providerRowId: string): ProviderRow | undefined {
    if (typeof providerRowId !== 'string' || !providerRowId) return undefined
    try {
      return this.options
        .port()
        .listProviders()
        .find((row) => row.id === providerRowId)
    } catch {
      this.diagnose({
        operation: 'oauth-status',
        code: 'failed',
        message: 'Unable to read provider rows.'
      })
      return undefined
    }
  }

  private resolveSupported(providerRowId: string): { row: ProviderRow; slug: string } | undefined {
    const row = this.findRow(providerRowId)
    if (!row || !row.isBuiltin) return undefined
    const slug = piProviderIdOf(row)?.toLowerCase()
    if (!slug || !this.supportedSlugs.has(slug)) return undefined
    return { row, slug }
  }

  supports(providerRowId: string): boolean {
    return this.resolveSupported(providerRowId) !== undefined
  }

  async status(providerRowId: string): Promise<ProviderOAuthStatus> {
    const resolved = this.resolveSupported(providerRowId)
    if (!resolved) {
      return { supported: false, connected: false, expiresAt: null, pending: false }
    }
    const { row, slug } = resolved
    let connected = false
    try {
      connected = (await this.options.models().checkAuth(slug))?.type === 'oauth'
    } catch {
      connected = false
      this.diagnose({
        operation: 'oauth-status',
        providerId: row.id,
        slug,
        code: 'failed',
        message: 'Unable to read OAuth status.'
      })
    }
    let expiresAt: number | null = null
    if (connected) {
      try {
        expiresAt = parseOAuthCredentialJson(this.options.port().readOAuth(row.id))?.expires ?? null
      } catch {
        expiresAt = null
      }
    }
    return {
      supported: true,
      slug,
      connected,
      expiresAt,
      pending: this.activeLogins.has(slug)
    }
  }

  private emit(
    active: ActiveLogin,
    event: ProviderOAuthUiEvent,
    options: { allowAborted?: boolean } = {}
  ): void {
    if (active.finishEmitted) return
    if (!options.allowAborted && active.controller.signal.aborted) return
    try {
      active.notify(event)
    } catch {
      // A broken UI listener must not break flow cleanup or persistence.
    }
  }

  private openConsentUrl(active: ActiveLogin, url: string): void {
    if (active.finishEmitted || active.controller.signal.aborted) return
    const opener = active.openExternal ?? this.options.openExternal
    if (!opener) return
    try {
      const result = opener(url)
      if (result && typeof (result as PromiseLike<unknown>).then === 'function') {
        void Promise.resolve(result).catch(() => {
          this.diagnose({
            operation: 'oauth-external-open',
            providerId: active.providerId,
            slug: active.slug,
            code: 'failed',
            message: 'Unable to open the sign-in page in the system browser.'
          })
        })
      }
    } catch {
      this.diagnose({
        operation: 'oauth-external-open',
        providerId: active.providerId,
        slug: active.slug,
        code: 'failed',
        message: 'Unable to open the sign-in page in the system browser.'
      })
    }
  }

  private failValidation(active: ActiveLogin, message: string): void {
    active.validationError = localOAuthError('validation', message)
    if (!active.controller.signal.aborted) {
      active.abortReason = 'cancelled'
      active.controller.abort()
    }
  }

  private onAuthEvent(active: ActiveLogin, event: AuthEvent): void {
    if (active.finishEmitted || active.controller.signal.aborted || active.phase !== 'flow') {
      return
    }
    switch (event.type) {
      case 'device_code': {
        const verificationUri = httpUrl(event.verificationUri)
        if (!verificationUri) {
          this.failValidation(active, 'The provider returned an unsupported verification link.')
          return
        }
        this.emit(active, {
          providerId: active.providerId,
          kind: 'device_code',
          userCode: event.userCode,
          verificationUri,
          ...(event.expiresInSeconds !== undefined
            ? { expiresInSeconds: event.expiresInSeconds }
            : {})
        })
        if (
          active.finishEmitted ||
          active.controller.signal.aborted ||
          active.validationError ||
          active.phase !== 'flow'
        ) {
          return
        }
        this.openConsentUrl(active, verificationUri)
        return
      }
      case 'auth_url': {
        const url = httpUrl(event.url)
        if (!url) {
          this.failValidation(active, 'The provider returned an unsupported sign-in link.')
          return
        }
        this.emit(active, { providerId: active.providerId, kind: 'auth_url', url })
        if (
          active.finishEmitted ||
          active.controller.signal.aborted ||
          active.validationError ||
          active.phase !== 'flow'
        ) {
          return
        }
        this.openConsentUrl(active, url)
        return
      }
      case 'info':
      case 'progress': {
        if (typeof event.message === 'string' && event.message.length > 0) {
          this.emit(active, {
            providerId: active.providerId,
            kind: 'message',
            message: event.message
          })
        }
      }
    }
  }

  private closePendingPrompt(active: ActiveLogin, reason: Error): void {
    const pending = active.pendingPrompt
    if (!pending) return
    pending.close(reason)
  }

  private openPrompt(active: ActiveLogin, prompt: AuthPrompt): Promise<string> {
    if (active.finishEmitted || active.controller.signal.aborted || active.phase !== 'flow') {
      return Promise.reject(new Error('Login cancelled'))
    }
    if (prompt.type === 'select') {
      return Promise.reject(
        localOAuthError('validation', 'This sign-in flow requested an unsupported prompt.')
      )
    }
    if (prompt.signal?.aborted) return Promise.reject(new Error('Prompt cancelled'))

    const previous = active.pendingPrompt
    if (previous) previous.close(new Error('Sign-in prompt was replaced'))

    const promptPromise = new Promise<string>((resolve, reject) => {
      const promptId = createUuid()
      let settled = false
      const pending: PendingPrompt = {
        id: promptId,
        resolve: (value) => {
          if (settled) return
          settled = true
          if (active.pendingPrompt?.id === promptId) active.pendingPrompt = undefined
          pending.detach()
          this.emit(
            active,
            { providerId: active.providerId, kind: 'prompt_closed', promptId },
            { allowAborted: true }
          )
          resolve(value)
        },
        close: (reason) => {
          if (settled) return
          settled = true
          if (active.pendingPrompt?.id === promptId) active.pendingPrompt = undefined
          pending.detach()
          this.emit(
            active,
            { providerId: active.providerId, kind: 'prompt_closed', promptId },
            { allowAborted: true }
          )
          reject(reason)
        },
        detach: () => {
          prompt.signal?.removeEventListener('abort', onAbort)
        }
      }
      const onAbort = (): void => {
        pending.close(new Error('Prompt cancelled'))
      }
      active.pendingPrompt = pending
      prompt.signal?.addEventListener('abort', onAbort, { once: true })
      this.emit(active, {
        providerId: active.providerId,
        kind: 'prompt',
        promptId,
        input: prompt.type,
        message: prompt.message,
        ...(prompt.placeholder ? { placeholder: prompt.placeholder } : {})
      })
    })
    void promptPromise.catch(() => {})
    return promptPromise
  }

  private clearTimer(active: ActiveLogin): void {
    if (active.timer !== undefined) {
      clearTimeout(active.timer)
      active.timer = undefined
    }
  }

  private finishLogin(active: ActiveLogin): void {
    if (active.finishEmitted) return
    this.clearTimer(active)
    if (active.onControllerAbort) {
      active.controller.signal.removeEventListener('abort', active.onControllerAbort)
      active.onControllerAbort = undefined
    }
    this.closePendingPrompt(active, new Error('Login finished'))
    this.emit(active, { providerId: active.providerId, kind: 'finished' }, { allowAborted: true })
    active.finishEmitted = true
    if (this.activeLogins.get(active.slug) === active) this.activeLogins.delete(active.slug)
    active.resolveDone()
  }

  private failureResult(code: ProviderOAuthErrorCode): ProviderOAuthLoginResult {
    return { success: false, error: providerOAuthSafeMessage(code), code }
  }

  private abortFailure(active: ActiveLogin): ProviderOAuthLoginResult {
    if (active.validationError) return this.trustedFailure(active.validationError)
    if (active.abortReason === 'timeout') {
      return { ...this.failureResult('timeout') }
    }
    return {
      success: false,
      error: providerOAuthSafeMessage('cancelled'),
      cancelled: true,
      code: 'cancelled'
    }
  }

  private trustedFailure(error: ProviderOAuthError): ProviderOAuthLoginResult {
    const trusted = trustedOAuthMessage(error)
    const code = error.code
    return {
      success: false,
      error: trusted ?? providerOAuthSafeMessage(code),
      code
    }
  }

  /** Classification for errors raised before write admission (flow phase). */
  private flowFailure(active: ActiveLogin, error: unknown): ProviderOAuthLoginResult {
    if (active.validationError) return this.trustedFailure(active.validationError)
    if (active.abortReason === 'timeout' || active.controller.signal.aborted) {
      return this.abortFailure(active)
    }
    if (error instanceof ProviderOAuthError) {
      const trusted = trustedOAuthMessage(error)
      if (trusted) return this.trustedFailure(error)
      // An untrusted flow error may not invent a free-form message. Only a fixed validation
      // category may pass through; persistence/cancellation cannot originate in flow phase.
      const code: ProviderOAuthErrorCode =
        error.code === 'validation' || error.code === 'network' || error.code === 'http'
          ? error.code
          : 'http'
      return this.failureResult(code)
    }
    if (error instanceof TypeError) return this.failureResult('network')
    // Includes upstream flow-thrown ModelsError('auth', { cause }) — flow errors are never
    // classified as persistence by inspecting their type/message/cause.
    return this.failureResult('http')
  }

  private deviceState(): DeviceIdState {
    const settings = this.options.settings as unknown as object
    let state = deviceIdStates.get(settings)
    if (!state) {
      state = {}
      deviceIdStates.set(settings, state)
    }
    return state
  }

  private readConfirmedDeviceId(): string | undefined {
    const value = this.options.settings.get(PROVIDER_OAUTH_DEVICE_ID_KEY)
    return typeof value === 'string' && value.length > 0 ? value : undefined
  }

  private persistDeviceId(id: string): Promise<boolean> {
    const state = this.deviceState()
    if (state.write?.id === id) return state.write.promise
    const promise: Promise<boolean> = Promise.resolve()
      .then(() => this.options.settings.set(PROVIDER_OAUTH_DEVICE_ID_KEY, id))
      .then(
        () => {
          if (state.write?.promise === promise) state.write = undefined
          return true
        },
        () => {
          if (state.write?.promise === promise) state.write = undefined
          this.diagnose({
            operation: 'oauth-device-id',
            code: 'persistence',
            message: 'Unable to persist the OAuth installation ID.'
          })
          return false
        }
      )
    state.write = { id, promise }
    return promise
  }

  /** Best-effort synchronous installation ID for flows that call getDeviceId (xAI/Kimi etc). */
  private deviceId(): string {
    const state = this.deviceState()
    let stored: string | undefined
    try {
      stored = this.readConfirmedDeviceId()
    } catch {
      stored = undefined
    }
    if (stored) {
      state.cached = stored
      return stored
    }
    const id = state.cached ?? createUuid()
    state.cached = id
    void this.persistDeviceId(id)
    return id
  }

  /** Pin the ID chosen for one login attempt; later reads during the same flow use it. */
  private deviceIdForAttempt(active: ActiveLogin): string {
    if (active.deviceId !== undefined) return active.deviceId
    const id = this.deviceId()
    active.deviceId = id
    return id
  }

  /**
   * Official OpenAI plan-usage login needs the installation ID persisted before its first
   * network request. Gate on the confirmed setting value, wait for the same candidate's real
   * write-back, and hand the confirmed value to the flow.
   */
  private async ensureOpenAiDeviceId(
    active: ActiveLogin
  ): Promise<ProviderOAuthLoginResult | undefined> {
    const state = this.deviceState()
    let stored: string | undefined
    try {
      stored = this.readConfirmedDeviceId()
    } catch {
      return this.failureResult('persistence')
    }
    if (stored) {
      state.cached = stored
      if (!UUID_RE.test(stored)) {
        return this.trustedFailure(
          localOAuthError(
            'validation',
            'Sign in with ChatGPT requires a device ID (UUID) for this installation.'
          )
        )
      }
      active.deviceId = stored
      return undefined
    }
    const id = state.cached ?? createUuid()
    state.cached = id
    let ok: boolean
    try {
      ok = await awaitWithAbort(this.persistDeviceId(id), active.controller.signal)
    } catch {
      if (active.abortReason === 'timeout' || active.controller.signal.aborted) {
        return this.abortFailure(active)
      }
      return this.failureResult('persistence')
    }
    if (active.abortReason === 'timeout' || active.controller.signal.aborted) {
      return this.abortFailure(active)
    }
    if (!ok) return this.failureResult('persistence')
    let confirmed: string | undefined
    try {
      confirmed = this.readConfirmedDeviceId()
    } catch {
      return this.failureResult('persistence')
    }
    if (!confirmed) return this.failureResult('persistence')
    state.cached = confirmed
    if (!UUID_RE.test(confirmed)) {
      return this.trustedFailure(
        localOAuthError(
          'validation',
          'Sign in with ChatGPT requires a device ID (UUID) for this installation.'
        )
      )
    }
    active.deviceId = confirmed
    return undefined
  }

  private resolveSeam(slug: string):
    | {
        flow: OAuthFlowLike
        store: CoordinatedCredentialStore
      }
    | undefined {
    let store: CoordinatedCredentialStore
    try {
      store = this.options.credentialStore()
    } catch {
      return undefined
    }
    if (
      !store ||
      typeof store.modifyCoordinated !== 'function' ||
      typeof store.delete !== 'function'
    ) {
      return undefined
    }
    let flow: unknown
    try {
      const provider = this.options.models().getProvider(slug)
      flow = provider?.auth?.oauth
    } catch {
      flow = undefined
    }
    if (!flow || typeof (flow as { login?: unknown }).login !== 'function') return undefined
    return { flow: flow as OAuthFlowLike, store }
  }

  private async loginWithDirectFlow(
    active: ActiveLogin,
    slug: string,
    flow: OAuthFlowLike,
    store: CoordinatedCredentialStore
  ): Promise<ProviderOAuthLoginResult> {
    if (active.controller.signal.aborted) return this.abortFailure(active)
    const interaction: AuthInteraction = {
      signal: active.controller.signal,
      notify: (event: AuthEvent) => this.onAuthEvent(active, event),
      prompt: (prompt: AuthPrompt) => this.openPrompt(active, prompt)
    }
    let rawCredential: unknown
    try {
      rawCredential = await raceFlowWithAbort(
        flow.login(interaction, {
          getDeviceId: () => this.deviceIdForAttempt(active),
          agentName: 'ShuviX'
        }),
        active.controller.signal
      )
    } catch (error) {
      return this.flowFailure(active, error)
    }
    if (active.validationError) return this.trustedFailure(active.validationError)
    if (active.abortReason === 'timeout' || active.controller.signal.aborted) {
      return this.abortFailure(active)
    }
    const credential = normalizedOAuthCredential(rawCredential)
    if (!credential) {
      return this.trustedFailure(
        localOAuthError('validation', 'The provider returned an invalid sign-in credential.')
      )
    }

    let admitted = false
    try {
      await store.modifyCoordinated(slug, async () => credential, {
        signal: active.controller.signal,
        onAdmitted: () => {
          admitted = true
          active.phase = 'write'
          this.clearTimer(active)
          this.closePendingPrompt(active, new Error('Login finished'))
        }
      })
      return { success: true }
    } catch {
      if (admitted || active.phase === 'write') {
        // Once the credential write is admitted, its real outcome is authoritative; a later
        // cancel/timeout/dispose cannot turn a failed persistence into a cancellation or a
        // committed write into a false failure.
        return this.failureResult('persistence')
      }
      if (active.validationError) return this.trustedFailure(active.validationError)
      if (active.controller.signal.aborted) return this.abortFailure(active)
      return this.failureResult('persistence')
    }
  }

  async login(
    providerRowId: string,
    notify: (event: ProviderOAuthUiEvent) => void,
    options: ProviderOAuthLoginOptions = {}
  ): Promise<ProviderOAuthLoginResult> {
    if (this.disposed) {
      return this.failureResult('disposed')
    }
    const resolved = this.resolveSupported(providerRowId)
    if (!resolved) {
      this.diagnose({
        operation: 'oauth-login',
        code: 'unsupported',
        message: providerOAuthSafeMessage('unsupported')
      })
      return this.failureResult('unsupported')
    }
    const { row, slug } = resolved
    if (this.activeLogins.has(slug)) {
      return this.failureResult('busy')
    }
    if (this.logoutChains.has(`provider:${slug}`)) {
      return this.failureResult('logout-in-progress')
    }
    const seam = this.resolveSeam(slug)
    if (!seam) {
      this.diagnose({
        operation: 'oauth-login',
        providerId: row.id,
        slug,
        code: 'failed',
        message: providerOAuthSafeMessage('failed')
      })
      return this.failureResult('failed')
    }

    const controller = new AbortController()
    let resolveDone!: () => void
    const done = new Promise<void>((resolve) => {
      resolveDone = resolve
    })
    const active: ActiveLogin = {
      providerId: row.id,
      slug,
      owner: options.owner,
      controller,
      notify,
      openExternal: options.openExternal,
      finishEmitted: false,
      phase: 'flow',
      done,
      resolveDone
    }
    this.activeLogins.set(slug, active)
    active.onControllerAbort = () => {
      if (active.phase === 'flow') {
        this.closePendingPrompt(active, new Error('Login cancelled'))
      }
    }
    controller.signal.addEventListener('abort', active.onControllerAbort, { once: true })
    if (Number.isFinite(this.loginTimeoutMs) && this.loginTimeoutMs > 0) {
      active.timer = setTimeout(() => {
        if (active.finishEmitted || active.phase === 'write' || active.controller.signal.aborted) {
          return
        }
        active.abortReason = 'timeout'
        active.controller.abort()
      }, this.loginTimeoutMs)
      const maybeTimer = active.timer as unknown as { unref?: () => void }
      maybeTimer.unref?.()
    }

    let result: ProviderOAuthLoginResult
    try {
      const gated = slug === 'openai' ? await this.ensureOpenAiDeviceId(active) : undefined
      if (gated) {
        result = gated
      } else {
        result = await this.loginWithDirectFlow(active, slug, seam.flow, seam.store)
      }
    } catch {
      result = this.failureResult('failed')
    } finally {
      this.finishLogin(active)
    }
    const safeCode = result.code
    this.diagnose({
      operation: 'oauth-login',
      providerId: row.id,
      slug,
      ...(safeCode ? { code: safeCode } : {}),
      message: result.success
        ? 'OAuth sign-in completed.'
        : providerOAuthSafeMessage(safeCode ?? 'failed')
    })
    return result
  }

  private matchingActiveLogin(
    providerRowId: string,
    owner?: string
  ): { active: ActiveLogin; slug: string } | undefined {
    const resolved = this.resolveSupported(providerRowId)
    if (!resolved) return undefined
    const active = this.activeLogins.get(resolved.slug)
    if (!active || active.finishEmitted) return undefined
    if (owner !== active.owner) return undefined
    return { active, slug: resolved.slug }
  }

  answerPrompt(providerRowId: string, promptId: string, value: string, owner?: string): boolean {
    if (typeof promptId !== 'string' || typeof value !== 'string') return false
    const matched = this.matchingActiveLogin(providerRowId, owner)
    const pending = matched?.active.pendingPrompt
    if (!pending || pending.id !== promptId) return false
    pending.resolve(value)
    return true
  }

  cancelLogin(providerRowId: string, owner?: string): boolean {
    const matched = this.matchingActiveLogin(providerRowId, owner)
    if (!matched) return false
    const { active } = matched
    if (active.phase === 'write') {
      active.cancelRequested = true
      return true
    }
    if (!active.controller.signal.aborted) {
      active.abortReason = 'cancelled'
      active.controller.abort()
    }
    return true
  }

  /** Cancel all interactive logins owned by one initiating client (window/WebView gone). */
  cancelForOwner(owner: string): void {
    for (const active of [...this.activeLogins.values()]) {
      if (active.owner !== owner) continue
      if (active.phase === 'write') {
        active.cancelRequested = true
        continue
      }
      if (!active.controller.signal.aborted) {
        active.abortReason = 'cancelled'
        active.controller.abort()
      }
      this.closePendingPrompt(active, new Error('Login cancelled'))
    }
  }

  async logout(providerRowId: string): Promise<void> {
    if (this.disposed) {
      throw new ProviderOAuthError('disposed')
    }
    const row = this.findRow(providerRowId)
    if (!row) {
      throw localOAuthError('validation', 'Provider not found.')
    }
    let store: CoordinatedCredentialStore
    try {
      store = this.options.credentialStore()
    } catch {
      throw new ProviderOAuthError('failed')
    }
    if (!store || typeof store.delete !== 'function') {
      throw new ProviderOAuthError('failed')
    }
    const slug = row.isBuiltin ? piProviderIdOf(row)?.toLowerCase() : undefined
    const credentialId = slug ?? row.id
    const chainKey = slug ? `provider:${slug}` : `row:${row.id}`
    const previous = this.logoutChains.get(chainKey) ?? Promise.resolve()
    const task = previous
      .catch(() => undefined)
      .then(async () => {
        if (slug) {
          const active = this.activeLogins.get(slug)
          if (active && !active.finishEmitted) {
            if (active.phase !== 'write') {
              if (!active.controller.signal.aborted) {
                active.abortReason = 'cancelled'
                active.controller.abort()
              }
            } else {
              active.cancelRequested = true
            }
            await active.done.catch(() => undefined)
          }
        }
        try {
          await store.delete(credentialId)
        } catch {
          this.diagnose({
            operation: 'oauth-logout',
            providerId: row.id,
            slug,
            code: 'persistence',
            message: 'The OAuth credential could not be removed.'
          })
          throw new ProviderOAuthError('persistence')
        }
        this.diagnose({
          operation: 'oauth-logout',
          providerId: row.id,
          slug,
          message: 'OAuth sign-out completed.'
        })
      })
    this.logoutChains.set(chainKey, task)
    try {
      await task
    } finally {
      if (this.logoutChains.get(chainKey) === task) this.logoutChains.delete(chainKey)
    }
  }

  /** Cancel pending flow-phase logins/prompts (host teardown or WebView reload). */
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    for (const active of [...this.activeLogins.values()]) {
      if (active.phase === 'write') {
        active.cancelRequested = true
        continue
      }
      if (!active.controller.signal.aborted) {
        active.abortReason = 'cancelled'
        active.controller.abort()
      }
      this.closePendingPrompt(active, new Error('Login cancelled'))
      this.clearTimer(active)
    }
  }
}
