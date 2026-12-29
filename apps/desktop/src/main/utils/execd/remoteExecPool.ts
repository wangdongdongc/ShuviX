/**
 * RemoteExecPool —— 外部常驻 `shuvix-execd` 节点的连接池（零 services/ 依赖，纯叶子工具）。
 *
 * 与 `LocalExecManager` 的关键区别：
 * - 外部 `shuvix-execd` 独立运行于另一个容器或宿主机，拥有独立生命周期；
 * - 断开/停用时只关闭本侧连接（`client.close()`），绝不向外部守护进程发 `shutdown` 杀其进程；
 * - 连接断开时记录状态并在下一次 `ensureClient()` 时透明重连，不阻断控制面自身运行。
 */
import type { RuntimeEnvironmentStatus } from '@shuvix/chat-protocol/runtimeEnvironment'
import type { ExecClient, SysInfo } from '@shuvix/exec-client'
import { createLogger } from '../../logger'
import { connectNodeExecdEndpoint } from './nodeTransports'

const log = createLogger('RemoteExecPool')

export interface RemoteExecConnectionSpec {
  readonly endpoint: string
  readonly pskHex?: string
  readonly authToken?: string
}

export type RemoteExecStatusListener = (status: RuntimeEnvironmentStatus) => void

interface RemoteEntry {
  client: ExecClient | null
  connecting: Promise<ExecClient> | null
  generation: number
  status: RuntimeEnvironmentStatus
  spec?: RemoteExecConnectionSpec
}

export class RemoteExecPool {
  private readonly entries = new Map<string, RemoteEntry>()
  private readonly listeners = new Set<RemoteExecStatusListener>()

  onStatusChange(listener: RemoteExecStatusListener): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  private emitStatus(status: RuntimeEnvironmentStatus): void {
    for (const listener of this.listeners) {
      try {
        listener(status)
      } catch {
        // ignore listener errors
      }
    }
  }

  private getOrCreateEntry(envId: string, endpoint?: string): RemoteEntry {
    let entry = this.entries.get(envId)
    if (!entry) {
      entry = {
        client: null,
        connecting: null,
        generation: 0,
        status: {
          envId,
          phase: 'stopped',
          readiness: 'ready',
          ...(endpoint ? { detail: endpoint } : {}),
          mountedProjects: []
        }
      }
      this.entries.set(envId, entry)
    }
    return entry
  }

  private setStatus(envId: string, next: RuntimeEnvironmentStatus): void {
    const entry = this.getOrCreateEntry(envId, next.detail)
    entry.status = next
    this.emitStatus(next)
  }

  getClient(envId: string): ExecClient | undefined {
    const entry = this.entries.get(envId)
    if (entry?.client && !entry.client.isClosed) return entry.client
    return undefined
  }

  peekSysInfo(envId: string): SysInfo | null {
    const client = this.getClient(envId)
    return client?.info ?? null
  }

  runningEnvIds(): string[] {
    const out: string[] = []
    for (const [envId, entry] of this.entries) {
      if (entry.client && !entry.client.isClosed) out.push(envId)
    }
    return out
  }

  getStatus(envId: string, endpoint?: string): RuntimeEnvironmentStatus {
    const entry = this.entries.get(envId)
    if (!entry) {
      return {
        envId,
        phase: 'stopped',
        readiness: 'ready',
        ...(endpoint ? { detail: endpoint } : {}),
        mountedProjects: []
      }
    }
    return { ...entry.status, mountedProjects: [...entry.status.mountedProjects] }
  }

  async ensureClient(envId: string, spec: RemoteExecConnectionSpec): Promise<ExecClient> {
    const entry = this.getOrCreateEntry(envId, spec.endpoint)
    const specChanged =
      entry.spec &&
      (entry.spec.endpoint !== spec.endpoint ||
        entry.spec.pskHex !== spec.pskHex ||
        entry.spec.authToken !== spec.authToken)
    if (specChanged) {
      await this.disconnect(envId)
    }
    entry.spec = spec

    if (entry.client && !entry.client.isClosed) {
      return entry.client
    }
    if (entry.connecting) {
      return await entry.connecting
    }

    const gen = entry.generation
    this.setStatus(envId, {
      envId,
      phase: 'booting',
      readiness: 'ready',
      detail: spec.endpoint,
      mountedProjects: []
    })

    const connecting = (async () => {
      try {
        const client = await connectNodeExecdEndpoint(spec.endpoint, {
          pskHex: spec.pskHex,
          authToken: spec.authToken,
          heartbeatIntervalMs: process.env.VITEST ? 0 : 15_000
        })
        if (gen !== entry.generation) {
          client.close()
          throw new Error(`Remote shuvix-execd connection "${envId}" disconnected while connecting`)
        }
        client.onClose((reason) => {
          if (entry.client === client) {
            entry.client = null
            log.warn(`remote shuvix-execd (${envId} @ ${spec.endpoint}) closed: ${reason}`)
            this.setStatus(envId, {
              envId,
              phase: 'stopped',
              readiness: 'ready',
              detail: spec.endpoint,
              error: reason,
              mountedProjects: []
            })
          }
        })
        entry.client = client
        this.setStatus(envId, {
          envId,
          phase: 'running',
          readiness: 'ready',
          detail: spec.endpoint,
          startedAt: Date.now(),
          mountedProjects: []
        })
        return client
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        log.error(`failed to connect remote shuvix-execd (${envId} @ ${spec.endpoint}): ${msg}`)
        this.setStatus(envId, {
          envId,
          phase: 'error',
          readiness: 'ready',
          detail: spec.endpoint,
          error: msg,
          mountedProjects: []
        })
        throw err
      }
    })().finally(() => {
      if (entry.connecting === connecting) {
        entry.connecting = null
      }
    })

    entry.connecting = connecting
    return await connecting
  }

  /** 仅断开控制面连接，不关闭外部常驻 `shuvix-execd` 进程 */
  async disconnect(envId: string): Promise<void> {
    const entry = this.entries.get(envId)
    if (!entry) return
    entry.generation++
    const inFlight = entry.connecting
    const client = entry.client
    entry.client = null
    if (client && !client.isClosed) {
      client.close()
    }
    if (inFlight) {
      await inFlight.catch(() => undefined)
    }
    this.setStatus(envId, {
      envId,
      phase: 'stopped',
      readiness: 'ready',
      ...(entry.spec?.endpoint ? { detail: entry.spec.endpoint } : {}),
      mountedProjects: []
    })
  }

  async disconnectAll(): Promise<void> {
    const ids = [...this.entries.keys()]
    await Promise.all(ids.map((id) => this.disconnect(id)))
  }
}

export const remoteExecPool = new RemoteExecPool()
