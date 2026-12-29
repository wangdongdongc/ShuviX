import type { AgentCompactResult } from '@shuvix/chat-protocol/chatApi'
import type {
  RebuildSystemPromptResult,
  SystemPromptStatus
} from '@shuvix/chat-protocol/systemPromptStatus'
import {
  emptySessionContextStatus,
  type SessionContextStatus,
  type SystemPromptSectionDiff
} from '@shuvix/chat-protocol/contextStatus'
import {
  resolveSessionWorkingDirectory,
  tempWorkspaceOwnerOf as sharedTempWorkspaceOwnerOf
} from '@shuvix/chat-protocol/sessionWorkspace'
import { v7 as uuidv7 } from 'uuid'
import {
  isSessionScopedToolName,
  isToolSelectionEntry,
  toolOptOut,
  optedOutTools,
  withToolsSelected
} from '@shuvix/chat-protocol/toolSelection'
import { join, basename } from 'path'
import { rmSync, existsSync } from 'fs'
import { sessionRecords } from './sessionRecords'
import { sessionDayPromptDao } from '../dao/sessionDayPromptDao'
import { recordSessionCreated } from './sessionDayPromptService'
import {
  readSessionRunConfig,
  recordSessionModel,
  recordSessionThinkingLevel,
  isDurableSession
} from './sessionStorage'
import { httpLogDao } from '../dao/httpLogDao'
import { providerDao } from '../dao/providerDao'
import { resolveDefaultModelSelection } from '@shuvix/app-storage'
import { projectDao } from '../dao/projectDao'
import {
  ProjectMembershipBlockedError,
  isSessionProjectMembershipAllowed,
  prepareNewSession,
  planSessionDeletion
} from '@shuvix/app-storage'
import { projectService } from './projectService'
import { settingsDao } from '../dao/settingsDao'
import { t } from '../i18n'
import { toolResultResourceUri } from '@shuvix/chat-protocol/resourceUri'
import { getTempWorkspace, getToolResultsBase, tempWorkspaceOwnerOf } from '../utils/paths'
import {
  getDefaultExecClient,
  getRemoteTempWorkspaceBase,
  getRemoteTempWorkspacePath,
  isExternalDefaultExecd,
  peekDefaultExecSysInfo
} from '../utils/execd/defaultExecClient'
import { filterAvailableTools } from './toolAggregator'
import { isFixedBuiltinMcpToolEntry } from './builtinMcp/names'
import { mcpService } from './mcpService'
import { sessionAcl } from './acl'
import type {
  Session,
  SessionInfo,
  SessionCreateParams,
  SessionModelMetadata,
  AgentInitResult,
  AgentChangePreview,
  AgentNewSessionDefaults,
  ModelCapabilities
} from '../types'
import type { Project, SessionSettings } from '../dao/types'

import {
  DEFAULT_THINKING_LEVEL,
  defaultThinkingLevelOf,
  type SelectableThinkingLevel,
  type ThinkingLevel
} from '@shuvix/chat-protocol/types/thinking'
import {
  AgentCreationError,
  CHAT_PROFILE_NAME,
  NOTEBOOK_PROFILE_NAME,
  BOT_PROFILE_NAME,
  SessionClosedError,
  TAB_PROFILE_NAME,
  WORK_PROFILE_NAME,
  KNOWLEDGE_WRITER_PROFILE_NAME,
  resolveLockModel,
  rowForProviderId,
  toInProcessAgentType,
  type AgentConfig,
  type DurableSession,
  type LockRecord
} from '@shuvix/agent-runtime'
import {
  HOST_ONLY_PROFILE_NAMES,
  normalizeToolNames,
  type McpToolDeclaration,
  type SubAgentModelConfig
} from '@shuvix/agent-runtime'
import {
  isBotSessionSettings,
  projectContextIdOf,
  workProjectOf
} from '@shuvix/chat-protocol/botSession'
import { isHiddenProjectId } from '@shuvix/chat-protocol/hiddenProjects'
import type { KnowledgeLibrarianBinding } from '@shuvix/chat-protocol/knowledge'
import type { InputRequest } from '@shuvix/chat-protocol/types/inputRequest'
import { chromeTabOf, isChromeTabSessionSettings } from '@shuvix/chat-protocol/chromeTabSession'
import {
  DEFAULT_RUNTIME_ENV_SETTING_KEY,
  HOST_ENVIRONMENT_ID
} from '@shuvix/chat-protocol/runtimeEnvironment'
import { runtimeEnvStore } from './runtimeEnv'
import { runtimeDriverRegistry } from './runtimeEnv/driver'
import { isLegacySession } from './legacySession'
import { agentService } from './agentService'
// 仅在方法体内调用：几个模块的构造期都不互相触碰，ESM 活绑定下无初始化环
import { AgentSession, clearAgentScopedState, destroySessionRuntime } from './agentSession'
import { setDriverAttendanceLookup } from './driverAttendance'
import { botService } from './botService'
import { unreadService } from './unreadService'
import { getSessionHost, peekSessionHost } from './sessionHost'
import { getModelRegistry, providerCredentialPort } from './models'
import { peekSyncHub } from '../frontend/sync/syncWiring'
import { effectiveRunState, mirroredAgentLocked, writeSessionMirror } from './sessionMirror'
import { killBySession, setBgTaskNotifier } from './bgTaskService'
import { killRemoteTasksBySession } from './builtinMcp/sshRemoteTasks'
import { resolveProfileModelSpec } from '../agents/agentHost'
import {
  broadcastSessionConfigChanged,
  broadcastSessionListChanged,
  broadcastSessionTitleChanged
} from '../utils/sessionConfigBroadcast'
import { registerUserInputParticipant } from './userInputBroker'
import { createLogger } from '../logger'
import { deleteSessionArtifacts } from './artifacts/store'
import { removeShownImages } from './shownImages'
import { removeSessionLibraryLinks } from './fileLibrary'
import { cleanupSession as cleanupSandboxSession } from './sandbox'

const log = createLogger('SessionService')

/**
 * 新建 / fork 的会话建成当天就进日历（内存会话、Chrome 标签页会话由 recordSessionCreated 自己排除）。
 * 入账失败只记日志：一行日历不值得让建会话失败 —— fork 插行之后抛出还会留下一条没人删的行
 */
function recordCreatedOnCalendar(sessionId: string, timestamp: number): void {
  try {
    recordSessionCreated(sessionId, timestamp)
  } catch (err) {
    log.warn(`日历入账失败 session=${sessionId}: ${err}`)
  }
}

/** 思考档位的合法值（会话设置里写坏的值按缺省处理，PIN-03） */
const THINKING_LEVELS: readonly string[] = [
  'off',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max'
] satisfies readonly ThinkingLevel[]

/**
 * 会话设置里的思考档位 → 合法档位。没设过 / 写坏了 → 按模型能力给缺省：声明了 reasoning 的模型
 * 用 `fallback`（设置里的默认思考等级，没配过就是 DEFAULT_THINKING_LEVEL），否则 'off'（与 pi-durable
 * 之前的 resolveInitialThinkingLevel、以及界面 useSessionInit 的口径一致；显式存下的值含 'off' 一律照用）。
 * 没声明 reasoning 的模型不吃默认档：自定义提供商的模型 pi 一律当作能思考，档位会原样发给上游。
 */
/** 一条会话的档案（resolveAgentProfileName 那个名字对应的；对不上 → undefined） */
type SessionProfile = ReturnType<typeof agentService.getProfile>

function sessionThinkingLevel(
  raw: unknown,
  reasoning: boolean | undefined,
  fallback: ThinkingLevel
): ThinkingLevel {
  if (typeof raw === 'string' && THINKING_LEVELS.includes(raw)) return raw as ThinkingLevel
  return reasoning ? fallback : 'off'
}

/**
 * 会话的工作目录：项目根 → 无项目会话自带的目录（settings.workingDirectory）→ 临时工作区。
 * 三处要这个答案（getById / resolveSessionAgentContext / toolContext 经 getById），口径只写在这里。
 */
function workingDirectoryOf(
  sessionId: string,
  projectPath: string | undefined,
  settings: SessionSettings | undefined
): string {
  const useExternalDefault = isExternalDefaultExecd()
  return resolveSessionWorkingDirectory({
    sessionId,
    projectPath,
    settingsWorkingDirectory: settings?.workingDirectory,
    tempWorkspaceFor: (sid) =>
      useExternalDefault ? getRemoteTempWorkspacePath(sid) : getTempWorkspace(sid)
  })
}

/**
 * 删掉一个已经没人用的临时工作区（`owner` 那条会话的 `temp_workspace/<id>`）：主人那一行还在，或还有会话的
 * `settings.workingDirectory` 指着它（会话 fork、临时会话的子会话共用的），就留着。目录不在就什么都不查。
 */
function removeTempWorkspaceIfUnused(dir: string, owner: string): void {
  const useExternalDefault = isExternalDefaultExecd()
  if (!useExternalDefault && !existsSync(dir)) return
  if (sessionRecords.pick(owner, ['id']) || sessionRecords.existsWithWorkingDirectory(dir)) return
  // 若该临时目录位于外部默认执行环境或仍挂载在运行中的 Unkernel 环境里，异步尽力清理/卸载
  void import('./sessionExecEnv')
    .then((m) => m.unmountTempWorkspaceFromRuntimeEnvs?.(owner, dir))
    .catch(() => undefined)
  if (useExternalDefault) return
  try {
    rmSync(dir, { recursive: true, force: true })
  } catch {
    /* 删不掉只是留下一个临时目录，不值得让删会话失败 */
  }
}

/**
 * 删掉按 `owner` 起名的会话临时目录 —— 只在没人用它的时候：主人那一行还在，或还有 fork / 子会话的 `settings.tempDirOwner`
 * 指着它，就留着（与临时工作区同一条规则）
 */
function removeTempDirIfUnused(owner: string): void {
  if (sessionRecords.pick(owner, ['id']) || sessionRecords.existsWithTempDirOwner(owner)) return
  cleanupSandboxSession(owner)
}

/**
 * 只留勾选里该有的条目并去重保序：会话级工具名（mcp:）与取消档案声明项的记号
 * （`-mcp:`，见 chat-protocol `toolSelection.ts`）—— 扩展能力勾选里不该有别的东西。旧会话里存着的
 * `skill:` / `-skill:` 条目在这里被滤掉：技能不再按会话勾选（2026-10-28）
 */
function sessionScopedTools(names: readonly string[]): string[] {
  return [
    ...new Set(
      names.filter((name) => isToolSelectionEntry(name) && !isFixedBuiltinMcpToolEntry(name))
    )
  ]
}

/** 预判时套在会话配置上的「想改成的样子」（省略的项 = 照会话设置；模型的两项一起给才算） */
interface SessionConfigOverrides {
  enabledTools?: readonly string[]
  provider?: string
  model?: string
}

/**
 * 会话服务 — 管理会话 CRUD，以及会话运行时（SessionHost 上的 DurableSession，经 AgentSession 门面）的
 * 取用 / 销毁。会话存储的打开 / 关闭 / LRU 归 SessionHost（services/sessionHost）；agent 的创建与
 * agent_created / agent_closing 事件归运行时的锁（第一次发送时创建，K3）。
 */
export class SessionService {
  /** 删除会话时要先收尾的（目标模式的计时器与状态表 —— 由 main 入口登记，免得这里 import 回去成环） */
  private readonly deleteListeners: Array<(sessionId: string) => void> = []

  /** 登记删除会话时的收尾（在关停运行时之前调；抛错只记日志） */
  onDeleting(listener: (sessionId: string) => void): void {
    this.deleteListeners.push(listener)
  }

  constructor() {
    // 后台任务 / 子会话跑完 → 告知该会话（见 deliverNotice）
    setBgTaskNotifier((sessionId, text) => void this.deliverNotice(sessionId, text))
    // 别的会话发进来的消息跟发送方那一轮的状态（无人值守的运行开出来的那一轮也是无人值守）
    setDriverAttendanceLookup(
      (sessionId) =>
        peekSessionHost() !== undefined && this.getAgentSession(sessionId)?.unattended === true
    )
  }

