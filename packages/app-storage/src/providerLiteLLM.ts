import type { ModelCapabilities } from '@shuvix/chat-protocol/types/provider'
import type { ProviderCapabilityResolver } from './providerCatalogCore'

export interface LiteLLMModelEntry {
  litellm_provider?: string
  mode?: string
  max_input_tokens?: number
  max_output_tokens?: number
  max_tokens?: number
  supports_vision?: boolean
  supports_function_calling?: boolean
  supports_reasoning?: boolean
  supports_audio_input?: boolean
  supports_audio_output?: boolean
  supports_pdf_input?: boolean
  supported_output_modalities?: string[]
}

const BASE_URL_SLUG_MAP: Record<string, string> = {
  'api.openai.com': 'openai',
  'api.anthropic.com': 'anthropic',
  'generativelanguage.googleapis.com': 'gemini',
  'api.deepseek.com': 'deepseek',
  'api.groq.com': 'groq',
  'api.mistral.ai': 'mistral',
  'api.together.xyz': 'together_ai',
  'api.fireworks.ai': 'fireworks_ai',
  'api.perplexity.ai': 'perplexity',
  'api.cohere.ai': 'cohere',
  'dashscope.aliyuncs.com': 'aliyun',
  'open.bigmodel.cn': 'zhipu',
  'api.moonshot.cn': 'moonshot',
  'api.minimax.chat': 'minimax',
  'api.siliconflow.cn': 'siliconflow',
  'ark.cn-beijing.volces.com': 'volcengine',
  'api.lingyiwanwu.com': 'yi'
}

export function inferLiteLLMSlugFromBaseUrl(baseUrl: string): string | null {
  try {
    const hostname = new URL(baseUrl).hostname
    if (BASE_URL_SLUG_MAP[hostname]) return BASE_URL_SLUG_MAP[hostname]
    for (const [domain, slug] of Object.entries(BASE_URL_SLUG_MAP)) {
      if (hostname.includes(domain.split('.')[0])) return slug
    }
  } catch {
    // Invalid URL: no inference.
  }
  return null
}

export function liteLLMEntryCapabilities(entry: LiteLLMModelEntry): ModelCapabilities {
  const caps: ModelCapabilities = {}
  if (entry.supports_vision != null) caps.vision = entry.supports_vision
  if (entry.supports_function_calling != null)
    caps.functionCalling = entry.supports_function_calling
  if (entry.supports_reasoning != null) caps.reasoning = entry.supports_reasoning
  if (entry.supports_audio_input != null) caps.audioInput = entry.supports_audio_input
  if (entry.supports_audio_output != null) caps.audioOutput = entry.supports_audio_output
  if (entry.supports_pdf_input != null) caps.pdfInput = entry.supports_pdf_input
  if (entry.supported_output_modalities?.includes('image')) caps.imageOutput = true
  if (entry.max_input_tokens != null) caps.maxInputTokens = entry.max_input_tokens
  if (entry.max_output_tokens != null) {
    caps.maxOutputTokens = entry.max_output_tokens
  } else if (entry.max_tokens != null) {
    caps.maxOutputTokens = entry.max_tokens
  }
  return caps
}

/** Shared LiteLLM matching/fill rules. Hosts own fetching, cache paths and bundled fallback. */
export class LiteLLMResolver implements ProviderCapabilityResolver {
  private data = new Map<string, LiteLLMModelEntry>()
  private modelIdIndex = new Map<string, LiteLLMModelEntry>()
  private ready = false

  isReady(): boolean {
    return this.ready
  }

  get size(): number {
    return this.data.size
  }

  loadRaw(raw: string): void {
    const json = JSON.parse(raw) as Record<string, LiteLLMModelEntry>
    const data = new Map<string, LiteLLMModelEntry>()
    const index = new Map<string, LiteLLMModelEntry>()
    for (const [key, entry] of Object.entries(json)) {
      if (key === 'sample_spec') continue
      if (entry.mode !== 'chat') continue
      data.set(key, entry)
      const slashIdx = key.indexOf('/')
      const bareModelId = slashIdx >= 0 ? key.slice(slashIdx + 1) : key
      if (!index.has(bareModelId)) index.set(bareModelId, entry)
    }
    this.data = data
    this.modelIdIndex = index
    this.ready = true
  }

  markReady(ready = true): void {
    this.ready = ready
  }

  /**
   * Four-level lookup: direct modelId -> provider slug prefix -> baseUrl inferred slug ->
   * reverse bare-modelId index.
   */
  getModelCapabilities(
    modelId: string,
    providerSlug?: string,
    baseUrl?: string
  ): ModelCapabilities | null {
    const normalizedSlug = providerSlug?.trim().toLowerCase()
    let entry = this.data.get(modelId)
    if (!entry && normalizedSlug) entry = this.data.get(`${normalizedSlug}/${modelId}`)
    if (!entry && baseUrl) {
      const inferred = inferLiteLLMSlugFromBaseUrl(baseUrl)
      if (inferred && inferred !== normalizedSlug) entry = this.data.get(`${inferred}/${modelId}`)
    }
    if (!entry) entry = this.modelIdIndex.get(modelId)
    return entry ? liteLLMEntryCapabilities(entry) : null
  }
}
