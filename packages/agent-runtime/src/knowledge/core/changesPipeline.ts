/**
 * 知识库变更管线（宿主无关，唯一一份）—— 去抖合批（300ms）→ 失效缓存 → 确保 git 基线 →
 * 同步 index.md → 排 git 提交 → 广播 `knowledge.changed`。全局串行 `chain`，绝不并发。
 */
import type { AppEvent } from '@shuvix/chat-protocol/appEvents'
import { normalizeBundlePath } from '../bundlePaths'
import type { KnowledgeChangeOp, KnowledgeCommitEvent } from './repoCommits'
import { isBuiltinBundle, type KnowledgePaths } from './paths'

export interface KnowledgeChange {
  bundle: string
  path: string
  op: KnowledgeChangeOp
  actor?: string
  isDirectory?: boolean
  movedTo?: string
}

export interface KnowledgeChangePipelineDeps {
  paths: KnowledgePaths
  publish: (event: AppEvent) => void
  invalidateScan: (bundle?: string, rel?: string) => void
  knownKnowledgePaths: () => ReadonlySet<string>
  invalidateSearch: (bundle?: string) => void
  ensureBundleRepo: (bundle: string, opts: { exclude?: readonly string[] }) => Promise<void>
  syncBundleIndexes: (bundle: string) => Promise<string[]>
  queueFolderDescriptions: (
    bundle: string,
    folders: readonly { folder: string; description: string }[]
  ) => boolean
  queueKnowledgeCommit: (
    bundle: string,
    paths: readonly string[],
    event: KnowledgeCommitEvent
  ) => void
  flushKnowledgeCommits: () => Promise<void>
  listAllBuiltinBundleIds: () => string[]
  warn: (message: string) => void
  debounceMs?: number
}

export function createKnowledgeChangePipeline(deps: KnowledgeChangePipelineDeps): {
  recordKnowledgeChange: (change: KnowledgeChange) => void
  recordFolderDescriptions: (
    bundle: string,
    folders: readonly { folder: string; description: string }[],
    actor?: string
  ) => void
  notifyKnowledgeFileChanged: (
    absPath: string,
    meta: { kind: 'write' | 'edit' | 'delete'; actor?: string; isDirectory?: boolean },
    locate?: (abs: string) => { bundle: string; rel: string } | null
  ) => void
  flushKnowledgeChanges: () => Promise<void>
  refreshBuiltinKnowledge: () => void
} {
  const debounceMs = deps.debounceMs ?? 300
  let pending: KnowledgeChange[] = []
  let timer: ReturnType<typeof setTimeout> | null = null
  let chain: Promise<void> = Promise.resolve()

  async function process(batch: KnowledgeChange[]): Promise<void> {
    const touched = new Map<string, Set<string>>()
    for (const change of batch) {
      if (change.isDirectory) deps.invalidateScan(change.bundle)
      else deps.invalidateScan(change.bundle, change.path)
      const set = touched.get(change.bundle) ?? new Set<string>()
      set.add(change.path)
      touched.set(change.bundle, set)
    }
    deps.invalidateSearch()
    try {
      for (const [bundle, paths] of touched) {
        await deps.ensureBundleRepo(bundle, { exclude: [...paths] })
      }
      for (const [bundle, paths] of touched) {
        for (const rel of await deps.syncBundleIndexes(bundle)) paths.add(rel)
      }
      for (const change of batch) {
        deps.queueKnowledgeCommit(change.bundle, [...(touched.get(change.bundle) ?? [])], {
          op: change.op,
          path: change.path,
          actor: change.actor,
          ...(change.movedTo ? { movedTo: change.movedTo } : {})
        })
      }
    } catch (err) {
      deps.warn(`knowledge change pipeline failed: ${(err as Error).message}`)
    }
    deps.publish({ type: 'knowledge.changed' })
  }

  function recordKnowledgeChange(change: KnowledgeChange): void {
    if (isBuiltinBundle(change.bundle)) {
      deps.warn(`ignored a write into the read-only builtin base: ${change.bundle}/${change.path}`)
      return
    }
    pending.push({ ...change, path: normalizeBundlePath(change.path) })
    if (timer) clearTimeout(timer)
    timer = setTimeout(() => {
      timer = null
      const batch = pending
      pending = []
      chain = chain.then(() => process(batch))
    }, debounceMs)
  }

  function recordFolderDescriptions(
    bundle: string,
    folders: readonly { folder: string; description: string }[],
    actor?: string
  ): void {
    if (!deps.queueFolderDescriptions(bundle, folders)) return
    recordKnowledgeChange({ bundle, path: 'index.md', op: 'Update', actor })
  }

  async function flushKnowledgeChanges(): Promise<void> {
    if (timer) {
      clearTimeout(timer)
      timer = null
    }
    const batch = pending
    pending = []
    if (batch.length > 0) chain = chain.then(() => process(batch))
    await chain
    await deps.flushKnowledgeCommits()
  }

  function notifyKnowledgeFileChanged(
    absPath: string,
    meta: { kind: 'write' | 'edit' | 'delete'; actor?: string; isDirectory?: boolean },
    locate: (abs: string) => { bundle: string; rel: string } | null = (p) =>
      deps.paths.locateBundle(p)
  ): void {
    const located = locate(absPath)
    if (!located) return
    if (!meta.isDirectory && !/\.md$/i.test(located.rel)) return
    const { bundle, rel } = located
    if (isBuiltinBundle(bundle)) return
    const op: KnowledgeChangeOp =
      meta.kind === 'delete'
        ? 'Deletion'
        : meta.kind === 'edit' || deps.knownKnowledgePaths().has(`${bundle}/${rel}`)
          ? 'Update'
          : 'Creation'
    recordKnowledgeChange({
      bundle,
      path: rel,
      op,
      actor: meta.actor,
      ...(meta.isDirectory ? { isDirectory: true } : {})
    })
  }

  function refreshBuiltinKnowledge(): void {
    for (const bundle of deps.listAllBuiltinBundleIds()) {
      deps.invalidateScan(bundle)
      deps.invalidateSearch(bundle)
    }
    deps.publish({ type: 'knowledge.changed' })
  }

  return {
    recordKnowledgeChange,
    recordFolderDescriptions,
    notifyKnowledgeFileChanged,
    flushKnowledgeChanges,
    refreshBuiltinKnowledge
  }
}