  /** 主进程唯一的 SessionHost（懒建） */
  private get host(): ReturnType<typeof getSessionHost> {
    return getSessionHost()
  }

  /**
   * 后台通知送达（PIN-05）：开着的会话直接用，没开就 peek（存储在才打开，**从不创建**）。
   * 会话有 agent（锁着）→ 门面的 notify（运行时路由：steer / 自动续跑 / 写入 / 推迟）；
   * 没有 agent → 只写一条通知条目 —— 一条通知不该替一条没人在用的会话创建 agent。
   */
  private async deliverNotice(sessionId: string, text: string): Promise<void> {
    try {
      await this.deliverNoticeOrThrow(sessionId, text)
    } catch (err) {
      log.warn(`后台任务通知失败 session=${sessionId}: ${err}`)
    }
  }

  /**
   * 子会话完成通知送达父会话（P2-10，PIN-13）：与后台通知同一条路（开着的直接用、没开就 peek，
   * **从不创建**；锁着走门面的 notify，没锁只写一条通知条目），只是带上种类与 requestId
   * （`subsession-done:<子会话>:<submission>`，重复送达按它去重）。父会话的行已经没了 → 什么都不做。
   * `wake: false`（运行器说这次驱动不是本进程发起、还记着的，option A）→ 锁着也只写入、不起一轮。
   * 送达失败**抛出**：运行时据此留着子会话的 driven-run 标记，下次打开再报。
   */
  async deliverSubSessionNotice(
    parentId: string,
    text: string,
    requestId: string,
    options: { wake: boolean } = { wake: true }
  ): Promise<void> {
    if (!sessionRecords.pick(parentId, ['id'])) return
    await this.deliverNoticeOrThrow(
      parentId,
      text,
      { kind: 'sub-session', requestId },
      options.wake
    )
  }

  /**
   * `wake = false`（本进程不认得的子会话驱动，option A）：父会话锁着也只写一条通知（不起一轮、不插话 ——
   * 忙着时排进收件箱，在它的下一个边界落下；被中断时推迟到继续 / 下一次发送），父会话的下一轮看得见它。
   */
  private async deliverNoticeOrThrow(
    sessionId: string,
    text: string,
    options?: { kind: string; requestId: string },
    wake = true
  ): Promise<void> {
    const session = await this.peekDurableSession(sessionId)
    if (!session) return
    if (wake && session.lock) await AgentSession.of(session).notify(text, options)
    else await session.writeNotice({ text, kind: 'background', ...options })
  }

  /** 打开着的会话；没开就 peek（存储存在才打开，从不创建；旧格式 / 宿主已封存 → undefined） */
  private async peekDurableSession(sessionId: string): Promise<DurableSession | undefined> {
    const open = this.host.get(sessionId)
    if (open) return open
    if (!isDurableSession(sessionId)) return undefined
    return this.host.peek(sessionId)
  }

  // ─── DB CRUD ──────────────────────────────────

  /**
   * 获取所有会话（侧栏列表）。Chrome 标签页会话不在其中：它是那个标签页的临时对话，
   * 不是用户的一条会话记录（寿命跟着标签页，见 chromeTabSession.ts）。
   */
  list(): Session[] {
    return sessionRecords
      .findAll()
      .filter((s) => !isChromeTabSessionSettings(s.settings))
      .map((s) => this.withEffectiveRunState(s))
  }

  /**
   * 运行标记换成界面口径（`effectiveRunState`，P3-12）：镜像 `busy` 而会话没在本进程打开 → `interrupted`。
   * 只读：宿主还没建就不建（那时没有任何会话开着），不 open / peek，不写行。
   */
  private withEffectiveRunState<T extends Session>(session: T): T {
    const runState = session.settings?.runState
    if (runState !== 'busy') return session
    const isOpen = peekSessionHost()?.get(session.id) !== undefined
    const effective = effectiveRunState(runState, isOpen)
    if (effective === runState) return session
    return { ...session, settings: { ...session.settings, runState: effective } }
  }

  /**
   * 获取单个会话（含计算属性 workingDirectory）。
   *
   * 扩展能力勾选原样在 `settings.enabledTools` 里；要「创建 Agent 时会用的那份」（滤掉不再
   * 可用的项、旧会话补上继承值）走 `agent.init`（AgentInitResult.enabledTools）。
   */
  getById(id: string): SessionInfo | undefined {
    const session = sessionRecords.findById(id)
    if (!session) return undefined
    // 所属项目，或 bot 会话引用的工作项目（项目被删 → 没有，退回 settings.workingDirectory 那份路径快照）
    const projectId = projectContextIdOf(session)
    const project = projectId ? projectDao.pick(projectId, ['path', 'settings']) : undefined
    return {
      ...this.withEffectiveRunState(session),
      workingDirectory: workingDirectoryOf(id, project?.path, session.settings)
    }
  }

  /**
   * 新会话从项目继承的扩展能力勾选（mcp:）：
   *  - 项目在编辑页保存过扩展能力 → 那一份（只做 mcp: 净化与去重）；
   *  - 项目从没保存过、不属于任何项目（或项目已删）→ 空。
   * 没有「默认全开」：不管在不在项目里，没人勾过就一个都不勾，要用什么由用户自己勾。
   *
   * **继承时不按「此刻可用」过滤**：MCP 的可用 = 此刻已连接，刚启动还没连上的服务器会被当成
   * 不存在，而这里的结果要落库 —— 过滤一次就永久丢掉。可用性只在创建 Agent 那一刻过滤
   * （resolveSessionAgentContext），设置里的原值不动。
   */
  /** 一个（引用的）工作项目此刻的路径；没给、项目不在 → undefined（调用方退回路径快照 / 临时工作区） */
  private workProjectPath(projectId: string | undefined): string | undefined {
    return projectId ? projectDao.pick(projectId, ['path'])?.path || undefined : undefined
  }

  private inheritedEnabledTools(projectId: string | null): string[] {
    const saved = projectId
      ? projectDao.pick(projectId, ['settings'])?.settings?.enabledTools
      : undefined
    return Array.isArray(saved) ? sessionScopedTools(saved) : []
  }

  /**
   * 一条会话「照规矩」该有的勾选：子会话抄父会话（父会话也是没有这个键的旧会话时，按父会话
   * 自己的项目算 —— 与父会话下次解析出来的是同一份，且不替父会话落库）；其余按项目继承。
   * 新建会话（create）与旧会话补键（sessionEnabledTools）共用这一条。
   */
  private inheritedSelection(parentId: string | null, projectId: string | null): string[] {
    const parent = parentId ? sessionRecords.pick(parentId, ['projectId', 'settings']) : undefined
    if (!parent) return this.inheritedEnabledTools(projectId)
    const parentTools = parent.settings?.enabledTools
    return Array.isArray(parentTools)
      ? sessionScopedTools(parentTools)
      : this.inheritedEnabledTools(projectContextIdOf(parent))
  }

  /**
   * 会话的扩展能力勾选（`settings.enabledTools`）原值 —— 只滤掉不该在勾选里的条目（旧会话里存着的
   * `skill:` / `-skill:`，见 sessionScopedTools），不按可用性滤：已经没了的服务器照样当作勾着交出去。
   *
   * 缺这个键的只有改制前建的旧会话：按新建会话同一条规则（inheritedSelection —— 子会话抄父会话，
   * 其余按项目继承）算一次**并落库** —— 之后它和新会话一样是一份快照，不跟着项目配置的后续修改
   * 漂移。会话不存在返回 []。
   */
  private sessionEnabledTools(sessionId: string): string[] {
    const row = sessionRecords.pick(sessionId, ['projectId', 'parentId', 'settings'])
    if (!row) return []
    const stored = row.settings?.enabledTools
    if (Array.isArray(stored)) return sessionScopedTools(stored)
    const inherited = this.inheritedSelection(row.parentId, projectContextIdOf(row))
    sessionRecords.updateSettings(sessionId, { enabledTools: inherited })
    log.info(`补齐旧会话的扩展能力勾选 session=${sessionId} tools=[${inherited.join(',')}]`)
    return inherited
  }

