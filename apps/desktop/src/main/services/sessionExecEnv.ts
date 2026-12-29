/**
 * 会话执行环境解析器（SRI v2 单一入口）。
 *
 * 所有执行环境统一由 `shuvix-execd`（SEP v1）驱动，区别仅在于部署与连接方式：
 *  - 默认执行环境（`HOST_ENVIRONMENT_ID`）：桌面为本机 `local` 驱动；配置了外部 `SHUVIX_DEFAULT_EXECD_URL`
 *    （如 Docker 双容器或开发机宿主机 `execd`）时为 `remote` 驱动；
 *  - 托管隔离环境（`unkernel`）：将默认执行环境的工作目录热挂载至 `/workspace/<mountKey>`。
 *
 * 工作目录不变量：
 *  - 项目目录与临时工作区恒定归属于当前实例的「默认执行环境」文件系统；
 *  - 仅 `workspaceMode === 'mounted'` 的隔离环境（如 `unkernel`）需要热挂载并做路径双向映射；
 *    `workspaceMode === 'native'`（`host` / `remote`）直接使用执行端原生路径。
 */
import { projectContextIdOf } from '@shuvix/chat-protocol/botSession'
import {
  HOST_ENVIRONMENT_ID,
  isIsolatedRuntimeEnv,
  workspaceModeOfEnv,
  type RuntimeEnvironmentKind,
  type RuntimeWorkspaceMode
} from '@shuvix/chat-protocol/runtimeEnvironment'
import {
  assertMountedGuestWorkspace,
  createWorkspacePathMapper,
  resolveSessionWorkingDirectory,
  resolveWorkspaceMountSpec,
  type WorkspaceMountSpec
} from '@shuvix/chat-protocol/sessionWorkspace'
import type { ExecClient, SysInfo } from '@shuvix/exec-client'
import { projectDao } from '../dao/projectDao'
import {
  getDefaultExecClient,
  getRemoteTempWorkspaceBase,
  getRemoteTempWorkspacePath,
  isExternalDefaultExecd
} from '../utils/execd/defaultExecClient'
import { getLocalExecClient } from '../utils/execd/localExecDriver'
import { getTempWorkspace, getTempWorkspaceBase } from '../utils/paths'
import { runtimeEnvStore } from './runtimeEnv'
import { runtimeDriverRegistry } from './runtimeEnv/driver'
import './runtimeEnv/remoteDriver'
import './runtimeEnv/unkernelManager'
import { sessionRecords } from './sessionRecords'

export interface ResolvedSessionExecEnv {
  readonly envId: string
  readonly kind: RuntimeEnvironmentKind
  readonly workspaceMode: RuntimeWorkspaceMode
  /** 该运行环境本身是否具备沙箱隔离语义（决定 `ask-on-command` 是否视为已沙箱隔离） */
  readonly isolated: boolean
  /**
   * 执行进程是否脱离控制面本地进程（`kind !== 'host'`）：
   * - `true`：不继承控制面 `process.env`、不套控制面 Seatbelt 沙箱、使用异步远端 `stat`/POSIX 路径；
   * - `false`：控制面同机 `local` 驱动。
   */
  readonly isRemote: boolean
  /** 远程工作目录（`mounted` 为 `/workspace/<mountKey>`；`remote` + `native` 为执行端原生工作目录；本机为 undefined） */
  readonly remoteCwd?: string
  /** 默认执行环境中的工作目录路径 */
  readonly hostCwd?: string
  readonly client: ExecClient
  readonly sysInfo: SysInfo | null
  /** 将默认执行环境路径映射到当前会话执行环境的路径空间（`native` 恒为透传） */
  readonly mapHostPath: (hostPath: string) => string
  /** 将当前会话执行环境路径映射回默认执行环境路径空间（`native` 恒为透传） */
  readonly mapGuestPath: (guestPath: string) => string
}

function safeTempWorkspaceBase(): string | undefined {
  if (isExternalDefaultExecd()) {
    return getRemoteTempWorkspaceBase()
  }
  try {
    return getTempWorkspaceBase()
  } catch {
    return undefined
  }
}

