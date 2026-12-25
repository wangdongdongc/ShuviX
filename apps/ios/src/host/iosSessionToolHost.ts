/**
 * iOS `session` 工具的宿主端口适配 —— **不是**一个独立的 `session` 工具。
 *
 * schema、动作枚举与旧名别名、标题规则（≤60 字等）、memo 幂等键、`replay: 'safe'`、`<session>` 排版、
 * `details.background` 全部由 `@shuvix/agent-runtime` 的 `SessionTool` 统一负责。本文件只做宿主事实映射：
 * 把 `SessionToolRunner` / `SessionToolHost` 的端口调方法翻译到 iOS 的 `SessionHost`（`DurableSession`）、
 * `IosSessionCatalog` 与共享 `SecurityContext`；选择题/应答校验、状态映射、日期区间校验、pendingAsks 映射
 * 等纯规则也直接调 `agent-runtime` 的共享函数，不在 iOS 重写。
 */
import type { Session } from '@shuvix/app-storage'
import {
  ACTIVE_LIST_MAX,
  SESSION_SEND_CONFIRM_MS,
  buildSessionOutline,
  carrySessionRedactions,
  isSessionSendUndelivered,
  localDate,
  pickSessionQuestion,
  sessionActiveForWait,
  sessionAnswerResponse,
  sessionBlockedErrorText,
  sessionPendingAsksFromInputs,
  subSessionStatusOf,
  validateActiveSessionRange,
  type ActiveSessionRow,
  type AuthorizeSessionAccess,
  type DurableSession,
  type OutlineResult,
  type PromptOutcome,
  type SecurityContext,
  type SessionToolHost,
  type SessionToolRunner,
  type SubSessionInfo,
  type SessionTarget,
  type SubmitResult,
  type WaitOutcome
} from '@shuvix/agent-runtime'

export interface IosSessionToolHostDeps {
  /** 工具所属会话（与 `ToolContext.sessionId` 同义：root 自身 / 派生归属会话） */
  sessionId: string
  label: string
  sessionCatalog: {
    getById(id: string): Session | undefined
    list(): Session[]
  }
  openSession(sessionId: string): Promise<DurableSession>
  getSession(sessionId: string): DurableSession | undefined
  entryCallbacks(sessionId: string): {
    onAdmitted: (info: { entryId?: number }) => void
    onPlaced: (info: { entryId: number }) => void
  }
  security(sessionId: string): SecurityContext
  projectFacts(projectId: string | null): { id: string; name: string; path: string }
  /** 创建子会话目录行及宿主侧初始化（ACL、日历、广播等由桥接提供） */
  createSubSessionRow(params: {
    id: string
    parentId: string
    title?: string
    agentProfile?: string
  }): Promise<{ id: string; title: string }>
  renameSessionRow(sessionId: string, title: string): Promise<void>
  moveSessionProject(sessionId: string, projectId: string | null): Promise<boolean>
}

function localDayOf(ts: number): string {
  const d = new Date(ts)
  const mm = String(d.getMonth() + 1).padStart(2, '0')
  const dd = String(d.getDate()).padStart(2, '0')
  return `${d.getFullYear()}-${mm}-${dd}`
}

class IosSessionRunner implements SessionToolRunner {
  private readonly inFlight = new Map<string, Set<Promise<SubmitResult>>>()

  constructor(private readonly deps: IosSessionToolHostDeps) {}

  private trackInFlight(childId: string, done: Promise<SubmitResult>): void {
    let bucket = this.inFlight.get(childId)
    if (!bucket) {
      bucket = new Set()
      this.inFlight.set(childId, bucket)
    }
    bucket.add(done)
    void done.then(() => {
      bucket.delete(done)
      if (bucket.size === 0) this.inFlight.delete(childId)
    })
  }

