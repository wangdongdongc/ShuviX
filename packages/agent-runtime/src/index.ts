/**
 * @shuvix/agent-runtime —— 宿主无关的 Agent 编排核心。
 *
 * 基于 @earendil-works/pi-durable + pi-ai（pi 1.0）：会话状态与运行时交给 pi-durable，
 * 本包负责 agent 档案 / 工具 / 安全 / 提示词这些 ShuviX 自己的东西，并通过注入接口
 * （event sink / env / 存储 / 网络）脱离 Node/Electron。桌面端与 Chrome 扩展共享同一套编排逻辑。
 *
 * 新会话跑在 pi-durable 上（`durable/`）；切换前的旧格式（harness-v3）会话只读，由 `legacy/` 里冻结的
 * 投影显示。
 */
export * from './types'
// 会话运行时生命周期簿记（Map + 懒创建 + 失效/销毁）—— 桌面/扩展共享，构造与清理经注入
export {
  SessionManager,
  type SessionManagerDeps,
  type SessionDisposeReason
} from './sessionManager'
// ── models：provider 行 → pi-ai Models（目录 / DB 凭据库 / 网络装饰器 / 注册表） ──
export {
  buildProviders,
  buildProviderEntries,
  piProviderIdOf,
  type BuildProvidersInput,
  type BuiltProvider
} from './models/catalog'
export { createDbCredentialStore, type CoordinatedCredentialStore } from './models/credentialStore'
export { createAesGcmStringCodec, type StringSecretCodec } from './models/providerSecretCodec'
export {
  withNetwork,
  DEFAULT_REQUEST_TIMEOUT_MS,
  type WithNetworkOptions
} from './models/networkModels'
export {
  createModelRegistry,
  type ModelRegistry,
  type ModelRegistryOptions,
  type ModelRef
} from './models/modelRegistry'
export type { ProviderCredentialPort, ProviderRow, ProviderModelRow } from './models/port'
export { rowForProviderId } from './models/port'
export {
  ProviderOAuthCoordinator,
  ProviderOAuthError,
  PROVIDER_OAUTH_DEVICE_ID_KEY,
  DEFAULT_PROVIDER_OAUTH_SLUGS,
  providerOAuthSafeMessage,
  type ProviderOAuthCoordinatorOptions,
  type ProviderOAuthLoginOptions,
  type ProviderOAuthLoginResult,
  type ProviderOAuthStatus,
  type ProviderOAuthUiEvent,
  type ProviderOAuthPromptInput,
  type ProviderOAuthErrorCode,
  type ProviderOAuthDiagnostic,
  type ProviderOAuthSettingsPort,
  type ProviderOAuthModelsPort,
  type ProviderOAuthCredentialPort
} from './models/providerOAuthCoordinator'
export {
  resolveLockModel,
  type LockModel,
  type LockModelRefusalKind,
  type LockModelResolution,
  type ModelSelection
} from './models/lockModel'
export { isAssistantMessage, isUserMessage, isToolResultMessage } from './messageGuards'
// 工具结果的界面文字化（实时广播与重开会话同一份）
export { toolResultText } from './toolResultText'
export {
  McpManager,
  LAZY_CONNECT_TIMEOUT_MS,
  STDERR_TAIL_CHARS,
  type ExecMcpClientPort,
  type ExecMcpServerSpec,
  type McpStore,
  type McpStderrSource,
  type McpCallMeta,
  type McpManagerOptions,
  type McpTransportOptions,
  type McpToolMeta,
  type McpToolDeclaration,
  type McpToolRegistration,
  type McpRegistrationOptions,
  type McpDiscoveredTool,
  type McpConnectResult
} from './mcpManager'
export {
  BuiltinMcpRegistry,
  builtinCallOwnerOf,
  type BuiltinMcpScope,
  type BuiltinMcpFactory
} from './builtinMcpRegistry'
export type { McpInvocationFacts } from './security/types'
export {
  createAskTool,
  AskParamsSchema,
  ASK_DESCRIPTION,
  PARENT_ANSWERED,
  type AskTool,
  type CreateAskToolOptions
} from './askTool'
export {
  createSuggestTool,
  SuggestParamsSchema,
  SuggestParamsWithImagesSchema,
  SUGGEST_DESCRIPTION,
  SUGGEST_DESCRIPTION_WITH_IMAGES,
  type CreateSuggestToolOptions,
  type SuggestImagePresenter,
  type SuggestTool
} from './suggestTool'
// update_plan：任务列表（进度显示；只给会话的根 agent，见 durable/agentSpec.ts）
export {
  createTaskListTool,
  TaskListParamsSchema,
  TASK_LIST_DESCRIPTION,
  type CreateTaskListToolOptions,
  type TaskListReader,
  type TaskListTool
} from './taskListTool'
// 工具定义枚举共享机制（各端自举内置工具 → 设置页只读展示）
export { toBuiltinToolDefinitions, type ToolDefinitionEntry } from './tools/toolDefinitions'
// 文件工具共享内核（端口注入 File API；桌面 Node fs / 扩展 FSA）
export type { FileSystemPort, FileStat, DirEntry, FileGuards, WriteAskHook } from './fileTools/port'
export {
  formatReadTextWindow,
  readTextContent,
  readDirContent,
  type FormatReadTextWindowInput,
  type ReadTextParams,
  type ReadTextContentOptions
} from './fileTools/read'
export { applyWrite, MAX_WRITE_DIFF_OLD_BYTES, type WriteParams } from './fileTools/write'
export { applyEdit, type EditParams } from './fileTools/edit'
export { buildTree } from './fileTools/ls'
export {
  previewFile,
  classifyPreviewFile,
  isPreviewable,
  type PreviewClass,
  type PreviewFileOptions,
  extOfPath,
  PREVIEW_TEXT_MAX_BYTES,
  PREVIEW_MARKDOWN_MAX_BYTES,
  PREVIEW_IMAGE_MAX_BYTES,
  PREVIEW_OFFICE_MAX_BYTES,
  PREVIEW_EBOOK_MAX_BYTES
} from './fileTools/preview'
export { parseImagePixelSize, type ImagePixelSize } from './fileTools/imageSize'
// CDP 浏览器自动化共享内核（注入 CdpTransport；桌面 webContents.debugger / 扩展 chrome.debugger）
export type { CdpTransport } from './cdp/transport'
export { CdpController, type AXNode } from './cdp/controller'
// 浏览器自动化：后端契约 + per-tab CDP 管理（两端的后端各自实现，工具面在内置 MCP server）
export {
  PDF_PAGE_SIZES,
  PDF_SCALE_RANGE,
  type BrowserBackend,
  type BrowserCaps,
  type BrowserOpOutput,
  type NavKind,
  type PdfPageSize,
  type ScrollDirection
} from './browser/backend'
// 跨端共享 SSH 内置 MCP 核心（两端各自注入 SshBackend 传输适配）
export {
  clampSshTimeout,
  formatSshHostLine,
  resolveSshHopChain,
  SSH_DEFAULT_TIMEOUT_SEC,
  SSH_MAX_JUMP_DEPTH,
  SSH_MAX_LISTED_HOSTS,
  SSH_MAX_TIMEOUT_SEC,
  unsafeRemotePathReason,
  type SshBackend,
  type SshCredentialLookupRecord,
  type SshDisconnectOutcome,
  type SshExecResult,
  type SshHopConfig,
  type SshHostEntry,
  type SshHostSource,
  type SshTransferOutcome
} from './ssh/backend'
export { createSharedSshMcpServer, type CreateSharedSshMcpServerOptions } from './ssh/mcpServer'
export {
  createSharedWebSearchMcpServer,
  WEB_SEARCH_MCP_SERVER_NAME,
  WEB_SEARCH_MCP_SERVER_ID,
  WEB_SEARCH_DEFAULT_RESULTS,
  WEB_SEARCH_MAX_RESULTS,
  type CreateSharedWebSearchMcpServerOptions,
  type RemoteWebSearchMcpClient,
  type RemoteWebSearchMcpClientFactory,
  type WebSearchUrlGateContext
} from './webSearch/mcpServer'
export {
  BROWSER_SEARCH_MAX_RESULTS,
  createBrowserSearchRunner,
  SearchNeedsHumanCheck,
  type BrowserSearchHost,
  type BrowserSearchOptions,
  type BrowserSearchOutcome,
  type BrowserSearchRunner
} from './webSearch/browserSearch'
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
} from './webSearch/searchResults'
export {
  createExecSshBackend,
  testExecSshConnection,
  toExecSshHops,
  validateSshHopCredentials,
  type CreateExecSshBackendOptions,
  type ExecSshClientPort,
  type ExecSshHopParams,
  type ExecSshSafeHostRecord,
  type ExecSshStore
} from './ssh/execSshBackend'
// 内置能力服务器 browser（逐动作的 MCP 工具，两端共用）
export {
  connectBrowserMcpServer,
  createBrowserMcpServerFactory,
  createBrowserTabQueue,
  BROWSER_MCP_SERVER_NAME,
  type BrowserTabQueue,
  type BrowserMcpGates,
  type BrowserGateContext,
  type BrowserSiteGateContext,
  type BrowserMcpServerOptions,
  type BrowserToolCall,
  type BrowserToolCallOutcome
} from './browser/mcpServer'
export { browserSiteOf } from './browser/site'
export {
  browserToolsForCaps,
  type BrowserMcpTool,
  type BrowserToolName,
  type BrowserToolAnnotations
} from './browser/mcpTools'
export {
  createDomBrowserBackend,
  createTabShortIdMap,
  MOBILE_BROWSER_CAPS,
  type DomBrowserBackendOptions,
  type TabShortIdMap,
  type WebViewHost,
  type WebViewTabInfo
} from './browser/domBackend'
export {
  DOM_SNAPSHOT_SCRIPT,
  DOM_TELEMETRY_INIT_SCRIPT,
  domClickScript,
  domElementRectScript,
  domFillScript,
  domHoverScript,
  domPressKeyScript,
  domReadConsoleScript,
  domReadNetworkScript,
  domScrollScript,
  domTypeScript,
  domWaitForTextScript,
  type DomActionOutcome,
  type DomSnapshotPayload
} from './browser/domOps'
export {
  BrowserHistoryService,
  type BrowserHistoryGroupRowPort,
  type BrowserHistoryServiceOptions,
  type BrowserHistoryStorePort
} from './browser/historyService'
export {
  SHUVIX_BROWSER_CONTRACT_VERSION,
  SHUVIX_BROWSER_PLUGIN_NAME,
  type NativeBrowserEventMap,
  type NativeBrowserNavEvent,
  type NativeBrowserPluginListenerHandle,
  type NativeBrowserSiteDataRecord,
  type NativeBrowserTabRecord,
  type NativeBrowserTabsChangedEvent,
  type NativeBrowserTitleEvent,
  type NativeBrowserUserAgentMode,
  type ShuviXBrowserPluginApi
} from './browser/mobilePluginContract'
export {
  MobileBrowserHost,
  type MobileBrowserHostOptions,
  type MobileBrowserTabRow,
  type MobileSiteSummary
} from './browser/mobileBrowserHost'
export {
  createBrowserSearchSuggestService,
  type BrowserSearchSuggestOptions,
  type BrowserSearchSuggestService
} from './webSearch/searchSuggest'
export {
  CdpAttachManager,
  TabCdpSession,
  PAGE_CRASHED_MESSAGE,
  type CdpTabTransport,
  type CdpTabTransportFactory,
  type TabCdpState,
  type CaptureState,
  type SessionEndReason,
  type NetworkEntry,
  type ConsoleEntry,
  type RawEventEntry
} from './browser/attachManager'
export * as browserCdpOps from './browser/cdpOps'
export { type CdpSpill } from './browser/cdpOps'
export { blockedCdpReason, resolveUidMacros } from './browser/cdpPolicy'
export { KEY_DEFS, dispatchKey, type CdpSend } from './browser/keyboard'
export {
  EXTRACT_PAGE_EXPR,
  htmlToMarkdown,
  formatReadPage,
  MAX_PAGE_MARKDOWN_CHARS,
  type ExtractedPage
} from './browser/readPage'
// 统一 git 工具（multiplex）：操作目录 + 注入环境 + isomorphic-git 单后端
export {
  GIT_ACTIONS,
  GIT_OPS,
  type GitAction,
  type GitAskReason,
  type GitOpSpec,
  type GitOpParams,
  type GitParamKey
} from './git/ops'
export type {
  GitEnv,
  GitAuthor,
  GitCache,
  GitFsClient,
  GitFsPromises,
  GitFsStat,
  GitOpOutput
} from './git/env'
export {
  createGitTool,
  buildGitParamsSchema,
  buildGitToolDescription,
  GIT_TOOL_NAME,
  type GitTool,
  type CreateGitToolOptions
} from './git/tool'
export { remoteOp, fetchOp, mergeOp, pushOp, cloneOp, resolveRemoteUrl } from './git/remoteOps'
export { withGitDirLock } from './git/dirMutex'
export { createCredentialHttpClient, basicAuthHeader } from './git/credentialHttpClient'
export type { GitHttpClientLike, GitHttpRequestLike, GitHttpResponseLike } from './git/httpTypes'
export { buildGitHelp, GIT_HELP_TOPICS, type GitHelpTopic } from './git/help'
export { resolveAuthor, AUTHOR_MISSING_MESSAGE } from './git/author'
// 单 op 直用入口 —— 宿主自身的自动提交（如 widget 目录自举）复用同一套实现，不经工具壳，
// 因而也不经路径询问：调用方必须自己确保目标目录是它有权写的
export {
  initOp,
  addOp,
  commitOp,
  statusOp,
  unstageOp,
  readCommitChanges,
  writeBlobText,
  readBlobText,
  hashBlobText,
  type CommitChanges
} from './git/gitOps'
// 工具输出后处理共享内核（截断 + 经注入 SpillSink 落盘）
export {
  processToolOutput,
  spilledDiagnostic,
  spillLocatorOf,
  truncationDiagnostic,
  type SpillSink,
  type TruncateStrategy,
  type ProcessToolOutputOptions,
  type ProcessToolOutputResult
} from './toolOutput/spill'
// durable 工具输出包装器的内核（落盘口注入；宿主在上面叠自己的门）
export {
  wrapDurableOutput,
  type SpillMode,
  type WrapDurableOutputOptions,
  type OutputStrategyAware
} from './toolOutput/wrapDurableOutput'
// 智能体安全模块 —— 统一评估函数（allow/ask/deny）+ 内置策略 md + PEP 门面。
// 请求按 主体/操作/客体/环境 建模；宿主经 SecurityHostProvider 注入平台细节。
export {
  buildMdMetaNoteView,
  builtinObjectKindOf,
  extractMdObjectId,
  isKnownDisableableBuiltin,
  normalizeMdFillValue,
  parseMdFrontmatterFields,
  validateMdFill,
  validateMdMetaFillTarget,
  validateMdMetaSetEnabled,
  validateMdMetaSetFill
} from './mdMetaRules'
export {
  createSecurityContext,
  gateVerdictOf,
  GATE_DOWNGRADED_MESSAGE,
  ipInCidrs,
  parseIp,
  parseCidr,
  type ParsedIp,
  isCommandRisk,
  COMMAND_RISK_CATEGORIES,
  commandRiskOf,
  evaluate as evaluateSecurity,
  assembleRules,
  mergePolicyFiles,
  resolvePolicyFiles,
  executeDecision,
  parsePolicyDefinitionFile,
  serializePolicyDefinitionFile,
  POLICY_FILE_MARKER,
  POLICY_FILE_MARKER_KEY,
  buildBuiltinPolicies,
  BUILTIN_POLICY_SPECS,
  type BuiltinPolicySpec,
  recordDecision,
  getSessionDecisions,
  clearSessionDecisions,
  clearReviewState,
  reviewSuspended,
  noteHumanFeedback,
  humanFeedbackOf,
  abortSessionReviews,
  reopenSessionReviews,
  takeReviewAllowed,
  takeHumanAnswers,
  reviewCallKey,
  type ReviewCall,
  type HumanFeedbackNote,
  type ReviewAllowedNote,
  REVIEW_CONSECUTIVE_DENIAL_LIMIT,
  REVIEW_TOTAL_DENIAL_LIMIT,
  parseAllowEntry,
  buildAllowEntry,
  matchesPathEntry,
  compileMatch,
  evaluateMatch,
  evaluateLet,
  type AllowToolType,
  type SecurityEffect,
  type AccessMode,
  type SessionAccessAction,
  type RuleTier,
  type SecuritySubject,
  type SecurityEnvironment,
  type SecurityObject,
  type AttrValue,
  type MatchContext,
  type SecurityRequest,
  type CommandObjectInput,
  type CommandRisk,
  type CommandRiskCategory,
  type GitObjectInput,
  type UrlObjectInput,
  type SessionObjectInput,
  type ExtensionObjectInput,
  type ChannelObjectInput,
  type WidgetObjectInput,
  type LibraryObjectInput,
  type ResourceObjectInput,
  urlObjectOf,
  type SecurityRule,
  type SecurityDecision,
  type PolicyRuleSpec,
  type ParsedPolicyFile,
  type UserPolicyFile,
  // 策略 md 的三个结构键（与 hook md 的 HOOK_ON_KEY 同理：契约常量，文档与守护用例按它断）
  POLICY_RULES_KEY,
  POLICY_LETS_KEY,
  POLICY_SCOPE_KEY,
  type SecurityHostProvider,
  type PermissionRequestEvent,
  type PermissionReviewAnswer,
  type UnconfinedReason,
  type EnforceOpts,
  type EnforceOutcome,
  type SecurityContext,
  type GateVerdict,
  type SecurityToolRef,
  type SecurityDecisionRecord,
  // bash 命令解析层（宿主注入 wasm 字节后同步解析；见 security/shell）
  initShellParser,
  isShellParserReady,
  analyzeShellCommand,
  type ShellFacts
} from './security'
// 工具基类 + 共享文件工具套件（read/write/edit 整条流程，注入端适配 API）
export { BaseTool, type ToolReplay } from './tools/baseTool'
export { toolCallScope, callOwnerOf, type ToolCallScope, type CallOwner } from './tools/toolCall'
export {
  PROGRAM_TEXT_BYTES,
  backstopOutputLimits,
  OUTPUT_BACKSTOP_FACTOR,
  type DurableOutputLimits,
  type OutputDeclaration
} from './tools/outputLimits'
// 工具结果：durable 原生（BaseTool 子类交回 ToolResult，模板收成 durable 结果；抛错按 Q12 收口，
// 函数式注册项经 catchToolErrors 走同一口径）
export {
  catchToolErrors,
  errorMessageOf,
  toolErrorResult,
  strictJsonDetails,
  toExecutionResult,
  type AnyTool,
  type ToolContent,
  type ToolResult,
  type ToolExecutionMode
} from './tools/toolResult'
// `session` 工具（宿主无关唯一实现 + 宿主端口与共享运行器规则/文本排版）
export {
  SESSION_TOOL_NAME,
  SESSION_DESCRIPTION,
  SessionParamsSchema,
  SessionTool,
  type SessionToolHost,
  type SessionToolAccessRequest,
  type SessionToolMoveAuthRequest
} from './tools/sessionTool'
export {
  approvalSummary,
  attrValue,
  backgroundTasksOf,
  blockedOnApproval,
  renderBackgroundTasks,
  renderPendingAsks,
  type BackgroundTaskInfo,
  type PendingAskInfo
} from './tools/sessionToolText'
export {
  ACTIVE_LIST_MAX,
  DEFAULT_FOLLOWING_TURN_TIMEOUT_SEC,
  DEFAULT_WAIT_TIMEOUT_SEC,
  type ActiveSessionRow,
  type AnswerFields,
  type AuthorizeSessionAccess,
  type MoveCandidate,
  type MoveProject,
  type MoveRefusal,
  type MovedSession,
  type PromptOutcome,
  type SessionMoveOutcome,
  type SessionMovePlan,
  type SessionRelation,
  type SessionTarget,
  type SessionToolRunner,
  type SubSessionInfo,
  type SubSessionStatus,
  type WaitOutcome
} from './tools/sessionToolTypes'
export {
  carrySessionRedactions,
  SESSION_SEND_CONFIRM_MS,
  isSessionSendUndelivered,
  sessionActiveForWait,
  pickSessionQuestion,
  sessionAnswerResponse,
  sessionBlockedErrorText,
  sessionIntervenedIn,
  sessionPendingAsksFromInputs,
  spokenSessionMessages,
  subSessionStatusOf,
  validateActiveSessionRange
} from './tools/sessionToolRunnerSupport'
export {
  createFileToolSuite,
  writeFileContent,
  ReadParamsSchema,
  WriteParamsSchema,
  EditParamsSchema,
  MoveParamsSchema,
  DeleteParamsSchema,
  MOVE_DESCRIPTION,
  DELETE_DESCRIPTION,
  type FileChangeEvent,
  type EditTextDriver,
  type ExecEditTextApplied,
  type ExecEditTextPreview,
  type FileToolDeps,
  type LibraryReadDeps,
  type FileToolSuite,
  type ReadDecoders,
  type ReadTextDetection,
  type WriteFileContentArgs
} from './tools/fileToolSuite'
// edit 内部的纯函数（行尾/BOM/diff、多级回退匹配链）—— 供桌面/扩展直接复用与单测
export {
  detectLineEnding,
  normalizeToLF,
  restoreLineEndings,
  normalizeForFuzzyMatch,
  fuzzyFindText,
  stripBom,
  generateDiffString,
  capDiffString,
  type FuzzyMatchResult,
  type EditDiffResult
} from './fileTools/editDiff'
export {
  replaceWithFallback,
  levenshtein,
  dedent,
  ExactReplacer,
  UnicodeNormalizedReplacer,
  LineTrimmedReplacer,
  WhitespaceNormalizedReplacer,
  IndentationFlexibleReplacer,
  BlockAnchorReplacer,
  type Replacer,
  type ReplacerMatch,
  type ReplaceResult
} from './fileTools/replacers'
export {
  truncateLine,
  truncateKeepStart,
  truncateKeepEnd,
  truncateMiddle,
  formatSize,
  DEFAULT_MAX_LINES,
  DEFAULT_MAX_BYTES,
  MAX_LINE_LENGTH
} from './fileTools/truncate'
// 派生 agent 路由（P2-05）：会话 → 协调器、register/end 广播、'agent' 任务、agentId 索引、面板操作
export {
  createSubAgentManager,
  type SubAgentManager,
  type SubAgentManagerDeps,
  type SubAgentLocation,
  type RunTaskOwner,
  type RunTaskParams,
  type RunTaskOutcome
} from './subagent/manager'
// 派发结果契约：schema 收口的 next 工具（结果在 details 里；派生 agent 的附加工具，按契约重建）
export {
  NextTool,
  NEXT_TOOL_NAME,
  NEXT_NUDGE_TEXT,
  buildResultContractNote,
  nextResultOf,
  resultContractTools,
  validateContractSchema,
  type NextToolDetails,
  type ResultContract
} from './subagent/nextTool'
// Hook：md 格式解析 / 类型化埋点注册表 / runner（设计见 docs/hook-design.md）
export {
  parseHookDefinitionFile,
  HOOK_FILE_MARKER,
  HOOK_FILE_MARKER_KEY,
  HOOK_ON_KEY,
  HOOK_AGENT_KEY,
  type ParsedHookFile,
  type HookBinding
} from './hook/hookFile'
export {
  TRIGGER_POINTS,
  DECIDE_SPECS,
  getTriggerPoint,
  type TriggerId,
  type ObserveTriggerId,
  type SessionObserveTriggerId,
  type GlobalTriggerId,
  type TimerFiredPayload,
  type DecideTriggerId,
  type DecideSpec,
  type TriggerPayloadMap,
  type TriggerResultMap,
  type TriggerPointDef,
  type PermissionRequestPayload
} from './hook/triggerPoints'
export { renderHookPrompt, renderEventPrompt, HOOK_EVENT_TAG } from './hook/hookPrompt'
export {
  compileWhen,
  evaluateWhen,
  setWhenHostFunctions,
  type WhenHostFunctions
} from './hook/when'
export { timerPayloadAt } from './hook/timerPayload'
export {
  createHookRunner,
  DEFAULT_HOOK_TIMEOUT_MS,
  DEFAULT_DECIDE_TIMEOUT_MS,
  type HookDecision,
  type HookRunner,
  type HookRunnerDeps,
  type HookRegistryEntry,
  type HookRunInfo,
  type HookRunEvent,
  type HookSkipReason,
  type HookRunModel,
  type HookModelRefusal,
  type HookDecideOptions
} from './hook/hookRunner'
export {
  resolveHookRunModel,
  type HookModelSelection,
  type HookRunModelInput
} from './hook/runModel'
export {
  createPermissionReviewService,
  agentsBoundToTrigger,
  type PermissionReviewDeps,
  type PermissionReviewService,
  type ReviewTranscriptItem
} from './hook/permissionReview'
export {
  buildBuiltinHooks,
  BUILTIN_HOOK_SPECS,
  AUTO_TITLE_HOOK_SPEC,
  type BuiltinHookDeps,
  type BuiltinHookSpec
} from './hook/builtinHooks'
// Bot：md 格式解析 + 正文围栏。一个 bot = 身份 + 正文（人设与记忆），绑在一条有根会话上；
// 随应用提供的 bot（日记 bot）第一次启动时写进用户目录（BUILTIN_BOT_SEEDS），之后就是普通 bot 文件。
// bot 会话的基座档案 `bot` 在下面的内置档案里。
export {
  parseBotDefinitionFile,
  serializeBotDefinitionFile,
  BOT_FILE_MARKER,
  BOT_FILE_MARKER_KEY,
  BOT_FILE_MARKER_TYPE,
  BOT_RETIRED_PIPELINE_KEY,
  BOT_ON_KEY,
  type ParsedBotFile,
  type BotBinding
} from './bot/botFile'
export { renderBotContext, BOT_CONTEXT_TAG, type BotContextInput } from './bot/botContext'
export {
  botScheduleNote,
  previewTimerBinding,
  type ScheduleNoteOptions,
  type SchedulePreviewOptions,
  type TimerBindingPreview
} from './bot/schedulePreview'
export {
  accessOutcomeOf,
  botAccessNote,
  botIdentitiesNamedBy,
  celQuote,
  namedPathsOf,
  policyNamesBot,
  type AccessAction,
  type AccessOutcome,
  type BotAccessCheckInput,
  type BotAccessHost,
  type BotAccessLocation
} from './bot/accessCheck'
export {
  BUILTIN_BOT_SEEDS,
  DAILY_BOT_ID,
  DAILY_BOT_NAME,
  type BuiltinBotSeed
} from './bot/builtinBots'
// 内置档案（声明式 spec + 注入 t 的统一构建器；各端 registry 现算组装,用户同名定义可覆盖）
export {
  buildBuiltinProfile,
  buildBuiltinProfiles,
  BUILTIN_PROFILE_SPECS,
  BASE_PROFILE_NAMES,
  HOST_ONLY_PROFILE_NAMES,
  PERMISSION_REVIEWER_PROFILE_NAME,
  PERMISSION_REVIEWER_SPEC,
  WORK_PROFILE_NAME,
  WORK_SPEC,
  CHAT_PROFILE_NAME,
  CHAT_SPEC,
  NOTEBOOK_PROFILE_NAME,
  NOTEBOOK_SPEC,
  BOT_PROFILE_NAME,
  TAB_PROFILE_NAME,
  BOT_SPEC,
  CODING_SPEC,
  EXPLORE_SPEC,
  TITLER_SPEC,
  builtinMdFileNames,
  type BuiltinMdReader,
  type BuiltinProfileDeps,
  type BuiltinProfileSpec
} from './subagent/builtinAgents'
export {
  createDispatchAgentTool,
  DispatchAgentTool,
  DISPATCH_TOOL_NAME,
  AgentParamsSchema,
  buildDescription as buildDispatchDescription,
  toInProcessAgentType,
  type DispatchAgentToolDeps
} from './subagent/dispatchTool'
export type {
  AgentProfile,
  InProcessAgentType,
  SubAgentModelConfig,
  SubAgentRegistry
} from './subagent/types'

