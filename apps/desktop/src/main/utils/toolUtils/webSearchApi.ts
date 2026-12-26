/**
 * 桌面兼容 re-export：单一真源位于 `@shuvix/agent-runtime`（`host/webSearchCore.ts`）。
 */
export {
  WebSearchApiError,
  buildApiSearchRequest,
  missingKeyError,
  networkError,
  parseApiSearchResponse,
  withoutKey,
  type ApiSearchRequest,
  type ApiSearchResult
} from '@shuvix/agent-runtime'
