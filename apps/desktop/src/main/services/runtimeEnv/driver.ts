/**
 * ShuviX Runtime Interface (SRI) Layer 3 —— 可插拔运行环境载体驱动契约与注册表。
 *
 * 设计规范见 `docs/sri-runtime-interface-design.md`：
 *  - 每个远程运行环境载体（Unkernel、未来的 Docker、SSH、VM 等）只需实现 `RuntimeEnvironmentDriver`
 *    并向 `runtimeDriverRegistry` 注册；
 *  - Layer 2（`RemoteRuntimeBridge` / `SessionRuntimeRouter`）与 Layer 1（网关、消息服务、监控、IPC）
 *    全部只依赖本文件导出的抽象接口与注册表，不直接耦合任何具体环境实现。
 */
import {
  HOST_ENVIRONMENT_ID,
  type RuntimeEnvironment,
  type RuntimeEnvironmentKind,
  type RuntimeEnvironmentStatus
} from '@shuvix/chat-protocol/runtimeEnvironment'
import type { RpcChannel } from './channel'

/** 宿主机能力桥接接口（Layer 2 注入到 Layer 3 驱动，避免内聚子目录反向依赖平铺服务） */
export interface HostCapabilityBridge {
  handleRequest(envId: string, method: string, params: unknown): Promise<unknown>
  handleStream(
    envId: string,
    method: string,
    params: unknown,
    emit: (event: unknown) => void
  ): Promise<void>
  handleNotify?(envId: string, method: string, params: unknown): void
}

export type RuntimeStatusListener = (status: RuntimeEnvironmentStatus) => void

/** 远程运行环境交互式终端打开参数（SRI Layer 3 可选 PTY 能力） */
export interface RuntimeTerminalOpenOptions {
  cols: number
  rows: number
  /** 可选 guest 初始工作目录；若提供 projectId + hostProjectPath 且环境允许挂载，驱动优先落到挂载目录 */
  cwd?: string
  projectId?: string
  hostProjectPath?: string
}

/** 远程运行环境交互式终端句柄（与 node-pty 同构的最小抽象） */
export interface RuntimeTerminalHandle {
  write(data: string): void
  resize(cols: number, rows: number): void
  kill(): void
  onData(listener: (data: string) => void): () => void
  onExit(listener: (info: { exitCode: number }) => void): () => void
}

/**
 * OCI-like 环境载体驱动接口（SRI Layer 3）。
 * 驱动只负责环境实例的拉起、双向 NDJSON `RpcChannel` 通道建立、工作区挂载、可选交互终端与生命周期管理，
 * 不关心 Agent、模型、工具、提示词或 SyncHub。
 */
export interface RuntimeEnvironmentDriver {
  readonly kind: RuntimeEnvironmentKind
  setCapabilityBridge(bridge: HostCapabilityBridge): void
  /** 准备阶段：在设置页完成镜像下载、独立只读运行时提取与环境盘初始化（不常驻运行） */
  prepare?(env: RuntimeEnvironment): Promise<RuntimeEnvironmentStatus>
  /** 离线导入本地镜像文件（如 `.erofs`），用于网络受限场景 */
  importImage?(distro: string, sourceFilePath: string): Promise<void>
  /** 可选：在目标运行环境中打开交互式 PTY 终端 */
  openTerminal?(
    env: RuntimeEnvironment,
    options: RuntimeTerminalOpenOptions
  ): Promise<RuntimeTerminalHandle>
  ensureRunning(env: RuntimeEnvironment): Promise<RpcChannel>
  getChannel(envId: string): RpcChannel | undefined
  runningEnvIds(): string[]
  mountWorkspace(
    env: RuntimeEnvironment,
    projectId: string,
    hostPath: string
  ): Promise<string | null>
  unmountWorkspace(envId: string, projectId: string): Promise<void>
  stop(envId: string): Promise<void>
  stopAll(): Promise<void>
  getStatus(envId: string): RuntimeEnvironmentStatus
  onStatusChange(listener: RuntimeStatusListener): () => void
}

/**
 * 运行环境驱动注册表：统一管理所有已注册的远程载体驱动，扇出状态变更并协调全局启停。
 */
export class RuntimeDriverRegistry {
  private readonly drivers = new Map<RuntimeEnvironmentKind, RuntimeEnvironmentDriver>()
  private readonly statusUnsubs = new Map<RuntimeEnvironmentKind, () => void>()
  private readonly listeners = new Set<RuntimeStatusListener>()
  private bridge: HostCapabilityBridge | null = null

  /** 注册驱动（同 kind 重复注册会替换旧驱动）；返回注销函数供测试隔离 */
  register(driver: RuntimeEnvironmentDriver): () => void {
    this.statusUnsubs.get(driver.kind)?.()
    this.drivers.set(driver.kind, driver)
    if (this.bridge) {
      driver.setCapabilityBridge(this.bridge)
    }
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

  all(): RuntimeEnvironmentDriver[] {
    return [...this.drivers.values()]
  }

  setCapabilityBridge(bridge: HostCapabilityBridge): void {
    this.bridge = bridge
    for (const driver of this.drivers.values()) {
      driver.setCapabilityBridge(bridge)
    }
  }

  onStatusChange(listener: RuntimeStatusListener): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  getStatusForEnv(env: RuntimeEnvironment): RuntimeEnvironmentStatus {
    if (env.id === HOST_ENVIRONMENT_ID || env.kind === 'host') {
      return { envId: env.id, phase: 'running', readiness: 'ready', mountedProjects: [] }
    }
    const driver = this.drivers.get(env.kind)
    if (!driver) {
      return { envId: env.id, phase: 'stopped', readiness: 'unprepared', mountedProjects: [] }
    }
    return driver.getStatus(env.id)
  }

  listStatuses(environments: RuntimeEnvironment[]): Record<string, RuntimeEnvironmentStatus> {
    const out: Record<string, RuntimeEnvironmentStatus> = {}
    for (const env of environments) {
      out[env.id] = this.getStatusForEnv(env)
    }
    return out
  }

  getChannelForEnv(env: RuntimeEnvironment): RpcChannel | undefined {
    return this.drivers.get(env.kind)?.getChannel(env.id)
  }

  runningEntries(): Array<{ kind: RuntimeEnvironmentKind; envId: string; channel: RpcChannel }> {
    const out: Array<{ kind: RuntimeEnvironmentKind; envId: string; channel: RpcChannel }> = []
    for (const driver of this.drivers.values()) {
      for (const envId of driver.runningEnvIds()) {
        const channel = driver.getChannel(envId)
        if (channel) {
          out.push({ kind: driver.kind, envId, channel })
        }
      }
    }
    return out
  }

  async stopAll(): Promise<void> {
    await Promise.allSettled([...this.drivers.values()].map((d) => d.stopAll()))
  }
}

export const runtimeDriverRegistry = new RuntimeDriverRegistry()
