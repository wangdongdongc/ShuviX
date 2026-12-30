/**
 * git multiplex 工具 —— 单一工具承载全部本地 git 操作（两端共享，isomorphic-git 单后端）。
 *
 * 形态对照 browser/tool.ts：action 枚举 + 扁平可选参数超集，每个 action 一行描述；
 * 长尾细节走 action:"help"；参数错误只回该 action 的 usage。
 * 两端能力同集 → schema / description 为静态生成（无 caps 裁剪）。
 *
 * pi-durable 原生注册项：`execute(args, api, context)`，工具调用 id = `api.callId`，取消跟着
 * `context.abortSignal`；`api.taskId` / `api.conversationId` 随 toolCallId 一起交给 resolveDir / askOp
 * （宿主并进 EnforceOpts，询问与审查按 tool task 认人）。**`replay: 'unsafe'`** —— 一个工具里混着 commit / checkout / restore 这些
 * 写操作，而 durable 的重跑策略是按工具、在调用开始前定死的（中断的调用记成「可能已部分执行」，
 * 不重跑）。失败按裁定 Q12 收成 `isError` 结果（文字与旧版相同），只有取消照旧抛。
 */
import { StringEnum } from '@earendil-works/pi-ai'
import { arr, bool, num, obj, opt, str, type Schema } from '@earendil-works/pi-schema'
import type { ToolRegistration } from '@earendil-works/pi-durable'
import { catchToolErrors, toExecutionResult, type ToolResult } from '../tools/toolResult'
import { backstopOutputLimits } from '../tools/outputLimits'
import type { CallOwner } from '../tools/toolCall'
import type { GitToolDetails } from '@shuvix/chat-protocol/types/chatMessage'
import type { GitCache, GitEnv, GitOpOutput } from './env'
import {
  GIT_OPS,
  type GitAction,
  type GitAskReason,
  type GitOpParams,
  type GitOpSpec,
  type GitParamKey
} from './ops'
import { buildGitHelp, GIT_HELP_TOPICS } from './help'
import {
  statusOp,
  logOp,
  showOp,
  addOp,
  unstageOp,
  commitOp,
  branchOp,
  checkoutOp,
  restoreOp,
  initOp
} from './gitOps'
import { remoteOp, fetchOp, mergeOp, pushOp, cloneOp } from './remoteOps'
import type { GitHttpClientLike } from './httpTypes'
import { withGitDirLock } from './dirMutex'
import { diffOp } from './diffOps'

export const GIT_TOOL_NAME = 'git'

/** execute 收到的参数形状 */
interface GitToolParams extends GitOpParams {
  action: GitAction
}

/** 参数 schema（pi-schema）：action StringEnum + 扁平参数超集（静态，无 caps） */
export function buildGitParamsSchema(): Schema {
  return obj({
    action: StringEnum(
      GIT_OPS.map((op) => op.name),
      { description: 'The git operation to perform. Use "help" for the full manual.' }
    ),
    dir: opt(
      str({
        description:
          'Repository directory (absolute, or relative to the working directory). Omit to use the working directory.'
      })
    ),
    paths: opt(
      arr(str(), {
        description:
          'Repo-relative paths — add/unstage/restore targets, or status filter. add supports ["."] for all changes.'
      })
    ),
    path: opt(str({ description: 'Single file or directory filter — log/diff' })),
    message: opt(str({ description: 'Commit message' })),
    ref: opt(
      str({
        description: 'Branch or commit — log (default HEAD), show, checkout, restore (default HEAD)'
      })
    ),
    from: opt(str({ description: 'diff: base commit' })),
    to: opt(str({ description: 'diff: target commit (omit = worktree)' })),
    staged: opt(bool({ description: 'diff: show index vs HEAD instead of worktree vs index' })),
    depth: opt(num({ description: 'log: max commits to return (default 20)' })),
    name: opt(str({ description: 'branch: name to create (and switch to) or delete' })),
    delete: opt(bool({ description: 'branch: delete the branch "name" instead of creating it' })),
    force: opt(
      bool({ description: 'checkout: overwrite conflicting local changes (DISCARDS them)' })
    ),
    authorName: opt(str({ description: 'commit: author name (must be paired with authorEmail)' })),
    authorEmail: opt(str({ description: 'commit: author email' })),
    url: opt(str({ description: 'Remote repository URL (remote/fetch/push)' })),
    remote: opt(str({ description: 'Remote name (default "origin") for fetch/push' })),
    remoteRef: opt(
      str({ description: 'push: destination branch/ref on the remote (default same as ref)' })
    ),
    prune: opt(bool({ description: 'fetch: delete stale local remote-tracking refs' })),
    abortOnConflict: opt(
      bool({
        description:
          'merge: default true (clean abort); false writes conflict markers into worktree'
      })
    ),
    allowUnrelatedHistories: opt(
      bool({ description: 'merge: allow merging two histories without a common ancestor' })
    ),
    topic: opt(
      StringEnum(GIT_HELP_TOPICS, { description: 'help topic (omit for the full manual)' })
    )
  })
}