  /**
   * 创建新会话。
   *
   * **不预写模型类运行配置** —— provider / model / thinkingLevel 存会话设置（`settings.model` /
   * `settings.thinkingLevel`），新会话还没有设过。首次 resolveSessionAgentContext 时按「设置里没有 →
   * 这条会话档案声明的 → 全局默认」解析；用户第一次显式切换（或子会话继承父会话）才写下（sessionStorage 的
   * recordSessionModel / recordSessionThinkingLevel）。
   *
   * 扩展能力勾选（`settings.enabledTools`）则在这里定下来，**恒写键**（空数组也写 —— 缺键
   * 专指改制前的旧会话）：项目会话继承项目保存过的扩展能力（项目没保存过就是空，见
   * inheritedEnabledTools），无项目的会话为空，子会话抄父会话的勾选。之后只在 Agent 还没
   * 创建时可改（updateEnabledTools）。
   *
   * params.notebookPath 非空时创建「笔记本会话」：绑定项目内的一个 md 文件、标题默认取 basename
   * （调用方可经 params.title 显式给标题）。
   *
   * params.parentId 非空时创建**子会话**：形态仍是普通会话，只是多一个父指针。
   * projectId 恒随父会话（工作目录是会话的地基，跨项目的子会话没有可用语义）——
   * 调用方传的 projectId 在这种情况下被忽略；扩展能力勾选同样跟着抄一份，它是 settings
   * 的键所以在这里，而模型 / 思考档位是会话树上的 change entry，
   * 由 `subSessionRunner.seedRunConfig` 在建完之后种（见那里的说明）。
   *
   * `options.ephemeral` 为真时建**内存会话**：行只在内存里（sessionRecords）、对话树也只在内存里
   * （sessionStorage），不进侧栏、不进日历、不记活跃、不记 LLM 请求日志，进程一退就没了 —— 寿命归
   * 开它的宿主管，用完由宿主 `delete`。它是主进程内部的选项，刻意不在 SessionCreateParams 里：
   * 渲染层经 IPC 建不出内存会话。内存会话的子会话**同为内存会话**（按父会话推定，不看 options）：
   * 父会话一删，子会话随级联删除一起消失，不会在库里留下一条挂在不存在的父会话下的子会话。
   * 同一个理由，父会话是一条已被删掉的内存会话时拒绝创建，而不是建出一条孤儿。
   *
   * `options.workingDirectory`（绝对路径）给**不属于任何项目**的会话指定工作目录，代替临时工作区；
   * 有项目时忽略。同样只有主进程能给。子会话不看 options，随父会话此刻解析出的工作目录：父会话自带的目录，
   * 或父会话的临时工作区 —— 与 fork 同一条（`insertForkRow`），子会话和父会话读写的是同一批文件（用户
   * 2026-10-22：子会话几乎必然要读写父会话的工作区）；借来的临时工作区直到用它的最后一条会话被删才删（见 `delete`）。
   * 会话临时目录同样随父会话（`settings.tempDirOwner`，有没有项目都一样），也是最后一条用它的会话被删才删。
   *
   * `options.id` 由调用方定 id（P2-10 PIN-05，子会话 create 动作的重跑幂等）：同一父会话下已有这一行 →
   * 原样交回、什么都不写；这个 id 落在别的父会话（或根上）→ 抛错。同样只有主进程能给。
   */
  create(
    params?: SessionCreateParams,
    options?: {
      ephemeral?: boolean
      workingDirectory?: string
      id?: string
      triggerRun?: boolean
      knowledgeLibrarian?: KnowledgeLibrarianBinding
    }
  ): Session {
    // 调用方给定 id（子会话的 create 动作把它记在工具的 memo 里，崩溃后重跑拿到同一个，P2-10 PIN-05）：
    // 幂等 —— 同一父会话下已有这一行就原样交回（不再插入、不再广播、勾选不再抄一遍）；落在别处就拒绝
    if (options?.id !== undefined) {
      const existing = sessionRecords.findById(options.id)
      if (existing) {
        if (existing.parentId !== (params?.parentId ?? null)) {
          throw new Error(`Session ${options.id} already exists under a different parent`)
        }
        return existing
      }
    }
    const id = options?.id ?? uuidv7()
    // Chrome 标签页会话：无项目、无父会话、不是笔记本也不是 bot、不继承任何扩展能力勾选 ——
    // 它的工具全由基座档案 `tab` 声明（含 mcp:chrome），形态推导见 resolveAgentProfileName
    const chromeTab = chromeTabOf(params)
    const notebookPath = chromeTab ? undefined : params?.notebookPath
    const now = Date.now()
    const parentId = chromeTab ? null : (params?.parentId ?? null)
    const parent = parentId ? sessionRecords.pick(parentId, ['projectId', 'settings']) : undefined
    // 父会话行不在了，一般照旧建（一个坏指针不值得拒绝建会话）—— 唯独它曾是内存会话：那是宿主刚把它
    // 删掉，此刻建出来的子会话要么落库成侧栏里的孤儿，要么成为谁也不会去删的内存会话，两样都不对
    if (parentId && !parent && sessionRecords.wasEphemeral(parentId)) {
      throw new Error(`Parent session ${parentId} has been deleted`)
    }
    const ephemeral = parentId ? sessionRecords.isEphemeral(parentId) : !!options?.ephemeral
    let pid = chromeTab ? null : parent ? parent.projectId : (params?.projectId ?? null)
    // 有项目的父会话不算：子会话的工作目录恒为项目根，也不该替父会话把临时工作区建出来
    let workingDirectory = parentId
      ? parent && !parent.projectId
        ? workingDirectoryOf(
            parentId,
            this.workProjectPath(workProjectOf(parent.settings)),
            parent.settings
          )
        : undefined
      : chromeTab
        ? undefined
        : options?.workingDirectory
    // 临时目录也随父会话（它借的那个、否则父会话自己的），项目会话的子会话一样：派给子会话的是同一件事，父会话
    // 交代任务时写的是自己那个临时目录里的路径（基线、造好的数据），各用各的就是子会话往那里写要询问、受限命令
    // 被沙箱拒（coding probe 2026-11-06，两个模型都撞上）。父会话行不在 → 用自己的
    const tempDirOwner = parent && parentId ? (parent.settings.tempDirOwner ?? parentId) : undefined

    // bot 会话：绑定一个 bot，**有根**（根档案 bot，形态推导见 resolveAgentProfileName）。空串 / 空白视同没给
    const bot = chromeTab ? undefined : params?.bot?.trim() || undefined
    // bot 会话**只归属 bot**（2026-10-31）：不当任何项目的成员。调用方给的项目（新建时选的工作位置、触发绑定
    // 写的 project、旧入口传的 projectId）记成引用 `workProject` + 项目路径快照；项目不在 / 是隐藏的承载项目
    // → 临时工作区。子会话抄父会话引用的那个（工作目录上面已随父会话）
    let workProject = parent && !parent.projectId ? workProjectOf(parent.settings) : undefined
    if (bot && !parentId && !notebookPath) {
      const ref = params?.workProject?.trim() || params?.projectId || undefined
      const path = ref && !isHiddenProjectId(ref) ? this.workProjectPath(ref) : undefined
      pid = null
      workProject = path ? ref : undefined
      workingDirectory = path
    }
    // 运行环境 ID：Chrome 标签页固定走宿主机；普通笔记本不继承全局默认运行环境，仅在显式指定非默认
    // envId（例如运行环境自定义技能笔记）时保留；显式指定 runtimeEnvId 时优先采用（传 'host' 表示强制本机）；
    // 其余未指定时子会话继承父会话，根会话按全局默认运行环境固化
    let runtimeEnvId: string | undefined
    if (chromeTab) {
      runtimeEnvId = undefined
    } else if (notebookPath) {
      const explicit = params?.runtimeEnvId?.trim()
      runtimeEnvId =
        explicit && explicit !== HOST_ENVIRONMENT_ID && runtimeEnvStore.get(explicit)
          ? explicit
          : undefined
    } else if (params?.runtimeEnvId !== undefined) {
      const explicit = params.runtimeEnvId.trim()
      runtimeEnvId =
        explicit && explicit !== HOST_ENVIRONMENT_ID && runtimeEnvStore.get(explicit)
          ? explicit
          : undefined
    } else if (parent) {
      const parentEnv = parent.settings?.runtimeEnvId
      runtimeEnvId =
        parentEnv && parentEnv !== HOST_ENVIRONMENT_ID && runtimeEnvStore.get(parentEnv)
          ? parentEnv
          : undefined
    } else {
      const configuredDefaultEnv = settingsDao.findByKey(DEFAULT_RUNTIME_ENV_SETTING_KEY)?.trim()
      runtimeEnvId =
        configuredDefaultEnv &&
        configuredDefaultEnv !== HOST_ENVIRONMENT_ID &&
        runtimeEnvStore.get(configuredDefaultEnv)
          ? configuredDefaultEnv
          : undefined
    }
    // 子会话抄父会话的勾选，其余按项目继承（与旧会话补键同一条规则，见 inheritedSelection）——
    // 引用的工作项目也算：选了项目的 bot 会话按项目来（用户 2026-10-31）
    const enabledTools = chromeTab
      ? []
      : this.inheritedSelection(parentId, pid ?? workProject ?? null)
    const session: Session = prepareNewSession({
      id,
      title: params?.title,
      defaultTitle: notebookPath ? basename(notebookPath) : t('agent.defaultTitle'),
      projectId: pid,
      parentId,
      // 新会话一律用当前版本的存储（共享创建默认）；建成后不再改（见 sessionStorageKind.ts）
      // 指令文件不预写配置：留空即「未显式配置」，注入时按 AGENTS.md → CLAUDE.md 优先级自动选
      settings: {
        ...(notebookPath ? { notebookPath } : {}),
        // 自带工作目录只给无项目会话：有项目时工作目录恒为项目根。子会话随父会话（与 projectId
        // 同一条理由 —— 工作目录是会话的地基；父会话用临时工作区就共用那一个），调用方给的不算
        ...(!pid && workingDirectory ? { workingDirectory } : {}),
        ...(tempDirOwner ? { tempDirOwner } : {}),
        // 只在有值时写键：缺省即无键
        ...(bot ? { bot } : {}),
        ...(workProject ? { workProject } : {}),
        // 触发器开出来的运行会话（只有 botTriggerService 给）：侧栏行首是定时器图标
        ...(bot && !parentId && options?.triggerRun ? { triggerRun: true } : {}),
        ...(runtimeEnvId ? { runtimeEnvId } : {}),
        // 路径授权不在设置里：会话权限表（services/acl）在下面 insert 之后生成，子会话复制父会话的授予行
        ...(chromeTab ? { chromeTab } : {}),
        // 知识库管理员临时会话：不抄父级/项目勾选，档案声明的工具外一个 mcp 都不加；工作目录走上面的 workingDirectory
        ...(options?.knowledgeLibrarian
          ? { knowledgeLibrarian: { ...options.knowledgeLibrarian } }
          : {}),
        // 扩展能力勾选恒写键（见方法注释）
        enabledTools: options?.knowledgeLibrarian ? [] : enabledTools
        // 档案**不在这里写**：根 Agent 的档案由会话形态推导（项目会话 work / 无项目 chat /
        // 笔记本 notebook / bot 会话 bot，见 resolveAgentProfileName），没有可选的东西。只有子会话在父级
        // 点名档案时由 subSessionRunner 经 pinAgentProfile 钉一个显式值。
      },
      now
    })
    const releaseMembership = projectService.admitMembership([pid])
    try {
      sessionRecords.insert(session, { ephemeral })
      // 权限表：派生行按此刻的设置生成；子会话先复制父会话授予的路径（快照，之后各管各的）
      sessionAcl.initialize(id, parentId ? { sessionId: parentId, fork: false } : undefined)
      recordCreatedOnCalendar(id, now)
      // 内存会话不在任何列表里，没有列表变化可广播
      if (!ephemeral) broadcastSessionListChanged()
      // 注：指令文件不在创建时注入。改为在用户首次发送 prompt 时按当前配置懒注入
      // （由 AgentSession.prompt 判定 agent 上下文是否为空），使得用户可以在
      // 创建会话后、发送第一条消息前任意切换配置。
      return session
    } finally {
      releaseMembership()
    }
  }

  /**
   * 会话 fork 的那一行（services/sessionFork 在存储拷好、收完尾之后调）：一条新会话，放在源会话旁边 ——
   * 同一个项目、同一个父会话（源会话是子会话时 fork 也挂在那个父会话下，钉着的档案随之有效）。设置里抄
   * 「这场对话是怎么跑的」：模型、思考档位、扩展能力勾选、知识库、bot 绑定、子会话的档案钉子；权限表复制
   * 源会话授予的路径与工作目录那一行的访问方式（授权是用户在这场对话里给的，fork 的历史里就有那几次批准）。**工作目录共用**：项目会话本来就在项目根；
   * 不属于项目的源会话把它此刻解析出的工作目录（通常是它自己的临时工作区）写进 fork 的 `workingDirectory`
   * —— 历史里的绝对路径照样对得上，两条会话改的是同一批文件（用户 2026-10-20）；这样的临时工作区直到用它的
   * 最后一条会话被删才删（见 `delete`）。不抄的：笔记本 / 标签页（fork 不给它们，见 chat-protocol 的
   * sessionFork）、标题来源、锁与运行状态的镜像（新行从空闲起）。
   * 不广播 —— 调用方在 fork 完全做好之后再广播一次列表变化。
   */
  insertForkRow(source: Session, id: string): Session {
    const from = source.settings
    const releaseMembership = projectService.admitMembership([source.projectId])
    try {
      return this.insertForkRowAdmitted(source, id, from)
    } finally {
      releaseMembership()
    }
  }

  private insertForkRowAdmitted(source: Session, id: string, from: SessionSettings): Session {
    const settings: SessionSettings = {}
    // 扩展能力勾选只带 mcp: 条目过去：旧会话里存着的 skill: 条目不再被认，分支不必再抄一份
    if (from.enabledTools) settings.enabledTools = sessionScopedTools(from.enabledTools)
    if (from.knowledgeBases) settings.knowledgeBases = [...from.knowledgeBases]
    if (from.bot) settings.bot = from.bot
    // bot 会话引用的工作项目照抄（工作目录在下面：项目路径，项目不在了就是源会话那份快照）
    const workProject = workProjectOf(from)
    if (workProject) settings.workProject = workProject
    if (from.agentProfile) settings.agentProfile = from.agentProfile
    if (from.model) settings.model = { ...from.model }
    if (from.thinkingLevel) settings.thinkingLevel = from.thinkingLevel
    if (from.runtimeEnvId) settings.runtimeEnvId = from.runtimeEnvId
    // 临时目录共用源会话的（它借的那个、否则它自己的）：人设里冻结着那条路径，fork 沿用人设才命中缓存
    settings.tempDirOwner = from.tempDirOwner ?? source.id
    if (!source.projectId) {
      settings.workingDirectory = workingDirectoryOf(
        source.id,
        this.workProjectPath(workProject),
        from
      )
    }
    const now = Date.now()
    const forkTitle =
      source.title === t('agent.defaultTitle')
        ? source.title
        : t('agent.forkTitle', { title: source.title })
    const session: Session = prepareNewSession({
      id,
      // 源会话还是缺省标题（自动标题还没起过）：fork 也留缺省标题，它的第一条消息照样触发自动标题
      title: forkTitle,
      defaultTitle: forkTitle,
      projectId: source.projectId,
      parentId: source.parentId,
      settings,
      now
    })
    sessionRecords.insert(session, { ephemeral: false })
    sessionAcl.initialize(id, { sessionId: source.id, fork: true })
    recordCreatedOnCalendar(id, now)
    return session
  }

