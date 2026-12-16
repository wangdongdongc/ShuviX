/**
 * 宿主机受保护能力桥接层（Host Capability Bridge）—— 把运行在 Unkernel Guest 内的完整
 * `@shuvix/agent-runtime` `SessionHost` 接到桌面的权威能力服务：
 *
 *  - `storage.*`：模式 B 宿主机托管存储（`openSessionStorage` / `sessionStorageExists` / `deleteSessionStorage`）；
 *  - `models.stream`：大模型推理代理（经 `getModelRegistry().models` 在宿主机注凭据并流式回传）；
 *  - `session.resolveAgentConfig` / `prompt.*`：档案配置、项目提示词、知识库引导与 Bot 人设；
 *  - `knowledge.execute` & `mcp.*`：宿主机 OKF 知识库与 MCP 工具声明/调用代理；
 *  - `session.lockChanged` / `session.runStateChanged` / `session.view`：实时同步 `agentLocked`
 *    （驱动档案胶囊）、`runState` 与 `SessionView`（驱动 SyncHub 实时流式上屏）。
 */
import { BACKGROUND_CONTEXT as BG } from '@earendil-works/chord/context'
import type { Storage, ToolRegistration } from '@earendil-works/pi-durable'
import type { Context as AiContext } from '@earendil-works/pi-ai'
import i18next from 'i18next'
import {
  reconcile,
  replicatedState,
  type AgentMonitorRow,
  type LockRecord,
  type McpToolDeclaration,
  type MutableReplicatedState,
  type PromptBlocksCtx,
  type SubmitResult,
  type SyncSession
} from '@shuvix/agent-runtime'
import { projectContextIdOf } from '@shuvix/chat-protocol/botSession'
import type { AgentRuntimeInfo } from '@shuvix/chat-protocol/chatApi'
import type { ChatEvent } from '@shuvix/chat-protocol/events'
import type { ChatMessage } from '@shuvix/chat-protocol/types/chatMessage'
import {
  HOST_ENVIRONMENT_ID,
  type RuntimeEnvironment
} from '@shuvix/chat-protocol/runtimeEnvironment'
import { emptySessionView, type SessionView } from '@shuvix/chat-protocol/types/sessionView'
import { createDesktopToolHost, desktopPromptBlocks, desktopPromptHost } from '../agents/agentHost'
import { projectDao } from '../dao/projectDao'
import { chatFrontendRegistry } from '../frontend/core/ChatFrontendRegistry'
import {
  notifyRemoteSyncSessionClosed,
  notifyRemoteSyncSessionOpened
} from '../frontend/sync/syncWiring'
import { createLogger } from '../logger'
import { isDefaultTitle } from './sessionTriggerFacts'
import { broadcastSessionConfigChanged } from '../utils/sessionConfigBroadcast'
import { getModelRegistry, providerCredentialPort } from './models'
import { runtimeEnvStore } from './runtimeEnv'
import type { RpcChannel } from './runtimeEnv/channel'
import { runtimeDriverRegistry, type HostCapabilityBridge } from './runtimeEnv/driver'
import './runtimeEnv/unkernelManager'
import { writeSessionMirror } from './sessionMirror'
import { sessionRecords } from './sessionRecords'
import { sessionService } from './sessionService'
import { peekSessionHost } from './sessionHost'
import { deleteSessionStorage, openSessionStorage, sessionStorageExists } from './sessionStorage'
import { getPlatformBuiltinToolEntries } from './toolRegistry'

const log = createLogger('RuntimeEnvBridge')

/** 正在被 Guest 持有的宿主机 Storage 句柄（sessionId → Storage） */
const guestStorages = new Map<string, Promise<Storage>>()

/** Guest 内打开着的会话的实时视图（sessionId → ReplicatedState<SessionView>） */
const activeStreamSessions = new Map<string, MutableReplicatedState<SessionView>>()

/** 会话对应的 Guest 工作目录（sessionId → `/workspace/<projectId>` 或 `/home/user`） */
const guestSessionCwds = new Map<string, string>()

