/**
 * 自动脱敏的引擎部分（宿主无关）：检测、占位符、已知值。
 * 设计见 docs/auto-redaction-design.md；检测规则移植自 magpie（yetone/magpie v0.1.1548，MIT）。
 */
export {
  SENSITIVE_CATEGORIES,
  CATEGORIES_SENT_BY_DEFAULT,
  isKeptAsWritten,
  isPersonalCategory,
  type SensitiveCategory
} from './categories'
export { detectSensitive, type Finding } from './detect'
export { createRedactionCrypto, type RedactionCryptoOptions } from './crypto'
export {
  judgeModelRequest,
  judgeDisclosure,
  egressDecisionOf,
  type RedactionVerdict
} from './egressDecision'
export { inspectRedactionTexts, type InspectRedactionTextsOptions } from './inspection'
export { KnownValues, MIN_KNOWN, MIN_WHOLE_WORD, type KnownSpan, type KnownValue } from './known'
export {
  commandQuoteContexts,
  quoteValue,
  type CommandDialect,
  type QuoteContext
} from './commandQuote'
export {
  asWrittenKey,
  PLACEHOLDER_PATTERN,
  PLACEHOLDER_PREFIX,
  categoryOfPlaceholder,
  findPlaceholders,
  makePlaceholder,
  placeholderFor,
  placeholderSpans,
  type PlaceholderHit,
  type PlaceholderSigner
} from './placeholder'
