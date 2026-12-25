/**
 * 知识库管理员远端同步「薄宿主钩子」（两端共用，git 操作本身全部由管理员用共享 `git` 工具完成）：
 * - 回合前：若该库配了远端 `origin`，做一次只读远端状态检查（`git.getRemoteInfo`，短超时、单次不重试、不改本地），
 *   把状态与简短行为说明作为 `<remote_status>` 块附在管理员提示后交给 AI 自行 fetch/merge/解冲突；
 * - 收尾后：flush 本地提交管线，按条件尝试 push 一次（或交给后台 `afterTaskFinish` 钩子统一推一次）。
 *   网络失败只写 info 日志，从不重试、不发通知、不影响任务结果。
 */
import * as git from 'isomorphic-git'
import type { GitCache, GitEnv } from '../git/env'
import type { GitHttpClientLike } from '../git/httpTypes'
import { pushOp } from '../git/remoteOps'
import { withGitDirLock } from '../git/dirMutex'
import type { DurableSession } from '../durable/durableSession'
import type { SessionHost } from '../durable/sessionHost'
import type { UserInput } from '@earendil-works/pi-durable'
import type { UserSendOptions } from '../durable/durableSession'

export interface LibrarianRemoteSyncPorts {
  gitEnvFor: (dir: string) => GitEnv
  httpFor: (dir: string) => Promise<GitHttpClientLike>
  flushCommits: () => Promise<void>
  log: (level: 'info' | 'warn', message: string) => void
}

function shortOid(oid?: string): string {
  return oid ? oid.slice(0, 12) : '(none)'
}

function maskUrlUserinfoPassword(rawUrl: string): string {
  try {
    const u = new URL(rawUrl)
    if (u.password) u.password = '***'
    return u.toString()
  } catch {
    return rawUrl.replace(/(:\/\/[^:/@\s]+:)[^@\s]+(@)/g, '$1***$2')
  }
}

function cleanErrText(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err)
  return maskUrlUserinfoPassword(raw).replace(/\s+/g, ' ').slice(0, 200)
}

async function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      p,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms)
      })
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

async function safeResolveRef(env: GitEnv, ref: string): Promise<string | undefined> {
  try {
    return await git.resolveRef({ fs: env.fs, dir: env.dir, ref })
  } catch {
    return undefined
  }
}

/** 构造处理前附给管理员的 `<remote_status>` 文本；未配置远端时返回 '' */
export async function buildLibrarianRemoteStatusNote(
  ports: LibrarianRemoteSyncPorts,
  dir: string
): Promise<string> {
  const env = ports.gitEnvFor(dir)
  let originUrl = ''
  try {
    const raw = await git.getConfig({ fs: env.fs, dir, path: 'remote.origin.url' })
    if (typeof raw === 'string') originUrl = raw
  } catch {
    return ''
  }
  if (!originUrl.trim()) return ''

  let branch = 'main'
  try {
    branch = (await git.currentBranch({ fs: env.fs, dir })) || 'main'
  } catch {
    /* detached or unborn */
  }
  const headOid = await safeResolveRef(env, 'HEAD')
  const trackingOid = await safeResolveRef(env, `refs/remotes/origin/${branch}`)

  let remoteLine: string
  try {
    const http = await ports.httpFor(dir)
    const info = await withTimeout(
      git.getRemoteInfo({ http: http as never, url: originUrl, forPush: false }),
      10_000,
      'remote status check'
    )
    const heads = (info.heads ?? {}) as Record<string, string>
    const remoteOid = heads[branch] ?? heads[`refs/heads/${branch}`]
    const headHint = info.HEAD ? String(info.HEAD).slice(0, 40) : ''
    if (!remoteOid) {
      remoteLine = `remote branch '${branch}' not found on remote (remote may be empty or branch name differs; remote default HEAD=${headHint || 'unknown'})`
    } else if (headOid && remoteOid === headOid) {
      remoteLine = `reachable; remote branch '${branch}' oid ${shortOid(remoteOid)} matches local HEAD (in sync by ref)`
    } else {
      remoteLine = `reachable; remote branch '${branch}' oid ${shortOid(remoteOid)} DIFFERS from local HEAD`
    }
  } catch (err) {
    remoteLine = `remote check unavailable (non-blocking): ${cleanErrText(err)}`
  }

  return [
    `<remote_status bundle_dir="${dir}">`,
    `remote origin: ${maskUrlUserinfoPassword(originUrl)} (branch '${branch}')`,
    `local: branch ${branch}, HEAD ${shortOid(headOid)}, tracking refs/remotes/origin/${branch} ${shortOid(trackingOid)}`,
    `remote check: ${remoteLine}`,
    'Instructions (decide yourself using git and file tools, never ask the user to run git for you):',
    '- You have the shared `git` tool (remote/fetch/merge/push plus local status/log/add/commit/checkout) and file tools. Authentication is loaded automatically by the host from URL userinfo or the credential store; never ask for or print tokens in commands.',
    '- If remote HEAD differs from local or you plan to push and need latest remote context, run git fetch (e.g. action:"fetch", remote:"origin") and inspect with git status/log/diff before merging.',
    '- Use git merge(ref:"origin/' +
      branch +
      '", abortOnConflict:false) when you want conflict markers written into files so you can merge them with file tools, then git add + git commit to complete. Only pass allowUnrelatedHistories:true when intentionally joining two independent histories.',
    '- Missing credentials are handled or surfaced as authentication errors; if push/fetch fails from network trouble, do not loop retries and do not warn the user about background sync failures.',
    '</remote_status>'
  ].join('\n')
}

