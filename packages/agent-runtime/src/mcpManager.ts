/**
 * McpManager —— 宿主无关的 MCP 客户端核心。
 *
 * 承载：连接/断开、工具发现、callTool、MCP 工具 → pi-durable 注册项（`ToolRegistration`）转换、
 * 状态跟踪、内置 server 的 {{ENV}} 模板替换。「存储」和「transport 创建」经构造参数注入：
 *  - store：server 配置读取 + cachedTools 持久化 + 记住 http server 走的 transport（桌面 mcpDao）
 *  - createTransport：按 server.type 造 transport（桌面 stdio + http + 旧版 SSE + inproc）
 *
 * **旧版 HTTP+SSE 不是一种配置类型，是握手时的回退**（见 connectClient）：`type: 'http'` 先走
 * Streamable HTTP，被回 404/405 才换旧版 SSE 再试一次，走通了记进 metadata，下次直接用。
 *
 * **惰性启动**：没有「开机连全部」这回事 —— 连接只发生在装配工具那一刻（宿主创建 Agent 时按名
 * `ensureServerByName`），以及用户在设置页手动点连接。失败也不进后台重试队列：
 * 下次用到它时原地再连一次（`ensureConnected` 对 error/disconnected 一律重开）。惰性路径带超时
 * （`LAZY_CONNECT_TIMEOUT_MS`）—— 一台挂掉的服务器不能把整次 Agent 创建拖住；手动连接不带超时，
 * 用户就在旁边看着，首次 npx 冷启动慢是可以等的。
 *
 * **工具调用也是一次「用到」**：Agent 的工具在创建那一刻就固定了，一直用到用户在 agent 芯片上
 * 销毁它为止 —— 所以一台 server 中途掉线（stdio 进程退出、HTTP 会话过期），工具闭包在下一次调用时
 * 原地重连一次，而不是一直报「没连上」直到有人重建 Agent。见 callTool。
 *
 * **注册项两种来源**：活连接上的工具（`getRegistrationsByServerName`），或一份工具声明快照
 * （`declarationsOf` → `registrationsFromDeclarations`）。后者给锁定的 agent 用：会话重开时按锁记录
 * 重建工具表，用不着先把服务器连起来 —— 第一次调用时经同一条「用到才连」的路原地连上。
 *
 * stdio transport 依赖 Node child_process，其 import 留在桌面宿主的 createTransport 里。
 */
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPError } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { SseError } from '@modelcontextprotocol/sdk/client/sse.js'
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js'
import { unsafe, type Schema } from '@earendil-works/pi-schema'
import type { ConversationId, ToolRegistration } from '@earendil-works/pi-durable'
import { catchToolErrors, toExecutionResult, toolErrorResult } from './tools/toolResult'
import type { ToolContent, ToolResult } from './tools/toolResult'
import { backstopOutputLimits, programOnly, PROGRAM_TEXT_BYTES } from './tools/outputLimits'
import { DEFAULT_MAX_BYTES, formatSize } from './fileTools/truncate'
import { toolResultResourceUri } from '@shuvix/chat-protocol/resourceUri'
import {
  parseMcpServerMetadata,
  type McpServer,
  type McpServerStatus,
  type McpToolInfo
} from '@shuvix/chat-protocol/types/mcp'
import type { McpToolDetails } from '@shuvix/chat-protocol/types/chatMessage'
import type { BuiltinMcpScope } from './builtinMcpRegistry'
import type { McpInvocationFacts } from './security/types'

/** MCP tools/list 返回的单个工具结构 */
export interface McpDiscoveredTool {
  name: string
  description?: string
  /** 行为提示（规范的 tool annotations）—— 只有内置 server 的才可信，见 McpInvocationFacts */
  annotations?: {
    readOnlyHint?: boolean
    destructiveHint?: boolean
    idempotentHint?: boolean
    openWorldHint?: boolean
  }
  inputSchema: {
    type: 'object'
    properties?: Record<string, object>
    required?: string[]
    [key: string]: unknown
  }
}

/** server 配置存取（宿主注入：桌面 mcpDao） */
export interface McpStore {
  findById(id: string): McpServer | undefined
  findEnabled(): McpServer[]
  findAll(): McpServer[]
  updateCachedTools(id: string, toolsJson: string): void
  /**
   * 记下 http server 实际走通的 transport（`metadata.transport`）：`'sse'` = 旧版 HTTP+SSE，
   * `undefined` = 清掉（回到 Streamable HTTP）。只并这一个键，metadata 里别人的键不动。
   * 可选：不实现就不记，每次连接都先试 Streamable HTTP、挨一个 404/405 再换 SSE。
   */
  rememberTransport?(id: string, transport: 'sse' | undefined): void
}

/** 造 transport 时 McpManager 额外提的要求 */
export interface McpTransportOptions {
  /**
   * 仅 `type: 'http'`：造**旧版 HTTP+SSE** transport（2024-11-05 规范）而不是 Streamable HTTP。
   * 只有声明了 `legacySse` 的宿主才会收到它。
   */
  sse?: boolean
}

/** 按需下发给 `shuvix-execd` 的外部 MCP 服务器配置（stdio / http） */
export interface ExecMcpServerSpec {
  id: string
  name: string
  transport: 'stdio' | 'http'
  command?: string
  args?: string[]
  env?: Record<string, string>
  cwd?: string
  url?: string
  headers?: Record<string, string>
}

/** `shuvix-execd` 侧 MCP 执行端口（由桌面 / iOS 宿主注入 `ExecClient`） */
export interface ExecMcpClientPort {
  mcpListTools(
    params: { server: ExecMcpServerSpec; force_refresh?: boolean; timeout_ms?: number },
    signal?: AbortSignal
  ): Promise<{ tools: McpDiscoveredTool[] }>
  mcpCallTool(
    params: {
      server: ExecMcpServerSpec
      tool_name: string
      arguments?: Record<string, unknown>
      timeout_ms?: number
      spill_uri?: string
      inline_max_bytes?: number
    },
    signal?: AbortSignal
  ): Promise<{
    content: unknown[]
    is_error: boolean
    spilled?: boolean
    total_bytes?: number
    total_lines?: number
    disk_capped?: boolean
  }>
  mcpDisconnect(params: { server_id?: string }): Promise<{ ok: boolean }>
}

export interface McpManagerOptions {
  store: McpStore
  /**
   * 按 server 造 transport（`inproc` 内置能力服务器，或未配置 `getExecClient` 时的回退）。
   *
   * `scope` 只在 `type: 'inproc'` 的内置能力服务器上有值 —— 它们按会话实例化，工厂据此把
   * server side 接到这条会话自己的实例上（见 builtinMcpRegistry）。返回值允许是 Promise：
   * 内置服务器要 await `server.connect(transport)` 才算接好。
   *
   * `opts` 只在要旧版 SSE 时才给（`{ sse: true }`），其余调用只有前两个参数。
   */
  createTransport: (
    server: McpServer,
    scope?: BuiltinMcpScope,
    opts?: McpTransportOptions
  ) => Transport | Promise<Transport>
  /**
   * 可选执行环境 MCP 后端（`shuvix-execd`）。
   * 提供后，所有外部 MCP（`stdio` 与 `http`）统一按需下发配置到对应运行环境的 `shuvix-execd`
   * 执行，`inproc` 内置服务器仍经 `createTransport` 留在宿主进程内。
   */
  getExecClient?: (scope?: BuiltinMcpScope) => Promise<ExecMcpClientPort>
  /**
   * 宿主造得出旧版 HTTP+SSE transport（createTransport 认 `{ sse: true }`）。给了，`type: 'http'`
   * 的 server 握手被回 404/405 时换旧版 SSE 再试一次（见 connectClient）；不给 = 只有 Streamable
   * HTTP，404/405 照原样报，metadata 里记着的 SSE 也不理。
   */
  legacySse?: boolean
  logger?: { info: (m: string) => void; warn: (m: string) => void; error: (m: string) => void }
}

