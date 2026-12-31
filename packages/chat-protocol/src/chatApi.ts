/**
 * ChatApi —— 可复用聊天前端与后端之间的唯一接口契约（宿主无关）。
 *
 * 这是前↔后端协议的单一来源，与 events.ts(ChatEvent) / types/chatMessage.ts(ChatMessage)
 * 并列。任何宿主（Electron preload 的 window.api、Chrome 扩展的
 * 进程内 adapter）都实现本接口即可驱动 chat-ui。
 *
 * 这里的数据形状（Session / Project / *Params …）是「前端 IPC 视图」，与 main/dao 的
 * DB 行类型平行；Electron 侧通过编译期断言（renderer/src/host/chatApiContract.ts）保证
 * window.api 结构满足本契约，从而零漂移。
 */
import type { GoalStartResult } from '@shuvix/chat-protocol/types/goal'
import type { RebuildSystemPromptResult, SystemPromptStatus } from './systemPromptStatus'
import type { SessionContextStatus, SystemPromptSectionDiff } from './contextStatus'
import type { LucideIconName, ThemeColor } from './theme'
import type { AppEvent } from './appEvents'
import type { ShuvixMdValidation } from './shuvixMdContract'
import type { MdMetaNoteView, MdMetaWriteResult } from './mdMeta'
import type { FileOpenResult, FileReadResult } from './types/filePreview'
import type { ChatMessage, CompactedUserMessage } from './types/chatMessage'
import type { BgTaskLogChunk } from './types/bgTask'
import type { TaskInfo } from './types/task'
import type {
  ProviderInfo,
  ProviderModelInfo,
  AvailableModel,
  ApiProtocol,
  ModelCapabilities,
  ModelCapabilitiesPatch
} from './types/provider'
import type { ThinkingLevel } from './types/thinking'
import type {
  McpServerInfo,
  McpServerAddParams,
  McpServerUpdateParams,
  McpToolInfo
} from './types/mcp'
import type { InputRequest, InputResponse } from './types/inputRequest'
import type { SessionUnread } from './sessionUnread'
import type {
  LibraryAddParams,
  LibraryAddResult,
  LibraryFileLocation,
  LibraryTimelineResult
} from './fileLibrary'
import type { InlineToken } from './types/chatMessage'
import type { KnowledgeMentionEntry } from './knowledge'
import type { ArtifactRefContent, SessionArtifact } from './artifacts'
import type { SessionMentionEntry } from './sessionMention'
import type { ChromeTabBinding } from './chromeTabSession'
import type { SessionForkParams, SessionForkResult } from './sessionFork'
import type { AcceptSuggestionResult, SuggestionAcceptParams } from './suggestions'
import type {
  AclEntry,
  SessionAclGrantParams,
  SessionAclRemoveParams,
  SessionAclSetAccessParams
} from './sessionAcl'
import type { ChatEvent, RuntimeStatus } from './events'
import type {
  ConfigSharePayload,
  ExportOptions,
  ExportSnapshot,
  ImportPlan,
  ImportResult,
  ImportSelection
} from './types/configShare'
import type { SyncLinkChannel } from './sync'
import type { RedactionHint, RedactionMarkInfo, UserSecret } from './utils/redactionPlaceholders'

// ─────────────────────────── 前端 IPC 视图数据形状 ───────────────────────────

export interface SessionModelMetadata {
  thinkingLevel?: string
}

export interface SessionSettings {
  /**
   * 这条会话的扩展能力勾选：`mcp:<server>` 在 agent 档案之上加一台，`-mcp:<server>` 取消档案
   * `shuvix-tools` 声明的一台（记号与读写见 `toolSelection.ts`）。只收这两种条目；技能不在勾选里
   * （启用着的全部上货架），旧会话里存着的 `skill:` 条目不再被认。
   *
   * 新建会话时定下来：项目会话继承项目保存过的扩展能力（项目没保存过就是空，与无项目的会话
   * 一致）、子会话抄父会话。
   * 创建 Agent 时读；运行时存在期间改了（写入口 `session.updateEnabledTools`）当场重配那个 agent。
   * 缺这个键的是改制前的旧会话，首次解析时按同一条继承规则补上。
   */
  enabledTools?: string[]
  /**
   * 这条会话启用了哪几个知识库（用户库的目录名，或保留名 `project` = 本会话所属项目的库）。
   *
   * 与 `enabledTools` 不同，这一份**不落快照、不在创建 Agent 时读死**：知识库是 `resolveBase`
   * 每次调用现查的，所以走一条活的回落链 —— 会话设过用会话的，否则项目设过用项目的，
   * 都没设过就是「全部用户库 +（属于项目时）项目库」。改完立刻生效，运行时存在期间照样可改。
   * 空数组是明确表态「这条会话不接知识库」，与缺键（没设过）不是一回事。
   */
  knowledgeBases?: string[]
  /**
   * 这条会话绑定的 bot（`~/.shuvix/bots/<name>.md`）。有值即为 bot 会话 —— 一条**普通有根会话**：
   * 根 Agent 的档案是基座 `bot`，那份 md 的正文（人设与记忆）经 systemContext 注入它的系统提示词。
   * 创建那一刻定死，不可换绑。判定一律经 `botSession.ts` 的 `isBotSessionSettings` / `boundBotOf`。
   */
  bot?: string
  /**
   * bot 会话（及其子会话、fork）引用的工作项目 id：bot 会话只归属 bot、`projectId` 恒为空，项目只是它干活的
   * 地方 —— 项目的设置照常生效，项目的归档与删除不碰它。判定经 `botSession.ts` 的 `projectContextIdOf`
   */
  workProject?: string
  /** 会话工作目录路径快照（如 Bot 会话绑定的工作项目路径，项目已删除时用于兜底） */
  workingDirectory?: string
  /** 触发器开出来的运行会话（侧栏行首是定时器图标）；只由主进程在创建时写 */
  triggerRun?: boolean
  /**
   * 知识库管理员临时会话标记（knowledgeAgentManager 的纯内存会话）：不进 session.list、档案钉为
   * knowledge-writer、工作目录与启用库收窄到标记指定的目标库。只由主进程写。
   */
  knowledgeLibrarian?: import('./knowledge').KnowledgeLibrarianBinding

  /**
   * 子会话被父级钉下的档案名（session 工具 `create-sub-session` 的 `agent_profile`，如 coding）。
   * 根会话不读它：根 Agent 的档案由会话形态推导 —— 项目会话 `work`、无项目会话 `chat`、
   * 笔记本会话 `notebook`、bot 会话 `bot` —— 没有设置项，也没有会话内切换；旧切换时代写下的戳只是遗留数据。
   */
  agentProfile?: string
  /** 笔记本会话绑定的 md 文件（相对项目根，forward-slash；项目外的文件为绝对路径）；非空即为笔记本会话（根 Agent 钉死 notebook 基座档案，对话经输入卡片的抽屉呈现） */
  notebookPath?: string
  /** 标题最近一次由谁写入：'user' = UI 重命名，'auto' = 自动化（session 工具）。缺省视同 'user' */
  titleOrigin?: 'user' | 'auto'
  /**
   * 这条会话是某个目标的管理员（`/goal`，docs/goal-mode-design.md §16）：值是干活的那条会话的 id —— 管理员是设目标
   * 那一刻从它 fork 出来的。只由主进程在设目标时写；侧栏据此画 ◎，输入框据此不再给 `/goal`
   */
  goalManagerOf?: string
  /** 绑定的运行环境 ID（缺省或 'host' 表示默认宿主机本地运行；实验性功能） */
  runtimeEnvId?: string
  /**
   * Chrome 标签页会话挂着的标签页（用户在那个页上打开了 ShuviX 侧边栏）。有值即为标签页会话；
   * 判定经 `chromeTabSession.ts` 的 `chromeTabOf` / `isChromeTabSessionSettings`。
   */
  chromeTab?: ChromeTabBinding
  /**
   * 这条会话选定的模型（pi-durable 起的运行配置事实源；旧 v3 会话在树上的 model_change 只读）。
   * 选择器直接读写它，无需打开会话存储。
   */
  model?: SessionModelSelection
  /** 这条会话选定的思考档位（同上） */
  thinkingLevel?: ThinkingLevel
  /** 锁镜像：这条会话此刻有没有 agent（权威在会话存储里，这是给界面便宜地读的副本） */
  agentLocked?: boolean
  /** 运行标记：会话存储此刻的运行状态（退出时正忙的会话留着 busy，下次打开报 interrupted） */
  runState?: 'idle' | 'busy' | 'interrupted'
}

