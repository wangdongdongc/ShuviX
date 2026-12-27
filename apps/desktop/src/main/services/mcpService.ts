/**
 * MCP 服务（桌面薄壳）—— 复用 @shuvix/agent-runtime 的共享 McpManager。
 *
 * 桌面只注入两处宿主特定逻辑：
 *  - store：mcpDao（SQLite mcp_servers 表；http server 走通的 transport 记进 metadata）
 *  - createTransport：stdio（本地子进程，buildSpawnEnv 注入环境、metadata.cwd 作工作目录，见 McpStdioTransport）
 *    + http（Streamable HTTP；McpManager 握手被回 404/405 时要旧版 SSE，见它的 connectClient）
 *    + inproc（内置能力服务器，进程内、按会话实例化，见 builtinMcpServers）
 * 连接/发现/调用/AgentTool 转换/内置模板替换等全部在共享 McpManager 内（与扩展同一套）。
 */
import {
  McpManager,
  BuiltinMcpRegistry,
  WEB_SEARCH_MCP_SERVER_ID,
  WEB_SEARCH_MCP_SERVER_NAME,
  type BuiltinMcpScope,
  type McpManagerOptions
} from '@shuvix/agent-runtime'
import { requestUserInputFor } from './userInputBroker'
import { HOST_ENVIRONMENT_ID } from '@shuvix/chat-protocol/runtimeEnvironment'
import { resolveSessionExecEnv, sessionRuntimeEnvId } from './sessionExecEnv'
import { getLocalExecClient } from '../utils/execd/localExecDriver'
import { chatFrontendRegistry } from '../frontend/core/ChatFrontendRegistry'
import type { DesktopBuiltinMcpScope } from './builtinMcp/types'
import type { ToolAgentIdentity } from './toolAgent'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js'
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js'
import { parseMcpServerMetadata, type McpServer } from '@shuvix/chat-protocol/types/mcp'
import { mcpDao } from '../dao/mcpDao'
import { BUILTIN_MCP_FACTORIES } from './builtinMcp'
import { buildSpawnEnv } from '../utils/paths'
import { McpStdioTransport } from '../utils/mcpStdioTransport'
import { createLogger } from '../logger'

const log = createLogger('MCP')