function resolveSessionMountSpec(
  sessionId: string,
  opts: { createTempDir: boolean; sysInfo?: SysInfo | null }
): WorkspaceMountSpec {
  const row = sessionRecords.findById(sessionId)
  const projectId = row ? projectContextIdOf(row) : undefined
  const projectPath = projectId ? projectDao.findById(projectId)?.path : undefined
  const useExternalDefault = isExternalDefaultExecd()
  const hostWorkingDirectory = resolveSessionWorkingDirectory({
    sessionId,
    projectPath,
    settingsWorkingDirectory: row?.settings?.workingDirectory,
    tempWorkspaceFor: (sid) =>
      useExternalDefault
        ? getRemoteTempWorkspacePath(sid, opts.sysInfo)
        : getTempWorkspace(sid, { create: opts.createTempDir })
  })
  return resolveWorkspaceMountSpec({
    hostWorkingDirectory,
    sessionId,
    projectId,
    tempWorkspaceBase: safeTempWorkspaceBase()
  })
}

/** 同步读取会话绑定的环境 ID（缺省为 `'host'`） */
export function sessionRuntimeEnvId(sessionId: string): string {
  if (typeof sessionRecords.pickSettings !== 'function') return HOST_ENVIRONMENT_ID
  try {
    const id = sessionRecords.pickSettings(sessionId, ['runtimeEnvId'])?.runtimeEnvId?.trim()
    return id || HOST_ENVIRONMENT_ID
  } catch {
    return HOST_ENVIRONMENT_ID
  }
}

/** 同步判断会话是否运行在非控制面本机的执行环境中（含外部默认 `remote` 与 `unkernel`） */
export function isSessionRemoteExecEnv(sessionId: string): boolean {
  const envId = sessionRuntimeEnvId(sessionId)
  if (envId !== HOST_ENVIRONMENT_ID) return true
  return isExternalDefaultExecd()
}

/** 同步判断会话绑定的远程环境是否已被删除（冻结为只读保护态） */
export function isMissingRuntimeEnv(sessionId: string): boolean {
  const envId = sessionRuntimeEnvId(sessionId)
  if (envId === HOST_ENVIRONMENT_ID) return false
  return !runtimeEnvStore.get(envId)
}

/** 同步推断远程会话的预期工作目录（供同步路径解析在首次异步握手前使用） */
export function expectedRemoteWorkspaceCwd(sessionId: string): string {
  try {
    const envId = sessionRuntimeEnvId(sessionId)
    const spec = resolveSessionMountSpec(sessionId, { createTempDir: false })
    if (envId === HOST_ENVIRONMENT_ID && isExternalDefaultExecd()) {
      return spec.hostPath
    }
    return spec.guestPath
  } catch {
    return `/workspace/session-${sessionId}`
  }
}

/** 会话的临时工作区即将被删除时，清理正在运行的挂载环境中的挂载点或外部执行环境里的临时目录 */
export async function unmountTempWorkspaceFromRuntimeEnvs(
  ownerSessionId: string,
  tempDirPath: string
): Promise<void> {
  if (isExternalDefaultExecd()) {
    try {
      const client = await getDefaultExecClient()
      await client.remove(tempDirPath, { recursive: true }).catch(() => undefined)
    } catch {
      // ignore remote cleanup errors when execd is unreachable
    }
    return
  }
  const spec = resolveWorkspaceMountSpec({
    hostWorkingDirectory: tempDirPath,
    sessionId: ownerSessionId,
    tempWorkspaceBase: safeTempWorkspaceBase()
  })
  const kinds = runtimeDriverRegistry.listKinds()
  await Promise.all(
    kinds.flatMap((kind) => {
      const driver = runtimeDriverRegistry.get(kind)
      if (!driver?.unmountWorkspace) return []
      return driver
        .runningEnvIds()
        .map((envId) => driver.unmountWorkspace!(envId, spec.mountKey).catch(() => undefined))
    })
  )
}

