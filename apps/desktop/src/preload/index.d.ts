import type { GoalStartResult } from '@shuvix/chat-protocol/types/goal'
import type { HostCapabilities } from '@shuvix/chat-protocol/hostCapabilities'
import type {
  RuntimeEnvironment,
  RuntimeEnvironmentCreateParams,
  RuntimeEnvironmentStatus,
  RuntimeEnvironmentUpdateParams
} from '@shuvix/chat-protocol/runtimeEnvironment'
import type {
  RebuildSystemPromptResult,
  SystemPromptStatus
} from '@shuvix/chat-protocol/systemPromptStatus'
import type {
  SessionContextStatus,
  SystemPromptSectionDiff
} from '@shuvix/chat-protocol/contextStatus'
import type { ChromeExtensionStatus } from '@shuvix/chat-protocol/chromeBridge'
import type { TriggerLogEntry, TriggerSourceStatus } from '@shuvix/chat-protocol/triggerSources'
import type { TrackingItem, TrackingStatus } from '@shuvix/chat-protocol/trackingNotes'
import type { ArtifactRefContent, SessionArtifact } from '@shuvix/chat-protocol/artifacts'
import type { LucideIconName, ThemeColor } from '@shuvix/chat-protocol/theme'
import type { ShuvixMdValidation } from '@shuvix/chat-protocol/shuvixMdContract'
import type { MdMetaNoteView, MdMetaWriteResult } from '@shuvix/chat-protocol/mdMeta'
import type {
  KnowledgeEntry,
  KnowledgeLibrarianSummary,
  KnowledgeMentionEntry
} from '@shuvix/chat-protocol/knowledge'
import type { SessionMentionEntry } from '@shuvix/chat-protocol/sessionMention'
import type {
  RedactionHint,
  RedactionMarkInfo,
  UserSecret
} from '@shuvix/chat-protocol/utils/redactionPlaceholders'
import type { BgTaskLogChunk } from '@shuvix/chat-protocol/types/bgTask'
import type { TaskInfo } from '@shuvix/chat-protocol/types/task'
import type {
  AgentCompactParams,
  AgentCompactResult,
  AgentContinueResult
} from '@shuvix/chat-protocol/chatApi'
import type { SessionForkParams, SessionForkResult } from '@shuvix/chat-protocol/sessionFork'
import type {
  AcceptSuggestionResult,
  SuggestionAcceptParams
} from '@shuvix/chat-protocol/suggestions'
import type {
  AgentInitParams,
  AgentInitResult,
  AgentRuntimeInfo,
  AgentPromptParams,
  AgentSubAgentPromptParams,
  AgentSteerParams,
  AgentFollowUpParams,
  AgentWithdrawQueuedParams,
  WithdrawQueuedResult,
  WithdrawnInput,
  AgentSetModelParams,
  AgentPreviewChangeParams,
  AgentChangePreview,
  AgentNewSessionDefaultsParams,
  AgentNewSessionDefaults,
  AgentSetThinkingLevelParams,
  HttpLog,
  HttpLogListParams,
  ClassifierLog,
  ClassifierLogListParams,
  ClassifierLogSummary,
  HttpLogSummary,
  ProjectCreateParams,
  ProjectUpdateParams,
  ProjectDeleteParams,
  ProviderAddModelParams,
  ProviderAddParams,
  ProviderDeleteParams,
  ProviderSyncModelsParams,
  ProviderToggleEnabledParams,
  ProviderToggleModelEnabledParams,
  ProviderUpdateConfigParams,
  ProviderUpdateModelCapabilitiesParams,
  ProviderOAuthStatusInfo,
  ProviderOAuthUiEvent,
  SessionUpdateEnabledToolsParams,
  SessionUpdateKnowledgeBasesParams,
  SessionUpdateRuntimeEnvParams,
  SessionUpdateProjectParams,
  AclEntry,
  SessionAclGrantParams,
  SessionAclRemoveParams,
  SessionAclSetAccessParams,
  SubAgentCreateParams,
  SubAgentSaveParams,
  SessionUpdateTitleParams,
  SessionCreateParams,
  SettingsSetParams,
  McpServerAddParams,
  McpServerUpdateParams,
  McpServerInfo,
  McpToolInfo,
  Skill,
  SkillUpdateParams,
  SkillDir,
  SkillGroup,
  DbCredential,
  DbCredentialAddParams,
  DbCredentialUpdateParams,
  DbCredentialTestParams,
  TelegramBotAddParams,
  TelegramBotUpdateParams,
  TelegramBotInfo
} from '../main/types'
import type { AppLogCursor, AppLogTail } from '../shared/appLog'
import type {
  ConfigSharePayload,
  ExportOptions,
  ExportSnapshot,
  ImportPlan,
  ImportResult,
  ImportSelection
} from '@shuvix/chat-protocol/types/configShare'

/** 知识库「新建」的回包：失败时 error 是已本地化的人读原因 */
interface KnowledgeCreateReply {
  success: boolean
  /** 新建出来的 id：知识库 / 文件夹是目录 id，条目是条目 id */
  id?: string
  error?: string
}