  /** 事件驱动地等到 cond 成立（或 timeout / abort）；同时监听运行状态、输入请求与在飞提交 */
  private awaitCondition(
    ds: DurableSession,
    cond: () => boolean,
    signal: AbortSignal | undefined,
    timeoutMs: number
  ): Promise<'ok' | 'timeout' | 'aborted'> {
    return new Promise((resolve) => {
      let settled = false
      const finish = (v: 'ok' | 'timeout' | 'aborted'): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        unsubRun()
        unsubIn()
        signal?.removeEventListener('abort', onAbort)
        resolve(v)
      }
      const check = (): void => {
        if (!settled && cond()) finish('ok')
      }
      const timer = setTimeout(() => finish('timeout'), Math.max(0, timeoutMs))
      const unsubRun = ds.onRunStateChange(check)
      const unsubIn = ds.subscribeInputs({ onRequest: check, onResolved: check })
      const onAbort = (): void => finish('aborted')
      if (signal?.aborted) {
        finish('aborted')
        return
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      for (const p of this.inFlight.get(ds.sessionId) ?? []) void p.then(check, check)
      check()
    })
  }

  private ownChildren(parentId: string): Session[] {
    return this.deps.sessionCatalog.list().filter((row) => row.parentId === parentId)
  }

  private resolveTarget(
    parentId: string,
    rawChildId: string | undefined
  ): SessionTarget | { error: string } {
    const id = (rawChildId ?? '').trim()
    if (id) {
      const row = this.deps.sessionCatalog.getById(id)
      if (!row) return { error: `Session "${id}" was not found.` }
      return {
        id: row.id,
        title: row.title,
        relation: row.parentId === parentId ? 'sub-session' : 'other'
      }
    }
    const children = this.ownChildren(parentId)
    if (children.length === 0) {
      return {
        error:
          'No sub-session to address: pass `session_id`, or create one with "create-sub-session".'
      }
    }
    if (children.length === 1) {
      const only = children[0]
      return { id: only.id, title: only.title, relation: 'sub-session' }
    }
    return {
      error: `Which session? Pass \`session_id\`:\n${children.map((c) => `  ${c.id}  ${c.title}`).join('\n')}`
    }
  }

  private statusOf(id: string, ds: DurableSession | undefined): SubSessionInfo['status'] {
    const row = this.deps.sessionCatalog.getById(id)
    const live = ds
      ? {
          pendingInputCount: ds.pendingInputCount,
          busy: ds.isBusy(),
          interrupted: ds.isInterrupted()
        }
      : undefined
    return subSessionStatusOf(live, row?.settings?.runState)
  }

  private hasAnswerableQuestion(ds: DurableSession | undefined, drivenByCaller: boolean): boolean {
    if (!ds) return false
    return Boolean(
      sessionPendingAsksFromInputs(ds.pendingInputs(), drivenByCaller)?.some(
        (a) => a.kind === 'question' && a.answerable
      )
    )
  }

  private buildInfo(
    target: SessionTarget,
    ds: DurableSession | undefined,
    parentId: string
  ): SubSessionInfo {
    const row = this.deps.sessionCatalog.getById(target.id)
    const ownTurn = ds?.drivenRun?.parentId === parentId
    const pendingAsks = ds ? sessionPendingAsksFromInputs(ds.pendingInputs(), ownTurn) : undefined
    const summaries = ds?.pendingInputSummaries
    return {
      id: target.id,
      title: target.title,
      status: this.statusOf(target.id, ds),
      relation: target.relation,
      driven: Boolean(ds?.drivenRun),
      updatedAt: row?.updatedAt ?? 0,
      ...(summaries?.length ? { blockedOn: summaries } : {}),
      ...(pendingAsks ? { pendingAsks } : {})
    }
  }

  private async authorizeTarget(
    parentId: string,
    target: SessionTarget,
    access: 'read' | 'write',
    authorize: AuthorizeSessionAccess | undefined,
    ownTurn = false
  ): Promise<void> {
    if (target.relation === 'other' && authorize) {
      await authorize(target, access, ownTurn)
    }
  }

