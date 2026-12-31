/**
 * 锁 —— 「这条会话有 agent」的显式状态（P1-09；裁决 Mapping #6、Q5、Q7、K1–K21）。
 *
 * durable 没有「运行时对象」可以创建 / 销毁：一个对话靠什么跑，全写在它的 `pi.agent` 文档里。
 * ShuviX 的「agent 存在」于是落成会话文档上的一条**锁记录**（`SessionStateDoc.lock`，权威来源；
 * DB 镜像 `settings.agentLocked` 只为界面便宜地读，经 `onLockChange` 同步）：
 *
 *  - **创建**（下一次发送 / steer / followUp / 自动续跑 / 继续时如果还没锁，K3；或显式 `createAgent()`）：
 *    读一次会话配置 → 解析模型（停用 / 未知 / 没选 → 拒绝，什么都不写，K4/K5）→ 按名单解析按 agent 的
 *    工具（这一刻惰性连 MCP）→ 在提交之外算好冻结的人设（变量表可能做 I/O）→ 重装 `shuvix.builtin`
 *    （沙箱钉子）并装上 `shuvix.agent.<对话>` → **一个提交**里写 `pi.agent`（模型、思考档位、显式扩展
 *    清单、显式工具清单、cwd）、冻结人设（AgentStateDoc）、锁记录。提交失败就把装上的扩展撤回 ——
 *    要么全有，要么全无。
 *  - **锁住期间工具只随重配而变**：MCP 掉线不卸它的工具（调用时原地重连），list_changed 只在下次创建时生效；
 *    思考档位是活的（K9，`pi.agent.thinkingLevel`）。会话的模型与扩展勾选改了 → **重配**（`reconfigure`，
 *    2026-10-26，规则见 `reconfigure.ts`）：一个提交里改 `pi.agent` 的模型与工具、锁记录（必要时人设），从
 *    下一次请求起生效（运行中也是）。锁里已有的工具原样沿用、新工具追加，次序按最小差异排；档案、工作目录、
 *    沙箱钉子不在重配之列（要变就销毁）。重配与创建 / 销毁串行；发送等在途的重配落定再起跑。
 *  - **销毁**（agent 芯片的 X、回退、清空）：忙 / 被中断就先中止（K10），再一个提交删锁、卸掉按 agent
 *    的扩展。`pi.agent` 不清（下一次创建整份覆盖），`shuvix.builtin` 不动（下一次创建重装，K8）。
 *    销毁算一次显式喊停（到下一次用户发送之前不自动续跑）。
 *  - **锁 = 「agent 在本进程里初始化过」**（option A，用户 2026-10-07）：宿主按会话记一份进程内记录
 *    （`SessionProcessRecord.agentInitialized`，LRU 关了再开也还在、换进程即空）；创建、打开时的完整初始化
 *    记下它，销毁 / 清锁撤掉它。
 *  - **重开**（K11/K12 + option A）：打开会话时、在任何续跑 / 发送之前，按存着的锁和进程内记录三选一：
 *    - 本进程里初始化过（LRU 关了再开）：按锁记录重建同一组工具（不读会话配置、不连服务器、不写
 *      `pi.agent`），与从前一样；
 *    - 不是（重启 / 崩溃之后），但有可续的工作（被中断、或有活着的派生子 agent / 工具任务 —— 由会话判定）：
 *      保留锁并**完整初始化**，等同创建那一刻 —— 重建工具、当场连锁记着的 MCP（连不上照样起来），记进
 *      进程内记录；
 *    - 不是，也没有可续的工作（空闲）：一个提交清掉锁（不续跑），什么都不建（连 `shuvix.builtin` 都不建），
 *      镜像对成 false，下一次发送按那时的配置重新创建。
 *    重建失败或锁记录写坏了：会话照样能打开、能看，锁经一个提交清掉（不续跑）并记警告，镜像对成
 *    false，下一次发送重新创建。
 *  - **内置工具是惰性的**：创建时按解析出的钉子装、保留锁时按锁的钉子装、派生 agent（创建 / 重建 / 面板
 *    追问 / 宿主派发）要用而还没装时按根锁的钉子（没锁 = 占位）装（`ensureBuiltin`）。
 *  - **创建与销毁串行**（每会话一把互斥）：并发的创建合流成一次；销毁先取消在途的创建（AbortSignal
 *    一路透传给 ToolHost / MCP 连接，K13）—— 被取消的创建什么都不写，发送当作被中止（`{}`）。
 *
 * 工具次序（K6）由这里拼：内置名按归一名单的次序（只收装了的 / 本平台有的）→ `agent` → `skill` →
 * MCP（服务器一台接一台、台内按工具）→ 宿主的其它按 agent 工具 → 附加工具（先移除同名再追加；root
 * 的锁拒绝附加工具 —— 重开时重建不出来，它们属于派生 agent，phase 2）。扩展清单：`shuvix.builtin`、
 * 段落扩展（`promptExtensionsFor` 的次序）、`shuvix.agent.<对话>` —— 永远显式（durable 的缺省是
 * 「全部已安装的扩展」）。
 */
import type { JsonValue } from '@earendil-works/chord/json'
import { getCurrentTools, type Message } from '@earendil-works/pi-ai'
import {
  configure,
  defineExtension,
  type Conversation,
  type ConversationId,
  type Extension,
  type Harness,
  type HookRegistration,
  type Registry,
  type ToolRegistration
} from '@earendil-works/pi-durable'
import type { AgentKind, PromptBlockTexts, PromptBlocksCtx } from '../agentProfile/promptBlocks'
import { resolveLockModel, type LockModelRefusalKind } from '../models/lockModel'
import type { RuntimeEventSink, RuntimeLogger } from '../types'
import { lockRecordJson, parseLockRecord, type LockRecord } from './agentRecord'
import { normalizeToolNames, resolveThinkingLevel } from './agentSpec'
import { backgroundContext as BG, errorText } from './context'
import { AgentStateDoc, SessionStateDoc, type AgentStateRecord } from './docs'
import { emptyReplyHook } from './emptyReply'
import {
  computeFrozenAgentPrompt,
  forgetFrozenPrompt,
  freezePersona,
  freezeSections,
  personaKeyOf,
  reusableFrozenPrompt,
  type PersonaInput
} from './prompt/persona'
import { INSTRUCTION_FILE_OF_BLOCK } from '@shuvix/chat-protocol/agentPromptBlocks'
import {
  SYSTEM_PROMPT_SECTION_ORDER,
  type StaleSystemPromptSection,
  type SystemPromptSectionKey,
  type SystemPromptStatus
} from '@shuvix/chat-protocol/systemPromptStatus'
import type { SystemPromptSectionDiff } from '@shuvix/chat-protocol/contextStatus'
import { generateDiffString, normalizeToLF } from '../fileTools/editDiff'
import { withoutKnowledgeOutline } from '../knowledge/knowledgeGuide'
import {
  PROMPT_EXTENSION,
  PROMPT_EXTENSION_ORDER,
  PROMPT_SECTION_KEY,
  sectionKeyOf,
  type PromptExtensionName,
  type PromptExtensions
} from './prompt/sections'
import type { SessionProcessRecord } from './processRecord'
import {
  composeReconfiguredTools,
  orderForMinimalDiff,
  predictCacheImpact,
  type CacheImpact
} from './reconfigure'
import type {
  AgentConfig,
  AgentToolSet,
  ModelCatalog,
  ReconfiguredAgentTools,
  ToolHost
} from './seams'

// ─────────────────────────── 名字 ───────────────────────────

/** 内置工具扩展（惰性：创建 agent / 保留锁 / 派生 agent 要用时装，创建 agent 时按沙箱钉子重装） */
export const SHUVIX_BUILTIN_EXTENSION = 'shuvix.builtin'

/** 按 agent 的工具扩展名前缀：`shuvix.agent.<conversationId>` */
export const AGENT_EXTENSION_PREFIX = 'shuvix.agent.'

export function agentExtensionName(conversationId: ConversationId): string {
  return `${AGENT_EXTENSION_PREFIX}${conversationId}`
}

// ─────────────────────────── 锁记录 ───────────────────────────

// 锁记录的类型与校验 / 序列化在 `agentRecord.ts`（与派生 agent 记录共用一个校验器）；这里原样转出
export { lockRecordJson, parseLockRecord, type LockRecord } from './agentRecord'

/**
 * 重开时读 `SessionStateDoc.lock`：只认 root（PIN-08）。`parseLockRecord` 也认 kind `spawned`（派生 agent
 * 记录的锁字段部分），但派生 agent 从不住在会话锁里 —— 重开时那里出现 spawned 按「写坏了」处理（K12）。
 * 只在 `restore()` 用：进程内的提交发布（`observe`）照旧按 `parseLockRecord` 读（提示词 golden 用例
 * 手工写的 spawned 锁靠这一点）。
 */