declare global {
  /**
   * ChatEvent 判别联合 — 后端 → 前端通信协议。直接取 chat-protocol 的那份（P3-08：联合缩成余项之后不再
   * 手抄一份 —— 两份一漂就是一个前端收得到、类型上却不存在的事件）
   */
  type ChatEvent = import('@shuvix/chat-protocol/events').ChatEvent

  /** 自动更新事件判别联合 */
  type UpdateEvent = import('../main/types').UpdateEvent

  /** 下载进度信息 */
  interface DownloadProgress {
    taskId: string
    percent: number
    downloadedBytes: number
    totalBytes: number
    speedBytesPerSec: number
    etaSeconds: number
  }

  /** 项目环境变量 */
  interface ProjectEnvVar {
    key: string
    value: string
    sensitive: boolean
  }

  /** 工具扩展配置 */
  interface ToolSettings {
    envVars?: ProjectEnvVar[]
  }

  /** 项目扩展配置 */
  interface ProjectSettings {
    /** 项目普通会话默认使用的档案名；未设置时用 work。 */
    defaultAgent?: string
    enabledTools?: string[]
    /** 这个项目里新会话缺省启用哪几个知识库（用户库名 / 保留名 `project`）；没设过 = 全部用户库 + 项目库 */
    knowledgeBases?: string[]
    tool?: ToolSettings
  }

  /** 项目类型 */
  interface Project {
    id: string
    name: string
    path: string
    /** 项目提示词（纯文本；档案的提示词块里有 project_prompt 的 agent 会收到） */
    systemPrompt: string
    settings: ProjectSettings
    archivedAt: number
    createdAt: number
    updatedAt: number
  }

  /** 模型相关元数据 */
  interface SessionModelMetadata {
    thinkingLevel?: string
  }

  /** 会话级配置（canonical shared shape; no legacy provider/model row fields） */
  type SessionSettings = import('@shuvix/app-storage').SessionSettings

  /** 会话类型（corresponds to `sessions` table） */
  type Session = import('@shuvix/app-storage').Session

  /** 会话完整信息（含计算属性） */
  type SessionInfo = Session & {
    /** 项目工作目录（由后端填充） */
    workingDirectory?: string | null
  }

  // ---- 消息相关类型（从 shared 统一引用，消除重复定义） ----
  type ImageMeta = import('@shuvix/chat-protocol/types/chatMessage').ImageMeta
  type UsageInfo = import('@shuvix/chat-protocol/types/chatMessage').UsageInfo
  type MessageMetadata = import('@shuvix/chat-protocol/types/chatMessage').MessageMetadata
  type UserTextMeta = import('@shuvix/chat-protocol/types/chatMessage').UserTextMeta
  type AssistantMeta = import('@shuvix/chat-protocol/types/chatMessage').AssistantMeta
  type AssistantBlock = import('@shuvix/chat-protocol/types/chatMessage').AssistantBlock
  type AssistantToolBlock = import('@shuvix/chat-protocol/types/chatMessage').AssistantToolBlock
  type MessageBase = import('@shuvix/chat-protocol/types/chatMessage').MessageBase
  type UserTextMessage = import('@shuvix/chat-protocol/types/chatMessage').UserTextMessage
  type AssistantMessage = import('@shuvix/chat-protocol/types/chatMessage').AssistantMessage
  type ErrorEventMessage = import('@shuvix/chat-protocol/types/chatMessage').ErrorEventMessage
  type ChatMessage = import('@shuvix/chat-protocol/types/chatMessage').ChatMessage

  /** 提供商类型 */
  // 单一源在 @shuvix/chat-protocol/types/provider；此处仅作全局别名，供 renderer 免 import 使用
  type ProviderInfo = import('@shuvix/chat-protocol/types/provider').ProviderInfo
  type ProviderModelInfo = import('@shuvix/chat-protocol/types/provider').ProviderModelInfo
  type AvailableModel = import('@shuvix/chat-protocol/types/provider').AvailableModel

  /** 配置项元数据（设置 key / 项目字段共用） */
  interface ConfigMeta {
    labelKey: string
    desc: string
  }

  /** 安全策略单条规则（与 agent-runtime security 的 PolicyRuleSpec 对齐，序列化安全） */
  /** 结构化条件（键即 CEL 路径；列表内 OR、字段间 AND，再与 match AND） */
  type PolicyConditionsInfo = Partial<
    Record<'subject.kind' | 'action' | 'object.type' | 'env.host' | 'tool.name', string[]>
  >

  interface PolicyRuleInfo {
    /** 强弱 deny > force-ask > force-allow > ask > allow（force- 压过不带前缀的同名档） */
    effect: 'allow' | 'force-allow' | 'ask' | 'force-ask' | 'deny'
    /** 规则级结构化条件；与策略级 scope 取交后与 match AND */
    conditions?: PolicyConditionsInfo
    /** CEL 匹配表达式（对整份请求文档求值）；省略 = 结构化条件即全部条件 */
    match?: string
  }

  /** 安全策略元信息（文件系统驱动；与主进程 PolicyListItem 对齐） */
  interface PolicyInfo {
    name: string
    /** 显示名（shuvix-displayName；缺省 = name；内置策略按当前界面语言） */
    displayName: string
    /** 一句话摘要（内置策略按当前界面语言） */
    description: string
    /** 策略级共同条件（shuvix-policy-scope）—— AND 进本策略每条规则 */
    scope?: PolicyConditionsInfo
    /** 策略级 let 绑定（名字 → CEL 值表达式，装配时求值、注入规则 match 上下文） */
    lets?: Record<string, string>
    rules: PolicyRuleInfo[]
    /** 正文 —— 纯人读说明（Rationale），引擎不评估 */
    body: string
    source: 'builtin' | 'user'
    /** 用户策略文件路径（内置为空串） */
    basePath: string
    /** 被同名遮蔽、当前不生效（被用户策略压过的内置，或同名用户文件里没胜出的那几份；仅展示） */
    overridden?: boolean
    /** 压过它的那份用户文件的文件名 */
    overriddenBy?: string
    /** 对象 id（shuvix-id；内置为 policy:builtin:<name>） */
    objectId?: string
    /** 这一行有禁用开关（持有确有其物的内置安全策略 id） */
    disableable?: boolean
    /** 被用户停用（内置安全策略的停用开关，存在 ShuviX 里）—— 不参与装配 */
    disabled?: boolean
  }

  /**
   * 无法解析的用户策略文件（设置页「无法解析」分组，点开就是它的笔记本）。
   * 身份是文件名 —— 它解析不出 name，删除走 policy.deleteByFile。
   */
  interface InvalidPolicyFile {
    fileName: string
    /** 解析器给出的人读原因（多条以换行连接） */
    error: string
  }

  /** Hook 元信息（文件系统驱动；与主进程 HookListItem 对齐） */
  interface HookInfo {
    name: string
    /** 显示名（shuvix-displayName；缺省 = name） */
    displayName: string
    /** 一句话摘要 */
    description: string
    /** 派发的 agent 名（shuvix-hook-agent） */
    agent: string
    /** 绑定的埋点 id 列表（至少一条） */
    triggers: string[]
    source: 'builtin' | 'user'
    /** 用户文件路径（内置为空串） */
    basePath: string
    /** 被同名遮蔽、当前不生效（被用户 hook 压过的内置，或同名用户文件里没胜出的那几份；仅展示） */
    overridden?: boolean
    /** 压过它的那份用户文件的文件名 */
    overriddenBy?: string
    /** 对象 id（shuvix-id；内置为 hook:builtin:<name>） */
    objectId?: string
    /** 这一行有禁用开关（持有确有其物的内置 hook id） */
    disableable?: boolean
    /** 被用户停用（内置 hook 的停用开关，存在 ShuviX 里）—— 不触发 */
    disabled?: boolean
  }

  /** 无法解析的用户 hook 文件（结构非法），删除走 hook.deleteByFile */
  interface InvalidHookFile {
    fileName: string
    /** 人读原因：解析器拒绝原因 */
    error: string
  }

  /**
   * Bot 列表项（`~/.shuvix/bots/<name>.md`）。只有身份三项 —— 没有管线、没有槽位、没有工具与模型
   * （那些由基座档案 `bot` 统一规定）；正文不外传，编辑就是打开它的笔记本会话（bot.openNote）。
   */
  interface BotInfo {
    name: string
    displayName: string
    description: string
    /** 文件路径 */
    basePath: string
    /** bots 目录下的文件名 —— 笔记本会话按它认（名字随编辑在变，文件名不变） */
    fileName: string
    /** 这个 bot 自己的知识库 bundle id（`bots/<key>`）；身份算不出 key 就没有 */
    knowledgeBundle?: string
  }

  /** 同名的另一份压过了它、当前不生效的 bot 文件（侧栏照常列出，换一种样子；按文件名删除） */
  interface ShadowedBotInfo extends BotInfo {
    /** 压过它的那份文件的文件名 */
    shadowedBy: string
  }

  /** 无法解析的 bot 文件，按文件名打开（bot.openNote）/ 删除（bot.deleteByFile） */
  interface InvalidBotFile {
    fileName: string
    /** 人读原因：解析器的拒绝理由 */
    error: string
  }

  /** 无法解析的用户 agent 档案文件（设置页「无法解析」分组），删除走 subAgent.deleteByFile */
  interface InvalidAgentFile {
    fileName: string
    /** 人读原因：读取失败或解析器的拒绝理由 */
    error: string
  }

  /** Sub-agent 元信息（文件系统驱动；与主进程 AgentProfile 对齐） */
  interface SubAgentInfo {
    name: string
    displayName: string
    description: string
    systemPrompt: string
    tools: string[]
    /** 指定模型（`shuvix-model`）：`<modelId>` 或 `<provider>/<modelId>`；省略 = 跟随会话 */
    model?: string
    /** 被同名遮蔽、当前不生效（被自定义档案压过的内置，或同名自定义文件里没胜出的那几份；仅设置页展示） */
    overridden?: boolean
    /** 压过它的那份自定义文件的文件名 */
    overriddenBy?: string
    /** 正文之后追加哪几块（shuvix-prompt-blocks）；空 = 不追加 */
    promptBlocks: string[]
    source: 'builtin' | 'user'
    basePath: string
  }

  /** 暴露给 Renderer 的 API 类型 */
  interface ShuviXAPI {
    app: {
      /** 当前运行平台 */
      platform: 'darwin' | 'win32' | 'linux' | 'web'
      /** 宿主可选能力矩阵；缺省表示全开（桌面 / 远程 Web） */
      capabilities?: Partial<HostCapabilities>
      openSettings: (tab?: string) => Promise<{ success: boolean }>
      /** 带草稿打开会话：主窗口切到它，草稿等它来取（web：本标签页回到聊天并带着草稿） */
      openSessionWithDraft: (params: {
        sessionId: string
        draft: string
      }) => Promise<{ success: boolean }>
      /** 取走一条会话待填进输入框的草稿（没有 → null） */
      takeSessionDraft: (sessionId: string) => Promise<string | null>
      /** 用系统默认浏览器打开外部链接 */
      openExternal: (url: string) => Promise<{ success: boolean }>
      /** 用系统文件管理器打开指定文件夹 */
      openFolder: (folderPath: string) => Promise<{ success: boolean }>
      /** 在系统文件管理器中定位并选中该文件（与 openFolder 不同：会高亮文件本身） */
      revealPath: (filePath: string) => Promise<{ success: boolean }>
      /** 调整主窗口宽度（delta > 0 变宽，< 0 变窄） */
      adjustWindowWidth: (delta: number) => Promise<void>
      /** 设置浏览器面板宽度偏移（保存窗口尺寸时扣除） */
      setBrowserOffset: (offset: number) => Promise<void>
      /** 通知主进程渲染已就绪，可以显示窗口 */
      windowReady: () => void
      onNewChat: (callback: () => void) => () => void
      onNewProject: (callback: () => void) => () => void
      /** 应用版本号 */
      getVersion: () => Promise<string>
      /** 在调用方窗口上弹出文件夹选择对话框；取消（或没有窗口）→ null */
      openDirectoryDialog: () => Promise<string | null>
      /** 文件在本机的绝对路径（拿不到 → 空串）。只有桌面 preload 给，web 客户端里没有 */
      pathForFile?: (file: File) => string
    }
    agent: {
      init: (params: AgentInitParams) => Promise<AgentInitResult>
      prompt: (params: AgentPromptParams) => Promise<{ success: boolean }>
      subAgentPrompt: (params: AgentSubAgentPromptParams) => Promise<{ success: boolean }>
      subSessionDestroy: (subSessionId: string) => Promise<{ success: boolean }>
      subSessionInterrupt: (subSessionId: string) => Promise<{ success: boolean }>
      steer: (params: AgentSteerParams) => Promise<{ success: boolean }>
      followUp: (params: AgentFollowUpParams) => Promise<{ success: boolean }>
      withdrawQueued: (
        params: AgentWithdrawQueuedParams
      ) => Promise<{ result: WithdrawQueuedResult; input?: WithdrawnInput }>
      abort: (sessionId: string) => Promise<{ success: boolean }>
      /** 继续被中断的工作（等这一轮落定才回；失败 → success:false + error/code） */
      continue: (sessionId: string) => Promise<AgentContinueResult>
      /** 切换模型（有 Agent 运行时就当场重配它；那个 agent 用不了这个模型则拒绝，success: false） */
      setModel: (params: AgentSetModelParams) => Promise<{ success: boolean }>
      /** 预判一次模型 / 扩展能力改动会不会让提示词缓存失效（只读） */
      previewChange: (params: AgentPreviewChangeParams) => Promise<AgentChangePreview>
      /** 一条还没建的会话会跑在什么模型 / 思考档位上（只读；欢迎页的选择器用） */
      newSessionDefaults: (
        params: AgentNewSessionDefaultsParams
      ) => Promise<AgentNewSessionDefaults>
      /** 冻结的系统提示词与此刻的来源比一比（只读）：哪几段的来源改了 */
      systemPromptStatus: (sessionId: string) => Promise<SystemPromptStatus>
      /** 单个会话的完整上下文快照（只读）：容量、构成、缓存、压缩与系统提示词来源 */
      contextStatus: (sessionId: string) => Promise<SessionContextStatus>
      /** 按需读取单个系统提示词段落的冻结/最新差异（只读） */
      systemPromptDiff: (
        sessionId: string,
        key: import('@shuvix/chat-protocol/systemPromptStatus').SystemPromptSectionKey
      ) => Promise<SystemPromptSectionDiff | null>
      /** 重建系统提示词：删掉冻结的那份，下一条消息重新渲染（会话在跑 → busy） */
      rebuildSystemPrompt: (sessionId: string) => Promise<RebuildSystemPromptResult>
      /** 手动触发上下文压缩（`/compact [重点]`）：仅空闲态可用 */
      compact: (params: AgentCompactParams) => Promise<AgentCompactResult>
      /** 各会话此刻挂着几条询问（只列 > 0 的；窗口重建 / 客户端重连后补侧栏徽标） */
      askCounts: () => Promise<Record<string, number>>
      /** 此刻这一轮无人值守的会话（窗口重建 / 客户端重连后补头部图标） */
      unattended: () => Promise<string[]>
      /** 「我在这儿」：这条会话的这一轮从此有人值守 */
      attend: (sessionId: string) => Promise<{ success: boolean }>
      /** 各会话此刻挂着的询问本身（只列有的；收件箱就地回答 / 批准） */
      pendingInputs: () => Promise<
        Record<string, import('@shuvix/chat-protocol/types/inputRequest').InputRequest[]>
      >
      goalStart: (params: {
        sessionId: string
        objective: string
        secrets?: UserSecret[]
      }) => Promise<GoalStartResult>
      /** 销毁会话的根 Agent 运行时（会话与历史都在，下一条消息重建） */
      destroy: (sessionId: string) => Promise<{ success: boolean }>
      setThinkingLevel: (params: AgentSetThinkingLevelParams) => Promise<{ success: boolean }>
      /** 读取运行时 Agent 对象的实时信息（systemPrompt/工具/模型）；Agent 未创建返回 null，
       *  传 ensure 则先懒创建（不请求 LLM）再取快照 */
      getInfo: (
        sessionId: string,
        options?: { ensure?: boolean }
      ) => Promise<AgentRuntimeInfo | null>
      /** 智能体监控：全部活跃 agent 运行时快照（含派生 agent）。不遍历会话树，可轮询 */
      monitorList: () => Promise<
        import('@shuvix/chat-protocol/types/agentMonitor').AgentMonitorEntry[]
      >
      /** 智能体监控：单条 agent 的完整运行时快照（系统提示词/工具定义/上下文消息数）。
       *  展开某条时拉一次（要重建上下文，不进轮询）；已销毁的 agentId 返回 null */
      monitorDetail: (agentId: string) => Promise<AgentRuntimeInfo | null>
      /**
       * 统一的"用户输入响应"入口。命令询问 / 选择题 / SSH 凭证 / 用户取消都通过该方法路由。
       */
      respondToInput: (params: {
        sessionId: string
        requestId: string
        response: import('@shuvix/chat-protocol/types/inputRequest').InputResponse
      }) => Promise<{ success: boolean }>
      onEvent: (callback: (event: ChatEvent) => void) => () => void
    }
    provider: {
      listAll: () => Promise<ProviderInfo[]>
      listEnabled: () => Promise<ProviderInfo[]>
      getById: (id: string) => Promise<ProviderInfo | undefined>
      updateConfig: (params: ProviderUpdateConfigParams) => Promise<{ success: boolean }>
      toggleEnabled: (params: ProviderToggleEnabledParams) => Promise<{ success: boolean }>
      listModels: (providerId: string) => Promise<ProviderModelInfo[]>
      listAvailableModels: () => Promise<AvailableModel[]>
      listClassifierModels: () => Promise<AvailableModel[]>
      toggleModelEnabled: (
        params: ProviderToggleModelEnabledParams
      ) => Promise<{ success: boolean }>
      syncModels: (
        params: ProviderSyncModelsParams
      ) => Promise<{ providerId: string; total: number; added: number }>
      add: (params: ProviderAddParams) => Promise<ProviderInfo>
      delete: (params: ProviderDeleteParams) => Promise<{ success: boolean }>
      addModel: (params: ProviderAddModelParams) => Promise<{ success: boolean }>
      deleteModel: (id: string) => Promise<{ success: boolean }>
      updateModelCapabilities: (
        params: ProviderUpdateModelCapabilitiesParams
      ) => Promise<{ success: boolean }>
      oauthStatus: (id: string) => Promise<ProviderOAuthStatusInfo>
      oauthLogin: (id: string) => Promise<{ success: boolean; error?: string; cancelled?: boolean }>
      oauthCancel: (id: string) => Promise<{ success: boolean }>
      oauthLogout: (id: string) => Promise<{ success: boolean }>
      oauthAnswer: (params: {
        id: string
        promptId: string
        value: string
      }) => Promise<{ success: boolean }>
      onOAuthEvent: (callback: (event: ProviderOAuthUiEvent) => void) => () => void
    }
    project: {
      list: () => Promise<Project[]>
      listArchived: () => Promise<Project[]>
      getById: (id: string) => Promise<Project | null>
      create: (params: ProjectCreateParams) => Promise<Project>
      update: (params: ProjectUpdateParams) => Promise<{ success: boolean }>
      delete: (params: ProjectDeleteParams) => Promise<{ success: boolean }>
      /** 获取已知项目字段的元数据（labelKey + desc） */
      getKnownFields: () => Promise<Record<string, ConfigMeta>>
      agentOptions: () => Promise<import('@shuvix/chat-protocol/chatApi').ProjectAgentOption[]>
    }
    session: {
      list: () => Promise<Session[]>
      /** 收件箱的已读：全部未读（会话 id → 未读），补种用 */
      unread: () => Promise<
        Record<string, import('@shuvix/chat-protocol/sessionUnread').SessionUnread>
      >
      markRead: (sessionId: string) => Promise<{ success: boolean }>
      markAllRead: () => Promise<{ success: boolean }>
      markUnread: (sessionId: string) => Promise<{ success: boolean }>
      create: (params?: SessionCreateParams) => Promise<Session>
      updateTitle: (params: SessionUpdateTitleParams) => Promise<{ success: boolean }>
      updateProject: (params: SessionUpdateProjectParams) => Promise<{ success: boolean }>
      /** 改扩展能力勾选；有 Agent 运行时就当场重配它（等重配落定才返回） */
      updateEnabledTools: (params: SessionUpdateEnabledToolsParams) => Promise<{ success: boolean }>
      /** 改这条会话启用的知识库（整份替换）；不锁 —— 改完下一次工具调用就生效 */
      updateKnowledgeBases: (
        params: SessionUpdateKnowledgeBasesParams
      ) => Promise<{ success: boolean }>
      updateRuntimeEnv: (params: SessionUpdateRuntimeEnvParams) => Promise<{ success: boolean }>
      /** 这条会话的权限表（派生行先按此刻的设置对账） */
      listAcl: (id: string) => Promise<AclEntry[]>
      grantAcl: (
        params: SessionAclGrantParams
      ) => Promise<{ success: boolean; entry: AclEntry | null }>
      setAclAccess: (params: SessionAclSetAccessParams) => Promise<{ success: boolean }>
      removeAclEntry: (params: SessionAclRemoveParams) => Promise<{ success: boolean }>
      /** 把这条会话复制成一条新会话（整段，或从某条回复分支）；被拒时什么都没建 */
      fork: (params: SessionForkParams) => Promise<SessionForkResult>
      delete: (id: string) => Promise<{ success: boolean }>
      /** 获取单个会话（含计算属性） */
      getById: (id: string) => Promise<SessionInfo | null>
    }
    /** 提议（suggest 工具）：采纳一条 = 那条的话作为用户回复发进会话（会话在跑就是 steer） */
    suggestion: {
      accept: (params: SuggestionAcceptParams) => Promise<AcceptSuggestionResult>
    }
    /** 桌面日历：按 session_day_prompts 开口日查询（扩展无此命名空间） */
    calendar: {
      daysInMonth: (params: { year: number; month: number }) => Promise<string[]>
      sessionsOnDay: (params: { day: string }) => Promise<Session[]>
      firstEntryOnDay: (params: { sessionId: string; day: string }) => Promise<string | null>
      reportDaysInMonth: (params: { year: number; month: number }) => Promise<string[]>
      reportOnDay: (params: { day: string }) => Promise<{ excerpt: string; path: string } | null>
      openReport: (params: { day: string }) => Promise<Session>
      deleteReport: (params: {
        day: string
      }) => Promise<{ deleted: boolean; sessionId: string | null }>
    }
    message: {
      list: (sessionId: string) => Promise<ChatMessage[]>
      /** 压缩前的历史（只读回看）：某条压缩摘要压缩掉的一段，最旧在前 */
      listCompacted: (params: { sessionId: string; compactionId: string }) => Promise<ChatMessage[]>
      /** 压缩前历史中的全部用户消息轻量索引（沿压缩链向上遍历，最旧在前） */
      listCompactedUserIndex: (params: {
        sessionId: string
        compactionId: string
      }) => Promise<import('@shuvix/chat-protocol/types/chatMessage').CompactedUserMessage[]>
      clear: (sessionId: string) => Promise<{ success: boolean }>
      /** 回退到指定消息之前（fork 到它之前、销毁 agent）；`success:false` = 没有可回退的目标，什么都没动 */
      rollback: (params: { sessionId: string; messageId: string }) => Promise<{ success: boolean }>
    }
    settings: {
      getAll: () => Promise<Record<string, string>>
      get: (key: string) => Promise<string | undefined>
      set: (params: SettingsSetParams) => Promise<{ success: boolean }>
      /** 获取已知设置 key 的元数据（labelKey + desc） */
      getKnownKeys: () => Promise<Record<string, ConfigMeta>>
      /** 命令沙箱的状态：supported = 本平台有后端，available = 探测可用，enabled = 设置开关 */
      sandboxStatus: () => Promise<{
        supported: boolean
        available: boolean
        enabled: boolean
        reason?: string
      }>
      /** 列出全部内置系统提示词卡片 */
    }
    httpLog: {
      list: (params?: HttpLogListParams) => Promise<HttpLogSummary[]>
      get: (id: string) => Promise<HttpLog | undefined>
      clear: () => Promise<{ success: boolean }>
    }
    classifierLog: {
      list: (params?: ClassifierLogListParams) => Promise<ClassifierLogSummary[]>
      get: (id: string) => Promise<ClassifierLog | undefined>
      scenes: () => Promise<string[]>
      clear: () => Promise<{ success: boolean }>
    }
    /** 应用日志（main.log）：路径；尾部（带上次的游标 = 只要新增的行） */
    appLog: {
      info: () => Promise<{ path: string }>
      tail: (cursor?: AppLogCursor | null) => Promise<AppLogTail>
    }
    runtime: {
      statuses: (sessionId: string) => Promise<Record<string, RuntimeStatus>>
      destroy: (params: { sessionId: string; runtimeId: string }) => Promise<{ success: boolean }>
    }
    redaction: {
      resolve: (params: {
        sessionId: string
        placeholders: string[]
      }) => Promise<Record<string, RedactionMarkInfo>>
      inspect: (params: {
        sessionId?: string
        provider?: string
        model?: string
        texts: string[]
      }) => Promise<RedactionHint[][]>
    }
    /** `web_search` 的搜索方式设置：密钥只进不出，交回的只有存没存与末四位 */
    webSearch: {
      config: () => Promise<import('../shared/webSearchProviders').WebSearchConfig>
      setKey: (params: {
        provider: string
        apiKey: string
      }) => Promise<import('../shared/webSearchProviders').WebSearchConfig>
      deleteKey: (
        provider: string
      ) => Promise<import('../shared/webSearchProviders').WebSearchConfig>
      /** 用存着的密钥真的搜一次（花一次额度） */
      test: (
        provider: string
      ) => Promise<import('../shared/webSearchProviders').WebSearchTestResult>
    }
    dbCredential: {
      list: () => Promise<Omit<DbCredential, 'password'>[]>
      add: (params: DbCredentialAddParams) => Promise<{ id: string }>
      update: (params: DbCredentialUpdateParams) => Promise<{ success: boolean }>
      delete: (id: string) => Promise<{ success: boolean }>
      testConnection: (
        params: DbCredentialTestParams
      ) => Promise<{ success: boolean; error?: string }>
    }
    sshCredential: {
      list: () => Promise<import('@shuvix/chat-protocol/types/sshCredential').SshCredentialSafe[]>
      add: (
        params: import('@shuvix/chat-protocol/types/sshCredential').SshCredentialAddParams
      ) => Promise<{ id: string }>
      update: (
        params: import('@shuvix/chat-protocol/types/sshCredential').SshCredentialUpdateParams
      ) => Promise<{ success: boolean }>
      delete: (id: string) => Promise<{ success: boolean }>
      testConnection: (
        params: import('@shuvix/chat-protocol/types/sshCredential').SshCredentialTestParams
      ) => Promise<import('@shuvix/chat-protocol/types/sshCredential').SshCredentialTestResult>
    }
    httpCredential: {
      list: () => Promise<import('@shuvix/chat-protocol/types/httpCredential').HttpCredentialSafe[]>
      add: (
        params: import('@shuvix/chat-protocol/types/httpCredential').HttpCredentialAddParams
      ) => Promise<{ id: string }>
      update: (
        params: import('@shuvix/chat-protocol/types/httpCredential').HttpCredentialUpdateParams
      ) => Promise<{ success: boolean }>
      delete: (id: string) => Promise<{ success: boolean }>
      testConnection: (
        params: import('@shuvix/chat-protocol/types/httpCredential').HttpCredentialTestParams
      ) => Promise<import('@shuvix/chat-protocol/types/httpCredential').HttpCredentialTestResult>
    }
    subAgent: {
      list: () => Promise<SubAgentInfo[]>
      save: (params: SubAgentSaveParams) => Promise<{ success: boolean; error?: string }>
      create: (
        params: SubAgentCreateParams
      ) => Promise<{ success: boolean; name?: string; error?: string }>
      delete: (params: { name: string }) => Promise<{ success: boolean; error?: string }>
      /** 目录里无法解析的档案文件（身份是文件名） */
      listInvalid: () => Promise<InvalidAgentFile[]>
      deleteByFile: (params: { fileName: string }) => Promise<{ success: boolean; error?: string }>
      /** md 原文（用户读文件；内置回写等价 md —— 只读查看与覆盖副本初值） */
      getSource: (params: {
        name: string
        source: 'builtin' | 'user'
      }) => Promise<{ text: string } | { error: string }>
      createSource: (params: {
        text: string
      }) => Promise<{ success: boolean; name?: string; error?: string }>
      /** 打开 / 复用一份档案文件的笔记本会话（一文件至多一会话）；回带工作目录 */
      openNote: (params: { fileName: string; title?: string }) => Promise<SessionInfo>
      /**
       * 打开 / 复用一份**内置**档案的只读笔记本 —— 内置 md 随包发布（`Resources/builtin-agents/`），
       * 运行时读的就是它；按名给，当前语言那一版的文件名由主进程挑（与运行时同一次回退）。
       */
      openBuiltinNote: (params: { name: string; title?: string }) => Promise<SessionInfo>
      openFolder: () => Promise<{ success: boolean }>
    }
    policy: {
      list: () => Promise<PolicyInfo[]>
      /** md 原文（用户读文件；内置回写等价 md —— 只读查看与覆盖副本初值） */
      getSource: (params: {
        name: string
        source: 'builtin' | 'user'
      }) => Promise<{ text: string } | { error: string }>
      create: (params: {
        text: string
      }) => Promise<{ success: boolean; name?: string; error?: string }>
      delete: (params: { name: string }) => Promise<{ success: boolean; error?: string }>
      listInvalid: () => Promise<InvalidPolicyFile[]>
      deleteByFile: (params: { fileName: string }) => Promise<{ success: boolean; error?: string }>
      /** 打开 / 复用一份策略文件的笔记本会话（一文件至多一会话）；回带工作目录 */
      openNote: (params: { fileName: string; title?: string }) => Promise<SessionInfo>
      /**
       * 打开 / 复用一份**内置**策略的只读笔记本 —— 内置 md 随包发布（`Resources/builtin-policies/`），
       * 运行时读的就是它；按名给，当前语言那一版的文件名由主进程挑（与运行时同一次回退）。
       */
      openBuiltinNote: (params: { name: string; title?: string }) => Promise<SessionInfo>
      openFolder: () => Promise<{ success: boolean }>
    }
    /** 跟踪项（实验）：收件箱的「跟踪中」一节；手机资料库的「跟踪项」分组 */
    tracking: {
      list: () => Promise<TrackingItem[]>
      openNote: (params: { fileName: string; title?: string }) => Promise<SessionInfo>
      openFolder: () => Promise<void>
      /** 删掉一项（文件 + 它的笔记本会话）；文件本来就不在时 `deleted: false` */
      deleteItem: (params: {
        fileName: string
      }) => Promise<{ deleted: boolean; sessionId: string | null }>
      /** 改状态（只改 frontmatter 的 `status` 一行，宿主提交）；本来就是这个状态时 `changed: false` */
      setStatus: (params: {
        fileName: string
        status: TrackingStatus
      }) => Promise<{ changed: boolean }>
    }
    /** 触发源（实验）：设置 → 触发源页 */
    trigger: {
      status: () => Promise<TriggerSourceStatus[]>
      /** 触发日志，按时间倒序（缺省最近 100 条） */
      logs: (params?: { limit?: number }) => Promise<TriggerLogEntry[]>
      clearLogs: () => Promise<{ success: boolean }>
    }
    bot: {
      /** 合法 + 非法两拨一次取齐（侧栏一次扫描就够） */
      list: () => Promise<{
        /** 生效的 bot（同名裁决的胜出者）—— 绑定会话、新建会话、身份胶囊都只认这一拨 */
        bots: BotInfo[]
        /** 被同名压过、当前不生效的那几份（只给侧栏分组列出来） */
        shadowed: ShadowedBotInfo[]
        invalid: InvalidBotFile[]
        /** 归档了的 bot 名（它们的会话在侧栏里一起藏起来） */
        archived: string[]
      }>
      /** 打开 / 复用一份 bot 文件（合法或解析不过都行）的笔记本会话 */
      openNote: (params: { fileName: string; title?: string }) => Promise<SessionInfo>
      /** 按模板新建一份 bot 文件（名字取第一个没被占用的 my-bot / my-bot-2 ……） */
      createNew: () => Promise<{
        success: boolean
        name?: string
        fileName?: string
        error?: string
      }>
      /** 归档：生效的那份挪进 bots 目录的 `archived/`（会话一起藏起来，能恢复） */
      archive: (params: { name: string }) => Promise<{ success: boolean; error?: string }>
      /** 归档了的 bot（设置 → 已归档 → Bots），各带它名下的会话条数 */
      listArchived: () => Promise<
        Array<{
          name: string
          displayName: string
          description: string
          fileName: string
          sessionCount: number
        }>
      >
      restore: (params: { fileName: string }) => Promise<{ success: boolean; error?: string }>
      /** 删除归档里的一份文件，连同它的会话（同名的另一份还在时只删文件） */
      deleteArchived: (params: {
        fileName: string
      }) => Promise<{ success: boolean; deletedSessions: number; error?: string }>
      /** 删掉一个找不到 bot 文件的名字下的全部会话（这个名字还有主人时拒绝） */
      deleteSessions: (params: {
        name: string
      }) => Promise<{ success: boolean; deletedSessions: number; error?: string }>
      deleteByFile: (params: { fileName: string }) => Promise<{ success: boolean; error?: string }>
      openFolder: () => Promise<{ success: boolean }>
    }
    hook: {
      list: () => Promise<HookInfo[]>
      /** md 原文（用户读文件；内置回 bundle 原文 —— 只读查看与覆盖副本初值） */
      getSource: (params: {
        name: string
        source: 'builtin' | 'user'
      }) => Promise<{ text: string } | { error: string }>
      create: (params: {
        text: string
      }) => Promise<{ success: boolean; name?: string; error?: string }>
      delete: (params: { name: string }) => Promise<{ success: boolean; error?: string }>
      listInvalid: () => Promise<InvalidHookFile[]>
      deleteByFile: (params: { fileName: string }) => Promise<{ success: boolean; error?: string }>
      /** 打开 / 复用一份 hook 文件的笔记本会话（一文件至多一会话）；回带工作目录 */
      openNote: (params: { fileName: string; title?: string }) => Promise<SessionInfo>
      /**
       * 打开 / 复用一份**内置** hook 的只读笔记本 —— 内置 md 随包发布（`Resources/builtin-hooks/`），
       * 运行时读的就是它；按名给，当前语言那一版的文件名由主进程挑（与运行时同一次回退）。
       */
      openBuiltinNote: (params: { name: string; title?: string }) => Promise<SessionInfo>
      openFolder: () => Promise<{ success: boolean }>
    }
    shuvixMd: {
      validate: (params: {
        type: string
        text: string
        name?: string
      }) => Promise<ShuvixMdValidation>
    }
    /** md 扩展元数据（属性卡「ShuviX 设置」条；契约见 chat-protocol mdMeta.ts / ChatApi.mdMeta） */
    mdMeta: {
      get: (params: { sessionId: string }) => Promise<MdMetaNoteView | null>
      setFill: (params: {
        sessionId: string
        objectId: string
        key: string
        value: unknown
      }) => Promise<MdMetaWriteResult>
      unsetFill: (params: {
        sessionId: string
        objectId: string
        key: string
      }) => Promise<MdMetaWriteResult>
      setEnabled: (params: { objectId: string; enabled: boolean }) => Promise<MdMetaWriteResult>
    }
    tools: {
      list: (
        sessionId?: string,
        options?: { profile?: string }
      ) => Promise<
        Array<{
          name: string
          label: string
          hint?: string
          group?: string
          defaultEnabled?: boolean
          serverStatus?: 'connected' | 'disconnected' | 'connecting' | 'error'
          isEnabled?: boolean
          isBuiltin?: boolean
          isWidget?: boolean
          declaredBy?: string
        }>
      >
      presentations: () => Promise<
        Record<
          string,
          {
            icon?: LucideIconName
            iconColor?: ThemeColor
            formItems?: Array<{
              field: string
              label?: string
              renderer?:
                | { type: 'code'; language?: string; wrap?: boolean; lineNumbers?: boolean }
                | { type: 'text' }
            }>
            showUndeclaredFields?: boolean
          }
        >
      >
      definitions: () => Promise<
        Array<{
          name: string
          label: string
          group: string
          icon?: string
          iconColor?: string
          description: string
          parameters: {
            type?: string
            properties?: Record<string, Record<string, unknown>>
            required?: string[]
          }
        }>
      >
    }
    config: {
      buildExportSnapshot: () => Promise<ExportSnapshot>
      buildExportPayload: (options: ExportOptions) => Promise<string>
      parseImportPayload: (encoded: string) => Promise<ConfigSharePayload>
      planImport: (payload: ConfigSharePayload) => Promise<ImportPlan>
      applyImport: (params: {
        payload: ConfigSharePayload
        selection: ImportSelection
      }) => Promise<ImportResult>
    }
    mcp: {
      list: () => Promise<McpServerInfo[]>
      add: (params: McpServerAddParams) => Promise<{ success: boolean; id: string }>
      update: (params: McpServerUpdateParams) => Promise<{ success: boolean }>
      delete: (id: string) => Promise<{ success: boolean }>
      connect: (id: string) => Promise<{ success: boolean; error?: string }>
      disconnect: (id: string) => Promise<{ success: boolean }>
      getTools: (id: string) => Promise<McpToolInfo[]>
    }
    telegram: {
      /** 列出所有已登记的 Bot */
      listBots: () => Promise<TelegramBotInfo[]>
      /** 添加 Bot（自动验证 token） */
      addBot: (params: TelegramBotAddParams) => Promise<TelegramBotInfo>
      /** 更新 Bot 配置 */
      updateBot: (params: TelegramBotUpdateParams) => Promise<{ success: boolean }>
      /** 删除 Bot */
      deleteBot: (id: string) => Promise<{ success: boolean }>
      /** 验证 Bot Token */
      validateToken: (token: string) => Promise<{
        valid: boolean
        username?: string
        id?: number
        error?: string
      }>
    }
    runtimeEnv: {
      /** 列出所有运行环境（含内置 host）、当前默认环境 ID 与各环境实时状态 */
      list: () => Promise<{
        environments: RuntimeEnvironment[]
        defaultEnvironmentId: string
        statuses: Record<string, RuntimeEnvironmentStatus>
      }>
      /** 设置新会话默认运行环境 */
      setDefault: (id: string) => Promise<{ defaultEnvironmentId: string }>
      /** 新建自定义运行环境（如 Unkernel） */
      create: (params: RuntimeEnvironmentCreateParams) => Promise<RuntimeEnvironment>
      /** 更新自定义运行环境配置 */
      update: (params: RuntimeEnvironmentUpdateParams) => Promise<RuntimeEnvironment>
      /** 删除自定义运行环境 */
      delete: (id: string) => Promise<{ success: boolean }>
      /** 准备指定运行环境（下载镜像、首次提取隔离 Node 运行时与初始化磁盘） */
      prepare: (id: string) => Promise<RuntimeEnvironmentStatus>
      /** 离线导入本地镜像文件（打开文件选择对话框） */
      importImage: (distro?: string) => Promise<{ imported: boolean; filePath?: string }>
      /** 启动指定的 Unkernel 运行环境 */
      start: (id: string) => Promise<RuntimeEnvironmentStatus>
      /** 停止指定的 Unkernel 运行环境 */
      stop: (id: string) => Promise<RuntimeEnvironmentStatus>
      /** 订阅运行环境实时状态变更 */
      onStatus: (callback: (status: RuntimeEnvironmentStatus) => void) => () => void
      /** 订阅运行环境列表或默认项变更 */
      onChanged: (callback: () => void) => () => void
    }
    command: {
      /**
       * 获取斜杠命令列表
       * - sessionId 非空：返回项目命令 + 全部 skill 命令
       * - sessionId 为 null：仅返回不依赖项目的命令（欢迎页等无会话场景）
       */
      list: (params: { sessionId: string | null }) => Promise<
        Array<{
          commandId: string
          name: string
          description: string
          template: string
          filePath: string
        }>
      >
    }
    tts: {
      /** TTS 切片合成 — 每片完成通过 onChunk 事件推送 */
      speakOnce: (params: { text: string }) => Promise<void>
      /** 中止当前 TTS 合成 */
      abortTts: () => Promise<void>
      /** 监听合成片段完成事件 */
      onChunk: (callback: (data: { filePath: string; index: number }) => void) => () => void
      /** 获取 Qwen3 本地 TTS 状态 */
      getQwen3Status: () => Promise<{
        ready: boolean
        hasPython: boolean
        hasDeps: boolean
        hasModel: boolean
        modelSizeMB: number | null
        platformSupported: boolean
      }>
      /** 获取 Qwen3 可用语音列表 */
      getQwen3Voices: () => Promise<
        Array<{ id: string; name: string; language: string; gender: string }>
      >
      /** 安装 Qwen3 本地 TTS 环境 */
      setupQwen3: () => Promise<{ success: boolean }>
      /** 中止 Qwen3 安装 */
      cancelSetupQwen3: () => Promise<{ success: boolean }>
      /** 监听 Qwen3 安装进度 */
      onSetupProgress: (
        callback: (progress: { step: string; messageKey: string; percent: number }) => void
      ) => () => void
    }
    download: {
      /** 监听下载进度事件 */
      onProgress: (callback: (progress: DownloadProgress) => void) => () => void
      /** 取消下载任务 */
      cancel: (taskId: string) => Promise<{ success: boolean }>
    }
    bgTask: {
      list: (params: { sessionId: string }) => Promise<TaskInfo[]>
      listAll: () => Promise<TaskInfo[]>
      readLog: (params: {
        toolCallId: string
        fromByte?: number
        maxBytes?: number
      }) => Promise<BgTaskLogChunk>
      stop: (params: { toolCallId: string; force?: boolean }) => Promise<{ success: boolean }>
      dismiss: (params: { toolCallId: string }) => Promise<{ success: boolean }>
      clearDone: (params: { sessionId: string }) => Promise<{ cleared: number }>
      /** 一次 shell 命令调用实际执行的命令（可贴进终端）；没有记录返回 null */
      readInvocation: (params: { sessionId: string; toolCallId: string }) => Promise<string | null>
    }
    terminal: {
      create: (params: {
        cwd?: string
        cols?: number
        rows?: number
        runtimeEnvId?: string
        projectId?: string
        sessionId?: string
      }) => Promise<{ terminalId: string }>
      write: (params: { terminalId: string; data: string }) => void
      resize: (params: { terminalId: string; cols: number; rows: number }) => void
      destroy: (terminalId: string) => Promise<{ success: boolean }>
      onData: (callback: (payload: { terminalId: string; data: string }) => void) => () => void
      onExit: (callback: (payload: { terminalId: string; exitCode: number }) => void) => () => void
    }
    browserView: {
      /** 打开（或聚焦）独立浏览器窗口 */
      openWindow: () => Promise<void>
      /** 浏览器窗口此刻是否建出来且可见（关窗只是隐藏 → false） */
      isWindowOpen: () => Promise<boolean>
      /** 这台电脑上的浏览器宿主：无头运行（headless）时没有浏览器窗口可开；移动端原生壳 interactive = true 表示支持直接唤起实时 WebView */
      hostInfo: () => Promise<{ headless: boolean; interactive?: boolean }>
      /**
       * 用户新开一个 tab（开在前台、成为选中的那页）。`transition`：从地址栏开的（typed = 网址、
       * generated = 搜索），记进历史用
       */
      createTab: (
        url?: string,
        transition?: import('../shared/browserHistory').HistoryTransition
      ) => Promise<string>
      /** 用户关一个 tab（记下地址，reopenClosedTab 能重开） */
      closeTab: (tabId: string) => Promise<void>
      /** 重开最近被用户关掉的页面；没有可重开的回 null */
      reopenClosedTab: () => Promise<string | null>
      /** 选中一个 tab（用户的动作；agent 的动作从不选中） */
      activateTab: (tabId: string) => Promise<void>
      listTabs: () => Promise<
        Array<{
          id: string
          url: string
          title: string
          /** 用户选中的那一页 */
          active: boolean
          cdpAttached: boolean
          cdpIntercepting: boolean
          crashed: boolean
          loading: boolean
          canGoBack: boolean
          canGoForward: boolean
          /** 用户在这个站点上调的缩放（百分比） */
          zoomPercent: number
          /** 最近在这页上动作的会话 */
          agentSessionId?: string
          agentSessionTitle?: string
          /** 开这个 tab 的会话（agent 开的才有） */
          openerSessionId?: string
          /** 内部页面（shuvix://settings …）；url 是它的显示地址 */
          internalPage?: import('../shared/browserInternalPages').InternalPage
          /** 这一页的停靠区（开着才有） */
          devtools?: import('../shared/browserAgentDevtools').DevtoolsDockState
          /** agent 在这一页上记下的 devtool 调用数 */
          agentDevtoolsCalls: number
        }>
      >
      navigate: (
        tabId: string,
        url: string,
        transition?: import('../shared/browserHistory').HistoryTransition
      ) => Promise<void>
      goBack: (tabId: string) => Promise<void>
      goForward: (tabId: string) => Promise<void>
      reload: (tabId: string) => Promise<void>
      stop: (tabId: string) => Promise<void>
      getUrl: (tabId: string) => Promise<string>
      setLayout: (
        entries: Array<{
          tabId: string
          bounds: { x: number; y: number; width: number; height: number }
          /** 量矩形那一刻的窗口尺寸；给了就表示矩形贴着窗口边缘，窗口变时主进程当场重摆（单页视图） */
          viewport?: { width: number; height: number }
          zoom?: number
        }>
      ) => void
      /** 抓 tab 画面（dataURL）；maxWidth 缺省 480（平铺墙的快照） */
      capture: (tabId: string, maxWidth?: number) => Promise<string>
      /** 按站点调页面缩放（同一站点的 tab 一起换） */
      zoom: (tabId: string, direction: 'in' | 'out' | 'reset') => Promise<void>
      /** 把主窗口拉到前面并切到这个会话（提示条上的「查看对话」） */
      openSession: (sessionId: string) => Promise<void>
      /** 打开浏览器窗口并打开设置页（主设置窗口里的「打开浏览器设置」；桌面专属） */
      openSettings: () => Promise<void>
      /** 在浏览器窗口里打开一个内部页面（已经开着就选中它） */
      openInternal: (page: import('../shared/browserInternalPages').InternalPage) => Promise<void>
      /** 证书警告页上的「继续前往（不安全）」：放行这个 tab 刚被挡下的站点；回是否放行了 */
      proceedUnsafe: (tabId: string) => Promise<boolean>
      setVisible: (visible: boolean) => void
      /** 弹层（站点信息气泡、地址栏下拉）那块透明 view 的矩形；null = 关 */
      setPopover: (
        placement: import('../shared/browserPopover').BrowserPopoverPlacement | null
      ) => void
      /** 打开这一页的停靠区、停在某个页签（原生 DevTools / agent 的 devtool） */
      openDevtools: (
        tabId: string,
        panel: import('../shared/browserAgentDevtools').DevtoolsDockPanel
      ) => Promise<void>
      /** 关掉这一页的停靠区 */
      closeDevtools: (tabId: string) => Promise<void>
      /** 原生 DevTools 那块矩形（CSS px）；停靠区没显示「DevTools」页签时传 null */
      setDevtoolsLayout: (
        slot: {
          tabId: string
          bounds: { x: number; y: number; width: number; height: number }
          /** 同 setLayout：DevTools 贴着窗口底边 */
          viewport?: { width: number; height: number }
        } | null
      ) => void
      /** agent 在这一页上的 devtool 调用记录 + 它的网络 / 控制台采集（非浏览器窗口调用回 null） */
      agentDevtools: (
        tabId: string
      ) => Promise<import('../shared/browserAgentDevtools').AgentDevtoolsSnapshot | null>
      /** 清空这一页的调用记录（agent 的采集不动） */
      clearAgentDevtools: (tabId: string) => Promise<void>
      onTabCreated: (
        callback: (payload: { tabId: string; url: string; active: boolean }) => void
      ) => () => void
      onTabClosed: (
        callback: (payload: { tabId: string; activeTabId: string | null }) => void
      ) => () => void
      onTabActivated: (callback: (payload: { tabId: string }) => void) => () => void
      onTabTitleUpdated: (
        callback: (payload: { tabId: string; title: string }) => void
      ) => () => void
      onTabFaviconUpdated: (
        callback: (payload: { tabId: string; favicon?: string }) => void
      ) => () => void
      onTabCdpState: (
        callback: (payload: {
          tabId: string
          cdpAttached: boolean
          cdpIntercepting: boolean
        }) => void
      ) => () => void
      /** agent 在这页上动作了一下（哪个会话） */
      onTabAgent: (
        callback: (payload: { tabId: string; sessionId: string; sessionTitle: string }) => void
      ) => () => void
      /** 这页的用户缩放变了（百分比） */
      onTabZoom: (callback: (payload: { tabId: string; zoomPercent: number }) => void) => () => void
      /** 这页的停靠区开了 / 关了 / 换了页签（关了是 null） */
      onTabDevtools: (
        callback: (payload: {
          tabId: string
          devtools: import('../shared/browserAgentDevtools').DevtoolsDockState | null
        }) => void
      ) => () => void
      /** agent 在这页上的 devtool 调用记录或采集变了（节流过；拿 agentDevtools 去取） */
      onAgentDevtoolsChanged: (
        callback: (payload: { tabId: string; callCount: number }) => void
      ) => () => void
      /** 主进程请外壳做的事（快捷键 ⌘L / ⌘T 之后聚焦地址栏） */
      onCommand: (callback: (payload: { command: 'focusOmnibox' }) => void) => () => void
      onDidStartLoading: (callback: (payload: { tabId: string }) => void) => () => void
      /**
       * 导航：一开始只带地址（地址栏即时反馈）；提交后还带能否后退 / 前进、这个站点上的用户缩放
       */
      onDidNavigate: (
        callback: (payload: {
          tabId: string
          url: string
          canGoBack?: boolean
          canGoForward?: boolean
          zoomPercent?: number
        }) => void
      ) => () => void
      onDidStopLoading: (callback: (payload: { tabId: string }) => void) => () => void
      onDidFailLoad: (
        callback: (payload: {
          tabId: string
          errorCode: number
          errorDescription: string
          url: string
          crashed?: boolean
        }) => void
      ) => () => void
    }
    chromeExtension: {
      status: () => Promise<ChromeExtensionStatus>
      repair: () => Promise<ChromeExtensionStatus>
    }
    browserData: {
      /** 网站列表：Cookie、配额存储、本地存储按网站（可注册域名）分组 */
      listSites: () => Promise<import('../shared/browserSiteData').SiteSummary[]>
      /** 删除一个网站的全部数据 */
      clearSite: (site: string) => Promise<void>
      /** 一个网站的详情；没有数据回 null */
      siteDetails: (site: string) => Promise<import('../shared/browserSiteData').SiteDetails | null>
      /** 按类别删除一个网站的数据 */
      clearSiteCategory: (
        site: string,
        category: import('../shared/browserSiteData').SiteDataCategory
      ) => Promise<void>
      /** 删除一个来源的存储（不含 Cookie） */
      clearOrigin: (origin: string) => Promise<void>
      /** 删除一条 Cookie */
      removeCookie: (cookie: {
        name: string
        domain: string
        path: string
        secure: boolean
      }) => Promise<void>
      clearAll: () => Promise<void>
      /** 站点信息气泡：这页的 cookie 数（含父域）、证书放行状态、所属网站 */
      siteInfo: (
        url: string
      ) => Promise<{ cookieCount: number; certException: boolean; site?: string }>
      /** 清除这个地址带着的 cookie（含父域）与这个 origin 的存储 */
      clearSiteData: (url: string) => Promise<void>
      /** 用户放行过证书错误的站点（直到退出） */
      certExceptions: () => Promise<string[]>
    }
    /** 内置浏览器的历史记录与地址栏的搜索建议（只认浏览器窗口外壳，别处调回空） */
    browserHistory: {
      /** 地址栏建议：用户自己去过的、对得上这段输入的网址，按分数从高到低（agent 打开的不在里面） */
      suggest: (text: string) => Promise<import('../shared/browserHistory').HistorySuggestion[]>
      /** 搜索引擎给的搜索建议；设置里关了、或这段输入不该送（网址、localhost…）时回空 */
      searchSuggest: (
        text: string,
        engine: import('../shared/browserSearchEngines').SearchEngineId
      ) => Promise<string[]>
      /** 历史记录页的一页 */
      list: (
        query: import('../shared/browserHistory').HistoryListQuery
      ) => Promise<import('../shared/browserHistory').HistoryListResult>
      /** 删几行（HistoryItem.key） */
      remove: (keys: string[]) => Promise<void>
      /** 把一个网址从历史里整个删掉 */
      removeUrl: (url: string) => Promise<void>
      /** 删除全部浏览历史 */
      clear: () => Promise<void>
    }
    skill: {
      /** 打开 / 复用一个技能的 SKILL.md 笔记本（一份文件至多一条会话）；内置那份只读 */
      openNote: (params: { name: string; title?: string; envId?: string }) => Promise<SessionInfo>
      list: () => Promise<Skill[]>
      listGrouped: () => Promise<SkillGroup[]>
      /** 仅获取控制面内置技能分组 */
      listBuiltin: () => Promise<SkillGroup[]>
      /** 获取指定运行环境的自定义技能快照 */
      listByEnv: (params?: {
        envId?: string
      }) => Promise<import('../main/types/skill').EnvSkillsResult>
      update: (params: SkillUpdateParams) => Promise<{ success: boolean }>
      deleteDefault: (
        arg: string | { name: string; envId?: string }
      ) => Promise<{ success: boolean }>
      parseMarkdown: (
        text: string
      ) => Promise<{ name: string; description: string; content: string } | null>
      getDefaultDir: (envId?: string) => Promise<string>
      listExternalDirs: (envId?: string) => Promise<SkillDir[]>
      pickExternalDir: () => Promise<{ success: boolean; path?: string; reason?: string }>
      addExternalDir: (
        dir: SkillDir & { envId?: string }
      ) => Promise<{ success: boolean; reason?: string }>
      removeExternalDir: (
        arg: string | { name: string; envId?: string }
      ) => Promise<{ success: boolean }>
      setGroupEnabled: (params: {
        dirName: string
        isEnabled: boolean
        envId?: string
      }) => Promise<{ success: boolean }>
    }
    update: {
      /** 检查更新 */
      check: () => Promise<{ success: boolean }>
      /** 开始下载更新 */
      download: () => Promise<{ success: boolean }>
      /** 安装更新并重启 */
      install: () => Promise<{ success: boolean }>
      /** 获取最后一次更新事件（用于新打开的窗口同步状态） */
      getLastEvent: () => Promise<UpdateEvent | null>
      /** 监听更新状态事件，返回取消监听函数 */
      onEvent: (callback: (event: UpdateEvent) => void) => () => void
    }
    contextMenu: {
      popup: (
        request: import('@shuvix/chat-protocol/types/contextMenu').ContextMenuRequest
      ) => Promise<import('@shuvix/chat-protocol/types/contextMenu').ContextMenuResult>
    }
    widget: {
      list: () => Promise<WidgetSummary[]>
      listArchived: () => Promise<WidgetSummary[]>
      open: (
        id: string
      ) => Promise<
        { success: true; url: string; widget: WidgetSummary } | { success: false; error: string }
      >
      rename: (params: {
        id: string
        name: string
        description?: string
      }) => Promise<{ success: boolean }>
      setArchived: (params: { id: string; archived: boolean }) => Promise<{ success: boolean }>
      delete: (id: string) => Promise<{ success: boolean }>
      getServerStatus: () => Promise<{
        running: boolean
        port: number
        widgetCount: number
        registeredIds: string[]
      }>
      stopServer: () => Promise<{ success: boolean }>
      startWidget: (
        id: string
      ) => Promise<
        { success: true; url: string; buildSuccess: boolean } | { success: false; error: string }
      >
      stopWidget: (id: string) => Promise<{ success: true }>
      pickExportTarget: (params: {
        id: string
      }) => Promise<{ success: true; path: string } | { success: false; reason: string }>
      exportAsVite: (params: {
        id: string
        targetPath: string
      }) => Promise<
        | { success: true; zipPath: string; entryCount: number }
        | { success: false; code: string; error: string }
      >
      revealExport: (zipPath: string) => Promise<{ success: true }>
      /** 导出到服务端的临时目录（web 客户端随后经 `/files/download` 下载；没有保存对话框） */
      exportForDownload: (params: {
        id: string
      }) => Promise<
        | { success: true; zipPath: string; entryCount: number }
        | { success: false; code: string; error: string }
      >
    }
    widgetWindow: {
      /** 在独立窗口打开 widget（已开则聚焦） */
      open: (id: string) => Promise<{ success: true } | { success: false; error: string }>
      /** 关闭指定 widget 的独立窗口 */
      close: (id: string) => Promise<{ success: true }>
      /** 此刻开着独立窗口的 widget，以及给出的 id 里上次选了独立窗口的那些 */
      status: (ids: string[]) => Promise<{ open: string[]; preferWindow: string[] }>
      /** 记下用户在面板里选的打开方式 */
      setPreferWindow: (params: { id: string; value: boolean }) => Promise<{ success: boolean }>
      /** 切换独立窗口"始终置顶" */
      setAlwaysOnTop: (params: { id: string; value: boolean }) => Promise<{ alwaysOnTop: boolean }>
      /** 查询独立窗口"始终置顶"状态 */
      getAlwaysOnTop: (id: string) => Promise<{ alwaysOnTop: boolean }>
    }
    /** 会话 Artifacts —— 引用围栏读内容，会话面板「产物」页列清单 */
    artifact: {
      /** 按名字（或标题）取一件的内容（带 messageId = 那条回复钉住的那一版）；不存在返回 null */
      read: (params: {
        sessionId: string
        name: string
        messageId?: string
      }) => Promise<ArtifactRefContent | null>
      /** 本会话与直接子会话的产物，带版本数与最近一版的时刻 */
      list: (params: { sessionId: string }) => Promise<SessionArtifact[]>
    }
    files: {
      scan: (params: { sessionId: string }) => Promise<{
        paths: string[]
        truncated: boolean
        root: string | null
      }>
      scanDir: (params: { sessionId: string; dir: string; stat?: boolean }) => Promise<{
        files: string[]
        dirs: string[]
        root: string | null
        stats?: Record<string, { size: number; mtime: number }>
      }>
      watch: (params: { sessionId: string; path: string }) => Promise<void>
      unwatch: (params: { sessionId: string; path: string }) => Promise<void>
      read: (params: {
        sessionId: string
        path: string
      }) => Promise<import('@shuvix/chat-protocol/types/filePreview').FileReadResult>
      /** 在独立窗口里打开文件（md → 协作编辑窗口；其余可预览的 → 预览窗口；不支持的回 opened:false + 原因） */
      open: (params: {
        sessionId: string
        path: string
        openedBy?: 'agent' | 'user'
      }) => Promise<import('@shuvix/chat-protocol/types/filePreview').FileOpenResult>
      /** 看图层：把图复制进系统剪贴板（桌面专属） */
      copyImage: (params: { sessionId: string; path: string; name?: string }) => Promise<boolean>
      /** 看图层：另存为对话框（桌面专属） */
      saveImage: (params: {
        sessionId: string
        path: string
        name?: string
      }) => Promise<'saved' | 'cancelled' | 'failed'>
      write: (params: {
        sessionId: string
        path: string
        content: string
      }) => Promise<{ ok: true } | { ok: false; error: string }>
    }
    library: {
      /** 一个文件进库（同样的内容不新建）；网络客户端只能交字节 */
      add: (
        params: import('@shuvix/chat-protocol/fileLibrary').LibraryAddParams
      ) => Promise<import('@shuvix/chat-protocol/fileLibrary').LibraryAddResult>
      /** 文件时间线：库里的文件连同它们所属的会话，新的在前 */
      timeline: () => Promise<import('@shuvix/chat-protocol/fileLibrary').LibraryTimelineResult>
      /** 一件文件此刻在磁盘上的位置；库里没有这件 → null */
      locate: (
        id: string
      ) => Promise<import('@shuvix/chat-protocol/fileLibrary').LibraryFileLocation | null>
      /** 本机的选择文件对话框（可多选）；取消 → null */
      pickFiles: () => Promise<string[] | null>
    }
    knowledge: {
      /** 全部条目（视图形状，不含正文）+ 两个根的绝对路径（root = knowledge-shuvix，userRoot = 用户根）；只读 */
      list: () => Promise<{
        entries: KnowledgeEntry[]
        root: string
        userRoot: string
        /** 库与库内目录的 id（空目录也在其中） */
        dirs: string[]
        /** bundle id → 显示名（项目库：项目当前的名字；内置库：ShuviX） */
        bundleNames: Record<string, string>
        /** bundle id → 绝对目录，只给两个根拼不出来的那些（内置库） */
        bundleDirs: Record<string, string>
      }>
      /** 侧栏「知识库管理员」行：直接查 knowledgeAgentManager 内存中的临时会话列表（不进 session.list） */
      listLibrarians: () => Promise<KnowledgeLibrarianSummary[]>
      openOrCreateLibrarian: (params: { bundle: string }) => Promise<{ sessionId: string }>
      /** 打开条目笔记：一文件至多一笔记本会话，已存在则复用返回；title 为条目显示名 */
      openNote: (params: { path: string; title?: string }) => Promise<Session>
      /** 打开用户知识库根目录（OS 文件管理器；不存在先建） */
      openFolder: () => Promise<{ success: boolean }>
      /** 在文件夹中显示条目文件（条目 id；落不进任何 bundle 的路径忽略） */
      revealFile: (params: { path: string }) => Promise<{ success: boolean }>
      /** 配置界面用：候选知识库 + 这条会话此刻生效的选择（不给 sessionId 只回候选项） */
      baseOptions: (params?: { sessionId?: string }) => Promise<{
        options: { name: string; label: string }[]
        selected: string[]
        explicit: boolean
      }>
      /** 新建用户知识库（用户根下一个目录）；失败回已本地化的 error */
      createBase: (params: { name: string }) => Promise<KnowledgeCreateReply>
      /** 在某个目录（库本身或库里的一层）下新建文件夹 */
      createFolder: (params: { dir: string; name: string }) => Promise<KnowledgeCreateReply>
      /** 在某个目录下新建条目：元数据由宿主拼，文件名按标题派生 */
      createEntry: (params: { dir: string; title: string }) => Promise<KnowledgeCreateReply>
    }
    /** 聊天输入框 @ 引用多源数据（知识库源候选；文件源走 files.scan） */
    mentions: {
      /** 该会话启用库内的知识条目视图（含 knowledge 工具指针 baseName/bundlePath）；未启用任何库返回空 */
      listKnowledgeEntries: (params: { sessionId: string }) => Promise<KnowledgeMentionEntry[]>
      /** 「会话」源：除这一条以外、侧栏看得见的会话（最近活跃的在前） */
      listSessions: (params: { sessionId: string }) => Promise<SessionMentionEntry[]>
    }
    /** 网络访问（局域网里的浏览器用同一套 API；没有认证 —— 设置页把风险写在明面上） */
    network: {
      /** 开关、端口、是否在监听、能打开的地址、连着的客户端、准入策略的状态、最近的拒绝、监听失败的原因 */
      status: () => Promise<import('../shared/network').NetworkStatus>
      /** 开 / 关（关掉 = 停止监听、断开每个客户端）；回改完之后的状态 */
      setEnabled: (enabled: boolean) => Promise<import('../shared/network').NetworkStatus>
      /** 换端口（1024–65535 的整数，否则拒绝）；开着时随即换到新端口重新监听 */
      setPort: (port: number) => Promise<import('../shared/network').NetworkStatus>
    }
    /** 服务端文件系统（web 客户端的目录浏览器、「在文件管理器中打开」的路径） */
    fs: {
      /** 列一个目录下的子目录（不给路径 = 主目录；读不了 → error 带错误码，从不拒绝） */
      listDirectories: (
        params?: import('../shared/serverFs').ListDirectoriesParams
      ) => Promise<import('../shared/serverFs').DirectoryListing>
      /** 在目录浏览器当前位置新建一个子目录 */
      createDirectory: (
        params: import('../shared/serverFs').CreateDirectoryParams
      ) => Promise<import('../shared/serverFs').CreateDirectoryResult>
      /** 「在文件管理器中打开」那几条通道打开的目录（不在就建）/ 条目文件；认不得 → path: null */
      locateFolder: (
        params: import('../shared/serverFs').LocateFolderParams
      ) => Promise<{ path: string | null }>
    }
    events: {
      subscribe: (
        callback: (event: import('@shuvix/chat-protocol/appEvents').AppEvent) => void
      ) => () => void
    }
    /** 视图同步（pi 1.2 / chord2）：承载 chord 链路的渠道（帧带链路 id） */
    sync: import('@shuvix/chat-protocol/sync').SyncLinkChannel
    pinChat: {
      /** 把指定 session 提到悬浮窗口（已悬浮则 focus） */
      pin: (sessionId: string) => Promise<{ success: boolean }>
      /** 取消指定 session 的悬浮，恢复到主窗口 */
      unpin: (sessionId: string) => Promise<{ success: boolean }>
      /** 聚焦指定 session 的悬浮窗口 */
      focus: (sessionId: string) => Promise<{ success: boolean }>
      /** 主动查询当前所有悬浮会话 */
      getState: () => Promise<{ pinnedSessionIds: string[] }>
      /** 切换悬浮窗"始终置顶"特性,false 即让窗口降为普通窗口 */
      setAlwaysOnTop: (params: {
        sessionId: string
        value: boolean
      }) => Promise<{ alwaysOnTop: boolean }>
      /** 查询当前悬浮窗的"始终置顶"状态 */
      getAlwaysOnTop: (sessionId: string) => Promise<{ alwaysOnTop: boolean }>
    }

    notification: {
      /** 上报本窗口当前展示的会话（null = 无）；主进程据此判断是否该弹通知 */
      /** `visible`：网络客户端（浏览器 / 手机）报页面在不在眼前，只用于已读；桌面窗口看焦点，不读它 */
      reportActiveSession: (
        sessionId: string | null,
        visible?: boolean
      ) => Promise<{ success: boolean }>
      /** 取走「通知点击时主窗尚未就绪」暂存的跳转目标（取后即清） */
      consumePendingOpenSession: () => Promise<string | null>
      /** 监听通知点击要求打开的会话；返回取消订阅函数 */
      onOpenSession: (callback: (sessionId: string) => void) => () => void
    }
    /** 协作编辑：主进程把 agent 的 doc_* 工具调用交给正显示着那条笔记本会话的编辑器执行 */
    liveDoc: {
      /** 本窗口的一个编辑器开始显示这条会话的文档（attachId 由编辑器自取）；网络客户端恒为 false */
      attach: (params: { sessionId: string; attachId: string }) => Promise<{ success: boolean }>
      /** 那个编辑器不再显示它 */
      detach: (params: { sessionId: string; attachId: string }) => Promise<{ success: boolean }>
      onRequest: (
        callback: (request: import('@shuvix/chat-protocol/liveDocument').LiveDocRequest) => void
      ) => () => void
      onCancel: (callback: (params: { requestId: string }) => void) => () => void
      respond: (
        requestId: string,
        result: import('@shuvix/chat-protocol/liveDocument').LiveDocResult
      ) => Promise<{ success: boolean }>
    }
  }

  interface WidgetSummary {
    id: string
    name: string
    description: string
    createdAt: number
    updatedAt: number
    lastOpenedAt: number
    archivedAt: number
    /** 用过它的会话所在的项目 id，最近的在前 */
    projectIds?: string[]
    /** 同上，带现在的项目名（只有列表接口给；删掉了的项目没有） */
    projects?: { id: string; name: string }[]
  }

  interface Window {
    api: ShuviXAPI
  }
} // declare global