  /** bot 会话判定 —— 绑定了一个 bot。口径在 chat-protocol 的 botSession（两个宿主与三层 UI 共用一份） */
  isBotSession(sessionId: string): boolean {
    return isBotSessionSettings(sessionRecords.pickSettings(sessionId, ['bot']))
  }

  /**
   * bot 会话自己那份 bot 文件的绝对路径 —— 会话权限表 `bot` 派生行的来源（main 注入 acl 的 setAclBotFile）。
   * 只在根 Agent 落在基座 `bot` 上时给，与人设注入同一个形态判定（标签页 / 笔记本形态优先）；否则、或绑定的
   * md 已不在 → null
   */
  ownBotFile(sessionId: string): string | null {
    if (this.resolveAgentProfileName(sessionId) !== BOT_PROFILE_NAME) return null
    return botService.fileOf(sessionId)
  }

  /**
   * 解析会话根 Agent 的档案名 —— **由会话形态推导**，不是用户选的：
   *
   *  - 笔记本会话（settings.notebookPath 非空）恒为 `notebook`
   *    （用户覆盖 `~/.shuvix/agents/notebook.md` 经 getProfile 按名合并自动生效）；
   *  - bot 会话（settings.bot 非空）恒为 `bot`：人设与记忆是根 agent 系统提示词里活的 `bot_profile`
   *    段落（`shuvix.prompt.bot`，每次请求经 agentHost 的 resolveBotContext 现解析）；
   *  - Chrome 标签页会话（settings.chromeTab）恒为 `tab`；
   *  - 子会话可以带一个父级点名、`pinAgentProfile` 钉下的 `settings.agentProfile`
   *    （如 `coding`）：档案还在就用它。档案是纯 md 驱动的，用户随时可能删掉某个
   *    `~/.shuvix/agents/<name>.md`，钉着一个已不存在的名字时回落形态基座而不是卡死；
   *  - 其余一律按形态：归属项目 → `work`，不归属任何项目 → `chat`。
   *
   * 根会话上的 `agentProfile` **不读**：那是会话内切换档案时代写下的戳（含旧基座名
   * `default`），改制刻意不做迁移 —— 项目会话就是 work、无项目会话就是 chat，没有设置项、
   * 没有切换命令、没有选择器，键留在 settings 里只是遗留数据。
   */
  /**
   * 这条会话的档案要不要收父会话里用户的原话（`shuvix-user-words`，services/userWords.ts）。只看档案；是不是父会话自己的
   * 子会话由调用方（subSessionRunner）判
   */
  receivesUserWords(sessionId: string): boolean {
    return agentService.getProfile(this.resolveAgentProfileName(sessionId))?.userWords === true
  }

  resolveAgentProfileName(sessionId: string): string {
    return this.host.get(sessionId)?.lock?.profileName ?? this.configuredAgentProfileName(sessionId)
  }

  private configuredAgentProfileName(sessionId: string): string {
    const session = sessionRecords.pick(sessionId, ['projectId', 'parentId', 'settings'])
    const settings = session?.settings
    // 知识库管理员临时会话（knowledgeAgentManager 的纯内存会话）：唯一允许非形态基座做根锁的例外
    if (settings?.knowledgeLibrarian) return KNOWLEDGE_WRITER_PROFILE_NAME
    // Chrome 标签页会话：根 Agent 恒为基座 `tab`（只有它声明 mcp:chrome —— 用户真实的 Chrome）。
    // 排在最前：create 不会让它同时是笔记本 / bot，万一行里真有那些键，也不能让它落到一个
    // 没有 mcp:chrome 的基座上
    if (isChromeTabSessionSettings(settings)) return TAB_PROFILE_NAME
    if (settings?.notebookPath) return NOTEBOOK_PROFILE_NAME
    // bot 会话：根 Agent 恒为基座 `bot`，人设与记忆是活的 `bot_profile` 段落（agentHost 的 resolveBotContext）。
    // 与笔记本一样按形态推导，没有设置项
    if (isBotSessionSettings(settings)) return BOT_PROFILE_NAME
    const pinned = session?.parentId ? settings?.agentProfile : undefined
    if (pinned) {
      if (agentService.getProfile(pinned)) return pinned
      log.warn(`子会话档案 "${pinned}" 已不存在，回落形态基座（session=${sessionId}）`)
    }
    // 引用工作项目的（bot 会话的子会话）与项目会话同一个基座：它就在那个项目里干活
    return this.resolveProjectProfileName(projectContextIdOf(session))
  }

  /** 未建会话和普通项目会话共用同一条项目默认规则。 */
  resolveProjectProfileName(projectId?: string | null): string {
    if (!projectId) return CHAT_PROFILE_NAME
    const name = projectDao.pick(projectId, ['settings'])?.settings?.defaultAgent
    if (name) {
      const profile = agentService.getProfile(name)
      if (profile && agentService.isSessionProfile(profile)) return profile.name
      log.warn(`项目默认智能体 "${name}" 不可用，回落到 work（project=${projectId}）`)
    }
    return WORK_PROFILE_NAME
  }

  /**
   * 给一条**刚建好的子会话**钉上父级点名的档案（session 工具 `create-sub-session` 的
   * `agent_profile`；唯一调用方是 subSessionRunner.create）。这是 `settings.agentProfile`
   * 如今唯一的写入口 —— 根会话的档案由形态推导（见 resolveAgentProfileName），没有可写
   * 的东西，也就没有会话内切换：用户想改一种形态的人格，去覆盖对应的基座 md。
   *
   * 准入与派发面互补（agentService.isSessionProfile）：基座档案（work / chat / notebook）
   * 不接受 —— 子会话不点名就自然落到自己形态的基座上，点名一个基座只会得到说不清的组合
   * （无项目的父级开一条 `work` 子会话？）；其余任何档案都可以。
   *
   * 钉下的同时把档案声明的模型作为**种子**写进会话树（与用户手动改模型同一个落点）：档案只在
   * 这一刻参与一次，之后用户改什么就是什么 —— 若让 createAgent 每次重建都按档案覆盖，用户手选的
   * 会被默默还原。解析成功才写；不可用则保持当前模型，把原始值经 `modelUnavailable` 回传（后端
   * 日志之外调用方也该看得见）。档案声明的思考档位（`shuvix-thinking`）同样作为种子写进树，
   * 经 `applied.thinkingLevel` 回传 —— 之后 seedRunConfig 只补档案没声明的那几项。
   *
   * 工具（`shuvix-tools` 里的 mcp:）**不写进勾选**：档案声明的每一项经 createAgent 的名单
   * 归一对这条会话缺省生效（选择器里画成默认勾上），会话勾选只在其上增减。于是 create 时从父会话
   * 抄来的勾选原样留着 —— 从前「声明了就替换勾选」是让声明生效的唯一办法，如今它只剩一个作用：
   * 把父会话的 MCP 摘掉。技能不在其中：档案写了 `skill` 就带上全部启用着的技能。
   * `applied.tools` 回传档案声明的那截（缺省生效的部分，可能为空），不代表写了什么。
   */
  async pinAgentProfile(
    sessionId: string,
    name: string
  ): Promise<{
    success: boolean
    error?: string
    applied?: {
      model?: SubAgentModelConfig
      thinkingLevel?: SelectableThinkingLevel
      tools: string[]
    }
    modelUnavailable?: string
  }> {
    // 只有子会话可钉。守在方法体第一句：拒绝必须先于 getProfile / 落库 / 种子写入 /
    // invalidateAgent，零副作用
    const row = sessionRecords.pick(sessionId, ['parentId'])
    if (!row?.parentId) {
      return { success: false, error: 'Only a sub-session can be pinned to an agent profile' }
    }
    const profile = agentService.getProfile(name)
    // 只由宿主派发的档案（自动审查的 permission-reviewer）与派发工具同一口径：当作不存在，
    // 不给模型一个「换条路再试」的理由
    if (!profile || HOST_ONLY_PROFILE_NAMES.has(profile.name)) {
      return { success: false, error: `Unknown agent "${name}"` }
    }
    if (!agentService.isSessionProfile(profile)) {
      return {
        success: false,
        error: `"${name}" is a base profile; omit agent_profile to run the sub-session on this session's own base`
      }
    }
    log.info(`pinAgentProfile session=${sessionId} → ${name}`)
    sessionRecords.updateSettings(sessionId, { agentProfile: name })
    // 刚建好的子会话还没有运行时；仍走一遍失效是为守住不变量 —— 钉档案与重建之间不能有
    // 一个还在写树的旧运行时（await：解绑必须发生在关停之后，之后往树上追加种子才不会和它抢叶子）
    await this.invalidateAgent(sessionId)

    // 种子：运行时已在上一行失效，故直接写（没有活跃 Agent 需要同步）
    let model: SubAgentModelConfig | undefined
    let modelUnavailable: string | undefined
    if (profile.model) {
      const resolved = resolveProfileModelSpec(profile.model)
      if (resolved) {
        await recordSessionModel(sessionId, resolved.provider, resolved.model)
        model = resolved
        log.info(`pinAgentProfile 应用档案模型 ${resolved.provider}/${resolved.model}`)
      } else {
        modelUnavailable = profile.model
        log.warn(`档案 "${name}" 声明的模型 "${profile.model}" 当前不可用，保持会话现有模型`)
      }
    }
    // 思考档位同理作为种子写进树（之后用户可在子会话里改）；档位是枚举值，没有「不可用」一说
    const thinkingLevel = profile.thinkingLevel
    if (thinkingLevel) {
      await recordSessionThinkingLevel(sessionId, thinkingLevel)
      log.info(`pinAgentProfile 应用档案思考档位 ${thinkingLevel}`)
    }

    // 档案声明的 mcp: 由名单归一缺省带上，不写进勾选：继承来的那份（含取消记号）原样留着
    const tools = [...new Set(profile.tools.filter(isSessionScopedToolName))]

    broadcastSessionConfigChanged(sessionId)
    return { success: true, applied: { model, thinkingLevel, tools }, modelUnavailable }
  }

  /**
   * 更新会话标题。`origin` 记进 settings.titleOrigin：'user' = 用户改名（UI 重命名），
   * 'auto' = 自动化写入（session 工具）。这是 `session.turn-completed` 埋点里
   * `titleAutoGenerated` 的数据来源 —— 自动化据此避免覆盖用户手动改过的标题。
   * 自动写入才广播 titleChanged（用户改名时渲染端自行更新，维持旧行为）。
   */
  updateTitle(id: string, title: string, origin: 'user' | 'auto' = 'user'): boolean {
    const changed = sessionRecords.updateTitle(id, title, origin)
    if (changed && origin === 'auto') broadcastSessionTitleChanged(id, title)
    return changed
  }

  /**
   * 更新会话所属项目。bot 会话（及挂着工作项目引用的子会话、fork）不收：它们只归属 bot，工作位置建会话时定下、之后
   * 不变（用户 2026-10-31）—— 挪进项目会让它既在 bot 名下又是项目的成员，项目一删就被连带删掉。拒绝时回 false
   */
  updateProjectId(id: string, projectId: string | null): boolean {
    const row = sessionRecords.pick(id, ['projectId', 'settings'])
    if (!row) return false
    const settings = row.settings
    if (!isSessionProjectMembershipAllowed(settings)) {
      log.warn(`拒绝把 bot 会话 ${id} 挪进项目：它只归属 bot`)
      return false
    }
    let releaseMembership: () => void
    try {
      releaseMembership = projectService.admitMembership([projectId], {
        sources: [row.projectId]
      })
    } catch (error) {
      if (error instanceof ProjectMembershipBlockedError) return false
      throw error
    }
    try {
      const changed = sessionRecords.updateProjectId(id, projectId, {
        expectedProjectId: row.projectId
      })
      if (!changed) return false
      if (!sessionRecords.isEphemeral(id)) broadcastSessionListChanged()
      return true
    } finally {
      releaseMembership()
    }
  }