interface McpConnection {
  client: Client
  transport: Transport
  tools: McpDiscoveredTool[]
  status: McpServerStatus
  error?: string
  /** 外部服务器经 `shuvix-execd` 执行（宿主不持有本地 Client/Transport） */
  execd?: boolean
  /** 配置行 id —— 连接键可能带会话后缀，所以身份记在连接上，不靠解析键 */
  serverId: string
  /** 配置行名（工具名前缀 `mcp__<name>__*` 取它） */
  serverName: string
  /** 建这条连接时的 transport 类型 —— HTTP 没有「断了」的信号，失败的调用要由它来判（见 callFailed） */
  kind: McpServer['type']
  /** 仅 `inproc`：这份实例归哪条会话 */
  sessionId?: string
  /** 正在这条连接上跑的 tools/call 数 —— 退役的连接等它们都落定才关（见 retire） */
  inflight: number
  /** 已退役：server 那边的会话没了，后来的调用改走新连接；最后一个在途调用落定时关掉它 */
  retired: boolean
  /**
   * annotations 可不可信。
   *
   * 判据是 **`type === 'inproc'` 且 isBuiltin** —— 不是光看 isBuiltin：那一位的含义历来是
   * 「用户不能删改这一行」，而这两件事一度不是一回事：v10 把 Tavily —— 一台 `type: 'http'`
   * 的**远程第三方 endpoint** —— 种成了 isBuiltin=1（v24 已把它降级）。只看 isBuiltin，
   * 就等于把一串从网上收到的 `readOnlyHint` 当成保证，而规范要求恰恰相反。
   * 只有跑在进程内、代码随产品发布的那一类才配，这条判据也因此挡住了「再种一台远程内置」。
   */
  trusted: boolean
}

/** 一次工具调用随 `_meta` 带给 server 的东西（见 callTool） */
export interface McpCallMeta {
  programmatic?: boolean
  /** 本次调用在 pi 那边的 toolCallId —— 经 `_meta` 带给 server（内置服务器用它给询问卡片定位） */
  toolCallId?: string
  /**
   * 发起这次调用的是哪个 agent（root = 会话 id，派生 = agent id）。
   *
   * 只给**可信**（内置）server：一份内置实例由根 agent 与它派出的 agent 共用，状态若要
   * 按调用方分开（浏览器「距上次快照几次操作」、快照差异的基线）只能靠它；第三方 server
   * 拿到它没有任何用处，也就不必知道 ShuviX 内部的 id。
   */
  callerId?: string
  /**
   * 跑这次调用的 durable tool task（会话内唯一；provider 的 toolCallId 可能重复）。
   * 同样只给可信 server —— 内置服务器的询问 / 审查归属按 (会话, taskId) 认人（裁定 Q16）。
   */
  taskId?: number
  /**
   * 发起这次调用的 durable 对话（`api.conversationId`）。同样只给可信 server，经
   * `_meta['shuvix.dev/conversationId']`：内置服务器拿它经宿主的 `agentOf` 认出调用方 agent，
   * 作安全主体（档案名 / root / spawned）与询问事件的归属。与 callerId 互不依赖 —— callerId
   * 认不出时它照带。
   */
  conversationId?: number
}

/**
 * 挂在 MCP 注册项上的元数据，供宿主的 L1 安全门构造客体。
 * 用普通属性而不是 Symbol：`wrapToolOutput` 以 `Object.create(tool)` 包装，原型链取得到。
 */
export interface McpToolMeta {
  mcpMeta: McpInvocationFacts
}

/**
 * 一个 MCP 工具的声明 —— 建注册项所需的全部数据，而且是纯 JSON：锁定 agent 时把它存进锁记录，
 * 会话重开时据此重建工具表（`registrationsFromDeclarations`），不必先连上服务器。
 */
export interface McpToolDeclaration {
  /** server 那边的工具名（不带 `mcp__<server>__` 前缀） */
  name: string
  description?: string
  inputSchema: McpDiscoveredTool['inputSchema']
  /** server 自述的行为提示，原样记下；可不可信看 `trusted`（不可信的不会进安全客体） */
  annotations?: McpDiscoveredTool['annotations']
  /** 声明时那条连接可不可信（见 McpConnection.trusted） */
  trusted: boolean
}

/** 建 MCP 注册项时宿主给的东西 */
export interface McpRegistrationOptions {
  /**
   * 这次调用来自哪个 agent：durable 对话 → 调用方 id（root = 会话 id，派生 = agent id）。
   * 每次调用按 `api.conversationId` 现问，经 `_meta['shuvix.dev/agentId']` 只带给可信 server
   * （见 McpCallMeta.callerId）。缺省或回 undefined = 不带 —— `api.taskId` / `api.conversationId`
   * 不看它，照样带给可信 server（见 McpCallMeta.conversationId）。
   */
  callerIdOf?: (conversationId: ConversationId) => string | undefined
  /**
   * 允许谁调用这组 MCP 工具（缺省 = 模型与脚本皆可；`['tools']` = 仅代码模式脚本可调，不注入模型原生工具表）
   */
  callers?: ToolRegistration['callers']
}

/** MCP 工具的 durable 注册项：工具名 `mcp__<server>__<tool>`，带安全门要的 mcpMeta */
export type McpToolRegistration = ToolRegistration<Schema> &
  McpToolMeta & {
    readonly label: string
    readonly replay: 'unsafe'
  }

/** setTimeout 能接受的最大值（约 24.8 天）：再大就会被当成 1 毫秒 */
const LONGEST_TIMEOUT_MS = 2_147_483_647

/**
 * 一次 tools/call 等多久。SDK 默认 60 秒太短，外面的服务器抬到 5 分钟 + progress 刷新计时 + 10 分钟总上限。
 *
 * 进程内的服务器不设实际上限：它们的询问卡片就停在 tools/call 里，而询问要一直等到有人回答（2026-11-02）。它们
 * 不会掉线，耗时的操作各有自己的超时，用户按停止走 signal。
 */
function callTimeouts(kind: McpServer['type']): {
  timeout: number
  maxTotalTimeout: number
  resetTimeoutOnProgress?: boolean
} {
  if (kind === 'inproc') return { timeout: LONGEST_TIMEOUT_MS, maxTotalTimeout: LONGEST_TIMEOUT_MS }
  return { timeout: 5 * 60 * 1000, resetTimeoutOnProgress: true, maxTotalTimeout: 10 * 60 * 1000 }
}

/**
 * 连接键 —— 全局服务器（stdio/http）就是 serverId；`inproc` 内置能力服务器按会话分身，
 * 键是 `serverId#sessionId`。「一个会话一份 server 实例」落到记账上就是这一行。
 */
function connKeyOf(server: McpServer, sessionId?: string): string {
  return server.type === 'inproc' ? `${server.id}#${sessionId ?? ''}` : server.id
}

/**
 * 连接键 → (serverId, sessionId)。只在连接已经不在表里、身份没处可读时用（工具闭包重连）：
 * 配置行 id 是 ShuviX 自己生成的（uuid / `builtin-mcp-*`），不含 `#`。
 */
function parseConnKey(key: string): { serverId: string; sessionId?: string } {
  const hash = key.indexOf('#')
  return hash < 0
    ? { serverId: key }
    : { serverId: key.slice(0, hash), sessionId: key.slice(hash + 1) }
}

/**
 * 一次连接尝试的结果。
 *
 * `ok:false` 且没有 `error` = 这台服务器压根不该连（名字不存在 / 已停用）—— 不是失败，
 * 调用方静默跳过；带 `error` 才是真连不上，宿主据此向会话报一条提示。
 */
export interface McpConnectResult {
  ok: boolean
  error?: string
}

/**
 * 惰性连接的超时（毫秒）。用到才连意味着这段等待直接压在用户发出的那条消息上，
 * 所以宁可短：连不上就先把 Agent 建起来（少这台的工具），而不是让人干等。
 * 工具调用发现连接掉了、原地重连时也按它封顶（见 callTool）。
 */
export const LAZY_CONNECT_TIMEOUT_MS = 5000

/**
 * transport 的可选能力：子进程 stderr 最近的一段（桌面的 stdio transport 实现它）。
 *
 * 「Connection closed」「connect timed out」本身说明不了任何事 —— server 退出前打在 stderr 上的
 * 那几行（缺依赖、端口被占、key 不对）才说明。连接失败、调用中途进程退出时拼进报错。
 */
export interface McpStderrSource {
  stderrTail(): string
}

/** 拼进报错的 stderr 至多这么多字符（取尾部：最后几行才是死因） */
export const STDERR_TAIL_CHARS = 2000

function withStderrTail(message: string, transport: Transport | undefined): string {
  const source = transport as Partial<McpStderrSource> | undefined
  const tail =
    typeof source?.stderrTail === 'function'
      ? source.stderrTail().trim().slice(-STDERR_TAIL_CHARS)
      : ''
  return tail ? `${message}\n${tail}` : message
}

/**
 * server 已经不认这个会话了（重启、重新部署、会话过期）。Streamable HTTP 规范要求此时对带着该会话
 * id 的请求回 404 —— 也就是说这次请求**没有被执行**，这是唯一一种可以把工具调用重发的失败。
 * 只认带着会话 id 发出去的请求：没有会话 id 的 404 是地址不对，不是会话没了。
 */
function isSessionExpired(conn: McpConnection, err: unknown): boolean {
  return err instanceof StreamableHTTPError && err.code === 404 && !!conn.transport?.sessionId
}

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err))