/** 工具 description：action 一行式清单 + 铁律 */
export function buildGitToolDescription(): string {
  const lines = GIT_OPS.map((op) => `${op.usage} — ${op.description}`)
  return `Git version control — one tool, many actions. Set "action" plus the parameters that action needs. Prefer this tool over shell git.

Actions:
${lines.join('\n')}

Rules:
- Remote HTTP(S): clone(url) into an empty dir, or remote() + fetch() then merge() to bring in remote changes and resolve conflicts yourself with file tools; push() to publish. push() never retries automatically.
- Operates on the working directory by default; pass "dir" to target another repository.
- restore and checkout(force:true) DISCARD local changes; commit first when unsure.
- On large repos pass paths/path filters to keep status/diff output small.`
}

export interface CreateGitToolOptions {
  /** 每次 execute 调用取最新环境（workingDirectory 可变） */
  getEnv: () => GitEnv | Promise<GitEnv>
  /**
   * 解析 "dir" 参数为仓库目录（归一 + 权限检查），未注入时工具拒绝带 dir 的调用。
   * mutates 为该 action 的读/写语义（写操作宿主应按写权限判定，如触发路径询问）；
   * 拒绝时 throw（错误文本回流给模型）。
   */
  resolveDir?: (
    requested: string,
    opts: { action: GitAction; mutates: boolean; toolCallId: string } & CallOwner
  ) => Promise<string>
  /**
   * 校验最终生效的仓库目录（无论是否传 `dir`，在 `env.dir` 确定后、`askOp` 与 `dispatch` 之前恒会调用）。
   * 抛出错误时直接由工具边界收口为 `isError: true` 回传模型（不触发安全询问）。
   */
  validateTargetDir?: (
    dir: string,
    opts: { action: GitAction; mutates: boolean; toolCallId: string } & CallOwner
  ) => void | Promise<void>
  /**
   * 逐操作安全评估 —— **每个**操作执行前都会调用（与 dir 参数无关），由宿主交给
   * 安全策略评估（哪些组合要询问写在策略里 —— 出厂没有 git 策略，全部默认放行；
   * 用户策略可按 gitAction / force / delete 自己挂门）。force / delete 是评估用的
   * 参数事实；reason 是破坏性操作的原因码（宿主本地化询问文案用；非破坏性为 null）。
   *
   * 未注入 = 不评估。拒绝时约定 throw（错误文本回流给模型）。
   */
  askOp?: (info: {
    action: GitAction
    reason: GitAskReason | null
    force: boolean
    delete: boolean
    command: string
    toolCallId: string
    /** durable 的调用归属（taskId / conversationId）—— 宿主原样并进 EnforceOpts */
    taskId?: number
    conversationId?: number
  }) => Promise<void>
  /**
   * HTTP(S) 网络传输端口（宿主注入，模型不可见）：fetch / push 时按目标远端 URL 自动加载凭据的 HttpClient。
   * 不注入则 fetch / push 返回「该环境未启用网络 git」业务错误（其余本地 action 照常可用）。
   */
  resolveHttp?: (ctx: {
    dir: string
    params: GitOpParams
    signal?: AbortSignal
  }) => Promise<GitHttpClientLike | undefined>
  /** abort 时抛出的错误文案；默认 'Aborted' */
  abortError?: string
  /** 工具显示名（宿主可传本地化值）；默认 'Git' */
  label?: string
  /** 工具描述（宿主可覆盖默认描述，如限定仅控制面可用）；缺省用 buildGitToolDescription() */
  description?: string
}