  /**
   * 改扩展能力勾选（`settings.enabledTools`，整份替换）—— 输入框的工具选择器与会话设置里的
   * 扩展能力共用的唯一写入口。
   *
   * 写进会话设置；这条会话此刻有 agent（锁）就当场重配它（2026-10-26：立即生效，运行中也是）—— 新勾的 MCP
   * 在这里惰性连接，等重配落定才返回（连不上照常落错误提示，勾选留着，与创建同一口径）。创建在途时写的这一份
   * 也在创建落定后重配上去。重配失败只记日志、照样答 true：设置已经写下，下一次创建按它建（不让 IPC 在写入
   * 之后拒绝 —— 界面那份乐观状态就是设置）。会话不存在 → false。
   */
  async updateEnabledTools(id: string, enabledTools: readonly string[]): Promise<boolean> {
    if (!sessionRecords.pick(id, ['id'])) return false
    sessionRecords.updateSettings(id, { enabledTools: sessionScopedTools(enabledTools) })
    broadcastSessionConfigChanged(id)
    try {
      const result = await this.reconfigureAgent(id)
      if (!result.ok) log.warn(`重配扩展能力被拒 session=${id}: ${result.error}`)
    } catch (err) {
      log.warn(`重配扩展能力失败 session=${id}: ${err instanceof Error ? err.message : err}`)
    }
    return true
  }

  /**
   * 这条会话的根 agent 此刻该有的工具名单（档案声明 + 勾选 - 取消），与创建、重配同一条归一规则。
   * `optedOut` 是用户明确取消的那些（`tool_search` 不拿它们去问）。
   */
  rootToolState(sessionId: string): {
    names: string[]
    selection: string[]
    optedOut: Set<string>
  } {
    const selection = this.sessionEnabledTools(sessionId)
    const profile = agentService.getProfile(this.resolveAgentProfileName(sessionId))
    return {
      names: normalizeToolNames('root', profile?.tools ?? [], selection),
      selection,
      optedOut: optedOutTools(selection)
    }
  }

  /**
   * 一台服务器永远没了（组件删除）：所有会话和项目的勾选里抹掉它。留着的话，同名的新服务器会继承这些勾选 —— 而组件的
   * 勾选算读授权。开着的界面要刷新（否则下一次整份写回会把它写回来），接着它的 agent 当场摘掉：它的工具已经调不通了，
   * 留在锁里的话，同 id 的新组件开启时会沿用旧声明。
   */
  async forgetServerSelection(server: string): Promise<void> {
    const entry = `mcp:${server}`
    const entries = [entry, toolOptOut(entry)]
    const affected = sessionRecords.removeEnabledTools(entries)
    for (const id of affected) broadcastSessionConfigChanged(id)
    await projectService.removeEnabledTools(entries)
    await Promise.all(
      affected.map(async (id) => {
        try {
          const result = await this.reconfigureAgent(id)
          if (!result.ok) log.warn(`摘掉服务器被拒 session=${id}: ${result.error}`)
        } catch (err) {
          log.warn(`摘掉服务器失败 session=${id}: ${err instanceof Error ? err.message : err}`)
        }
      })
    )
  }

  /** 这台服务器现在有没有接到这条会话的 agent 上：有就回它的工具声明（连上过的才进锁，见 AgentLock.planReconfigure） */
  lockedServerTools(sessionId: string, server: string): readonly McpToolDeclaration[] | undefined {
    const mcp = this.host.get(sessionId)?.lock?.mcp
    return mcp && Object.hasOwn(mcp, server) ? mcp[server] : undefined
  }

  /**
   * 为这条会话开启一台 MCP 服务器（`tool_search` 经用户确认之后；调用方要先把它连上）：勾选里加上它，重配 agent。
   * 读改写之间没有 await，不会和别的写入交错。答的是这台真的接上了没有 —— `updateEnabledTools` 与重配的结果都说明
   * 不了这件事。
   */
  async enableServer(
    sessionId: string,
    server: string
  ): Promise<readonly McpToolDeclaration[] | undefined> {
    const next = withToolsSelected(this.sessionEnabledTools(sessionId), [`mcp:${server}`])
    await this.updateEnabledTools(sessionId, next)
    return this.lockedServerTools(sessionId, server)
  }

  /**
   * 改会话模型（选择器的写入口）。锁住的 agent 会当场换过去 —— 所以先确认那个 agent 用得了它（provider 停用 /
   * 模型不在了 → false、什么也不写），再写设置、重配。没锁只写设置（下一次创建按它建，用不用得了由创建去判）。
   * 写下之后重配仍被拒（极少：宿主不支持重配，或检查之后 provider 恰好被停用）→ 设置改回原来那个模型（原来没
   * 写过就留着新值）、答 false —— agent 仍是原来的模型，界面回拉 `agent.init` 看到的也是它。
   */
  async setModel(sessionId: string, provider: string, modelId: string): Promise<boolean> {
    if (!sessionRecords.pick(sessionId, ['id'])) return false
    if ((await this.agentSessionFor(sessionId))?.lock) {
      const resolution = resolveLockModel(getModelRegistry(), providerCredentialPort, {
        provider,
        modelId
      })
      if (!resolution.ok) {
        log.info(`拒绝换模型：锁住的 agent 用不了它 session=${sessionId}: ${resolution.message}`)
        return false
      }
    }
    const previous = sessionRecords.pickSettings(sessionId, ['model'])?.model
    await recordSessionModel(sessionId, provider, modelId)
    const result = await this.reconfigureAgent(sessionId)
    if (!result.ok) {
      log.warn(`重配模型被拒 session=${sessionId}: ${result.error}`)
      if (previous) await recordSessionModel(sessionId, previous.provider, previous.modelId)
      return false
    }
    return true
  }

  /**
   * 按会话此刻的设置重配它锁住的 agent（模型 / 扩展勾选写下之后调）。会话开着就交给它（创建在途也算：运行时
   * 等创建落定再重配）；没开着但锁镜像说锁着 → peek 打开；都不是 → 什么都不做（下一次发送按设置创建）。
   * 重配被取消（销毁 / 回退抢先）或会话关了都算好 —— 设置已经写下，下一次创建按它建。被拒（模型用不了 /
   * 宿主不支持）→ `{ ok: false }`。其余错误原样抛出。
   */
  async reconfigureAgent(sessionId: string): Promise<{ ok: true } | { ok: false; error: string }> {
    const durable = await this.agentSessionFor(sessionId)
    if (!durable) return { ok: true }
    try {
      await durable.reconfigureAgent()
      return { ok: true }
    } catch (error) {
      if (error instanceof SessionClosedError) return { ok: true }
      if (error instanceof AgentCreationError) {
        return error.code === 'cancelled' ? { ok: true } : { ok: false, error: error.message }
      }
      throw error
    }
  }

  /**
   * 预判一次模型 / 扩展能力改动会不会让提示词缓存失效（`agent.previewChange`）：把想改成的样子套在会话配置上，
   * 交给锁问。没锁 / 会话不存在 / 读的途中关了 → `locked: false`、`cache: 'none'`。不连服务器、什么也不写。
   */
  async previewAgentChange(
    sessionId: string,
    change: { enabledTools?: readonly string[]; provider?: string; model?: string }
  ): Promise<AgentChangePreview> {
    const none: AgentChangePreview = { locked: false, cache: 'none', reasons: [], promptTokens: 0 }
    const durable = await this.agentSessionFor(sessionId)
    if (!durable?.lock) return none
    try {
      const config = await this.resolveAgentConfig(sessionId, change, durable.lock)
      return await durable.previewAgentChange(config)
    } catch (error) {
      if (error instanceof SessionClosedError) return none
      throw error
    }
  }

  /**
   * 冻结的系统提示词与此刻的来源比一比（`agent.systemPromptStatus`，2026-11-06）：会话存储在才打开（peek，从不创建），
   * 不连服务器、什么也不写。没有存储 / 旧格式 / 读的途中关了 → `frozen: false`。
   */
  async systemPromptStatus(sessionId: string): Promise<SystemPromptStatus> {
    const none: SystemPromptStatus = { frozen: false, stale: [] }
    const durable = await this.peekDurableSession(sessionId).catch((err: unknown) => {
      log.warn(`打开会话失败 session=${sessionId}: ${err}`)
      return undefined
    })
    if (!durable) return none
    try {
      return await durable.systemPromptStatus()
    } catch (error) {
      if (error instanceof SessionClosedError) return none
      throw error
    }
  }

  /**
   * 单个会话的完整上下文快照（`agent.contextStatus`）：会话存储在才打开（peek，从不创建），
   * 不连服务器、什么也不写。没有存储 / 旧格式 / 读的途中关了 → 空快照。
   */
  async contextStatus(sessionId: string): Promise<SessionContextStatus> {
    const empty = emptySessionContextStatus()
    const durable = await this.peekDurableSession(sessionId).catch((err: unknown) => {
      log.warn(`打开会话失败 session=${sessionId}: ${err}`)
      return undefined
    })
    if (!durable) return empty
    try {
      return await durable.contextStatus()
    } catch (error) {
      if (error instanceof SessionClosedError) return empty
      throw error
    }
  }

  /**
   * 按需读取单个系统提示词段落的冻结/最新差异（`agent.systemPromptDiff`）：只读，不连服务器、什么也不写。
   * 会话没有存储 / 未冻结 / 读的途中关了 → null。
   */
  async systemPromptDiff(
    sessionId: string,
    key: import('@shuvix/chat-protocol/systemPromptStatus').SystemPromptSectionKey
  ): Promise<SystemPromptSectionDiff | null> {
    const durable = await this.peekDurableSession(sessionId).catch((err: unknown) => {
      log.warn(`打开会话失败 session=${sessionId}: ${err}`)
      return undefined
    })
    if (!durable) return null
    try {
      return await durable.systemPromptDiff(key)
    } catch (error) {
      if (error instanceof SessionClosedError) return null
      throw error
    }
  }

  /**
   * 用户点了「重建系统提示词」：删掉冻结的那份（有 agent 一并销毁，与芯片上的 X 一样清掉桌面侧随 agent 的状态），
   * 下一条消息按此刻的来源重新渲染。会话在跑 / 被中断 → `busy`。没有存储 = 本来就没冻结，什么都不用做。
   */
  async rebuildSystemPrompt(sessionId: string): Promise<RebuildSystemPromptResult> {
    const durable = await this.peekDurableSession(sessionId)
    if (!durable) return { success: true }
    let result: RebuildSystemPromptResult
    try {
      result = await durable.rebuildSystemPrompt()
    } catch (error) {
      // 会话正在关（LRU / 退出）：当忙处理，界面稍后再问
      if (error instanceof SessionClosedError) return { success: false, reason: 'busy' }
      throw error
    }
    if (result.success) clearAgentScopedState(sessionId)
    log.info(`rebuildSystemPrompt session=${sessionId}: ${result.success ? 'ok' : result.reason}`)
    return result
  }

  /**
   * 手动触发上下文压缩（`/compact [重点]`）：仅在空闲态的 durable 会话可用。
   * 旧格式或不存在的会话返回 `unsupported`；尚无对话存储的新会话返回 `nothing_to_compact`。
   */
  async compactSession(sessionId: string, instructions?: string): Promise<AgentCompactResult> {
    if (!isDurableSession(sessionId)) return { ok: false, reason: 'unsupported' }
    const durable = await this.peekDurableSession(sessionId)
    if (!durable) return { ok: false, reason: 'nothing_to_compact' }
    const result = await durable.compact({ instructions })
    log.info(`compactSession session=${sessionId}: ${result.ok ? 'ok' : result.reason}`)
    return result
  }

  /** 改模型 / 勾选要作用到的那条会话：开着就是它；没开着但锁镜像说锁着 → peek 打开；否则没有 */
  private async agentSessionFor(sessionId: string): Promise<DurableSession | undefined> {
    const open = this.host.get(sessionId)
    if (open) return open
    return mirroredAgentLocked(sessionId) ? this.peekDurableSession(sessionId) : undefined
  }