function parseSessionLock(raw: unknown): LockRecord | undefined {
  const lock = parseLockRecord(raw)
  return lock?.kind === 'root' ? lock : undefined
}

/** 销毁的选项 */
export interface DestroyAgentOptions {
  /**
   * 同时删掉这个对话冻结的系统提示词，下一次上锁按此刻的来源重新渲染（用户点了「重建系统提示词」，
   * `DurableSession.rebuildSystemPrompt`）。没锁也照做。缺省（芯片上的 X、回退、清空、钉档案）不碰它：
   * 历史状态不变（2026-11-06）。
   */
  forgetPrompt?: boolean
}

/** `createAgent()` 的选项 */
export interface CreateAgentOptions {
  /** 附加工具：root 的锁拒绝（K6；派生 agent 的 `next` 等属于 phase 2） */
  extraTools?: readonly ToolRegistration[]
}

/** 重配的结果：有 agent 并且这次真改了它才 `applied`（没 agent = 下一次发送按设置创建，什么都不用做） */
export interface ReconfigureOutcome {
  applied: boolean
  record?: LockRecord
}

/** 预判的结果：`locked = false` = 没有 agent（改动在下一次创建时生效，缓存无从谈起） */
export interface ReconfigurePreview extends CacheImpact {
  locked: boolean
}

export type AgentCreationErrorCode = 'no_model' | 'cancelled' | 'extra_tools' | 'unsupported'

/**
 * 创建 agent 失败的那几种「不是意外」的原因：
 *  - `no_model`：模型选择被拒（K4/K5；`refusal` 给出细分），什么都没写；
 *  - `cancelled`：创建途中被中止 / 销毁（K13），什么都没写 —— 发送当作被中止；
 *  - `extra_tools`：root 的锁带了附加工具（K6）；
 *  - `unsupported`：宿主没实现重配（`ToolHost.reconfigureAgentTools`），锁照旧。
 * 创建与重配共用它。其余失败（ToolHost / 变量表抛错、提交失败）原样上抛。
 */
export class AgentCreationError extends Error {
  constructor(
    readonly code: AgentCreationErrorCode,
    message: string,
    readonly refusal?: LockModelRefusalKind
  ) {
    super(message)
    this.name = 'AgentCreationError'
  }
}

// ─────────────────────────── 工具次序（K6，纯函数） ───────────────────────────

/** 工具名单去掉宿主说这个 agent 用不上的内置工具（见 ResolvedAgentTools.omitBuiltin） */
export function withoutOmittedTools(
  names: readonly string[],
  omitted: readonly string[] | undefined
): string[] {
  return omitted?.length ? names.filter((name) => !omitted.includes(name)) : [...names]
}

/** 按 agent 扩展里的工具：agent → skill → MCP（逐台）→ 宿主其它；同名只留第一个 */
export function agentExtensionTools(set: AgentToolSet): ToolRegistration[] {
  const candidates: (ToolRegistration | undefined)[] = [
    set.agent,
    set.skill,
    ...(set.mcp ?? []).flatMap((entry) => entry.tools),
    ...(set.tools ?? [])
  ]
  const seen = new Set<string>()
  const tools: ToolRegistration[] = []
  for (const tool of candidates) {
    if (tool === undefined || seen.has(tool.name)) continue
    seen.add(tool.name)
    tools.push(tool)
  }
  return tools
}

export interface ComposedAgentTools {
  /** 提供给模型的工具名，按次序 */
  toolNames: string[]
  /** 与 toolNames 一一对应的注册项（同名时按 agent 扩展的那个 —— 后装的扩展赢） */
  tools: ToolRegistration[]
  /** 装进 `shuvix.agent.<对话>` 的工具 */
  agentTools: ToolRegistration[]
}

/**
 * 拼工具次序（K6）：内置名按归一名单次序（只收 `builtin` 里有的）→ agent → skill → MCP 逐台逐个 →
 * 宿主其它 → 附加工具（先移除同名再追加；同名的附加工具只留最后一个）。附加工具只看 `extraTools`
 * 参数，不读 `set.extraTools`（调用方显式传：创建时 `resolved.extraTools`，重建时 `set.extraTools`）。
 * `agent` 只来自 `set.agent` —— 名单里有 `agent` 不会把它带回来，所以不给 `set.agent` 就足以关掉它。
 */
export function composeAgentTools(input: {
  names: readonly string[]
  builtin: readonly ToolRegistration[]
  set: AgentToolSet
  extraTools?: readonly ToolRegistration[]
}): ComposedAgentTools {
  const builtinByName = new Map<string, ToolRegistration>()
  for (const tool of input.builtin)
    if (!builtinByName.has(tool.name)) builtinByName.set(tool.name, tool)
  // 同名的附加工具只留最后一个（PIN-07：与 tools[] 及 durable 的「后者赢」一致，agentTools 里名字唯一）
  const lastExtra = new Map<string, ToolRegistration>()
  for (const tool of input.extraTools ?? []) {
    lastExtra.delete(tool.name)
    lastExtra.set(tool.name, tool)
  }
  const extras = [...lastExtra.values()]
  const extraNames = new Set(lastExtra.keys())
  const agentTools = [
    ...agentExtensionTools(input.set).filter((tool) => !extraNames.has(tool.name)),
    ...extras
  ]
  const agentByName = new Map(agentTools.map((tool) => [tool.name, tool]))
  const toolNames: string[] = []
  const seen = new Set<string>()
  const offer = (name: string): void => {
    if (seen.has(name)) return
    seen.add(name)
    toolNames.push(name)
  }
  // 附加工具的名字从前面各段里拿掉（先移除），在末尾追加
  for (const name of input.names) {
    if (builtinByName.has(name) && !extraNames.has(name)) offer(name)
  }
  for (const tool of agentTools) if (!extraNames.has(tool.name)) offer(tool.name)
  for (const tool of extras) offer(tool.name)
  const tools = toolNames.map((name) => (agentByName.get(name) ?? builtinByName.get(name))!)
  return { toolNames, tools, agentTools }
}

function isDirectShell(tool: ToolRegistration): boolean {
  return (
    (tool.name === 'bash' || tool.name === 'powershell') &&
    !tool.deferred &&
    (tool.callers === undefined || tool.callers.includes('model'))
  )
}

// 只收起模型的直接入口。保留锁里的授权与共享 builtin，让 codemode 和无命令的子 agent 仍可调用。
export function searchToolFilter(
  tools: readonly ToolRegistration[]
): { remove: ToolRegistration[] } | null {
  const shell = tools.some(isDirectShell)
  if (!shell) return null
  const remove = tools.filter((tool) => ['grep', 'glob', 'ls'].includes(tool.name))
  return remove.length ? { remove } : null
}

// 历史声明里没有隐藏项。只重排可见的槽位，避免在首次重配时把隐藏项挪到锁尾，误判锁发生了变化。
function orderAgentTools(
  messages: readonly Message[],
  tools: ToolRegistration[]
): ToolRegistration[] {
  const hidden = searchToolFilter(tools)?.remove ?? []
  const visible = tools.filter((tool) => !hidden.includes(tool))
  const ordered = orderForMinimalDiff(getCurrentTools(messages), visible)
  let index = 0
  return tools.map((tool) => (hidden.includes(tool) ? tool : ordered[index++]!))
}

export function promptToolNames(
  names: readonly string[],
  tools: readonly ToolRegistration[]
): string[] {
  const hidden = searchToolFilter(tools)?.remove ?? []
  return names.filter((name) => {
    if (name === 'bash' || name === 'powershell')
      return tools.some((tool) => tool.name === name && isDirectShell(tool))
    return !hidden.some((tool) => tool.name === name)
  })
}

/**
 * 内置扩展：内置工具 + 宿主的 generation hook（空回复追问）。每个对话都选中它（根对话的锁、派生 agent
 * 的记录），所以 hook 对根对话与派生 agent 一并生效
 */
export function builtinExtension(
  tools: readonly ToolRegistration[],
  hooks: readonly HookRegistration[] = []
): Extension {
  return defineExtension({
    name: SHUVIX_BUILTIN_EXTENSION,
    tools,
    ...(hooks.length === 0 ? {} : { hooks })
  })
}

export function agentExtension(
  conversationId: ConversationId,
  tools: readonly ToolRegistration[]
): Extension {
  return defineExtension({ name: agentExtensionName(conversationId), tools })
}

/**
 * 代码模式下每台 MCP 服务器的独立扩展名（`shuvix.mcp.<对话>.<服务器>`）。
 * 挂上 `Extension.namespace` 后，`codemode` 精简段落只展示各服务器命名空间概览，
 * 具体工具与签名在沙箱内按需通过 `describeNamespace(name)` / `searchTools(query, { namespace })` 查询。
 */