/** 会话设置里的模型选择：提供商行 id + 模型 id */
export interface SessionModelSelection {
  provider: string
  modelId: string
}

/**
 * 会话业务记录。
 *
 * 刻意**不含** provider / model / thinkingLevel / systemPrompt ——
 * 这些是「运行配置」，事实源是会话设置（`settings.model` / `settings.thinkingLevel`，
 * 见 SessionSettings）。想读当前值走 `agent.init`，
 * 想改走 `agent.setModel` / `setThinkingLevel`。
 * 扩展能力勾选不属此列：它在 `settings.enabledTools`（见 SessionSettings）。
 */
export interface Session {
  id: string
  title: string
  projectId: string | null
  /**
   * 父会话 ID（null = 顶层会话）。非空即子会话 —— 除了侧栏渲染在父会话下面之外，
   * 与顶层会话完全一致（见 docs/sub-session-design.md）。
   */
  parentId: string | null
  /**
   * 对话内容的存储类型（见 sessionStorageKind.ts）。缺省按 `harness-v3-jsonl` 理解。
   * 存储换代不迁移旧会话：界面按这一列判断一条会话能做什么（例如旧格式只能查看）。
   */
  storageKind?: string
  settings: SessionSettings
  createdAt: number
  /** 账本时间：改 title / projectId / settings 就 bump。日历和侧栏不读它。 */
  updatedAt: number
  /**
   * 用户在这条会话上动过手的时间（毫秒）。新建时 = createdAt；之后只在发消息时写。
   * 点开、改标题、挪项目、改会话设置、补键、自动标题不算。侧栏按它倒序。
   * 桌面日历按 session_day_prompts 落日，不再按这一列；扩展日历仍按它单日落点。
   */
  lastActiveAt: number
}

export interface SessionInfo extends Session {
  workingDirectory?: string | null
}

export interface ProjectEnvVar {
  key: string
  value: string
  sensitive: boolean
}

export interface ToolSettings {
  envVars?: ProjectEnvVar[]
}

export interface ProjectSettings {
  /** 项目普通会话默认使用的档案名；未设置时用 work。 */
  defaultAgent?: string
  /** 这个项目新会话的扩展能力勾选缺省（与会话的同一种记号，含取消档案声明项的 `-<name>`） */
  enabledTools?: string[]
  /** 这个项目里新会话缺省启用哪几个知识库（用户库名 / 保留名 `project`）；没设过 = 全部用户库 + 项目库 */
  knowledgeBases?: string[]
  tool?: ToolSettings
}

