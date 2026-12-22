/**
 * 跨端共享内置 MCP server `ssh`（Desktop 与 iOS 共用同一套工具契约、安全门禁与错误处理）。
 *
 * 端侧仅注入 `SshBackend` 传输实现、会话 `SecurityContext` 与本地路径归一化函数：
 * - `list-hosts`：只读列举可用主机别名
 * - `exec`：经 `security.enforceCommand({ channel: 'ssh', command, host })` 审批后执行
 * - `upload` / `download`：校验远端路径安全 + 归一化本地路径后经 `security.enforcePath('read'|'write', ...)` 审批
 * - `sync`：仅当后端支持（桌面 rsync）时声明
 * - `disconnect`：断开单台或当前会话全部连接
 */
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type CallToolResult
} from '@modelcontextprotocol/sdk/types.js'
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js'
import { builtinCallOwnerOf } from '../builtinMcpRegistry'
import type { CallOwner } from '../tools/toolCall'
import type { SecurityContext } from '../security/types'
import {
  clampSshTimeout,
  formatSshHostLine,
  SSH_DEFAULT_TIMEOUT_SEC,
  SSH_MAX_LISTED_HOSTS,
  SSH_MAX_TIMEOUT_SEC,
  unsafeRemotePathReason,
  type SshBackend,
  type SshHostEntry
} from './backend'

export interface CreateSharedSshMcpServerOptions {
  readonly backend: SshBackend
  readonly security: () => SecurityContext
  /** 把用户/模型给的本地路径归一成绝对路径（必须在进安全策略前折掉 `..`） */
  readonly resolveLocalPath: (localPath: string) => string
  /** 可选输出清洗（桌面可注入 collapseProgressOutput / sanitizeBinaryOutput） */
  readonly sanitizeOutput?: (raw: string, command: string) => string
  /** 可选调用中止错误文案（与桌面 `TOOL_ABORTED` 对齐） */
  readonly abortError?: string
}

function buildExecTool(supportsBackground: boolean): Record<string, unknown> {
  return {
    name: 'exec',
    title: 'Run a command over SSH',
    description:
      'Run a shell command on a remote machine. `host` must be one of the aliases returned by list-hosts — raw hostnames, users, ports, or credentials are not accepted here. The connection is reused across calls in this session. Every command is checked by session security policies before execution.',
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
          description: `Timeout in seconds (default ${SSH_DEFAULT_TIMEOUT_SEC}, max ${SSH_MAX_TIMEOUT_SEC}).`
        },
        ...(supportsBackground
          ? {
              run_in_background: {
                type: 'boolean',
                description:
                  'Run the command as a detached background task bound to this session (when supported by the remote host).'
              }
            }
          : {})
      },
      required: ['host', 'command', 'description'],
      additionalProperties: false
    },
    annotations: {
      title: 'Run a command over SSH',
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true
    }
  }
}

const transferSchema = (localDesc: string, remoteDesc: string): Record<string, unknown> => ({
  type: 'object' as const,
  properties: {
    host: { type: 'string', description: 'A host alias from list-hosts.' },
    localPath: { type: 'string', description: localDesc },
    remotePath: { type: 'string', description: remoteDesc },
    timeout: {
      type: 'integer',
      description: `Timeout in seconds (default ${SSH_DEFAULT_TIMEOUT_SEC}, max ${SSH_MAX_TIMEOUT_SEC}).`
    }
  },
  required: ['host', 'localPath', 'remotePath'],
  additionalProperties: false
})

const UPLOAD_TOOL = {
  name: 'upload',
  title: 'Copy a file to a remote machine',
  description:
    "Copy one local file to a remote machine over SSH/SFTP. `host` must be an alias from list-hosts. The local path is checked against this session's file-access policies.",
  inputSchema: transferSchema(
    'Local file to send. Relative paths resolve against the session working directory.',
    'Destination path on the remote machine.'
  ),
  annotations: {
    title: 'Copy a file to a remote machine',
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true
  }
}

