/**
 * 远程拉取提供商模型列表（宿主无关，纯 fetch + 解析）——桌面与扩展共用同步逻辑。
 * 按协议分派到 OpenAI 兼容 / Google Generative AI 的 /models 端点。
 *
 * Error messages are safe to surface/log: they carry only a category and HTTP status, never
 * upstream response bodies, request URLs (Google puts the key in the query) or auth values.
 */

export type ProviderModelFetchErrorCode =
  | 'http'
  | 'network'
  | 'invalid-response'
  | 'empty'
  | 'unsupported'

export class ProviderModelFetchError extends Error {
  readonly code: ProviderModelFetchErrorCode
  readonly status?: number

  constructor(message: string, options: { code: ProviderModelFetchErrorCode; status?: number }) {
    super(message)
    this.name = 'ProviderModelFetchError'
    this.code = options.code
    if (options.status !== undefined) this.status = options.status
  }
}

export function toSafeProviderModelFetchError(error: unknown): ProviderModelFetchError {
  if (error instanceof ProviderModelFetchError) {
    if (error.code === 'http') {
      const status = typeof error.status === 'number' ? error.status : undefined
      return new ProviderModelFetchError(
        status === undefined
          ? '模型列表拉取失败（HTTP 错误）'
          : `模型列表拉取失败（HTTP ${status}）`,
        status === undefined ? { code: 'http' } : { code: 'http', status }
      )
    }
    switch (error.code) {
      case 'network':
        return new ProviderModelFetchError('模型列表拉取失败（网络错误）', { code: 'network' })
      case 'invalid-response':
        return new ProviderModelFetchError('模型列表拉取失败（响应无效）', {
          code: 'invalid-response'
        })
      case 'empty':
        return new ProviderModelFetchError('模型列表为空', { code: 'empty' })
      case 'unsupported':
        return new ProviderModelFetchError('该协议类型暂不支持自动同步模型', {
          code: 'unsupported'
        })
    }
  }
  return new ProviderModelFetchError('模型列表拉取失败（网络错误）', { code: 'network' })
}

async function readModelIds(
  label: 'OpenAI' | 'Google',
  response: Response,
  extract: (payload: unknown) => string[]
): Promise<string[]> {
  if (!response.ok) {
    throw new ProviderModelFetchError(`${label} 模型拉取失败（HTTP ${response.status}）`, {
      code: 'http',
      status: response.status
    })
  }
  let payload: unknown
  try {
    payload = await response.json()
  } catch {
    throw new ProviderModelFetchError(`${label} 模型列表响应无效`, {
      code: 'invalid-response'
    })
  }
  let modelIds: string[]
  try {
    modelIds = extract(payload)
  } catch {
    throw new ProviderModelFetchError(`${label} 模型列表响应无效`, {
      code: 'invalid-response'
    })
  }
  if (modelIds.length === 0) {
    throw new ProviderModelFetchError(`${label} 返回的模型列表为空`, { code: 'empty' })
  }
  return [...new Set(modelIds)].sort((a, b) => a.localeCompare(b))
}

/** 从 OpenAI 兼容端点拉取模型 id 列表 */
export async function fetchOpenAIModels(apiKey: string, baseUrl?: string): Promise<string[]> {
  const normalizedBaseUrl = (baseUrl?.trim() || 'https://api.openai.com/v1').replace(/\/+$/, '')
  let response: Response
  try {
    response = await fetch(`${normalizedBaseUrl}/models`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${apiKey}` }
    })
  } catch {
    throw new ProviderModelFetchError('OpenAI 模型拉取失败（网络错误）', { code: 'network' })
  }
  return readModelIds('OpenAI', response, (payload) => {
    const data = (payload as { data?: unknown } | null)?.data
    if (!Array.isArray(data)) return []
    return data
      .map((item) => (item as { id?: unknown } | null)?.id)
      .filter((id): id is string => typeof id === 'string')
      .map((id) => id.trim())
      .filter((id) => id.length > 0)
  })
}

/** 从 Google Generative AI 拉取模型 id 列表 */
export async function fetchGoogleModels(apiKey: string, baseUrl?: string): Promise<string[]> {
  let normalizedBaseUrl = (baseUrl?.trim() || 'https://generativelanguage.googleapis.com').replace(
    /\/+$/,
    ''
  )
  if (!normalizedBaseUrl.match(/\/v\d/)) normalizedBaseUrl += '/v1beta'
  const url = `${normalizedBaseUrl}/models?key=${encodeURIComponent(apiKey)}&pageSize=1000`
  let response: Response
  try {
    response = await fetch(url, { method: 'GET' })
  } catch {
    throw new ProviderModelFetchError('Google 模型拉取失败（网络错误）', { code: 'network' })
  }
  return readModelIds('Google', response, (payload) => {
    const models = (payload as { models?: unknown } | null)?.models
    if (!Array.isArray(models)) return []
    return models
      .map((item) => (item as { name?: unknown } | null)?.name)
      .filter((name): name is string => typeof name === 'string')
      .map((name) => name.replace(/^models\//, '').trim())
      .filter((id) => id.length > 0)
  })
}

/** 按协议分派拉取模型列表 */
export async function fetchProviderModels(params: {
  apiProtocol: string
  apiKey: string
  baseUrl?: string
}): Promise<string[]> {
  const { apiProtocol, apiKey, baseUrl } = params
  if (apiProtocol === 'openai-completions' || apiProtocol === 'openai-responses') {
    return fetchOpenAIModels(apiKey, baseUrl)
  }
  if (apiProtocol === 'google-generative-ai') {
    return fetchGoogleModels(apiKey, baseUrl)
  }
  throw new ProviderModelFetchError('该协议类型暂不支持自动同步模型', { code: 'unsupported' })
}