/**
 * 按会话缓存的宿主机全量内置工具实例（随 session.closed 清理）。
 * 单一真源：工具执行归属由 `toolRegistry` 每项的 `execution` 字段声明（缺省 `'host'`），
 * 不再维护任何硬编码白名单 —— 新增内置工具默认自动经宿主机受保护通道对远程运行环境生效。
 */
const allBuiltinToolsCache = new Map<string, Map<string, ToolRegistration>>()

/** 按会话缓存经桌面单一真源解析出的 MCP 工具实例（涵盖内置 browser/ssh/database/widget-* 及外部 MCP） */
const mcpToolsCache = new Map<string, Map<string, ToolRegistration>>()

let sharedDesktopToolHost: ReturnType<typeof createDesktopToolHost> | undefined

function getHostToolHost(): ReturnType<typeof createDesktopToolHost> {
  sharedDesktopToolHost ??= createDesktopToolHost({ sessionOf: () => undefined })
  return sharedDesktopToolHost
}

function runtimeLocalToolNames(): Set<string> {
  return new Set(
    getPlatformBuiltinToolEntries()
      .filter((meta) => meta.execution === 'runtime')
      .map((meta) => meta.name)
  )
}

async function getAllBuiltinToolsForSession(
  sessionId: string
): Promise<Map<string, ToolRegistration>> {
  let map = allBuiltinToolsCache.get(sessionId)
  if (map) return map
  const all = await getHostToolHost().buildBuiltinTools({ sessionId, sandboxed: false })
  map = new Map<string, ToolRegistration>()
  for (const tool of all) {
    map.set(tool.name, tool)
  }
  allBuiltinToolsCache.set(sessionId, map)
  return map
}

async function getGuestStorage(sessionId: string): Promise<Storage> {
  let promise = guestStorages.get(sessionId)
  if (!promise) {
    promise = openSessionStorage(sessionId)
    guestStorages.set(sessionId, promise)
  }
  return promise
}

async function closeGuestStorage(sessionId: string): Promise<void> {
  const promise = guestStorages.get(sessionId)
  if (!promise) return
  guestStorages.delete(sessionId)
  try {
    const s = await promise
    await s.close(BG)
  } catch (err) {
    log.warn(`Failed to close guest storage for ${sessionId}: ${String(err)}`)
  }
}

async function handleStorageRpc(method: string, raw: unknown): Promise<unknown> {
  const p = (raw ?? {}) as Record<string, unknown>
  const sessionId = String(p.sessionId || '')
  if (!sessionId) throw new Error(`Missing sessionId for ${method}`)

  const op = method.slice('storage.'.length)
  if (op === 'exists') return await sessionStorageExists(sessionId)
  if (op === 'delete') {
    await closeGuestStorage(sessionId)
    await deleteSessionStorage(sessionId)
    return { ok: true }
  }
  if (op === 'close') {
    await closeGuestStorage(sessionId)
    return { ok: true }
  }

  const storage = await getGuestStorage(sessionId)
  switch (op) {
    case 'commit': {
      const receipts: Array<[number, number]> = []
      const result = await storage.commit(
        p.batches as Parameters<Storage['commit']>[0],
        (index, seq) => receipts.push([index, Number(seq)]),
        BG
      )
      return { receipts, result }
    }
    case 'mintId':
      return await storage.mintId()
    case 'conversation':
      return await storage.conversation(p.id as never, BG)
    case 'scanConversations':
      return await storage.scanConversations(
        p.query as never,
        p.limit as number,
        p.cursor as never,
        BG
      )
    case 'entry':
      return p.conversationId !== undefined
        ? await storage.entry(p.conversationId as never, p.id as never, BG)
        : await storage.entry(p.id as never, BG)
    case 'findLatestHeadMarker':
      return await storage.findLatestHeadMarker(
        p.conversationId as never,
        p.atOrBeforeEntryId as never,
        BG
      )
    case 'scanEntries':
      return await storage.scanEntries(p.query as never, p.limit as number, p.cursor as never, BG)
    case 'task':
      return await storage.task(p.id as never, BG)
    case 'scanTasks':
      return await storage.scanTasks(p.query as never, p.limit as number, p.cursor as never, BG)
    case 'submission':
      return await storage.submission(p.id as never, BG)
    case 'scanSubmissions':
      return await storage.scanSubmissions(
        p.query as never,
        p.limit as number,
        p.cursor as never,
        BG
      )
    case 'submissionByRequest':
      return await storage.submissionByRequest(p.conversationId as never, p.requestId as string, BG)
    case 'findDocument':
      return await storage.findDocument(p.address as never, p.at as never, BG)
    case 'document':
      return await storage.document(p.id as never, p.at as never, BG)
    case 'scanDocuments':
      return await storage.scanDocuments(p.query as never, p.limit as number, p.cursor as never, BG)
    default:
      throw new Error(`Unsupported storage RPC: ${method}`)
  }
}