const DOWNLOAD_TOOL = {
  name: 'download',
  title: 'Copy a file from a remote machine',
  description:
    "Copy one file from a remote machine to a local path over SSH/SFTP. `host` must be an alias from list-hosts. The local destination path is checked against this session's file-access policies.",
  inputSchema: transferSchema(
    'Local destination path. Relative paths resolve against the session working directory.',
    'Source file path on the remote machine.'
  ),
  annotations: {
    title: 'Copy a file from a remote machine',
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true
  }
}

const SYNC_TOOL = {
  name: 'sync',
  title: 'Synchronize a directory over SSH',
  description:
    'Synchronize a local directory with a remote directory using rsync over SSH. `host` must be an alias from list-hosts.',
  inputSchema: {
    type: 'object' as const,
    properties: {
      host: { type: 'string', description: 'A host alias from list-hosts.' },
      direction: { type: 'string', enum: ['up', 'down'] },
      localPath: { type: 'string', description: 'Local directory path.' },
      remotePath: { type: 'string', description: 'Remote directory path.' },
      delete: { type: 'boolean', description: 'Delete extraneous files on destination.' },
      dry_run: { type: 'boolean', description: 'Preview changes without modifying files.' },
      timeout: {
        type: 'integer',
        description: `Timeout in seconds (default ${SSH_DEFAULT_TIMEOUT_SEC}, max ${SSH_MAX_TIMEOUT_SEC}).`
      }
    },
    required: ['host', 'direction', 'localPath', 'remotePath'],
    additionalProperties: false
  },
  annotations: {
    title: 'Synchronize a directory over SSH',
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: true
  }
}

