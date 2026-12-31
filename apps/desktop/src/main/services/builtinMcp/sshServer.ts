/**
 * 内置能力服务器 `ssh` —— 进程内 MCP server，按会话实例化。
 *
 * **凭据不归 ShuviX 管**：连接信息全部来自用户自己的 `~/.ssh/config`，工具只接受其中的
 * **host 别名**。于是 known_hosts 校验、ProxyJump、IdentityAgent（1Password / YubiKey）
 * 这些都是白拿的，而 ShuviX 不持有任何 SSH 秘密。
 *
 * 用**低层 `Server`** 而不是 `McpServer`：后者的 `registerTool` 要 zod shape，而 zod 只是
 * MCP SDK 的传递依赖，直接用等于凭空多一个未声明的依赖；低层接口收纯 JSON Schema，
 * 也正好和客户端侧已有的 `jsonSchemaToTypebox` 路径对齐。
 *
 * 本轮只有只读的 `list-hosts`（exec / 文件传输在后续里程碑接入安全模块后再加）。
 */
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import {
  ListToolsRequestSchema,
  CallToolRequestSchema,
  type CallToolResult
} from '@modelcontextprotocol/sdk/types.js'
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js'
import {
  DEFAULT_MAX_BYTES,
  PROGRAM_TEXT_BYTES,
  builtinCallOwnerOf,
  formatSize,
  resolveSshHopChain,
  toExecSshHops,
  validateSshHopCredentials,
  type BuiltinMcpFactory,
  type CallOwner,
  type ExecSshClientPort
} from '@shuvix/agent-runtime'
import { toolResultResourceUri } from '@shuvix/chat-protocol/resourceUri'
import type { SshCredentialRecord, SshCredentialSafeRecord } from '@shuvix/app-storage'
import { listSshHosts, defaultSshConfigPath, type SshHostEntry } from './sshConfig'
import {
  sshExec,
  sshCopy,
  sshSync,
  sshDisconnect,
  sshConnectedAliases,
  sshSessionHasSockets,
  sshCloseSession,
  classifySshFailure,
  rsyncAvailable,
  unsafeRemotePathReason,
  CONTROL_PERSIST_MS,
  type TransferDirection
} from './sshControl'
import {
  hostMode,
  runRemoteCommand,
  runningRemoteBackgroundCount,
  formatRemoteStartReceipt,
  MAX_REMOTE_BACKGROUND_PER_SESSION
} from './sshRemoteTasks'
import type { RuntimeStatus } from '@shuvix/chat-protocol/events'
import { getDesktopSecurityContext, resolveProjectConfig, TOOL_ABORTED } from '../toolContext'
import { isAbsolute, posix as posixPath, resolve as resolvePath } from 'path'
import { sanitizeBinaryOutput, collapseProgressOutput } from '../../utils/toolUtils/shell'
import { spillFileName } from '../../utils/toolUtils/processToolOutput'
import { isSafeSessionId } from '../../utils/paths'
import type { DesktopBuiltinMcpScope } from './types'
import { createLogger } from '../../logger'

const log = createLogger('mcp:ssh')

/** 一次列举最多回多少台 —— 配置里几百个别名时不该把上下文全占了 */
const MAX_LISTED_HOSTS = 200
/** exec 默认超时（秒） */
const DEFAULT_TIMEOUT_SEC = 120
/** exec 超时上限（秒，1 小时） */
const MAX_TIMEOUT_SEC = 3600

const EXEC_TOOL = {
  name: 'exec',
  title: 'Run a command over SSH',
  description:
    "Run a shell command on a remote machine. `host` must be one of the aliases returned by list-hosts — there is no way to give a hostname, user, port or credential here, because ssh resolves all of that from the user's own config. The connection is multiplexed and reused, so several hosts can be worked with in parallel simply by varying `host`. Every command asks the user for confirmation before it runs. On most Unix hosts the command runs detached from the connection: if the network drops, it keeps running there and ShuviX reconnects to collect its result, so do not run it again.",
  inputSchema: {
    type: 'object' as const,
    properties: {
      host: { type: 'string', description: 'A host alias from list-hosts.' },
      command: { type: 'string', description: 'The shell command to run on the remote machine.' },
      description: {
        type: 'string',
        description: 'One short line on what this command does and why. Shown to the user.'
      },
      timeout: {
        type: 'integer',
        description: `Timeout in seconds (default ${DEFAULT_TIMEOUT_SEC}, max ${MAX_TIMEOUT_SEC}). Ignored with run_in_background.`
      },
      run_in_background: {
        type: 'boolean',
        description:
          'Run the command as a background task bound to this session: it keeps running on the remote machine after this call returns, with no timeout, and you are notified when it ends. Use for long builds, jobs and servers. Returns a task id and a local file path right away; the remote output is copied into that file as it arrives, so read it with the read tool (no approval needed) to check progress. Stop the task with `shuvix task stop <task id>`. Write the command as you would in the foreground — do NOT append `&`, use nohup or redirect the output yourself. There is no stdin, and forwarded SSH agent keys or X11 do not reach a background task.'
      }
    },
    required: ['host', 'command', 'description'],
    additionalProperties: false
  },
  annotations: {
    title: 'Run a command over SSH',
    readOnlyHint: false,
    // 远端命令能做任何事 —— 这条提示是给策略用的，别因为「多数命令只是看看」就调软
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: true
  }
}

/** 传输类工具共用的参数形状 */
const transferSchema = (localDesc: string, remoteDesc: string): Record<string, unknown> => ({
  type: 'object' as const,
  properties: {
    host: { type: 'string', description: 'A host alias from list-hosts.' },
    localPath: { type: 'string', description: localDesc },
    remotePath: { type: 'string', description: remoteDesc },
    timeout: {
      type: 'integer',
      description: `Timeout in seconds (default ${DEFAULT_TIMEOUT_SEC}, max ${MAX_TIMEOUT_SEC}).`
    }
  },
  required: ['host', 'localPath', 'remotePath'],
  additionalProperties: false
})