async function resolveAndCacheMcpServers(
  sessionId: string,
  servers: string[]
): Promise<Array<{ server: string; description?: string; declarations: McpToolDeclaration[] }>> {
  if (servers.length === 0) return []
  const resolved = await getHostToolHost().resolveAgentTools(
    {
      sessionId,
      rootSessionId: sessionId,
      selfSessionId: sessionId,
      kind: 'root',
      profile: {} as never,
      model: { provider: '', modelId: '' },
      cwd: guestSessionCwds.get(sessionId) ?? '/home/user',
      names: servers.map((s) => `mcp:${s}`)
    },
    { signal: new AbortController().signal }
  )
  let sessionMap = mcpToolsCache.get(sessionId)
  if (!sessionMap) {
    sessionMap = new Map()
    mcpToolsCache.set(sessionId, sessionMap)
  }
  const out: Array<{ server: string; description?: string; declarations: McpToolDeclaration[] }> =
    []
  for (const entry of resolved.mcp ?? []) {
    for (const tool of entry.tools) {
      sessionMap.set(`${entry.server}::${tool.name}`, tool)
      const prefix = `mcp__${entry.server}__`
      if (tool.name.startsWith(prefix)) {
        sessionMap.set(`${entry.server}::${tool.name.slice(prefix.length)}`, tool)
      }
    }
    out.push({
      server: entry.server,
      ...(entry.description ? { description: entry.description } : {}),
      declarations: [...entry.declarations]
    })
  }
  return out
}

async function handleMcpResolveDeclarations(
  envId: string,
  raw: unknown
): Promise<Array<{ server: string; description?: string; declarations: McpToolDeclaration[] }>> {
  const env = runtimeEnvStore.get(envId)
  if (!env?.capabilities.mcpViaHost) return []
  const { sessionId, servers } = (raw ?? {}) as { sessionId?: string; servers?: string[] }
  if (!sessionId || !Array.isArray(servers) || servers.length === 0) return []
  return await resolveAndCacheMcpServers(sessionId, servers)
}

async function handleMcpCallTool(envId: string, raw: unknown): Promise<unknown> {
  const env = runtimeEnvStore.get(envId)
  if (!env?.capabilities.mcpViaHost) {
    return {
      output: [{ type: 'text', text: 'MCP via host channel is disabled for this environment.' }],
      isError: true
    }
  }
  const { sessionId, serverName, toolName, args } = (raw ?? {}) as {
    sessionId?: string
    serverName: string
    toolName: string
    args?: Record<string, unknown>
  }
  if (!sessionId || !serverName || !toolName) {
    return {
      output: [{ type: 'text', text: 'Missing sessionId, serverName, or toolName.' }],
      isError: true
    }
  }
  const key = `${serverName}::${toolName}`
  let tool = mcpToolsCache.get(sessionId)?.get(key)
  if (!tool) {
    await resolveAndCacheMcpServers(sessionId, [serverName])
    tool = mcpToolsCache.get(sessionId)?.get(key)
  }
  if (!tool) {
    return {
      output: [
        { type: 'text', text: `MCP tool "${serverName}/${toolName}" is not available on host.` }
      ],
      isError: true
    }
  }
  const noopApi = {
    output: () => {},
    details: () => {},
    diagnostic: () => {},
    progress: () => {},
    signal: new AbortController().signal
  }
  return await tool.execute((args ?? {}) as never, noopApi as never, BG)
}