/** SDK 的 HTTP 层错误带着状态码（`code`）；别的错误（网络失败、JSON-RPC 错误）没有 */
function httpStatusOf(err: unknown): number | undefined {
  if (!(err instanceof StreamableHTTPError) && !(err instanceof SseError)) return undefined
  return typeof err.code === 'number' ? err.code : undefined
}

/**
 * 握手失败说明的是不是「这个地址不说这一种 transport」—— 是才换另一种再试。
 *
 * 先 Streamable HTTP 时只认规范向后兼容一节点名的 404/405（Claude Code、VS Code 同）。**401/403
 * 不算**：那是「要认证」，换一种 transport 再试只会让它变成一句不相干的 SSE 报错；网络错误没有
 * 状态码，也不算。记着 SSE 时再加 400：Streamable HTTP server 对不带会话 id 的 GET 常回 400（SDK
 * 自带的示例 server 就是），而旧版 SSE server 的 GET 不会这么答 —— 不认它，一台从 SSE 升级上来的
 * server 就会一直卡在记忆里，直到用户去改地址。
 */
function isWrongTransport(err: unknown, triedSse: boolean): boolean {
  const status = httpStatusOf(err)
  return status === 404 || status === 405 || (triedSse && status === 400)
}

const transportLabel = (sse: boolean): string => (sse ? 'legacy SSE' : 'Streamable HTTP')

const newClient = (): Client => new Client({ name: 'shuvix', version: '1.0.0' })

const noopLog = { info: () => {}, warn: () => {}, error: () => {} }

/**
 * 按 `JSON.stringify` 的口径深拷贝（对象属性上的 undefined 丢掉）。工具声明要存进锁记录、又要与
 * 活连接 / 调用方手里的那份互不牵连。不用 chord 的严格 copyJson：进程内的内置 server 经
 * InMemoryTransport 交来的是 JS 对象而不是解析过的 JSON，一处不严格（数组里的 undefined）
 * 不该让整台服务器的工具都装不上。
 */
function jsonCopy<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

/** JSON Schema → pi-schema（unsafe 原样透传给 LLM） */
function jsonSchemaToTypebox(schema: McpDiscoveredTool['inputSchema']): Schema {
  return unsafe<Record<string, unknown>>(schema as Schema)
}

interface McpContentBlock {
  type: string
  text?: string
  data?: string
  mimeType?: string
  uri?: string
  name?: string
  title?: string
  size?: number
  resource?: { uri?: string; mimeType?: string; text?: string; blob?: string }
}

/**
 * 单张内联图片的上限（base64 字符数）。主流 provider 里最严的是 Claude on Bedrock / Vertex：
 * 单图 base64 不得超过 5MB（直连 API 是 10MB，OpenAI / Gemini 更宽）。超过的图原样送出去，
 * 整次请求会被拒掉 —— 而工具结果进了会话树、每一轮都会重发，于是这条会话之后的每一轮都失败。
 * 所以按最严的那家卡，超了就换成一行说明，让模型知道有过这张图、以及它为什么没看到。
 */
export const MAX_INLINE_IMAGE_BASE64 = 5_000_000

/**
 * 模型收得下的图片格式。Anthropic 只收这四种，其余（svg、bmp、tiff、空 mime……）一律 400，
 * 后果与超限相同：这条会话之后每一轮都失败。`image/jpg` 这种非标准写法归一到 `image/jpeg`。
 */
const MODEL_IMAGE_TYPES = new Set(['image/jpeg', 'image/png', 'image/gif', 'image/webp'])

function modelImageType(mimeType: string | undefined): string | null {
  const m = (mimeType ?? '').trim().toLowerCase()
  const normalized = m === 'image/jpg' ? 'image/jpeg' : m
  return MODEL_IMAGE_TYPES.has(normalized) ? normalized : null
}

/** base64 解码后的字节数（扣掉结尾的 `=` 填充） */
function base64Bytes(b64: string): number {
  const padding = b64.endsWith('==') ? 2 : b64.endsWith('=') ? 1 : 0
  return Math.max(0, Math.floor((b64.length * 3) / 4) - padding)
}

/**
 * MCP 的结果 content → pi 的 content。
 *
 * 文本类块按原顺序拼成文本（相邻的合成一块），**图片原样保留为图片块** —— 旧实现把图压成
 * `[image: image/png]` 一行字，第三方 server 的截图于是从来到不了模型。模型收不下的图
 * （格式不对、太大）换成一行说明。其余几类没有对应的模型输入形态，给一行能读懂的说明：
 *  - `resource_link`：名字 + mime + uri（规范 2025-06-18 起的「指向一份资源」）
 *  - 内嵌 `resource`：文本资源给正文，二进制只报大小
 *  - `audio`：pi 没有音频块，说明它被略过了（base64 不进模型上下文）
 */
export function mcpContentToToolContent(content: unknown[]): ToolContent[] {
  const out: ToolContent[] = []
  let pending: string[] = []
  const flush = (): void => {
    if (pending.length === 0) return
    out.push({ type: 'text', text: pending.join('\n') })
    pending = []
  }
  for (const c of content) {
    const block = (c ?? {}) as McpContentBlock
    switch (block.type) {
      case 'text':
        pending.push(block.text ?? '')
        break
      case 'image': {
        const data = block.data ?? ''
        const declared = block.mimeType || 'no type'
        const mimeType = modelImageType(block.mimeType)
        if (!data) {
          pending.push(`[image omitted: ${declared}, empty]`)
        } else if (!mimeType) {
          pending.push(`[image omitted: ${declared} is not a format models accept]`)
        } else if (data.length > MAX_INLINE_IMAGE_BASE64) {
          const mb = (base64Bytes(data) / (1024 * 1024)).toFixed(1)
          pending.push(
            `[image omitted: ${mimeType}, ~${mb} MB exceeds the per-image limit models accept]`
          )
        } else {
          flush()
          out.push({ type: 'image', data, mimeType })
        }
        break
      }
      case 'audio':
        pending.push(
          `[audio: ${block.mimeType ?? 'unknown'} — not forwarded, audio is unsupported]`
        )
        break
      case 'resource_link': {
        const label = block.title || block.name || block.uri || 'resource'
        const parts = [`[resource: ${label}`]
        if (block.mimeType) parts.push(`(${block.mimeType})`)
        if (block.uri && block.uri !== label) parts.push(block.uri)
        pending.push(`${parts.join(' ')}]`)
        break
      }
      case 'resource': {
        const r = block.resource ?? {}
        if (typeof r.text === 'string') {
          pending.push(r.uri ? `[resource: ${r.uri}]\n${r.text}` : r.text)
        } else {
          const bytes = typeof r.blob === 'string' ? base64Bytes(r.blob) : 0
          const mime = r.mimeType ? `${r.mimeType}, ` : ''
          pending.push(
            `[resource: ${r.uri ?? 'embedded'} (${mime}${bytes} bytes, binary not shown)]`
          )
        }
        break
      }
      default:
        pending.push(JSON.stringify(c))
    }
  }
  flush()
  return out
}

