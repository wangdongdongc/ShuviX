/**
 * `git` 工具 HTTP(S) 远端操作 —— isomorphic-git 薄包装，不写自动状态机。
 * 冲突、合并策略、无关历史合并与何时重试全部由调用方 agent 用 `fetch` / `merge` 与文件工具自行组合。
 */
import * as git from 'isomorphic-git'
import type { GitCache, GitEnv, GitOpOutput } from './env'
import type { GitOpParams } from './ops'
import { bizError, runOp } from './gitOps'
import { resolveAuthor } from './author'
import type { GitHttpClientLike } from './httpTypes'

export interface GitRemoteOpContext {
  http?: GitHttpClientLike
}

function shortOid(oid: string | undefined): string {
  return oid ? oid.slice(0, 12) : ''
}

function errorMessageOf(err: unknown): string {
  if (err && typeof err === 'object' && 'message' in err)
    return String((err as { message: unknown }).message)
  return String(err)
}

function isAuthError(err: unknown): boolean {
  const msg = errorMessageOf(err)
  return /\b(401|403)\b/.test(msg) || /auth|Authentication/i.test(msg)
}

async function runRemoteOp(fn: () => Promise<GitOpOutput>): Promise<GitOpOutput> {
  return runOp(async () => {
    try {
      return await fn()
    } catch (err) {
      const msg = errorMessageOf(err)
      if (isAuthError(err)) {
        return bizError(
          `${msg}\nAuthentication is required or was rejected. Add an HTTP credential for this host in Settings → Remote resources → Credentials, or pass a URL containing credentials.`
        )
      }
      throw err
    }
  })
}

export async function resolveRemoteUrl(
  env: GitEnv,
  params: GitOpParams
): Promise<{ url: string; remote: string } | { error: string }> {
  const remote = params.remote?.trim() || 'origin'
  if (params.url?.trim()) return { url: params.url.trim(), remote }
  const configured = await git.getConfig({
    fs: env.fs,
    dir: env.dir,
    path: `remote.${remote}.url`
  })
  if (typeof configured === 'string' && configured.trim()) {
    return { url: configured.trim(), remote }
  }
  return {
    error: `No URL configured for remote "${remote}". Pass "url" or set one first with git action "remote".`
  }
}

function networkHttpMissing(): GitOpOutput {
  return bizError('Network git (fetch/push) is not enabled in this environment.')
}

/** remote —— 无 url 列 remotes；有 url 添加或更新远端地址（原样保存用户给定的 URL，含 userinfo 也兼容） */
export async function remoteOp(
  env: GitEnv,
  _cache: GitCache,
  params: GitOpParams
): Promise<GitOpOutput> {
  return runOp(async () => {
    const { fs, dir } = env
    const name = params.name?.trim() || params.remote?.trim() || 'origin'
    const url = params.url?.trim()
    if (url) {
      await git.addRemote({ fs, dir, remote: name, url, force: true })
      return {
        text: `Remote "${name}" set to ${url}`,
        details: { remotes: [{ name, url }] }
      }
    }
    const remotes = await git.listRemotes({ fs, dir })
    if (remotes.length === 0) return { text: 'No remotes configured.' }
    return {
      text: remotes.map((r) => `${r.remote}\t${r.url}`).join('\n'),
      details: { remotes }
    }
  })
}

/** fetch —— isomorphic-git fetch 薄包装 */
export async function fetchOp(
  env: GitEnv,
  cache: GitCache,
  params: GitOpParams,
  ctx: GitRemoteOpContext
): Promise<GitOpOutput> {
  if (!ctx.http) return networkHttpMissing()
  return runRemoteOp(async () => {
    const target = await resolveRemoteUrl(env, params)
    if ('error' in target) return bizError(target.error)
    const result = await git.fetch({
      fs: env.fs,
      dir: env.dir,
      http: ctx.http as never,
      remote: target.remote,
      ...(params.url?.trim() ? { url: target.url } : {}),
      ref: params.ref,
      prune: params.prune ?? false,
      cache
    } as Parameters<typeof git.fetch>[0])
    const head = (result as { fetchHead?: string }).fetchHead
    return {
      text: `Fetched from ${target.url}. Remote HEAD: ${shortOid(head) || '(see refs)'}`,
      details: { fetchHead: head }
    }
  })
}

/**
 * merge —— isomorphic-git merge 薄包装。
 * `abortOnConflict` 默认 true（干净报错不动工作区）；传 false 时把冲突标记写入工作区供 agent 用文件工具解决。
 */
/**
 * merge —— isomorphic-git merge 薄包装。
 * isomorphic-git 原生 `merge` 只写 ref（ff）或 index（非 ff）而不刷新工作区文件；为保证 merge 后文件工具/扫描
 * 看到的就是合并结果，这里在干净工作区前提下调 isomorphic-git `checkout(..., force:true)` 把工作区与 index 对齐到新 HEAD。
 * `abortOnConflict` 默认 true（干净报错不动工作区）；传 false 时把冲突标记写入工作区供 agent 用文件工具解决。
 */
