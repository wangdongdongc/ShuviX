/**
 * 知识库 v2（OKF）—— 宿主无关的核心：编解码、概念文件与笔记读法、bundle 内路径算术、
 * 一致性校验、`knowledge` 工具。设计见 docs/okf-knowledge-design.md。
 *
 * **一个绑定实体一个 bundle**：本模块里凡是「路径」都是 **bundle 相对**的，谁是哪个 bundle
 * 由宿主回答。跨 bundle 的引用走 `shuvix://` URI，不走路径。
 *
 * **读宽写严**：库里任何 md 都是一条笔记（readKnowledgeNote），缺元数据的用户笔记照常列出、检索。
 * **库目录只有管理员知道**（2026-11-08）：别的 agent 经 `knowledge` 按库名 + 条目名检索、盘点、读，要记的
 * 内容经 `submit` 交给管理员（内置 `knowledge-writer`），由它用文件工具决定怎么组织；它动过的合规条目由宿主
 * 记一笔机器确认（review.ts）。写钩子照旧回执诊断、给 OKF 条目盖 `generated`，变更管线按 bundle 提交 git。
 *
 * **没有注入面**：把条目自动喂进系统提示词的机制（原 `<knowledge>` 围栏与 agent md 键
 * `shuvix-knowledge`）已整体撤除 —— 怎么注入还没想清楚，留待重新设计。
 * 宿主（桌面 services/knowledge/）负责根目录、扫描、git、盖章接线与 bundle 解析。
 */
export {
  parseOkfText,
  serializeOkfFrontmatter,
  buildOkfConceptDocument,
  extractConceptLinks,
  deriveTrustTier,
  isStaleAfter,
  type OkfSplit,
  type ConceptLink,
  type TrustTier
} from './okfCodec'
export {
  parseConceptText,
  isOkfConceptText,
  buildConceptText,
  normalizeVerified,
  normalizeSources,
  normalizeKnowledgeType,
  isOkfStatus,
  trustTierOf,
  currentTrustTierOf,
  isVerificationCurrent,
  isStale,
  titleFromPath,
  readKnowledgeNote,
  firstHeading,
  headingsOf,
  type BodyHeading,
  type KnowledgeNote,
  type KnowledgeConcept,
  type KnowledgeSource,
  type KnowledgeStamp,
  type ConceptBuildInput
} from './conceptFile'
export { normalizeBundlePath, escapesBundle, slugify, dedupeFileName } from './bundlePaths'
export {
  validateConceptText,
  validateKnowledgeText,
  validateBundleFiles,
  isProjectionText,
  isProjectionFile,
  resolveLinkTarget,
  isReservedFile,
  type KnowledgeDiagnostic,
  type BundleFile,
  type BundleValidation
} from './validate'
export {
  KnowledgeTool,
  createKnowledgeTool,
  KnowledgeParamsSchema,
  KNOWLEDGE_TOOL_NAME,
  KNOWLEDGE_DESCRIPTION,
  KNOWLEDGE_MIGRATE_MAX_ENTRIES,
  type KnowledgeAction,
  type KnowledgeToolParams,
  type KnowledgeToolDeps,
  type KnowledgeBaseInfo,
  type KnowledgeBundleTarget,
  type KnowledgeBundleScan,
  type KnowledgeSearchHit,
  type KnowledgeAdminRun,
  type KnowledgeAdminEnqueue,
  type KnowledgeAdminJob,
  type KnowledgeAdminJobDone,
  type KnowledgeAdminFinishInput,
  type KnowledgeAdminTicket,
  type KnowledgeToolResult,
  type KnowledgeProjectBaseAccess
} from './knowledgeTool'
export {
  KNOWLEDGE_WRITER_PROFILE_NAME,
  KNOWLEDGE_ADMIN_CONTRACT,
  KNOWLEDGE_MIGRATION_CONTRACT,
  KNOWLEDGE_ORGANIZE_CONTRACT,
  KNOWLEDGE_LIBRARIAN_CONTRACT,
  KNOWLEDGE_ENTRY_CHANGES,
  KNOWLEDGE_CROWDED_FOLDER,
  buildKnowledgeAdminPrompt,
  crowdedFolders,
  readKnowledgeAdminResult,
  stampKnowledgeReview,
  type KnowledgeSubmission,
  type KnowledgeCrowdedFolder,
  type KnowledgeMigratedEntry,
  type KnowledgeAdminOutcome,
  type KnowledgeEntryChange,
  type KnowledgeEntryChangeRecord,
  type KnowledgeFolderDescription
} from './review'
export { toKnowledgeEntry, toKnowledgeEntryFromNote } from './entryView'
export {
  createKnowledgePaths,
  resolveKnowledgeNoteTarget,
  resolveKnowledgeNoteAbsPath,
  posixJoin,
  botBundleId,
  projectBundleId,
  userBundleId,
  builtinBundleId,
  isBotBundle,
  isUserBundle,
  isBuiltinBundle,
  isValidLibraryName,
  PROJECTS_CONTAINER,
  USER_CONTAINER,
  BOTS_CONTAINER,
  BUILTIN_CONTAINER,
  type KnowledgeCarrierProjectId,
  type ResolvedKnowledgeNoteTarget,
  type KnowledgePaths,
  type KnowledgePathsOptions
} from './core/paths'
export {
  createSessionKnowledgeResolver,
  type SessionKnowledgeResolver,
  type SessionKnowledgeResolverDeps,
  type SessionKnowledgeCatalog,
  type KnowledgeBaseOption,
  type SessionBundleTarget
} from './core/sessionResolve'
export type { BundleScanResult } from './core/scanner'
export type { KnowledgeChange } from './core/changesPipeline'
export type { KnowledgeChangeOp, KnowledgeCommitEvent } from './core/repoCommits'
export { createKnowledgeCore, type KnowledgeCore, type KnowledgeCoreDeps } from './core/core'
export { KnowledgeAgentManager, type KnowledgeAgentManagerDeps } from './librarianManager'
export { knowledgeAclDerivedEntries } from './core/aclDerived'
export {
  knowledgeNameError,
  newBaseNameError,
  parseCreateDirId,
  pickNewEntryFileName,
  buildManualEntryText,
  dedupeDirEntryName,
  HUMAN_CREATE_ACTOR,
  type KnowledgeCreateResult
} from './core/createOps'
export {
  renderKnowledgeGuide,
  withoutKnowledgeOutline,
  type KnowledgeGuideBase
} from './knowledgeGuide'
export {
  KNOWLEDGE_FOLDER_DESCRIPTION_MAX,
  KNOWLEDGE_OUTLINE_MAX_LINES,
  buildKnowledgeOutline,
  cleanIndexLine,
  collectFolderDescriptions,
  foldersWithNotes,
  indexPathOf,
  readFolderDescriptions,
  renderBundleIndexes,
  undescribedFolders,
  type KnowledgeOutline,
  type KnowledgeOutlineEntry,
  type KnowledgeOutlineFolder
} from './bundleIndex'
export {
  installLibrarianRemoteSync,
  buildLibrarianRemoteStatusNote,
  pushLibrarianRemoteOnce,
  type LibrarianRemoteSyncPorts,
  type LibrarianRemoteSessionResolver
} from './remoteSync'