/** 只要文本（错误路径：`[MCP Error]` 前缀后面只接文字，图片没有意义） */
function textOf(blocks: ToolContent[]): string {
  return blocks.map((b) => (b.type === 'text' ? b.text : `[image: ${b.mimeType}]`)).join('\n')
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
 * MCP 管理器 —— 管理所有 MCP Server 的连接、工具发现和调用。应用级单例，不绑定会话。
 */
export class McpManager {
  /** 连接键（见 connKeyOf）→ 连接。`inproc` 服务器每条会话一个条目 */
  private connections = new Map<string, McpConnection>()
  /** 进行中的连接（按连接键）—— 同一条连接的并发请求合流，不重复拉起进程 */
  private pending = new Map<string, Promise<McpConnectResult>>()
  /**
   * 关过的会话（closeSession）。会话删了就是删了：还攥着工具闭包的 agent 不能在一次调用里把它的
   * 内置实例重新拉起来（ssh 的 control socket、浏览器的 tab 会变成谁也关不掉的孤儿）。
   * 一条会话一个 id，整个进程寿命里也就几千个短串。
   */
  private closedSessions = new Set<string>()
  private store: McpStore
  private createTransport: McpManagerOptions['createTransport']
  private getExecClient?: McpManagerOptions['getExecClient']
  private legacySse: boolean
  private log: NonNullable<McpManagerOptions['logger']>

  constructor(opts: McpManagerOptions) {
    this.store = opts.store
    this.createTransport = opts.createTransport
    this.getExecClient = opts.getExecClient
    this.legacySse = opts.legacySse === true
    this.log = opts.logger ?? noopLog
  }

  // ─── 连接管理 ───

  /**
   * 显式连接单个 MCP Server（设置页手动连 / 重连、配置变更后）。已连上的先断开再重连。
   *
   * 并发合流：同一台服务器已有尝试在跑时，晚到者等那一次的结果 —— 惰性路径上「两条会话
   * 同时创建 Agent」是常态，重复拉起 stdio 子进程既慢又会留残。搭车的一方沿用**先发起那次**
   * 的超时：手动连接撞上在途的惰性连接时也会在 5 秒后失败，再点一次才是全新的、不设限的尝试。
   */
  async connect(
    serverId: string,
    opts?: { timeoutMs?: number; sessionId?: string }
  ): Promise<McpConnectResult> {
    const server = this.store.findById(serverId)
    if (!server) {
      this.log.warn(`connect: server ${serverId} 不存在`)
      return { ok: false }
    }
    // inproc 是按会话实例化的：没有会话就没有可用的实例，属于调用方用错了 API 而非连不上
    if (server.type === 'inproc' && !opts?.sessionId) {
      this.log.warn(`connect: 内置能力服务器 ${server.name} 需要 sessionId`)
      return { ok: false }
    }
    const key = connKeyOf(server, opts?.sessionId)
    const inflight = this.pending.get(key)
    if (inflight) return inflight
    const task = this.openConnection(server, key, opts?.sessionId, opts?.timeoutMs).finally(() => {
      this.pending.delete(key)
    })
    this.pending.set(key, task)
    return task
  }

  /**
   * 用到才连：已连上直接用，连接中就等它，**其余（没连过 / 上次失败）一律重开**。
   * 「自动重试」就是这一行 —— 重试发生在下一次用到它的时候，没有后台重试队列。
   */
  async ensureConnected(
    serverId: string,
    opts?: { timeoutMs?: number; sessionId?: string }
  ): Promise<McpConnectResult> {
    const server = this.store.findById(serverId)
    if (!server) return { ok: false }
    const key = connKeyOf(server, opts?.sessionId)
    if (this.connections.get(key)?.status === 'connected') return { ok: true }
    return this.connect(serverId, opts)
  }

  /**
   * 按名惰性连接（宿主装配 `mcp:<name>` 工具时调用）。
   * 名字不在已启用列表里 → `ok:false` 且不带 error：没这台，不是连不上。
   */
  async ensureServerByName(
    serverName: string,
    opts?: { timeoutMs?: number; sessionId?: string }
  ): Promise<McpConnectResult> {
    const server = this.store.findEnabled().find((s) => s.name === serverName)
    if (!server) return { ok: false }
    return this.ensureConnected(server.id, opts)
  }

  /**
   * 断开单个 MCP Server。
   *
   * 不带 sessionId 时断的是全局连接；`inproc` 服务器的实例挂在会话上，此时**断开它的全部会话
   * 实例** —— 设置页停用/改配置是对这台服务器整体下的判断，不该只清掉其中一条会话的分身。
   */
  async disconnect(serverId: string, sessionId?: string): Promise<void> {
    const keys =
      sessionId === undefined
        ? [...this.connections].filter(([, c]) => c.serverId === serverId).map(([k]) => k)
        : // 外部服务器的键就是 serverId（带 sessionId 调用它是无意义的，静默不动）
          [`${serverId}#${sessionId}`]
    for (const key of keys) await this.closeByKey(key)
  }

  /** 按**连接键**关闭并摘牌 —— disconnect / closeSession / disconnectAll 的唯一出口 */
  private async closeByKey(key: string): Promise<void> {
    const conn = this.connections.get(key)
    if (!conn) return
    await this.closeConnection(conn, key)
    this.connections.delete(key)
    this.log.info(`disconnected: ${key}`)
  }

  /**
   * 关掉某条会话名下的全部内置能力服务器实例（会话删除时调用 —— 不是运行时销毁：重建 Agent 时
   * 实例故意留着）。之后这条会话的工具闭包不再重连（见 closedSessions）。
   *
   * **只关 inproc**：全局服务器是跨会话共享的，一条会话结束不该影响别人。
   */
  async closeSession(sessionId: string): Promise<void> {
    this.closedSessions.add(sessionId)
    const keys = [...this.connections].filter(([, c]) => c.sessionId === sessionId).map(([k]) => k)
    if (keys.length === 0) return
    await Promise.allSettled(keys.map((key) => this.closeByKey(key)))
    this.log.info(`closeSession ${sessionId}: ${keys.length} builtin server(s) closed`)
  }

  /** 真正的连接过程（握手 + tools/list + 写 cachedTools）；失败把 error 留在状态里给设置页显示 */
  private async openConnection(
    server: McpServer,
    key: string,
    sessionId: string | undefined,
    timeoutMs?: number
  ): Promise<McpConnectResult> {
    const serverId = server.id
    if (this.connections.has(key)) await this.disconnect(serverId, sessionId)

    const conn: McpConnection = {
      client: newClient(),
      transport: null as unknown as Transport,
      tools: [],
      status: 'connecting',
      serverId,
      serverName: server.name,
      kind: server.type,
      sessionId: server.type === 'inproc' ? sessionId : undefined,
      inflight: 0,
      retired: false,
      trusted: server.type === 'inproc' && server.isBuiltin === 1
    }
    this.connections.set(key, conn)
    /** 这次尝试已经放弃了（超时、或连接期间被断开）：换 transport 再试的那一步不该再造出新的来 */
    let gaveUp = false
    const abandoned = (): boolean => gaveUp || this.connections.get(key) !== conn

    const fail = (message: string): McpConnectResult => {
      conn.status = 'error'
      conn.error = message
      return { ok: false, error: message }
    }

    // url/headers 的 {{ENV_VAR}} 模板替换（内置 + 自定义）；引用的 env 为空则跳过连接
    const { resolved, missingKey } = this.resolveTemplates(server)
    if (missingKey) {
      this.log.warn(`skip ${server.name}: env variable ${missingKey} is not set`)
      return fail(`Missing required env variable: ${missingKey}`)
    }

    // 外部服务器（stdio / http）走 shuvix-execd 按需下发配置执行：宿主不持有本地子进程或 HTTP 连接
    if (this.getExecClient && server.type !== 'inproc') {
      conn.execd = true
      const spec = this.serverToExecSpec(resolved)
      const execScope: BuiltinMcpScope | undefined = sessionId ? { sessionId } : undefined
      try {
        const execClient = await this.getExecClient(execScope)
        const listRes = await execClient.mcpListTools({
          server: spec,
          force_refresh: timeoutMs === undefined,
          ...(timeoutMs !== undefined ? { timeout_ms: timeoutMs } : {})
        })
        if (this.connections.get(key) !== conn) {
          return { ok: false }
        }
        conn.tools = listRes.tools as McpDiscoveredTool[]
        conn.status = 'connected'
        conn.error = undefined
        this.store.updateCachedTools(
          serverId,
          JSON.stringify(
            conn.tools.map((t) => ({
              name: t.name,
              description: t.description ?? '',
              inputSchema: t.inputSchema
            }))
          )
        )
        this.log.info(`connected: ${server.name} (${conn.tools.length} tools) [execd]`)
        return { ok: true }
      } catch (err: unknown) {
        const message = errorText(err)
        this.log.error(`execd connect failed: ${server.name} ${message}`)
        return fail(message)
      }
    }

    const scope: BuiltinMcpScope | undefined =
      server.type === 'inproc' && sessionId ? { sessionId } : undefined
    // 记着走旧版 SSE 的直接用它（宿主造不出 SSE 时记忆不算数）
    const sse =
      this.legacySse &&
      server.type === 'http' &&
      parseMcpServerMetadata(server.metadata).transport === 'sse'

    try {
      this.watchTransport(conn, await this.makeTransport(resolved, scope, sse), server.name)

      // 握手 + 工具发现合起来才算「连上」，超时按整段算（换 transport 再试的那一次也在里面）
      const handshake = (async () => {
        await this.connectClient(conn, resolved, scope, sse, abandoned)
        const result = await conn.client.listTools()
        conn.tools = result.tools as McpDiscoveredTool[]
      })()
      await this.withTimeout(handshake, timeoutMs)

      // 这期间可能有人把这台停用/删掉了（disconnect 摘掉条目时，本次连接可能还没造出 transport，
      // 那一下根本关不到它）。此刻自己收尾，否则 stdio 会留下一个谁也管不到的子进程。
      if (this.connections.get(key) !== conn) {
        await this.closeConnection(conn, server.name)
        this.log.info(`connect aborted: ${server.name} 已在连接期间被断开`)
        return { ok: false }
      }

      conn.status = 'connected'
      conn.error = undefined
      this.store.updateCachedTools(
        serverId,
        JSON.stringify(
          conn.tools.map((t) => ({
            name: t.name,
            description: t.description ?? '',
            inputSchema: t.inputSchema
          }))
        )
      )
      this.log.info(`connected: ${server.name} (${conn.tools.length} tools)`)
      return { ok: true }
    } catch (err: unknown) {
      // 超时时握手可能还在跑：必须收掉 transport，否则 stdio 会留下一个没人管的子进程。
      // stderr 在收尾之后再读 —— 进程临死前最后那几行往往就是死因
      gaveUp = true
      await this.closeConnection(conn, server.name)
      const message = withStderrTail(errorText(err), conn.transport ?? undefined)
      this.log.error(`connect failed: ${server.name} ${message}`)
      return fail(message)
    }
  }

  /** 造 transport：只在要旧版 SSE 时才给第三个参数（见 McpManagerOptions.createTransport） */
  private makeTransport(
    server: McpServer,
    scope: BuiltinMcpScope | undefined,
    sse: boolean
  ): Transport | Promise<Transport> {
    return sse
      ? this.createTransport(server, scope, { sse: true })
      : this.createTransport(server, scope)
  }

  /** 把 transport 挂到连接上，接好 onclose / onerror */
  private watchTransport(conn: McpConnection, transport: Transport, label: string): void {
    conn.transport = transport
    transport.onclose = () => {
      // 下一次调用会原地重连（见 callTool）；在那之前留下死因 —— stdio 进程退出前的 stderr
      conn.status = 'disconnected'
      conn.tools = []
      conn.error = withStderrTail('Connection closed', transport)
      this.log.info(`transport closed: ${label} ${conn.error}`)
    }
    // transport 报错**不等于**连接断了：stdio 进程往 stdout 打了一行不是 JSON 的日志、HTTP 的 SSE
    // 监听流没开起来，连接都还能用。真断了 stdio / inproc 会走 onclose；HTTP 没有「断了」这种
    // 信号，由失败的调用来判（见 callFailed）。握手期间的错误由握手本身的成败决定。
    // 改制前这里会把状态改成 error —— 于是一行杂音就让这台的工具在 Agent 余生里全部报「没连上」。
    transport.onerror = (err: Error) => {
      this.log.warn(`transport error: ${label} ${err.message}`)
    }
  }

  /**
   * 握手（initialize）。`type: 'http'` 的 server 答「这个地址不说这一种 transport」（见
   * isWrongTransport）时换另一种再试**一次**：先 Streamable HTTP 的换旧版 SSE，记着 SSE 的换回
   * Streamable HTTP。换过去走通了就记下来（`store.rememberTransport`），下次直接用那一种。两种都
   * 不通，报头一种的错误、后面跟着第二种的。
   *
   * 回退必须在这里、而不是在宿主造 transport 时：构造 transport 不做任何网络 I/O，「不说这种
   * transport」只会在握手时才知道 —— 宿主里曾经那条 try/catch 回退就是因此从来没走到过。
   */
  private async connectClient(
    conn: McpConnection,
    server: McpServer,
    scope: BuiltinMcpScope | undefined,
    sse: boolean,
    abandoned: () => boolean
  ): Promise<void> {
    let first: unknown
    try {
      await conn.client.connect(conn.transport)
      return
    } catch (err: unknown) {
      if (!this.legacySse || server.type !== 'http' || !isWrongTransport(err, sse) || abandoned()) {
        throw err
      }
      first = err
    }
    const next = !sse
    this.log.info(
      `${server.name}: ${transportLabel(sse)} answered HTTP ${httpStatusOf(first)}, trying ${transportLabel(next)}`
    )
    // 头一次失败时 SDK 已经关了那个 transport，它的 onclose 把状态改成了 disconnected —— 还在连
    conn.status = 'connecting'
    conn.error = undefined
    // 一个 SDK Client 只接一个 transport：两样都换新的
    await this.closeConnection(conn, server.name)
    if (abandoned()) throw first
    const transport = await this.makeTransport(server, scope, next)
    if (abandoned()) {
      // 等它的时候这次尝试被放弃了（超时 / 被断开）：收尾的那一下关不到它，这里自己关
      await transport.close().catch(() => {})
      throw first
    }
    conn.client = newClient()
    this.watchTransport(conn, transport, server.name)
    try {
      await conn.client.connect(transport)
    } catch (err: unknown) {
      const retry = next ? 'legacy SSE fallback' : 'Streamable HTTP retry'
      throw new Error(`${errorText(first)} (${retry} also failed: ${errorText(err)})`)
    }
    try {
      this.store.rememberTransport?.(server.id, next ? 'sse' : undefined)
    } catch (err: unknown) {
      // 记不下只是下次多挨一个 404/405，不该让已经连上的这次失败
      this.log.warn(`remember transport failed: ${server.name} ${errorText(err)}`)
    }
  }

  /**
   * 收掉 transport/client。先摘回调再关：onclose 会把状态改回 disconnected，
   * 顺序反了失败原因就被它抹掉了。
   */
  private async closeConnection(conn: McpConnection, label: string): Promise<void> {
    if (conn.execd) {
      if (this.getExecClient) {
        try {
          const client = await this.getExecClient(
            conn.sessionId ? { sessionId: conn.sessionId } : undefined
          )
          await client.mcpDisconnect({ server_id: conn.serverId })
        } catch {
          // best-effort disconnect on execd
        }
      }
      return
    }
    if (conn.transport) {
      conn.transport.onclose = undefined
      conn.transport.onerror = undefined
    }
    try {
      await conn.transport?.close()
      await conn.client?.close()
    } catch (err: unknown) {
      this.log.warn(
        `disconnect error: ${label} ${err instanceof Error ? err.message : String(err)}`
      )
    }
  }

  /** 超时包装（不传时长即不设限：手动连接等得起）。原任务的收尾在调用方的 catch 里 */
  private async withTimeout<T>(task: Promise<T>, timeoutMs?: number): Promise<T> {
    if (!timeoutMs) return task
    // 超时返回之后原任务可能才失败 —— 先标记已处理，免得冒成未捕获拒绝
    task.catch(() => {})
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      return await Promise.race([
        task,
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error(`connect timed out after ${timeoutMs}ms`)),
            timeoutMs
          )
        })
      ])
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  /** 关闭所有连接 */
  async disconnectAll(): Promise<void> {
    // 走**连接键**，不是 serverId：inproc 的键带会话后缀，交给 disconnect(serverId) 谁也匹配不上
    const keys = [...this.connections.keys()]
    await Promise.allSettled(keys.map((key) => this.closeByKey(key)))
    this.log.info(`disconnectAll: ${keys.length} connection(s) closed`)
  }

  // ─── 状态查询 ───

  /**
   * 某台服务器的连接状态。`inproc` 不带 sessionId 时给**聚合值**：任一会话连着就算 connected ——
   * 设置页问的是「这台能力在用吗」，而不是某条会话的分身。
   */
  getStatus(serverId: string, sessionId?: string): McpServerStatus {
    // 裸键优先：外部服务器（stdio/http）的连接键就是 serverId，跟会话无关。
    // 调用方（agentHost）对所有服务器一律传 sessionId，这里必须自己认出这一点。
    const direct = this.connections.get(serverId)
    if (direct) return direct.status
    if (sessionId !== undefined) {
      return this.connections.get(`${serverId}#${sessionId}`)?.status ?? 'disconnected'
    }
    let fallback: McpServerStatus = 'disconnected'
    for (const conn of this.connections.values()) {
      if (conn.serverId !== serverId) continue
      if (conn.status === 'connected') return 'connected'
      if (conn.status === 'connecting') fallback = 'connecting'
      else if (conn.status === 'error' && fallback !== 'connecting') fallback = 'error'
    }
    return fallback
  }

  getError(serverId: string, sessionId?: string): string | undefined {
    const direct = this.connections.get(serverId)
    if (direct) return direct.error
    if (sessionId !== undefined) return this.connections.get(`${serverId}#${sessionId}`)?.error
    for (const conn of this.connections.values()) {
      if (conn.serverId === serverId && conn.error) return conn.error
    }
    return undefined
  }

  /** 按 server 名读连接状态（名字不存在也算 disconnected）—— 宿主据此决定要不要报「正在连接」 */
  statusByName(serverName: string, sessionId?: string): McpServerStatus {
    const server = this.store.findAll().find((s) => s.name === serverName)
    return server ? this.getStatus(server.id, sessionId) : 'disconnected'
  }

  /** 某个 server 的工具信息（从 DB cachedTools 读 + 附加运行时状态） */
  getServerToolInfos(serverId: string): McpToolInfo[] {
    const server = this.store.findById(serverId)
    if (!server) return []
    const status = this.getStatus(serverId)
    let tools: McpDiscoveredTool[]
    try {
      tools = JSON.parse(server.cachedTools || '[]') as McpDiscoveredTool[]
    } catch {
      tools = []
    }
    return tools.map((t) => ({
      name: `mcp__${server.name}__${t.name}`,
      label: t.description || t.name,
      description: t.description ?? '',
      group: server.name,
      serverId: server.id,
      serverStatus: status
    }))
  }

  /** 所有 Server 的服务器级信息（每个 server 一条，含离线/禁用） */
  getAllToolInfos(): McpToolInfo[] {
    return this.store.findAll().map((s) => {
      const status = this.getStatus(s.id)
      let toolCount = 0
      try {
        toolCount = JSON.parse(s.cachedTools || '[]').length
      } catch {
        /* ignore */
      }
      return {
        name: `mcp:${s.name}`,
        label: s.name,
        description: `${toolCount} tool(s)`,
        group: `mcp:${s.name}`,
        serverId: s.id,
        serverStatus: status,
        isBuiltin: !!s.isBuiltin
      }
    })
  }

  // ─── 工具调用 ───

  /**
   * 调用某 server 的工具。
   *
   * `signal` 必须一路透传给 SDK：它会向 server 发 `notifications/cancelled` 并**立即**
   * reject 这次请求。不传的话中止只能等 timeout —— 而 pi 的 `harness.abort()` 会
   * `waitForIdle()` 等工具 promise 落定，于是「中止」按钮要卡到 5～10 分钟后才生效。
   *
   * **掉线了就在这里重连一次**（见 usableConnection）：Agent 的工具在创建时就固定了，要等用户在
   * agent 芯片上销毁它才会重建，所以「等下次创建 Agent 再连」等于让这台的工具在余下的整段对话里
   * 一直报错。重连只发生在**请求发出之前**；请求发出去之后失败（进程中途退出、网络断开、超时）
   * 一律不重发 —— 工具调用有副作用，server 可能已经执行了。唯一的例外是 HTTP 的 404 会话过期：
   * 按规范那次请求没有被执行，换一个新会话重发一次（见 isSessionExpired）。
   */
  async callTool(
    connKey: string,
    toolName: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
    meta?: McpCallMeta
  ): Promise<{ content: unknown[]; isError?: boolean }> {
    return this.callToolOn({ key: connKey }, toolName, args, signal, meta)
  }

  /**
   * callTool 的本体。`target.name` 是工具闭包建起来时记下的 server 名 —— 设置页删掉一台 server 时
   * 连接与配置行都没了，报错里只剩它还叫得出名字。
   */
  private async callToolOn(
    target: { key: string; name?: string; sessionId?: string },
    toolName: string,
    args: Record<string, unknown>,
    signal: AbortSignal | undefined,
    meta: McpCallMeta | undefined
  ): Promise<{ content: unknown[]; isError?: boolean }> {
    const connKey = target.key
    if (this.getExecClient) {
      const { serverId, sessionId: keySessionId } = parseConnKey(connKey)
      const server = this.store.findById(serverId)
      if (server && server.type !== 'inproc') {
        if (server.isEnabled !== 1) {
          throw new Error(`MCP server "${server.name}" is not connected`)
        }
        if (signal?.aborted) throw new Error('Aborted')
        const { resolved, missingKey } = this.resolveTemplates(server)
        if (missingKey) {
          throw new Error(`Missing required env variable: ${missingKey}`)
        }
        const effectiveSessionId = target.sessionId ?? keySessionId
        const execClient = await this.getExecClient(
          effectiveSessionId ? { sessionId: effectiveSessionId } : undefined
        )
        const spec = this.serverToExecSpec(resolved)
        const safeSid =
          effectiveSessionId &&
          effectiveSessionId.length <= 128 &&
          effectiveSessionId !== '.' &&
          effectiveSessionId !== '..' &&
          !effectiveSessionId.includes('/') &&
          !effectiveSessionId.includes('\\') &&
          !effectiveSessionId.includes('..') &&
          !effectiveSessionId.includes('\0')
            ? effectiveSessionId
            : null
        const fileName = `${
          (meta?.toolCallId || `mcp-${Date.now()}`).replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 128) ||
          'mcp-call'
        }.txt`
        const spillUri = safeSid ? toolResultResourceUri(fileName, safeSid) : undefined
        const res = await execClient.mcpCallTool(
          {
            server: spec,
            tool_name: toolName,
            arguments: args,
            timeout_ms: 5 * 60 * 1000,
            ...(spillUri
              ? {
                  spill_uri: spillUri,
                  inline_max_bytes: meta?.programmatic ? PROGRAM_TEXT_BYTES : DEFAULT_MAX_BYTES
                }
              : {})
          },
          signal
        )
        if (res.spilled && spillUri) {
          const logicalUri = toolResultResourceUri(fileName)
          if (meta?.programmatic)
            return {
              isError: true,
              content: [
                {
                  type: 'text',
                  text: `Output exceeds the inline limit. Filter or page the result. Full output: ${logicalUri}`
                }
              ]
            }
          const banner =
            `[Output truncated: ${res.total_lines ?? 0} lines / ${formatSize(res.total_bytes ?? 0)}]\n` +
            `[Full output saved to: ${logicalUri}]\n` +
            `[IMPORTANT: Use the Read or Grep tool to inspect the full output]`
          const content = [...res.content]
          const firstTextIdx = content.findIndex(
            (item) =>
              typeof item === 'object' &&
              item !== null &&
              (item as { type?: unknown }).type === 'text' &&
              typeof (item as { text?: unknown }).text === 'string'
          )
          if (firstTextIdx >= 0) {
            const first = content[firstTextIdx] as { type: 'text'; text: string }
            content[firstTextIdx] = {
              ...first,
              text: first.text ? `${banner}\n\n${first.text}` : banner
            }
          } else {
            content.unshift({ type: 'text', text: banner })
          }
          return { content, isError: res.is_error }
        }
        return { content: res.content, isError: res.is_error }
      }
    }
    const conn = await this.usableConnection(target, signal)
    try {
      return await this.sendToolCall(conn, toolName, args, signal, meta)
    } catch (err: unknown) {
      if (signal?.aborted || !isSessionExpired(conn, err)) {
        throw this.callFailed(connKey, conn, err, signal)
      }
      this.log.info(`session expired: ${conn.serverName}, retrying once on a new session`)
      this.retire(connKey, conn)
    }
    const fresh = await this.usableConnection(target, signal)
    try {
      return await this.sendToolCall(fresh, toolName, args, signal, meta)
    } catch (err: unknown) {
      throw this.callFailed(connKey, fresh, err, signal)
    }
  }

  /**
   * 拿到一条能发请求的连接：连着就直接用；连接中就等它；断了（disconnected / error / 被摘掉了）
   * 就经 `ensureConnected` 原地重连**一次** —— 与「下次创建 Agent 时重连」走的是同一条路，所以
   * 并发合流、在途时被断开、写 cachedTools 这些都不必再写一遍。
   *
   * 不该再有这条连接的不重连：配置行删了、停用了，或（inproc）它的会话已经关了。
   *
   * 等待按 `LAZY_CONNECT_TIMEOUT_MS` 封顶、随 `signal` 立刻结束 —— 这段等待压在一次工具调用上，
   * 而搭上的可能是设置页那次不设限的手动连接。只是**这次等待**结束：那次连接尝试照常跑完
   * （它可能是几条调用共用的；它有自己的超时与收尾），连上了就留给下一次用。
   */
  private async usableConnection(
    target: { key: string; name?: string },
    signal?: AbortSignal
  ): Promise<McpConnection> {
    const connKey = target.key
    const current = this.connections.get(connKey)
    if (current?.status === 'connected') return current
    const { serverId, sessionId } = parseConnKey(connKey)
    const server = this.store.findById(serverId)
    // 报 server 名而不是连接键：`builtin-mcp-browser#<sessionId>` 是记账用的，对模型和用户都没有意义
    const name = current?.serverName ?? server?.name ?? target.name ?? serverId
    // 重连失败的原因跟在后面（可能是多行：stdio 进程临死前的 stderr）
    const notConnected = (reconnectError?: string): Error =>
      new Error(
        `MCP server "${name}" is not connected` +
          (reconnectError ? ` (reconnect failed): ${reconnectError}` : '')
      )

    if (!server || server.isEnabled !== 1) throw notConnected()
    if (server.type === 'inproc' && (!sessionId || this.closedSessions.has(sessionId))) {
      throw notConnected()
    }
    if (signal?.aborted) throw new Error('Aborted')
    // 断掉的那条先退役，而不是让 openConnection 当场关掉它：HTTP 上被标成 error 的那条只是某一次
    // 请求失败了，同一条连接上可能还有别的调用在途 —— 立刻关会把它们一并掐断
    if (current && current.status !== 'connecting') this.retire(connKey, current)

    const attempt = this.ensureConnected(serverId, {
      timeoutMs: LAZY_CONNECT_TIMEOUT_MS,
      sessionId
    })
    let result: McpConnectResult
    try {
      result = await this.boundedWait(attempt, signal)
    } catch (err: unknown) {
      if (signal?.aborted) throw err
      // 等待超时时那次尝试还没收尾（它自己的超时随后才到）—— 此刻的 stderr 就是能拿到的全部线索
      throw notConnected(withStderrTail(errorText(err), this.connections.get(connKey)?.transport))
    }
    const conn = this.connections.get(connKey)
    if (!result.ok || conn?.status !== 'connected') throw notConnected(result.error)
    if (current?.status !== 'connecting') this.log.info(`reconnected on tool call: ${name}`)
    return conn
  }

  /** 等一个 promise，但最多等 `LAZY_CONNECT_TIMEOUT_MS`，且 `signal` 一中止就不等了 */
  private boundedWait<T>(task: Promise<T>, signal?: AbortSignal): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const onAbort = (): void => finish(() => reject(new Error('Aborted')))
      const timer = setTimeout(
        () => finish(() => reject(new Error(`timed out after ${LAZY_CONNECT_TIMEOUT_MS}ms`))),
        LAZY_CONNECT_TIMEOUT_MS
      )
      function finish(settle: () => void): void {
        clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
        settle()
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      task.then(
        (value) => finish(() => resolve(value)),
        (err: unknown) => finish(() => reject(err))
      )
    })
  }

  /** 真正发出一次 tools/call；在途计数供退役的连接判断何时能关 */
  private async sendToolCall(
    conn: McpConnection,
    toolName: string,
    args: Record<string, unknown>,
    signal: AbortSignal | undefined,
    meta: McpCallMeta | undefined
  ): Promise<{ content: unknown[]; isError?: boolean }> {
    const _meta: Record<string, string | number> = {}
    if (meta?.toolCallId) _meta['shuvix.dev/toolCallId'] = meta.toolCallId
    if (meta?.programmatic && conn.trusted) _meta['shuvix.dev/programmatic'] = '1'
    if (meta?.callerId && conn.trusted) _meta['shuvix.dev/agentId'] = meta.callerId
    if (meta?.taskId !== undefined && conn.trusted) _meta['shuvix.dev/taskId'] = meta.taskId
    if (meta?.conversationId !== undefined && conn.trusted) {
      _meta['shuvix.dev/conversationId'] = meta.conversationId
    }
    conn.inflight++
    try {
      const result = await conn.client.callTool(
        {
          name: toolName,
          arguments: args,
          // 规范允许在 `_meta` 里带实现自有的数据（键要带前缀）。内置能力服务器要挂询问，
          // 而询问的路由键按约定就是 toolCallId —— 让它的 ask 卡和别的工具一样对得上调用。
          // 一个键都没有时整个缺席，而不是一个空对象
          _meta: Object.keys(_meta).length > 0 ? _meta : undefined
        },
        undefined,
        { ...callTimeouts(conn.kind), signal }
      )
      const isError = 'isError' in result ? (result.isError as boolean | undefined) : undefined
      return { content: result.content as unknown[], isError }
    } finally {
      conn.inflight--
      if (conn.retired && conn.inflight === 0) void this.closeConnection(conn, conn.serverName)
    }
  }

  /**
   * 一次调用失败之后：记账，再给出要抛的错误。**不重发**。
   *
   *  - HTTP 没有「连接断了」这种信号，失败的请求是唯一的证据（server 挂了、重启后回 400 而不是
   *    规范要求的 404……）：**传输层**的失败 —— 非 2xx 的应答（StreamableHTTPError）、fetch 本身失败
   *    （TypeError）—— 把连接标成 error，下一次调用经 usableConnection 换一个新会话。其余的都不算：
   *    server 作答的 JSON-RPC 错误、格式不对的结果说明连接是好的；SDK 自己的请求超时说明的是那个
   *    工具慢，不是连接坏了（server 真挂了 fetch 会立刻失败）。
   *  - 连接在这次调用中途断了（stdio 进程退出）：拼上 stderr 的尾巴 —— 那才是死因。
   */
  private callFailed(
    key: string,
    conn: McpConnection,
    err: unknown,
    signal: AbortSignal | undefined
  ): unknown {
    if (signal?.aborted) return err
    if (
      conn.kind === 'http' &&
      (err instanceof StreamableHTTPError || err instanceof TypeError) &&
      conn.status === 'connected' &&
      this.connections.get(key) === conn
    ) {
      conn.status = 'error'
      conn.error = errorText(err)
      this.log.warn(`call failed on ${conn.serverName}, next call reconnects: ${conn.error}`)
    }
    if (conn.status === 'connected') return err
    const message = withStderrTail(errorText(err), conn.transport)
    return message === errorText(err) ? err : new Error(message)
  }

  /**
   * 这台服务器的全部连接退役（配置行还在，但它声明的工具变了或行刚没了）：后来的调用新开一条、重新列工具，在途的调用
   * 跑完才关。`disconnect` 会当场掐断它们 —— 一个已经提交的写操作会报「连接已关」，别的会话等着的询问卡片会被取消。
   */
  retireServer(serverId: string): void {
    for (const [key, conn] of [...this.connections]) {
      if (conn.serverId === serverId) this.retire(key, conn)
    }
  }

  /**
   * 让一条连接退役：从表里摘下（后来的调用于是新开一条），但**不立刻关** —— 关它会让同一条连接上
   * 别的在途调用以「连接已关」失败：会话过期时它们本会同样收到 404、同样换新会话重发一次；
   * 一次请求失败而被标成 error 时，它们多半还在正常跑。最后一个在途调用落定时再关（见 sendToolCall）。
   */
  private retire(key: string, conn: McpConnection): void {
    if (this.connections.get(key) === conn) this.connections.delete(key)
    if (conn.retired) return
    conn.retired = true
    conn.status = 'disconnected'
    if (conn.inflight === 0) void this.closeConnection(conn, conn.serverName)
  }

  // ─── 注册项：MCP → durable ToolRegistration ───

  /**
   * 一个 MCP 工具 → durable 注册项。
   *
   * `route` 每次调用现给连接键（undefined = 这台服务器已经不在配置里了）：活连接上建的注册项
   * 钉死那条连接的键（服务器被删掉后报错里还叫得出名字），按声明快照建的每次按名现找。
   * 两者都经 callToolOn 调 —— 掉线了原地重连一次，见 usableConnection。
   *
   * - **`replay: 'unsafe'`**：MCP 工具有副作用、server 可能已经执行了，中断的调用不重跑。
   * - **失败交回 `isError` 结果，不抛**（裁定 Q12）：server 自己报的 isError（被拒的询问、找不到的
   *   文件……）与协议层的失败（连不上、进程退出、超时）都给 `[MCP Error] …` —— 与旧版抛出的那段文字
   *   相同，界面照样标红、不并进已完成的步骤组。远端命令非零退出之类的「正常结果」不在其中。
   * - **取消照旧抛**（context 已 abort）：durable 的中止语义靠这一抛。
   * - `_meta` 带 toolCallId（= `api.callId`）；调用方 id（`callerIdOf(api.conversationId)`）、
   *   durable taskId 与 conversationId 只带给可信 server（见 sendToolCall）。
   */
  private mcpToolToRegistration(
    route: () => string | undefined,
    serverName: string,
    decl: McpToolDeclaration,
    opts: McpRegistrationOptions | undefined,
    sessionId?: string
  ): McpToolRegistration {
    const a = decl.annotations
    const trusted = decl.trusted
    const toolName = `mcp__${serverName}__${decl.name}`
    return {
      // 不可信 server 的 annotations **一条都不落**：策略于是只能写成 fail-safe 的
      // `has(object.mcpServer) && !(object.mcpTrusted && object.readOnly)`，
      // 而不会把第三方的自述当成保证
      mcpMeta: {
        server: serverName,
        tool: decl.name,
        trusted,
        readOnly: trusted ? a?.readOnlyHint : undefined,
        destructive: trusted ? a?.destructiveHint : undefined,
        idempotent: trusted ? a?.idempotentHint : undefined,
        openWorld: trusted ? a?.openWorldHint : undefined
      },
      name: toolName,
      label: decl.description || decl.name,
      description: decl.description ?? '',
      parameters: jsonSchemaToTypebox(decl.inputSchema),
      ...(opts?.callers === undefined ? {} : { callers: opts.callers }),
      replay: 'unsafe',
      outputLimits: backstopOutputLimits({}),
      execute: (args, api, context) =>
        catchToolErrors(context, async () => {
          const signal = context.abortSignal
          let result: Awaited<ReturnType<McpManager['callTool']>>
          try {
            const key = route()
            if (key === undefined) throw new Error(`MCP server "${serverName}" is not connected`)
            result = await this.callToolOn(
              { key, name: serverName, sessionId },
              decl.name,
              args as Record<string, unknown>,
              signal,
              {
                ...(programOnly(opts?.callers) ? { programmatic: true } : {}),
                toolCallId: api.callId,
                callerId: opts?.callerIdOf?.(api.conversationId),
                taskId: api.taskId,
                conversationId: api.conversationId
              }
            )
          } catch (err: unknown) {
            // 中止时 SDK 抛的是 McpError(RequestTimeout, 'AbortError: ...')，文案会误导人 ——
            // 统一按其它工具的约定报成 Aborted（这一抛由 catchToolErrors 原样放行：取消）
            if (signal?.aborted) throw new Error('[MCP] Aborted')
            return toolErrorResult(`[MCP Error] ${errorText(err)}`)
          }
          const blocks = mcpContentToToolContent(result.content)
          if (result.isError) {
            return toolErrorResult(`[MCP Error] ${textOf(blocks) || '(no details)'}`)
          }
          const ok: ToolResult<McpToolDetails> = {
            // 空结果也给一个文本块：工具结果的 content 不接受空数组的语义（宿主包装层再兜底成 "(no output)"）
            content: blocks.length > 0 ? blocks : [{ type: 'text', text: '' }],
            details: { type: 'mcp', server: serverName, tool: decl.name }
          }
          return toExecutionResult(ok, toolName)
        })
    }
  }

  /** 发现的工具 → 声明（深拷贝成纯 JSON：快照不与活连接共享对象） */
  private declarationOf(tool: McpDiscoveredTool, trusted: boolean): McpToolDeclaration {
    return jsonCopy<McpToolDeclaration>({
      name: tool.name,
      description: tool.description,
      inputSchema: tool.inputSchema,
      annotations: tool.annotations,
      trusted
    })
  }

  /**
   * 某条连接（连接键）的所有工具转 durable 注册项。没连上 = 空表。
   * 选项见 McpRegistrationOptions（调用方身份按每次调用的对话现问）。
   */
  serverToRegistrations(
    connKey: string,
    opts?: McpRegistrationOptions,
    sessionId?: string
  ): McpToolRegistration[] {
    const conn = this.connections.get(connKey)
    if (!conn || conn.status !== 'connected') return []
    return conn.tools.map((t) =>
      this.mcpToolToRegistration(
        () => connKey,
        conn.serverName,
        this.declarationOf(t, conn.trusted),
        opts,
        sessionId ?? conn.sessionId
      )
    )
  }

  /**
   * 按服务器名找这条会话能用的那条活连接的键（没连上 = undefined）。
   *
   * `inproc` 的实例按会话分身，所以必须连 sessionId 一起匹配 —— 否则 A 会话会拿到
   * B 会话那份实例的工具，跨会话操作彼此的资源。
   */
  private liveKeyByName(serverName: string, sessionId?: string): string | undefined {
    for (const [key, conn] of this.connections) {
      if (conn.status !== 'connected') continue
      if (conn.serverName !== serverName) continue
      if (conn.sessionId !== undefined && conn.sessionId !== sessionId) continue
      return key
    }
    return undefined
  }

  /**
   * 已启用 Server 名（`mcp:<name>`）—— 可用性看配置，不看连接状态。
   *
   * 惰性启动下「还没连」是常态而不是不可用：按连接状态过滤会把用户勾好的服务器在创建
   * Agent 的前一刻抹掉，而它恰恰要在下一步才被连起来。
   */
  getEnabledToolNames(): string[] {
    return this.store.findEnabled().map((s) => `mcp:${s.name}`)
  }

  /** 配置里启用、而且配齐了的服务器（url / headers 引用的 env 都有值）：缺 key 的连不上，不该拿去请用户批准 */
  configuredServers(): McpServer[] {
    return this.store.findEnabled().filter((server) => !this.resolveTemplates(server).missingKey)
  }

  /**
   * 按服务器名取这条会话能用的全部注册项（宿主按服务器级注入）。没连上 = 空表（宿主先经
   * `ensureServerByName` 连起来）。`inproc` 按会话匹配，见 liveKeyByName。
   */
  getRegistrationsByServerName(
    serverName: string,
    sessionId?: string,
    opts?: McpRegistrationOptions
  ): McpToolRegistration[] {
    const key = this.liveKeyByName(serverName, sessionId)
    return key === undefined ? [] : this.serverToRegistrations(key, opts, sessionId)
  }

  /**
   * 这条会话眼下能用的那台服务器的工具声明（纯 JSON 快照，与 getRegistrationsByServerName 同一组
   * 工具、同一个顺序）。没连上 = 空表。锁定 agent 时存进锁记录，重开时交给
   * `registrationsFromDeclarations`。
   */
  declarationsOf(serverName: string, sessionId?: string): McpToolDeclaration[] {
    const key = this.liveKeyByName(serverName, sessionId)
    const conn = key === undefined ? undefined : this.connections.get(key)
    if (!conn) return []
    return conn.tools.map((t) => this.declarationOf(t, conn.trusted))
  }

  /**
   * 按一份声明快照建注册项 —— **不要求连着**，也不去连：每次调用按服务器名现找配置行、算出这条
   * 会话的连接键，经 callToolOn 调（没连上就原地连一次，与活连接上的工具同一条路）。
   * 配置行删了 / 停用了 / 会话已关，调用就以「没连上」失败（`[MCP Error] …`）。
   *
   * 安全客体（mcpMeta）按快照里的 `trusted` / `annotations` 给；`_meta` 带不带调用方 id、taskId 与
   * conversationId 仍看实际连上的那条连接可不可信。
   */
  registrationsFromDeclarations(
    serverName: string,
    sessionId: string | undefined,
    declarations: readonly McpToolDeclaration[],
    opts?: McpRegistrationOptions
  ): McpToolRegistration[] {
    const route = (): string | undefined => {
      const server = this.store.findAll().find((s) => s.name === serverName)
      return server ? connKeyOf(server, sessionId) : undefined
    }
    return declarations.map((decl) =>
      this.mcpToolToRegistration(
        route,
        serverName,
        jsonCopy<McpToolDeclaration>(decl),
        opts,
        sessionId
      )
    )
  }

  // ─── 内部 ───

  private serverToExecSpec(server: McpServer): ExecMcpServerSpec {
    let args: string[] = []
    try {
      const parsed: unknown = JSON.parse(server.args || '[]')
      if (Array.isArray(parsed)) args = parsed.map((v) => String(v))
    } catch {
      args = []
    }
    const env = parseJsonObject(server.env)
    const headers = parseJsonObject(server.headers)
    const cwd = parseMcpServerMetadata(server.metadata).cwd
    return {
      id: server.id,
      name: server.name,
      transport: server.type === 'stdio' ? 'stdio' : 'http',
      ...(server.command ? { command: server.command } : {}),
      ...(args.length > 0 ? { args } : {}),
      ...(Object.keys(env).length > 0 ? { env } : {}),
      ...(typeof cwd === 'string' && cwd.trim() ? { cwd: cwd.trim() } : {}),
      ...(server.url ? { url: server.url } : {}),
      ...(Object.keys(headers).length > 0 ? { headers } : {})
    }
  }

  /** url/headers 做 {{ENV_VAR}} 模板替换（内置 + 自定义都支持，值取自 server.env）；
   *  含 {{VAR}} 但引用的 env 为空 → 回传 missingKey，调用方跳过连接并提示。
   *  无模板的 URL（不含 {{}}）原样返回，行为不变。 */
  private resolveTemplates(server: McpServer): { resolved: McpServer; missingKey?: string } {
    if (!server.url.includes('{{') && !server.headers.includes('{{')) {
      return { resolved: server }
    }
    const env = parseJsonObject(server.env)
    let missingKey: string | undefined
    const substitute = (s: string): string =>
      s.replace(/\{\{(\w+)\}\}/g, (_, key: string) => {
        const val = env[key]
        if (!val) {
          if (!missingKey) missingKey = key
          return ''
        }
        return val
      })
    const url = substitute(server.url)
    const headers = substitute(server.headers)
    if (missingKey) return { resolved: server, missingKey }
    return { resolved: { ...server, url, headers } }
  }
}
