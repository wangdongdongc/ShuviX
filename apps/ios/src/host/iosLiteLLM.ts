import litellmRaw from '../../../desktop/resources/litellm-models.json?raw'
import { LiteLLMResolver } from '@shuvix/app-storage'

let resolver: LiteLLMResolver | null = null

/**
 * Real bundled LiteLLM model data wired into the iOS provider service. The resource is parsed
 * once (same JSON as desktop's bundled fallback); hosts do not receive an always-empty resolver.
 */
export function getIosLiteLLMResolver(): LiteLLMResolver {
  if (!resolver) {
    const next = new LiteLLMResolver()
    next.loadRaw(litellmRaw)
    resolver = next
  }
  return resolver
}