export function mcpServerExtensionName(conversationId: ConversationId, server: string): string {
  return `shuvix.mcp.${conversationId}.${server}`
}

export function mcpServerExtension(
  conversationId: ConversationId,
  server: string,
  tools: readonly ToolRegistration[],
  description?: string
): Extension {
  return defineExtension({
    name: mcpServerExtensionName(conversationId, server),
    namespace: {
      name: server,
      description: description?.trim() || `Tools provided by the "${server}" MCP server.`
    },
    tools
  })
}

function isMcpServerExtensionName(conversationId: ConversationId, name: string): boolean {
  return name.startsWith(`shuvix.mcp.${conversationId}.`)
}

function agentNonMcpTools(set: AgentToolSet): ToolRegistration[] {
  return agentExtensionTools({ ...set, mcp: undefined })
}

/** 名单里带某个前缀的那几项（去掉前缀，名单序） */
function prefixed(names: readonly string[], prefix: 'mcp:'): string[] {
  return names.filter((name) => name.startsWith(prefix)).map((name) => name.slice(prefix.length))
}

/**
 * 启用代码模式时补齐宿主声明的默认内置 MCP（如 `browser` / `ssh` / `database`），保序去重。
 * 档案 `shuvix-tools` 中无需再显式列出它们；若用户手动写了，也不会重复。
 */
function withCodemodeDefaultMcp(
  names: readonly string[],
  servers: readonly string[] | undefined
): string[] {
  if (!servers || servers.length === 0) return [...names]
  const seen = new Set(names)
  const merged = [...names]
  for (const server of servers) {
    const entry = `mcp:${server}`
    if (!seen.has(entry)) {
      seen.add(entry)
      merged.push(entry)
    }
  }
  return merged
}

/** 两个指令文件段落各自读的文件名（提醒里直接说文件名）；别的段落 → undefined */
function instructionFileOfKey(key: string): string | undefined {
  return Object.prototype.hasOwnProperty.call(INSTRUCTION_FILE_OF_BLOCK, key)
    ? INSTRUCTION_FILE_OF_BLOCK[key as keyof typeof INSTRUCTION_FILE_OF_BLOCK]
    : undefined
}

/**
 * 冻结的一段与此刻的来源算不算同一份。知识库那一段带着项目库 / bot 库顶层的简讯（建 agent 那一刻的快照）：
 * 库里多一条、少一条不是「来源变了」—— 每次 submit 都提醒一次重建没有意义，工具本来就是现查的。所以这一段
 * 两边都摘掉简讯再比；库的勾选、名字、说明变了照旧算。
 */
function sameSectionSource(key: string, now: string | null, was: string | null): boolean {
  if (now === was) return true
  if (key !== PROMPT_SECTION_KEY.knowledge || now === null || was === null) return false
  return withoutKnowledgeOutline(now) === withoutKnowledgeOutline(was)
}

/** 同一把锁（同一次创建）：提交发布会换出新的记录对象，所以不按对象比 */
function sameLock(a: LockRecord | undefined, b: LockRecord): boolean {
  return a !== undefined && a.conversationId === b.conversationId && a.createdAt === b.createdAt
}

// ─────────────────────────── 每会话的锁 ───────────────────────────

export interface AgentLockDeps {
  sessionId: string
  /** 未包装的 Harness：这里的提交与快照都不开启调度器 */
  harness: Harness
  /** 这条会话自己的注册表（K1） */
  registry: Registry<ToolRegistration>
  toolHost: ToolHost
  resolveAgentConfig: (sessionId: string, locked?: LockRecord) => AgentConfig | Promise<AgentConfig>
  modelCatalog: ModelCatalog
  promptExtensions: PromptExtensions
  promptBlocks: (ctx: PromptBlocksCtx) => PromptBlockTexts | Promise<PromptBlockTexts>
  eventSink: RuntimeEventSink
  onLockChange?: (sessionId: string, locked: boolean) => void
  logger: RuntimeLogger
  now: () => number
  /** 会话的当前对话（上锁对着它，K20） */
  currentConversation: () => Promise<Conversation>
  /**
   * 销毁之前让会话停下：忙 / 被中断就中止（取消询问、作废审查……）；空闲不中止（K10）。
   * 同时记一次显式喊停（自动续跑到下一次用户发送之前关闭）。
   */
  stopForDestroy: () => Promise<void>
  /** 这条会话在本进程里的记录（`agentInitialized` 在这里记 / 撤） */
  processRecord: SessionProcessRecord
  /** 内置扩展再带上的 hook（自动脱敏的 afterTool） */
  extraHooks?: readonly HookRegistration[]
  /** 持久化代码模式扩展（已安装到 registry；存在时创建 root agent 自动纳入并挂载内置 MCP） */
  codemode?: {
    readonly extension: Extension
    readonly defaultMcpServers?: readonly string[]
  }
}

/**
 * 打开时的重建该怎么做（`restore()` 的输入，由会话判定）：
 *  - `inProcess`：根 agent 在本进程里初始化过（进程内记录）；
 *  - `resumable`：存储里有可续的工作（被中断、活着的派生子 agent / 工具任务……）。
 */
export interface LockRestoreOptions {
  inProcess: boolean
  resumable: boolean
}

/**
 * 一条会话的锁：缓存的锁记录（同步读）、创建 / 销毁的互斥、重开时的重建。
 * 由 DurableSession 持有；提交发布（`observe`）是缓存的唯一更新途径之外的那一份兜底 ——
 * 谁写了 `SessionStateDoc.lock`，缓存都跟着变。
 */
export class AgentLock {
  private record: LockRecord | undefined
  private creating: Promise<LockRecord> | undefined
  private creationAbort: AbortController | undefined
  private destroying: Promise<void> | undefined
  /** 在途的重配与它的中止；在途时又来的请求合流成排在它后面的一次（`reconfigureQueued`） */
  private reconfiguring: Promise<ReconfigureOutcome> | undefined
  private reconfigureAbort: AbortController | undefined
  private reconfigureQueued: Promise<ReconfigureOutcome> | undefined
  /** 取消纪元：`cancelPending` 加一；排着的重配起跑前看到它变了就作罢 */
  private reconfigureEpoch = 0
  /** 在途的 `ensureBuiltin`（并发的合流成一次） */
  private installingBuiltin: Promise<void> | undefined
  /** 打开时完整初始化（连 MCP）的中止：会话关停时触发 */
  private readonly restoreAbort = new AbortController()
  private disposed = false
  /** 内置扩展带的 generation hook（每会话建一次，三处装内置扩展共用） */
  private readonly hooks: readonly HookRegistration[]

  constructor(private readonly deps: AgentLockDeps) {
    this.hooks = [
      emptyReplyHook({ harness: deps.harness, sessionId: deps.sessionId, logger: deps.logger }),
      ...(deps.extraHooks ?? [])
    ]
  }

  /** 此刻的锁记录（同步） */
  get current(): LockRecord | undefined {
    return this.record
  }

  /**
   * 提交发布里看到的 `SessionStateDoc.lock`（同步，在 Session 串行线上）。在本进程里写下的锁就是本进程
   * 初始化的（创建之外只有测试会直接写它）
   */
  observe(raw: JsonValue | undefined): void {
    this.record = raw === undefined ? undefined : parseLockRecord(raw)
    if (this.record !== undefined) this.deps.processRecord.agentInitialized = true
  }

  // ─── 重开（K11/K12 + option A） ───────────────────