function buildCatalogSnapshot(): {
  models: Array<{
    provider: string
    id: string
    name: string
    api: string
    reasoning: boolean
    input: Array<'text' | 'image'>
    contextWindow: number
    maxTokens: number
    cost: { input: number; output: number; cacheRead: number; cacheWrite: number }
  }>
  providers: Array<{
    id: string
    name: string
    displayName?: string
    isBuiltin: boolean
    isEnabled: boolean
    apiProtocol: string
    piProvider: string
  }>
} {
  const registry = getModelRegistry()
  const rows = providerCredentialPort.listProviders()
  const models: Array<{
    provider: string
    id: string
    name: string
    api: string
    reasoning: boolean
    input: Array<'text' | 'image'>
    contextWindow: number
    maxTokens: number
    cost: { input: number; output: number; cacheRead: number; cacheWrite: number }
  }> = []
  const seen = new Set<string>()
  const providers: Array<{
    id: string
    name: string
    displayName?: string
    isBuiltin: boolean
    isEnabled: boolean
    apiProtocol: string
    piProvider: string
  }> = []

  for (const row of rows) {
    const piProvider = row.isBuiltin ? row.name.toLowerCase() : row.id
    providers.push({
      id: row.id,
      name: row.name,
      ...(row.displayName ? { displayName: row.displayName } : {}),
      isBuiltin: row.isBuiltin,
      isEnabled: row.isEnabled,
      apiProtocol: row.apiProtocol,
      piProvider
    })
    for (const m of registry.models.getModels(piProvider)) {
      const key = `${m.provider}/${m.id}`
      if (seen.has(key)) continue
      seen.add(key)
      models.push({
        provider: m.provider,
        id: m.id,
        name: m.name,
        api: m.api,
        reasoning: m.reasoning,
        input: [...m.input],
        contextWindow: m.contextWindow,
        maxTokens: m.maxTokens,
        cost: { ...m.cost }
      })
    }
  }
  return { models, providers }
}

const remoteSyncSessions = new Map<string, SyncSession>()

function ensureRemoteViewStream(sessionId: string, initialView?: SessionView): void {
  const existing = remoteSyncSessions.get(sessionId)
  if (existing) {
    // 幂等重通知：若 SyncHub 曾因任何原因退回 static，立即切回 live
    notifyRemoteSyncSessionOpened(existing)
    return
  }
  const state = replicatedState<SessionView>(initialView ?? emptySessionView(sessionId))
  activeStreamSessions.set(sessionId, state)
  const remoteSync: SyncSession = {
    sessionId,
    projector: async () => ({
      acquire: () => ({
        state,
        release: () => {}
      })
    }),
    agentProjector: async () => undefined
  }
  remoteSyncSessions.set(sessionId, remoteSync)
  notifyRemoteSyncSessionOpened(remoteSync)
}