  /**
   * 改这条会话启用的知识库（`settings.knowledgeBases`，整份替换）。
   *
   * **不像扩展能力那样上锁**：知识库不进 Agent 的工具表，是 `knowledge` 工具每次调用时由宿主
   * 现查的，所以运行时存在期间照样可改、改完下一次调用就生效。会话不存在返回 false。
   */
  updateKnowledgeBases(id: string, knowledgeBases: readonly string[]): boolean {
    if (!sessionRecords.pick(id, ['id'])) return false
    const names = [...new Set(knowledgeBases.map((n) => n.trim()).filter(Boolean))]
    sessionRecords.updateSettings(id, { knowledgeBases: names })
    broadcastSessionConfigChanged(id)
    return true
  }

  /**
   * 切换会话绑定的运行环境（支持正常会话切换，也支持已冻结的“环境已移除”会话一键解冻恢复）：
   * - 笔记本 / Chrome 标签页 / 旧格式会话固定本机，不允许切换；
   * - 正在运行的会话（busy）拒绝切换；
   * - 目标为非本机环境时，要求环境存在、驱动已注册且处于 ready 态；
   * - 切换前销毁旧 Agent 锁并释放旧运行时 `.sqlite` 句柄（遵守 SRI INV-1），模式 B 存储原位不动。
   */
  async updateRuntimeEnv(id: string, runtimeEnvId: string): Promise<boolean> {
    const row = sessionRecords.pick(id, ['id', 'settings'])
    if (!row) return false
    if (isLegacySession(id)) return false
    if (row.settings.notebookPath || isChromeTabSessionSettings(row.settings)) return false
    if (row.settings.runState === 'busy') return false

    const normalized = runtimeEnvId.trim() || HOST_ENVIRONMENT_ID
    const isTargetHost = normalized === HOST_ENVIRONMENT_ID
    if (!isTargetHost) {
      const target = runtimeEnvStore.get(normalized)
      if (!target || target.builtin) return false
      if (!runtimeDriverRegistry.get(target.kind)) return false
      const status = runtimeDriverRegistry.getStatusForEnv(target)
      if ((status.readiness ?? 'ready') !== 'ready') return false
    }

    const currentEnvId = row.settings.runtimeEnvId || HOST_ENVIRONMENT_ID
    if (currentEnvId === normalized) return true

    // 解锁旧运行环境的 Agent（下一轮自动按新运行环境重新装配工具与 <environment> 提示词）
    await this.invalidateAgent(id).catch(() => undefined)

    clearAgentScopedState(id)
    // 显式写入 normalized（切回本机时写 'host' 而非 undefined）：
    // sessionDao.updateSettings 基于 json_set 跳过 undefined 字段，写 'host' 才能真正覆盖旧的远程环境 ID
    sessionRecords.updateSettings(id, {
      runtimeEnvId: normalized,
      runtimeEnvSwitchedAt: Date.now()
    })
    writeSessionMirror(id, { agentLocked: false, runState: 'idle' })
    broadcastSessionConfigChanged(id)
    return true
  }

  async delete(id: string, scope?: { projectId: string }): Promise<void> {
    // Shared tree/scope decision: post-order ids, scope checked on root + each descendant.
    // Existing unscoped cleanup for a missing row is kept as a single-id best-effort pass.
    const root = sessionRecords.findById(id)
    const plan = root
      ? planSessionDeletion(
          root,
          (sid) => sessionRecords.findChildren(sid),
          scope?.projectId ?? null
        )
      : null
    if (scope && !plan) return
    const ids = plan ? plan.sessionIds : [id]
    for (const sessionId of ids) {
      await this.deleteSessionRow(sessionId, scope?.projectId, plan !== null)
    }
  }

  private async deleteSessionRow(
    id: string,
    scopeProjectId?: string | null,
    expectedExisting = false
  ): Promise<void> {
    // 后台任务是会话资源：必须在下面 rm tool_results 之前杀掉，否则进程还活着写一个已删目录。
    // 放在关停运行时**之前**：run 可能正等着某个后台任务，先杀掉才不会把关停一直吊着。
    // ssh 的远端任务先走（经脱离的 ssh 停掉并删远端目录），之后枢纽的级联对它们什么也不做
    killRemoteTasksBySession(id)
    killBySession(id)
    for (const listener of this.deleteListeners) {
      try {
        listener(id)
      } catch (err) {
        log.warn(`删除会话的收尾失败 session=${id}: ${err}`)
      }
    }
    // 父会话驱动着、此刻正在跑的那一轮：先照常中止（落定为用户停掉的 aborted），再删 —— 关停中的会话不报
    // driven 落定，直接删的话父会话永远等不到这一轮的结果（P2-12 PIN-06：删除 = 中止，通知照常走一条）。
    // 前台驱动的那次调用自己会收到落定，通知照旧被抑制
    const driven = this.getAgentSession(id)
    if (driven?.drivenRun && driven.isStreaming) {
      try {
        await driven.abort()
      } catch (err) {
        log.warn(`删除前中止被驱动的那一轮失败 session=${id}: ${err}`)
      }
    }
    // 再关停运行时并删掉会话存储（SessionHost 关它 —— 忙就中止、等它彻底停下 —— 再删文件；会话没开过
    // 也照样删文件），连同桌面侧的会话状态（hook 派发的 run、fileTime、决策日志、审查计数、沙箱钉子）。
    // 等它彻底停下才继续删数据 —— 否则一个还在跑的 run 会往刚被删掉的结果目录里继续写
    await destroySessionRuntime(id)
    // 视图同步：会话本身没了（不是清空）—— 它的视图变成 unavailable，之后再持有它 → not_found
    // （P3-05 PIN-07：存储已删、行还在；视图服务端没建过就没有人在看，不建）
    peekSyncHub()?.deleteSession(id)
    // 内置能力服务器（inproc MCP）的寿命绑**会话**，不绑 agent —— 销毁 agent（芯片上的 X）时故意留着，
    // ssh 的 control socket / browser 的 tab 不该被一次重建白白掐断。所以释放写在这里。
    // 放在关停运行时之后：还在跑的 run 可能正调着它的工具。
    await mcpService.closeSession(id)
    // 再清理持久化数据（会话存储已随上面的关停删掉）
    httpLogDao.deleteBySessionId(id)
    // 未开 PRAGMA foreign_keys，session_day_prompts 的 ON DELETE CASCADE 不会触发
    sessionDayPromptDao.deleteBySessionId(id)
    sessionAcl.deleteSession(id)
    unreadService.forgetSession(id)
    const ephemeral = sessionRecords.isEphemeral(id)
    // 删行之前记下它用的工作目录：fork 出来的临时会话用的是源会话的临时工作区（见 insertForkRow），
    // 临时会话的子会话用的是父会话的（见 create）。
    // 设置是坏 JSON 的一行读不出来（`->` 抛错）—— 那就当它没借用什么，删除照样做完
    let sharedWorkspace: string | undefined
    let tempDirOwner: string | undefined
    try {
      const own = sessionRecords.pickSettings(id, ['workingDirectory', 'tempDirOwner'])
      sharedWorkspace = own?.workingDirectory
      tempDirOwner = own?.tempDirOwner
    } catch (err) {
      log.warn(`删除会话时读不出设置 session=${id}: ${err}`)
    }
    const deleted = sessionRecords.deleteById(id, scopeProjectId)
    if (deleted === false && expectedExisting) {
      throw new Error(`Session ${id} was not deleted`)
    }
    if (deleted !== false && !ephemeral) broadcastSessionListChanged()
    // 清理临时工作区：它自己的那一个，以及它借用的那一个 —— 都只在已经没有会话用它的时候删
    // （它的主人还在，或别的 fork 还指着它，就留着）。用户自己的目录（md 窗口）不是临时工作区，从不删；
    // 传 create: false 避免删除项目会话或从未落盘的会话时先凭空新建再删。
    const useExternalDefault = isExternalDefaultExecd()
    const ownTempDir = useExternalDefault
      ? getRemoteTempWorkspacePath(id)
      : getTempWorkspace(id, { create: false })
    removeTempWorkspaceIfUnused(ownTempDir, id)
    const borrowedFrom = sharedWorkspace
      ? useExternalDefault
        ? sharedTempWorkspaceOwnerOf(sharedWorkspace, getRemoteTempWorkspaceBase())
        : tempWorkspaceOwnerOf(sharedWorkspace)
      : undefined
    if (sharedWorkspace && borrowedFrom && borrowedFrom !== id) {
      removeTempWorkspaceIfUnused(sharedWorkspace, borrowedFrom)
    }
    // 清理控制面内部辅助目录（commandInvocation / UI 截图）及执行面 tool-result 目录
    const toolResultsDir = join(getToolResultsBase(), id)
    if (existsSync(toolResultsDir)) {
      try {
        rmSync(toolResultsDir, { recursive: true, force: true })
      } catch {
        /* 忽略 */
      }
    }
    // 无论外部默认 execd 还是本机已启动的 execd（例如落到默认 temp_dir/shuvix-tool-results 时），
    // 一并清理执行面 `shuvix://tool-result/<id>` 目录；未启动本机 execd 时不额外拉起进程。
    if (useExternalDefault || peekDefaultExecSysInfo() !== null) {
      void getDefaultExecClient()
        .then((client) => client.remove(toolResultResourceUri(undefined, id), { recursive: true }))
        .catch(() => undefined)
    }
    // 文件库：这条会话的产物与摆出来的图马上随目录删掉，留在那里的库文件先收进库，再删它的关联 ——
    // 文件留在库里、时间线上照常显示，只是不再归在这条会话下（docs/file-library-design.md §10）
    removeSessionLibraryLinks(id)
    // 会话 Artifacts：产物归这场对话，会话没了它们也没有意义（目录不存在时是 no-op —— 多数
    // 会话一件都没有，图缺省走 ```svg 围栏、根本不落盘）
    deleteSessionArtifacts(id)
    // 摆给用户看的图的快照（show_image / 带图提议）：只有这场对话的历史指着它们
    removeShownImages(id)
    // 每会话的临时目录（/private/tmp/shuvix-<uid>/<8hex>）：它自己的那一个，以及它借用的那一个（fork 共用源会话的、
    // 子会话共用父会话的）
    // —— 都只在已经没有会话用它的时候删
    removeTempDirIfUnused(id)
    if (tempDirOwner && tempDirOwner !== id) removeTempDirIfUnused(tempDirOwner)
  }

  // ─── 会话运行时（SessionHost + AgentSession 门面） ──────────────────

  /** 此刻打开着的会话的门面（不打开、不创建） */
  getAgentSession(sessionId: string): AgentSession | undefined {
    const session = this.host.get(sessionId)
    return session ? AgentSession.of(session) : undefined
  }

  /**
   * 打开着的会话的门面；没开就 peek（存储在才打开，从不创建）。给「会话没开着也要作用到它的 agent」
   * 的调用方用（锁着的会话改思考档位）。
   */
  async peekAgentSession(sessionId: string): Promise<AgentSession | undefined> {
    const session = await this.peekDurableSession(sessionId)
    return session ? AgentSession.of(session) : undefined
  }

  /**
   * 这条会话此刻有没有 agent（锁）。打开着的会话以运行时的锁为准；没开着就读 DB 里的锁镜像
   * （`settings.agentLocked`，每次打开都对账 —— 上个进程留下的镜像在重启之后可能过时：空闲会话的锁在下一次
   * 打开时清掉，option A；要准就先打开，initAgent 就是这么做的）。
   */
  hasAgentRuntime(sessionId: string): boolean {
    const session = this.host.get(sessionId)
    if (session) return session.lock !== undefined
    return mirroredAgentLocked(sessionId)
  }