function parseJsonArray(json: string): string[] {
  try {
    const parsed = JSON.parse(json)
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

function parseJsonObject(json: string): Record<string, string> {
  try {
    const parsed = JSON.parse(json)
    return typeof parsed === 'object' && parsed !== null ? parsed : {}
  } catch {
    return {}
  }
}

/**
 * 内置能力服务器注册表（ssh / browser / database）。
 * 在 `registerBuiltinMcpServers()` 里填充 —— 放在独立模块，避免本文件反向依赖上层服务。
 */
export const builtinMcpRegistry = new BuiltinMcpRegistry<DesktopBuiltinMcpScope>()
for (const [name, factory] of Object.entries(BUILTIN_MCP_FACTORIES)) {
  builtinMcpRegistry.register(name, factory)
}

/**
 * 算出来的服务器行（组件，一个组件一台，见 builtinMcp/widgetMcpServer.ts）：由 main 启动时注册，工厂也一样
 * （builtinMcpRegistry.setResolver）。它们要读组件和会话，直接 import 会让每个用到 mcpService 的模块都连上这些。
 * 没注册 = 没有。
 */
let computedServers: () => McpServer[] = () => []

export function setComputedMcpServers(servers: () => McpServer[]): void {
  computedServers = servers
}

/**
 * 内置服务器认调用方用的解析器：(会话, durable 对话) → 发起调用的 agent。由 main 启动时注册
 * （`(sid, c) => host.get(sid)?.agentIdentity(c)`，见 sessionHost 的 sessionAgentResolver）——
 * 直接 import 会话宿主会经 agentHost 绕回本文件。没注册 = 认不出（主体按 root）。
 */
export type BuiltinMcpAgentResolver = (
  sessionId: string,
  conversationId: number
) => ToolAgentIdentity | undefined
let agentResolver: BuiltinMcpAgentResolver | null = null

export function setBuiltinMcpAgentResolver(resolver: BuiltinMcpAgentResolver | null): void {
  agentResolver = resolver
}

/** McpManager 造 transport 时额外提的要求（`{ sse: true }` = 要旧版 SSE） */
type TransportOptions = Parameters<McpManagerOptions['createTransport']>[2]

/** 桌面 transport 工厂：stdio（本地进程）+ http（Streamable HTTP / 旧版 SSE）+ inproc（内置） */
function createTransport(
  server: McpServer,
  scope?: BuiltinMcpScope,
  opts?: TransportOptions
): Transport | Promise<Transport> {
  if (server.type === 'inproc') {
    if (!scope && server.name !== WEB_SEARCH_MCP_SERVER_NAME) {
      throw new Error(`内置能力服务器 ${server.name} 需要会话上下文`)
    }
    const sessionId = scope?.sessionId ?? '__probe__'
    const isProbe = !scope
    // 两条通道都是**按 sessionId 找归属**的，所以补齐它们只需要会话 id；
    // 之所以在这一层补而不是让内置模块自己取，是边界规则（见 builtinMcp/types.ts）
    return builtinMcpRegistry.createClientTransport(server.name, {
      sessionId,
      ...(isProbe
        ? {}
        : {
            requestUserInput: (request) => requestUserInputFor(sessionId, request),
            emitChatEvent: (event) => chatFrontendRegistry.broadcast({ ...event, sessionId }),
            // 每次调用现问注册着的解析器 —— 连接活得比任何一次调用都久（重连也在调用途中懒发生），
            // 建连时快照下来的身份会过时
            agentOf: (conversationId) => agentResolver?.(sessionId, conversationId),
            isRemoteExecEnv: () => sessionRuntimeEnvId(sessionId) !== HOST_ENVIRONMENT_ID,
            resolveExecEnv: async () => {
              const env = await resolveSessionExecEnv(sessionId)
              return {
                client: env.client,
                isRemote: env.isRemote,
                remoteCwd: env.remoteCwd
              }
            }
          }),
      webSearchFetch: async (input, init) => {
        const { readUrlSession } = await import('./readPageRenderer')
        return readUrlSession().fetch(typeof input === 'string' ? input : input.toString(), init)
      }
    })
  }
  if (server.type === 'stdio') {
    // 坏的 metadata 当没有：工作目录是可选项，不该因为这一列让整台连不上
    const cwd = parseMcpServerMetadata(server.metadata).cwd
    return new McpStdioTransport({
      command: server.command,
      args: parseJsonArray(server.args),
      env: buildSpawnEnv(parseJsonObject(server.env)) as Record<string, string>,
      cwd: typeof cwd === 'string' && cwd ? cwd : undefined
    })
  } else if (server.type === 'http') {
    // 要哪一种由 McpManager 定：构造 transport 不做网络 I/O，「这个地址不说 Streamable HTTP」只有
    // 握手时才知道 —— 这里曾经 try/catch 着构造回退到 SSE，那条回退从来没走到过
    const headers = parseJsonObject(server.headers) as Record<string, string>
    const url = new URL(server.url)
    return opts?.sse
      ? new SSEClientTransport(url, { requestInit: { headers } })
      : new StreamableHTTPClientTransport(url, { requestInit: { headers } })
  }
  throw new Error(`不支持的 MCP transport 类型: ${server.type}`)
}

export const mcpService = new McpManager({
  // 配置行 + 组件算出来的行。设置页和配置分享直接读 mcpDao，只看得到前者
  store: {
    findById: (id) => mcpDao.findById(id) ?? computedServers().find((row) => row.id === id),
    findEnabled: () => [...mcpDao.findEnabled(), ...computedServers()],
    findAll: () => [...mcpDao.findAll(), ...computedServers()],
    // 算出来的行不在表里，这一句什么也不更新；它们的工具每次都现算
    updateCachedTools: (id, toolsJson) => mcpDao.updateCachedTools(id, toolsJson),
    // 同上：算出来的行都是 inproc，本来也不会走到这里
    rememberTransport: (id, transport) => mcpDao.mergeMetadata(id, { transport })
  },
  createTransport,
  getExecClient: async (scope) => {
    if (scope?.sessionId) {
      const env = await resolveSessionExecEnv(scope.sessionId)
      return env.client
    }
    return await getLocalExecClient()
  },
  legacySse: true,
  logger: {
    info: (m) => log.info(m),
    warn: (m) => log.warn(m),
    error: (m) => log.error(m)
  }
})

/** 切换搜索方式或修改/删除 API 密钥后，断开内置 `web_search` 连接并清空过期工具缓存 */
export async function resetWebSearchMcp(): Promise<void> {
  await mcpService.disconnect(WEB_SEARCH_MCP_SERVER_ID).catch(() => undefined)
  try {
    mcpDao.updateCachedTools(WEB_SEARCH_MCP_SERVER_ID, '[]')
  } catch {
    /* ignore if row not seeded yet */
  }
}