const UPLOAD_TOOL = {
  name: 'upload',
  title: 'Copy a file to a remote machine',
  description:
    "Copy one local file to a remote machine over the same reused connection. `host` must be an alias from list-hosts. The local path is checked against this session's file-access policies exactly as a local read would be.",
  inputSchema: transferSchema(
    'Local file to send. Relative paths resolve against the session working directory.',
    'Destination path on the remote machine.'
  ),
  annotations: {
    title: 'Copy a file to a remote machine',
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: true
  }
}

const DOWNLOAD_TOOL = {
  name: 'download',
  title: 'Copy a file from a remote machine',
  description:
    "Copy one remote file to this machine over the same reused connection. `host` must be an alias from list-hosts. The local destination is checked against this session's file-access policies exactly as a local write would be.",
  inputSchema: transferSchema(
    'Local destination. Relative paths resolve against the session working directory.',
    'File to fetch from the remote machine.'
  ),
  annotations: {
    title: 'Copy a file from a remote machine',
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: true
  }
}

const SYNC_TOOL = {
  name: 'sync',
  title: 'Sync a directory over SSH',
  description:
    'Mirror a directory between this machine and a remote one with rsync, over the same reused connection. `direction` is "up" (local to remote) or "down". Only offered when rsync exists on this machine — Windows has none and macOS 15 ships openrsync, whose options differ.',
  inputSchema: {
    type: 'object' as const,
    properties: {
      host: { type: 'string', description: 'A host alias from list-hosts.' },
      localPath: {
        type: 'string',
        description:
          'Local directory. Relative paths resolve against the session working directory.'
      },
      remotePath: { type: 'string', description: 'Remote directory.' },
      direction: {
        type: 'string',
        enum: ['up', 'down'],
        description: '"up" sends the local directory to the remote one; "down" is the reverse.'
      },
      timeout: {
        type: 'integer',
        description: `Timeout in seconds (default ${DEFAULT_TIMEOUT_SEC}, max ${MAX_TIMEOUT_SEC}).`
      }
    },
    required: ['host', 'localPath', 'remotePath', 'direction'],
    additionalProperties: false
  },
  annotations: {
    title: 'Sync a directory over SSH',
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: true
  }
}

const DISCONNECT_TOOL = {
  name: 'disconnect',
  title: 'Close an SSH connection',
  description:
    'Close the multiplexed connection to one host. Rarely needed — idle connections close on their own, and they are all released when the session is deleted.',
  inputSchema: {
    type: 'object' as const,
    properties: { host: { type: 'string', description: 'A host alias from list-hosts.' } },
    required: ['host'],
    additionalProperties: false
  },
  annotations: {
    title: 'Close an SSH connection',
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false
  }
}

const LIST_HOSTS_TOOL = {
  name: 'list-hosts',
  title: 'List SSH hosts',
  description:
    "List the host aliases defined in the user's ~/.ssh/config. These aliases are the only way to address a machine with this server — there is no way to pass a raw hostname, user or credential, because connection details and authentication are resolved by ssh itself from the user's own config. If the list is empty the user has not configured any SSH hosts yet; tell them to add one to ~/.ssh/config.",
  // 无参工具的规范写法：显式只接受空对象
  inputSchema: { type: 'object' as const, properties: {}, additionalProperties: false },
  outputSchema: {
    type: 'object' as const,
    properties: {
      configPath: { type: 'string', description: 'Path of the ssh config that was read' },
      total: {
        type: 'integer',
        description: 'How many aliases the config defines, before the listing cap'
      },
      truncated: { type: 'boolean', description: 'True when `hosts` is shorter than `total`' },
      hosts: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            alias: { type: 'string' },
            hostname: { type: 'string' },
            user: { type: 'string' },
            port: { type: 'integer' }
          },
          required: ['alias']
        }
      }
    },
    required: ['configPath', 'total', 'truncated', 'hosts']
  },
  annotations: {
    title: 'List SSH hosts',
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false
  }
}

/**
 * 超时取值。**两头都要夹住，而且是同一类错误**：上限是因为 setTimeout 的毫秒数超过
 * 2^31-1 会被 Node 截成 1ms（「我要等很久」变成「立刻超时」）；下限是因为 floor 会把
 * 0.5 变成 0（`setTimeout(0)` 同样立刻就烧）。两端都让模型拿到与它意图相反的结果。
 */
function clampTimeout(raw: unknown): number {
  return typeof raw === 'number' && Number.isFinite(raw) && raw > 0
    ? Math.min(Math.max(Math.floor(raw), 1), MAX_TIMEOUT_SEC)
    : DEFAULT_TIMEOUT_SEC
}

/** 人读的一行：`alias  →  user@hostname:port` */
function formatHost(h: { alias: string; hostname?: string; user?: string; port?: number }): string {
  const target = [h.user ? `${h.user}@` : '', h.hostname ?? '', h.port ? `:${h.port}` : '']
    .join('')
    .trim()
  return target ? `${h.alias}  →  ${target}` : h.alias
}

/**
 * 把一台 ssh server 接到给定的 server-side transport 上。
 *
 * 资源释放挂在 `transport.onclose`：客户端断开会传播到这一侧（InMemoryTransport.close），
 * 于是「会话结束 → McpManager 关连接 → 这里释放」只有一条路径。本轮没有要释放的东西，
 * 钩子先立好 —— exec 的 control socket 就挂在这里。
 */
/**
 * 会话横幅上的连接胶囊：**每台连着的主机一枚**，runtimeId = `ssh:<alias>`，胶囊上的 X 只断那一台。
 * 「连着」的判据处处是同一个 —— 这条会话为这台主机开的 control socket 还在（`sshConnectedAliases`），
 * 与 list-hosts、会话快照、实时事件一致。Windows 没有 ControlMaster，也就没有常驻连接，不出胶囊。
 *
 * 判「连着谁」要拿候选别名去算 socket 路径，候选别名要读 `~/.ssh/config`。所以先问一句便宜的：
 * 这条会话名下**有没有** socket（它自己的 socket 子目录，一次 readdir）。没有就到此为止 ——
 * 一条纯聊天会话的打开、切回、释放都不该去读用户的 ssh 配置（那份配置可能 Include 了别的应用容器里的
 * 文件，读它会弹系统授权框）。别名只在建连时经 resolveAlias 核对过配置才会进 ssh 的 argv，这里不改那一道。
 */