  /**
   * 打开会话时、在任何续跑 / 发送之前，按存着的锁与 `options` 三选一（option A）：
   *  - 没有锁 → 什么都不建（内置工具也不建，惰性）；
   *  - 本进程里初始化过 → 装内置工具（按锁的沙箱钉子）、按锁重建按 agent 的扩展（不连服务器）；
   *  - 不是，但有可续的工作 → 同上，外加当场连锁记着的 MCP（`connect`，连不上照样起来）—— 完整初始化，
   *    记进进程内记录；
   *  - 不是，也没有可续的工作 → 一个提交清掉锁（不续跑）、什么都不建。
   * 锁写坏了（含 kind 不是 root，PIN-08）/ 内置工具或重建失败：清锁（一个提交，不续跑）并记警告；会话
   * 照样可用。从不写 `pi.agent`。root 的重建上下文从不带附加工具。
   */
  async restore(options: LockRestoreOptions): Promise<void> {
    const { sessionId, logger } = this.deps
    const raw = (await this.deps.harness.snapshot(SessionStateDoc, BG))?.lock
    const lock = raw === undefined ? undefined : parseSessionLock(raw)
    this.record = undefined
    if (raw !== undefined && lock === undefined) {
      logger.warn(`session ${sessionId}: the agent lock is malformed; clearing it`)
      await this.clearStoredLock()
      return
    }
    if (lock === undefined) return
    if (!options.inProcess && !options.resumable) {
      logger.info(
        `session ${sessionId}: the stored agent lock was not initialized in this process and there is no work to resume; clearing it (the next send creates the agent)`
      )
      await this.clearStoredLock()
      return
    }
    const initialize = !options.inProcess
    try {
      const builtin = await this.deps.toolHost.buildBuiltinTools({
        sessionId,
        sandboxed: lock.sandboxed,
        skills: lock.skills
      })
      this.deps.registry.install(builtinExtension(builtin, this.hooks))
    } catch (error) {
      logger.warn(`session ${sessionId}: building the builtin tools failed: ${errorText(error)}`)
      await this.clearStoredLock()
      return
    }
    try {
      const set = await this.deps.toolHost.rebuildAgentTools(lock, {
        sessionId,
        ...(initialize ? { connect: { signal: this.restoreAbort.signal } } : {})
      })
      const usesMcpNamespaces = lock.extensions.some((name) =>
        isMcpServerExtensionName(lock.conversationId, name)
      )
      if (usesMcpNamespaces) {
        this.deps.registry.install(agentExtension(lock.conversationId, agentNonMcpTools(set)))
        for (const entry of set.mcp ?? []) {
          if (entry.tools.length === 0) continue
          this.deps.registry.install(
            mcpServerExtension(lock.conversationId, entry.server, entry.tools, entry.description)
          )
        }
      } else {
        this.deps.registry.install(agentExtension(lock.conversationId, agentExtensionTools(set)))
      }
    } catch (error) {
      // 会话在关停：存着的锁原样留着（不是重建失败），下一次打开再判
      if (this.restoreAbort.signal.aborted) return
      logger.warn(
        `session ${sessionId}: rebuilding the locked agent's tools failed; the lock is cleared and the next send creates the agent again: ${errorText(error)}`
      )
      await this.clearStoredLock()
      return
    }
    this.record = lock
    if (initialize) {
      this.deps.processRecord.agentInitialized = true
      logger.info(
        `session ${sessionId}: the stored agent lock has work to resume; the agent was initialized at open`
      )
    }
  }

  /** 镜像对账（K11：每次打开都调；从不发 agent_created） */
  reconcileMirror(): void {
    this.mirror(this.record !== undefined)
  }

  /**
   * 内置工具没装就装上（惰性，option A）：按根锁的沙箱钉子（没锁 = 宿主给一份占位）。派生 agent 的创建 /
   * 重建 / 面板追问、宿主派发都先调它 —— 子 agent 的内置工具按名从 `shuvix.builtin` 解析。并发的合流成
   * 一次；构造期间别人（创建 agent）先装上了，就不覆盖它。失败原样抛出。
   */
  async ensureBuiltin(): Promise<void> {
    const { registry, toolHost, sessionId } = this.deps
    if (registry.snapshot().extension(SHUVIX_BUILTIN_EXTENSION) !== undefined) return
    if (this.installingBuiltin === undefined) {
      const tracked: Promise<void> = (async () => {
        const builtin = await toolHost.buildBuiltinTools({
          sessionId,
          sandboxed: this.record?.sandboxed,
          ...(this.record ? { skills: this.record.skills } : {})
        })
        if (registry.snapshot().extension(SHUVIX_BUILTIN_EXTENSION) === undefined) {
          registry.install(builtinExtension(builtin, this.hooks))
        }
      })().finally(() => {
        if (this.installingBuiltin === tracked) this.installingBuiltin = undefined
      })
      this.installingBuiltin = tracked
    }
    return this.installingBuiltin
  }

  /** 删锁；给了对话 → 同一个提交里删掉它冻结的系统提示词（用户点了重建） */
  private async clearStoredLock(forgetPromptOf?: ConversationId): Promise<void> {
    this.deps.processRecord.agentInitialized = false
    await this.deps.harness.commit(async (tx) => {
      const state = await tx.doc(SessionStateDoc)
      delete state.lock
      if (forgetPromptOf !== undefined) await forgetFrozenPrompt(tx, forgetPromptOf)
    }, BG)
  }

  // ─── 创建 ───────────────────────────────────────

  /**
   * 确保有锁：已锁返回现有记录（不调任何 seam）；销毁在途先等它完；创建在途合流。
   * 失败抛 `AgentCreationError`（拒绝 / 取消 / 附加工具）或原样的错误。
   */
  async ensure(options: CreateAgentOptions = {}): Promise<LockRecord> {
    if ((options.extraTools?.length ?? 0) > 0) {
      throw new AgentCreationError(
        'extra_tools',
        'A session root agent cannot carry extra tools (they could not be rebuilt on reopen)'
      )
    }
    for (;;) {
      if (this.destroying !== undefined) {
        await this.destroying.catch(() => undefined)
        continue
      }
      // 刚改的模型 / 勾选还在重配（连 MCP 最多几秒）：等它落定，这次发送就按改过的跑
      const reconfiguring = this.reconfigureQueued ?? this.reconfiguring
      if (reconfiguring !== undefined) {
        await reconfiguring.catch(() => undefined)
        continue
      }
      if (this.record !== undefined) return this.record
      if (this.disposed) throw new AgentCreationError('cancelled', 'The session is closing')
      if (this.creating === undefined) {
        const controller = new AbortController()
        const tracked: Promise<LockRecord> = this.create(controller.signal).finally(() => {
          if (this.creating === tracked) {
            this.creating = undefined
            this.creationAbort = undefined
          }
        })
        this.creating = tracked
        this.creationAbort = controller
      }
      return await this.creating
    }
  }

  /** 取消在途的创建并等它落定（K13；中止、销毁、回退都走这里） */
  async cancelCreation(): Promise<void> {
    const creating = this.creating
    if (creating === undefined) return
    this.creationAbort?.abort(new AgentCreationError('cancelled', 'Agent creation was cancelled'))
    await creating.catch(() => undefined)
  }

  /**
   * 取消在途的创建**与重配**并等它们落定（销毁、回退、分支走这里 —— 它们之后锁不在了 / 换了对话）。被取消的
   * 重配什么都不写，设置里的改动留着，下一次创建按它建。中止（停下这一轮）只取消创建：用户刚改的模型 / 勾选
   * 不该因为按了停止就悄悄作废。
   */
  async cancelPending(): Promise<void> {
    const reconfiguring = [this.reconfiguring, this.reconfigureQueued]
    if (reconfiguring.some((work) => work !== undefined)) {
      // 排着的那一次见到纪元变了就不起跑
      this.reconfigureEpoch++
      this.reconfigureAbort?.abort(
        new AgentCreationError('cancelled', 'Agent reconfiguration was cancelled')
      )
    }
    await this.cancelCreation()
    for (const work of reconfiguring) await work?.catch(() => undefined)
  }

  /** 会话关停：取消在途的创建、重配与打开时的连接，之后不再创建 */
  dispose(): void {
    this.disposed = true
    this.creationAbort?.abort(new AgentCreationError('cancelled', 'The session is closing'))
    this.reconfigureAbort?.abort(new AgentCreationError('cancelled', 'The session is closing'))
    this.restoreAbort.abort(new AgentCreationError('cancelled', 'The session is closing'))
  }

  private async create(signal: AbortSignal): Promise<LockRecord> {
    try {
      return await this.createUnguarded(signal)
    } catch (error) {
      if (signal.aborted && !(error instanceof AgentCreationError && error.code !== 'cancelled')) {
        throw new AgentCreationError('cancelled', 'Agent creation was cancelled')
      }
      throw error
    }
  }