export async function mergeOp(
  env: GitEnv,
  cache: GitCache,
  params: GitOpParams,
  _ctx: GitRemoteOpContext
): Promise<GitOpOutput> {
  return runOp(async () => {
    const { fs, dir } = env
    const abortOnConflict = params.abortOnConflict ?? true
    const author = await resolveAuthor(env, cache, params)

    // 脏工作区护栏（与真实 git merge 一致）：有未提交的跟踪文件改动时拒绝合并，避免对齐工作区覆盖改动；
    // 只拦截跟踪文件改动，纯未跟踪（untracked）文件按 git 惯例不拦（冲突覆盖由 isomorphic-git 自身报错）。
    const matrix = await git.statusMatrix({ fs, dir })
    const dirtyTracked = matrix.filter((row) => {
      const [, h, w, st] = row
      if (h === 1 && w === 1 && st === 1) return false
      if (h === 0 && st === 0) return false
      return true
    })
    if (dirtyTracked.length > 0) {
      const names = dirtyTracked
        .slice(0, 20)
        .map((r) => String(r[0]))
        .join(', ')
      return bizError(
        `Working tree has uncommitted changes (${names}${dirtyTracked.length > 20 ? ', …' : ''}). Commit them with git action "commit" before merging.`
      )
    }

    try {
      const res = await git.merge({
        fs,
        dir,
        theirs: params.ref!,
        abortOnConflict,
        allowUnrelatedHistories: params.allowUnrelatedHistories ?? false,
        message: params.message,
        cache,
        ...(author ? { author, committer: author } : {})
      } as Parameters<typeof git.merge>[0])
      const r = res as {
        oid?: string
        alreadyMerged?: boolean
        fastForward?: boolean
        mergeCommit?: boolean
      }
      // 干净合并成功后把工作区与 index 同步到新 HEAD（调用前已验证工作区干净，force checkout 不丢任何未提交改动）
      if (!r.alreadyMerged && r.oid) {
        const currentBranch = await git.currentBranch({ fs, dir })
        await git.checkout({
          fs,
          dir,
          ref: currentBranch || r.oid,
          force: true,
          cache
        } as Parameters<typeof git.checkout>[0])
      }
      const summary = r.alreadyMerged
        ? 'Already up to date.'
        : r.fastForward
          ? `Fast-forwarded to ${shortOid(r.oid)}.`
          : r.mergeCommit
            ? `Created merge commit ${shortOid(r.oid)}.`
            : `Merge completed at ${shortOid(r.oid)}.`
      return {
        text: summary,
        details: { oid: r.oid, fastForward: r.fastForward, mergeCommit: r.mergeCommit }
      }
    } catch (err) {
      const data = (err as { data?: { filepaths?: unknown } } | null)?.data
      const files = Array.isArray(data?.filepaths) ? data.filepaths.map((f) => String(f)) : []
      const msg = errorMessageOf(err)
      if (files.length > 0 || /merge conflict/i.test(msg)) {
        const fileList = files.length > 0 ? files.map((f) => `- ${f}`).join('\n') : msg
        if (!abortOnConflict) {
          return {
            text: `Merge stopped with conflicts. Conflict markers are written in the working tree for the files below.\nResolve them with file tools, then stage (git add) and commit to finish the merge:\n${fileList}`,
            details: { conflicted: true, conflicts: files }
          }
        }
        return bizError(
          `Merge aborted without changing the working tree due to conflicts in ${files.length} file(s):\n${fileList}\nTo resolve interactively, rerun merge with abortOnConflict:false.`
        )
      }
      throw err
    }
  })
}

/** push —— isomorphic-git push 薄包装（无重试循环，失败直接返回错误文本） */
export async function pushOp(
  env: GitEnv,
  cache: GitCache,
  params: GitOpParams,
  ctx: GitRemoteOpContext
): Promise<GitOpOutput> {
  if (!ctx.http) return networkHttpMissing()
  return runRemoteOp(async () => {
    const target = await resolveRemoteUrl(env, params)
    if ('error' in target) return bizError(target.error)
    let ref = params.ref?.trim()
    if (!ref) {
      ref = (await git.currentBranch({ fs: env.fs, dir: env.dir })) ?? undefined
      if (!ref) return bizError('Cannot determine current branch to push; pass "ref" explicitly.')
    }
    const pushed = await git.push({
      fs: env.fs,
      dir: env.dir,
      http: ctx.http as never,
      remote: target.remote,
      ...(params.url?.trim() ? { url: target.url } : {}),
      ref,
      ...(params.remoteRef?.trim() ? { remoteRef: params.remoteRef.trim() } : {}),
      force: params.force ?? false,
      cache
    })
    if (!pushed.ok) {
      const errText = pushed.error || 'Push rejected by remote'
      const extra = /non-fast-forward|fetch first|behind/i.test(errText)
        ? '\nRemote has newer commits. Run git action "fetch" then "merge" (resolve conflicts if needed) before pushing again.'
        : ''
      return bizError(`${errText}${extra}`)
    }
    return {
      text: `Pushed ${ref} to ${target.remote} (${target.url}).`,
      details: { ref }
    }
  })
}

/** clone —— isomorphic-git clone 薄包装（用于全新空目录直接从远端建库） */
export async function cloneOp(
  env: GitEnv,
  cache: GitCache,
  params: GitOpParams,
  ctx: GitRemoteOpContext
): Promise<GitOpOutput> {
  if (!ctx.http) return networkHttpMissing()
  return runRemoteOp(async () => {
    const url = params.url?.trim()
    if (!url) return bizError('clone requires "url".')
    await git.clone({
      fs: env.fs,
      dir: env.dir,
      http: ctx.http as never,
      url,
      remote: params.remote?.trim() || 'origin',
      ...(params.ref ? { ref: params.ref } : {}),
      ...(params.depth !== undefined ? { depth: params.depth } : {}),
      cache
    } as Parameters<typeof git.clone>[0])
    return {
      text: `Cloned ${url} into ${env.dir} (remote "${params.remote?.trim() || 'origin'}").`,
      details: { url }
    }
  })
}