const capabilityBridge: HostCapabilityBridge = {
  async handleRequest(envId, method, params) {
    if (method.startsWith('storage.')) {
      return await handleStorageRpc(method, params)
    }
    if (method === 'session.resolveAgentConfig') {
      const { sessionId, locked } = (params ?? {}) as { sessionId: string; locked?: LockRecord }
      const cfg = await sessionService.resolveAgentConfig(sessionId, undefined, locked)
      const guestCwd = guestSessionCwds.get(sessionId) ?? '/home/user'
      return { ...cfg, cwd: guestCwd }
    }
    if (method === 'session.runtimeEnvInfo') {
      const { sessionId } = (params ?? {}) as { sessionId: string }
      const env = runtimeEnvStore.get(envId)
      const settings = sessionRecords.pickSettings(sessionId, ['runtimeEnvSwitchedAt'])
      return {
        envId,
        envName: env?.name ?? envId,
        language: i18next.language,
        switched: settings?.runtimeEnvSwitchedAt !== undefined
      }
    }
    if (method === 'prompt.projectPrompt') {
      const { sessionId } = (params ?? {}) as { sessionId: string }
      return (await desktopPromptHost.resolveProjectPrompt?.(sessionId)) ?? null
    }
    if (method === 'prompt.knowledgeBases') {
      const { sessionId } = (params ?? {}) as { sessionId: string }
      return (await desktopPromptHost.resolveKnowledgeBases?.(sessionId)) ?? null
    }
    if (method === 'prompt.botContext') {
      const { sessionId, compare } = (params ?? {}) as { sessionId: string; compare?: boolean }
      return (await desktopPromptHost.resolveBotContext?.(sessionId, { compare })) ?? null
    }
    if (method === 'prompt.blocks') {
      const ctx = (params ?? {}) as PromptBlocksCtx
      const sid = ctx.rootSessionId ?? ctx.sessionId
      // 用宿主机项目真实路径让 desktopPromptBlocks 正确解析 AGENTS.md / CLAUDE.md / 项目提示词等全部块
      // 复用 resolveRemoteSessionWorkspace，同步支持普通项目会话与 Bot 会话（settings.workProject / workingDirectory）
      const hostProjectPath = sid ? resolveRemoteSessionWorkspace(sid)?.hostPath : undefined
      const blocks = await desktopPromptBlocks({
        ...ctx,
        cwd: hostProjectPath || ctx.cwd
      })
      return { blocks, language: i18next.language }
    }
    if (method === 'tools.listRuntimeSpecs') {
      const { sessionId } = (params ?? {}) as { sessionId: string }
      const localNames = runtimeLocalToolNames()
      const all = await getAllBuiltinToolsForSession(sessionId)
      const specs: Record<string, { description: string; parameters: unknown }> = {}
      for (const name of localNames) {
        const tool = all.get(name)
        if (tool) {
          specs[name] = { description: tool.description, parameters: tool.parameters }
        }
      }
      return specs
    }
    if (method === 'tools.listHostBuiltins') {
      const { sessionId } = (params ?? {}) as { sessionId: string }
      const localNames = runtimeLocalToolNames()
      const all = await getAllBuiltinToolsForSession(sessionId)
      return [...all.values()]
        .filter((tool) => !localNames.has(tool.name))
        .map((tool) => ({
          name: tool.name,
          description: tool.description,
          parameters: tool.parameters
        }))
    }
    if (method === 'tools.executeHostBuiltin') {
      const { sessionId, toolName, args } = (params ?? {}) as {
        sessionId: string
        toolName: string
        args: unknown
      }
      const localNames = runtimeLocalToolNames()
      const isDelegatedReadUri =
        toolName === 'read' &&
        typeof args === 'object' &&
        args !== null &&
        typeof (args as { path?: unknown }).path === 'string' &&
        /^(https?|shuvix):\/\//i.test((args as { path: string }).path.trim())
      if (localNames.has(toolName) && !isDelegatedReadUri) {
        return {
          output: [
            { type: 'text', text: `Tool "${toolName}" is runtime-local, not host-proxied.` }
          ],
          isError: true
        }
      }
      const all = await getAllBuiltinToolsForSession(sessionId)
      const tool = all.get(toolName)
      if (!tool) {
        return {
          output: [{ type: 'text', text: `Host builtin tool "${toolName}" is not available.` }],
          isError: true
        }
      }
      const noopApi = {
        output: () => {},
        details: () => {},
        diagnostic: () => {},
        progress: () => {},
        signal: new AbortController().signal
      }
      return await tool.execute(args as never, noopApi as never, BG)
    }
    if (method === 'mcp.resolveDeclarations') {
      return await handleMcpResolveDeclarations(envId, params)
    }
    if (method === 'mcp.callTool') {
      return await handleMcpCallTool(envId, params)
    }
    throw new Error(`Unknown host capability RPC: ${method}`)
  },

  async handleStream(_envId, method, params, emit) {
    if (method !== 'models.stream') {
      throw new Error(`Unknown host capability stream: ${method}`)
    }
    const { provider, modelId, context, options } = params as {
      provider: string
      modelId: string
      context: AiContext
      options?: { reasoning?: string }
    }
    const registry = getModelRegistry()
    const model = registry.models.getModel(provider, modelId)
    if (!model) {
      throw new Error(`Model not found on host: ${provider}/${modelId}`)
    }
    const stream = registry.models.streamSimple(
      model,
      context,
      options?.reasoning ? { reasoning: options.reasoning as never } : undefined
    )
    for await (const ev of stream) {
      emit(ev)
    }
  },

  handleNotify(_envId, method, params) {
    if (method === 'session.report') {
      const p = params as { sessionId?: string; error?: string }
      log.warn(`Guest runtime report session=${p.sessionId}: ${p.error}`)
      return
    }
    if (method === 'session.lockChanged') {
      const p = params as { sessionId: string; locked: boolean }
      writeSessionMirror(p.sessionId, { agentLocked: p.locked })
      broadcastSessionConfigChanged(p.sessionId)
      return
    }
    if (method === 'session.runStateChanged') {
      const p = params as { sessionId: string; state: 'idle' | 'busy' | 'interrupted' }
      writeSessionMirror(p.sessionId, { runState: p.state })
      return
    }
    if (method === 'session.view') {
      const p = params as { sessionId: string; view: SessionView }
      ensureRemoteViewStream(p.sessionId, p.view)
      const state = activeStreamSessions.get(p.sessionId)
      if (!state) return
      const prev = state.value
      state.change(BG, (draft) => {
        reconcile(draft, p.view, prev)
      })
      return
    }
    if (method === 'session.runtimeEvent') {
      const p = params as { event?: ChatEvent }
      if (p.event) chatFrontendRegistry.broadcast(p.event)
      return
    }
    if (method === 'session.closed') {
      const p = params as { sessionId: string }
      activeStreamSessions.delete(p.sessionId)
      remoteSyncSessions.delete(p.sessionId)
      guestSessionCwds.delete(p.sessionId)
      allBuiltinToolsCache.delete(p.sessionId)
      mcpToolsCache.delete(p.sessionId)
      notifyRemoteSyncSessionClosed(p.sessionId)
      void closeGuestStorage(p.sessionId)
    }
  }
}