  private async lastAnswerFields(
    ds: DurableSession
  ): Promise<{ answer?: string; isError?: boolean }> {
    try {
      const last = await ds.lastAnswer()
      if (!last) return {}
      return last.isError ? { answer: last.text, isError: true } : { answer: last.text }
    } catch {
      return {}
    }
  }

  async create(
    parentId: string,
    params: { title?: string; agentProfile?: string; id?: string }
  ): Promise<{ error: string } | { id: string; title: string }> {
    const existing = params.id ? this.deps.sessionCatalog.getById(params.id) : undefined
    if (existing && existing.parentId === parentId)
      return { id: existing.id, title: existing.title }
    if (!this.deps.sessionCatalog.getById(parentId)) {
      return {
        error: 'This task is not attached to a session — sub-sessions are unavailable here.'
      }
    }
    const id = params.id ?? `sess-${crypto.randomUUID()}`
    return this.deps.createSubSessionRow({
      id,
      parentId,
      ...(params.title !== undefined ? { title: params.title } : {}),
      ...(params.agentProfile !== undefined ? { agentProfile: params.agentProfile } : {})
    })
  }

  async prompt(params: {
    parentId: string
    childId: string
    message: string
    requestId?: string
    authorize?: AuthorizeSessionAccess
  }): Promise<{ error: string } | PromptOutcome> {
    const resolved = this.resolveTarget(params.parentId, params.childId)
    if ('error' in resolved) return resolved
    const child = resolved
    const message = params.message.trim()
    if (!message) return { error: 'Pass the message text in `message` (a non-empty string).' }

    const ds = await this.deps.openSession(child.id)
    const reqState = params.requestId ? await ds.requestState(params.requestId) : 'none'
    if (params.requestId && reqState === 'settled') return { kind: 'finished', id: child.id }
    if (reqState === 'none') {
      const status = this.statusOf(child.id, ds)
      if (status === 'running' || status === 'waiting-input') {
        return { error: `Session "${child.title}" is ${status}. Send again when it is idle.` }
      }
      await this.authorizeTarget(params.parentId, child, 'write', params.authorize, false)
    }

    const parentTitle = this.deps.sessionCatalog.getById(params.parentId)?.title
    const done = ds
      .submitUser(message, {
        ...this.deps.entryCallbacks(child.id),
        ...(params.requestId
          ? { requestId: params.requestId, driven: { parentId: params.parentId, background: true } }
          : {}),
        source: {
          kind: 'session',
          sessionId: params.parentId,
          ...(parentTitle ? { title: parentTitle } : {})
        }
      })
      .catch((err): SubmitResult => ({ error: err instanceof Error ? err.message : String(err) }))
    this.trackInFlight(child.id, done)

    const early = await Promise.race([
      done.then((result) => ({ settled: true as const, result })),
      new Promise<{ settled: false }>((resolve) =>
        setTimeout(() => resolve({ settled: false }), SESSION_SEND_CONFIRM_MS)
      )
    ])
    if (early.settled) {
      if (isSessionSendUndelivered(early.result) && early.result.error) {
        return { error: early.result.error }
      }
      return { kind: 'started', id: child.id }
    }
    if (this.hasAnswerableQuestion(ds, true)) {
      return { kind: 'input', id: child.id, info: this.buildInfo(child, ds, params.parentId) }
    }
    return { kind: 'started', id: child.id }
  }

