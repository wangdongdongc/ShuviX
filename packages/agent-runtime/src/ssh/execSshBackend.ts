/**
 * 基于 `shuvix-execd`（SEP `ssh.*`）的跨端统一 SSH 后端与连接测试。
 *
 * Desktop（宿主 / Unkernel / 未来 Docker/VM）与 iOS（Unkernel）共享同一实现：
 * - 宿主仅负责安全审批与凭据按次解密下发；
 * - 真实 TCP/SSH 握手、多级跳板机转发、远端命令执行与 SFTP 流式读写全部在
 *   目标执行环境的 `shuvix-execd` 内完成，`localPath` 天然与 agent 运行环境文件系统一致。
 */
import type {
  SshCredentialTestParams,
  SshCredentialTestResult
} from '@shuvix/chat-protocol/types/sshCredential'
import {
  resolveSshHopChain,
  type SshBackend,
  type SshCredentialLookupRecord,
  type SshDisconnectOutcome,
  type SshHopConfig,
  type SshHostEntry,
  type SshTransferOutcome
} from './backend'

export interface ExecSshHopParams {
  host: string
  port: number
  username: string
  auth_type: 'key' | 'password'
  private_key: string
  passphrase: string
  password: string
}

export interface ExecSshClientPort {
  sshTest(
    params: { hops: ExecSshHopParams[]; timeout_ms?: number },
    signal?: AbortSignal
  ): Promise<{ success: boolean; latency_ms?: number; error?: string }>
  sshExec(
    params: {
      session_id: string
      alias: string
      hops: ExecSshHopParams[]
      command: string
      timeout_ms?: number
      spill_uri?: string
      inline_max_bytes?: number
    },
    signal?: AbortSignal
  ): Promise<{
    stdout: string
    stderr: string
    exit_code: number
    timed_out: boolean
    aborted: boolean
    spilled?: boolean
    total_bytes?: number
    total_lines?: number
    disk_capped?: boolean
  }>
  sshUpload(
    params: {
      session_id: string
      alias: string
      hops: ExecSshHopParams[]
      local_path: string
      remote_path: string
      timeout_ms?: number
    },
    signal?: AbortSignal
  ): Promise<{ ok: boolean; bytes?: number; error?: string; timed_out?: boolean }>
  sshDownload(
    params: {
      session_id: string
      alias: string
      hops: ExecSshHopParams[]
      local_path: string
      remote_path: string
      timeout_ms?: number
    },
    signal?: AbortSignal
  ): Promise<{ ok: boolean; bytes?: number; error?: string; timed_out?: boolean }>
  sshDisconnect(params: {
    session_id: string
    alias?: string
  }): Promise<{ was_connected: boolean; closed: string[] }>
}

export interface ExecSshSafeHostRecord {
  id: string
  name: string
  host: string
  port: number
  username: string
  jumpHostId: string | null
  description?: string
}

export interface ExecSshStore {
  listSafe(): Promise<ExecSshSafeHostRecord[]> | ExecSshSafeHostRecord[]
  lookupById(
    id: string
  ): Promise<SshCredentialLookupRecord | undefined> | SshCredentialLookupRecord | undefined
  lookupByName(
    name: string
  ): Promise<SshCredentialLookupRecord | undefined> | SshCredentialLookupRecord | undefined
}

export interface CreateExecSshBackendOptions {
  sessionId: string
  getClient: () => Promise<ExecSshClientPort> | ExecSshClientPort
  store: ExecSshStore
  sourceLabel?: string
}

const DEFAULT_TEST_TIMEOUT_MS = 10_000

export function toExecSshHops(hops: SshHopConfig[]): ExecSshHopParams[] {
  return hops.map((h) => ({
    host: h.host,
    port: h.port,
    username: h.username,
    auth_type: h.authType,
    private_key: h.privateKey,
    passphrase: h.passphrase,
    password: h.password
  }))
}

export function validateSshHopCredentials(hops: SshHopConfig[]): void {
  for (const hop of hops) {
    if (hop.authType === 'password') {
      if (!hop.password) {
        throw new Error(`Password is required for password authentication (${hop.host})`)
      }
    } else if (!hop.privateKey) {
      throw new Error(`Private key is required for key authentication (${hop.host})`)
    }
  }
}

/**
 * 通过 `shuvix-execd` 执行一次真实 SSH 握手与认证测试，不保留任何会话连接状态。
 */
export async function testExecSshConnection(
  params: SshCredentialTestParams,
  lookupById: (
    id: string
  ) => Promise<SshCredentialLookupRecord | undefined> | SshCredentialLookupRecord | undefined,
  getClient: () => Promise<ExecSshClientPort> | ExecSshClientPort,
  timeoutMs = DEFAULT_TEST_TIMEOUT_MS
): Promise<SshCredentialTestResult> {
  try {
    const saved = params.id ? await lookupById(params.id) : undefined
    const hops = await resolveSshHopChain(
      {
        id: params.id,
        host: params.host,
        port: params.port ?? 22,
        username: params.username,
        authType: params.authType,
        privateKey: params.privateKey || saved?.privateKey || '',
        passphrase: params.clearPassphrase ? '' : params.passphrase || saved?.passphrase || '',
        password: params.password || saved?.password || '',
        jumpHostId: params.jumpHostId ?? null
      },
      lookupById
    )
    validateSshHopCredentials(hops)

    const client = await getClient()
    const res = await client.sshTest({
      hops: toExecSshHops(hops),
      timeout_ms: timeoutMs
    })
    return {
      success: res.success,
      ...(typeof res.latency_ms === 'number' ? { latencyMs: res.latency_ms } : {}),
      ...(res.error ? { error: res.error } : {})
    }
  } catch (err) {
    return {
      success: false,
      error: err instanceof Error ? err.message : String(err)
    }
  }
}