let installed = false

export function installRuntimeEnvHostBridge(): void {
  if (installed) return
  installed = true
  runtimeDriverRegistry.setCapabilityBridge(capabilityBridge)
}

/** 查会话绑定的自定义远程运行环境及其驱动（宿主机、不存在或无已注册驱动 → undefined） */
export function boundRemoteEnvOf(sessionId: string): RuntimeEnvironment | undefined {
  const envId = sessionRecords.pickSettings(sessionId, ['runtimeEnvId'])?.runtimeEnvId
  if (!envId || envId === HOST_ENVIRONMENT_ID) return undefined
  const env = runtimeEnvStore.get(envId)
  if (!env || env.kind === 'host') return undefined
  return runtimeDriverRegistry.get(env.kind) ? env : undefined
}

/**
 * 解析会话需要挂载到远程运行环境的宿主机工作区（单一真源）：
 * - 普通会话取 `sessions.projectId`，Bot 会话经 `projectContextIdOf` 回退取 `settings.workProject`；
 * - 若有项目 ID，优先查 `projectDao` 实时路径，项目已删时回退 `settings.workingDirectory`；
 * - 无项目 ID 但显式配置了 `settings.workingDirectory` 时，以 `workdir` 挂点挂载。
 */
export function resolveRemoteSessionWorkspace(
  sessionId: string
): { mountId: string; hostPath: string } | null {
  const row = sessionRecords.pick(sessionId, ['projectId'])
  const settings = sessionRecords.pickSettings(sessionId, ['workProject', 'workingDirectory'])
  const rawProjectId = projectContextIdOf({ projectId: row?.projectId, settings })
  const projectId = rawProjectId?.trim() || undefined
  if (projectId) {
    const proj = projectDao.pick(projectId, ['path'])
    const hostPath = proj?.path?.trim() || settings?.workingDirectory?.trim()
    if (hostPath) return { mountId: projectId, hostPath }
  }
  const fallbackDir = settings?.workingDirectory?.trim()
  if (fallbackDir) {
    return { mountId: 'workdir', hostPath: fallbackDir }
  }
  return null
}