  async answer(params: {
    parentId: string
    childId: string
    askId?: string
    selections?: readonly string[]
    message?: string
    authorize?: AuthorizeSessionAccess
  }): Promise<{ error: string } | PromptOutcome> {
    const resolved = this.resolveTarget(params.parentId, params.childId)
    if ('error' in resolved) return resolved
    const child = resolved
    const ds = await this.deps.openSession(child.id)
    const pending = ds.pendingInputs()
    const picked = pickSessionQuestion(pending, child, params.askId, {
      blockedMessage: () =>
        sessionBlockedErrorText({
          title: child.title,
          asks: sessionPendingAsksFromInputs(pending, ds.drivenRun?.parentId === params.parentId),
          pendingSummaries: ds.pendingInputSummaries
        })
    })
    if ('error' in picked) return picked
    const answer = sessionAnswerResponse(picked.question, params.selections, params.message)
    if ('error' in answer) return answer
    const ownTurn = ds.drivenRun?.parentId === params.parentId
    await this.authorizeTarget(params.parentId, child, 'write', params.authorize, ownTurn)
    const ok = ds.respondToInput(picked.question.id, answer.response, {
      clientId: `parent:${params.parentId}`
    })
    if (!ok) {
      return {
        error: `The question in session "${child.title}" was already answered — nothing was sent.`
      }
    }
    return { kind: 'started', id: child.id }
  }

  async steer(params: {
    parentId: string
    childId: string
    message: string
    requestId: string
    authorize?: AuthorizeSessionAccess
  }): Promise<{ error: string } | { id: string; title: string; earlier?: boolean }> {
    const resolved = this.resolveTarget(params.parentId, params.childId)
    if ('error' in resolved) return resolved
    const child = resolved
    const message = params.message.trim()
    if (!message) return { error: 'Pass the message text in `message` (a non-empty string).' }
    const ds = await this.deps.openSession(child.id)
    if ((await ds.requestState(params.requestId)) !== 'none') {
      return { id: child.id, title: child.title, earlier: true }
    }
    if (this.statusOf(child.id, ds) !== 'running') {
      return {
        error: `Session "${child.title}" is not running a turn you can steer. Use "prompt-session" instead.`
      }
    }
    await this.authorizeTarget(
      params.parentId,
      child,
      'write',
      params.authorize,
      ds.drivenRun?.parentId === params.parentId
    )
    const res = await ds.steer(message, {
      ...this.deps.entryCallbacks(child.id),
      requestId: params.requestId,
      source: { kind: 'session', sessionId: params.parentId }
    })
    if (res.error) return { error: res.error }
    return { id: child.id, title: child.title }
  }

  async inspect(params: {
    parentId: string
    childId: string
    query: Parameters<typeof buildSessionOutline>[2]
    authorize?: AuthorizeSessionAccess
  }): Promise<{ error: string } | { info: SubSessionInfo; result: OutlineResult }> {
    const resolved = this.resolveTarget(params.parentId, params.childId)
    if ('error' in resolved) return resolved
    const child = resolved
    await this.authorizeTarget(params.parentId, child, 'read', params.authorize)
    const ds = await this.deps.openSession(child.id)
    const view = await ds.viewSnapshot()
    const row = this.deps.sessionCatalog.getById(child.id)
    const result = buildSessionOutline(
      view,
      { readerId: params.parentId, sources: new Map(), topLevel: !row?.parentId },
      params.query
    )
    if (result.kind === 'error') return { error: result.error }
    return { info: this.buildInfo(child, ds, params.parentId), result }
  }

