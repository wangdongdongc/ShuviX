/**
 * 拉取并订阅知识库管理员摘要 —— 数据只来自 `adapter.listLibrarians`（宿主直查 manager），
 * 变化信号走 `knowledge.librariansChanged` AppEvent。拉到的列表写进共享缓存（`librarianCache.ts`），
 * 供侧栏各行和顶栏标题兜底共同读；不写 `session.list` 缓存。
 */
import { useCallback, useEffect } from 'react'
import { useAppEvent } from '@shuvix/chat-ui'
import type { KnowledgeLibrarianSummary } from '@shuvix/chat-protocol/knowledge'
import { useLibrarianSummaries } from './librarianCache'
import { replaceLibrarianSummaries } from './librarianCache'
import type { KnowledgeGroupAdapter } from './KnowledgeTreeView'

/** 同一 adapter 的并发拉取合成一次（几个展开的知识库文件夹同时收到事件时只查一次） */
const inflight = new WeakMap<KnowledgeGroupAdapter, Promise<KnowledgeLibrarianSummary[]>>()

function fetchShared(adapter: KnowledgeGroupAdapter): Promise<KnowledgeLibrarianSummary[]> {
  if (!adapter.listLibrarians) return Promise.resolve([])
  const running = inflight.get(adapter)
  if (running) return running
  const next = adapter
    .listLibrarians()
    // 未实现该查询的宿主可能 resolve 兜底对象（如 iOS 未注册通道回 `{ success: false }`）：非数组一律当空列表
    .then((list) => (Array.isArray(list) ? list : ([] as KnowledgeLibrarianSummary[])))
    .catch(() => [] as KnowledgeLibrarianSummary[])
    .finally(() => inflight.delete(adapter))
  inflight.set(adapter, next)
  return next
}

export function useKnowledgeLibrarians(
  adapter: KnowledgeGroupAdapter,
  enabled: boolean
): readonly KnowledgeLibrarianSummary[] {
  const summaries = useLibrarianSummaries()

  const refresh = useCallback(async (): Promise<void> => {
    if (!enabled || !adapter.listLibrarians) return
    const list = await fetchShared(adapter)
    replaceLibrarianSummaries(list)
  }, [adapter, enabled])

  useEffect(() => {
    if (!enabled || !adapter.listLibrarians) return
    void refresh()
  }, [adapter, enabled, refresh])

  useAppEvent('knowledge.librariansChanged', () => {
    if (enabled && adapter.listLibrarians) void refresh()
  })

  return summaries
}