export interface Project {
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

/** 配置项元数据（设置 key / 项目字段共用） */
export interface ConfigMeta {
  labelKey: string
  desc: string
}

/** 自动更新事件判别联合 */
export type UpdateEvent =
  | { type: 'checking' }
  | { type: 'up-to-date'; version: string }
  | {
      type: 'available'
      version: string
      releaseDate: string
      releaseNotes?: string | null
      /**
       * 这台 ShuviX 不能自己装更新（无头运行：服务进程没有地方确认安装，装完退出也不会被 systemd 拉起），
       * 要到运行它的电脑上手动更新 —— `command` 是 Linux 上要执行的那条命令（重跑安装脚本），别的平台 null
       */
      manual?: { command: string | null }
    }
  | {
      type: 'downloading'
      percent: number
      bytesPerSecond: number
      transferred: number
      total: number
    }
  | { type: 'ready'; version: string }
  | {
      type: 'error'
      message: string
      /**
       * `restart-required`：这次运行拿不到安装要的管理员权限（Linux deb，进程带着 NoNewPrivs），退出重开就好；
       * 界面显示本地化的说明，而不是 `message`；`timeout`：检查在限定时间内没有结果（网络卡住），界面显示本地化的说明
       */
      code?: 'restart-required' | 'timeout'
    }

/** Telegram Bot 信息（返回给前端，不含 token） */
/** 已登记的 Telegram Bot —— 纯登记信息，无运行时状态（不轮询、不绑定会话） */
export interface TelegramBotInfo {
  id: string
  name: string
  username: string
  allowedUsers: number[]
  createdAt: number
  updatedAt: number
}

// ─────────────────────────── IPC 参数类型 ───────────────────────────

export interface AgentInitParams {
  sessionId: string
}

export interface AgentInitResult {
  success: boolean
  /**
   * 此刻有 Agent 运行时（锁；init 本身不创建）。为真时改模型 / 扩展能力会当场重配那个 agent，改之前界面先
   * 用 `agent.previewChange` 问一句会不会打穿提示词缓存
   */
  created: boolean
  provider: string
  model: string
  capabilities: ModelCapabilities
  modelMetadata: SessionModelMetadata
  workingDirectory: string
  /**
   * 扩展能力勾选原值（`settings.enabledTools`；改制前的旧会话在这次解析里补上）。含此刻不可用的项
   * （未连接的 MCP 等）—— 创建 Agent 时才按可用性过滤，UI 据原值展示与整份替换写入
   */
  enabledTools: string[]
}

/** `agent.newSessionDefaults` 的参数：新会话将建在哪（null / 省略 = 不属于任何项目，同欢迎页直接发送建的那种） */
export interface AgentNewSessionDefaultsParams {
  projectId?: string | null
}

/**
 * 一条**还没建的**会话会跑在什么上：与 `agent.init` 对一条刚建、什么都没选过的会话的回答同一口径 —— 形态基座
 * （项目 → `work`，否则 `chat`）md 声明的 `shuvix-model` / `shuvix-thinking`，没声明（或模型不可用）→ 设置里的默认。
 * 都没有 → provider / model 为空串
 */
export type AgentNewSessionDefaults = Pick<
  AgentInitResult,
  'provider' | 'model' | 'capabilities' | 'modelMetadata'
>

/** Agent 运行时装载的单个工具（直接读自 agent.state.tools，与实际下发给 LLM 的一致） */
export interface AgentRuntimeToolInfo {
  name: string
  label: string
  /** 与发给 LLM 完全一致的工具描述 */
  description: string
  /** 参数名列表（来自参数 JSON Schema 的 properties） */
  parameters: string[]
}

/**
 * Agent 运行时信息快照 —— 由后端直接从**内存中的 Agent 对象**（agent.state）读取，
 * 保证与实际请求 LLM 时使用的 systemPrompt / 工具集 / 模型零漂移。
 * Agent 懒创建（首次发送消息时），未创建时 getInfo 返回 null（除非传 ensure）。
 */
export interface AgentRuntimeInfo {
  systemPrompt: string
  model: {
    provider: string
    id: string
    name: string
    api: string
    contextWindow: number
    maxTokens: number
    reasoning: boolean
    input: string[]
  }
  thinkingLevel: ThinkingLevel
  tools: AgentRuntimeToolInfo[]
  /** Agent 内存上下文中的消息条数 */
  messageCount: number
  isStreaming: boolean
}

export interface ImageContentParam {
  type: 'image'
  data: string
  mimeType: string
}

export interface AgentPromptParams {
  sessionId: string
  text: string
  images?: ImageContentParam[]
  inlineTokens?: Record<string, InlineToken>
  /**
   * 输入框里要藏的值（docs/auto-redaction-design.md §14）：宿主只把它们换成占位符，其余照原样发。带了（哪怕是空数组）
   * = 输入框自己处理过脱敏；不带 = 宿主自动脱敏（没有输入框的来源）
   */
  secrets?: UserSecret[]
  /**
   * 这条消息里添加的文件（宿主上的绝对路径）：发送时写进会话权限表，给会话读权限。非空时这次调用要 admin
   * （与 `session:grantAcl` 同一格，见 channelAccess）
   */
  attachedPaths?: string[]
}

/** 继续与已存在子代理对话：向其追加一轮用户消息（复用该子会话的 Agent 与历史） */
export interface AgentSubAgentPromptParams {
  subSessionId: string
  /** 含内联 Token 标记的展示文本（slash 命令展开为 {{shuvixInlineToken:uid}} 标记 + 参数） */
  text: string
  /** 前端展开的内联 Token（slash 命令等）；后端据此解析发给 Agent 的真实文本并回填消息 metadata */
  inlineTokens?: Record<string, InlineToken>
}

export interface AgentSteerParams {
  sessionId: string
  text: string
  /** 同 `AgentPromptParams.images`：运行中发的话也能带图（排着的那条在视图里只标张数，落下之后是带图的用户消息） */
  images?: ImageContentParam[]
  /**
   * 同 `AgentPromptParams.inlineTokens`：@ 引用、粘贴芯片、斜杠命令在运行中发也保持芯片（显示侧车按幂等键记下，
   * 排队之后落下的那条消息照样认得它）
   */
  inlineTokens?: Record<string, InlineToken>
  /** 同 `AgentPromptParams.secrets` */
  secrets?: UserSecret[]
  /** 同 `AgentPromptParams.attachedPaths` */
  attachedPaths?: string[]
}

/**
 * 追加入队参数 —— 与 steer 同形。
 * 两者的差别只在 pi 把它插进 agent loop 的时机，消息本身完全一致。
 */
export type AgentFollowUpParams = AgentSteerParams

export interface AgentCompactParams {
  sessionId: string
  /** 可选：告诉摘要模型本次压缩需要重点保留什么 */
  instructions?: string
}

export type AgentCompactReason =
  | 'busy'
  | 'interrupted'
  | 'already_compacting'
  | 'nothing_to_compact'
  | 'no_model'
  | 'unsupported'
  | 'closed'
  | 'error'

export type AgentCompactResult =
  | { ok: true }
  | { ok: false; reason: AgentCompactReason; error?: string }

/** 撤回一条排着的用户输入（P3-11）：`submissionId` = 视图 `queue[i].submissionId` */
export interface AgentWithdrawQueuedParams {
  sessionId: string
  submissionId: number
}

/**
 * 撤回的结果（PIN-14）：`aborted` 撤回了；`already_placed` 已经进了转写（撤不回）；`settled` 早就落定；
 * `not_found` 不是这条会话视图队列里的输入（含会话没打开）。
 */
export type WithdrawQueuedResult = 'aborted' | 'already_placed' | 'settled' | 'not_found'

/**
 * 撤回的那条输入本身，交回给界面放回输入框：`text` 是标记态原文（内联 Token 是 `{{…}}` 标记，要藏的值已是占位符），
 * `inlineTokens` 是标记的元数据，`images` 是随它发的图片。只在 `result === 'aborted'` 且宿主还记着它时有 ——
 * 宿主只在内存里记（重启之后撤回的、不是输入框发的，都没有），那时界面退回用视图里那行显示文本。
 */
export interface WithdrawnInput {
  text: string
  inlineTokens?: Record<string, InlineToken>
  images?: ImageContentParam[]
}

export interface AgentSetModelParams {
  sessionId: string
  provider: string
  model: string
}

/** `agent.previewChange` 的参数：想把锁住的 agent 改成什么样（省略的项 = 不变） */
export interface AgentPreviewChangeParams {
  sessionId: string
  /** 扩展能力勾选（整份，与 `session.updateEnabledTools` 同形） */
  enabledTools?: string[]
  /** 模型：provider 行 id 与模型 id 一起给 */
  provider?: string
  model?: string
}

/**
 * 一次改动会不会让提供商的提示词缓存失效（规则见 agent-runtime `durable/reconfigure.ts`）：
 *  - `kept`：下一次请求还能命中模型上次留下的缓存；
 *  - `lost`：不能 —— `reasons` 说为什么（换了模型 / 这个模型不支持在对话中途这样改工具 / 系统提示词变了）；
 *  - `none`：没什么可失去的（没有 agent，或对话里还没有过模型回复）。
 */
export interface AgentChangePreview {
  /** 这条会话此刻有 agent；没有 = 改动在下一次创建时生效 */
  locked: boolean
  cache: 'kept' | 'lost' | 'none'
  reasons: ('model' | 'tools' | 'prompt')[]
  /** 上一次请求的提示词规模（token，输入 + 缓存读写），失效时要按未缓存重算的大约就是这么多；不知道 = 0 */
  promptTokens: number
}

export interface AgentSetThinkingLevelParams {
  sessionId: string
  level: ThinkingLevel
}

export interface ProviderUpdateConfigParams {
  id: string
  name?: string
  apiKey?: string
  baseUrl?: string
  apiProtocol?: ApiProtocol
  metadata?: string
}

export interface ProviderToggleEnabledParams {
  id: string
  isEnabled: boolean
}

export interface ProviderToggleModelEnabledParams {
  id: string
  isEnabled: boolean
}

export interface ProviderSyncModelsParams {
  providerId: string
}

export interface ProviderAddParams {
  name: string
  baseUrl: string
  apiKey: string
  apiProtocol: ApiProtocol
  metadata?: string
}

export interface ProviderDeleteParams {
  id: string
}

export interface ProviderAddModelParams {
  providerId: string
  modelId: string
}

export interface ProviderUpdateModelCapabilitiesParams {
  id: string
  capabilities: ModelCapabilitiesPatch
}

export interface ProjectAgentOption {
  name: string
  label: string
}

export interface ProjectCreateParams {
  defaultAgent?: string | null
  name?: string
  path: string
  systemPrompt?: string
  enabledTools?: string[]
  knowledgeBases?: string[]
  tool?: ToolSettings
  archived?: boolean
}

export interface ProjectUpdateParams {
  defaultAgent?: string | null
  id: string
  name?: string
  path?: string
  systemPrompt?: string
  enabledTools?: string[]
  knowledgeBases?: string[]
  tool?: ToolSettings
  archived?: boolean
}

export interface ProjectDeleteParams {
  id: string
}

export interface SessionCreateParams {
  /** 所属项目 ID（null/缺省 = 临时会话） */
  projectId?: string | null
  /**
   * 父会话 ID —— 提供则创建子会话（projectId 恒随父会话，传了也以父会话为准）。
   * 仅 `session` 工具使用；UI 的新建入口不传。
   */
  parentId?: string
  /** 绑定的 md 文件（相对项目根）；提供则创建笔记本会话 */
  notebookPath?: string
  /** 会话标题；缺省时普通会话用默认标题、笔记本会话用文件 basename */
  title?: string
  /** 绑定的 bot 名；提供则创建 bot 会话（普通有根会话，见 SessionSettings.bot） */
  bot?: string
  /**
   * bot 会话的工作位置：一个项目 id（不给 = 临时工作区）。bot 会话只归属 bot，这个项目记成引用
   * （SessionSettings.workProject），不是项目的成员。不是 bot 会话时不看
   */
  workProject?: string
  /** 显式指定的运行环境 ID（'host' 表示强制本机；缺省时沿用全局默认运行环境） */
  runtimeEnvId?: string
}

export interface SessionUpdateTitleParams {
  id: string
  title: string
}

export interface SessionUpdateProjectParams {
  id: string
  projectId: string | null
}

export interface SessionUpdateEnabledToolsParams {
  id: string
  /** 完整勾选（整份替换，不是增量）；只收 mcp: 条目与它们的取消记号（`-mcp:`），其余被丢弃 */
  enabledTools: string[]
}

export interface SessionUpdateRuntimeEnvParams {
  id: string
  runtimeEnvId: string
}

/** 配置界面用的候选知识库与此刻生效的选择 */
export interface KnowledgeBaseOptionsResult {
  options: { name: string; label: string }[]
  /** 此刻生效的选择：没设过时是回落出来的缺省（全部用户库 +（有项目时）项目库） */
  selected: string[]
  /** 这条会话或它的项目有没有明确设过 */
  explicit: boolean
}

export interface SessionUpdateKnowledgeBasesParams {
  id: string
  /** 完整勾选（整份替换，不是增量）：用户库的目录名，或保留名 `project` */
  knowledgeBases: string[]
}

export interface SettingsSetParams {
  key: string
  value: string
}

export interface TelegramBotAddParams {
  token: string
}

export interface TelegramBotUpdateParams {
  id: string
  name?: string
  token?: string
  allowedUsers?: number[]
}

export interface ToolInfo {
  name: string
  label: string
  hint?: string
  group?: string
  defaultEnabled?: boolean
  serverStatus?: 'connected' | 'disconnected' | 'connecting' | 'error'
  isEnabled?: boolean
  /** 这一项是组件（一个组件一台 MCP 服务器）：label 是它的名字，hint 是它的说明 */
  isWidget?: boolean
  /**
   * 这条 mcp: 项由会话的 agent 档案在 `shuvix-tools` 里声明 —— 值是那个档案的显示名。
   * 档案声明的项缺省勾上，会话可以取消（勾选里写 `-mcp:<server>`）；选择器因此把它画成默认勾上，
   * 悬停时说是谁声明的。
   */
  declaredBy?: string
}

export interface ToolPresentation {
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

export interface SlashCommandInfo {
  commandId: string
  name: string
  description: string
  template: string
  filePath: string
  /** 依赖的工具名（选中命令时自动启用这些工具） */
  requiredTools?: string[]
  /** 命令来源（'project' = .claude/commands/，'skill' = SKILL.md） */
  kind?: 'project' | 'skill'
}

/**
 * 单个内置工具的「发给 LLM」定义 —— name + description + 参数 schema，与 agent 实际下发给模型的一致。
 * 供「LLM 工具」设置页只读展示工具机制（各端共享，数据由各宿主后端按自身运行时枚举）。
 * 不含 MCP 工具（另由 mcp 契约提供）。
 */
/**
 * 平台特定工具所声明的平台（取值同 Node 的 `process.platform`）。
 * 工具没有声明就是全平台可用 —— 这里只列出「只在某些平台上存在」的那一类。
 */
export type ToolPlatform = 'darwin' | 'linux' | 'win32'

export interface BuiltinToolDefinition {
  name: string
  label: string
  group: string
  /**
   * 仅在这些平台上可用（如 bash = macOS / Linux，powershell = Windows）；缺省 = 全平台。
   * 设置页把它画成工具名后的小标签 —— 列表恒展示全部工具，与当前平台无关。
   */
  platforms?: ToolPlatform[]
  /** 折叠图标名（lucide），来自工具 presentation */
  icon?: string
  iconColor?: string
  /** 与发给 LLM 完全一致的工具描述 */
  description: string
  /** 与发给 LLM 完全一致的参数 schema（JSON Schema / TypeBox 序列化后） */
  parameters: {
    type?: string
    properties?: Record<string, Record<string, unknown>>
    required?: string[]
  }
}

// ─────────────────────────── 契约分层 ───────────────────────────
//
// 三层正交契约（见 docs / 设计讨论）：
//
//   SessionChannelApi  ── 「把单个会话同步给某个渠道」所需的最小操作集：看 + 发。
//                         每个端（桌面 / Telegram / 扩展）都实现。纯会话维度，
//                         全部只读或发消息，**不含任何改配置 / 管理类能力**。
//   HostApi            ── 应用级管理能力（provider / project / settings / mcp / pinChat /
//                         update / config，以及所有会改持久状态的方法）。
//                         仅完整宿主（桌面）实现；渠道端取不到 → 相关 UI 自动隐藏。
//   ChannelBindingApi  ── 宿主侧「把会话绑到哪些渠道」（见 ./channelBindingApi.ts）。桌面专属。
//
//   ChatApi = SessionChannelApi & HostApi —— 完整宿主对外暴露的全集（形状与历史一致）。
//
// 渠道端只需实现 SessionChannelApi；chat-ui 对话核心仅依赖它，宿主功能经 getHostApi() 降级。

/** `agent.continue` 的回包：`code` 是运行时的失败分类（no_model / model_error / closed …） */
export interface AgentContinueResult {
  success: boolean
  error?: string
  code?: string
}

/**
 * 单会话渠道契约 —— 渲染并驱动**一个**会话所需的最小后端能力（只读 + 发消息）。
 * 注意：这里**没有**任何 setModel / 改配置 / 新建删除会话 / 应用设置 —— 渠道端无权这些。
 */
export interface SessionChannelApi {
  app: {
    platform: 'darwin' | 'win32' | 'linux' | 'web'
    /** 用系统默认浏览器打开外部链接 */
    openExternal: (url: string) => Promise<{ success: boolean }>
  }
  agent: {
    init: (params: AgentInitParams) => Promise<AgentInitResult>
    prompt: (params: AgentPromptParams) => Promise<{ success: boolean }>
    /** 继续与已存在子代理对话：追加一轮用户消息（fire-and-forget，进展走事件流） */
    subAgentPrompt: (params: AgentSubAgentPromptParams) => Promise<{ success: boolean }>
    /** 销毁子会话：中止其 Agent 循环并从注册表移除（面板里彻底消失）。子代理基础能力，各端必须实现。 */
    subSessionDestroy: (subSessionId: string) => Promise<{ success: boolean }>
    /** 中断子会话：软停止当前生成、保留已产出，子会话以「已完成」收尾。子代理基础能力，各端必须实现。 */
    subSessionInterrupt: (subSessionId: string) => Promise<{ success: boolean }>
    steer: (params: AgentSteerParams) => Promise<{ success: boolean }>
    /** 本轮本应结束时续跑同一次运行（pi followUp 队列） */
    followUp: (params: AgentFollowUpParams) => Promise<{ success: boolean }>
    /**
     * 撤回一条排着的用户输入（P3-11，视图 `queue` 的一行）。从不乐观移除 —— 那一行跟着下一帧视图走。
     */
    withdrawQueued: (
      params: AgentWithdrawQueuedParams
    ) => Promise<{ result: WithdrawQueuedResult; input?: WithdrawnInput }>
    abort: (sessionId: string) => Promise<{ success: boolean }>
    /**
     * 继续被中断的工作（上个进程退出时正在跑的那一轮，P3-12）：等它落定才回。空闲且没被中断 = 无操作
     * （`{ success: true }`）；失败 → `{ success: false, error, code }`。界面不靠它的时机改形态 ——
     * 横幅跟着视图的 `run.state` 走（PIN-17）
     */
    continue: (sessionId: string) => Promise<AgentContinueResult>
    respondToInput: (params: {
      sessionId: string
      requestId: string
      response: InputResponse
      /** 同 `AgentPromptParams.attachedPaths`（「其它」反馈里添加的文件） */
      attachedPaths?: string[]
    }) => Promise<{ success: boolean }>
    onEvent: (callback: (event: ChatEvent) => void) => () => void
  }
  session: {
    /** 只读单个会话（含计算属性）。渠道端不得 list/create/delete/改配置 */
    getById: (id: string) => Promise<SessionInfo | null>
  }
  message: {
    list: (sessionId: string) => Promise<ChatMessage[]>
  }
  runtime: {
    statuses: (sessionId: string) => Promise<Record<string, RuntimeStatus>>
  }
  /**
   * 自动脱敏（docs/auto-redaction-design.md §2.3）：这条会话对照表里这些占位符的类别与真值 —— 界面把占位符渲染成
   * 标记、揭示真值。表里没有的不出现在结果里；有但解不开的只有类别。返回值带机密（远程访问按 admin 判）。
   */
  redaction: {
    resolve: (params: {
      sessionId: string
      placeholders: string[]
    }) => Promise<Record<string, RedactionMarkInfo>>
    /**
     * 输入框的提示（§14.2）：每段文本里按策略会对这个会话的模型藏起来的内容（检测规则与会话已知值一起匹配；用户照原样
     * 发过的不提）。还没有会话时给 provider / model（输入框选着的那个）。不带机密。
     */
    inspect: (params: {
      sessionId?: string
      provider?: string
      model?: string
      texts: string[]
    }) => Promise<RedactionHint[][]>
  }
  /**
   * 后台任务只读面（bash 命令 / 派生 agent / 子会话轮次三类共用）。输出**不经事件总线**
   * —— bash 子进程的 stdout/stderr 由 OS 直接写日志文件，前端要实时输出就按字节范围轮询
   * readLog；任务状态变更走 `bg_task` ChatEvent。见 docs/background-task-hub-design.md。
   */
  bgTask: {
    /** 会话内全部任务（含已结束）—— 挂载 / 切会话时补快照，之后靠事件增量维护 */
    list: (params: { sessionId: string }) => Promise<TaskInfo[]>
    /** 按字节范围读日志；fromByte 省略 = 取尾部窗口 */
    readLog: (params: {
      toolCallId: string
      fromByte?: number
      maxBytes?: number
    }) => Promise<BgTaskLogChunk>
  }
  tools: {
    /**
     * 可选的工具与扩展能力。传 sessionId 时 `declaredBy` 按那条会话的根档案画；没有会话时按
     * `options.profile`（缺省 work）—— 欢迎页传 chat：它直接发送新建的是无项目会话
     */
    list: (sessionId?: string, options?: { profile?: string }) => Promise<ToolInfo[]>
    presentations: () => Promise<Record<string, ToolPresentation>>
    /** 所有内置工具的完整定义（name/description/参数），供设置页只读展示工具机制 */
    definitions: () => Promise<BuiltinToolDefinition[]>
  }
  command: {
    list: (params: { sessionId: string | null }) => Promise<SlashCommandInfo[]>
  }
  /** 工作目录文件浏览（只读）：扫描 + 预览读取 + 单文件内容监听。回写属 HostApi。 */
  files: {
    scan: (params: { sessionId: string }) => Promise<{
      paths: string[]
      truncated: boolean
      root: string | null
    }>
    /**
     * 按目录浅扫描（文件树懒加载用）：dir 为相对工作目录的路径，空串 = 根。
     * 只扫一层（对标 VSCode Explorer 每次展开 resolve 一层）：files 为该目录的直接
     * 子文件（相对工作目录的完整相对路径，forward-slash，后端排序保证确定性，无截断）；
     * dirs 为该目录的直接子目录（尾斜杠形式）。浏览场景所见即磁盘所有 —— 不做
     * .gitignore 过滤（gitignore 语义只留在搜索场景的 scan 全量接口），唯一例外是
     * `.git` 目录不列出。目录不存在时返回空列表。`stat: true` 时另带 `stats`：各个直接子文件的
     * 大小（字节）与修改时刻（ms），读不出的没有条目（手机布局的文件页一行两排用）。
     */
    scanDir: (params: { sessionId: string; dir: string; stat?: boolean }) => Promise<{
      files: string[]
      dirs: string[]
      root: string | null
      stats?: Record<string, { size: number; mtime: number }>
    }>
    read: (params: { sessionId: string; path: string }) => Promise<FileReadResult>
    /** 监听某个已打开文件的内容变更（笔记本 / 预览自动刷新）；变更经 events.subscribe 广播。
     *  仅监听「当前打开的文件」，不监听整个工作目录。无文件系统的渠道端可 no-op。 */
    watch: (params: { sessionId: string; path: string }) => Promise<void>
    unwatch: (params: { sessionId: string; path: string }) => Promise<void>
  }
  /** shuvix 契约 md 的解析器级校验（frontmatter 属性卡消费；两端实现共用 agent-runtime） */
  shuvixMd: {
    validate: (params: { type: string; text: string; name?: string }) => Promise<ShuvixMdValidation>
  }
  /**
   * 聊天输入框 `@` 引用的多源数据（只读）。文件源走 `files.scan`（上面），这里是
   * 「知识库」源：无知识库能力的宿主（扩展）返回空数组 —— provider 不就绪，弹层不出该分区。
   */
  mentions: {
    /** 该会话**启用库**内的知识条目视图（含工具侧库名 + bundle 相对路径指针）；未启用任何库返回空 */
    listKnowledgeEntries: (params: { sessionId: string }) => Promise<KnowledgeMentionEntry[]>
    /**
     * 「会话」源：除这一条以外、侧栏看得见的会话（最近活跃的在前）。没有会话列表的宿主（扩展）省略 ——
     * provider 不就绪，弹层不出该分区
     */
    listSessions?: (params: { sessionId: string }) => Promise<SessionMentionEntry[]>
  }
  /** 通用内部事件订阅（后端发布的会话级/全局状态事件）。见 docs/internal-events.md */
  events: {
    subscribe: (callback: (event: AppEvent) => void) => () => void
  }
  /** 文字转语音 */
  tts: {
    speakOnce: (params: { text: string }) => Promise<void>
    abortTts: () => Promise<void>
    onChunk: (callback: (data: { filePath: string; index: number }) => void) => () => void
  }
  /**
   * 视图同步（pi 1.2 / chord2）：承载 chord 链路的渠道（见 `./sync` 的 `SyncLinkChannel`）。会话 / 派生 agent
   * 的视图经这条链路以「快照 + 增量」到达（chat-ui 的 syncClient 在它上面跑一个 chord 客户端宿主）。
   */
  sync: SyncLinkChannel
}

/**
 * 宿主应用级能力 —— 仅完整宿主（桌面）实现。
 * 含应用管理（provider/project/settings/mcp/pinChat/update/config）
 * 以及一切会改持久状态的方法（会话配置 setter、消息写操作、文件回写、模型切换等）。
 * 渠道端取不到（getHostApi() 返回 null），对应 UI 自动隐藏。
 */
export interface HostApi {
  app: {
    openSettings: (tab?: string) => Promise<{ success: boolean }>
    openFolder: (folderPath: string) => Promise<{ success: boolean }>
    /** 在系统文件管理器中定位并选中该文件（不同于 openFolder：会高亮文件本身） */
    revealPath: (filePath: string) => Promise<{ success: boolean }>
    adjustWindowWidth: (delta: number) => Promise<void>
    setBrowserOffset: (offset: number) => Promise<void>
    windowReady: () => void
    onNewChat: (callback: () => void) => () => void
    onNewProject: (callback: () => void) => () => void
    /**
     * 选一个文件夹（桌面：原生对话框；浏览器里的 web 客户端：列服务端目录的页面内浏览器）；取消 → null。
     * 可选：没有的宿主不显示「选择文件夹」入口
     */
    openDirectoryDialog?: () => Promise<string | null>
    /**
     * 拖进来 / 选中 / 粘贴的文件在本机的绝对路径（拿不到 → 空串，如网页里拖来的）。只有桌面有：别的宿主那里文件
     * 在用户的设备上，运行 agent 的电脑看不到它，输入框就只收图片
     */
    pathForFile?: (file: File) => string
  }
  agent: {
    /**
     * 改会话模型（写会话设置）。会话此刻有 Agent 运行时就当场重配它，从下一次请求起用新模型（运行中也是，
     * 2026-10-26）。锁住的 agent 用不了这个模型（provider 停用 / 模型不在了）→ `success: false`、什么也不写。
     * 会不会打穿提示词缓存先问 `previewChange`。
     */
    setModel: (params: AgentSetModelParams) => Promise<{ success: boolean }>
    /**
     * 一条还没建的会话会跑在什么模型 / 思考档位上（只读）：欢迎页的选择器据此显示「新会话会用的」—— 基座 md
     * 声明的优先于设置里的默认（2026-11-10）。可选：没有的宿主欢迎页照旧显示它手里的那个
     */
    newSessionDefaults?: (params: AgentNewSessionDefaultsParams) => Promise<AgentNewSessionDefaults>
    /**
     * 预判一次模型 / 扩展能力改动会不会让提示词缓存失效（不连服务器、什么也不写）—— 界面据此决定改之前要不要
     * 先问用户。
     */
    previewChange: (params: AgentPreviewChangeParams) => Promise<AgentChangePreview>
    /**
     * 这段对话冻结的系统提示词与此刻的来源比一比（只读，2026-11-06）：系统提示词第一次建 agent 时冻结，之后不再
     * 自己变；来源（agent 档案、CLAUDE.md、项目提示词、知识库、bot 记忆）改了，界面据此提醒用户。可选：没有的宿主
     * 不显示提醒
     */
    systemPromptStatus?: (sessionId: string) => Promise<SystemPromptStatus>
    /**
     * 单个会话的完整上下文快照（只读）：容量占用、自动压缩阈值、构成拆解（系统提示词 / 工具 / 对话 / 工具结果）、
     * Prompt Cache 命中率、压缩次数以及系统提示词各段落的冻结/变更状态。可选：没有的宿主回退到基础用量环
     */
    contextStatus?: (sessionId: string) => Promise<SessionContextStatus>
    /**
     * 按需读取单个系统提示词段落的「冻结 vs 最新」文本与行级 diff（只读）。
     * 未冻结或会话不存在时返回 null。
     */
    systemPromptDiff?: (
      sessionId: string,
      key: import('./systemPromptStatus').SystemPromptSectionKey
    ) => Promise<SystemPromptSectionDiff | null>
    /**
     * 用户点了「重建系统提示词」：删掉冻结的那份（有 agent 一并销毁），下一条消息按此刻的来源重新渲染。会话在跑
     * → `{ success: false, reason: 'busy' }`，什么都不动
     */
    rebuildSystemPrompt?: (sessionId: string) => Promise<RebuildSystemPromptResult>
    /**
     * 手动触发上下文压缩（`/compact [重点]`）：仅在空闲态可用，沿用现有 `keepRecentTokens` 保留区；
     * 上下文不足切点时返回 `{ ok: false, reason: 'nothing_to_compact' }`，不静默无操作。
     */
    compact?: (params: AgentCompactParams) => Promise<AgentCompactResult>
    /**
     * 各会话此刻挂着几条询问（只列 > 0 的）。`ask_count` 是事件，窗口重建、客户端连上来之前发的都错过了，
     * 新来的前端靠这份补侧栏徽标。
     */
    askCounts: () => Promise<Record<string, number>>
    /**
     * 此刻这一轮无人值守的会话（docs/unattended-run-design.md）。`unattended` 是事件，新来的前端靠这份补。
     * 可选：没有它的宿主（Chrome 侧栏）不显示这个状态
     */
    unattended?: () => Promise<string[]>
    /** 「我在这儿」：这条会话的这一轮从此有人值守，之后的询问照常出卡片。可选，同上 */
    attend?: (sessionId: string) => Promise<{ success: boolean }>
    /**
     * 各会话此刻挂着的询问本身（只列有的）：收件箱不打开会话就地回答 / 批准，应答仍走 `respondToInput`。
     * 可选：没有它的宿主（Chrome 侧栏）收件箱只列会话、不摆卡片
     */
    pendingInputs?: () => Promise<Record<string, InputRequest[]>>
    /**
     * 设定目标（`/goal <条件>`，docs/goal-mode-design.md §16）：把 `sessionId` 这条会话 fork 一份作目标的管理员，
     * 替用户把条件原文发进管理员会话；成了交回管理员会话的 id（界面切过去），原会话接着干活
     */
    goalStart: (params: {
      sessionId: string
      objective: string
      secrets?: UserSecret[]
    }) => Promise<GoalStartResult>
    /**
     * 销毁会话的根 Agent 运行时 —— 会话、历史与会话级资源都在，下一条消息按那时的设置重建（正在跑的 run
     * 会被中止）。换模型 / 扩展能力用不着它（那些当场重配）；它是重建运行时的出口：MCP 工具列表变了、沙箱开关
     * 变了。冻结的系统提示词不碰（档案 md 改了要用 `rebuildSystemPrompt`）。等关停落定才返回，前后经 `agent_closing` 广播。没有运行时则无操作（同样回
     * `success: true`）。
     */
    destroy: (sessionId: string) => Promise<{ success: boolean }>
    /** 改思考档位：运行时存在期间照样可改（交给 harness），不存在时直接写树 */
    setThinkingLevel: (params: AgentSetThinkingLevelParams) => Promise<{ success: boolean }>
    /**
     * 读取运行时 Agent 对象的实时信息（systemPrompt/工具/模型）；Agent 未创建返回 null。
     * `ensure: true` 时先按会话配置懒创建 Agent 再取快照 —— 给「没发过消息也要看到 Agent
     * 真实配置」的调用方（如 e2e 的「建 Agent 而不触发 LLM」）用；创建本身不请求 LLM，
     * 会话不存在/创建失败仍返回 null。
     */
    getInfo: (sessionId: string, options?: { ensure?: boolean }) => Promise<AgentRuntimeInfo | null>
  }
  provider: {
    listAll: () => Promise<ProviderInfo[]>
    listEnabled: () => Promise<ProviderInfo[]>
    getById: (id: string) => Promise<ProviderInfo | undefined>
    updateConfig: (params: ProviderUpdateConfigParams) => Promise<{ success: boolean }>
    toggleEnabled: (params: ProviderToggleEnabledParams) => Promise<{ success: boolean }>
    listModels: (providerId: string) => Promise<ProviderModelInfo[]>
    listAvailableModels: () => Promise<AvailableModel[]>
    toggleModelEnabled: (params: ProviderToggleModelEnabledParams) => Promise<{ success: boolean }>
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
  }
  project: {
    list: () => Promise<Project[]>
    listArchived: () => Promise<Project[]>
    getById: (id: string) => Promise<Project | null>
    create: (params: ProjectCreateParams) => Promise<Project>
    update: (params: ProjectUpdateParams) => Promise<{ success: boolean }>
    delete: (params: ProjectDeleteParams) => Promise<{ success: boolean }>
    getKnownFields: () => Promise<Record<string, ConfigMeta>>
    agentOptions?: () => Promise<ProjectAgentOption[]>
  }
  /**
   * 知识库（**桌面独有**）。扩展端不实现 —— 配置界面拿不到候选项，那一节自动不显示，
   * 与它把 `tools.list` 收窄成一项来关掉扩展能力是同一个手法。
   */
  knowledge?: {
    baseOptions: (params: { sessionId?: string }) => Promise<KnowledgeBaseOptionsResult>
  }
  /**
   * md 扩展元数据（**桌面独有**，见 `./mdMeta`）：属性卡的「ShuviX 设置」条读写一份注册表笔记的
   * 补缺值。按笔记本会话认文件，不收路径；写入只有这一个入口，且只由人在界面上触发（不给 agent）。
   * 扩展端不实现 —— 那一条自动不显示。
   */
  mdMeta?: {
    /** 这条会话不是 agent / bot / hook / policy 文件的笔记本 → null */
    get: (params: { sessionId: string }) => Promise<MdMetaNoteView | null>
    /** `objectId` 是渲染进程以为的 id（缓冲区里的）：磁盘上不是它就拒绝，免得写到别的对象上 */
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
    /**
     * 停用 / 启用一个内置安全策略或 hook（按内置 id 认，`<kind>:builtin:<name>`）—— 侧栏行菜单与属性卡共用。
     * 不是能停用的对象（别的类型、用户文件的 UUID、不存在的内置名）→ key-not-allowed
     */
    setEnabled: (params: { objectId: string; enabled: boolean }) => Promise<MdMetaWriteResult>
  }
  /**
   * 会话 Artifacts（**桌面独有**）：```artifact 引用围栏按名字（或标题）取一件的当前内容；不存在 → null。
   * 扩展端没有 artifact 存储，不实现 —— 引用围栏显示「找不到」，会话面板没有「产物」页。
   */
  artifact?: {
    read: (params: {
      sessionId: string
      name: string
      /** 围栏所在回复的消息 id：给了就取那条回复写下时钉住的那一版（没钉过 = 当前内容） */
      messageId?: string
    }) => Promise<ArtifactRefContent | null>
    /** 会话面板「产物」页：本会话与直接子会话的产物（同一会话内最近改过的在前） */
    list: (params: { sessionId: string }) => Promise<SessionArtifact[]>
  }
  /**
   * 提议（`suggest` 工具）：采纳一条 = 那条的话以用户的身份发进会话（会话在跑就是 steer）。可选：Chrome 侧边栏的
   * 通道不带它，那里的提议卡只读、没有按钮
   */
  suggestion?: {
    accept: (params: SuggestionAcceptParams) => Promise<AcceptSuggestionResult>
  }
  /**
   * 桌面日历（按 session_day_prompts：同一会话可出现在多个开口日）。
   */
  calendar?: {
    /** 可见月里有过开口的本地日（YYYY-MM-DD[]）。`month` 为 1–12。 */
    daysInMonth: (params: { year: number; month: number }) => Promise<string[]>
    /** 当天出现过的会话（隐藏项目已过滤） */
    sessionsOnDay: (params: { day: string }) => Promise<Session[]>
    /** 当天 timestamp 最小的用户消息 entryId；没有则 null */
    firstEntryOnDay: (params: { sessionId: string; day: string }) => Promise<string | null>
    /** 可见月里写了日报的本地日（YYYY-MM-DD[]，见 dailyNotes.ts）。`month` 为 1–12。 */
    reportDaysInMonth: (params: { year: number; month: number }) => Promise<string[]>
    /** 那天的日报：没有为 null；有则回摘录（只有模板时为空串）与文件的绝对路径 */
    reportOnDay: (params: { day: string }) => Promise<{ excerpt: string; path: string } | null>
    /** 打开 / 复用那天日报的笔记本会话（还没有就按模板建）；未来的日子被拒绝 */
    openReport: (params: { day: string }) => Promise<Session>
    /**
     * 删掉那天的日报文件（不进废纸篓）连同它的笔记本会话；文件本来就不在时 `deleted: false`。
     * `sessionId` = 删掉的笔记本会话（没有为 null），界面据此把它从列表里拿掉
     */
    deleteReport: (params: {
      day: string
    }) => Promise<{ deleted: boolean; sessionId: string | null }>
  }
  session: {
    list: () => Promise<Session[]>
    /**
     * 收件箱的已读（docs/inbox-read-state-design.md）：全部未读，补种用（之后跟 `session.unreadChanged` 事件）。
     * 可选：没有它的宿主（Chrome 侧栏）不显示已读状态
     */
    unread?: () => Promise<Record<string, SessionUnread>>
    /** 手动标为已读（收件箱的 ✓、会话行菜单） */
    markRead?: (sessionId: string) => Promise<{ success: boolean }>
    /** 收件箱「全部标为已读」 */
    markAllRead?: () => Promise<{ success: boolean }>
    /** 手动标为未读（会话行菜单） */
    markUnread?: (sessionId: string) => Promise<{ success: boolean }>
    create: (params?: SessionCreateParams) => Promise<Session>
    updateTitle: (params: SessionUpdateTitleParams) => Promise<{ success: boolean }>
    updateProject: (params: SessionUpdateProjectParams) => Promise<{ success: boolean }>
    /** 这条会话的权限表（派生行先按此刻的设置对账；见 `sessionAcl.ts`） */
    listAcl: (id: string) => Promise<AclEntry[]>
    /** 手动授予一条路径（来源 user）；会话不在 / 路径不是绝对路径 → success: false */
    grantAcl: (
      params: SessionAclGrantParams
    ) => Promise<{ success: boolean; entry: AclEntry | null }>
    /** 改一行的访问方式（授予的行与工作目录那一行） */
    setAclAccess: (params: SessionAclSetAccessParams) => Promise<{ success: boolean }>
    /** 删一行（只有授予的行） */
    removeAclEntry: (params: SessionAclRemoveParams) => Promise<{ success: boolean }>
    /**
     * 改扩展能力勾选（`settings.enabledTools`，整份替换）。会话此刻有 Agent 运行时就当场重配它 —— 新勾的
     * MCP 在这里惰性连接，等重配落定才返回；从下一次请求起生效（运行中也是，2026-10-26）。会不会打穿提示词
     * 缓存先问 `agent.previewChange`。会话不存在 → `success: false`。
     */
    updateEnabledTools: (params: SessionUpdateEnabledToolsParams) => Promise<{ success: boolean }>
    /**
     * 改这条会话启用的知识库（`settings.knowledgeBases`，整份替换）。与扩展能力不同：**运行时
     * 存在期间照样可改、立刻生效** —— 知识库是工具每次调用现查的，不烤进 Agent 的工具表。
     */
    updateKnowledgeBases: (
      params: SessionUpdateKnowledgeBasesParams
    ) => Promise<{ success: boolean }>
    /** 切换会话绑定的运行环境（空闲态允许；切换前自动解锁并释放旧运行时句柄） */
    updateRuntimeEnv?: (params: SessionUpdateRuntimeEnvParams) => Promise<{ success: boolean }>
    /**
     * 把这条会话复制成一条新会话，放在它旁边（见 `sessionFork.ts`）：缺省带整段当前对话，给了 `messageId`
     * 就从那条回复分支。被拒（`success: false` + 原因）时什么都没建；源会话从不受影响。可选 —— 不提供的
     * 宿主界面上就没有 fork 的入口。
     */
    fork?: (params: SessionForkParams) => Promise<SessionForkResult>
    delete: (id: string) => Promise<{ success: boolean }>
    // 注：updateModelConfig / updateThinkingLevel 已移除 —— 这两项运行配置的唯一事实源是
    // 会话树，改动统一走 agent.setModel / setThinkingLevel（Agent 未创建时后端直接往树上
    // 追加对应 entry）。
  }
  /**
   * 消息写入口已全部移除（AgentHarness 迁移）：消息只能由 harness 在运行中产生并
   * 落成 entry，外部不再能凭空 add / 删单条。剩下的两个都是**结构性**操作：
   *  - clear    清空整棵 entry 树
   *  - rollback 把当前对话换成目标那条用户消息之前的 fork（旧分支留在存储里、不再可见；原 deleteFrom
   *    与之语义重合，已并入）。`success` = 真的回退了：没有可回退的目标（旧格式会话、id 不是条目 id、
   *    目标不在当前对话里）是 `false`，什么都没动 —— 调用方据此不回填草稿、不重发（P3-10b PIN-02）
   */
  message: {
    /**
     * 压缩前的历史（只读回看）：`compactionId`（当前对话里一条压缩摘要消息的 id）压缩掉的那一段，最旧在前。
     * 更早还压缩过 → 以那条压缩的摘要消息开头（拿它的 id 再取就是再往上一段）。认不出 / 旧格式会话 → `[]`。
     * 宿主面：Chrome 侧边栏没有它，那里压缩之前的历史照旧看不到
     */
    listCompacted: (params: { sessionId: string; compactionId: string }) => Promise<ChatMessage[]>
    /**
     * 压缩前历史中的全部用户消息轻量索引（沿压缩链向上遍历所有段，最旧在前）。
     * 供对话历史定位器在不加载完整历史正文的前提下展示与搜索全部历史提问；旧格式 / 认不出 → `[]`。
     */
    listCompactedUserIndex: (params: {
      sessionId: string
      compactionId: string
    }) => Promise<CompactedUserMessage[]>
    clear: (sessionId: string) => Promise<{ success: boolean }>
    rollback: (params: { sessionId: string; messageId: string }) => Promise<{ success: boolean }>
  }
  settings: {
    getAll: () => Promise<Record<string, string>>
    get: (key: string) => Promise<string | undefined>
    set: (params: SettingsSetParams) => Promise<{ success: boolean }>
    getKnownKeys: () => Promise<Record<string, ConfigMeta>>
  }
  /** 配置分享：Provider + MCP 配置导出/导入为可粘贴串 */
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
  runtime: {
    destroy: (params: { sessionId: string; runtimeId: string }) => Promise<{ success: boolean }>
  }
  /**
   * 后台任务的管理动作（渠道端无权）。
   *
   * **没有 write** —— 后台任务的 stdin 是 /dev/null，谁都写不进去。曾经有一条只开给用户的
   * 干涉通道（不开给智能体，因为那等于往一个已被 ask-on-command 批准的 shell 里再喂任意
   * 命令、绕过整道门），后来连用户侧也撤了：没人能可靠判断一个任务是不是正卡在等输入，
   * 那个输入框反而让人以为后台任务支持交互。需要真人参与的命令请在自己的终端里执行。
   * 见 bgTaskService 文件头第 5 点。
   */
  bgTask: {
    /**
     * 所有会话的任务（含已结束）。`bg_task` 是事件，窗口重建、客户端连上来之前发的都错过了，
     * 新来的前端靠这份知道别的会话还有没有任务在跑（侧栏的运行态）。
     */
    listAll: () => Promise<TaskInfo[]>
    /** 停止：先 SIGINT，3 秒未退升级 SIGKILL；force 直接 SIGKILL */
    stop: (params: { toolCallId: string; force?: boolean }) => Promise<{ success: boolean }>
    /** 移除一条已结束的任务（连同日志文件）；运行中的不移除 */
    dismiss: (params: { toolCallId: string }) => Promise<{ success: boolean }>
    /** 清空会话内所有已结束的任务 */
    clearDone: (params: { sessionId: string }) => Promise<{ cleared: number }>
    /**
     * 一次 shell 命令调用实际执行的命令（沙箱包装、shell 参数、额外环境变量都在内），
     * 可直接贴进终端复现；没有记录（旧会话、命令没执行、文件已删）返回 null。
     * 在 HostApi 而不在渠道面：它暴露本机的沙箱规则与路径，且侧边栏的会话没有 shell 工具。
     */
    readInvocation: (params: { sessionId: string; toolCallId: string }) => Promise<string | null>
  }
  /** 文件回写与开窗（属管理类，渠道端无权） */
  files: {
    /**
     * 在独立窗口里打开文件（桌面）：md → 协作编辑窗口，其余可预览的 → 只读预览窗口；
     * 不支持预览的（二进制、超限、读不了）不开窗，回 `{ opened: false, reason }`，发起的窗口给一句轻提示。
     */
    open: (params: {
      sessionId: string
      path: string
      openedBy?: 'agent' | 'user'
    }) => Promise<FileOpenResult>
    /** 看图层：把图复制进这台电脑的剪贴板（桌面专属；web 客户端页面自己读字节） */
    copyImage?: (params: { sessionId: string; path: string; name?: string }) => Promise<boolean>
    /** 看图层：另存为对话框（桌面专属） */
    saveImage?: (params: {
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
  /**
   * 文件库（docs/file-library-design.md）：一个文件进库，交回库里的那件与要写进笔记的 Markdown。
   * 同样的内容已在库里就不新建（`reused`）。网络客户端只能交字节（`kind: 'path'` 一律拒）。
   */
  library?: {
    add: (params: LibraryAddParams) => Promise<LibraryAddResult>
    /** 文件时间线：库里的文件连同它们所属的会话，新的在前 */
    timeline: () => Promise<LibraryTimelineResult>
    /** 一件文件此刻在磁盘上的位置（复制路径、在文件夹中显示）；库里没有这件 → null */
    locate: (id: string) => Promise<LibraryFileLocation | null>
    /** 本机的选择文件对话框（可多选，桌面）；取消、web 客户端 → null（页面自己开文件选择框） */
    pickFiles: () => Promise<string[] | null>
  }
  /** MCP 客户端：服务器 CRUD + 连接控制 + 工具查询 */
  mcp: {
    list: () => Promise<McpServerInfo[]>
    /** 失败时 error 是给人看的原因（名字已被占用、含 `__` …），设置页的对话框原样显示 */
    add: (params: McpServerAddParams) => Promise<{ success: boolean; error?: string }>
    update: (params: McpServerUpdateParams) => Promise<{ success: boolean; error?: string }>
    delete: (id: string) => Promise<{ success: boolean }>
    connect: (id: string) => Promise<{ success: boolean }>
    disconnect: (id: string) => Promise<{ success: boolean }>
    getTools: (id: string) => Promise<McpToolInfo[]>
  }
  pinChat: {
    pin: (sessionId: string) => Promise<{ success: boolean }>
    unpin: (sessionId: string) => Promise<{ success: boolean }>
    focus: (sessionId: string) => Promise<{ success: boolean }>
    getState: () => Promise<{ pinnedSessionIds: string[] }>
    setAlwaysOnTop: (params: {
      sessionId: string
      value: boolean
    }) => Promise<{ alwaysOnTop: boolean }>
    getAlwaysOnTop: (sessionId: string) => Promise<{ alwaysOnTop: boolean }>
  }
  update: {
    check: () => Promise<{ success: boolean }>
    download: () => Promise<{ success: boolean }>
    install: () => Promise<{ success: boolean }>
    getLastEvent: () => Promise<UpdateEvent | null>
    onEvent: (callback: (event: UpdateEvent) => void) => () => void
  }
}

/**
 * 完整宿主契约 = 单会话渠道能力 + 应用级管理能力。
 * 形状与历史 ChatApi 一致（混合命名空间如 app/agent/session/message/runtime/files
 * 由两侧交集合并），故现有消费方无感。
 */
export type ChatApi = SessionChannelApi & HostApi
