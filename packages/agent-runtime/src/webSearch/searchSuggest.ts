/**
 * 跨端共享的地址栏 OpenSearch 搜索建议查询器（无 Cookie、带 LRU 缓存与超时保护）。
 */
import {
  parseSearchSuggestions,
  searchEngineOf,
  searchSuggestAllowed,
  searchSuggestEnabled,
  searchSuggestUrl
} from '@shuvix/chat-protocol/browserSearchEngines'

const TIMEOUT_MS = 2000
const CACHE_SIZE = 50

export interface BrowserSearchSuggestOptions {
  isEnabled: () => boolean
  fetch?: (url: string, init: RequestInit) => Promise<Response>
  onInfo?: (message: string) => void
}

function charsetOf(res: Response): string {
  const m = /charset=([^;]+)/i.exec(res.headers.get('content-type') ?? '')
  return m ? m[1].trim().replace(/^"|"$/g, '') : 'utf-8'
}

function decodeBody(buf: ArrayBuffer, charset: string): string {
  try {
    return new TextDecoder(charset).decode(buf)
  } catch {
    return new TextDecoder('utf-8').decode(buf)
  }
}

export interface BrowserSearchSuggestService {
  suggest(input: string, engineValue: string): Promise<string[]>
  clearCache(): void
}

export function createBrowserSearchSuggestService(
  options: BrowserSearchSuggestOptions
): BrowserSearchSuggestService {
  const cache = new Map<string, string[]>()
  const fetchImpl = options.fetch ?? ((url, init) => fetch(url, init))

  return {
    async suggest(input: string, engineValue: string): Promise<string[]> {
      if (!options.isEnabled()) return []
      const query = input.trim()
      if (!searchSuggestAllowed(query)) return []
      const engine = searchEngineOf(engineValue)
      const key = `${engine}\u0000${query}`
      const hit = cache.get(key)
      if (hit) {
        cache.delete(key)
        cache.set(key, hit)
        return [...hit]
      }
      try {
        const res = await fetchImpl(searchSuggestUrl(query, engine), {
          credentials: 'omit',
          signal: AbortSignal.timeout(TIMEOUT_MS),
          headers: { Accept: 'application/json, text/javascript, */*' }
        })
        if (!res.ok) return []
        const text = decodeBody(await res.arrayBuffer(), charsetOf(res))
        const suggestions = parseSearchSuggestions(JSON.parse(text), query)
        cache.set(key, [...suggestions])
        if (cache.size > CACHE_SIZE) cache.delete(cache.keys().next().value as string)
        return suggestions
      } catch (err) {
        options.onInfo?.(
          `search suggestions from ${engine} failed: ${err instanceof Error ? err.message : String(err)}`
        )
        return []
      }
    },
    clearCache(): void {
      cache.clear()
    }
  }
}

export { searchSuggestEnabled }
