/**
 * 知识库 git 提交与排队（宿主无关，唯一一份）—— 驱动 `agent-runtime` 的 `isomorphic-git` ops，
 * 文件存在性走异步端口，GitEnv 由宿主注入（桌面 node fs / iOS host execd fs）。
 */
import { addOp, commitOp, initOp, unstageOp } from '../../git/gitOps'
import { withGitDirLock } from '../../git/dirMutex'
import type { GitCache, GitEnv, GitOpOutput } from '../../git/env'
import type { KnowledgePaths } from './paths'

export type KnowledgeChangeOp = 'Creation' | 'Update' | 'Deletion'

const HOST_AUTHOR = { authorName: 'ShuviX Knowledge', authorEmail: 'knowledge@shuvix.local' }
const COMMIT_DEBOUNCE_MS = 300

export interface KnowledgeCommitEvent {
  op: KnowledgeChangeOp
  path: string
  actor?: string
  movedTo?: string
}

interface PendingBatch {
  paths: Set<string>
  events: KnowledgeCommitEvent[]
}

function failureOf(out: GitOpOutput): string | undefined {
  const err = out.details?.error
  return typeof err === 'string' ? err : undefined
}

export function createKnowledgeRepoCommits(deps: {
  paths: KnowledgePaths
  gitEnvFor: (dir: string) => GitEnv
  fileExists: (abs: string) => Promise<boolean>
  warn: (message: string) => void
  info?: (message: string) => void
}): {
  ensureBundleRepo: (bundle: string, opts?: { exclude?: readonly string[] }) => Promise<void>
  queueKnowledgeCommit: (
    bundle: string,
    batchPaths: readonly string[],
    event: KnowledgeCommitEvent
  ) => void
  flushKnowledgeCommits: () => Promise<void>
} {
  const { paths } = deps

  async function stagePaths(
    env: GitEnv,
    cache: GitCache,
    batchPaths: readonly string[]
  ): Promise<string | undefined> {
    const present: string[] = []
    const gone: string[] = []
    for (const p of batchPaths) {
      if (p === '.' || (await deps.fileExists(paths.join(env.dir, p)))) present.push(p)
      else gone.push(p)
    }
    if (present.length > 0) {
      const error = failureOf(await addOp(env, cache, { paths: present }))
      if (error) return error
    }
    for (const p of gone) {
      const error = failureOf(await addOp(env, cache, { paths: [p] }))
      if (error && !/did not match/i.test(error)) return error
    }
    return undefined
  }

  async function stageAndCommit(
    env: GitEnv,
    cache: GitCache,
    message: string,
    batchPaths: string[],
    exclude: readonly string[] = []
  ): Promise<boolean> {
    return withGitDirLock(env.dir, () =>
      stageAndCommitInner(env, cache, message, batchPaths, exclude)
    )
  }

  async function stageAndCommitInner(
    env: GitEnv,
    cache: GitCache,
    message: string,
    batchPaths: string[],
    exclude: readonly string[] = []
  ): Promise<boolean> {
    const addError = await stagePaths(env, cache, batchPaths)
    if (addError) {
      deps.warn(`git add failed in ${env.dir}: ${addError}`)
      return false
    }
    if (exclude.length > 0) {
      const unstageError = failureOf(await unstageOp(env, cache, { paths: [...exclude] }))
      if (unstageError) {
        deps.warn(`git reset failed in ${env.dir}: ${unstageError}`)
        return false
      }
    }
    const committed = await commitOp(env, cache, { message, ...HOST_AUTHOR })
    const commitError = failureOf(committed)
    if (commitError && !/nothing to commit/i.test(commitError)) {
      deps.warn(`git commit failed in ${env.dir}: ${commitError}`)
      return false
    }
    return true
  }

  async function ensureBundleRepo(
    bundle: string,
    opts: { exclude?: readonly string[] } = {}
  ): Promise<void> {
    const dir = paths.bundleDir(bundle)
    try {
      if (!(await deps.fileExists(dir)) || (await deps.fileExists(paths.join(dir, '.git')))) return
      const committed = await withGitDirLock(dir, async () => {
        const env = deps.gitEnvFor(dir)
        const cache: GitCache = {}
        const initError = failureOf(await initOp(env, cache, {}))
        if (initError) {
          deps.warn(`git init failed in ${dir}: ${initError}`)
          return false
        }
        return stageAndCommitInner(env, cache, 'kb(init): knowledge base', ['.'], opts.exclude)
      })
      deps.info?.(
        committed
          ? `initialized knowledge repo at ${dir}`
          : `initialized knowledge repo at ${dir}, baseline commit did not land`
      )
    } catch (err) {
      deps.warn(`ensureBundleRepo failed: ${(err as Error).message}`)
    }
  }

  const pending = new Map<string, PendingBatch>()
  let timer: ReturnType<typeof setTimeout> | null = null
  let chain: Promise<void> = Promise.resolve()

  function buildMessage(events: KnowledgeCommitEvent[]): string {
    const actor = events.find((e) => e.actor)?.actor
    const movedTo = [...new Set(events.flatMap((e) => (e.movedTo ? [e.movedTo] : [])))].map(
      (where) => `Knowledge-Moved-To: ${where}`
    )
    if (events.length === 1) {
      const [e] = events
      const trailers = [
        `Knowledge-Op: ${e.op.toLowerCase()}`,
        ...(actor ? [`Knowledge-Actor: ${actor}`] : []),
        ...movedTo
      ]
      return `kb(${e.op.toLowerCase()}): /${e.path}\n\n${trailers.join('\n')}`
    }
    const lines = events.map((e) => `- ${e.op.toLowerCase()} /${e.path}`)
    const trailers = [
      'Knowledge-Op: batch',
      ...(actor ? [`Knowledge-Actor: ${actor}`] : []),
      ...movedTo
    ]
    return `kb(batch): ${events.length} changes\n\n${lines.join('\n')}\n\n${trailers.join('\n')}`
  }

  async function flush(bundle: string, batch: PendingBatch): Promise<void> {
    const dir = paths.bundleDir(bundle)
    try {
      if (!(await deps.fileExists(paths.join(dir, '.git')))) return
      await stageAndCommit(deps.gitEnvFor(dir), {}, buildMessage(batch.events), [...batch.paths])
    } catch (err) {
      deps.warn(`knowledge commit failed in ${bundle}: ${(err as Error).message}`)
    }
  }

  function queueKnowledgeCommit(
    bundle: string,
    batchPaths: readonly string[],
    event: KnowledgeCommitEvent
  ): void {
    let batch = pending.get(bundle)
    if (!batch) {
      batch = { paths: new Set(), events: [] }
      pending.set(bundle, batch)
    }
    for (const p of batchPaths) batch.paths.add(p)
    batch.events.push(event)
    if (timer) clearTimeout(timer)
    timer = setTimeout(() => {
      timer = null
      const batches = [...pending.entries()]
      pending.clear()
      for (const [b, batchToFlush] of batches) chain = chain.then(() => flush(b, batchToFlush))
    }, COMMIT_DEBOUNCE_MS)
  }

  async function flushKnowledgeCommits(): Promise<void> {
    if (timer) {
      clearTimeout(timer)
      timer = null
    }
    const batches = [...pending.entries()]
    pending.clear()
    for (const [b, batch] of batches) chain = chain.then(() => flush(b, batch))
    await chain
  }

  return { ensureBundleRepo, queueKnowledgeCommit, flushKnowledgeCommits }
}
