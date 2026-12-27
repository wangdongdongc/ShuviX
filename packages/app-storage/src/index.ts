export {
  SettingsDao,
  SettingsStore,
  type SettingsRepository,
  type SettingsRow,
  type SettingsValues
} from './settings'
export {
  APP_SCHEMA_BASELINE,
  APP_SCHEMA_MIGRATIONS,
  APP_SCHEMA_VERSION,
  migrateAppDatabase,
  type AppSchemaMigration
} from './schema'
export { ProjectDao } from './projectDao'
export { ProjectService } from './projectService'
export {
  SESSION_SQL,
  SessionDeleteIncompleteError,
  SessionProjectConflictError,
  SessionProjectMembershipNotAllowedError,
  SessionWriteNotAppliedError,
  applyProjectChange,
  applyRename,
  applySettingsKeysRemoval,
  applySettingsPatch,
  applyStorageKind,
  applyTouch,
  applyTouchActive,
  assertMembershipInserted,
  buildDeleteSessionStatement,
  buildDeleteSessionsStatement,
  buildInsertSessionStatement,
  buildJsonPatch,
  buildPickSessionSql,
  buildPickSettingsSql,
  buildProjectChangeStatement,
  buildRenameSessionStatement,
  buildSelectSessionIdsByIdsStatement,
  buildSettingsPatchStatement,
  buildStorageKindStatement,
  buildTouchActiveStatement,
  buildTouchStatement,
  cloneSessionSettings,
  decodeSessionRow,
  encodeSessionRow,
  isSessionInDeletionScope,
  isSessionProjectMembershipAllowed,
  pendingDeletionCoversSession,
  pendingDeletionFromPlan,
  pendingDeletionsForProject,
  planSessionDeletion,
  prepareNewSession,
  prepareSettingsPatch,
  resolveTrustedVirtualCarrier,
  sortSessionsByActivity,
  type PendingSessionDeletion,
  type PrepareNewSessionInput,
  type PreparedSettingsPatch,
  type Session,
  type SessionCreateParams,
  type SessionDeletionFence,
  type SessionDeletionPlan,
  type SessionModelSelection,
  type SessionPendingDeletionStore,
  type SessionRow,
  type SessionSettings,
  type SessionStatement,
  type SessionWriteOptions,
  type SessionWriteValue
} from './sessionCatalog'
export {
  SessionCatalogDao,
  type SessionCatalogRepository,
  type SessionProjectMoveUpdate
} from './sessionCatalogDao'
export {
  SessionCatalogService,
  sessionCatalogAppEvent,
  type ChangeCatalogProjectOptions,
  type CreateCatalogSessionInput,
  type PrepareCatalogDeletionOptions,
  type SessionCatalogPorts,
  type SessionCommittedChange,
  type SessionMembershipAdmission
} from './sessionCatalogService'
export {
  KNOWN_PROJECT_FIELDS,
  ProjectHasMembersError,
  ProjectMembershipBlockedError,
  ProjectUpdateCommitError,
  getProjectFieldDescriptions,
  type EnsureProjectParams,
  type InternalProjectCreateParams,
  type Project,
  type ProjectCreateParams,
  type ProjectDeleteParams,
  type ProjectEnvVar,
  type ProjectFieldMeta,
  type ProjectHostPorts,
  type ProjectLifecyclePort,
  type ProjectRepository,
  type ProjectRepositoryUpdate,
  type ProjectSessionDeleteScope,
  type ProjectSessionRef,
  type ProjectSettings,
  type ProjectUpdateFields,
  type ProjectUpdateParams,
  type ProjectUpdateResult,
  type ToolSettings
} from './projectTypes'