// ── Agent 档案体系：提示词块 / 注册表接口（统一创建管线的纯逻辑层） ──
export {
  composePersona,
  fencePromptBlock,
  formatLanguageDisplay,
  renderDocumentBlock,
  renderEnvironment,
  type AgentKind,
  type DocumentBlockOptions,
  type EnvironmentFacts,
  type PersonaBlock,
  type PromptBlockTexts,
  type PromptBlocksCtx
} from './agentProfile/promptBlocks'
// 档案共用的提示片段（宿主渲染提示词块时用）
export {
  renderVisualGuide,
  renderVisualCraft,
  renderDocumentKind,
  renderExtensionDiscovery,
  renderTempDirectory
} from './agentProfile/fragments'
export type { DocumentKindOptions } from './agentProfile/fragments'
export { type AgentProfileRegistry } from './agentProfile/registry'
// 注册表 md 的同名裁决（agent / 策略 / hook / bot 共用；运行时与设置页列表走同一个函数）
export {
  registryFileBase,
  resolveShadowing,
  type ShadowCandidate,
  type ShadowResolved,
  type ShadowedBy
} from './registryShadowing'
// agent 定义文件（<name>.md）的格式解析/序列化 —— 内置档案与用户档案共用同一套格式
export {
  parseAgentDefinitionFile,
  serializeAgentDefinitionFile,
  validateAgentFill,
  AGENT_FILE_MARKER,
  AGENT_FILE_MARKER_KEY,
  type ParseAgentFileOptions,
  type ParsedAgentFile
} from './agentProfile/definitionFile'
// 知识库 v2（OKF）：编解码 / 概念与笔记 / 校验 / knowledge 工具 / 引导
export * from './knowledge'
export { splitFrontmatter, type FrontmatterSplit } from './markdownFrontmatter'
// agent 规格的纯派生（思考档位 / 工具名单的 root·spawned 决策表）
export { normalizeToolNames, resolveThinkingLevel } from './durable/agentSpec'
export {
  fenceInstructionFile,
  fenceProjectPrompt,
  fenceKnowledgeBases
} from './durable/prompt/fences'
// 系统提示词分段（P1-08）：人设创建时冻结、其余四段现解析；日期通知走追加条目（两通道规则）
export {
  computeFrozenAgentPrompt,
  forgetFrozenPrompt,
  freezePersona,
  freezeSections,
  frozenPersonaOf,
  personaKeyOf,
  renderPersona,
  reusableFrozenPrompt,
  type FrozenAgentPrompt,
  type PersonaHost,
  type PersonaInput,
  type PersonaKeyInput
} from './durable/prompt/persona'
export {
  botSectionText,
  createPromptExtensions,
  fencedSectionText,
  PersonaNotFrozenError,
  PROMPT_EXTENSION,
  PLACEHOLDER_NOTE,
  PROMPT_EXTENSION_ORDER,
  PROMPT_SECTION_KEY,
  promptExtensionsFor,
  type PromptExtensionId,
  type PromptExtensionName,
  type PromptExtensions,
  type PromptSelectionSpec
} from './durable/prompt/sections'
export {
  conversationActivity,
  DATE_NOTICE_KIND,
  dateNoticeRequestId,
  localDate,
  maybeAnnounceDate,
  renderDateNotice,
  weekdayOf,
  type DateAnnouncement,
  type DateAnnounceOptions
} from './durable/prompt/dateNotice'
export {
  ENV_CHANGE_NOTICE_KIND,
  envChangeNoticeRequestId,
  maybeAnnounceEnvChange,
  renderEnvChangeNotice,
  type EnvChangeAnnouncement,
  type RuntimeEnvSnapshot
} from './durable/prompt/envChangeNotice'
// 挂起的用户询问（ask / 确认卡片）—— 会话运行时「等人回答」的那一半
export {
  PendingInputRequests,
  type InputResponseMeta,
  type PendingInputHooks
} from './durable/inputRequests'
// pi-durable 会话核心（P1-07）：每会话一个 Harness 的打开 / LRU / 删除，及其上的 ShuviX 运行语义
export {
  createSessionHost,
  autoResumeAllowed,
  SessionHostSealedError,
  type SessionHost
} from './durable/sessionHost'
export {
  BUILTIN_MCP_NAMESPACE_DESCRIPTIONS,
  CODEMODE_BUILTIN_MCP_SERVERS,
  CODEMODE_TOOL_NAME,
  isCodemodeBuiltinMcpServer,
  mcpNamespaceDescription,
  resolveCodemodeMcpCallers,
  describeCodemodeTool,
  createCodemodeHostConfig,
  type CreateCodemodeHostConfigOptions
} from './durable/codemodeExtension'
export {
  withCacheWarming,
  resolveCacheWarmingModel,
  type CacheWarmingDeps
} from './durable/cacheWarmingModels'
export type { CacheWarmingHostConfig } from './durable/seams'
export {
  SessionClosedError,
  observeResumes,
  settlementResult,
  type AdmitResult,
  type DrivenSendOptions,
  type DrivenSettledEvent,
  type DurableSession,
  type LastAnswer,
  type NoticeInput,
  type NoticeResult,
  type NotifyOptions,
  type RequestState,
  type SessionCloseReason,
  type SubmitErrorCode,
  type SubmitResult,
  type TaskLiveness,
  type UserSendOptions,
  type ComposerInput,
  type AdmitOptions,
  type AdmittedInfo,
  type AgentRef,
  type PlacedInfo,
  type WithdrawResult
} from './durable/durableSession'
export {
  type BranchRefusal,
  type BranchResult,
  type IdleWorkResult,
  type RollbackOptions,
  type RollbackRefusal,
  type RollbackResult
} from './durable/rollback'
// 会话 fork 的拷贝收尾（新会话的存储第一次打开之前）
export { resetForkedSessionState } from './durable/sessionFork'
// 会话在本进程里的记录（option A：锁 = 「agent 在本进程里初始化过」；显式喊停）
export { type SessionProcessRecord } from './durable/processRecord'
// 监控快照（P3-13）：`DurableSession.monitorSnapshot()` 的一行（宿主补标题 / 根显示名即 AgentMonitorEntry）
export { type AgentMonitorRow } from './durable/monitorSnapshot'
export {
  DEFAULT_INTERRUPTED_SEND_POLICY,
  DEFAULT_MAX_IDLE_OPEN,
  DEFAULT_NOTICE_COALESCE_MS,
  offersDispatchTool,
  type AgentConfig,
  type AgentToolSet,
  type AgentToolsRebuildContext,
  type AgentToolsReconfigureRequest,
  type AgentToolsRequest,
  type BotContextBlocks,
  type BuiltinToolsRequest,
  type InterruptedSendPolicy,
  type ModelCatalog,
  type PromptHost,
  type ReconfiguredAgentTools,
  type ResolvedAgentTools,
  type RunState,
  type SessionHostDeps,
  type ToolHost
} from './durable/seams'
// 锁（P1-09）：「这条会话有 agent」—— 创建 / 销毁 / 重开时按锁重建工具
export {
  createExecRuntimeTools,
  resolvePosixPath,
  type CreateExecRuntimeToolsOptions,
  type ExecRuntimeClient
} from './tools/execRuntimeTools'
export {
  buildMultimodalUserInput,
  getSessionContextStatus,
  listCompactedMessages,
  listCompactedUserIndex,
  listSessionMessages,
  rollbackSessionMessage,
  type MultimodalImageInput
} from './host/coreSessionOps'
export {
  AGENT_EXTENSION_PREFIX,
  AgentCreationError,
  agentExtension,
  agentExtensionName,
  agentExtensionTools,
  builtinExtension,
  composeAgentTools,
  lockRecordJson,
  parseLockRecord,
  SHUVIX_BUILTIN_EXTENSION,
  type AgentCreationErrorCode,
  type ComposedAgentTools,
  type CreateAgentOptions,
  type DestroyAgentOptions,
  type LockRecord,
  type ReconfigureOutcome,
  type ReconfigurePreview
} from './durable/lock'
// 重配（2026-10-26）：锁住的 agent 换模型 / 扩展勾选 —— 工具次序与提示词缓存的预判
export {
  composeReconfiguredTools,
  mcpServerOfTool,
  orderForMinimalDiff,
  predictCacheImpact,
  supportsMidConvoSystemMessages,
  toolChangeSupport,
  type CacheImpact,
  type CacheLossReason,
  type CacheVerdict,
  type ToolChangeSupport
} from './durable/reconfigure'
// 派生 agent 记录与身份（P2-01）：平铺在子对话 AgentStateDoc 里的锁形记录；`DurableSession.agentIdentity`
export {
  canSpawnAt,
  MAX_AGENT_DEPTH,
  parseSpawnedAgentRecord,
  rootAgentIdentity,
  spawnedAgentIdentity,
  spawnedAgentRecordJson,
  spawnedAgentRecordOf,
  writeSpawnedAgentRecord,
  type AgentDispatch,
  type AgentIdentity,
  type SpawnedAgentRecord
} from './durable/agentRecord'
// 派生 agent 协调器（P2-03）：`session.agents` —— 子对话的创建 / 等待 / 追问 / 软停止 / 销毁
export {
  agentDepthLimitText,
  extractSpawnResult,
  NO_CALLER_MODEL_TEXT,
  HOSTED_INTERRUPTED_TEXT,
  type SpawnCoordinator,
  type SpawnCreatedInfo,
  type SpawnOutcome,
  type SpawnOwner,
  type SpawnParams,
  type SpawnToolOwner,
  type SpawnTaskOwner,
  type SpawnAnchorOwner,
  type SpawnHostedOptions
} from './durable/spawn'
// 宿主派发的锚任务扩展（P2-08）：每条会话的注册表在打开时装上
export {
  SHUVIX_SPAWN_EXTENSION,
  SPAWN_ANCHOR_TASK,
  SpawnAnchor,
  spawnExtension
} from './durable/anchor'
export {
  createShuviXSettings,
  compactionKeepRecentTokens,
  compactionReserveTokens,
  SHUVIX_KEEP_RECENT_TOKENS,
  SHUVIX_MAX_RESERVE_TOKENS,
  SHUVIX_RETRY_POLICY,
  SHUVIX_STREAM_OPTIONS,
  type ShuviXSettingsOptions,
  type ShuviXSettingsOverrides
} from './durable/settings'
export {
  AgentStateDoc,
  ArtifactPinsDoc,
  DisplayDoc,
  NoticeEntry,
  RedactionTableDoc,
  SessionStateDoc,
  SourceDoc,
  noticeEntryDraft,
  seedConversationDocs,
  type AgentStateRecord,
  type DeferredNotice,
  type ArtifactPinsState,
  type DisplayState,
  type SourceState,
  type DrivenRun,
  type NoticeData,
  type RedactionTableState,
  type SessionState
} from './durable/docs'
// 回复里 ```artifact 引用钉下的版本（读写 ArtifactPinsDoc + 找发起调用 / 终答的那条回复）
export {
  findCallingReply,
  findFinalReply,
  hasArtifactPins,
  readArtifactPins,
  writeArtifactPins,
  type ArtifactPin,
  type ArtifactReply
} from './durable/artifactPins'
// 自动脱敏（docs/auto-redaction-design.md）：检测、占位符、已知值，与会话的占位符对照表（读写 RedactionTableDoc）
export * from './redaction'
export {
  RedactionTable,
  entriesReferencedBy,
  loadRedactionTable,
  recordRedactions,
  USER_RULE,
  type RedactionEntry,
  type RedactionTableItem,
  type RedactionVault
} from './durable/redactionTable'
export {
  SessionRedaction,
  redactionRequestHook,
  redactionToolHook,
  type RedactionHost,
  type RestoreCommandOptions,
  type RestoreOutcome,
  type UserSecret
} from './durable/sessionRedaction'
export {
  redactFormResponse,
  redactComposerResponse,
  type RedactedFormResponse,
  type RedactedComposerResponse
} from './durable/redactionForm'
export {
  restoreToolArguments,
  REDACTION_COMMAND_TOOLS,
  type RestoreToolArgumentsOptions,
  type RestoreToolArgumentsOutcome
} from './tools/redactionRestore'
export {
  EgressBlockedError,
  type DiscloseAction,
  type EgressDecision
} from './durable/redactionEgress'
export {
  withRedactionEgress,
  type RedactionEgressDeps,
  type RedactionPolicy,
  type RedactionPolicyRequest
} from './durable/redactionModels'
export { backgroundContext, isClosedError } from './durable/context'
// 转写摘要（P2-14）：当前对话里人写的话 / agent 的正文 / ask 的回答 —— 自动审查与起标题的输入（只读）
export {
  digestEntries,
  readTranscriptDigest,
  type TranscriptAskItem,
  type TranscriptAssistantItem,
  type TranscriptDigest,
  type TranscriptDigestItem,
  type TranscriptDigestOptions,
  type TranscriptDigestSession,
  type TranscriptUserItem
} from './durable/transcriptDigest'
// 任务列表（docs/task-list-design.md §3.2）：内置 server `plan` 从已提交的条目折叠出当前请求的列表（只读）
export {
  readTaskList,
  taskListEventsOfEntries,
  type TaskListReaderSession
} from './durable/taskListReader'
// 会话大纲（§19.7）：父会话查看子会话现场 —— 先目录、再按编号展开，有字数上限（纯函数）
export {
  buildSessionOutline,
  OUTLINE_LIMITS,
  type OutlineQuery,
  type OutlineReader,
  type OutlineResult,
  type OutlineView
} from './outline/sessionOutline'
// 用户输入的来源（§19.7）：父会话代用户发进子会话的消息 / 引导，按条目 id 交出（只读）
export {
  authorsOf,
  inputSourceOf,
  readInputSources,
  resolveInputSources,
  type InputSource,
  type InputSourceSession,
  type MessageAuthor
} from './durable/inputSource'
// 界面投影（phase 3，纯函数）：活上下文 + pi.live / pi.inbox + 显示侧车 + 询问 + 运行状态 → SessionView /
// AgentView；与转写摘要共用的显示侧车解析与压缩外壳也在这里导出
// 长期投影的结构共享（P4-09b）：`ProjectionMemo` 逐帧传给它们，没变的部分交回上一次的对象
export {
  ProjectionMemo,
  projectAgentView,
  projectSessionView,
  renderHarnessDiagnostics,
  type AgentProjectionMeta,
  type DisplayByEntry,
  type ProjectionMemoStats,
  type QueueDisplay,
  type SessionProjectionMeta
} from './durable/projection/project'
// 界面投影的有状态一半（P3-03）：`DurableSession.projector()` / `agentProjector()` 的类型与运行生命周期信号
export { type AgentProjector } from './durable/projection/agentProjector'
export {
  type ProjectorHandle,
  type RunEndReason,
  type RunLifecycleListener,
  type RunLifecycleSignal,
  type SessionProjector
} from './durable/projection/sessionProjector'
export { reconcile } from './durable/projection/reconcile'
export {
  displayContentOf,
  displayItemOf,
  resolveDisplayItems,
  type DisplayItem
} from './durable/projection/display'
export {
  COMPACTION_SUMMARY_PREFIX,
  COMPACTION_SUMMARY_SUFFIX,
  unwrapCompactionSummary
} from './durable/projection/entryText'
// 历史 thinking 剥离（纯函数；pi-durable 切换后暂未接线，见文件头）
export {
  elideHistoricalThinking,
  type ThinkingElisionState,
  type ThinkingElisionOptions
} from './context/thinkingElision'
// 旧格式（harness-v3-jsonl）会话的只读读取 + 冻结投影：存储换代不迁移，旧会话靠它继续可看。
// 侧车常量随投影一并冻结在这里（旧会话树里写着它们）。
export {
  HarnessV3FormatError,
  harnessV3TextToChatMessages,
  readHarnessV3Transcript,
  entriesToChatMessages,
  INSTRUCTION_CUSTOM_TYPE,
  INLINE_TOKENS_CUSTOM_TYPE,
  SYSTEM_NOTICE_CUSTOM_TYPE,
  SIDECAR_CUSTOM_TYPES,
  type InlineTokensSidecar,
  type HarnessV3Entry,
  type HarnessV3Issue,
  type HarnessV3Transcript,
  type LegacyTranscriptView
} from './legacy/harnessV3'
// shuvix 契约 md 的解析器级校验（ChatApi shuvixMd.validate 的两端共用实现）
export { validateShuvixMdText } from './shuvixMdValidate'
// 契约 md 的写后处理（文件工具末尾：校验回执 + 缺省字段盖章）
export {
  reviewShuvixMdWrite,
  upsertFrontmatterMappings,
  type ShuvixMdWriteContext,
  type ShuvixMdWriteOutcome
} from './shuvixMdWrite'
// 通知决策器：订阅一端的 ChatEvent 流，判定何时打扰用户（询问挂起 / 一轮跑完 / 一轮出错），
// 宿主只提供「怎么弹 + 用户在看哪」的端口。两端共用同一份策略。
export {
  createNotificationCenter,
  type NotificationCenter,
  type NotificationCenterDeps,
  type NotifierPort,
  type NotificationTranslate
} from './notification/notificationCenter'
// 后台任务枢纽：bash / 派生 agent / 子会话轮次共用的登记簿、等待器与通知中枢。
// 「前台 / 后台」在这里退化成 `join` 的两组参数（见 task/registry.ts 文件头）
export {
  createTaskRegistry,
  type TaskInfo,
  type TaskKind,
  type TaskStatus,
  type TaskSubject,
  type TaskRegistry,
  type TaskRegistryDeps,
  type CreateTaskParams,
  type JoinPolicy,
  type JoinOutcome,
  type SettlePatch
} from './task/registry'
// 视图同步（pi 1.2 / chord2）：一个 chord 宿主 `main`，每个目标一条共享的 ViewSource 记录；链路由宿主接进来
export {
  createViewServer,
  type SyncAgentRef,
  type SyncHubHost,
  type SyncSession,
  type SyncSessionClosedReason,
  type ViewLease,
  type ViewPrincipal,
  type ViewProjector,
  type ViewServer,
  type ViewServerDeps
} from './sync/viewServer'
export {
  AgentViewContract,
  bytesToFrame,
  FrameLink,
  frameToBytes,
  isNotFoundError,
  notFoundError,
  SessionViewContract,
  VIEW_LINK_CODEC,
  VIEW_SERVER_ADDRESS,
  VIEW_SERVER_HOST,
  ViewServerHostKind,
  type Frame,
  type ViewAvailability
} from './sync/viewContracts'
export {
  replicatedState,
  type MutableReplicatedState,
  type ReplicatedState,
  type ReplicatedStateDelivery,
  type ReplicatedStateListener
} from './sync/replicatedState'
export { legacySessionView, type LegacyTranscript, type SyncView } from './sync/services'
// 内部资源统一抽象（shuvix://<kind>/...）：ResourceProvider / ResourceGateway / ResourceError
export {
  ResourceError,
  isResourceError,
  type ResourceErrorCode,
  type ResourceCallContext,
  type ResourceDirEntry,
  type ResourceGateway,
  type ResourceGrepMatch,
  type ResourceGrepResult,
  type ResourceProvider,
  type ResourceSecurityFacts,
  type ResourceStat,
  type ResourceWriteReceipt
} from './resources'
// 注册表对象 id 盖章（agent / bot / hook / policy 新建共用）
export { ensureObjectId } from './mdObjectId'
// 注册表与技能业务核心（桌面与 iOS 单一真源：Agent / Policy / Hook / Bot / Skill + SharedSkillTool）
export {
  ARCHIVED_DIR_NAME,
  BUILTIN_FILES_KEY,
  BUILTIN_SEED_MARKER,
  BUILTIN_SKILL_DIR_NAME,
  POLICY_CHECK_INTERVAL_MS,
  SHARED_SKILL_DIR_SPECS,
  AgentRegistryCore,
  BotRegistryCore,
  HookRegistryCore,
  PolicyRegistryCore,
  SharedSkillTool,
  SkillRegistryCore,
  TrackingCore,
  DailyNotesCore,
  discoverCommandsFromFs,
  discoverCommandsFromPort,
  expandSlashCommand,
  gatherSlashCommandsCore,
  matchAndExpandSlashCommand,
  parseSlashCommandFile,
  createMemoryRegistryFs,
  normalizePosixPath,
  parseSkillMarkdown,
  posixBasename,
  posixDirname,
  posixJoin,
  type AgentListItem,
  type AgentRegistryCoreDeps,
  type ArchivedBot,
  type BotEntry,
  type BotRegistryCoreDeps,
  type BuiltinBotTrustStore,
  type BuiltinSkillRawEntry,
  type DailyNotesCoreDeps,
  type HookListItem,
  type HookRegistryCoreDeps,
  type InvalidAgentFile,
  type InvalidBotFile,
  type InvalidHookFile,
  type InvalidPolicyFile,
  type MemoryRegistryFs,
  type MemoryRegistryFsHooks,
  type ParsedSkillMarkdown,
  type PolicyListItem,
  type PolicyRegistryCoreDeps,
  type RegistryFsPort,
  type ShadowedBotEntry,
  type SkillDirEntry,
  type SkillEntry,
  type SkillGroupEntry,
  type SkillRegistryCoreDeps,
  type SkillShelf,
  type SkillSource,
  type SkillToolHost,
  type SkillUpdateInput,
  type TrackingCoreDeps,
  type ExpandedSlashCommand
} from './registries'
// 会话 Artifacts 存储、认领与工具共享核心（桌面与 iOS 单一真源）
export {
  ALLOWED_ARTIFACT_EXT,
  ARTIFACT_DESCRIPTION,
  ArtifactParamsSchema,
  ArtifactStoreCore,
  SharedArtifactTool,
  adoptFigure,
  figureArtifactName,
  isSafeArtifactSessionId,
  listAdoptableFigures,
  titleOf,
  withStandaloneCsp,
  type AdoptableFigure,
  type ArtifactInfo,
  type ArtifactStoreCoreDeps,
  type ArtifactToolDetails,
  type ArtifactToolHost,
  type FigureKind
} from './artifacts'
// 会话 Fork 与 Goal 模式共享核心（桌面与 iOS 单一真源）
export {
  forkSessionCore,
  parseForkEntryId,
  type ForkableSessionRow,
  type SessionForkPorts
} from './host/sessionForkCore'
export {
  GoalCore,
  type GoalAgentHandle,
  type GoalCorePorts,
  type GoalSessionRow
} from './host/goalCore'
// 智能体监控、配置分享、商业搜索 API、Telegram Bot 校验共享核心（桌面与 iOS 单一真源）
export {
  listAgentRuntimesCore,
  getAgentRuntimeDetailCore,
  orderByLineage,
  type AgentMonitorListPorts,
  type AgentMonitorDetailPorts
} from './host/agentMonitorCore'
export {
  ConfigShareCore,
  type ConfigSharePorts,
  type ConfigShareProviderRow,
  type ConfigShareModelRow,
  type ConfigShareMcpUpdatePatch
} from './host/configShareCore'
export {
  WebSearchApiCore,
  WebSearchApiError,
  buildApiSearchRequest,
  missingKeyError,
  networkError,
  parseApiSearchResponse,
  withoutKey,
  type ApiSearchRequest,
  type ApiSearchResult,
  type WebSearchCorePorts,
  type WebSearchFetch
} from './host/webSearchCore'
export {
  fetchTelegramBotIdentity,
  validateTelegramBotToken,
  type TelegramBotIdentity,
  type TelegramFetch
} from './host/telegramBotRegistry'
export {
  McpCrudCore,
  type McpCrudMetadataPatch,
  type McpCrudPorts,
  type McpCrudUpdateFields
} from './host/mcpCrudCore'
export {
  SuggestionAcceptCore,
  DEFAULT_SUGGESTION_SEND_GRACE_MS,
  type SuggestionAcceptPorts
} from './host/suggestionAcceptCore'
export {
  resolveRedactionsCore,
  inspectRedactionsCore,
  type RedactionResolvePorts,
  type RedactionInspectParams,
  type RedactionInspectPorts
} from './host/redactionBridgeCore'
