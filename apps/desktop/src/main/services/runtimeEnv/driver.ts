/**
 * ShuviX Runtime Interface (SRI v2) —— 可插拔执行环境载体驱动契约与注册表。
 *
 * 解耦原则：
 *  - `pi`（`SessionHost` / `DurableSession`）、SQLite、LLM 推理、策略审批、脱敏与 SyncHub
 *    永远留在唯一权威宿主机；
 *  - 每个执行环境载体（本机 host、Unkernel、未来的 Docker / SSH / VM）只需负责拉起
 *    `shuvix-execd` 静态二进制并返回 SEP v1 `ExecClient`、管理工作区挂载与生命周期状态。
 */
import {
  type RuntimeEnvironment,
  type RuntimeEnvironmentKind,
  type RuntimeEnvironmentStatus,
  type RuntimeWorkspaceMode
} from '@shuvix/chat-protocol/runtimeEnvironment'
import type { ExecClient } from '@shuvix/exec-client'

export type RuntimeStatusListener = (status: RuntimeEnvironmentStatus) => void

export interface RuntimeEnvironmentDriver {
  readonly kind: RuntimeEnvironmentKind
  /** 工作区归属模式：`'native'`（目录原生在执行端）或 `'mounted'`（需从默认环境热挂入 `/workspace/<key>`） */
  readonly workspaceMode: RuntimeWorkspaceMode
  /** 准备阶段：在设置页完成基础镜像缓存与环境盘初始化（不再安装任何 Node.js） */
  prepare?(env: RuntimeEnvironment): Promise<RuntimeEnvironmentStatus>
  /** 离线导入本地镜像文件（如 `.erofs`），用于网络受限场景 */
  importImage?(distro: string, sourceFilePath: string): Promise<void>
  /** 确保环境运行并返回已鉴权握手的 SEP v1 `ExecClient` */
  ensureClient(env: RuntimeEnvironment): Promise<ExecClient>
  /** 同步获取已连接的 `ExecClient`（未运行返回 undefined） */
  getClient(envId: string): ExecClient | undefined
  runningEnvIds(): string[]
  /**
   * 仅 `workspaceMode === 'mounted'` 驱动需要实现：
   * 强制将默认执行环境工作目录挂载到运行环境内的 `/workspace/<mountKey>`。
   * 返回挂载后的 Guest 绝对路径；不允许静默回退到虚拟机内部目录。
   */
  mountWorkspace?(env: RuntimeEnvironment, mountKey: string, hostPath: string): Promise<string>
  unmountWorkspace?(envId: string, mountKey: string): Promise<void>
  stop(envId: string): Promise<void>
  stopAll(): Promise<void>
  getStatus(envId: string): RuntimeEnvironmentStatus
  onStatusChange(listener: RuntimeStatusListener): () => void
}

/**
 * 执行环境驱动注册表：统一管理所有已注册的环境载体驱动，扇出状态变更并协调全局启停。
 */
export class RuntimeDriverRegistry {
  private readonly drivers = new Map<RuntimeEnvironmentKind, RuntimeEnvironmentDriver>()
  private readonly statusUnsubs = new Map<RuntimeEnvironmentKind, () => void>()
  private readonly listeners = new Set<RuntimeStatusListener>()

  register(driver: RuntimeEnvironmentDriver): () => void {
    this.statusUnsubs.get(driver.kind)?.()
    this.drivers.set(driver.kind, driver)
    const unsub = driver.onStatusChange((status) => {
      for (const listener of this.listeners) {
        try {
          listener(status)
        } catch {
          // ignore listener errors
        }
      }
    })
    this.statusUnsubs.set(driver.kind, unsub)
    return () => {
      if (this.drivers.get(driver.kind) === driver) {
        this.statusUnsubs.get(driver.kind)?.()
        this.statusUnsubs.delete(driver.kind)
        this.drivers.delete(driver.kind)
      }
    }
  }

  get(kind: RuntimeEnvironmentKind): RuntimeEnvironmentDriver | undefined {
    return this.drivers.get(kind)
  }

  listKinds(): RuntimeEnvironmentKind[] {
    return [...this.drivers.keys()]
  }

  onStatusChange(listener: RuntimeStatusListener): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  getStatusForEnv(env: RuntimeEnvironment): RuntimeEnvironmentStatus {
    if (env.kind === 'host') {
      return { envId: env.id, phase: 'running', readiness: 'ready', mountedProjects: [] }
    }
    const driver = this.drivers.get(env.kind)
    if (!driver) {
      return {
        envId: env.id,
        phase: 'error',
        readiness: 'error',
        error: `No driver registered for runtime kind "${env.kind}"`,
        mountedProjects: []
      }
    }
    return driver.getStatus(env.id)
  }

  listStatuses(envs: RuntimeEnvironment[]): Record<string, RuntimeEnvironmentStatus> {
    const out: Record<string, RuntimeEnvironmentStatus> = {}
    for (const env of envs) {
      out[env.id] = this.getStatusForEnv(env)
    }
    return out
  }

  async stop(envId: string): Promise<void> {
    const targets = [...this.drivers.values()].filter((d) => d.runningEnvIds().includes(envId))
    await Promise.all(targets.map((d) => d.stop(envId).catch(() => undefined)))
  }

  async stopAll(): Promise<void> {
    await Promise.all([...this.drivers.values()].map((d) => d.stopAll().catch(() => undefined)))
  }
}

export const runtimeDriverRegistry = new RuntimeDriverRegistry()