async function prepareGuestChannel(
  sessionId: string,
  initialView?: SessionView
): Promise<{ env: RuntimeEnvironment; channel: RpcChannel; guestCwd: string }> {
  installRuntimeEnvHostBridge()
  const env = boundRemoteEnvOf(sessionId)
  if (!env) {
    throw new Error(`Session ${sessionId} is not bound to a remote runtime environment`)
  }
  const driver = runtimeDriverRegistry.get(env.kind)
  if (!driver) {
    throw new Error(`No runtime driver registered for kind "${env.kind}"`)
  }
  // 确保宿主机本地 SessionHost 不再持有该会话的 .sqlite 句柄，避免与 Guest 并发写入冲突
  await peekSessionHost()?.close(sessionId)
  // 若该环境尚未启动，在冷启动/下载镜像期间向前端广播进度（与 mcp_connecting 同风格）
  const needsBoot = !driver.getChannel(env.id)
  let offStatus: (() => void) | undefined
  if (needsBoot) {
    chatFrontendRegistry.broadcast({
      type: 'runtime_env_preparing',
      sessionId,
      envName: env.name,
      phase: 'booting',
      preparing: true
    })
    offStatus = driver.onStatusChange((st) => {
      if (st.envId !== env.id) return
      if (st.phase === 'downloading' || st.phase === 'booting') {
        chatFrontendRegistry.broadcast({
          type: 'runtime_env_preparing',
          sessionId,
          envName: env.name,
          phase: st.phase,
          detail: st.detail,
          preparing: true
        })
      }
    })
  }
  let channel: RpcChannel
  try {
    channel = await driver.ensureRunning(env)
    await channel.call('guest.syncCatalog', buildCatalogSnapshot())
  } finally {
    offStatus?.()
    if (needsBoot) {
      chatFrontendRegistry.broadcast({
        type: 'runtime_env_preparing',
        sessionId,
        envName: env.name,
        preparing: false
      })
    }
  }

  let guestCwd = '/home/user'
  const workspace = resolveRemoteSessionWorkspace(sessionId)
  if (workspace) {
    const mounted = await driver.mountWorkspace(env, workspace.mountId, workspace.hostPath)
    if (mounted) guestCwd = mounted
  }
  guestSessionCwds.set(sessionId, guestCwd)
  ensureRemoteViewStream(sessionId, initialView)
  return { env, channel, guestCwd }
}

export async function promptInRemoteEnv(
  sessionId: string,
  text: string,
  initialView?: SessionView
): Promise<SubmitResult> {
  const { channel, guestCwd } = await prepareGuestChannel(sessionId, initialView)
  // 若仍为默认标题，在宿主机侧并行生成标题（纯模型调用 + 写 sessions.title，不碰 .sqlite，避免与 Guest 并发冲突）
  void maybeAutoTitleRemoteSession(sessionId, text)
  return await channel.call<SubmitResult>('guest.session.prompt', {
    sessionId,
    text,
    cwd: guestCwd
  })
}

