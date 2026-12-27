/**
 * 桌面兼容 re-export：单一真源位于 `@shuvix/agent-runtime`（`webSearch/searchResults.ts`）。
 */
export {
  cleanResults,
  formatPageTextFallback,
  formatResults,
  isOpaqueRedirect,
  isVerificationPage,
  PAGE_TEXT_FALLBACK_CHARS,
  SEARCH_PAGE_SCRIPT,
  SEARCH_PAGE_TEXT_SCRIPT,
  unwrapResultUrl,
  type SearchEngineId,
  type SearchPageState,
  type SearchResult
} from '@shuvix/agent-runtime'