  async wait(params: {
    parentId: string
    childId?: string
    timeoutSeconds: number
    signal?: AbortSignal
    rerunTargets?: readonly string[]
    onTargets?: (targets: string[]) => Promise<void>
    authorize?: AuthorizeSessionAccess
  }): Promise<{ error: string } | WaitOutcome> {
    const ids = params.rerunTargets
      ? [...params.rerunTargets]
      : params.childId?.trim()
        ? [params.childId.trim()]
        : this.ownChildren(params.parentId).map((r) => r.id)
    if (params.onTargets) await params.onTargets(ids)
    if (ids.length === 0) return { kind: 'settled', results: [] }

    const targets: Array<{ target: SessionTarget; ds: DurableSession }> = []
    for (const id of ids) {
      const resolved = this.resolveTarget(params.parentId, id)
      if ('error' in resolved) return resolved
      await this.authorizeTarget(params.parentId, resolved, 'read', params.authorize)
      targets.push({ target: resolved, ds: await this.deps.openSession(resolved.id) })
    }

    const timeoutMs = Math.max(0, params.timeoutSeconds) * 1000
    const settled = await Promise.all(
      targets.map(async (item) => {
        const outcome = await this.awaitCondition(
          item.ds,
          () =>
            !sessionActiveForWait(
              this.statusOf(item.target.id, item.ds),
              this.hasAnswerableQuestion(item.ds, item.ds.drivenRun?.parentId === params.parentId)
            ) && (this.inFlight.get(item.target.id)?.size ?? 0) === 0,
          params.signal,
          timeoutMs
        )
        const last = await this.lastAnswerFields(item.ds)
        return {
          outcome,
          row: { ...this.buildInfo(item.target, item.ds, params.parentId), ...last }
        }
      })
    )
    const results = settled.map((s) => s.row)
    let kind: WaitOutcome['kind'] = 'settled'
    if (settled.some((s) => s.outcome === 'aborted') || params.signal?.aborted) kind = 'aborted'
    else if (settled.some((s) => s.outcome === 'timeout')) kind = 'timeout'
    else if (results.some((r) => r.status === 'waiting-input')) {
      kind = results.some(
        (r) =>
          r.status === 'waiting-input' &&
          r.pendingAsks?.some(
            (a: { kind: string; answerable?: boolean }) => a.kind === 'question' && a.answerable
          )
      )
        ? 'asking'
        : 'blocked'
    }
    return { kind, results }
  }

  async waitForFollowingTurn(params: {
    parentId: string
    childId: string
    timeoutSeconds: number
    signal?: AbortSignal
    authorize?: AuthorizeSessionAccess
  }): Promise<{ error: string } | WaitOutcome> {
    const resolved = this.resolveTarget(params.parentId, params.childId)
    if ('error' in resolved) return resolved
    const child = resolved
    await this.authorizeTarget(params.parentId, child, 'read', params.authorize)
    const ds = await this.deps.openSession(child.id)

    let leftIdle = ds.isBusy() || ds.runState !== 'idle'
    const immediate = ds.isInterrupted() || ds.pendingInputCount > 0
    const outcome = immediate
      ? 'ok'
      : await this.awaitCondition(
          ds,
          () => {
            if (ds.isInterrupted() || ds.pendingInputCount > 0) return true
            if (ds.isBusy() || ds.runState !== 'idle') {
              leftIdle = true
              return false
            }
            return leftIdle
          },
          params.signal,
          Math.max(0, params.timeoutSeconds) * 1000
        )
    const last = await this.lastAnswerFields(ds)
    const info = this.buildInfo(child, ds, params.parentId)
    const kind: WaitOutcome['kind'] =
      outcome === 'aborted'
        ? 'aborted'
        : outcome === 'timeout'
          ? 'timeout'
          : info.status === 'waiting-input'
            ? info.pendingAsks?.some((a) => a.kind === 'question' && a.answerable)
              ? 'asking'
              : 'blocked'
            : 'settled'
    return { kind, results: [{ ...info, ...last }] }
  }

  list(parentId: string): { error: string } | { subSessions: SubSessionInfo[] } {
    return {
      subSessions: this.ownChildren(parentId).map((row) =>
        this.buildInfo(
          { id: row.id, title: row.title, relation: 'sub-session' },
          this.deps.getSession(row.id),
          parentId
        )
      )
    }
  }