export {
  PROVIDER_MODEL_SQL_COLUMNS,
  PROVIDER_SQL_COLUMNS,
  ProviderSecretUnavailableError,
  ProviderStateConflictError,
  ProviderSyncConflictError,
  ProviderValidationError,
  ProviderWriteNotAppliedError,
  availableModelsOf,
  buildBuiltinSeedRow,
  builtinModelCapabilities,
  isCustomApiProtocol,
  isValidOAuthCredentialJson,
  missingBuiltinSeedRows,
  providerBaseConfigFingerprint,
  providerConfigFingerprint,
  providerConfigIdentityFingerprint,
  providerCredentialStateFingerprint,
  providerDiscoveryProtocol,
  providerModelsFingerprint,
  piProviderIdOf,
  providerRandomId,
  snapshotEntryOf,
  sortModels,
  sortProviders,
  type BuiltinCatalogModel,
  type ProviderCapabilityResolver,
  type ProviderModelPatch,
  type ProviderModelRow,
  type ProviderRepository,
  type ProviderSecretCodec,
  type ProviderSnapshotEntry,
  type ProviderStoragePatch,
  type ProviderStoreTx,
  type ProviderTableSnapshot,
  type StoredProviderRow
} from './providerCatalogCore'
export {
  ProviderSqliteRepository,
  decodeProviderModelRow,
  decodeStoredProviderRow
} from './providerSqliteRepository'
export {
  ProviderService,
  seedBuiltinProviders,
  type ProviderAddInput,
  type ProviderConfigUpdate,
  type ProviderMutableResult,
  type ProviderServiceOptions,
  type ProviderSyncResult,
  type ProviderCredentialPortView,
  type ProviderCredentialRowView,
  type ProviderCredentialModelView
} from './providerService'
export {
  LiteLLMResolver,
  inferLiteLLMSlugFromBaseUrl,
  liteLLMEntryCapabilities,
  type LiteLLMModelEntry
} from './providerLiteLLM'
export { resolveDefaultModelSelection, type DefaultModelResolution } from './providerDefaults'
export { SessionPresenceTracker } from './sessionPresence'
export {
  AsyncSessionUnreadController,
  InMemorySessionUnreadStore,
  SESSION_UNREAD_SQL,
  SessionUnreadSqliteDao,
  SyncSessionUnreadController,
  decodeSessionUnreadRow,
  type AsyncSessionUnreadRepository,
  type SessionUnreadHostDeps,
  type SessionUnreadRow,
  type SyncSessionUnreadStore
} from './sessionUnread'
export {
  AsyncSessionDayPromptService,
  CREATED_ENTRY_ID,
  HUMAN_ORIGIN_KINDS,
  InMemorySessionDayPromptDao,
  SESSION_DAY_PROMPT_SQL,
  SessionDayPromptSqliteDao,
  isSessionOnCalendar,
  localDayKey,
  monthDayRange,
  type AsyncSessionDayPromptRepository,
  type SessionDayPromptHostDeps,
  type SessionDayPromptRow
} from './sessionDayPrompt'
export {
  AsyncSessionAclService,
  InMemorySessionAclDao,
  SESSION_ACL_SQL,
  SessionAclSqliteDao,
  decodeSessionAclRow,
  derivedAclFingerprint,
  derivedAclKey,
  planAclGrant,
  planDerivedAclReconcile,
  type AclGrantPlan,
  type AclGrantSource,
  type AclReconcilePlan,
  type AsyncSessionAclHostDeps,
  type AsyncSessionAclRepository,
  type DerivedPathEntry,
  type SessionAclRow
} from './sessionAcl'
export {
  AsyncMdMetaStore,
  InMemoryMdAttrDao,
  MD_ATTR_SQL,
  MdAttrSqliteDao,
  decodeMdAttrRow,
  validateMdAttrWrite,
  type AsyncMdAttrRepository,
  type MdAttr,
  type MdAttrKey,
  type MdAttrRow
} from './mdAttr'
export {
  AsyncFileLibrarySqliteDao,
  FILE_LIBRARY_SQL,
  FileLibrarySqliteDao,
  InMemoryFileLibraryDao,
  buildLibraryTimelineEntries,
  buildLibraryTimelineView,
  clampLibraryTimelineLimit,
  toLibraryItemInfo,
  type AsyncFileLibraryStore,
  type LibraryItemRow,
  type LibraryLinkRow,
  type LibraryTimelineRow,
  type LibraryTimelineSessionLookup,
  type NewLibraryItem,
  type SyncFileLibrarySqlite
} from './fileLibrary'
export { buildSessionMentions, type SessionMentionSource } from './sessionMentions'
export {
  AsyncTriggerLogSqliteDao,
  InMemoryTriggerLogDao,
  TRIGGER_LOG_SQL,
  TriggerLogSqliteDao,
  decodeTriggerLogRow,
  type AsyncTriggerLogStore,
  type SyncTriggerLogSqlite,
  type TriggerLogRow
} from './triggerLog'
export {
  AsyncMcpServerSqliteDao,
  InMemoryMcpServerDao,
  MCP_SERVER_SQL,
  McpServerSqliteDao,
  mergeMcpMetadataJson,
  type AsyncMcpServerStore,
  type McpMetadataPatch,
  type McpSecretCodec,
  type McpServerUpdateFields,
  type SyncMcpServerSqlite
} from './mcpServer'
export {
  AsyncClassifierLogSqliteDao,
  AsyncDbCredentialSqliteDao,
  AsyncHttpLogSqliteDao,
  AsyncSshCredentialSqliteDao,
  AsyncTelegramBotSqliteDao,
  AsyncWebSearchKeySqliteDao,
  CLASSIFIER_LOG_SQL,
  ClassifierLogSqliteDao,
  DB_CREDENTIAL_SQL,
  DbCredentialSqliteDao,
  HTTP_LOG_SQL,
  HttpLogSqliteDao,
  InMemoryClassifierLogDao,
  InMemoryDbCredentialDao,
  InMemoryHttpLogDao,
  InMemorySshCredentialDao,
  InMemoryTelegramBotDao,
  InMemoryWebSearchKeyDao,
  SSH_CREDENTIAL_SQL,
  SshCredentialSqliteDao,
  TELEGRAM_BOT_SQL,
  TelegramBotSqliteDao,
  WEB_SEARCH_KEY_SQL,
  WebSearchKeySqliteDao,
  type AsyncClassifierLogStore,
  type AsyncDbCredentialStore,
  type AsyncHttpLogStore,
  type AsyncSecretBoxCodec,
  type AsyncSshCredentialStore,
  type AsyncTelegramBotStore,
  type AsyncWebSearchKeyStore,
  type ClassifierLogQueryParams,
  type ClassifierLogRecord,
  type ClassifierLogSummaryRecord,
  type DbCredentialRecord,
  type HttpLogQueryParams,
  type HttpLogRecord,
  type HttpLogSummaryRecord,
  type SecretBoxCodec,
  type SshCredentialAuthType,
  type SshCredentialRecord,
  type SshCredentialSafeRecord,
  type SyncAuxSqlite,
  type TelegramBotRecord
} from './auxiliaryStores'

export {
  EphemeralSessionStore,
  ephemeralStorageView,
  retainedStorageView
} from './ephemeralSessions'
export * from './httpCredentials'
export {
  AsyncBrowserHistorySqliteDao,
  InMemoryBrowserHistoryDao,
  type AsyncBrowserHistoryStore,
  type BrowserHistoryGroupQuery,
  type BrowserHistoryGroupRow,
  type BrowserHistoryVisitInput
} from './browserHistory'
