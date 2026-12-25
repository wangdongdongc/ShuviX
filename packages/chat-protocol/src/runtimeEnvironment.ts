/**
 * 实验性运行环境（Runtime Environment）共享契约。
 *
 * 运行环境决定一整套 `@shuvix/agent-runtime` 部署并运行在何处：
 * - `'host'`（内置默认）：直接运行在当前宿主机进程内；
 * - `'unikernel'`：运行在由 ShuviX 内置 Node 托管的 Unkernel（Wasm Linux）实例中，
 *   按运行环境共享实例、会话存储由宿主机托管、大模型 / 知识库 / 资料库 / MCP 经受保护通道提供。
 */

/** 内置宿主机运行环境的固定 ID */
export const HOST_ENVIRONMENT_ID = 'host' as const

/** 全局默认运行环境的 settings 键（缺省 = HOST_ENVIRONMENT_ID） */
export const DEFAULT_RUNTIME_ENV_SETTING_KEY = 'runtime.defaultEnvironmentId' as const

export type RuntimeEnvironmentKind = 'host' | 'unikernel'

/** Unkernel 基础镜像标识（由 ShuviX 按需下载并缓存） */
export type UnikernelDistroId = 'alpine'

/** Unkernel Guest 外网访问模式（不影响 AF_VSOCK 宿主机受保护通道） */
export type UnikernelNetworkMode = 'none' | 'host-proxy'

/** 宿主机工作目录挂载到 Unkernel 内的权限（强制挂载，不允许不挂载） */
export type UnikernelMountMode = 'rw' | 'ro'

/** 通过受保护宿主机通道向运行环境开放的可选能力（大模型、知识库与资料库恒由宿主机提供） */
export interface EnvironmentCapabilities {
  /** 所有 MCP 工具（内置与外部）统一走宿主机通道代理 */
  mcpViaHost: boolean
}

export interface UnikernelEnvConfig {
  distro: UnikernelDistroId
  /** Guest 内存上限（MiB） */
  memoryMiB: number
  /** 环境专属持久 ext4 数据盘上限（MiB） */
  diskSizeMiB: number
  networkMode: UnikernelNetworkMode
  mountMode: UnikernelMountMode
}

export interface RuntimeEnvironment {
  id: string
  name: string
  kind: RuntimeEnvironmentKind
  /** 内置环境不可编辑、不可删除 */
  builtin: boolean
  /** 仅 kind === 'unikernel' 时存在 */
  config?: UnikernelEnvConfig
  capabilities: EnvironmentCapabilities
  createdAt: number
  updatedAt: number
}

export interface RuntimeEnvironmentCreateParams {
  name: string
  kind: 'unikernel'
  config?: Partial<UnikernelEnvConfig>
  capabilities?: Partial<EnvironmentCapabilities>
  /** 创建后是否立即设为新会话默认运行环境 */
  setAsDefault?: boolean
}

export interface RuntimeEnvironmentUpdateParams {
  id: string
  name?: string
  config?: Partial<UnikernelEnvConfig>
  capabilities?: Partial<EnvironmentCapabilities>
}

export const DEFAULT_ENVIRONMENT_CAPABILITIES: Readonly<EnvironmentCapabilities> = {
  mcpViaHost: true
}

export const DEFAULT_UNIKERNEL_CONFIG: Readonly<UnikernelEnvConfig> = {
  distro: 'alpine',
  memoryMiB: 2048,
  diskSizeMiB: 1024,
  networkMode: 'host-proxy',
  mountMode: 'rw'
}

export const UNIKERNEL_MEMORY_PRESETS = [256, 512, 1024, 2048, 4096] as const
export const UNIKERNEL_DISK_PRESETS = [512, 1024, 2048, 4096] as const

export type RuntimeEnvironmentPhase = 'stopped' | 'downloading' | 'booting' | 'running' | 'error'

/** 运行环境准备态（与运行态分离：准备仅在设置页完成，会话启动期纯离线秒级冷启） */
export type RuntimeEnvironmentReadiness = 'unprepared' | 'preparing' | 'ready' | 'error'

export interface RuntimeEnvironmentStatus {
  envId: string
  phase: RuntimeEnvironmentPhase
  /** 资源与磁盘是否已准备就绪（宿主机恒为 'ready'；自定义环境缺省按 'ready' 兼容旧调用方） */
  readiness?: RuntimeEnvironmentReadiness
  /** 准备阶段实时进度说明（如下载镜像百分比、提取隔离运行时等） */
  prepareDetail?: string
  /** 准备阶段失败原因 */
  prepareError?: string
  /** 可选运行阶段说明 */
  detail?: string
  error?: string
  startedAt?: number
  /** 已热挂载到 Guest /workspace/<projectId> 的项目 ID 列表 */
  mountedProjects: string[]
}