  private async createUnguarded(signal: AbortSignal): Promise<LockRecord> {
    const { sessionId, registry, toolHost, logger } = this.deps
    const cancelled = (): void => {
      if (signal.aborted) throw new AgentCreationError('cancelled', 'Agent creation was cancelled')
    }
    const config = await this.deps.resolveAgentConfig(sessionId)
    cancelled()
    const resolution = resolveLockModel(
      this.deps.modelCatalog.registry,
      this.deps.modelCatalog.port,
      config.model
    )
    if (!resolution.ok) {
      throw new AgentCreationError('no_model', resolution.message, resolution.kind)
    }
    const conversation = await this.deps.currentConversation()
    const kind: AgentKind = 'root'
    const { profile } = config
    const codemodeActive = this.deps.codemode !== undefined
    const requested = withCodemodeDefaultMcp(
      normalizeToolNames(kind, profile.tools, config.toolOverlay),
      codemodeActive ? this.deps.codemode?.defaultMcpServers : undefined
    )
    const thinkingLevel = resolveThinkingLevel(kind, profile, config.thinkingLevel)
    const cwd = config.cwd ?? ''

    const resolved = await toolHost.resolveAgentTools(
      {
        sessionId,
        conversationId: conversation.id,
        kind,
        rootSessionId: sessionId,
        selfSessionId: sessionId,
        profile,
        names: requested,
        model: resolution.model,
        ...(thinkingLevel === undefined ? {} : { thinkingLevel }),
        cwd,
        ...(codemodeActive ? { codemodeActive: true } : {})
      },
      { signal }
    )
    cancelled()
    const names = withoutOmittedTools(requested, resolved.omitBuiltin)
    if ((resolved.extraTools?.length ?? 0) > 0) {
      throw new AgentCreationError(
        'extra_tools',
        'A session root agent cannot carry extra tools (they could not be rebuilt on reopen)'
      )
    }
    const builtin = await toolHost.buildBuiltinTools({
      sessionId,
      sandboxed: resolved.sandboxed,
      skills: resolved.skills
    })
    cancelled()

    const composed = composeAgentTools({ names, builtin, set: resolved })
    const promptNames = promptToolNames(names, composed.tools)
    // 系统提示词冻结（2026-11-06，用户裁决「历史状态不变」）：这个对话已经冻结过 → 人设与其余段落原样沿用，
    // 不重新渲染 —— 日期、版本、CLAUDE.md、项目提示词变了都不改它；来源变了只提醒用户（`promptStatus`），用户点
    // 重建（`rebuildSystemPrompt` 删掉冻结的那份）之后，下一次上锁才按此刻的来源重新渲染。人设在提交之外算
    // （变量表可能做 I/O），在上锁的提交里冻结（K21）
    const personaInput: PersonaInput = {
      kind,
      sessionId,
      rootSessionId: sessionId,
      cwd,
      toolNames: promptNames,
      profile
    }
    const personaKey = personaKeyOf({ kind, cwd, profile, toolNames: requested })
    const stored = await this.deps.harness.snapshot(AgentStateDoc, conversation.id, BG)
    cancelled()
    const reused = reusableFrozenPrompt(stored, personaInput, personaKey)
    const frozen = reused ?? {
      ...(await computeFrozenAgentPrompt(
        { promptBlocks: this.deps.promptBlocks, logger },
        personaInput
      )),
      personaKey
    }
    if (reused !== undefined) {
      logger.info(`session ${sessionId}: reusing the frozen system prompt`)
    }
    cancelled()
    // 其余段落。**有哪几段也冻结**：对话已经冻结过 → 段落就是冻结的那几个（档案后来多选 / 少选了哪一段都不变，
    // 提醒里报「来源改了」）；第一次（或旧对话、用户点了重建）→ 按此刻的档案选，各段按此刻的来源渲染一次。某段的
    // 宿主 seam 抛错 → 这一段这次不冻结：照旧选中、记进 `unfrozenSections`、现解析，下一次上锁再试着冻结它
    // （不记的话下一次上锁只选冻结了的那几段，它就从提示词里没了），不挡上锁
    const frozenSections = stored?.sections
    const pendingKeys = new Set(stored?.unfrozenSections ?? [])
    const promptExtensions =
      frozenSections === undefined
        ? this.deps.promptExtensions.select({ kind, profile, toolNames: promptNames })
        : PROMPT_EXTENSION_ORDER.filter((name) => {
            if (name === PROMPT_EXTENSION.persona) return true
            const key = sectionKeyOf(name)
            return Object.prototype.hasOwnProperty.call(frozenSections, key) || pendingKeys.has(key)
          }).map((name) => this.deps.promptExtensions.get(name))
    const sections: Record<string, string | null> = { ...(frozenSections ?? {}) }
    const unfrozen = new Set<string>()
    if (stored !== undefined && frozenSections !== undefined) {
      // 已冻结的几段：与此刻的来源一致的转告宿主（模型手里的就是此刻的内容，桌面据此把 bot 文件记成已读）。
      // 尽力而为：比对失败不挡上锁，只是这次不转告
      await this.compareFrozenSections(stored, cwd).catch((error: unknown) => {
        logger.warn(
          `session ${sessionId}: comparing the frozen system prompt failed: ${errorText(error)}`
        )
      })
      cancelled()
    }
    // 要渲染的：第一次冻结 → 选中的全部；已冻结过 → 只有上次没冻结成的那几段
    const toRender = promptExtensions
      .map((extension) => extension.name as PromptExtensionName)
      .filter((name) => name !== PROMPT_EXTENSION.persona)
      .filter((name) => frozenSections === undefined || pendingKeys.has(sectionKeyOf(name)))
    if (toRender.length > 0) {
      Object.assign(
        sections,
        await this.deps.promptExtensions.renderSections({
          names: toRender,
          rootSessionId: sessionId,
          cwd,
          promptBlocks: frozen.promptBlocks,
          onError: (key, error) => {
            unfrozen.add(key)
            logger.warn(
              `session ${sessionId}: rendering system prompt section ${key} failed; it is not frozen this time: ${errorText(error)}`
            )
          }
        })
      )
    }
    cancelled()
    // 对话里已经有模型见过的工具（重启后空闲清了锁、回退 / 分支之后重新上锁）：按它们的次序排，与重配同一条
    // 规则 —— durable 见到次序变了就整份重声明工具，不支持中途改工具的模型上缓存整段打穿（2026-11-06）。
    // 新对话里没有见过的工具，次序就是上面拼出来的那份（K6）
    const seen = await this.deps.harness.conversation(conversation.id, BG)
    cancelled()
    const seenMessages: readonly Message[] =
      seen === undefined ? [] : (await seen.context(BG)).messages
    cancelled()
    const codemodeTools = codemodeActive ? (this.deps.codemode!.extension.tools ?? []) : []
    const composedTools = [...composed.tools]
    for (const tool of codemodeTools) {
      if (!composedTools.some((t) => t.name === tool.name)) composedTools.push(tool)
    }
    const tools = orderAgentTools(seenMessages, composedTools)
    const builtinExt = builtinExtension(builtin, this.hooks)
    const mcpExts: Extension[] = codemodeActive
      ? (resolved.mcp ?? [])
          .filter((entry) => entry.tools.length > 0)
          .map((entry) =>
            mcpServerExtension(conversation.id, entry.server, entry.tools, entry.description)
          )
      : []
    const agentExt = agentExtension(
      conversation.id,
      codemodeActive ? agentNonMcpTools(resolved) : composed.agentTools
    )
    const extensions: Extension[] = [
      builtinExt,
      ...promptExtensions,
      ...(codemodeActive ? [this.deps.codemode!.extension] : []),
      agentExt,
      ...mcpExts
    ]
    const mcp: LockRecord['mcp'] = {}
    for (const entry of resolved.mcp ?? []) mcp[entry.server] = [...entry.declarations]
    const record: LockRecord = {
      conversationId: conversation.id,
      profileName: profile.name,
      profileToolDefaults: {
        tools: [...profile.tools],
        displayName: profile.displayName || profile.name
      },
      kind,
      model: { ...resolution.model },
      ...(thinkingLevel === undefined ? {} : { thinkingLevel }),
      toolNames: tools.map((tool) => tool.name),
      extensions: extensions.map((extension) => extension.name),
      sandboxed: resolved.sandboxed,
      mcp,
      skills: [...(resolved.skills ?? [])],
      // 按哪份勾选建的（`agent.init` 锁着时报它，option A）；配置没给勾选就不记
      ...(config.toolOverlay === undefined ? {} : { selection: [...new Set(config.toolOverlay)] }),
      createdAt: this.deps.now()
    }

    // 先装扩展再提交：提交一落定，任何解析都看得到这些工具；提交失败就撤回（全有或全无）
    const previousBuiltin = registry.snapshot().extension(SHUVIX_BUILTIN_EXTENSION)
    const rollback = (): void => {
      for (const ext of mcpExts) registry.uninstall(ext)
      registry.uninstall(agentExt)
      if (previousBuiltin !== undefined) registry.install(previousBuiltin)
      else registry.uninstall(builtinExt)
    }
    try {
      registry.install(builtinExt)
      registry.install(agentExt)
      for (const ext of mcpExts) registry.install(ext)
      cancelled()
      await this.deps.harness.commit(async (tx) => {
        const json = lockRecordJson(record)
        await configure(tx, conversation.id, {
          model: record.model,
          thinkingLevel: thinkingLevel ?? null,
          extensions,
          tools,
          modelTools: searchToolFilter(tools),
          instructions: null,
          cwd: cwd.length > 0 ? cwd : null
        })
        await freezePersona(tx, conversation.id, frozen)
        await freezeSections(tx, conversation.id, sections, [...unfrozen])
        const state = await tx.doc(SessionStateDoc)
        state.lock = json
      }, BG)
    } catch (error) {
      rollback()
      throw error
    }
    // 发布已经同步更新了缓存；以防万一（发布被跳过）再按本地记录兜一次
    this.record ??= parseLockRecord(lockRecordJson(record))
    // 锁 = 「agent 在本进程里初始化过」（option A）
    this.deps.processRecord.agentInitialized = true
    this.mirror(true)
    this.broadcast({ type: 'agent_created', sessionId })
    return this.record!
  }

