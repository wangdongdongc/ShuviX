/**
 * ShuviX Runtime Interface (SRI) Layer 2 —— 统一会话运行时路由器（SessionRuntimeRouter）。
 *
 * 所有上层消费方（`DefaultChatGateway`、`messageService`、`agentSession`、`agentMonitorService`）
 * 统一经本模块判断会话归属并转发远程操作，不再各自散落 `boundEnvId` 或 `unkernel` 分支：
 *  - 本地宿主机（`host` / 未绑定）：`isRemoteSession(sessionId)` 同步返回 `false`，零额外开销，
 *    也不会在单测环境提前触发 `runtimeEnvHostBridge` 加载；
 *  - 任意已注册的远程运行环境（Unkernel / 未来的 Docker / SSH / VM）：按需加载 `runtimeEnvHostBridge`
 *    经 `runtimeDriverRegistry` 统一调度。
 */
import type { AgentMonitorRow, SubmitResult } from '@shuvix/agent-runtime'
import type { AgentRuntimeInfo } from '@shuvix/chat-protocol/chatApi'
import { HOST_ENVIRONMENT_ID } from '@shuvix/chat-protocol/runtimeEnvironment'
import type { ChatMessage } from '@shuvix/chat-protocol/types/chatMessage'
import type { SessionView } from '@shuvix/chat-protocol/types/sessionView'
import { runtimeEnvStore } from './runtimeEnv'
import { sessionRecords } from './sessionRecords'

async function loadBridge(): Promise<typeof import('./runtimeEnvHostBridge')> {
  return await import('./runtimeEnvHostBridge')
}

export class SessionRuntimeRouter {
  /** 同步判断会话是否绑定了非本机的远程运行环境 */
  isRemoteSession(sessionId: string): boolean {
    if (typeof sessionRecords.pickSettings !== 'function') return false
    try {
      const envId = sessionRecords.pickSettings(sessionId, ['runtimeEnvId'])?.runtimeEnvId
      return !!envId && envId !== HOST_ENVIRONMENT_ID
    } catch {
      return false
    }
  }

  /** 判断会话绑定的远程运行环境是否已被删除（冻结为只读态，拒绝发消息与回退） */
  isMissingRuntimeEnv(sessionId: string): boolean {
    if (typeof sessionRecords.pickSettings !== 'function') return false
    try {
      const envId = sessionRecords.pickSettings(sessionId, ['runtimeEnvId'])?.runtimeEnvId
      if (!envId || envId === HOST_ENVIRONMENT_ID) return false
      return !runtimeEnvStore.get(envId)
    } catch {
      return false
    }
  }

  async promptRemote(
    sessionId: string,
    text: string,
    initialView?: SessionView
  ): Promise<SubmitResult> {
    const bridge = await loadBridge()
    return await bridge.promptInRemoteEnv(sessionId, text, initialView)
  }

  async createAgentRemote(sessionId: string): Promise<AgentRuntimeInfo | null> {
    const bridge = await loadBridge()
    return await bridge.createAgentInRemoteEnv(sessionId)
  }

  async abortRemote(sessionId: string): Promise<void> {
    if (!this.isRemoteSession(sessionId)) return
    const bridge = await loadBridge()
    await bridge.abortInRemoteEnv(sessionId)
  }

  async destroyAgentRemote(sessionId: string): Promise<void> {
    if (!this.isRemoteSession(sessionId)) return
    const bridge = await loadBridge()
    await bridge.destroyAgentInRemoteEnv(sessionId)
  }

  async getRemoteRuntimeInfo(sessionId: string): Promise<AgentRuntimeInfo | null> {
    if (!this.isRemoteSession(sessionId)) return null
    const bridge = await loadBridge()
    return await bridge.getRemoteRuntimeInfo(sessionId)
  }

  /** 若会话当前正由远程运行环境持有，返回其最新消息投影；否则返回 undefined */
  async getMessagesIfRemoteActive(sessionId: string): Promise<ChatMessage[] | undefined> {
    if (!this.isRemoteSession(sessionId)) return undefined
    const bridge = await loadBridge()
    return bridge.getRemoteSessionMessages(sessionId)
  }

  /**
   * 若会话当前正由远程运行环境持有，直接在 Guest 侧执行回退并返回结果；
   * 返回 `undefined` 表示该会话未在远程活跃，调用方可安全走宿主机本地回退。
   */
  async rollbackIfRemoteActive(
    sessionId: string,
    entryId: number,
    keep: boolean
  ): Promise<boolean | undefined> {
    if (!this.isRemoteSession(sessionId)) return undefined
    const bridge = await loadBridge()
    if (!bridge.isActiveInRemoteEnv(sessionId)) return undefined
    return await bridge.rollbackInRemoteEnv(sessionId, entryId, keep)
  }

  /** 清空/删除会话前释放远程运行环境句柄与代管存储 */
  async closeIfRemote(sessionId: string): Promise<void> {
    if (!this.isRemoteSession(sessionId)) return
    const bridge = await loadBridge()
    await bridge.closeSessionInRemoteEnv(sessionId)
  }

  /** 汇总所有活跃远程运行环境的 Agent 监视器快照 */
  async listRemoteMonitorRows(): Promise<
    Array<{ envId: string; envName: string; row: AgentMonitorRow }>
  > {
    const bridge = await loadBridge()
    return await bridge.listRemoteMonitorRows()
  }
}

export const sessionRuntimeRouter = new SessionRuntimeRouter()
