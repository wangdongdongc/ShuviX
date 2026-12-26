/**
 * `agentMonitorCore` —— 智能体监控业务核心（桌面与 iOS 单一真源）。
 *
 * 负责：
 * - 汇总打开会话中所有根 agent 与派生 / hook agent 的运行快照（只用 `host.get`，绝不 `open` / `peek`）
 * - 补齐会话标题、根档案显示名、自定义 provider 名称与可选执行环境名称
 * - 按 `rootSessionId` 血缘分组、组间按最需注意排序（运行中优先，次按最近活动倒序）、组内 DFS 父→子排序
 * - 按 `agentId` 按需读取根 agent 或派生 agent 的完整运行时快照
 */
import type { AgentMonitorEntry } from '@shuvix/chat-protocol/types/agentMonitor'
import type { AgentRuntimeInfo } from '@shuvix/chat-protocol/chatApi'
import { SessionClosedError, type DurableSession } from '../durable/durableSession'
import type { AgentMonitorRow } from '../durable/monitorSnapshot'
import type { SessionHost } from '../durable/sessionHost'

export interface AgentMonitorListPorts {
  host: Pick<SessionHost, 'openSessionIds' | 'get'> | undefined
  getSessionTitle: (sessionId: string) => string | undefined
  getProviderName: (providerId: string) => string
  getProfileDisplayName: (profileName: string) => string
  getRuntimeEnvName?: (sessionId: string) => string | undefined
  onSnapshotError?: (sessionId: string, error: unknown) => void
}

export interface AgentMonitorDetailPorts {
  host: Pick<SessionHost, 'openSessionIds' | 'get'> | undefined
  /**
   * 可选：宿主自定义的根会话详情解析（桌面经 `sessionService.getAgentSession(agentId)`）。
   * 返回 `undefined` 表示未命中，继续按打开会话与派生目录查找。
   */
  getRootRuntimeInfo?: (agentId: string) => Promise<AgentRuntimeInfo | null | undefined>
  /** 可选：兜底查询（桌面 `agentManager`） */
  getFallbackRuntimeInfo?: (agentId: string) => Promise<AgentRuntimeInfo | null>
}

async function snapshotOf(
  host: Pick<SessionHost, 'get'>,
  sessionId: string,
  onSnapshotError?: (sessionId: string, error: unknown) => void
): Promise<AgentMonitorRow[]> {
  const session: DurableSession | undefined = host.get(sessionId)
  if (session === undefined || session.closed) return []
  try {
    return await session.monitorSnapshot()
  } catch (err) {
    if (!(err instanceof SessionClosedError) && !session.closed) {
      onSnapshotError?.(sessionId, err)
    }
    return []
  }
}

/** 「最该被注意」：先跑着的，再按最近活动倒序 */
function compareAttention(a: AgentMonitorEntry, b: AgentMonitorEntry): number {
  const running = (e: AgentMonitorEntry): number =>
    e.phase === 'turn' || e.phase === 'compaction' ? 0 : 1
  return running(a) - running(b) || b.lastActivityAt - a.lastActivityAt
}

/** 整组的排序键 = 组内最强的一条 */
function strongest(members: readonly AgentMonitorEntry[]): AgentMonitorEntry {
  return members.reduce((best, entry) => (compareAttention(entry, best) < 0 ? entry : best))
}

/** 组内血缘序：父在前、子紧随，同一父下的兄弟之间照旧按注意力排 */
function orderGroup(members: AgentMonitorEntry[]): AgentMonitorEntry[] {
  const present = new Set(members.map((entry) => entry.agentId))
  const children = new Map<string, AgentMonitorEntry[]>()
  const tops: AgentMonitorEntry[] = []
  for (const entry of members) {
    const parentId = entry.parentAgentId
    if (parentId && parentId !== entry.agentId && present.has(parentId)) {
      const siblings = children.get(parentId)
      if (siblings) siblings.push(entry)
      else children.set(parentId, [entry])
    } else tops.push(entry)
  }

  const ordered: AgentMonitorEntry[] = []
  const seen = new Set<string>()
  const visit = (entry: AgentMonitorEntry): void => {
    if (seen.has(entry.agentId)) return
    seen.add(entry.agentId)
    ordered.push(entry)
    for (const child of (children.get(entry.agentId) ?? []).sort(compareAttention)) visit(child)
  }
  for (const top of tops.sort(compareAttention)) visit(top)
  for (const entry of [...members].sort(compareAttention)) visit(entry)
  return ordered
}