  // ─── 重配（2026-10-26） ─────────────────────────

  /**
   * 按会话此刻的配置重配锁住的 agent（模型、扩展勾选）。在途的创建先等它（它读的可能是改之前的设置）；
   * 在途的重配之后再来的请求合流成排在后面的一次（读最新的设置）。没锁 → `{ applied: false }`。
   * 失败抛 `AgentCreationError`（`no_model` / `cancelled` / `unsupported`）或原样的错误 —— 什么都不写，锁照旧。
   */
  reconfigure(): Promise<ReconfigureOutcome> {
    if (this.reconfiguring === undefined) return this.startReconfigure()
    if (this.reconfigureQueued === undefined) {
      const epoch = this.reconfigureEpoch
      const queued: Promise<ReconfigureOutcome> = this.reconfiguring
        .catch(() => undefined)
        .then(() => {
          if (this.reconfigureQueued === queued) this.reconfigureQueued = undefined
          if (epoch !== this.reconfigureEpoch) {
            throw new AgentCreationError('cancelled', 'Agent reconfiguration was cancelled')
          }
          return this.reconfiguring ?? this.startReconfigure()
        })
      this.reconfigureQueued = queued
    }
    return this.reconfigureQueued
  }

  /**
   * 预判（不连服务器、不写）：照 `config`（调用方把想改成的样子套在会话配置上）重配的话，下一次请求还能不能
   * 命中缓存。没锁 → `locked: false`、`cache: 'none'`。模型选不出来也按 `none` 答 —— 真改时由重配报错。
   */
  async preview(config: AgentConfig): Promise<ReconfigurePreview> {
    const lock = this.record
    const none: ReconfigurePreview = {
      locked: lock !== undefined,
      cache: 'none',
      reasons: [],
      promptTokens: 0
    }
    if (lock === undefined || this.deps.toolHost.reconfigureAgentTools === undefined) return none
    const resolution = resolveLockModel(
      this.deps.modelCatalog.registry,
      this.deps.modelCatalog.port,
      config.model
    )
    if (!resolution.ok) return none
    const plan = await this.planReconfigure(lock, config, resolution.model, {
      connect: false,
      signal: new AbortController().signal
    })
    const nextModel = resolution.model
    const hidden = searchToolFilter(plan.tools)?.remove ?? []
    const impact = predictCacheImpact({
      messages: plan.messages,
      nextModel,
      nextModelInfo: this.deps.modelCatalog.registry.models.getModel(
        nextModel.provider,
        nextModel.modelId
      ),
      tools: plan.tools.filter((tool) => !hidden.includes(tool)),
      pendingServers: plan.resolved.pending ?? [],
      sectionsChange: false
    })
    return { locked: true, ...impact }
  }

  private startReconfigure(): Promise<ReconfigureOutcome> {
    const controller = new AbortController()
    const run = async (): Promise<ReconfigureOutcome> => {
      try {
        return await this.runReconfigure(controller.signal)
      } catch (error) {
        // 中止之后宿主抛出的随便什么错（连接被掐断……）都按取消算（与创建同一口径）
        if (
          (controller.signal.aborted || this.disposed) &&
          !(error instanceof AgentCreationError && error.code !== 'cancelled')
        ) {
          throw new AgentCreationError('cancelled', 'Agent reconfiguration was cancelled')
        }
        throw error
      }
    }
    const tracked: Promise<ReconfigureOutcome> = run().finally(() => {
      if (this.reconfiguring === tracked) {
        this.reconfiguring = undefined
        this.reconfigureAbort = undefined
      }
    })
    this.reconfiguring = tracked
    this.reconfigureAbort = controller
    return tracked
  }

  private async runReconfigure(signal: AbortSignal): Promise<ReconfigureOutcome> {
    const { sessionId, registry, logger } = this.deps
    const cancelled = (): void => {
      if (signal.aborted || this.disposed) {
        throw new AgentCreationError('cancelled', 'Agent reconfiguration was cancelled')
      }
    }
    if (this.creating !== undefined) await this.creating.catch(() => undefined)
    // 先看是不是被取消了，再去等销毁：取消我们的正是那次销毁（cancelPending 在等我们落定），反过来等它就是死锁
    cancelled()
    if (this.destroying !== undefined) await this.destroying.catch(() => undefined)
    cancelled()
    const lock = this.record
    if (lock === undefined) return { applied: false }
    if (this.deps.toolHost.reconfigureAgentTools === undefined) {
      throw new AgentCreationError('unsupported', 'This host cannot change a running agent')
    }
    const config = await this.deps.resolveAgentConfig(sessionId, lock)
    cancelled()
    const resolution = resolveLockModel(
      this.deps.modelCatalog.registry,
      this.deps.modelCatalog.port,
      config.model
    )
    if (!resolution.ok) {
      throw new AgentCreationError('no_model', resolution.message, resolution.kind)
    }
    const plan = await this.planReconfigure(lock, config, resolution.model, {
      connect: true,
      signal
    })
    cancelled()
    // 锁在计划期间换了（被销毁 / 重建）：这份计划作废，设置留着给下一次创建
    if (!sameLock(this.record, lock)) return { applied: false }

    const record: LockRecord = plan.record
    const unchanged =
      JSON.stringify(lockRecordJson(record)) === JSON.stringify(lockRecordJson(lock))
    if (unchanged) return { applied: false, record: lock }

    const name = agentExtensionName(lock.conversationId)
    const snapshot = registry.snapshot()
    const previous = snapshot.extension(name)
    const nonAgent = new Set([
      ...(snapshot.extension(SHUVIX_BUILTIN_EXTENSION)?.tools ?? []),
      ...(this.deps.codemode?.extension.tools ?? [])
    ])
    const codemodeActiveInLock =
      this.deps.codemode !== undefined &&
      lock.extensions.includes(this.deps.codemode.extension.name)
    const previousMcpExts = codemodeActiveInLock
      ? lock.extensions
          .filter((extName) => isMcpServerExtensionName(lock.conversationId, extName))
          .map((extName) => snapshot.extension(extName))
          .filter((ext): ext is Extension => ext !== undefined)
      : []
    const nextMcpExts = codemodeActiveInLock ? plan.mcpExtensions : []
    const mcpToolSet = new Set(nextMcpExts.flatMap((ext) => ext.tools ?? []))
    const next = agentExtension(
      lock.conversationId,
      plan.tools.filter((tool) => !nonAgent.has(tool) && !mcpToolSet.has(tool))
    )
    const nextExtNames = new Set(nextMcpExts.map((ext) => ext.name))
    const removedMcpExts = previousMcpExts.filter((ext) => !nextExtNames.has(ext.name))
    const nextExtensionObjects: Extension[] | undefined = codemodeActiveInLock
      ? record.extensions
          .map((extName) => {
            if (extName === next.name) return next
            const mcpMatch = nextMcpExts.find((ext) => ext.name === extName)
            if (mcpMatch !== undefined) return mcpMatch
            return snapshot.extension(extName)
          })
          .filter((ext): ext is Extension => ext !== undefined)
      : undefined
    try {
      // 先装扩展再提交（与创建同一条纪律）：提交一落定，下一次解析就看得到新工具；提交失败就装回原来那份
      registry.install(next)
      for (const ext of nextMcpExts) registry.install(ext)
      for (const ext of removedMcpExts) registry.uninstall(ext)
      cancelled()
      await this.deps.harness.commit(async (tx) => {
        await configure(tx, lock.conversationId, {
          model: record.model,
          tools: plan.tools,
          modelTools: searchToolFilter(plan.tools),
          ...(nextExtensionObjects === undefined ? {} : { extensions: nextExtensionObjects })
        })
        const state = await tx.doc(SessionStateDoc)
        state.lock = lockRecordJson(record)
      }, BG)
    } catch (error) {
      for (const ext of nextMcpExts) registry.uninstall(ext)
      for (const ext of previousMcpExts) registry.install(ext)
      if (previous !== undefined) registry.install(previous)
      else registry.uninstall(next)
      throw error
    }
    this.record ??= parseLockRecord(lockRecordJson(record))
    logger.info(
      `session ${sessionId}: the agent was reconfigured (model ${record.model.provider}/${record.model.modelId}, ${record.toolNames.length} tools)`
    )
    return { applied: true, record: this.record ?? record }
  }

