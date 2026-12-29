/**
 * 工具层执行环境惰性桥接 —— 避免在模块加载期静态拖入 `sessionExecEnv` → `sessionRecords` / `dao/database.ts`，
 * 让只桩 `toolContext` 的工具单测不受 SQLite 初始化或 `utils/paths` 局部桩的影响；
 * 真实运行及显式 mock `sessionExecEnv` 的测试均走真实的 `resolveSessionExecEnv`。
 */
import { HOST_ENVIRONMENT_ID } from '@shuvix/chat-protocol/runtimeEnvironment'
import { getDefaultExecClient, isExternalDefaultExecd } from '../utils/execd/defaultExecClient'
import type { ResolvedSessionExecEnv } from '../services/sessionExecEnv'
import * as toolContext from '../services/toolContext'

export type { ResolvedSessionExecEnv }

type ToolContextRuntimeEnvBridge = {
  sessionRuntimeEnvId?: (sessionId: string) => string
  expectedRemoteWorkspaceCwd?: (sessionId: string) => string
}

export function toolRuntimeEnvId(sessionId: string): string {
  try {
    const fn = (toolContext as unknown as ToolContextRuntimeEnvBridge).sessionRuntimeEnvId
    return typeof fn === 'function' ? fn(sessionId) : HOST_ENVIRONMENT_ID
  } catch {
    return HOST_ENVIRONMENT_ID
  }
}

export function isToolRemoteExecEnv(sessionId: string): boolean {
  return toolRuntimeEnvId(sessionId) !== HOST_ENVIRONMENT_ID || isExternalDefaultExecd()
}

export function expectedToolRemoteCwd(sessionId: string): string {
  try {
    const fn = (toolContext as unknown as ToolContextRuntimeEnvBridge).expectedRemoteWorkspaceCwd
    return typeof fn === 'function' ? fn(sessionId) : `/workspace/session-${sessionId}`
  } catch {
    return `/workspace/session-${sessionId}`
  }
}

export async function resolveToolExecEnv(sessionId: string): Promise<ResolvedSessionExecEnv> {
  let mod: typeof import('../services/sessionExecEnv') | null = null
  try {
    mod = await import('../services/sessionExecEnv')
  } catch {
    mod = null
  }
  if (mod && typeof mod.resolveSessionExecEnv === 'function') {
    return await mod.resolveSessionExecEnv(sessionId)
  }
  const client = await getDefaultExecClient()
  const isExt = isExternalDefaultExecd()
  return {
    envId: HOST_ENVIRONMENT_ID,
    kind: isExt ? 'remote' : 'host',
    workspaceMode: 'native',
    isolated: false,
    isRemote: isExt,
    client,
    sysInfo: client.info,
    mapHostPath: (p) => p,
    mapGuestPath: (p) => p
  }
}