export const SSH_RUNTIME_PREFIX = 'ssh:'

function sshRuntimeStatus(alias: string): RuntimeStatus {
  return { label: alias, icon: 'Terminal', color: '#38bdf8' }
}

/**
 * 这条会话此刻连着的别名。会话名下没有 socket → 空，**不读配置**；有才现读配置凑候选别名
 * （外加 `extra`：已经点亮过、可能刚从配置里删掉的那些）。不在候选里的别名算不出 socket 路径，也就不算连着。
 */
export interface ManagedSshStorePort {
  findAllSafe(): SshCredentialSafeRecord[]
  findById(id: string): SshCredentialRecord | undefined
}

async function defaultManagedSshStore(): Promise<ManagedSshStorePort | undefined> {
  try {
    const mod = await import('../../dao/sshCredentialDao')
    return mod.sshCredentialDao
  } catch {
    return undefined
  }
}

/** 安全读取托管 SSH 主机（测试未初始化 DB 时静默返回空表，不影响 ~/.ssh/config 路径） */
async function readManagedSshHosts(
  store?: ManagedSshStorePort
): Promise<Array<SshHostEntry & { source: 'managed'; managedId: string; description?: string }>> {
  try {
    const resolved = store ?? (await defaultManagedSshStore())
    if (!resolved) return []
    return resolved.findAllSafe().map((c) => ({
      alias: c.name,
      hostname: c.host,
      user: c.username,
      port: c.port,
      source: 'managed' as const,
      managedId: c.id,
      ...(c.description ? { description: c.description } : {})
    }))
  } catch {
    return []
  }
}

interface ManagedExecSessionState {
  aliases: Set<string>
  getClient: () => Promise<ExecSshClientPort>
}

/** 活跃托管 SSH 会话状态（按 sessionId 追踪在 execd 内已建立的别名与对应 ExecClient 解析器） */
const managedExecSessions = new Map<string, ManagedExecSessionState>()

function managedConnectedAliasesOf(sessionId: string): string[] {
  const entry = managedExecSessions.get(sessionId)
  return entry ? [...entry.aliases] : []
}

async function disconnectManagedExec(sessionId: string, alias?: string): Promise<boolean> {
  const entry = managedExecSessions.get(sessionId)
  if (!entry) return false
  try {
    const client = await entry.getClient()
    const res = await client.sshDisconnect({
      session_id: sessionId,
      ...(alias ? { alias } : {})
    })
    if (alias) {
      entry.aliases.delete(alias)
      if (entry.aliases.size === 0) managedExecSessions.delete(sessionId)
    } else {
      entry.aliases.clear()
      managedExecSessions.delete(sessionId)
    }
    return res.was_connected
  } catch {
    if (alias) {
      const had = entry.aliases.delete(alias)
      if (entry.aliases.size === 0) managedExecSessions.delete(sessionId)
      return had
    }
    const had = entry.aliases.size > 0
    entry.aliases.clear()
    managedExecSessions.delete(sessionId)
    return had
  }
}

async function closeManagedExecSession(sessionId: string): Promise<number> {
  const entry = managedExecSessions.get(sessionId)
  if (!entry) return 0
  const prevCount = entry.aliases.size
  entry.aliases.clear()
  managedExecSessions.delete(sessionId)
  try {
    const client = await entry.getClient()
    const res = await client.sshDisconnect({ session_id: sessionId })
    return res.closed.length
  } catch {
    return prevCount
  }
}

async function defaultLocalExecClient(): Promise<ExecSshClientPort> {
  const mod = await import('../../utils/execd/localExecDriver')
  return mod.getLocalExecClient()
}

async function connectedAliasesOf(
  sessionId: string,
  configPath: string | undefined,
  extra: Iterable<string> = []
): Promise<string[]> {
  const managedConnected = managedConnectedAliasesOf(sessionId)
  if (!(await sshSessionHasSockets(sessionId))) return managedConnected
  const hosts = await listSshHosts(configPath ?? defaultSshConfigPath())
  const controlConnected = sshConnectedAliases(sessionId, [
    ...new Set([...hosts.map((h) => h.alias), ...extra])
  ])
  return [...new Set([...managedConnected, ...controlConnected])]
}

/** 这条会话此刻连着的主机 → 胶囊（会话打开 / 切回时的快照，`runtime.statuses` 用） */
export async function sshRuntimeStatuses(
  sessionId: string,
  configPath?: string
): Promise<Record<string, RuntimeStatus>> {
  const aliases = await connectedAliasesOf(sessionId, configPath)
  return Object.fromEntries(
    aliases.map((alias) => [SSH_RUNTIME_PREFIX + alias, sshRuntimeStatus(alias)])
  )
}

/**
 * 胶囊上的 X：断开 `ssh:<alias>` 那一台。不是 ssh 胶囊返回 undefined；否则返回「本来是否连着」。
 * 别名来自渲染进程，但它只在**这条会话为它开的 socket 存在**时才会进 ssh 的 argv（路径是
 * sessionId + 别名的哈希，存在即说明当初是核对过的别名连上的），且排在 `--` 之后。
 */
export function sshDisconnectRuntime(
  sessionId: string,
  runtimeId: string
): Promise<boolean> | undefined {
  if (!runtimeId.startsWith(SSH_RUNTIME_PREFIX)) return undefined
  const alias = runtimeId.slice(SSH_RUNTIME_PREFIX.length)
  return Promise.all([
    disconnectManagedExec(sessionId, alias),
    sshDisconnect(sessionId, alias)
  ]).then(([closedManaged, closedControl]) => closedManaged || closedControl)
}

export function createSshMcpServerFactory(opts?: {
  configPath?: string
  managedStore?: ManagedSshStorePort
  execClient?: () => Promise<ExecSshClientPort> | ExecSshClientPort
}): BuiltinMcpFactory<DesktopBuiltinMcpScope> {
  return (scope, transport) =>
    createSshMcpServer(scope, transport, opts?.configPath, opts?.managedStore, opts?.execClient)
}

