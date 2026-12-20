/**
 * iOS-safe OAuth flow registration for `@earendil-works/pi-ai`.
 *
 * `@earendil-works/pi-ai/bun-oauth` statically imports every flow including `openai-chatgpt`
 * (which requires `node:http` and `node:crypto`). On iOS WKWebView we selectively register
 * only the official browser-compatible device-code flows (`xai` and `kimi-coding`) so no
 * protocol logic is forked or copied, and OpenAI is honestly reported as unsupported until
 * an official mobile/native callback flow exists.
 */
import { registerBundledOAuthFlowLoaders } from '../../../../node_modules/@earendil-works/pi-ai/dist/auth/oauth/load.js'
import { xaiOAuth } from '../../../../node_modules/@earendil-works/pi-ai/dist/auth/oauth/xai.js'
import { kimiCodingOAuth } from '../../../../node_modules/@earendil-works/pi-ai/dist/auth/oauth/kimi-coding.js'

export const IOS_SUPPORTED_OAUTH_SLUGS = ['xai', 'kimi-coding'] as const

let registered = false

function ensureAbortSignalHelpers(): void {
  const ctor = AbortSignal as unknown as {
    timeout?: (ms: number) => AbortSignal
    any?: (signals: Iterable<AbortSignal>) => AbortSignal
  }
  if (typeof ctor.timeout !== 'function') {
    ctor.timeout = (ms: number): AbortSignal => {
      const controller = new AbortController()
      const timer = setTimeout(() => {
        const err = new Error('The operation timed out.')
        err.name = 'TimeoutError'
        controller.abort(err)
      }, ms)
      const maybeTimer = timer as unknown as { unref?: () => void }
      maybeTimer.unref?.()
      return controller.signal
    }
  }
  if (typeof ctor.any !== 'function') {
    ctor.any = (signals: Iterable<AbortSignal>): AbortSignal => {
      const controller = new AbortController()
      const list = Array.from(signals)
      for (const sig of list) {
        if (sig.aborted) {
          controller.abort(sig.reason)
          return controller.signal
        }
      }
      const onAbort = (event: Event): void => {
        const target = event.target as AbortSignal | null
        controller.abort(target?.reason)
        for (const sig of list) {
          sig.removeEventListener('abort', onAbort)
        }
      }
      for (const sig of list) {
        sig.addEventListener('abort', onAbort, { once: true })
      }
      return controller.signal
    }
  }
}

export function ensureIosOAuthFlowsRegistered(): void {
  if (registered) return
  registered = true
  ensureAbortSignalHelpers()
  const unsupported = (name: string) => () => {
    throw new Error(`OAuth flow "${name}" is not supported on iOS`)
  }
  registerBundledOAuthFlowLoaders({
    anthropic: unsupported('anthropic'),
    openaiCodex: unsupported('openai-codex'),
    openaiChatGPT: unsupported('openai'),
    githubCopilot: unsupported('github-copilot'),
    openrouter: unsupported('openrouter'),
    kimiCoding: () => kimiCodingOAuth,
    meta: unsupported('meta'),
    xai: () => xaiOAuth,
    radius: unsupported('radius')
  })
}
