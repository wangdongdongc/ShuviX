/**
 * 执行环境（Runtime Environment）共享契约。
 *
 * 所有执行环境底层统一由 `shuvix-execd`（SEP v1）驱动，区别仅在于 `shuvix-execd` 的部署形态与连接方式：
 * - `'host'`：本机子进程（控制面直接 `spawn(shuvix-execd --stdio)`，桌面端默认执行环境）；
 * - `'remote'`：外部常驻 `shuvix-execd`（独立持久化执行容器或宿主机/远端守护进程，经 TCP/Unix Socket + PSK 连接）；
 * - `'unkernel'`：由控制面托管的 Unkernel（Wasm Linux）沙箱实例，通过热挂载接入默认执行环境的工作目录。
 */

/** 内置默认运行环境的固定 ID（保持 `'host'` 字符串值以兼容历史会话 `settings.runtimeEnvId`） */
export const HOST_ENVIRONMENT_ID = 'host' as const

/** 全局默认运行环境的 settings 键（缺省 = HOST_ENVIRONMENT_ID） */
export const DEFAULT_RUNTIME_ENV_SETTING_KEY = 'runtime.defaultEnvironmentId' as const

export type RuntimeEnvironmentKind = 'host' | 'remote' | 'unkernel'

/**
 * 工作区归属模式：
 * - `'native'`：项目目录与临时工作区原生存在于该执行环境的文件系统内（`host`、`remote`）；
 * - `'mounted'`：工作区源自默认执行环境，需由驱动热挂载至 `/workspace/<mountKey>`（`unkernel`）。
 */
export type RuntimeWorkspaceMode = 'native' | 'mounted'

/** Unkernel 基础镜像标识（由 ShuviX 按需下载并缓存） */
export type UnkernelDistroId = 'alpine'

/** Unkernel Guest 外网访问模式（不影响 AF_VSOCK 宿主机受保护通道） */
export type UnkernelNetworkMode = 'none' | 'host-proxy'

/** 宿主机工作目录挂载到 Unkernel 内的权限（强制挂载，不允许不挂载） */
export type UnkernelMountMode = 'rw' | 'ro'

/** 通过受保护控制面通道向运行环境开放的可选能力（大模型、知识库与资料库恒由控制面提供） */
export interface EnvironmentCapabilities {
  /** 所有 MCP 工具（内置与外部）统一走控制面通道代理 */
  mcpViaHost: boolean
}

export interface UnkernelEnvConfig {
  distro: UnkernelDistroId
  /** Guest 内存上限（MiB） */
  memoryMiB: number
  /** 环境专属持久 ext4 数据盘上限（MiB） */
  diskSizeMiB: number
  networkMode: UnkernelNetworkMode
  mountMode: UnkernelMountMode
}

/**
 * 外部 `shuvix-execd` 执行节点的公开配置元数据（不含 PSK / authToken 等敏感凭据）。
 */
export interface RemoteExecdEnvConfig {
  /** 连接端点（`tcp://host:port` 或 `unix:///path/to/execd.sock`） */
  endpoint: string
  /** 鉴权方式指示（仅用于 UI 展示，凭据本身永不下发至渲染进程） */
  authMode: 'psk' | 'token' | 'none'
  /**
   * 该执行环境本身是否视为沙箱隔离边界（影响 `ask-on-command` 等命令审批策略）：
   * - 宿主机 `shuvix-execd` 通常为 `false`（直接作用于用户本机，沿用常规命令审批）；
   * - 独立隔离执行容器可按需显式设为 `true`。
   */
  isolated: boolean
  /** 可选固定工作区根目录（来自执行端或控制面配置） */
  workspaceRoot?: string
  /** 可选临时会话目录根（缺省使用执行端 `sys.hello` 返回的 `temp_dir`） */
  tempDir?: string
}

export interface RuntimeEnvironment {
  id: string
  name: string
  kind: RuntimeEnvironmentKind
  /** 内置默认环境不可编辑、不可删除 */
  builtin: boolean
  /** 仅 kind === 'unkernel' 时存在 */
  config?: UnkernelEnvConfig
  /** 仅 kind === 'remote' 时存在 */
  remoteConfig?: RemoteExecdEnvConfig
  /**
   * 该运行环境是否自带隔离沙箱语义（缺省：`unkernel` 为 `true`，`host` 为 `false`，`remote` 取 `remoteConfig.isolated`）。
   */
  isolated?: boolean
  capabilities: EnvironmentCapabilities
  createdAt: number
  updatedAt: number
}

export interface RuntimeEnvironmentCreateParams {
  name: string
  kind: 'unkernel'
  config?: Partial<UnkernelEnvConfig>
  capabilities?: Partial<EnvironmentCapabilities>
  /** 创建后是否立即设为新会话默认运行环境 */
  setAsDefault?: boolean
}

export interface RuntimeEnvironmentUpdateParams {
  id: string
  name?: string
  config?: Partial<UnkernelEnvConfig>
  capabilities?: Partial<EnvironmentCapabilities>
}

export const DEFAULT_ENVIRONMENT_CAPABILITIES: Readonly<EnvironmentCapabilities> = {
  mcpViaHost: true
}

export const DEFAULT_UNKERNEL_CONFIG: Readonly<UnkernelEnvConfig> = {
  distro: 'alpine',
  memoryMiB: 2048,
  diskSizeMiB: 1024,
  networkMode: 'host-proxy',
  mountMode: 'rw'
}

export const UNKERNEL_MEMORY_PRESETS = [256, 512, 1024, 2048, 4096] as const
export const UNKERNEL_DISK_PRESETS = [512, 1024, 2048, 4096] as const

/** 按环境定义计算工作区归属模式 */
export function workspaceModeOfEnv(env: Pick<RuntimeEnvironment, 'kind'>): RuntimeWorkspaceMode {
  return env.kind === 'unkernel' ? 'mounted' : 'native'
}

/** 按环境定义计算是否具备沙箱隔离语义 */
export function isIsolatedRuntimeEnv(
  env: Pick<RuntimeEnvironment, 'kind' | 'isolated' | 'remoteConfig'>
): boolean {
  if (typeof env.isolated === 'boolean') return env.isolated
  if (env.kind === 'unkernel') return true
  if (env.kind === 'remote') return env.remoteConfig?.isolated === true
  return false
}

export type RuntimeEnvironmentPhase = 'stopped' | 'downloading' | 'booting' | 'running' | 'error'

/** 运行环境准备态（与运行态分离：准备仅在设置页完成，会话启动期纯离线秒级冷启） */
export type RuntimeEnvironmentReadiness = 'unprepared' | 'preparing' | 'ready' | 'error'

export interface RuntimeEnvironmentStatus {
  envId: string
  phase: RuntimeEnvironmentPhase
  /** 资源与磁盘是否已准备就绪（默认环境恒为 'ready'；自定义环境缺省按 'ready' 兼容旧调用方） */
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
