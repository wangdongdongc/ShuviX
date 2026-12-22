/**
 * 跨端共享 SSH 能力后端契约与纯函数工具（Desktop 与 iOS 共用）：
 * - Desktop：`~/.ssh/config`（OpenSSH ControlMaster）+ ShuviX 托管主机（`ssh2`）双源合并
 * - iOS：ShuviX 托管主机（`@shuvix/app-storage`）+ 原生 Swift Capacitor 插件（`ShuviXSsh`）
 */

export type SshHostSource = 'managed' | 'ssh_config'

export interface SshHostEntry {
  alias: string
  hostname?: string
  user?: string
  port?: number
  source?: SshHostSource
  description?: string
  jumpHostName?: string
}

export interface SshHopConfig {
  host: string
  port: number
  username: string
  authType: 'key' | 'password'
  privateKey: string
  passphrase: string
  password: string
}

export interface SshCredentialLookupRecord {
  id: string
  name: string
  host: string
  port: number
  username: string
  authType: 'key' | 'password'
  privateKey: string
  passphrase: string
  password: string
  jumpHostId: string | null
}

export interface SshExecResult {
  stdout: string
  stderr: string
  exitCode: number | null
  timedOut: boolean
  aborted?: boolean
}

export type SshTransferOutcome =
  | { ok: true; detail?: string }
  | { ok: false; error: string; timedOut?: boolean }

export interface SshDisconnectOutcome {
  wasConnected: boolean
  closed: string[]
}

export interface SshBackend {
  /** 列举可用主机别名与当前连接状态 */
  listHosts(): Promise<{
    sourceLabel: string
    hosts: SshHostEntry[]
    connectedAliases: string[]
  }>
  /** 执行远端命令（支持可选 background 与自定义结果文本） */
  exec(params: {
    host: SshHostEntry
    command: string
    timeoutSec: number
    signal?: AbortSignal
    background?: boolean
    description?: string
    toolCallId: string
  }): Promise<
    | { kind: 'text'; text: string }
    | { kind: 'error'; error: string }
    | { kind: 'result'; result: SshExecResult }
  >
  /** 上传本地文件到远端 */
  upload(params: {
    host: SshHostEntry
    localPath: string
    remotePath: string
    timeoutSec: number
    signal?: AbortSignal
  }): Promise<SshTransferOutcome>
  /** 从远端下载文件到本地 */
  download(params: {
    host: SshHostEntry
    localPath: string
    remotePath: string
    timeoutSec: number
    signal?: AbortSignal
  }): Promise<SshTransferOutcome>
  /** 断开指定主机或当前会话全部连接 */
  disconnect(host?: string): Promise<SshDisconnectOutcome>
  /** 可选 rsync 同步（仅桌面支持） */
  sync?(params: {
    host: SshHostEntry
    direction: 'up' | 'down'
    localPath: string
    remotePath: string
    deleteExtra?: boolean
    dryRun?: boolean
    timeoutSec: number
    signal?: AbortSignal
  }): Promise<SshTransferOutcome>
  /** 是否声明 `sync` 工具 */
  supportsSync?(): Promise<boolean>
  /** 是否支持 `run_in_background` */
  readonly supportsBackground?: boolean
  /** 传输断开 / 会话关闭时释放资源 */
  onClose?(): Promise<void> | void
}

export const SSH_DEFAULT_TIMEOUT_SEC = 120
export const SSH_MAX_TIMEOUT_SEC = 3600
export const SSH_MAX_LISTED_HOSTS = 200
export const SSH_MAX_JUMP_DEPTH = 8

export function clampSshTimeout(raw: unknown): number {
  return typeof raw === 'number' && Number.isFinite(raw) && raw > 0
    ? Math.min(Math.max(Math.floor(raw), 1), SSH_MAX_TIMEOUT_SEC)
    : SSH_DEFAULT_TIMEOUT_SEC
}

/**
 * 远端路径安全校验：禁止 NUL、换行与前导 `-`（防止进 CLI / SFTP 参数被当作选项注入）。
 */
export function unsafeRemotePathReason(remotePath: string): string | null {
  if (!remotePath || !remotePath.trim()) return 'remotePath must not be empty'
  if (remotePath.includes('\0')) return 'remotePath must not contain NUL bytes'
  if (/[\r\n]/.test(remotePath)) return 'remotePath must not contain newlines'
  if (remotePath.trimStart().startsWith('-')) return 'remotePath must not start with "-"'
  return null
}

/** 人读主机摘要行：`alias  →  user@hostname:port` */
export function formatSshHostLine(h: SshHostEntry, connected: boolean): string {
  const target = [h.user ? `${h.user}@` : '', h.hostname ?? '', h.port ? `:${h.port}` : '']
    .join('')
    .trim()
  const base = target ? `${h.alias}  →  ${target}` : h.alias
  const tags: string[] = []
  if (h.jumpHostName) tags.push(`via ${h.jumpHostName}`)
  if (connected) tags.push('connected')
  return tags.length > 0 ? `${base}  [${tags.join(', ')}]` : base
}

/**
 * 按「外层跳板机 → 内层跳板机 → 目标主机」顺序解析托管主机的完整连接链。
 * 同时校验环路、最大深度与缺失跳板机（Desktop `ssh2` 与 iOS `ShuviXSsh` 共用）。
 */
export async function resolveSshHopChain(
  target: {
    id?: string
    host: string
    port: number
    username: string
    authType: 'key' | 'password'
    privateKey: string
    passphrase: string
    password: string
    jumpHostId: string | null
  },
  lookupById: (
    id: string
  ) => Promise<SshCredentialLookupRecord | undefined> | SshCredentialLookupRecord | undefined
): Promise<SshHopConfig[]> {
  const host = target.host.trim()
  const username = target.username.trim()
  if (!host) throw new Error('Host is required')
  if (!username) throw new Error('Username is required')
  if (!Number.isInteger(target.port) || target.port < 1 || target.port > 65535) {
    throw new Error(`Invalid SSH port: ${String(target.port)}`)
  }

  const targetHop: SshHopConfig = {
    host,
    port: target.port,
    username,
    authType: target.authType,
    privateKey: target.privateKey,
    passphrase: target.passphrase,
    password: target.password
  }

  const jumpHops: SshHopConfig[] = []
  const visited = new Set<string>()
  if (target.id) visited.add(target.id)
  let cursor = target.jumpHostId || null
  while (cursor) {
    if (visited.has(cursor)) {
      throw new Error('SSH jump host chain contains a cycle')
    }
    if (jumpHops.length >= SSH_MAX_JUMP_DEPTH) {
      throw new Error(`SSH jump host chain exceeds maximum depth (${SSH_MAX_JUMP_DEPTH})`)
    }
    visited.add(cursor)
    const hop = await lookupById(cursor)
    if (!hop) {
      throw new Error(`SSH jump host "${cursor}" does not exist`)
    }
    const hopHost = hop.host.trim()
    const hopUser = hop.username.trim()
    if (!hopHost) throw new Error(`SSH jump host "${cursor}" is missing host`)
    if (!hopUser) throw new Error(`SSH jump host "${cursor}" is missing username`)
    if (!Number.isInteger(hop.port) || hop.port < 1 || hop.port > 65535) {
      throw new Error(`Invalid SSH jump host port: ${String(hop.port)}`)
    }
    jumpHops.unshift({
      host: hopHost,
      port: hop.port,
      username: hopUser,
      authType: hop.authType,
      privateKey: hop.privateKey,
      passphrase: hop.passphrase,
      password: hop.password
    })
    cursor = hop.jumpHostId
  }

  return [...jumpHops, targetHop]
}