  listActive(
    callerId: string,
    since: string,
    until: string | undefined,
    canRead: (target: { id: string; title: string }) => boolean
  ):
    | { error: string }
    | {
        since: string
        until: string
        rows: ActiveSessionRow[]
        hidden: number
        truncated: number
      } {
    const range = validateActiveSessionRange(since, until, localDate())
    if ('error' in range) return range
    const inRange = this.deps.sessionCatalog
      .list()
      .filter((row) => {
        const day = localDayOf(row.lastActiveAt ?? row.updatedAt ?? row.createdAt)
        return day >= range.start && day <= range.end
      })
      .sort((a, b) => (b.lastActiveAt ?? b.updatedAt) - (a.lastActiveAt ?? a.updatedAt))
    const rows: ActiveSessionRow[] = []
    let hidden = 0
    let allowed = 0
    for (const row of inRange) {
      if (!canRead({ id: row.id, title: row.title })) {
        hidden += 1
        continue
      }
      allowed += 1
      if (rows.length >= ACTIVE_LIST_MAX) continue
      rows.push({
        id: row.id,
        title: row.title,
        lastActiveAt: new Date(row.lastActiveAt ?? row.updatedAt).toISOString(),
        bot: row.settings.bot ?? '',
        inputs: [],
        ...(row.id === callerId
          ? { self: true }
          : row.parentId === callerId
            ? { relation: 'sub-session' }
            : {})
      })
    }
    return {
      since: range.start,
      until: range.end,
      rows,
      hidden,
      truncated: Math.max(0, allowed - ACTIVE_LIST_MAX)
    }
  }

  async read(
    parentId: string,
    rawChildId: string,
    authorize?: AuthorizeSessionAccess
  ): Promise<
    { error: string } | ({ info: SubSessionInfo } & { answer?: string; isError?: boolean })
  > {
    const resolved = this.resolveTarget(parentId, rawChildId)
    if ('error' in resolved) return resolved
    const child = resolved
    const peeked = this.deps.getSession(child.id)
    await this.authorizeTarget(
      parentId,
      child,
      'read',
      authorize,
      peeked?.drivenRun?.parentId === parentId
    )
    const ds = await this.deps.openSession(child.id)
    return { info: this.buildInfo(child, ds, parentId), ...(await this.lastAnswerFields(ds)) }
  }

  async stop(
    parentId: string,
    rawChildId: string,
    authorize?: AuthorizeSessionAccess
  ): Promise<{ error: string } | { stopped: boolean; id: string }> {
    const resolved = this.resolveTarget(parentId, rawChildId)
    if ('error' in resolved) return resolved
    const child = resolved
    const ds = this.deps.getSession(child.id)
    if (!ds || (!ds.isBusy() && ds.pendingInputCount === 0)) return { stopped: false, id: child.id }
    await this.authorizeTarget(
      parentId,
      child,
      'write',
      authorize,
      ds.drivenRun?.parentId === parentId
    )
    await ds.abort()
    return { stopped: true, id: child.id }
  }
}

