/**
 * 默认执行环境（Primary / Default Execution Environment）统一入口（零 services/ 依赖）。
 *
 * - 桌面 / 本机模式（未配置 `SHUVIX_DEFAULT_EXECD_URL`）：走 `localExecManager`（本机 `shuvix-execd --stdio`）；
 * - 外部执行环境模式（已配置 `SHUVIX_DEFAULT_EXECD_URL`，如 Docker 双容器或开发机宿主机 `execd`）：
 *   走 `remoteExecPool` 经 TCP/Unix Socket + PSK 连接外部常驻 `shuvix-execd`。
 */
import { posix as posixPath } from 'node:path'
import { HOST_ENVIRONMENT_ID } from '@shuvix/chat-protocol/runtimeEnvironment'
import { sanitizeWorkspaceMountKey } from '@shuvix/chat-protocol/sessionWorkspace'
import type { ExecClient, SysInfo } from '@shuvix/exec-client'
import { hasExternalDefaultExecd, resolveDefaultExecdConfig } from './defaultExecdConfig'
import { getLocalExecClient, localExecManager, stopLocalExecClient } from './localExecDriver'
import { remoteExecPool } from './remoteExecPool'

export function isExternalDefaultExecd(): boolean {
  return hasExternalDefaultExecd()
}

export async function getDefaultExecClient(): Promise<ExecClient> {
  const remoteCfg = resolveDefaultExecdConfig()
  if (remoteCfg) {
    return await remoteExecPool.ensureClient(HOST_ENVIRONMENT_ID, {
      endpoint: remoteCfg.endpoint,
      pskHex: remoteCfg.pskHex,
      authToken: remoteCfg.authToken
    })
  }
  return await getLocalExecClient()
}

export function peekDefaultExecSysInfo(): SysInfo | null {
  if (hasExternalDefaultExecd()) {
    return remoteExecPool.peekSysInfo(HOST_ENVIRONMENT_ID)
  }
  return localExecManager?.peekSysInfo?.() ?? null
}

/**
 * 外部默认执行环境下的临时工作区根目录：
 * 优先取 `SHUVIX_DEFAULT_EXECD_TEMP_DIR`，其次取 `sys.hello` 返回的 `temp_dir`，兜底 `/tmp`。
 */
export function getRemoteTempWorkspaceBase(sysInfo?: SysInfo | null): string {
  const cfg = resolveDefaultExecdConfig()
  if (cfg?.tempDir) return cfg.tempDir
  const info = sysInfo ?? peekDefaultExecSysInfo()
  const baseTemp = info?.temp_dir?.trim() || '/tmp'
  return posixPath.join(baseTemp, 'shuvix-temp-workspace')
}

export function getRemoteTempWorkspacePath(sessionId: string, sysInfo?: SysInfo | null): string {
  const safeId = sanitizeWorkspaceMountKey(sessionId)
  return posixPath.join(getRemoteTempWorkspaceBase(sysInfo), safeId)
}

export async function stopDefaultExecClient(): Promise<void> {
  await Promise.all([stopLocalExecClient(), remoteExecPool.disconnect(HOST_ENVIRONMENT_ID)])
}