async function maybeAutoTitleRemoteSession(sessionId: string, promptText: string): Promise<void> {
  try {
    const row = sessionRecords.pick(sessionId, ['title'])
    if (!row || !isDefaultTitle(row.title)) return
    const cfg = await sessionService.resolveAgentConfig(sessionId)
    if (!cfg.model?.provider || !cfg.model?.modelId) return
    const registry = getModelRegistry()
    const ref = registry.modelRefOf(cfg.model.provider, cfg.model.modelId)
    const model = ref ? registry.models.getModel(ref.provider, ref.id) : undefined
    if (!model) return
    const res = await registry.models.completeSimple(model, {
      systemPrompt:
        'Generate a concise, descriptive title (under 24 characters, same language as the user message) for this conversation. Output ONLY the plain title text without quotes or punctuation.',
      messages: [
        {
          role: 'user',
          content: [{ type: 'text', text: promptText.slice(0, 600) }],
          timestamp: Date.now()
        }
      ]
    })
    const rawTitle = res.content
      .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
      .map((b) => b.text)
      .join('')
      .trim()
      .replace(/^["'「『]+|["'」』]+$/g, '')
      .slice(0, 60)
    if (!rawTitle) return
    const latest = sessionRecords.pick(sessionId, ['title'])
    if (latest && isDefaultTitle(latest.title)) {
      sessionService.updateTitle(sessionId, rawTitle, 'auto')
    }
  } catch (err) {
    log.warn(`auto-title for unkernel session=${sessionId} failed: ${String(err)}`)
  }
}

export async function createAgentInRemoteEnv(sessionId: string): Promise<AgentRuntimeInfo | null> {
  const { channel, guestCwd } = await prepareGuestChannel(sessionId)
  return await channel.call<AgentRuntimeInfo | null>('guest.session.createAgent', {
    sessionId,
    cwd: guestCwd
  })
}

export async function abortInRemoteEnv(sessionId: string): Promise<void> {
  const env = boundRemoteEnvOf(sessionId)
  if (!env) return
  const channel = runtimeDriverRegistry.getChannelForEnv(env)
  if (!channel) return
  await channel.call('guest.session.abort', { sessionId }).catch(() => undefined)
}

export async function destroyAgentInRemoteEnv(sessionId: string): Promise<void> {
  const env = boundRemoteEnvOf(sessionId)
  if (!env) return
  const channel = runtimeDriverRegistry.getChannelForEnv(env)
  if (!channel) return
  await channel.call('guest.session.destroyAgent', { sessionId }).catch(() => undefined)
}

/** 当前会话是否正由远程运行环境 Guest 持有（用于避免宿主机并发打开同一 .sqlite） */
export function isActiveInRemoteEnv(sessionId: string): boolean {
  return activeStreamSessions.has(sessionId)
}

/** 读取 Guest 侧活跃会话的当前消息投影（不触碰宿主机本地 SessionHost） */
export function getRemoteSessionMessages(sessionId: string): ChatMessage[] | undefined {
  return activeStreamSessions.get(sessionId)?.value.messages
}

/** 在 Guest 侧执行回退/截断，保持 Guest 内存树、SyncView 与宿主机 SQLite 一致 */
export async function rollbackInRemoteEnv(
  sessionId: string,
  entryId: number,
  keep: boolean
): Promise<boolean> {
  const env = boundRemoteEnvOf(sessionId)
  if (!env) return false
  const channel = runtimeDriverRegistry.getChannelForEnv(env)
  if (!channel) return false
  const res = await channel.call<{ ok: boolean; reason?: string }>('guest.session.rollbackTo', {
    sessionId,
    entryId,
    keep
  })
  return !!res?.ok
}

/** 关闭 Guest 侧会话句柄并释放宿主机代管的远程存储（清空/删除会话前调用） */
export async function closeSessionInRemoteEnv(sessionId: string): Promise<void> {
  const env = boundRemoteEnvOf(sessionId)
  const channel = env ? runtimeDriverRegistry.getChannelForEnv(env) : undefined
  if (channel) {
    await channel.call('guest.session.close', { sessionId }).catch(() => undefined)
  }
  activeStreamSessions.delete(sessionId)
  remoteSyncSessions.delete(sessionId)
  guestSessionCwds.delete(sessionId)
  allBuiltinToolsCache.delete(sessionId)
  mcpToolsCache.delete(sessionId)
  notifyRemoteSyncSessionClosed(sessionId)
  await closeGuestStorage(sessionId)
}

export async function getRemoteRuntimeInfo(sessionId: string): Promise<AgentRuntimeInfo | null> {
  const env = boundRemoteEnvOf(sessionId)
  if (!env) return null
  const channel = runtimeDriverRegistry.getChannelForEnv(env)
  if (!channel) return null
  try {
    return await channel.call<AgentRuntimeInfo | null>('guest.session.getRuntimeInfo', {
      sessionId
    })
  } catch {
    return null
  }
}

export async function listRemoteMonitorRows(): Promise<
  Array<{ envId: string; envName: string; row: AgentMonitorRow }>
> {
  const out: Array<{ envId: string; envName: string; row: AgentMonitorRow }> = []
  for (const { envId, channel } of runtimeDriverRegistry.runningEntries()) {
    const envName = runtimeEnvStore.get(envId)?.name ?? envId
    try {
      const rows = await channel.call<AgentMonitorRow[]>('guest.session.monitorSnapshots', {})
      for (const row of rows) {
        out.push({ envId, envName, row })
      }
    } catch (err) {
      log.warn(`reading monitor snapshots from remote env ${envId} failed: ${String(err)}`)
    }
  }
  return out
}