/** 为 iOS 构造 `SessionTool` 的 `SessionToolHost` 端口（工具实例用 agent-runtime 的 `new SessionTool(host)`）。 */
export function createIosSessionToolHost(deps: IosSessionToolHostDeps): SessionToolHost {
  const runner = new IosSessionRunner(deps)
  const rowFacts = (sessionId: string): { lastActiveAt: string; bot: string } => {
    const row = deps.sessionCatalog.getById(sessionId)
    const ts = row?.lastActiveAt ?? row?.createdAt ?? 0
    return { lastActiveAt: new Date(ts).toISOString(), bot: row?.settings.bot ?? '' }
  }
  return {
    label: deps.label,
    sessionId: () => deps.sessionId,
    runner,
    setTitleRefusal: (sessionId) =>
      deps.sessionCatalog.getById(sessionId)
        ? null
        : 'This task is not attached to a session — there is nothing to rename.',
    updateTitle: (sessionId, title) => deps.renameSessionRow(sessionId, title),
    carryRedactionsTo: (fromId, toId, texts) =>
      carrySessionRedactions(
        [fromId],
        toId,
        texts,
        async (id) => (await deps.openSession(id)).redaction
      ),
    carryRedactionsFrom: (fromIds, toId, texts) =>
      carrySessionRedactions(
        fromIds,
        toId,
        texts,
        async (id) => (await deps.openSession(id)).redaction
      ),
    authorizeAccess: async (req) => {
      await deps.security(deps.sessionId).enforceSession(
        req.access,
        { ...req.object, ...rowFacts(req.object.sessionId) },
        {
          toolCallId: req.toolCallId,
          toolName: 'session',
          operation: req.operation,
          ...(req.signal ? { signal: req.signal } : {}),
          ...(req.message?.trim() ? { preview: { kind: 'message', text: req.message } } : {}),
          abortError: 'Aborted'
        }
      )
    },
    canReadSession: (target) =>
      deps.security(deps.sessionId).evaluate('read', {
        type: 'session',
        sessionId: target.id,
        title: target.title,
        ownTurn: false,
        ...rowFacts(target.id)
      }).effect === 'allow',
    move: {
      plan: (ownerId, ids) => {
        const owner = deps.sessionCatalog.getById(ownerId)
        if (!owner) {
          return {
            error: 'This task is not attached to a session — the session tool is unavailable here.'
          }
        }
        if (!owner.projectId) {
          return {
            error:
              'This session does not belong to a project, so there is no project to move sessions into. Open a session in the destination project and ask there.'
          }
        }
        const candidates = []
        const refused: Array<{ id: string; title?: string; reason: string }> = []
        const already: Array<{ id: string; title: string }> = []
        for (const id of [...new Set(ids)].slice(0, 50)) {
          if (id === ownerId) {
            refused.push({
              id,
              reason: 'A session cannot be moved into its own project from here.'
            })
            continue
          }
          const row = deps.sessionCatalog.getById(id)
          if (!row) {
            refused.push({ id, reason: 'No such session.' })
            continue
          }
          if (row.projectId === owner.projectId) {
            already.push({ id: row.id, title: row.title })
            continue
          }
          candidates.push({
            id: row.id,
            title: row.title,
            fromProject: deps.projectFacts(row.projectId ?? null),
            children: descendantIds(deps.sessionCatalog, row.id)
          })
        }
        return { project: deps.projectFacts(owner.projectId), candidates, already, refused }
      },
      authorize: async (req) => {
        for (const s of req.sessions) {
          await deps.security(deps.sessionId).enforceSession(
            'move',
            { sessionId: s.id, title: s.title, ownTurn: false, ...rowFacts(s.id) },
            {
              toolCallId: req.toolCallId,
              toolName: 'session',
              operation: req.operation,
              ...(req.signal ? { signal: req.signal } : {}),
              preview: { kind: 'session-move', project: req.project, sessions: req.sessions },
              abortError: 'Aborted'
            }
          )
        }
      },
      apply: async (ownerId, plan) => {
        const moved = []
        for (const c of plan.candidates) {
          if (!(await deps.moveSessionProject(c.id, plan.project.id))) continue
          // 整棵子会话树一起搬（与审批卡 subSessions 承诺的数量一致）
          let movedChildren = 0
          for (const childId of c.children) {
            if (await deps.moveSessionProject(childId, plan.project.id)) movedChildren += 1
          }
          moved.push({
            id: c.id,
            title: c.title,
            fromProject: c.fromProject.name,
            subSessions: movedChildren,
            directoryChanged: false,
            promptNotRebuilt: 0
          })
        }
        return { project: plan.project, moved, already: plan.already, refused: plan.refused }
      }
    }
  }
}

function descendantIds(
  catalog: IosSessionToolHostDeps['sessionCatalog'],
  rootId: string
): string[] {
  const all = catalog.list()
  const out: string[] = []
  const seen = new Set<string>([rootId])
  const queue = [rootId]
  while (queue.length > 0) {
    const pid = queue.shift()!
    for (const row of all) {
      if (row.parentId !== pid || seen.has(row.id)) continue
      seen.add(row.id)
      out.push(row.id)
      queue.push(row.id)
    }
  }
  return out
}