  /**
   * 创建 agent 那一刻读的会话配置（SessionHost 的 resolveAgentConfig seam）：形态推导的基座档案
   * （resolveAgentProfileName）、扩展能力勾选（滤掉此刻不可用的；旧会话补键）、模型选择（没选过 →
   * 档案声明的，再没有 → 默认 provider / 模型，与界面同一口径；都没有 → 不给，运行时拒绝创建）、思考档位
   * （没设过 → 档案声明的；再没有 / 写坏 → 缺省，PIN-03）、工作目录。会话不存在 → 抛错。
   */
  async resolveAgentConfig(
    sessionId: string,
    overrides?: SessionConfigOverrides,
    locked?: LockRecord
  ): Promise<AgentConfig> {
    // 档案只取一次：上下文要它声明的模型 / 档位（会话没选过时），这里要它本身
    let named: { profile: SessionProfile } | undefined
    const lookup = (): SessionProfile => {
      if (named) return named.profile
      const name = locked?.profileName ?? this.configuredAgentProfileName(sessionId)
      const profile =
        agentService.getProfile(name) ?? (locked && this.unavailableLockedProfile(locked))
      named = { profile }
      return profile
    }
    const ctx = await this.resolveSessionAgentContext(sessionId, overrides, lookup)
    if (!ctx) throw new Error(`Session ${sessionId} does not exist`)
    const profile = toInProcessAgentType(lookup() ?? agentService.getProfile(WORK_PROFILE_NAME)!)
    // 原地重配只改会话勾选；档案声明从上锁时固定，不从此刻的文件重新取。
    if (locked?.profileToolDefaults) profile.tools = [...locked.profileToolDefaults.tools]
    return {
      profile,
      toolOverlay: ctx.enabledTools,
      ...(ctx.provider && ctx.model
        ? { model: { provider: ctx.provider, modelId: ctx.model } }
        : {}),
      thinkingLevel: sessionThinkingLevel(
        ctx.modelMetadata.thinkingLevel,
        ctx.capabilities.reasoning,
        this.getDefaultThinkingLevel()
      ),
      cwd: ctx.workingDirectory
    }
  }

  /**
   * 这条会话的档案（resolveAgentProfileName：形态基座 work / chat / notebook / bot / tab，或子会话钉的档案）
   * 声明的 `shuvix-model` / `shuvix-thinking` —— 会话自己没选过时的缺省，先于设置里的全局默认。
   * 用户覆盖 `~/.shuvix/agents/chat.md`、或在内置 `chat` 的卡片上补的值，就是这样让新建的无项目会话
   * 用上它的（2026-11-10 用户报告：之前根会话一律忽略这两个键，新会话总是落到全局默认）。
   *
   * 只是缺省：会话里用户选过的照旧赢，档案改了，没选过、也还没锁住的会话下次创建 agent 时跟着变 ——
   * 与改全局默认同一种行为。模型此刻不可用（提供商 / 模型被停用、写错）→ 不给，回落全局默认。
   * `wantModel` 为假（会话自己选过模型）时不解析模型：省一次目录查询，也不为用不上的值记警告。
   */
  private profileRunDefaults(
    profile: SessionProfile,
    wantModel: boolean
  ): {
    model?: { provider: string; model: string }
    thinkingLevel?: string
  } {
    if (!profile) return {}
    const resolved = wantModel && profile.model ? resolveProfileModelSpec(profile.model) : null
    if (wantModel && profile.model && !resolved) {
      log.warn(`档案 "${profile.name}" 声明的模型 "${profile.model}" 当前不可用，回落默认模型`)
    }
    return {
      ...(resolved ? { model: { provider: resolved.provider, model: resolved.model } } : {}),
      ...(profile.thinkingLevel ? { thinkingLevel: profile.thinkingLevel } : {})
    }
  }

  /** 工具选择器按锁展示；未上锁时由调用方解析当前档案。只 peek 已有锁，不创建 Agent。 */
  async lockedAgentToolDefaults(sessionId: string): Promise<LockRecord['profileToolDefaults']> {
    const durable = await this.agentSessionFor(sessionId).catch((error: unknown) => {
      if (!(error instanceof SessionClosedError)) {
        log.warn(`读取工具声明时无法打开会话 session=${sessionId}: ${error}`)
      }
      return undefined
    })
    const lock = durable?.lock
    if (!lock) return undefined
    if (lock.profileToolDefaults) return lock.profileToolDefaults
    const profile = agentService.getProfile(lock.profileName)
    if (profile)
      return { tools: [...profile.tools], displayName: profile.displayName || profile.name }
    return { tools: this.legacyLockedToolDefaults(lock), displayName: lock.profileName }
  }

  /** 老锁没有档案快照且原档案已不可用：从实际工具恢复，排除明确由会话勾选的 MCP。 */
  private legacyLockedToolDefaults(lock: LockRecord): string[] {
    const selected = new Set(lock.selection)
    return [
      ...lock.toolNames,
      ...Object.keys(lock.mcp)
        .map((server) => `mcp:${server}`)
        .filter((name) => !selected.has(name))
    ]
  }

  /** 档案已删除时，重配仍不能把新默认档案的 MCP 工具装进旧 Agent。 */
  private unavailableLockedProfile(lock: LockRecord): NonNullable<SessionProfile> {
    const provider = rowForProviderId(
      providerCredentialPort.listProviders(),
      lock.model.provider
    )?.id
    return {
      name: lock.profileName,
      displayName: lock.profileName,
      description: '',
      systemPrompt: '',
      tools: lock.profileToolDefaults?.tools ?? this.legacyLockedToolDefaults(lock),
      promptBlocks: [],
      source: 'user',
      basePath: '',
      ...(provider ? { model: `${provider}/${lock.model.modelId}` } : {})
    }
  }

  /** 这条会话的档案（形态推导 / 子会话钉的，见 resolveAgentProfileName）；名字对不上任何档案 → undefined */
  private sessionProfile(sessionId: string): SessionProfile {
    return agentService.getProfile(this.configuredAgentProfileName(sessionId))
  }

  /**
   * 模型类运行配置的解析，唯一一处：会话自己选过的（`own`）→ 档案声明的（profileRunDefaults）→ 设置里的全局默认。
   * 档位最后按模型能力收口（sessionThinkingLevel：没有可用的档 → 推理模型取默认档，否则 off）。
   * 会话上下文（resolveSessionAgentContext）与还没建的会话（newSessionDefaults）共用 —— 欢迎页显示的
   * 与那条会话建好后 agent.init 报的不会两样。`lookupProfile` 只在 `own` 缺模型或档位时才调。
   */
  private resolveRunSelection(
    own: { provider?: string | null; model?: string | null; thinkingLevel?: string | null },
    lookupProfile: () => SessionProfile
  ): {
    provider: string
    model: string
    capabilities: ModelCapabilities
    thinkingLevel: ThinkingLevel
  } {
    const ownsModel = !!(own.provider || own.model)
    const declared =
      ownsModel && own.thinkingLevel
        ? undefined
        : this.profileRunDefaults(lookupProfile(), !ownsModel)
    let provider = own.provider ?? declared?.model?.provider ?? ''
    let model = own.model ?? declared?.model?.model ?? ''
    if (!provider || !model) {
      const enabledProviders = providerDao.findEnabled()
      const defaultSelection = resolveDefaultModelSelection({
        configuredProvider: settingsDao.findByKey('general.defaultProvider'),
        configuredModel: settingsDao.findByKey('general.defaultModel'),
        providers: enabledProviders,
        models: enabledProviders.flatMap((p) => providerDao.findEnabledModels(p.id))
      })
      if (!provider) provider = defaultSelection.providerId
      if (!model) model = defaultSelection.modelId
    }
    const modelRow = providerDao.findModelsByProvider(provider).find((m) => m.modelId === model)
    const capabilities: ModelCapabilities = modelRow?.capabilities
      ? JSON.parse(modelRow.capabilities)
      : {}
    const thinkingLevel = sessionThinkingLevel(
      own.thinkingLevel ?? declared?.thinkingLevel,
      capabilities.reasoning,
      this.getDefaultThinkingLevel()
    )
    return { provider, model, capabilities, thinkingLevel }
  }

  /**
   * 一条**还没建的**会话会跑在什么上（`agent.newSessionDefaults`，欢迎页的选择器用）：它还什么都没选过，
   * 档案就是它将来的形态基座 —— 与 resolveAgentProfileName 对一条刚建的普通会话的推导相同（有项目 → `work`，
   * 否则 `chat`）。所以欢迎页显示的，就是那条会话建好后 agent.init 会报的。
   */
  newSessionDefaults(params: { projectId?: string | null }): AgentNewSessionDefaults {
    const base = this.resolveProjectProfileName(params.projectId)
    const run = this.resolveRunSelection({}, () => agentService.getProfile(base))
    return {
      provider: run.provider,
      model: run.model,
      capabilities: run.capabilities,
      modelMetadata: { thinkingLevel: run.thinkingLevel }
    }
  }

  /** 解析会话的 Agent 上下文元信息（provider/model/能力/工作目录/启用工具/项目），不创建 AgentSession。
   *  供 initAgent（前端同步）与 ensureAgentSession（懒创建）共用。session 不存在返回 null。
   *  `lookupProfile`：取这条会话的档案（只在会话没选过模型 / 档位时才调）—— resolveAgentConfig 传进一个
   *  记住结果的，好与它自己要的档案共用一次查找。 */
  private async resolveSessionAgentContext(
    sessionId: string,
    overrides?: SessionConfigOverrides,
    lookupProfile: () => SessionProfile = () => this.sessionProfile(sessionId)
  ): Promise<{
    provider: string
    model: string
    capabilities: ModelCapabilities
    workingDirectory: string
    /** 会话设置里的扩展能力勾选原值（旧会话在这里补键）—— 前端展示与整份替换写入的基准 */
    selectedTools: string[]
    /** 创建 Agent 用的勾选：原值滤掉此刻不可用的 MCP */
    enabledTools: string[]
    project: Pick<Project, 'path' | 'settings'> | undefined
    modelMetadata: SessionModelMetadata
  } | null> {
    const session = sessionRecords.pick(sessionId, ['projectId', 'settings'])
    if (!session) return null
    // 扩展能力勾选在会话设置里（创建会话时定下；创建 Agent、重配时读）；预判时套上想改成的那一份
    const selectedTools = overrides?.enabledTools
      ? sessionScopedTools(overrides.enabledTools)
      : this.sessionEnabledTools(sessionId)

    // 模型类运行配置：会话自己选过的（settings.model / settings.thinkingLevel；预判时套上想换成的模型）
    const tree = await readSessionRunConfig(sessionId)
    const pickedModel = overrides?.provider && overrides.model ? overrides : undefined
    const { provider, model, capabilities, thinkingLevel } = this.resolveRunSelection(
      {
        provider: pickedModel?.provider ?? tree.provider,
        model: pickedModel?.model ?? tree.model,
        thinkingLevel: tree.thinkingLevel
      },
      lookupProfile
    )
    // 所属项目，或 bot 会话引用的工作项目（它的环境变量、工作目录照项目来）
    const contextProjectId = projectContextIdOf(session)
    const project = contextProjectId
      ? projectDao.pick(contextProjectId, ['path', 'settings'])
      : undefined
    const workingDirectory = workingDirectoryOf(sessionId, project?.path, session.settings)
    // 滤掉已不可用的 MCP（配置里已停用 / 已删）；设置里的原值不动。
    // 可用性**不看连接状态** —— MCP 惰性启动，没连上的那台正要在下一步（装配工具）被连起来。
    // 固定内置能力服务器（browser / ssh / database / chrome）不接受项目或会话勾选，加或取消都不收：
    // 它们由基座档案直接声明（desktop 基座带 browser/ssh/database，tab 基座带 chrome）
    const enabledTools = filterAvailableTools(
      selectedTools.filter((name) => !isFixedBuiltinMcpToolEntry(name))
    )
    return {
      provider,
      model,
      capabilities,
      workingDirectory,
      selectedTools,
      enabledTools,
      project,
      modelMetadata: { thinkingLevel }
    }
  }