/** 询问卡片里展示的命令行形态 —— 只带够判断的关键参数，不复刻全部入参 */
function formatGitCommand(action: GitAction, params: GitOpParams): string {
  const parts = ['git', action]
  if (action === 'branch' && params.delete) parts.push('-d', params.name ?? '')
  else if (action === 'checkout') parts.push(params.force ? '--force' : '', params.ref ?? '')
  else if (action === 'restore') {
    if (params.ref) parts.push('--source', params.ref)
    parts.push(...(params.paths ?? []))
  } else if (action === 'remote') {
    if (params.name) parts.push(params.name)
    if (params.url) parts.push(params.url)
  } else if (action === 'fetch' || action === 'push') {
    if (params.force) parts.push('--force')
    if (params.remote) parts.push(params.remote)
    else if (params.url) parts.push(params.url)
    if (params.ref) parts.push(params.ref)
  } else if (action === 'merge') {
    if (params.abortOnConflict === false) parts.push('(allow-conflicts)')
    parts.push(params.ref ?? '')
  } else if (action === 'clone') {
    if (params.url) parts.push(params.url)
  }
  if (params.dir) parts.push(`(dir: ${params.dir})`)
  return parts.filter(Boolean).join(' ')
}

type Result = ToolResult<GitToolDetails>

/** git 工具：durable 注册项 + 界面显示名 */
export type GitTool = ToolRegistration<Schema> & {
  readonly label: string
  readonly replay: 'unsafe'
}

function toResult(action: string, out: GitOpOutput): Result {
  return {
    content: [{ type: 'text', text: out.text ?? '' }],
    details: { type: 'git', action, ...(out.details ?? {}) } as GitToolDetails
  }
}

function usageError(action: string, message: string, usage?: string): Result {
  const usageLine = usage ? `\n\nUsage: ${usage}` : ''
  return {
    content: [
      {
        type: 'text',
        text: `Error: ${message}${usageLine}\n(Use action:"help" for the full manual.)`
      }
    ],
    details: { type: 'git', action, error: message }
  }
}

/** 校验必选参数（空字符串/空数组视为缺失） */
function missingParams(spec: GitOpSpec, params: GitToolParams): GitParamKey[] {
  const record = params as unknown as Record<string, unknown>
  return spec.required.filter((k) => {
    const v = record[k]
    return v == null || v === '' || (Array.isArray(v) && v.length === 0)
  })
}

async function dispatch(
  env: GitEnv,
  cache: GitCache,
  action: GitAction,
  params: GitToolParams,
  http?: GitHttpClientLike
): Promise<GitOpOutput> {
  switch (action) {
    case 'status':
      return statusOp(env, cache, params)
    case 'log':
      return logOp(env, cache, params)
    case 'show':
      return showOp(env, cache, params)
    case 'diff':
      return diffOp(env, cache, params)
    case 'add':
      return addOp(env, cache, params)
    case 'unstage':
      return unstageOp(env, cache, params)
    case 'commit':
      return commitOp(env, cache, params)
    case 'branch':
      return branchOp(env, cache, params)
    case 'checkout':
      return checkoutOp(env, cache, params)
    case 'restore':
      return restoreOp(env, cache, params)
    case 'init':
      return initOp(env, cache, params)
    case 'remote':
      return remoteOp(env, cache, params)
    case 'fetch':
      return fetchOp(env, cache, params, { http })
    case 'merge':
      return mergeOp(env, cache, params, { http })
    case 'push':
      return pushOp(env, cache, params, { http })
    case 'clone':
      return cloneOp(env, cache, params, { http })
    default:
      throw new Error(`Unhandled git action "${action}"`)
  }
}