/** 解析会话对应的 SEP v1 `ExecClient` 与工作目录（本机、外部容器/宿主机与 Unkernel 同一套契约） */
export async function resolveSessionExecEnv(sessionId: string): Promise<ResolvedSessionExecEnv> {
  const envId = sessionRuntimeEnvId(sessionId)
  if (envId === HOST_ENVIRONMENT_ID) {
    const builtinEnv = runtimeEnvStore.get(HOST_ENVIRONMENT_ID)
    if (builtinEnv?.kind === 'remote') {
      const driver = runtimeDriverRegistry.get('remote')
      const client = driver ? await driver.ensureClient(builtinEnv) : await getDefaultExecClient()
      const row = sessionRecords.findById(sessionId)
      const projectId = row ? projectContextIdOf(row) : undefined
      const projectPath = projectId ? projectDao.findById(projectId)?.path : undefined
      const hasExplicitDir = Boolean(projectPath?.trim() || row?.settings?.workingDirectory?.trim())
      const remoteCwd = resolveSessionWorkingDirectory({
        sessionId,
        projectPath,
        settingsWorkingDirectory: row?.settings?.workingDirectory,
        tempWorkspaceFor: (sid) => getRemoteTempWorkspacePath(sid, client.info)
      })
      if (!hasExplicitDir) {
        await client.mkdir(remoteCwd, { recursive: true }).catch(() => undefined)
      }
      return {
        envId: HOST_ENVIRONMENT_ID,
        kind: 'remote',
        workspaceMode: 'native',
        isolated: isIsolatedRuntimeEnv(builtinEnv),
        isRemote: true,
        remoteCwd,
        hostCwd: remoteCwd,
        client,
        sysInfo: client.info,
        mapHostPath: (p) => p,
        mapGuestPath: (p) => p
      }
    }

    const client = await getLocalExecClient()
    return {
      envId: HOST_ENVIRONMENT_ID,
      kind: 'host',
      workspaceMode: 'native',
      isolated: false,
      isRemote: false,
      client,
      sysInfo: client.info,
      mapHostPath: (p) => p,
      mapGuestPath: (p) => p
    }
  }

  const env = runtimeEnvStore.get(envId)
  if (!env) {
    throw new Error(
      `Runtime environment "${envId}" no longer exists. This session is read-only until switched or recreated.`
    )
  }
  const driver = runtimeDriverRegistry.get(env.kind)
  if (!driver) {
    throw new Error(`No execution driver registered for runtime kind "${env.kind}"`)
  }

  const client = await driver.ensureClient(env)
  const workspaceMode = driver.workspaceMode ?? workspaceModeOfEnv(env)
  const isolated = isIsolatedRuntimeEnv(env)

  if (workspaceMode === 'native') {
    const row = sessionRecords.findById(sessionId)
    const projectId = row ? projectContextIdOf(row) : undefined
    const projectPath = projectId ? projectDao.findById(projectId)?.path : undefined
    const hasExplicitDir = Boolean(projectPath?.trim() || row?.settings?.workingDirectory?.trim())
    const remoteCwd = resolveSessionWorkingDirectory({
      sessionId,
      projectPath,
      settingsWorkingDirectory: row?.settings?.workingDirectory,
      tempWorkspaceFor: (sid) => getRemoteTempWorkspacePath(sid, client.info)
    })
    if (!hasExplicitDir) {
      await client.mkdir(remoteCwd, { recursive: true }).catch(() => undefined)
    }
    return {
      envId,
      kind: env.kind,
      workspaceMode: 'native',
      isolated,
      isRemote: env.kind !== 'host',
      remoteCwd,
      hostCwd: remoteCwd,
      client,
      sysInfo: client.info,
      mapHostPath: (p) => p,
      mapGuestPath: (p) => p
    }
  }

  if (!driver.mountWorkspace) {
    throw new Error(`Execution driver "${env.kind}" requires mountWorkspace for mounted mode`)
  }

  // `mounted` 模式（如 Unkernel）：强制将默认执行环境工作目录挂载至 `/workspace/<mountKey>`
  const spec = resolveSessionMountSpec(sessionId, { createTempDir: true, sysInfo: client.info })
  const mounted = await driver.mountWorkspace(env, spec.mountKey, spec.hostPath)
  const remoteCwd = assertMountedGuestWorkspace(mounted, spec.hostPath)
  const mapper = createWorkspacePathMapper(spec.hostPath, remoteCwd)

  return {
    envId,
    kind: env.kind,
    workspaceMode: 'mounted',
    isolated,
    isRemote: true,
    remoteCwd,
    hostCwd: spec.hostPath,
    client,
    sysInfo: client.info,
    mapHostPath: mapper.toGuest,
    mapGuestPath: mapper.toHost
  }
}
