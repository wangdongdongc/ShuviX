/**
 * 会话执行环境解析器（SRI v2 单一入口）。
 *
 * 将会话 ID 映射到它当前绑定的执行单元（本机 `shuvix-execd` 或远程 Unkernel/Docker/SSH 的 `shuvix-execd`）
 * 及其工作目录；所有 `execution: 'runtime'` 工具与 `<environment>` 提示词块共用本解析器。
 *
 * 核心不变量（由 `@shuvix/chat-protocol/sessionWorkspace` 跨端统一定义）：
 *  - 无论项目会话还是临时会话，工作目录永远是宿主机原生目录；
 *  - 绑定非宿主机运行环境时，**强制**将该宿主工作目录挂载进 `/workspace/<mountKey>`，
 *    绝不允许回退到运行环境内部盘（如 `/home/user`）作为持久化工作目录。
 */
import { projectContextIdOf } from '@shuvix/chat-protocol/botSession'
import { HOST_ENVIRONMENT_ID } from '@shuvix/chat-protocol/runtimeEnvironment'
import {
  assertMountedGuestWorkspace,
  createWorkspacePathMapper,
  resolveSessionWorkingDirectory,
  resolveWorkspaceMountSpec,
  type WorkspaceMountSpec
} from '@shuvix/chat-protocol/sessionWorkspace'
import type { ExecClient, SysInfo } from '@shuvix/exec-client'
import { projectDao } from '../dao/projectDao'
import { getLocalExecClient } from '../utils/execd/localExecDriver'
import { getTempWorkspace, getTempWorkspaceBase } from '../utils/paths'
import { runtimeEnvStore } from './runtimeEnv'
import { runtimeDriverRegistry } from './runtimeEnv/driver'
import './runtimeEnv/unkernelManager'
import { sessionRecords } from './sessionRecords'

export interface ResolvedSessionExecEnv {
  readonly envId: string
  readonly isRemote: boolean
  /** 远程工作目录（已挂载到 Guest `/workspace/<mountKey>`；本机为 undefined） */
  readonly remoteCwd?: string
  /** 宿主机工作目录（本机与远程一致） */
  readonly hostCwd?: string
  readonly client: ExecClient
  readonly sysInfo: SysInfo | null
  /**
   * 将宿主机路径映射到当前会话执行环境的路径空间：
   * - 本机 `host`：原样透传；
   * - 远程已挂载工作区：将位于已挂载宿主工作目录内的路径映射至 Guest 挂载点，其余原样返回。
   */
  readonly mapHostPath: (hostPath: string) => string
  /**
   * 将 Guest 挂载路径映射回宿主机路径空间（用于 ACL 判定、files.changed 事件、预览刷新）：
   * - 本机 `host`：原样透传；
   * - 远程已挂载工作区：将位于 Guest 挂载点内的路径映射回宿主机路径，其余原样返回。
   */
  readonly mapGuestPath: (guestPath: string) => string
}

function safeTempWorkspaceBase(): string | undefined {
  try {
    return getTempWorkspaceBase()
  } catch {
    return undefined
  }
}

function resolveSessionMountSpec(
  sessionId: string,
  opts: { createTempDir: boolean }
): WorkspaceMountSpec {
  const row = sessionRecords.findById(sessionId)
  const projectId = row ? projectContextIdOf(row) : undefined
  const projectPath = projectId ? projectDao.findById(projectId)?.path : undefined
  const hostWorkingDirectory = resolveSessionWorkingDirectory({
    sessionId,
    projectPath,
    settingsWorkingDirectory: row?.settings?.workingDirectory,
    tempWorkspaceFor: (sid) => getTempWorkspace(sid, { create: opts.createTempDir })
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

/** 同步判断会话绑定的远程环境是否已被删除（冻结为只读保护态） */
export function isMissingRuntimeEnv(sessionId: string): boolean {
  const envId = sessionRuntimeEnvId(sessionId)
  if (envId === HOST_ENVIRONMENT_ID) return false
  return !runtimeEnvStore.get(envId)
}

/** 同步推断远程会话的预期挂载工作目录（供同步路径解析在首次异步握手前使用） */
export function expectedRemoteWorkspaceCwd(sessionId: string): string {
  try {
    return resolveSessionMountSpec(sessionId, { createTempDir: false }).guestPath
  } catch {
    return `/workspace/session-${sessionId}`
  }
}

/** 会话的宿主机临时工作区即将被删除时，从正在运行的远程环境中尽力卸载其挂载点 */
export async function unmountTempWorkspaceFromRuntimeEnvs(
  ownerSessionId: string,
  tempDirPath: string
): Promise<void> {
  const spec = resolveWorkspaceMountSpec({
    hostWorkingDirectory: tempDirPath,
    sessionId: ownerSessionId,
    tempWorkspaceBase: safeTempWorkspaceBase()
  })
  const kinds = runtimeDriverRegistry.listKinds()
  await Promise.all(
    kinds.flatMap((kind) => {
      const driver = runtimeDriverRegistry.get(kind)
      if (!driver) return []
      return driver
        .runningEnvIds()
        .map((envId) => driver.unmountWorkspace(envId, spec.mountKey).catch(() => undefined))
    })
  )
}

/** 解析会话对应的 SEP v1 `ExecClient` 与工作目录（本机与远程同一套契约） */
export async function resolveSessionExecEnv(sessionId: string): Promise<ResolvedSessionExecEnv> {
  const envId = sessionRuntimeEnvId(sessionId)
  if (envId === HOST_ENVIRONMENT_ID) {
    const client = await getLocalExecClient()
    return {
      envId: HOST_ENVIRONMENT_ID,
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

  // 强制将当前会话的宿主机工作目录（项目目录或宿主机临时工作区）挂载至运行环境 `/workspace/<mountKey>`
  const spec = resolveSessionMountSpec(sessionId, { createTempDir: true })
  const mounted = await driver.mountWorkspace(env, spec.mountKey, spec.hostPath)
  const remoteCwd = assertMountedGuestWorkspace(mounted, spec.hostPath)
  const mapper = createWorkspacePathMapper(spec.hostPath, remoteCwd)

  return {
    envId,
    isRemote: true,
    remoteCwd,
    hostCwd: spec.hostPath,
    client,
    sysInfo: client.info,
    mapHostPath: mapper.toGuest,
    mapGuestPath: mapper.toHost
  }
}