/**
 * 血缘分组排序：按 `rootSessionId` 分组，组间按最强注意力排，组内按父→子 DFS 排。
 */
export function orderByLineage(entries: readonly AgentMonitorEntry[]): AgentMonitorEntry[] {
  const groups = new Map<string, AgentMonitorEntry[]>()
  for (const entry of entries) {
    const group = groups.get(entry.rootSessionId)
    if (group) group.push(entry)
    else groups.set(entry.rootSessionId, [entry])
  }

  return [...groups.values()]
    .sort((a, b) => compareAttention(strongest(a), strongest(b)))
    .flatMap(orderGroup)
}

/** 打开着的会话里的全部 agent，按血缘分组、组间按「最该被注意」排序 */
export async function listAgentRuntimesCore(
  ports: AgentMonitorListPorts
): Promise<AgentMonitorEntry[]> {
  const { host } = ports
  if (host === undefined) return []

  const titles = new Map<string, string | undefined>()
  const titleOf = (sessionId: string): string | undefined => {
    if (!titles.has(sessionId)) titles.set(sessionId, ports.getSessionTitle(sessionId))
    return titles.get(sessionId)
  }

  const providerNames = new Map<string, string>()
  const providerName = (id: string): string => {
    let name = providerNames.get(id)
    if (name === undefined) {
      name = ports.getProviderName(id)
      providerNames.set(id, name)
    }
    return name
  }

  const entries: AgentMonitorEntry[] = []
  for (const sessionId of host.openSessionIds()) {
    const rows = await snapshotOf(host, sessionId, ports.onSnapshotError)
    for (const row of rows) {
      const { conversationId: _conversationId, displayName, ...rest } = row
      const title = titleOf(row.rootSessionId)
      const envName = ports.getRuntimeEnvName?.(row.rootSessionId)
      const baseDisplay =
        row.kind === 'root' ? ports.getProfileDisplayName(row.profileName) : (displayName ?? '')
      entries.push({
        ...rest,
        displayName:
          envName && baseDisplay ? `${baseDisplay} · ${envName}` : (envName ?? baseDisplay),
        ...(envName ? { runtimeEnvName: envName } : {}),
        model: { ...row.model, provider: providerName(row.model.provider) },
        ...(title === undefined ? {} : { rootSessionTitle: title })
      })
    }
  }
  return orderByLineage(entries)
}

/**
 * 单个 agent 的完整快照：先查根会话，再扫打开会话的 `spawnedRecords()`，最后走可选兜底。
 * 只读已有的打开会话：从不 open / create。
 */
export async function getAgentRuntimeDetailCore(
  agentId: string,
  ports: AgentMonitorDetailPorts
): Promise<AgentRuntimeInfo | null> {
  if (!agentId) return null

  if (ports.getRootRuntimeInfo) {
    const rootInfo = await ports.getRootRuntimeInfo(agentId)
    if (rootInfo !== undefined) return rootInfo
  } else if (ports.host) {
    const root = ports.host.get(agentId)
    if (root && !root.closed && root.lock) {
      try {
        return (await root.agentInfo(root.lock.conversationId)) ?? null
      } catch (err) {
        if (err instanceof SessionClosedError || root.closed) return null
        throw err
      }
    }
  }

  if (ports.host) {
    for (const sessionId of ports.host.openSessionIds()) {
      const durable = ports.host.get(sessionId)
      if (durable === undefined || durable.closed) continue
      const record = durable.spawnedRecords().find((candidate) => candidate.agentId === agentId)
      if (record === undefined) continue
      try {
        return (await durable.agentInfo(record.conversationId)) ?? null
      } catch (err) {
        if (err instanceof SessionClosedError || durable.closed) return null
        throw err
      }
    }
  }

  if (ports.getFallbackRuntimeInfo) {
    return await ports.getFallbackRuntimeInfo(agentId)
  }
  return null
}