/**
 * 创建基于 `shuvix-execd` 的统一 SSH 后端（Desktop 与 iOS 共用）。
 */
export function createExecSshBackend(opts: CreateExecSshBackendOptions): SshBackend {
  const { sessionId, getClient, store } = opts
  const sourceLabel = opts.sourceLabel ?? 'ShuviX managed SSH hosts'
  const connectedAliases = new Set<string>()
  let touchedExecd = false

  async function resolveHopsForAlias(alias: string): Promise<ExecSshHopParams[]> {
    const record = await store.lookupByName(alias)
    if (!record) {
      throw new Error(`Managed SSH host "${alias}" not found`)
    }
    const hops = await resolveSshHopChain(record, (id) => store.lookupById(id))
    validateSshHopCredentials(hops)
    return toExecSshHops(hops)
  }

  return {
    supportsBackground: false,

    async listHosts(): Promise<{
      sourceLabel: string
      hosts: SshHostEntry[]
      connectedAliases: string[]
    }> {
      const safeList = await store.listSafe()
      const nameById = new Map(safeList.map((r) => [r.id, r.name]))
      const hosts: SshHostEntry[] = safeList.map((r) => ({
        alias: r.name,
        hostname: r.host,
        user: r.username,
        port: r.port,
        source: 'managed',
        ...(r.description ? { description: r.description } : {}),
        ...(r.jumpHostId && nameById.has(r.jumpHostId)
          ? { jumpHostName: nameById.get(r.jumpHostId) }
          : {})
      }))
      return {
        sourceLabel,
        hosts,
        connectedAliases: Array.from(connectedAliases)
      }
    },

    async exec({ host, command, timeoutSec, signal }) {
      if (signal?.aborted) {
        return { kind: 'error', error: 'Aborted' }
      }
      try {
        const hops = await resolveHopsForAlias(host.alias)
        const client = await getClient()
        touchedExecd = true
        const res = await client.sshExec(
          {
            session_id: sessionId,
            alias: host.alias,
            hops,
            command,
            timeout_ms: timeoutSec * 1000
          },
          signal
        )
        connectedAliases.add(host.alias)
        return {
          kind: 'result',
          result: {
            stdout: res.stdout,
            stderr: res.stderr,
            exitCode: res.exit_code,
            timedOut: res.timed_out,
            aborted: res.aborted
          }
        }
      } catch (err) {
        return {
          kind: 'error',
          error: err instanceof Error ? err.message : String(err)
        }
      }
    },

    async upload({ host, localPath, remotePath, timeoutSec, signal }): Promise<SshTransferOutcome> {
      if (signal?.aborted) {
        return { ok: false, error: 'Aborted' }
      }
      try {
        const hops = await resolveHopsForAlias(host.alias)
        const client = await getClient()
        touchedExecd = true
        const res = await client.sshUpload(
          {
            session_id: sessionId,
            alias: host.alias,
            hops,
            local_path: localPath,
            remote_path: remotePath,
            timeout_ms: timeoutSec * 1000
          },
          signal
        )
        if (!res.ok) {
          return {
            ok: false,
            error: res.error ?? 'SSH upload failed',
            ...(res.timed_out ? { timedOut: true } : {})
          }
        }
        connectedAliases.add(host.alias)
        return {
          ok: true,
          ...(typeof res.bytes === 'number' ? { detail: `${res.bytes} bytes` } : {})
        }
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : String(err)
        }
      }
    },

    async download({
      host,
      localPath,
      remotePath,
      timeoutSec,
      signal
    }): Promise<SshTransferOutcome> {
      if (signal?.aborted) {
        return { ok: false, error: 'Aborted' }
      }
      try {
        const hops = await resolveHopsForAlias(host.alias)
        const client = await getClient()
        touchedExecd = true
        const res = await client.sshDownload(
          {
            session_id: sessionId,
            alias: host.alias,
            hops,
            local_path: localPath,
            remote_path: remotePath,
            timeout_ms: timeoutSec * 1000
          },
          signal
        )
        if (!res.ok) {
          return {
            ok: false,
            error: res.error ?? 'SSH download failed',
            ...(res.timed_out ? { timedOut: true } : {})
          }
        }
        connectedAliases.add(host.alias)
        return {
          ok: true,
          ...(typeof res.bytes === 'number' ? { detail: `${res.bytes} bytes` } : {})
        }
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : String(err)
        }
      }
    },

    async disconnect(host?: string): Promise<SshDisconnectOutcome> {
      if (!touchedExecd) {
        return { wasConnected: false, closed: [] }
      }
      const client = await getClient()
      const res = await client.sshDisconnect({
        session_id: sessionId,
        ...(host ? { alias: host } : {})
      })
      if (host) {
        connectedAliases.delete(host)
      } else {
        connectedAliases.clear()
      }
      return {
        wasConnected: res.was_connected,
        closed: res.closed
      }
    },

    async onClose(): Promise<void> {
      if (!touchedExecd) return
      touchedExecd = false
      connectedAliases.clear()
      try {
        const client = await getClient()
        await client.sshDisconnect({ session_id: sessionId })
      } catch {
        // best-effort cleanup when execd is already torn down
      }
    }
  }
}