export async function createSshMcpServer(
  scope: DesktopBuiltinMcpScope,
  transport: Transport,
  /** 配置路径覆写（仅测试 / 未来的 fixture 用）；缺省是用户真正的 ~/.ssh/config */
  configPathOverride?: string,
  /** 托管主机存储覆写（仅测试用）；缺省懒加载 sshCredentialDao */
  managedStoreOverride?: ManagedSshStorePort,
  /** execd 客户端覆写（仅测试用）；缺省按会话运行环境解析 */
  execClientOverride?: () => Promise<ExecSshClientPort> | ExecSshClientPort
): Promise<void> {
  const server = new Server(
    { name: 'shuvix-ssh', version: '1.0.0' },
    { capabilities: { tools: {} } }
  )

  const isRemoteSession = (): boolean => scope.isRemoteExecEnv?.() === true

  const resolveExecEnv = async (): Promise<{
    client: ExecSshClientPort
    isRemote: boolean
    remoteCwd?: string
  }> => {
    if (scope.resolveExecEnv) {
      return scope.resolveExecEnv()
    }
    const client = execClientOverride ? await execClientOverride() : await defaultLocalExecClient()
    return { client, isRemote: isRemoteSession() }
  }

  const getManagedExecClient = async (): Promise<ExecSshClientPort> => {
    const env = await resolveExecEnv()
    return env.client
  }

  const markManagedConnected = (alias: string): void => {
    let entry = managedExecSessions.get(scope.sessionId)
    if (!entry) {
      entry = { aliases: new Set(), getClient: getManagedExecClient }
      managedExecSessions.set(scope.sessionId, entry)
    }
    entry.aliases.add(alias)
  }

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    // `sync` 仅在宿主机且探测到 rsync 时声明；非宿主环境（如 Unkernel/容器）仅支持托管主机 exec/upload/download
    tools: [
      LIST_HOSTS_TOOL,
      EXEC_TOOL,
      UPLOAD_TOOL,
      DOWNLOAD_TOOL,
      ...(!isRemoteSession() && (await rsyncAvailable()) ? [SYNC_TOOL] : []),
      DISCONNECT_TOOL
    ]
  }))

  /**
   * 这条会话的安全门面。一份实例由根 agent 与它派出的 agent 共用，所以交上 `agentOf`：每次 enforce
   * 按 opts 里这次调用的 conversationId 现认主体（认不出 / 没带 = root，见 getDesktopSecurityContext）
   */
  const security = (): ReturnType<typeof getDesktopSecurityContext> =>
    getDesktopSecurityContext({
      sessionId: scope.sessionId,
      requestUserInput: scope.requestUserInput,
      agentOf: scope.agentOf
    })

  /** 每次调用现读配置：宿主环境合并 ShuviX 托管主机（优先）与 ~/.ssh/config；远程执行环境仅返回托管主机 */
  const readConfig = async (): Promise<{
    configPath: string
    hosts: Array<SshHostEntry & { source?: 'managed' | 'ssh_config'; managedId?: string }>
  }> => {
    const remote = isRemoteSession()
    const configPath = remote
      ? 'Settings → Remote Resources → SSH'
      : (configPathOverride ?? defaultSshConfigPath())
    const managed =
      managedStoreOverride || !configPathOverride
        ? await readManagedSshHosts(managedStoreOverride)
        : []
    if (remote) {
      return { configPath, hosts: managed }
    }
    const managedNames = new Set(managed.map((h) => h.alias))
    const fromConfig = (await listSshHosts(configPath))
      .filter((h) => !managedNames.has(h.alias))
      .map((h) => ({ ...h, source: 'ssh_config' as const }))
    return { configPath, hosts: [...managed, ...fromConfig] }
  }

  const err = (text: string): CallToolResult => ({
    content: [{ type: 'text' as const, text }],
    isError: true
  })

  /**
   * 把 `host` 参数换成一个**确实写在用户配置里**的别名。
   *
   * 这不只是给个友好报错：别名会原样进 `ssh` 的 argv，若放任模型自填，
   * 一个 `-oProxyCommand=…` 就成了本地任意命令执行。「只接受 host 别名」必须是
   * 这里的一次核对，而不只是文档里的一句话。
   */
  const resolveAlias = async (
    host: unknown
  ): Promise<
    (SshHostEntry & { source?: 'managed' | 'ssh_config'; managedId?: string }) | string
  > => {
    const { configPath, hosts } = await readConfig()
    if (typeof host !== 'string' || host.trim() === '') return 'A `host` alias is required.'
    // 复核而非依赖枚举：枚举与校验是两件事，写在两处才叫两道。以 `-` 开头的记号
    // 进了 argv 就是 ssh 的选项（`-oProxyCommand=…` = 本地执行），务必在这里也拦一次。
    if (host.startsWith('-')) return `"${host}" is not a usable host alias.`
    const found = hosts.find((h) => h.alias === host)
    if (found) return found
    const known = hosts.map((h) => h.alias)
    return known.length === 0
      ? `No SSH host aliases are defined in ${configPath}, so "${host}" cannot be reached. Ask the user to add a Host entry there.`
      : `"${host}" is not a host alias in ${configPath}. Only these aliases can be used: ${known.join(', ')}.`
  }

  const handleListHosts = async (): Promise<CallToolResult> => {
    const { configPath, hosts: all } = await readConfig()
    const hosts = all.slice(0, MAX_LISTED_HOSTS)
    const connected = new Set([
      ...managedConnectedAliasesOf(scope.sessionId),
      ...sshConnectedAliases(
        scope.sessionId,
        hosts.map((h) => h.alias)
      )
    ])
    const text =
      hosts.length === 0
        ? `No SSH host aliases are defined in ${configPath}. Ask the user to add a Host entry there — this server can only address machines by alias.`
        : [
            `${hosts.length} host alias(es) from ${configPath}:`,
            ...hosts.map(
              (h) => `  ${formatHost(h)}${connected.has(h.alias) ? '  [connected]' : ''}`
            ),
            ...(all.length > hosts.length
              ? [`  … ${all.length - hosts.length} more not shown`]
              : [])
          ].join('\n')
    return {
      // 规范要求带 outputSchema 的工具同时回一份序列化文本，供不读 structuredContent 的客户端
      content: [{ type: 'text' as const, text }],
      structuredContent: {
        configPath,
        total: all.length,
        truncated: all.length > hosts.length,
        hosts: hosts.map((h) => ({ ...h, connected: connected.has(h.alias) }))
      }
    }
  }

  const handleExec = async (
    programmatic: boolean,
    args: Record<string, unknown>,
    toolCallId: string,
    owner: CallOwner,
    signal?: AbortSignal
  ): Promise<CallToolResult> => {
    const alias = await resolveAlias(args.host)
    if (typeof alias === 'string') return err(alias)
    const command = typeof args.command === 'string' ? args.command : ''
    if (!command.trim()) return err('A `command` is required.')
    const timeoutSec = clampTimeout(args.timeout)
    const background = args.run_in_background === true
    const description = typeof args.description === 'string' ? args.description : undefined

    // 命令级安全门。**这是内置服务器相对第三方 server 的实质特权**：它拿得到会话的
    // SecurityContext，于是远端命令走的是和 bash 同一条命令客体（channel: 'ssh'），
    // ask-on-command 这类命令策略照常生效 ——
    // 而一台普通 MCP server 只能过 L1 那道「有人要调工具」的门。
    const outcome = await security().enforceCommand(
      { channel: 'ssh', command, host: alias.alias },
      {
        toolCallId,
        ...owner,
        toolName: 'mcp__ssh__exec',
        description,
        abortError: TOOL_ABORTED,
        // 询问点的审查随这次调用一起中止
        signal,
        // 后台任务的询问卡片要标出来 —— 用户批准的是一个不会随这次调用结束的远端进程
        ...(background ? { background: true } : {}),
        onOther: 'return',
        missingChannel: 'deny'
      }
    )
    if (outcome.status === 'feedback') {
      return {
        content: [
          {
            type: 'text' as const,
            text: `Command was not executed. User responded with feedback instead:\n${outcome.text}`
          }
        ]
      }
    }
    // 询问可能挂了很久，这期间 run 可能已被中止。**真正重要的是不要再去跑那条命令** ——
    // 返回的这句话其实到不了模型那边（SDK 对已取消的请求直接丢弃响应），
    // 但「用户点开卡片时早已中止，approve 后却还是连上去跑了」必须不发生。
    if (signal?.aborted) return err('Aborted')

    // ShuviX 托管主机：统一走当前会话执行环境的 shuvix-execd（支持私钥+口令、密码与多级跳板机）
    if (alias.source === 'managed' && alias.managedId) {
      if (background) {
        return err(
          `"${alias.alias}" is a managed SSH host and does not support background tasks yet.`
        )
      }
      const store = managedStoreOverride ?? (await defaultManagedSshStore())
      const cred = store?.findById(alias.managedId)
      if (!cred) return err(`Managed SSH host "${alias.alias}" no longer exists.`)
      try {
        const hops = await resolveSshHopChain(cred, (id) => store?.findById(id))
        validateSshHopCredentials(hops)
        const client = await getManagedExecClient()
        const fileName = spillFileName(toolCallId || `ssh-${Date.now()}`)
        const spillUri = isSafeSessionId(scope.sessionId)
          ? toolResultResourceUri(fileName, scope.sessionId)
          : undefined
        const result = await client.sshExec(
          {
            session_id: scope.sessionId,
            alias: alias.alias,
            hops: toExecSshHops(hops),
            command,
            timeout_ms: timeoutSec * 1000,
            ...(spillUri
              ? {
                  spill_uri: spillUri,
                  inline_max_bytes: programmatic ? PROGRAM_TEXT_BYTES : DEFAULT_MAX_BYTES
                }
              : {})
          },
          signal
        )
        markManagedConnected(alias.alias)
        await publishConnections(alias.alias)
        if (result.aborted) return err('Aborted')
        if (result.spilled && spillUri) {
          const logicalUri = toolResultResourceUri(fileName)
          if (programmatic)
            return err(
              `SSH output exceeds the inline limit. Filter or page the result. Full output: ${logicalUri}`
            )
          const totalBytes = result.total_bytes ?? 0
          const totalLines = result.total_lines ?? 0
          const header =
            `[Output truncated: ${totalLines} lines / ${formatSize(totalBytes)}]\n` +
            `[Full output saved to: ${logicalUri}]\n` +
            `[IMPORTANT: Use the Read or Grep tool to inspect the full output]`
          const preview = collapseProgressOutput(
            sanitizeBinaryOutput(result.stdout),
            command
          ).trim()
          let text = preview ? `${header}\n\n${preview}` : header
          if (result.timed_out) text += `\n\n[Command timed out after ${timeoutSec}s]`
          else if (result.exit_code !== 0) text += `\n\n[Exit code: ${result.exit_code}]`
          return { content: [{ type: 'text' as const, text }] }
        }
        const raw = [result.stdout, result.stderr].filter(Boolean).join('\n')
        let text = collapseProgressOutput(sanitizeBinaryOutput(raw), command)
        if (result.timed_out) text += `\n\n[Command timed out after ${timeoutSec}s]`
        else if (result.exit_code !== 0) text += `\n\n[Exit code: ${result.exit_code}]`
        return { content: [{ type: 'text' as const, text: text.trim() || '(no output)' }] }
      } catch (e: unknown) {
        await publishConnections(alias.alias)
        return err(
          `Could not run command on "${alias.alias}": ${e instanceof Error ? e.message : String(e)}`
        )
      }
    }

    // 这台远端怎么跑：多数 Unix 主机走 runner（断线续跑、可后台，见 sshRemoteTasks）；
    // 跑不了的（Windows、受限 shell、home 不可写）退回直连。每台主机每次运行探测一次
    const mode = await hostMode({
      sessionId: scope.sessionId,
      alias: alias.alias,
      configPath: configPathOverride
    })
    if (mode.kind === 'unreachable') {
      await publishConnections(alias.alias)
      const explained = classifySshFailure(alias.alias, mode.result.stderr, mode.result.stdout)
      return err(
        explained ??
          `Could not reach "${alias.alias}": ${mode.result.stderr.trim() || `ssh exited with ${mode.result.exitCode}`}`
      )
    }
    if (mode.kind === 'runner') {
      if (
        background &&
        runningRemoteBackgroundCount(scope.sessionId) >= MAX_REMOTE_BACKGROUND_PER_SESSION
      ) {
        return err(
          `Too many remote background tasks in this session (${MAX_REMOTE_BACKGROUND_PER_SESSION}). Stop one with \`shuvix task stop <task id>\` before starting another.`
        )
      }
      const run = await runRemoteCommand({
        sessionId: scope.sessionId,
        toolCallId,
        alias: alias.alias,
        configPath: configPathOverride,
        command,
        description: description ?? command.slice(0, 80),
        background,
        timeoutSec,
        // 后台任务不接中止：用户点「停止生成」不该杀掉它，那正是后台的意义
        signal: background ? undefined : signal,
        mode
      })
      await publishConnections(alias.alias)
      if (run.kind === 'failed') return err(run.message)
      if (run.kind === 'background') {
        return {
          content: [
            {
              type: 'text' as const,
              text: formatRemoteStartReceipt(alias.alias, run.taskId, run.logPath, run.logBytes)
            }
          ]
        }
      }
      if (run.reason === 'abort') return err('Aborted')
      // 日志末尾的换行收掉，免得和下面的标注之间空出三行
      let out = collapseProgressOutput(run.output, command).trimEnd()
      if (run.reason === 'timeout') out += `\n\n[Command timed out after ${timeoutSec}s]`
      else if (run.exitCode !== null && run.exitCode !== 0)
        out += `\n\n[Exit code: ${run.exitCode}]`
      return { content: [{ type: 'text' as const, text: out.trim() || '(no output)' }] }
    }

    // 直连：命令绑在这条连接上，断线即失败。后台形态要的「脱离连接」这里给不了
    if (background) {
      return err(`"${alias.alias}" cannot run background tasks: ${mode.reason}.`)
    }
    const result = await sshExec({
      sessionId: scope.sessionId,
      alias: alias.alias,
      command,
      timeoutSec,
      signal,
      configPath: configPathOverride
    })

    // 胶囊按 socket 的真实状态走，与这条命令的退出码无关：远端命令非零退出时连接照样在
    await publishConnections(alias.alias)

    // ssh 自身失败（连不上、主机密钥不认）用 255 报出来，翻译成可操作的说明；
    // 远端命令自己的非零退出码不属于这一类，原样带回去让 agent 自己判断
    if (result.exitCode === 255) {
      const explained = classifySshFailure(alias.alias, result.stderr, result.stdout)
      if (explained) return err(explained)
    }

    const raw = [result.stdout, result.stderr].filter(Boolean).join('\n')
    let text = collapseProgressOutput(sanitizeBinaryOutput(raw), command)
    if (result.timedOut) text += `\n\n[Command timed out after ${timeoutSec}s]`
    else if (result.exitCode !== 0) text += `\n\n[Exit code: ${result.exitCode}]`
    // 每台主机说一次：这里的命令不扛断线（agent 据此决定要不要把长活拆小）
    if (!mode.quiet && !directNoted.has(alias.alias)) {
      directNoted.add(alias.alias)
      text += `\n\n[Note: commands on "${alias.alias}" run over a plain connection (${mode.reason}), so a dropped connection stops them and background tasks are not available]`
    }
    return { content: [{ type: 'text' as const, text: text.trim() || '(no output)' }] }
  }
  /** 已经提醒过「这台只能直连」的主机（每个会话实例一次） */
  const directNoted = new Set<string>()

  /**
   * 传输类工具的公共部分：核对别名、把本地路径解析成绝对路径、过**文件访问策略**。
   *
   * 本地那一侧走 `enforcePath`，与本地读写完全同一条路 —— 于是
   * `ask-on-external-path` / 项目沙箱对「下载到哪里」
   * 照样生效。远端那一侧没有可表达的路径词汇，由 L1 门兜着（策略可按 `object.mcpTool` 设门）。
   */
  const prepareTransfer = async (
    args: Record<string, unknown>,
    direction: TransferDirection,
    toolName: string,
    toolCallId: string,
    owner: CallOwner
  ): Promise<
    | { error: string }
    | {
        alias: string
        source?: 'managed' | 'ssh_config'
        managedId?: string
        localAbs: string
        remotePath: string
        timeoutSec: number
      }
  > => {
    const alias = await resolveAlias(args.host)
    if (typeof alias === 'string') return { error: alias }
    const localPath = typeof args.localPath === 'string' ? args.localPath.trim() : ''
    const remotePath = typeof args.remotePath === 'string' ? args.remotePath.trim() : ''
    if (!localPath) return { error: 'A `localPath` is required.' }
    if (!remotePath) return { error: 'A `remotePath` is required.' }

    const remoteEnv =
      isRemoteSession() && scope.resolveExecEnv ? await scope.resolveExecEnv() : null
    const cwd = remoteEnv?.remoteCwd ?? resolveProjectConfig(scope.sessionId).workingDirectory
    // **绝对路径也要 resolve**：路径策略的匹配是按段前缀比的，不做归一化，于是
    // `/ws/../../Users/me/.ssh/id_rsa` 会被当成「在工作目录内」—— 外部目录访问策略不响，
    // 私钥就这么送出去了。`..` 必须在进策略之前折掉。
    const localAbs = remoteEnv?.isRemote
      ? posixPath.resolve(cwd, localPath)
      : resolvePath(isAbsolute(localPath) ? localPath : resolvePath(cwd, localPath))

    try {
      // up = 本地当源（读），down = 本地当目标（写）
      await security().enforcePath(direction === 'up' ? 'read' : 'write', localAbs, {
        toolCallId,
        ...owner,
        toolName,
        displayPath: localPath,
        // 不写这句，卡片就和一次本地读文件长得一模一样 —— 用户看不出这个文件正要离开本机
        description:
          direction === 'up'
            ? `Send to "${alias.alias}": ${remotePath}`
            : `Receive from "${alias.alias}": ${remotePath}`,
        abortError: TOOL_ABORTED,
        missingChannel: 'deny'
      })
    } catch (e: unknown) {
      return { error: e instanceof Error ? e.message : String(e) }
    }
    return {
      alias: alias.alias,
      source: alias.source,
      managedId: alias.managedId,
      localAbs,
      remotePath,
      timeoutSec: clampTimeout(args.timeout)
    }
  }

  /** 传输结果的统一收尾：ssh 自身的失败翻译，其余原样 */
  const transferResult = async (
    alias: string,
    result: { stdout: string; stderr: string; exitCode: number; timedOut: boolean },
    what: string,
    timeoutSec: number
  ): Promise<CallToolResult> => {
    // 只看 socket 在不在：scp 会在 argv 更靠前的位置塞 `-oControlMaster=no`，而 OpenSSH 是
    // **先到先得** —— 所以一次独立的传输会复用已有 master，却从不新建。按「传成了」点亮的话，
    // 同一个会话里 list-hosts 会给出相反的答案
    await publishConnections(alias)
    if (result.exitCode === 255) {
      const explained = classifySshFailure(alias, result.stderr, result.stdout)
      if (explained) return err(explained)
    }
    if (result.timedOut) return err(`${what} timed out after ${timeoutSec}s.`)
    if (result.exitCode !== 0) {
      return err(
        `${what} failed (exit ${result.exitCode}): ${result.stderr.trim() || '(no output)'}`
      )
    }
    const detail = [result.stdout, result.stderr]
      .filter((t) => t.trim())
      .join('\n')
      .trim()
    return {
      content: [
        { type: 'text' as const, text: detail ? `${what} done.\n${detail}` : `${what} done.` }
      ]
    }
  }

  const handleTransfer = async (
    args: Record<string, unknown>,
    kind: 'upload' | 'download' | 'sync',
    toolCallId: string,
    owner: CallOwner,
    signal?: AbortSignal
  ): Promise<CallToolResult> => {
    let direction: TransferDirection
    if (kind === 'upload') direction = 'up'
    else if (kind === 'download') direction = 'down'
    else {
      const d = args.direction
      if (d !== 'up' && d !== 'down') return err('`direction` must be "up" or "down".')
      direction = d
    }
    const prepared = await prepareTransfer(args, direction, `mcp__ssh__${kind}`, toolCallId, owner)
    if ('error' in prepared) return err(prepared.error)

    if (kind === 'sync') {
      // rsync 把远端路径拼进一条交给远端**登录 shell** 的命令行，所以这里有两道：
      // 白名单先挡住任何能改变那条命令语义的字符；
      const unsafe = unsafeRemotePathReason(prepared.remotePath)
      if (unsafe) return err(unsafe)
      // 再让它过**命令门** —— 一次 sync 会遍历整棵目录树，而 enforcePath 只看得到根。
      // 上传可能把 ~/.ssh 整个送出去，下载可能往里写 authorized_keys，而这两件事
      // 路径策略一次也没被问到。这条命令是远端真的会执行的那一条，原样交给策略与卡片。
      const remoteCmd = `rsync --server ${direction === 'up' ? '' : '--sender '}-logDtpre.iLsfxCIvu . ${prepared.remotePath}`
      const outcome = await security().enforceCommand(
        { channel: 'ssh', command: remoteCmd, host: prepared.alias },
        {
          toolCallId,
          ...owner,
          toolName: 'mcp__ssh__sync',
          description: `Sync ${direction === 'up' ? 'to' : 'from'} "${prepared.alias}": ${prepared.localAbs} <-> ${prepared.remotePath}`,
          abortError: TOOL_ABORTED,
          signal,
          onOther: 'return',
          missingChannel: 'deny'
        }
      )
      if (outcome.status === 'feedback') {
        return {
          content: [
            {
              type: 'text' as const,
              text: `Sync was not performed. User responded with feedback instead:\n${outcome.text}`
            }
          ]
        }
      }
    }

    if (signal?.aborted) return err('Aborted')

    const what =
      kind === 'sync'
        ? `Sync ${direction === 'up' ? 'to' : 'from'} "${prepared.alias}"`
        : `${kind === 'upload' ? 'Upload to' : 'Download from'} "${prepared.alias}"`

    if (prepared.source === 'managed' && prepared.managedId) {
      if (kind === 'sync') {
        return err(
          `Directory sync (rsync) is not supported for managed SSH host "${prepared.alias}". Use upload/download instead.`
        )
      }
      const store = managedStoreOverride ?? (await defaultManagedSshStore())
      const cred = store?.findById(prepared.managedId)
      if (!cred) return err(`Managed SSH host "${prepared.alias}" no longer exists.`)
      try {
        const hops = await resolveSshHopChain(cred, (id) => store?.findById(id))
        validateSshHopCredentials(hops)
        const client = await getManagedExecClient()
        const transferParams = {
          session_id: scope.sessionId,
          alias: prepared.alias,
          hops: toExecSshHops(hops),
          local_path: prepared.localAbs,
          remote_path: prepared.remotePath,
          timeout_ms: prepared.timeoutSec * 1000
        }
        const res =
          direction === 'up'
            ? await client.sshUpload(transferParams, signal)
            : await client.sshDownload(transferParams, signal)
        if (!res.ok) {
          await publishConnections(prepared.alias)
          if (res.timed_out) {
            return err(`${what} timed out after ${prepared.timeoutSec}s.`)
          }
          return err(`${what} failed: ${res.error ?? 'SFTP transfer failed'}`)
        }
        markManagedConnected(prepared.alias)
        await publishConnections(prepared.alias)
        const detail =
          typeof res.bytes === 'number'
            ? `${direction === 'up' ? 'Uploaded' : 'Downloaded'} ${res.bytes} bytes`
            : ''
        return {
          content: [
            { type: 'text' as const, text: detail ? `${what} done.\n${detail}` : `${what} done.` }
          ]
        }
      } catch (e: unknown) {
        await publishConnections(prepared.alias)
        return err(`${what} failed: ${e instanceof Error ? e.message : String(e)}`)
      }
    }

    const run = kind === 'sync' ? sshSync : sshCopy
    const result = await run({
      sessionId: scope.sessionId,
      alias: prepared.alias,
      direction,
      localPath: prepared.localAbs,
      remotePath: prepared.remotePath,
      timeoutSec: prepared.timeoutSec,
      signal,
      configPath: configPathOverride
    })
    return transferResult(prepared.alias, result, what, prepared.timeoutSec)
  }

  const handleDisconnect = async (args: Record<string, unknown>): Promise<CallToolResult> => {
    const alias = await resolveAlias(args.host)
    if (typeof alias === 'string') return err(alias)
    const closedManaged = await disconnectManagedExec(scope.sessionId, alias.alias)
    const closedControl = await sshDisconnect(scope.sessionId, alias.alias, configPathOverride)
    const wasConnected = closedManaged || closedControl
    await publishConnections()
    return {
      content: [
        {
          type: 'text' as const,
          text: wasConnected
            ? `Closed the connection to "${alias.alias}".`
            : `There was no open connection to "${alias.alias}".`
        }
      ]
    }
  }

  /** 已经发过「点亮」的主机 —— 只用来知道该熄掉哪些，点亮从不因它省略（见 publishConnections） */
  const shown = new Set<string>()
  /** 每台亮着的主机一只复核定时器：master 空闲到点会自己退出，那一刻没有任何事件 */
  const rechecks = new Map<string, ReturnType<typeof setTimeout>>()
  /** 传输已关：复核是异步的，关掉之后还在路上的那一轮不再发事件、不再排下一轮 */
  let closed = false

  const emitStatus = (alias: string, status: RuntimeStatus | null): void => {
    scope.emitChatEvent?.({ type: 'runtime_event', runtimeId: SSH_RUNTIME_PREFIX + alias, status })
  }

  const clearRecheck = (alias: string): void => {
    const timer = rechecks.get(alias)
    if (timer) clearTimeout(timer)
    rechecks.delete(alias)
  }

  /** 到 master 的空闲寿命（再留一点余量）复核一次；还连着就再排一轮 */
  const scheduleRecheck = (alias: string): void => {
    if (closed) return
    clearRecheck(alias)
    const timer = setTimeout(() => {
      rechecks.delete(alias)
      void publishConnections()
        .then(() => {
          if (shown.has(alias)) scheduleRecheck(alias)
        })
        .catch((e: unknown) =>
          log.warn(`ssh recheck failed: ${e instanceof Error ? e.message : String(e)}`)
        )
    }, CONTROL_PERSIST_MS + 5_000)
    timer.unref?.()
    rechecks.set(alias, timer)
  }

  /**
   * 把胶囊对齐到 socket 的真实状态：没了的熄掉，新连上的点亮。`touched` 是这次刚用过的主机 ——
   * 它连着就**总是**重发一次点亮（幂等的覆盖写）并重新起算复核：会话横幅上的 X 走的是网关
   * （sshDisconnectRuntime），不经过这个实例，`shown` 可能还以为它亮着；靠「已亮就不发」省一条
   * 事件的话，断开后再连上的那台就再也亮不起来了。
   */
  const publishConnections = async (touched?: string): Promise<void> => {
    const connected = new Set(await connectedAliasesOf(scope.sessionId, configPathOverride, shown))
    if (closed) return
    for (const alias of [...shown]) {
      if (connected.has(alias)) continue
      shown.delete(alias)
      clearRecheck(alias)
      emitStatus(alias, null)
    }
    for (const alias of connected) {
      if (shown.has(alias) && alias !== touched) continue
      shown.add(alias)
      emitStatus(alias, sshRuntimeStatus(alias))
      scheduleRecheck(alias)
    }
  }

  server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
    const args = (request.params.arguments ?? {}) as Record<string, unknown>
    // 客户端把 pi 那边的 toolCallId 放在 `_meta` 里（见 McpManager.callTool）——
    // 询问卡片用它做路由键，于是这台服务器的 ask 和内置工具的 ask 长得一样
    const meta = request.params._meta as Record<string, unknown> | undefined
    const toolCallId =
      typeof meta?.['shuvix.dev/toolCallId'] === 'string'
        ? (meta['shuvix.dev/toolCallId'] as string)
        : `ssh-${String(extra.requestId)}`
    // taskId / conversationId（可信 server 才收得到；不合法 = 没带）：并进每道门的 opts
    const owner = builtinCallOwnerOf(meta)

    switch (request.params.name) {
      case LIST_HOSTS_TOOL.name:
        return handleListHosts()
      case EXEC_TOOL.name:
        return handleExec(
          meta?.['shuvix.dev/programmatic'] === '1',
          args,
          toolCallId,
          owner,
          extra.signal
        )
      case UPLOAD_TOOL.name:
        return handleTransfer(args, 'upload', toolCallId, owner, extra.signal)
      case DOWNLOAD_TOOL.name:
        return handleTransfer(args, 'download', toolCallId, owner, extra.signal)
      case SYNC_TOOL.name:
        if (isRemoteSession()) {
          return err(
            'Directory sync (rsync) is not available in a remote execution environment. Use upload/download instead.'
          )
        }
        return (await rsyncAvailable())
          ? handleTransfer(args, 'sync', toolCallId, owner, extra.signal)
          : err('rsync is not installed on this machine, so directory sync is unavailable.')
      case DISCONNECT_TOOL.name:
        return handleDisconnect(args)
      default:
        return err(`Unknown tool: ${request.params.name}`)
    }
  })

  /** 释放这条会话名下的 master 与托管连接池。一个连接都没有就到此为止 —— 不为一条纯聊天会话去读配置 */
  const closeSessionConnections = async (): Promise<number> => {
    const closedManaged = await closeManagedExecSession(scope.sessionId)
    if (!(await sshSessionHasSockets(scope.sessionId))) return closedManaged
    const aliases = (await readConfig()).hosts.map((h) => h.alias)
    const closedControl = await sshCloseSession(scope.sessionId, aliases, configPathOverride)
    return closedManaged + closedControl
  }

  // 会话没了 → McpManager 关掉这条连接 → 传播到这一侧 → 释放该会话名下的 control socket。
  // 这是「寿命绑会话」在资源上的兑现：一次运行时重建（invalidate）不会走到这里，
  // 所以 ssh 连接挺得过重建，而会话删除挺不过。
  transport.onclose = (): void => {
    closed = true
    for (const alias of [...rechecks.keys()]) clearRecheck(alias)
    void closeSessionConnections()
      .then((n) => log.info(`ssh server closed session=${scope.sessionId} (${n} connection(s))`))
      .catch((e: unknown) => log.warn(`ssh close failed: ${e instanceof Error ? e.message : e}`))
  }

  await server.connect(transport)
  log.info(`ssh server ready session=${scope.sessionId}`)
}
