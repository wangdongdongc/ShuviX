/**
 * 知识库管理员摘要缓存 —— 数据源是宿主的 `knowledgeAgentManager` 独立查询（`adapter.listLibrarians`），
 * 不混进 `session.list` / `chatStore.sessions`（管理员会话是 ephemeral 临时会话，不进会话列表）。
 * 放在 app-shell 本地（`useSyncExternalStore`），侧栏知识库行与 `ChatHeader` 共用，也不新增对 chat-ui 的导出依赖。
 */
import { useSyncExternalStore } from 'react'
import type { KnowledgeLibrarianSummary } from '@shuvix/chat-protocol/knowledge'

let current: readonly KnowledgeLibrarianSummary[] = []
const listeners = new Set<() => void>()

function sameSummaries(
  a: readonly KnowledgeLibrarianSummary[],
  b: readonly KnowledgeLibrarianSummary[]
): boolean {
  if (a.length !== b.length) return false
  return a.every((x, i) => {
    const y = b[i]
    return (
      x.bundle === y.bundle &&
      x.sessionId === y.sessionId &&
      x.title === y.title &&
      x.busy === y.busy &&
      x.queued === y.queued &&
      x.updatedAt === y.updatedAt
    )
  })
}

export function replaceLibrarianSummaries(next: readonly KnowledgeLibrarianSummary[]): void {
  if (sameSummaries(current, next)) return
  current = [...next]
  for (const fn of [...listeners]) fn()
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export function useLibrarianSummaries(): readonly KnowledgeLibrarianSummary[] {
  return useSyncExternalStore(
    subscribe,
    () => current,
    () => current
  )
}