  /**
   * 重配的计划（预判与真重配共用）：新名单 → 宿主解析新要的服务器 → 拼出新的工具（锁里已有的沿用此刻装着
   * 的注册项，新的追加，按最小差异排）与新锁记录。技能货架与人设不在其中：货架在创建时定下、记进锁，侧栏的
   * 开关只作用于之后新建的 agent（2026-10-28）；人设里随名单变的只有作图说明，它跟着货架走，所以也不变。
   */
  private async planReconfigure(
    lock: LockRecord,
    config: AgentConfig,
    model: LockRecord['model'],
    options: { connect: boolean; signal: AbortSignal }
  ): Promise<{
    tools: ToolRegistration[]
    record: LockRecord
    resolved: ReconfiguredAgentTools
    messages: readonly Message[]
    mcpExtensions: Extension[]
  }> {
    const { sessionId, registry, toolHost } = this.deps
    const { profile } = config
    const codemodeActiveInLock =
      this.deps.codemode !== undefined &&
      lock.extensions.includes(this.deps.codemode.extension.name)
    const defaultMcpServers = codemodeActiveInLock
      ? this.deps.codemode?.defaultMcpServers
      : undefined
    const names = withCodemodeDefaultMcp(
      normalizeToolNames('root', profile.tools, config.toolOverlay),
      defaultMcpServers
    )
    // 上一次（创建 / 重配）要过的名单；锁里没记勾选（旧锁）就按锁里接上了的那些算
    const before =
      lock.selection === undefined
        ? undefined
        : withCodemodeDefaultMcp(
            normalizeToolNames('root', profile.tools, lock.selection),
            defaultMcpServers
          )
    const lockServers = Object.keys(lock.mcp)
    const desiredServers = prefixed(names, 'mcp:')
    const removedServers = new Set(lockServers.filter((server) => !desiredServers.includes(server)))
    // 只接这一次新要的服务器：上一次就要过、没连上的（不在锁里）不跟着别的改动反复重试、反复报错 —— 想重试就
    // 取消再勾上，或者销毁 agent（与「锁住期间连不上的下次创建再试」同一口径）
    const requestedBefore = new Set(
      before === undefined
        ? [
            ...lockServers,
            ...prefixed(
              withCodemodeDefaultMcp(
                normalizeToolNames('root', profile.tools, undefined),
                defaultMcpServers
              ),
              'mcp:'
            )
          ]
        : prefixed(before, 'mcp:')
    )
    const servers = desiredServers.filter(
      (server) => !lockServers.includes(server) && !requestedBefore.has(server)
    )
    const resolved = await toolHost.reconfigureAgentTools!(
      {
        sessionId,
        names,
        servers,
        ...(codemodeActiveInLock ? { codemodeActive: true } : {})
      },
      { signal: options.signal, connect: options.connect }
    )

    const snapshot = registry.snapshot()
    const installed = new Map<string, ToolRegistration>()
    const previousMcpExtensions = lock.extensions
      .filter((extName) => isMcpServerExtensionName(lock.conversationId, extName))
      .map((extName) => snapshot.extension(extName))
    for (const extension of [
      snapshot.extension(SHUVIX_BUILTIN_EXTENSION),
      snapshot.extension(agentExtensionName(lock.conversationId)),
      ...(this.deps.codemode ? [snapshot.extension(this.deps.codemode.extension.name)] : []),
      ...previousMcpExtensions
    ]) {
      for (const tool of extension?.tools ?? []) installed.set(tool.name, tool)
    }
    const current = lock.toolNames
      .map((name) => installed.get(name))
      .filter((tool): tool is ToolRegistration => tool !== undefined)
    const unordered = composeReconfiguredTools({
      current,
      removedServers,
      addedMcp: resolved.mcp
    })
    const conversation = await this.deps.harness.conversation(lock.conversationId, BG)
    const messages: readonly Message[] =
      conversation === undefined ? [] : (await conversation.context(BG)).messages
    const tools = orderAgentTools(messages, unordered)

    const mcp: LockRecord['mcp'] = {}
    for (const [server, declarations] of Object.entries(lock.mcp)) {
      if (!removedServers.has(server)) mcp[server] = declarations
    }
    for (const entry of resolved.mcp) mcp[entry.server] = [...entry.declarations]

    const mcpExtensions: Extension[] = []
    if (codemodeActiveInLock) {
      const activeToolSet = new Set(tools)
      const addedByServer = new Map(resolved.mcp.map((entry) => [entry.server, entry]))
      for (const server of Object.keys(mcp)) {
        const added = addedByServer.get(server)
        if (added !== undefined) {
          const serverTools = added.tools.filter((tool) => activeToolSet.has(tool))
          if (serverTools.length > 0) {
            mcpExtensions.push(
              mcpServerExtension(lock.conversationId, server, serverTools, added.description)
            )
          }
          continue
        }
        const prevExt = snapshot.extension(mcpServerExtensionName(lock.conversationId, server))
        const prevTools = (prevExt?.tools ?? []).filter((tool) => activeToolSet.has(tool))
        const fallbackTools =
          prevTools.length > 0
            ? prevTools
            : tools.filter((tool) => tool.name.startsWith(`mcp__${server}__`))
        if (fallbackTools.length > 0) {
          mcpExtensions.push(
            mcpServerExtension(
              lock.conversationId,
              server,
              fallbackTools,
              prevExt?.namespace?.description
            )
          )
        }
      }
    }
    const extensions = codemodeActiveInLock
      ? [
          ...lock.extensions.filter(
            (extName) => !isMcpServerExtensionName(lock.conversationId, extName)
          ),
          ...mcpExtensions.map((ext) => ext.name)
        ]
      : lock.extensions

    const record: LockRecord = {
      ...lock,
      model: { ...model },
      toolNames: tools.map((tool) => tool.name),
      extensions,
      mcp,
      ...(config.toolOverlay === undefined ? {} : { selection: [...new Set(config.toolOverlay)] })
    }

    return { tools, record, resolved, messages, mcpExtensions }
  }

  // ─── 冻结的系统提示词：提醒（2026-11-06） ───────────────

  /**
   * 这段对话冻结的系统提示词与此刻的来源比一比（只读：不连服务器、不写）。没冻结（没建过 agent、旧对话还没重新
   * 上锁、用户刚点了重建）→ `frozen: false`。人设按摘要比（{@link personaKeyOf}，环境值不算）；其余段落按此刻的
   * 来源现渲染一遍、与冻结的文本逐字比 —— 与上锁冻结时同一套渲染函数。
   */
  async promptStatus(): Promise<SystemPromptStatus> {
    const { sessionId } = this.deps
    const conversation = await this.deps.currentConversation()
    const stored = await this.deps.harness.snapshot(AgentStateDoc, conversation.id, BG)
    if (stored?.persona === undefined || stored.sections === undefined) {
      return { frozen: false, stale: [] }
    }
    const config = await this.deps.resolveAgentConfig(sessionId)
    const cwd = config.cwd ?? ''
    const stale = new Map<SystemPromptSectionKey, StaleSystemPromptSection>()
    if (stored.personaKey !== undefined) {
      const requested = normalizeToolNames('root', config.profile.tools, config.toolOverlay)
      const key = personaKeyOf({ kind: 'root', cwd, profile: config.profile, toolNames: requested })
      if (key !== stored.personaKey) stale.set('persona', { key: 'persona' })
    }
    for (const entry of await this.compareFrozenSections(stored, cwd)) stale.set(entry.key, entry)
    // 档案此刻会选、却没冻结进来的段落（档案后来多选了一段、宿主后来开了自动脱敏……）：此刻有内容就算变了 ——
    // 冻结的段落集合不会自己加段，重建才加
    const requestedNow = normalizeToolNames('root', config.profile.tools, config.toolOverlay)
    const pending = new Set(stored.unfrozenSections ?? [])
    const selectedNow = this.deps.promptExtensions
      .select({ kind: 'root', profile: config.profile, toolNames: requestedNow })
      .map((extension) => extension.name as PromptExtensionName)
      .filter((name) => name !== PROMPT_EXTENSION.persona)
    const selectedKeys = new Set(selectedNow.map(sectionKeyOf))
    // 冻结里有、档案此刻却不会再选的段落（关了项目感知、去掉了指令文件……）：重建之后它就没了 —— 也算变了
    for (const key of Object.keys(stored.sections)) {
      if (selectedKeys.has(key)) continue
      const file = instructionFileOfKey(key)
      stale.set(
        key as SystemPromptSectionKey,
        (file === undefined ? { key } : { key, file }) as StaleSystemPromptSection
      )
    }
    // 上次没冻结成的那几段（seam 出错，见上锁）：此刻照旧现解析、下一次上锁再冻结，没什么可比的
    const added = selectedNow.filter((name) => {
      const key = sectionKeyOf(name)
      return !Object.prototype.hasOwnProperty.call(stored.sections, key) && !pending.has(key)
    })
    if (added.length > 0) {
      const live = await this.deps.promptExtensions.renderSections({
        names: added,
        rootSessionId: sessionId,
        cwd,
        promptBlocks: config.profile.promptBlocks ?? [],
        compare: true
      })
      for (const [key, text] of Object.entries(live)) {
        if (text === null) continue
        const file = instructionFileOfKey(key)
        const entry = file === undefined ? { key } : { key, file }
        stale.set(key as SystemPromptSectionKey, entry as StaleSystemPromptSection)
      }
    }
    return {
      frozen: true,
      stale: SYSTEM_PROMPT_SECTION_ORDER.flatMap((key) => {
        const entry = stale.get(key)
        return entry === undefined ? [] : [entry]
      })
    }
  }