const DISCONNECT_TOOL = {
  name: 'disconnect',
  title: 'Close SSH connections',
  description:
    'Close the reused SSH connection for a specific host alias, or all SSH connections opened in this session when `host` is omitted.',
  inputSchema: {
    type: 'object' as const,
    properties: {
      host: {
        type: 'string',
        description: 'Host alias to disconnect. Omit to close all connections in this session.'
      }
    },
    additionalProperties: false
  },
  annotations: {
    title: 'Close SSH connections',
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
    'List the configured SSH host aliases available to this session (managed SSH hosts in Settings → Remote Resources, plus ~/.ssh/config on desktop). Only aliases returned here may be passed to exec/upload/download.',
  inputSchema: { type: 'object' as const, properties: {}, additionalProperties: false },
  outputSchema: {
    type: 'object' as const,
    properties: {
      configPath: { type: 'string', description: 'Source description of configured SSH hosts' },
      total: { type: 'integer' },
      truncated: { type: 'boolean' },
      hosts: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            alias: { type: 'string' },
            hostname: { type: 'string' },
            user: { type: 'string' },
            port: { type: 'integer' },
            source: { type: 'string' },
            connected: { type: 'boolean' }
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

export async function createSharedSshMcpServer(
  options: CreateSharedSshMcpServerOptions,
  transport: Transport
): Promise<void> {
  const { backend, security, resolveLocalPath, sanitizeOutput, abortError } = options
  const server = new Server(
    { name: 'shuvix-ssh', version: '1.0.0' },
    { capabilities: { tools: {} } }
  )

  const err = (text: string): CallToolResult => ({
    content: [{ type: 'text' as const, text }],
    isError: true
  })

  server.setRequestHandler(ListToolsRequestSchema, async () => {
    const canSync = backend.sync !== undefined && (await backend.supportsSync?.()) === true
    return {
      tools: [
        LIST_HOSTS_TOOL,
        buildExecTool(backend.supportsBackground === true),
        UPLOAD_TOOL,
        DOWNLOAD_TOOL,
        ...(canSync ? [SYNC_TOOL] : []),
        DISCONNECT_TOOL
      ]
    }
  })

  const resolveAlias = async (host: unknown): Promise<SshHostEntry | string> => {
    const { sourceLabel, hosts } = await backend.listHosts()
    if (typeof host !== 'string' || host.trim() === '') return 'A `host` alias is required.'
    if (host.startsWith('-')) return `"${host}" is not a usable host alias.`
    const found = hosts.find((h) => h.alias === host)
    if (found) return found
    const known = hosts.map((h) => h.alias)
    return known.length === 0
      ? `No SSH host aliases are configured (${sourceLabel}), so "${host}" cannot be reached. Ask the user to add an SSH host in Settings → Remote Resources.`
      : `"${host}" is not a configured SSH host alias (${sourceLabel}). Only these aliases can be used: ${known.join(', ')}.`
  }

  const handleListHosts = async (): Promise<CallToolResult> => {
    const { sourceLabel, hosts: all, connectedAliases } = await backend.listHosts()
    const hosts = all.slice(0, SSH_MAX_LISTED_HOSTS)
    const connected = new Set(connectedAliases)
    const text =
      hosts.length === 0
        ? `No SSH host aliases are configured (${sourceLabel}). Ask the user to add a host in Settings → Remote Resources — this server can only address machines by alias.`
        : [
            `${hosts.length} SSH host alias(es) (${sourceLabel}):`,
            ...hosts.map((h) => `  ${formatSshHostLine(h, connected.has(h.alias))}`),
            ...(all.length > hosts.length
              ? [`  … ${all.length - hosts.length} more not shown`]
              : [])
          ].join('\n')
    return {
      content: [{ type: 'text' as const, text }],
      structuredContent: {
        configPath: sourceLabel,
        total: all.length,
        truncated: all.length > hosts.length,
        hosts: hosts.map((h) => ({ ...h, connected: connected.has(h.alias) }))
      }
    }
  }

  const handleExec = async (
    args: Record<string, unknown>,
    toolCallId: string,
    owner: CallOwner,
    signal?: AbortSignal
  ): Promise<CallToolResult> => {
    const alias = await resolveAlias(args.host)
    if (typeof alias === 'string') return err(alias)
    const command = typeof args.command === 'string' ? args.command : ''
    if (!command.trim()) return err('A `command` is required.')
    const timeoutSec = clampSshTimeout(args.timeout)
    const background = args.run_in_background === true
    const description = typeof args.description === 'string' ? args.description : undefined

    const outcome = await security().enforceCommand(
      { channel: 'ssh', command, host: alias.alias },
      {
        toolCallId,
        ...owner,
        toolName: 'mcp__ssh__exec',
        description,
        ...(abortError ? { abortError } : {}),
        signal,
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
    if (signal?.aborted) return err('Aborted')

    const execOut = await backend.exec({
      host: alias,
      command,
      timeoutSec,
      signal,
      background,
      description,
      toolCallId
    })
    if (execOut.kind === 'error') return err(execOut.error)
    if (execOut.kind === 'text') return { content: [{ type: 'text' as const, text: execOut.text }] }

    const { result } = execOut
    if (result.aborted) return err('Aborted')
    const raw = [result.stdout, result.stderr].filter(Boolean).join('\n')
    let text = sanitizeOutput ? sanitizeOutput(raw, command) : raw
    if (result.timedOut) text += `\n\n[Command timed out after ${timeoutSec}s]`
    else if (result.exitCode !== null && result.exitCode !== 0) {
      text += `\n\n[Exit code: ${result.exitCode}]`
    }
    return { content: [{ type: 'text' as const, text: text.trim() || '(no output)' }] }
  }

  const handleTransfer = async (
    args: Record<string, unknown>,
    kind: 'upload' | 'download' | 'sync',
    toolCallId: string,
    owner: CallOwner,
    signal?: AbortSignal
  ): Promise<CallToolResult> => {
    const alias = await resolveAlias(args.host)
    if (typeof alias === 'string') return err(alias)

    let direction: 'up' | 'down'
    if (kind === 'upload') direction = 'up'
    else if (kind === 'download') direction = 'down'
    else {
      if (args.direction !== 'up' && args.direction !== 'down') {
        return err('`direction` must be "up" or "down".')
      }
      direction = args.direction
    }

    const localPath = typeof args.localPath === 'string' ? args.localPath.trim() : ''
    const rawRemotePath = typeof args.remotePath === 'string' ? args.remotePath : ''
    if (!localPath) return err('A `localPath` is required.')
    if (!rawRemotePath.trim()) return err('A `remotePath` is required.')
    const unsafeReason = unsafeRemotePathReason(rawRemotePath)
    if (unsafeReason) return err(`Invalid remotePath: ${unsafeReason}`)
    const remotePath = rawRemotePath.trim()

    const localAbs = resolveLocalPath(localPath)
    const toolName = `mcp__ssh__${kind}`
    try {
      await security().enforcePath(direction === 'up' ? 'read' : 'write', localAbs, {
        toolCallId,
        ...owner,
        toolName,
        displayPath: localPath,
        description:
          direction === 'up'
            ? `Send to "${alias.alias}": ${remotePath}`
            : `Receive from "${alias.alias}": ${remotePath}`,
        ...(abortError ? { abortError } : {}),
        missingChannel: 'deny'
      })
    } catch (e: unknown) {
      return err(e instanceof Error ? e.message : String(e))
    }
    if (signal?.aborted) return err('Aborted')

    const timeoutSec = clampSshTimeout(args.timeout)
    let result
    if (kind === 'upload') {
      result = await backend.upload({
        host: alias,
        localPath: localAbs,
        remotePath,
        timeoutSec,
        signal
      })
    } else if (kind === 'download') {
      result = await backend.download({
        host: alias,
        localPath: localAbs,
        remotePath,
        timeoutSec,
        signal
      })
    } else {
      if (!backend.sync) return err('Directory sync is not available on this platform.')
      result = await backend.sync({
        host: alias,
        direction,
        localPath: localAbs,
        remotePath,
        deleteExtra: args.delete === true,
        dryRun: args.dry_run === true,
        timeoutSec,
        signal
      })
    }

    const label = kind === 'upload' ? 'Upload' : kind === 'download' ? 'Download' : 'Sync'
    if (!result.ok) {
      return err(
        result.timedOut
          ? `${label} timed out after ${timeoutSec}s.`
          : `${label} failed: ${result.error}`
      )
    }
    return {
      content: [
        {
          type: 'text' as const,
          text: result.detail ? `${label} done.\n${result.detail}` : `${label} done.`
        }
      ]
    }
  }

  const handleDisconnect = async (args: Record<string, unknown>): Promise<CallToolResult> => {
    const host = typeof args.host === 'string' && args.host.trim() ? args.host.trim() : undefined
    if (host?.startsWith('-')) return err(`"${host}" is not a usable host alias.`)
    const res = await backend.disconnect(host)
    if (host) {
      return {
        content: [
          {
            type: 'text' as const,
            text: res.wasConnected
              ? `Closed SSH connection to "${host}".`
              : `No active SSH connection to "${host}".`
          }
        ]
      }
    }
    return {
      content: [
        {
          type: 'text' as const,
          text:
            res.closed.length > 0
              ? `Closed ${res.closed.length} SSH connection(s): ${res.closed.join(', ')}.`
              : 'No active SSH connections in this session.'
        }
      ]
    }
  }

  server.setRequestHandler(CallToolRequestSchema, async (req, extra) => {
    const name = req.params.name
    const args = (req.params.arguments ?? {}) as Record<string, unknown>
    const meta = req.params._meta as Record<string, unknown> | undefined
    const owner = builtinCallOwnerOf(meta)
    const toolCallId =
      typeof meta?.['shuvix.dev/toolCallId'] === 'string'
        ? (meta['shuvix.dev/toolCallId'] as string)
        : typeof (extra as { requestId?: unknown }).requestId === 'string' ||
            typeof (extra as { requestId?: unknown }).requestId === 'number'
          ? `ssh-${String((extra as { requestId?: unknown }).requestId)}`
          : `ssh-${Date.now()}`

    try {
      if (name === 'list-hosts') return await handleListHosts()
      if (name === 'exec') return await handleExec(args, toolCallId, owner, extra.signal)
      if (name === 'upload' || name === 'download' || name === 'sync') {
        return await handleTransfer(args, name, toolCallId, owner, extra.signal)
      }
      if (name === 'disconnect') return await handleDisconnect(args)
      return err(`Unknown tool: ${name}`)
    } catch (e: unknown) {
      return err(e instanceof Error ? e.message : String(e))
    }
  })

  const prevOnClose = transport.onclose
  transport.onclose = () => {
    void Promise.resolve(backend.onClose?.()).catch(() => undefined)
    prevOnClose?.()
  }

  await server.connect(transport)
}