  /**
   * 返回会话元信息供前端同步（projectPath / 启用工具 / 模型能力 等）。
   * **不创建 agent** —— agent 延迟到用户首次发送消息时由运行时创建，故仅打开会话（含笔记本会话）不会启动
   * agent。
   *
   * **锁着就报锁的配置**（option A）：模型（provider 行 id + 模型 id、能力点）、活的思考档位、工具选择都按
   * 那个 agent 实际在用的报，不按会话设置（改设置会当场重配它，两边平常是一样的；重配被拒的那一刻才不同）。会话开着读运行时的锁；没开着
   * 但锁镜像说锁着 → peek 打开它再读（同一进程里 LRU 关掉的照旧重建；上个进程留下的按规则完整初始化或
   * 清锁，于是 `created` 与芯片、运行状态对得上）。没锁照旧报会话设置。
   */
  async initAgent(sessionId: string): Promise<AgentInitResult> {
    const ctx = await this.resolveSessionAgentContext(sessionId)
    if (!ctx) {
      log.error(`初始化失败，未找到 session=${sessionId}`)
      return {
        success: false,
        created: false,
        provider: '',
        model: '',
        capabilities: {},
        modelMetadata: {},
        workingDirectory: '',
        enabledTools: []
      }
    }
    const durable =
      this.host.get(sessionId) ??
      (mirroredAgentLocked(sessionId) ? await this.peekDurableSession(sessionId) : undefined)
    const lock = durable?.lock
    if (durable && lock) {
      const locked = await this.lockedRunConfig(durable, lock, ctx.selectedTools).catch(
        (err: unknown) => {
          // 读的途中会话关了（LRU / 删除）：退回会话设置那一份
          log.warn(
            `读锁的配置失败 session=${sessionId}: ${err instanceof Error ? err.message : err}`
          )
          return undefined
        }
      )
      if (locked) {
        return {
          success: true,
          created: true,
          ...locked,
          workingDirectory: ctx.workingDirectory
        }
      }
    }
    return {
      success: true,
      // created = 此刻有 agent（锁；init 本身不打开会话、不创建）—— 前端据此决定改模型 / 扩展能力之前
      // 要不要先预判提示词缓存：窗口刷新时相关事件早已错过，只能靠这一位
      created: this.hasAgentRuntime(sessionId),
      provider: ctx.provider,
      model: ctx.model,
      capabilities: ctx.capabilities,
      modelMetadata: ctx.modelMetadata,
      workingDirectory: ctx.workingDirectory,
      // 前端要的是勾选原值（离线的 MCP 也显示为已勾，整份替换写入时不会被抹掉）；
      // 过滤后的那份只给创建 Agent 用
      enabledTools: ctx.selectedTools
    }
  }

  /**
   * 锁住的 agent 实际在用的模型类配置（initAgent 用）：锁里的模型（pi provider id 译回 provider 行 id，行没了
   * 就原样）、那一行上这个模型的能力点、根 agent 活的思考档位（K9）、锁记着的工具选择（创建那一刻的勾选，
   * 连不上的 MCP 也在其中 —— 界面照旧画成「已勾 + 离线」；这个字段之前建的锁没有它 → 退回会话设置的原值）。
   */
  private async lockedRunConfig(
    durable: DurableSession,
    lock: LockRecord,
    settingsSelection: string[]
  ): Promise<
    Pick<AgentInitResult, 'provider' | 'model' | 'capabilities' | 'modelMetadata' | 'enabledTools'>
  > {
    const provider =
      rowForProviderId(providerCredentialPort.listProviders(), lock.model.provider)?.id ??
      lock.model.provider
    const model = lock.model.modelId
    const modelRow = providerDao.findModelsByProvider(provider).find((m) => m.modelId === model)
    let capabilities: ModelCapabilities = {}
    try {
      capabilities = modelRow?.capabilities ? JSON.parse(modelRow.capabilities) : {}
    } catch {
      /* 能力点写坏了按空能力处理，与 resolveSessionAgentContext 同口径 */
    }
    const thinkingLevel = (await durable.lockedThinkingLevel()) ?? lock.thinkingLevel
    return {
      provider,
      model,
      capabilities,
      modelMetadata: thinkingLevel === undefined ? {} : { thinkingLevel },
      enabledTools: lock.selection ? [...lock.selection] : settingsSelection
    }
  }

  /**
   * 打开（必要时创建存储）指定会话并返回门面。**只打开，不创建 agent** —— agent 在第一次发送时由
   * 运行时创建（K3）。会话不存在、旧格式（只读）、宿主已封存（退出中）→ undefined，什么都不建。
   * 关停中的同一会话会先等它关完（一条会话同一时刻只有一个 Harness）。
   */
  async ensureAgentSession(sessionId: string): Promise<AgentSession | undefined> {
    if (!isDurableSession(sessionId) || this.host.sealed) return undefined
    try {
      return AgentSession.of(await this.host.open(sessionId))
    } catch (err) {
      log.warn(`打开会话失败 session=${sessionId}: ${err instanceof Error ? err.message : err}`)
      return undefined
    }
  }

  /**
   * 会话**此刻实际在用**的模型类运行配置 —— 与运行时创建同一口径
   * （resolveSessionAgentContext：树上没有 → 档案声明的 → 全局默认），会话不存在返回 null。
   *
   * 给的是**解析后**的值而不是「树上显式写过的那些」：子会话种子（subSessionRunner.create）
   * 要复制的是父会话跑起来是什么样，而父会话大多数键根本没显式改过 —— 只抄显式值，
   * 一条从没切过模型的父会话就会把「继承」变成「什么也没继承」。
   * 扩展能力勾选不在这里：它是 settings 的键，子会话在 create 里直接抄父会话的。
   *
   * 也是 hook run 没锁时的模型选择（hookService 的 `hookRunModel`）：档位要带上 —— hook 派出的 agent 与任何
   * 派发一样继承会话的档位，想不思考就在它的 agent md 里声明 `shuvix-thinking`。
   */
  async resolveRunConfig(sessionId: string): Promise<{
    model: SubAgentModelConfig | null
    thinkingLevel: string
  } | null> {
    const ctx = await this.resolveSessionAgentContext(sessionId)
    if (!ctx) return null
    return {
      model:
        ctx.provider && ctx.model
          ? { provider: ctx.provider, model: ctx.model, capabilities: ctx.capabilities }
          : null,
      thinkingLevel: ctx.modelMetadata.thinkingLevel ?? DEFAULT_THINKING_LEVEL
    }
  }

  /**
   * 销毁这条会话的 agent（agent 芯片上的 X、钉档案、清空之前；下一次发送按那时的配置重建）。
   * 冻结的系统提示词不碰（历史状态不变）：换它走 `rebuildSystemPrompt`。
   * 会话没开着也作用到它（peek：存储在才打开，从不创建；旧格式不碰）。**返回的 Promise 落定时 agent
   * 已经停下并解锁**（忙 / 被中断的先中止）—— 调用方 await 之后再动会话。桌面侧随 agent 的状态
   * （fileTime、沙箱钉子）不论有没有 agent 都清。
   */
  async invalidateAgent(sessionId: string): Promise<void> {
    const session = await this.peekDurableSession(sessionId).catch((err: unknown) => {
      log.warn(`打开会话失败 session=${sessionId}: ${err}`)
      return undefined
    })
    if (session) await AgentSession.of(session).invalidate()
    else clearAgentScopedState(sessionId)
  }

  /**
   * 运行时**自己**销毁了 agent 之后（回退 fork：`rollbackTo` 校验过目标才停下、解锁，P3-10b PIN-03），
   * 补上桌面侧随 agent 的那一份清理（fileTime 的「已读」记录）—— 运行时的销毁不管它。不碰会话、不碰锁。
   */
  clearAgentScopedState(sessionId: string): void {
    clearAgentScopedState(sessionId)
  }

  // ─── 用户输入 ──────────────────────────────────

  /**
   * 此刻打开着的会话的门面 —— 供 broker 的参与方按 requestId 找归属（询问挂在打开着的会话上）。
   *
   * 响应入口本身在 `userInputBroker`：那里同时握着请求与答复两个方向。
   */
  /**
   * 每条打开着的会话此刻挂着几条询问（只列 > 0 的）。`ask_count` 是事件，窗口重建、客户端连上来之前发的都错过了，
   * 而询问会一直等人（2026-11-02）—— 新来的前端靠这份补上侧栏徽标。每个窗口挂载都会来问，所以从不建宿主：
   * 宿主还没建，就不可能有挂着的询问。
   */
  pendingAskCounts(): Record<string, number> {
    const counts: Record<string, number> = {}
    if (!peekSessionHost()) return counts
    for (const session of this.liveAgentSessions()) {
      if (session.pendingInputCount > 0) counts[session.sessionId] = session.pendingInputCount
    }
    return counts
  }

  /**
   * 每条打开着的会话此刻挂着的询问本身（只列有的）—— 收件箱在不打开会话的情况下就地回答 / 批准用。与
   * `pendingAskCounts` 同一份来源（durable 的询问表），只读，不存任何东西
   */
  pendingInputs(): Record<string, InputRequest[]> {
    const result: Record<string, InputRequest[]> = {}
    if (!peekSessionHost()) return result
    for (const session of this.liveAgentSessions()) {
      const requests = session.pendingInputs()
      if (requests.length > 0) result[session.sessionId] = requests
    }
    return result
  }

  /** 此刻这一轮无人值守的会话（只看开着的；docs/unattended-run-design.md） */
  unattendedSessions(): string[] {
    if (!peekSessionHost()) return []
    return this.liveAgentSessions()
      .filter((session) => session.unattended)
      .map((session) => session.sessionId)
  }

  liveAgentSessions(): AgentSession[] {
    const sessions: AgentSession[] = []
    for (const sessionId of this.host.openSessionIds()) {
      const session = this.getAgentSession(sessionId)
      if (session) sessions.push(session)
    }
    return sessions
  }

  // ─── private ──────────────────────────────────

  /**
   * 获取默认思考等级（设置 → 通用 → 默认模型）。没配过 / 写坏了 → DEFAULT_THINKING_LEVEL。
   * 只在会话没设过档位、且模型声明了 reasoning 时生效（sessionThinkingLevel）。
   */
  private getDefaultThinkingLevel(): ThinkingLevel {
    return defaultThinkingLevelOf(settingsDao.findByKey('general.defaultThinkingLevel'))
  }
}

export const sessionService = new SessionService()

// 子代理询问通道：把子代理工具的 InputRequest 转发到父会话（表单出现在父会话对话流）。
// 经 userInputBroker 注册，避免 AgentManager 静态依赖 sessionService 形成循环。
/**
 * 有根 agent 的会话由这里认领。
 *
 * `claims` 问的是「此刻这条会话开着没有」而不是「这条会话记录存不存在」—— 询问要送到的是
 * 打开着的那个 DurableSession 的挂起询问，会话没开就没有可送达的地方。
 */
registerUserInputParticipant({
  name: 'session',
  claims: (sessionId) => !!sessionService.getAgentSession(sessionId),
  request: (sessionId, request) => {
    const agent = sessionService.getAgentSession(sessionId)
    // claims 与 request 之间会话可能刚被失效（切档案 / 回退 / 清空）
    if (!agent) return Promise.reject(new Error(`Session ${sessionId} is not active`))
    return agent.requestUserInput(request)
  },
  respond: (requestId, response, meta) => {
    // 遍历而不是按 sessionId 索引：requestId 才是全局唯一的那个 —— 拿调用方以为的
    // sessionId 去选会话，等于把前端的判断当成真相
    for (const session of sessionService.liveAgentSessions()) {
      const claimed =
        meta === undefined
          ? session.respondToInput(requestId, response)
          : session.respondToInput(requestId, response, meta)
      if (claimed) {
        // 审计（PIN-20）：谁答了哪条、答的是哪一类 —— 从不记应答内容（文本 / 凭证）
        log.info(
          `ask answered session=${session.sessionId} requestId=${requestId} by=${meta?.clientId ?? 'unknown'} kind=${response.kind}`
        )
        return true
      }
    }
    return false
  }
})