export function createGitTool(opts: CreateGitToolOptions): GitTool {
  const {
    getEnv,
    resolveDir,
    validateTargetDir,
    resolveHttp,
    askOp,
    abortError = 'Aborted',
    label = 'Git',
    description
  } = opts
  const specs = new Map(GIT_OPS.map((s) => [s.name, s]))
  /** isomorphic-git 共享缓存：工具实例（=会话）内按仓库目录隔离复用 */
  const caches = new Map<string, GitCache>()
  const cacheFor = (dir: string): GitCache => {
    let cache = caches.get(dir)
    if (!cache) {
      cache = {}
      caches.set(dir, cache)
    }
    return cache
  }

  /** 一次调用的本体（旧版的 execute）：失败抛错，由注册项的边界按 Q12 收口 */
  async function run(
    toolCallId: string,
    owner: CallOwner,
    rawParams: unknown,
    signal: AbortSignal | undefined
  ): Promise<Result> {
    if (signal?.aborted) throw new Error(abortError)
    const params = rawParams as GitToolParams
    const action = params.action

    const spec = specs.get(action)
    if (!spec) {
      return usageError(
        String(action),
        `Unknown action "${String(action)}". Available: ${[...specs.keys()].join(', ')}.`
      )
    }

    if (spec.name === 'help') {
      return toResult('help', { text: buildGitHelp(params.topic) })
    }

    const missing = missingParams(spec, params)
    if (missing.length > 0) {
      return usageError(
        spec.name,
        `Missing required parameter${missing.length > 1 ? 's' : ''} ${missing.map((m) => `"${m}"`).join(', ')} for ${spec.name}.`,
        spec.usage
      )
    }
    // spec 上表达不了的交叉约束：branch(delete:true) 必须带 name
    if (spec.name === 'branch' && params.delete && !params.name) {
      return usageError(spec.name, '"name" is required when delete:true.', spec.usage)
    }

    let env = await getEnv()
    if (params.dir) {
      if (!resolveDir) {
        return usageError(
          spec.name,
          'The "dir" parameter is not supported in this environment; omit it to operate on the working directory.'
        )
      }
      try {
        env = {
          ...env,
          dir: await resolveDir(params.dir, {
            action: spec.name,
            mutates: spec.mutates,
            toolCallId,
            ...owner
          })
        }
      } catch (err) {
        if (signal?.aborted || (err instanceof Error && err.message === abortError)) throw err
        const message = err instanceof Error ? err.message : String(err)
        return usageError(spec.name, `Cannot access repository dir "${params.dir}": ${message}`)
      }
    }
    if (validateTargetDir) {
      await validateTargetDir(env.dir, {
        action: spec.name,
        mutates: spec.mutates,
        toolCallId,
        ...owner
      })
    }
    // 逐操作安全评估：放在 dir 解析之后、执行之前 —— 此时目标仓库已确定，卡片里的路径才是真的。
    // 每个操作都上报（gitAction/force/delete 是策略的评估事实）；要不要拦由策略决定
    if (askOp) {
      await askOp({
        action: spec.name,
        reason: spec.askReason?.(params) ?? null,
        force: !!params.force,
        delete: !!params.delete,
        command: formatGitCommand(spec.name, params),
        toolCallId,
        ...owner
      })
    }

    const needsHttp = spec.name === 'fetch' || spec.name === 'push' || spec.name === 'clone'
    const http =
      needsHttp && resolveHttp ? await resolveHttp({ dir: env.dir, params, signal }) : undefined
    const out = await withGitDirLock(env.dir, () =>
      dispatch(env, cacheFor(env.dir), spec.name, params, http)
    )
    if (signal?.aborted) throw new Error(abortError)
    return toResult(spec.name, out)
  }

  return {
    name: GIT_TOOL_NAME,
    label,
    description: description ?? buildGitToolDescription(),
    parameters: buildGitParamsSchema(),
    replay: 'unsafe',
    outputLimits: backstopOutputLimits({}),
    execute: (args, api, context) =>
      catchToolErrors(context, async () =>
        toExecutionResult(
          await run(
            api.callId,
            { taskId: api.taskId, conversationId: api.conversationId },
            args,
            context.abortSignal
          ),
          GIT_TOOL_NAME
        )
      )
  }
}