/** flush 本地变更提交后尝试 push 一次（失败只写 info 日志，绝不抛错） */
export async function pushLibrarianRemoteOnce(
  ports: LibrarianRemoteSyncPorts,
  dir: string
): Promise<void> {
  try {
    try {
      await ports.flushCommits()
    } catch (err) {
      ports.log(
        'info',
        `remote sync pre-push flush failed (continuing to push attempt): ${cleanErrText(err)}`
      )
    }
    const env = ports.gitEnvFor(dir)
    await withGitDirLock(dir, async () => {
      let originUrl = ''
      try {
        const raw = await git.getConfig({ fs: env.fs, dir, path: 'remote.origin.url' })
        if (typeof raw === 'string') originUrl = raw
      } catch {
        return
      }
      if (!originUrl.trim()) return
      const http = await ports.httpFor(dir)
      const out = await pushOp(env, {} as GitCache, { remote: 'origin' }, { http })
      if (out.details && (out.details as { error?: unknown }).error) {
        ports.log(
          'info',
          `remote push skipped/failed silently for ${dir}: ${String((out.details as { error: unknown }).error).slice(0, 200)}`
        )
      }
    })
  } catch (err) {
    ports.log('info', `remote push attempt failed silently for ${dir}: ${cleanErrText(err)}`)
  }
}

function appendNoteToUserInput(content: UserInput, note: string): UserInput {
  if (typeof content === 'string') return `${content}\n\n${note}`
  if (Array.isArray(content)) return [...content, { type: 'text', text: note }] as UserInput
  return content
}

export interface LibrarianRemoteSessionResolver {
  /** 若该 sessionId 是知识库管理员会话，返回其库目录 dir；普通会话返回 undefined */
  resolveLibrarianDir: (sessionId: string) => string | undefined | Promise<string | undefined>
  ports: LibrarianRemoteSyncPorts
}

const WRAPPED_HOSTS = new WeakMap<object, SessionHost>()
const WRAPPED_PROXIES = new WeakSet<object>()

/**
 * 包装 `SessionHost`：对管理员会话打开的 `DurableSession` 包一层 `submitUser`（Proxy 不修改原实例）：
 * - 非 `:nudge` 提示自动附带 `<remote_status>`（同 `requestId` 幂等复用同一段文本，不重复请求网络）；
 * - 后台 `kb-librarian:` 任务的收尾 push 交给 manager 的 `afterTaskFinish`（在 `job.finish` 盖章提交后执行）；
 * - 手动对话回合（非 `kb-librarian:` requestId）在 `submitUser` 落定后调用一次 `pushLibrarianRemoteOnce`。
 */
export function installLibrarianRemoteSync(
  host: SessionHost,
  resolver: LibrarianRemoteSessionResolver
): SessionHost {
  const already = WRAPPED_HOSTS.get(host as object)
  if (already) return already
  if (WRAPPED_PROXIES.has(host as object)) return host

  const durableCache = new WeakMap<object, DurableSession>()
  const wrapDurable = (durable: DurableSession, dir: string): DurableSession => {
    const existing = durableCache.get(durable as object)
    if (existing) return existing
    const cacheByReq = new Map<string, string>()
    const wrappedSubmit = async (
      content: UserInput,
      options?: UserSendOptions
    ): Promise<Awaited<ReturnType<DurableSession['submitUser']>>> => {
      const requestId = options?.requestId
      const isManagerJob = Boolean(requestId && requestId.startsWith('kb-librarian:'))
      const isNudge = Boolean(requestId && requestId.includes(':nudge'))

      let nextContent = content
      if (!isNudge) {
        const cacheKey = requestId ?? `anon:${Date.now()}:${Math.random().toString(36).slice(2, 8)}`
        let note = cacheByReq.get(cacheKey)
        if (note === undefined) {
          try {
            note = await buildLibrarianRemoteStatusNote(resolver.ports, dir)
          } catch (err) {
            note = ''
            resolver.ports.log('info', `remote status note failed silently: ${cleanErrText(err)}`)
          }
          if (cacheByReq.size > 50) {
            const firstKey = cacheByReq.keys().next().value
            if (firstKey !== undefined) cacheByReq.delete(firstKey)
          }
          cacheByReq.set(cacheKey, note)
        }
        if (note) nextContent = appendNoteToUserInput(content, note)
      }

      const settled = await durable.submitUser(nextContent, options)
      if (!isManagerJob) {
        await pushLibrarianRemoteOnce(resolver.ports, dir)
      }
      return settled
    }

    const proxy = new Proxy(durable as object, {
      get(target, prop, receiver) {
        if (prop === 'submitUser') return wrappedSubmit
        const value = Reflect.get(target, prop, receiver)
        return typeof value === 'function'
          ? (value as (...a: unknown[]) => unknown).bind(target)
          : value
      }
    }) as DurableSession
    durableCache.set(durable as object, proxy)
    return proxy
  }

  const proxiedHost = new Proxy(host as object, {
    get(target, prop) {
      if (prop === 'open') {
        return async (sessionId: string) => {
          const opened = await (target as SessionHost).open(sessionId)
          const dir = await resolver.resolveLibrarianDir(sessionId)
          return dir ? wrapDurable(opened, dir) : opened
        }
      }
      const value = Reflect.get(target as object, prop)
      return typeof value === 'function'
        ? (value as (...a: unknown[]) => unknown).bind(target)
        : value
    }
  }) as SessionHost
  WRAPPED_HOSTS.set(host as object, proxiedHost)
  WRAPPED_PROXIES.add(proxiedHost as object)
  return proxiedHost
}
