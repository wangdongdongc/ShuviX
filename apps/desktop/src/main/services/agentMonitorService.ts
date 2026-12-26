/**
 * 智能体监控服务（桌面薄适配层）—— 血缘分组、注意力排序、快照组装与详情查询全部复用
 * `@shuvix/agent-runtime` 共享核心（`agentMonitorCore.ts`）。
 */
import {
  getAgentRuntimeDetailCore,
  listAgentRuntimesCore,
  orderByLineage
} from '@shuvix/agent-runtime'
import type { AgentMonitorEntry } from '@shuvix/chat-protocol/types/agentMonitor'
import type { AgentRuntimeInfo } from '@shuvix/chat-protocol/chatApi'
import { HOST_ENVIRONMENT_ID } from '@shuvix/chat-protocol/runtimeEnvironment'
import { agentManager } from '../agents/AgentManager'
import { providerDao } from '../dao/providerDao'
import { createLogger } from '../logger'
import { agentService } from './agentService'
import { runtimeEnvStore } from './runtimeEnv'
import { sessionRuntimeEnvId } from './sessionExecEnv'
import { peekSessionHost } from './sessionHost'
import { sessionRecords } from './sessionRecords'
import { sessionService } from './sessionService'

const log = createLogger('AgentMonitor')

export { orderByLineage }

/** 根档案显示名的缓存（档案表要扫用户目录；轮询每秒一次，显示名几乎不变） */
const DISPLAY_NAME_TTL_MS = 5_000
let displayNames: { readonly at: number; readonly names: Map<string, string> } | undefined

function profileDisplayName(profileName: string): string {
  const now = Date.now()
  if (displayNames === undefined || now - displayNames.at > DISPLAY_NAME_TTL_MS) {
    displayNames = { at: now, names: new Map() }
  }
  const cached = displayNames.names.get(profileName)
  if (cached !== undefined) return cached
  let name = profileName
  try {
    name = agentService.getProfile(profileName)?.displayName?.trim() || profileName
  } catch (err) {
    log.warn(`resolving the display name of profile ${profileName} failed: ${err}`)
  }
  displayNames.names.set(profileName, name)
  return name
}

/** 仅供单测：丢掉显示名缓存 */
export function resetAgentMonitorCachesForTests(): void {
  displayNames = undefined
}

export async function listAgentRuntimes(): Promise<AgentMonitorEntry[]> {
  return await listAgentRuntimesCore({
    host: peekSessionHost(),
    getSessionTitle: (sessionId) => sessionRecords.pick(sessionId, ['title'])?.title,
    getProviderName: (id) => (id ? providerDao.pick(id, ['name'])?.name : undefined) ?? id,
    getProfileDisplayName: profileDisplayName,
    getRuntimeEnvName: (sessionId) => {
      const envId = sessionRuntimeEnvId(sessionId)
      return envId !== HOST_ENVIRONMENT_ID ? runtimeEnvStore.get(envId)?.name : undefined
    },
    onSnapshotError: (sessionId, err) =>
      log.warn(`reading the monitor snapshot of session ${sessionId} failed: ${err}`)
  })
}

export async function getAgentRuntimeDetail(agentId: string): Promise<AgentRuntimeInfo | null> {
  return await getAgentRuntimeDetailCore(agentId, {
    host: peekSessionHost(),
    getRootRuntimeInfo: async (id) => {
      const session = sessionService.getAgentSession(id)
      return session ? await session.getRuntimeInfo() : undefined
    },
    getFallbackRuntimeInfo: async (id) =>
      agentManager.has(id) ? await agentManager.getRuntimeInfo(id) : null
  })
}
