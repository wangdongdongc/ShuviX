/**
 * 会话执行环境解析器（SRI v2 单一入口）。
 *
 * 将会话 ID 映射到它当前绑定的执行单元（本机 `shuvix-execd` 或远程 Unkernel/Docker/SSH 的 `shuvix-execd`）
 * 及其工作目录；所有 `execution: 'runtime'` 工具与 `<environment>` 提示词块共用本解析器。
 */
import { isAbsolute, posix as posixPath, relative } from 'node:path'
import { HOST_ENVIRONMENT_ID } from '@shuvix/chat-protocol/runtimeEnvironment'
import type { ExecClient, SysInfo } from '@shuvix/exec-client'
import { projectContextIdOf } from '@shuvix/chat-protocol/botSession'
import { getLocalExecClient } from '../utils/execd/localExecDriver'
import { runtimeEnvStore } from './runtimeEnv'
import { runtimeDriverRegistry } from './runtimeEnv/driver'
import './runtimeEnv/unkernelManager'
import { sessionRecords } from './sessionRecords'

export interface ResolvedSessionExecEnv {
  readonly envId: string
  readonly isRemote: boolean
  /** 远程工作目录（本机为 undefined，由调用方继续使用本地 projectConfig.workingDirectory） */
  readonly remoteCwd?: string
  readonly client: ExecClient
  readonly sysInfo: SysInfo | null
  /**
   * 将宿主机路径映射到当前会话执行环境的路径空间：
   * - 本机 `host`：原样透传；
   * - 远程已挂载工作区：仅将位于已挂载项目根目录内部（不含前缀碰撞与 `..` 逃逸）的路径映射至 Guest 挂载点，其余原样返回。
   */
  readonly mapHostPath: (hostPath: string) => string
}

function buildHostPathMapper(
  mountedHostRoot?: string,
  mountedGuestRoot?: string
): (hostPath: string) => string {
  if (!mountedHostRoot || !mountedGuestRoot) {
    return (p: string) => p
  }
  return (hostPath: string): string => {
    const rel = relative(mountedHostRoot, hostPath)
    if (rel === '') return mountedGuestRoot
    if (rel === '..' || rel.startsWith('../') || rel.startsWith('..\\') || isAbsolute(rel)) {
      return hostPath
    }
    const relPosix = rel.split('\\').join('/')
    return posixPath.join(mountedGuestRoot, relPosix)
  }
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

/** 同步推断远程会话的预期初始工作目录（供同步路径解析在首次异步握手前使用） */
export function expectedRemoteWorkspaceCwd(sessionId: string): string {
  try {
    const row = sessionRecords.findById(sessionId)
    const projectId = row ? projectContextIdOf(row) : undefined
    if (projectId) {
      return `/workspace/${projectId}`
    }
  } catch {
    // ignore
  }
  return '/home/user'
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
      mapHostPath: (p) => p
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

  // 若会话关联项目且项目有宿主机目录，按环境配置挂载并落到 `/workspace/<projectId>`
  let remoteCwd = client.info?.home_dir || '/home/user'
  let mountedHostRoot: string | undefined
  let mountedGuestRoot: string | undefined
  try {
    const row = sessionRecords.findById(sessionId)
    const projectId = row ? projectContextIdOf(row) : undefined
    if (projectId) {
      const { projectDao } = await import('../dao/projectDao')
      const project = projectDao.findById(projectId)
      if (project?.path) {
        const mounted = await driver.mountWorkspace(env, projectId, project.path)
        if (mounted) {
          remoteCwd = mounted
          mountedHostRoot = project.path
          mountedGuestRoot = mounted
        }
      }
    }
  } catch {
    // 找不到项目或未挂载时安全落到环境默认家目录
  }

  return {
    envId,
    isRemote: true,
    remoteCwd,
    client,
    sysInfo: client.info,
    mapHostPath: buildHostPathMapper(mountedHostRoot, mountedGuestRoot)
  }
}
