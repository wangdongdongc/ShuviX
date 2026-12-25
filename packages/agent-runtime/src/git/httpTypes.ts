/**
 * isomorphic-git `HttpClient` 的最小结构类型（与 isomorphic-git / exec-client 的同名接口结构兼容，
 * 本地声明以避免包之间交叉依赖）。
 */
export interface GitHttpRequestLike {
  url: string
  method?: string
  headers?: Record<string, string>
  body?: AsyncIterableIterator<Uint8Array>
  signal?: unknown
}

export interface GitHttpResponseLike {
  url: string
  method?: string
  headers?: Record<string, string>
  body?: AsyncIterableIterator<Uint8Array>
  statusCode: number
  statusMessage: string
}

export interface GitHttpClientLike {
  request(req: GitHttpRequestLike): Promise<GitHttpResponseLike>
}