  /**
   * 冻结的段落与此刻的来源逐段比：按此刻的来源现渲染（`compare`：不进提示词）、与冻结的文本逐字比，交回不一致的
   * 那几段；一致的转告宿主（`noteSectionsCurrent`，桌面据此把 bot 文件记成已读）。
   */
  private async compareFrozenSections(
    stored: Readonly<AgentStateRecord>,
    cwd: string
  ): Promise<StaleSystemPromptSection[]> {
    const frozen = stored.sections ?? {}
    const names = PROMPT_EXTENSION_ORDER.filter(
      (name) =>
        name !== PROMPT_EXTENSION.persona &&
        Object.prototype.hasOwnProperty.call(frozen, sectionKeyOf(name))
    )
    if (names.length === 0) return []
    const { sessionId } = this.deps
    const live = await this.deps.promptExtensions.renderSections({
      names,
      rootSessionId: sessionId,
      cwd,
      promptBlocks: stored.promptBlocks ?? [],
      compare: true,
      // 读不出来的那一段：不算变也不算没变（不提醒、不转告）
      onError: (key, error) =>
        this.deps.logger.warn(
          `session ${sessionId}: reading the source of system prompt section ${key} failed: ${errorText(error)}`
        )
    })
    const stale: StaleSystemPromptSection[] = []
    const current: string[] = []
    for (const name of names) {
      const key = sectionKeyOf(name) as SystemPromptSectionKey
      if (!Object.prototype.hasOwnProperty.call(live, key)) continue
      const now = live[key] ?? null
      const was = frozen[key] ?? null
      if (sameSectionSource(key, now, was)) {
        current.push(key)
        continue
      }
      const file = instructionFileOfKey(key)
      stale.push(file === undefined ? { key } : { key, file })
    }
    this.deps.promptExtensions.noteSectionsCurrent(sessionId, current)
    return stale
  }

  /**
   * 按需计算单个系统提示词段落的「冻结 vs 最新」文本与行级 diff（只读：不连服务器、不写、不记已读）。
   * 未冻结或目标段落渲染失败时返回 null。
   */
  async promptSectionDiff(key: SystemPromptSectionKey): Promise<SystemPromptSectionDiff | null> {
    const { sessionId } = this.deps
    const conversation = await this.deps.currentConversation()
    const stored = await this.deps.harness.snapshot(AgentStateDoc, conversation.id, BG)
    if (stored?.persona === undefined || stored.sections === undefined) {
      return null
    }
    const config = await this.deps.resolveAgentConfig(sessionId)
    const cwd = config.cwd ?? ''
    const requested = normalizeToolNames('root', config.profile.tools, config.toolOverlay)

    let frozen: string | null = null
    let current: string | null = null

    if (key === PROMPT_SECTION_KEY.persona) {
      frozen = stored.persona.length > 0 ? stored.persona : null
      try {
        const livePersona = await computeFrozenAgentPrompt(
          { promptBlocks: this.deps.promptBlocks, logger: this.deps.logger },
          {
            kind: 'root',
            sessionId,
            rootSessionId: sessionId,
            cwd,
            toolNames: requested,
            profile: config.profile
          }
        )
        current = livePersona.persona.length > 0 ? livePersona.persona : null
      } catch (error) {
        this.deps.logger.warn(
          `session ${sessionId}: rendering diff for system prompt section ${key} failed: ${errorText(error)}`
        )
        return null
      }
    } else {
      frozen = Object.prototype.hasOwnProperty.call(stored.sections, key)
        ? (stored.sections[key] ?? null)
        : null
      const selectedNow = this.deps.promptExtensions
        .select({ kind: 'root', profile: config.profile, toolNames: requested })
        .map((extension) => extension.name as PromptExtensionName)
        .filter((name) => name !== PROMPT_EXTENSION.persona)
      const extName = selectedNow.find((name) => sectionKeyOf(name) === key)
      if (extName !== undefined) {
        let renderFailed = false
        const live = await this.deps.promptExtensions.renderSections({
          names: [extName],
          rootSessionId: sessionId,
          cwd,
          promptBlocks: config.profile.promptBlocks ?? [],
          compare: true,
          onError: (failedKey, error) => {
            renderFailed = true
            this.deps.logger.warn(
              `session ${sessionId}: rendering diff for system prompt section ${failedKey} failed: ${errorText(error)}`
            )
          }
        })
        if (renderFailed || !Object.prototype.hasOwnProperty.call(live, key)) return null
        current = live[key] ?? null
      } else {
        current = null
      }
    }

    const oldText = frozen === null ? '' : normalizeToLF(frozen)
    const newText = current === null ? '' : normalizeToLF(current)
    let diff = ''
    let addedLines = 0
    let removedLines = 0
    if (oldText !== newText) {
      diff = generateDiffString(oldText, newText, 3).diff
      for (const line of diff.split('\n')) {
        if (line.startsWith('+')) addedLines++
        else if (line.startsWith('-')) removedLines++
      }
    }

    const file = instructionFileOfKey(key)
    return {
      key,
      ...(file === undefined ? {} : { file }),
      frozen,
      current,
      diff,
      addedLines,
      removedLines
    }
  }

  // ─── 销毁 ───────────────────────────────────────

  /**
   * 销毁（K10/K13）：并发调用共享同一次；没锁 = 无操作（不发事件、不写、不调镜像，`stop` 也不调）。
   * `stop` 换掉缺省的「销毁之前让会话停下」（回退用不送达的那一版，P3-10a PIN-23）；共享到在途的那一次时
   * 不起作用。
   */
  destroy(stop?: () => Promise<void>, options: DestroyAgentOptions = {}): Promise<void> {
    if (this.destroying !== undefined) {
      if (options.forgetPrompt !== true) return this.destroying
      // 重建合流到在途的普通销毁上不能被吞掉：等它落定，再来一次带重建的（那时多半已经没锁，只删冻结的提示词）
      return this.destroying.catch(() => undefined).then(() => this.destroy(stop, options))
    }
    const tracked: Promise<void> = this.runDestroy(
      stop ?? this.deps.stopForDestroy,
      options
    ).finally(() => {
      if (this.destroying === tracked) this.destroying = undefined
    })
    this.destroying = tracked
    return tracked
  }

  private async runDestroy(stop: () => Promise<void>, options: DestroyAgentOptions): Promise<void> {
    await this.cancelPending()
    const lock = this.record
    if (lock === undefined) {
      // 没有 agent 也要重建：删掉当前对话冻结的那份（与上锁串行 —— 上锁等销毁落定，所以不会读到半截）
      if (options.forgetPrompt === true) {
        const conversation = await this.deps.currentConversation()
        await this.deps.harness.commit((tx) => forgetFrozenPrompt(tx, conversation.id), BG)
      }
      return
    }
    const { sessionId } = this.deps
    this.broadcast({ type: 'agent_closing', sessionId, closing: true })
    try {
      await stop()
      await this.clearStoredLock(options.forgetPrompt === true ? lock.conversationId : undefined)
      this.record = undefined
      this.deps.registry.uninstall({ name: agentExtensionName(lock.conversationId) })
      this.mirror(false)
    } finally {
      this.broadcast({ type: 'agent_closing', sessionId, closing: false })
    }
  }

  // ─── 杂项 ───────────────────────────────────────

  private mirror(locked: boolean): void {
    try {
      this.deps.onLockChange?.(this.deps.sessionId, locked)
    } catch (error) {
      this.deps.logger.warn(
        `onLockChange failed session=${this.deps.sessionId} locked=${locked}: ${errorText(error)}`
      )
    }
  }

  private broadcast(event: Parameters<RuntimeEventSink['broadcast']>[0]): void {
    try {
      this.deps.eventSink.broadcast(event)
    } catch (error) {
      this.deps.logger.warn(`broadcast failed session=${this.deps.sessionId}: ${errorText(error)}`)
    }
  }
}
