/**
 * SessionProjector（phase 3，P3-03）—— 一条打开着的 durable 会话的「界面现在长什么样」，作为一份 chord
 * 复制状态（`MutableReplicatedState<SessionView>`）维护，供 SyncHub（P3-04）推给每个前端。
 *
 * **内容来源是 `conversation.watch(ctx)`**（P3-03 设计稿的修订）：durable 的视图挂载按提交发布前进，
 * 每一帧（精确、有序、异步，在微任务里）给出 `{entries, docs}`（含 `pi.live` / `pi.inbox`）。帧处理器
 * 把它喂给纯投影（`project.ts`）再逐字段对齐进状态（`reconcile.ts`）—— 流式文字是 `a` 操作，新消息是一条
 * `p`。帧处理器不在 Session 的提交监听里，下游（SyncHub 的发送）抛错也只记日志，碰不到会话（PIN-03）。
 * 逐帧的代价与会话长度基本无关（P4-09b）：投影带着一份 `ProjectionMemo`，没变的消息交回上一帧的对象；
 * 对齐拿上一次写进状态的那份视图当 `prev`，同一引用的子树整个跳过（见 `revise`）。
 *
 * 帧里没有、但投影要的东西由一条**同步的旁路**（`subscribeCommits`）先记下：
 *  - `submission` 变化：requestId → 落下的条目（显示侧车按它落到 user 条目上）、submission id → requestId
 *    （排队的内联 Token 输入按它找显示侧车，PIN-17 / PIN-22）；
 *  - `DisplayDoc` 与 `SourceDoc`（输入的来源 → 用户消息的 `metadata.origin`）变化（每个对话各一份）；
 *  - `SessionStateDoc.currentConversation` 变化 → 换挂载（回退 fork 之后，PIN-07：`state.replace`，一条
 *    `["r"]`）；
 *  - 任务的中止标记与每个任务最后一条 assistant 的 stopReason（运行结束的原因，PIN-05）；
 *  - 派生 agent 对话的 `pi.live.run` 出现 / 消失（它们的运行生命周期，PIN-20 / PIN-06）。
 * 旁路先于帧（同一次发布里，帧要等微任务），所以帧处理器读到的旁路状态总是已经包含这一帧的那次发布。
 *
 * 其余两路输入：询问（`PendingInputRequests` 的多钩子，PIN-02，询问变化是一次没有提交的修订）与运行状态
 * （`DurableSession.onRunStateChange`，PIN-23：`markResumed` 那种没有发布的转变也有一次只改
 * `run.state` 的修订）。运行状态在处理时现读。
 *
 * 挂载（PIN-01、P3-03-51）：先挂旁路，再取 watch（它的初值之后的每次发布都会成为一帧），再读 DisplayDoc、
 * SourceDoc 与 submission（一个只读提交）—— 三步之间的发布一条都不会丢。全部就绪之后才建状态、`projector()` 才落定，
 * 所以第一份可见的值就是完整的（不会先给一版没有显示侧车的）。挂载只读：不开启调度器、不产生发布。
 *
 * 运行生命周期（PIN-04/05/06）：根对话按相邻两帧之间 `pi.live.run` 的出现 / 消失；派生 agent 的对话按
 * 旁路里 `pi.live` 的变化。都在帧（发布）之后的微任务里送出，监听器各自隔离。挂载从不发信号；只有发过
 * `started` 的运行才会有 `ended`；关停中的会话什么都不发。
 *
 * 共享与回收：`DurableSession.projector()` 惰性建一个、同一时刻只有一个；`acquire()` / `release()` 计数，
 * 最后一个 release 之后拆掉（状态保留最后的值）；会话关停时一并拆掉。不依赖 Node / Electron。
 */
import type { Context } from '@earendil-works/chord/context'
import {
  replicatedState,
  type MutableReplicatedState,
  type ReplicatedStateDelivery
} from '../../sync/replicatedState'
import {
  AssistantEntry,
  LiveDoc,
  UserEntry,
  type CommitPublication,
  type ConversationId,
  type ConversationView,
  type EntryId,
  type EntryRecord,
  type Harness,
  type InboxState,
  type JsonObject,
  type LiveState,
  type SubmissionId,
  type TaskId,
  type WatchHandle
} from '@earendil-works/pi-durable'
import { inputOriginOf, type InputOrigin } from '@shuvix/chat-protocol/types/inputOrigin'
import type { InputRequest } from '@shuvix/chat-protocol/types/inputRequest'
import type { RunViewState, SessionView } from '@shuvix/chat-protocol/types/sessionView'
import type { RuntimeLogger } from '../../types'
import { backgroundContext as BG, errorText } from '../context'
import { DisplayDoc, SessionStateDoc, SourceDoc, type SessionState } from '../docs'
import type { PendingInputHooks } from '../inputRequests'
import { displayItemOf, type DisplayItem } from './display'
import { ProjectionMemo, projectSessionView } from './project'
import { reconcile } from './reconcile'

// ─────────────────────────── 公共类型 ───────────────────────────

/** 运行结束的原因（PIN-05） */
export type RunEndReason = 'ok' | 'aborted' | 'error'

/**
 * 运行生命周期信号（PIN-06）：根对话的一轮运行、或一个派生 agent 对话的一轮运行开始 / 结束。
 * `agentId` 只在派生 agent 的对话上有。主进程内部用（P3-08 据此发 `agent_start` / `agent_end`、通知、
 * Chrome 调试租约）。
 */
export type RunLifecycleSignal =
  | {
      readonly kind: 'started'
      readonly sessionId: string
      readonly conversationId: number
      readonly taskId: number
      readonly agentId?: string
    }
  | {
      readonly kind: 'ended'
      readonly sessionId: string
      readonly conversationId: number
      readonly taskId: number
      readonly agentId?: string
      readonly reason: RunEndReason
    }

export type RunLifecycleListener = (signal: RunLifecycleSignal) => void

/** 一次 `acquire()` 的句柄：同一个投影的所有句柄共享同一份状态 */
export interface ProjectorHandle<V extends object> {
  /**
   * 复制状态（只有投影写它；消费方只读 —— 类型是可变的，只为让 SyncHub 能把它交给 chord 的服务提供方，
   * 以及测试能制造竞态）。投影拆掉之后它保留最后的值。
   */
  readonly state: MutableReplicatedState<V>
  /** 归还（幂等）；最后一个归还时投影拆掉 */
  release(): void
}

/** 一条会话的界面投影（`DurableSession.projector()`） */
export interface SessionProjector {
  readonly sessionId: string
  /** 此刻的视图（= 任何一个句柄的 `state.value`） */
  readonly value: SessionView
  /** 已拆掉（最后一个句柄归还，或会话关停）；拆掉的投影不能再 acquire —— 重新 `projector()` */
  readonly disposed: boolean
  /** 借一个句柄（计数 +1）；已拆掉 → 抛错 */
  acquire(): ProjectorHandle<SessionView>
  /** 订阅运行生命周期（根对话与派生 agent 的对话）；返回退订函数。监听器抛错只记日志 */
  onRunLifecycle(listener: RunLifecycleListener): () => void
}

/**
 * 投影向会话要的东西（DurableSession 内部实现；不是公共接口）。
 * `harness` 是**原始**的 Harness（不经开启调度器的观测代理 —— 投影只读）。
 */
export interface ProjectorHost {
  readonly sessionId: string
  readonly harness: Harness
  readonly logger: RuntimeLogger
  readonly closed: boolean
  /** 会话（根）的运行状态（同步真值） */
  readonly runState: RunViewState
  /** 当前对话（R11：指针指向不存在的对话 → 根，并记警告） */
  currentConversationId(): Promise<ConversationId>
  /** 一个对话自己的运行状态：有生成任务 → 调度器开着 busy / 停着 interrupted；否则 idle */
  conversationRunState(conversationId: ConversationId): RunViewState
  /** 根运行状态的变化（微任务里调用；含没有发布的 `markResumed`）；返回退订函数 */
  onRunStateChange(listener: () => void): () => void
  /** 询问的钩子（PIN-02）；返回退订函数 */
  subscribeInputs(hooks: PendingInputHooks): () => void
  /** 此刻挂着的询问 */
  pendingInputs(): InputRequest[]
  /** 派生 agent 对话的 agentId（不是派生 agent 的对话 → undefined） */
  agentIdOf(conversationId: ConversationId): string | undefined
}

// ─────────────────────────── 共用的投影核心 ───────────────────────────

const ROOT_REVISION_FAILED = 'projector revision failed'
const EMPTY_DISMISSED_ERRORS: ReadonlySet<string> = new Set()

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** `pi.live.run` 的 taskId；没有 run → undefined */
export function liveRunTask(live: unknown): TaskId | undefined {
  if (!isRecord(live) || !isRecord(live.run)) return undefined
  const taskId = live.run.taskId
  return typeof taskId === 'number' ? (taskId as TaskId) : undefined
}

/** 投影一帧要的那几样：哪个对话、这一帧、fork 祖先里的侧车落点（挂载与一次性投影共用） */
export interface MountFrame {
  readonly conversationId: ConversationId
  /** 要投影的那一帧 */
  readonly value: ConversationView
  /** fork 祖先里的 requestId → 条目（挂载时一次解析；它们之后不会再变） */
  readonly ancestorEntries: ReadonlyMap<string, EntryId>
}

/** 一次挂载：一个对话的 watch 与它挂上时解析出来的祖先侧车落点 */
export interface ProjectorMount extends MountFrame {
  readonly watch: WatchHandle<ConversationView>
  /** 最近处理过的一帧（挂载时 = watch 的初值） */
  value: ConversationView
  /** 换挂载之后旧挂载作废（它之后的帧一律丢掉） */
  stale: boolean
}

/** 正在跟踪的一轮运行（生命周期） */
interface TrackedRun {
  taskId: TaskId
  /** 发过 started（只有它才会有 ended） */
  emitted: boolean
  /** 被中断时挂上的：之后第一帧在跑且没被中止 → 补发 started（继续，PIN-04） */
  resumable: boolean
  /** 被中断时挂上的这一轮，根运行状态在帧之外变成过 busy（继续的 `markResumed`，P3-08-51） */
  resumedBusy?: boolean
  /** 派生 agent 的 id（根对话没有） */
  readonly agentId?: string
}

export interface ProjectorCoreOptions {
  /** 拆掉时（最后一个句柄归还 / 会话关停）通知 DurableSession 丢掉缓存 */
  onDispose?: () => void
}

/**
 * 投影核心：旁路、watch 挂载、显示侧车、帧 → 投影 → 对齐、句柄计数、生命周期送达。SessionProjector 与
 * AgentProjector 各自给出「投影什么」与「运行状态从哪来」。
 */
export abstract class ProjectorCore<V extends object> {
  protected readonly host: ProjectorHost
  private readonly options: ProjectorCoreOptions
  protected mount: ProjectorMount | undefined
  private stateRef: MutableReplicatedState<V> | undefined
  private refs = 0
  private disposedFlag = false
  private unsubscribers: (() => void)[] = []
  private refreshScheduled = false
  /** 对话 → requestId → 显示侧车（DisplayDoc 的值；旁路与挂载时的快照合起来） */
  private readonly displayDocs = new Map<ConversationId, Map<string, DisplayItem>>()
  /** 对话 → 已被「继续」自动隐藏的错误条目 id 集合（DisplayDoc.dismissedErrors；不可变引用，供 memo 按引用跳过） */
  private readonly dismissedErrorDocs = new Map<ConversationId, ReadonlySet<string>>()
  /** 对话 → requestId → 输入的来源（SourceDoc 的值，认得的那些；同上） */
  private readonly sourceDocs = new Map<ConversationId, Map<string, InputOrigin>>()
  /** 对话 → requestId → 落下的条目（旁路的 submission 变化与挂载时的查询） */
  private readonly requestEntries = new Map<ConversationId, Map<string, EntryId>>()
  /** 还排着队的 submission → requestId（排队输入的显示侧车；落下 / 落定之后删掉） */
  private readonly queuedRequests = new Map<SubmissionId, string>()
  /** 带着中止标记的生成任务（运行结束的原因） */
  private readonly abortedTasks = new Set<TaskId>()
  /** 任务 → 它最后一条 assistant 条目的 stopReason */
  private readonly stopReasons = new Map<TaskId, string>()
  private readonly lifecycleListeners = new Set<RunLifecycleListener>()
  /** 挂着的对话上正在跟踪的运行 */
  private rootRun: TrackedRun | undefined
  /** 别的对话上正在跟踪的运行（派生 agent；换挂载之后还没结束的旧根运行） */
  private readonly otherRuns = new Map<ConversationId, TrackedRun>()
  /** 投影的结构共享（P4-09b）：子类把它传给纯投影 */
  protected readonly memo = new ProjectionMemo()
  /**
   * 上一次写进状态的那份视图（投影交出的对象本身）与写完那一刻状态的根值（P4-09b）。`revise` 拿它当
   * `reconcile` 的 `prev` —— 前提「状态 ≡ 它」由 `prevForState` 逐帧核对。
   */
  private applied: { readonly view: V; readonly root: V } | undefined

  protected constructor(host: ProjectorHost, options: ProjectorCoreOptions) {
    this.host = host
    this.options = options
  }

  // ─── 子类给出的 ─────────────────────────────

  /** 一帧（或刷新）的视图 */
  protected abstract project(mount: MountFrame, runState: RunViewState): V
  /** 此刻挂着的对话的运行状态 */
  protected abstract runStateOf(conversationId: ConversationId): RunViewState
  /** 旁路的额外处理（指针变化 → 换挂载等）；在通用记账之后调用 */
  protected onPublication(_publication: CommitPublication): void {
    // 缺省：没有额外处理
  }
  /** 是否跟踪别的对话（派生 agent）的运行生命周期 */
  protected get tracksOtherRuns(): boolean {
    return false
  }

  // ─── 公共 ─────────────────────────────────

  get disposed(): boolean {
    return this.disposedFlag
  }

  get value(): V {
    return this.requireState().value
  }

  acquire(): ProjectorHandle<V> {
    if (this.disposedFlag) throw new Error('This projector is disposed; acquire a new one')
    const state = this.requireState()
    this.refs++
    let released = false
    return {
      state,
      release: () => {
        if (released) return
        released = true
        this.refs--
        if (this.refs === 0) this.dispose()
      }
    }
  }

  onRunLifecycle(listener: RunLifecycleListener): () => void {
    const entry: RunLifecycleListener = (signal) => listener(signal)
    this.lifecycleListeners.add(entry)
    return () => {
      this.lifecycleListeners.delete(entry)
    }
  }

  /**
   * 此刻的值，前提是它跟上了 `frame`（P3-07 PIN-14）：挂着同一个对话、处理过的最新一帧就是这一帧（视图
   * 挂载的值不可变，同一份引用 = 之后没有改动视图的发布）、没有待做的刷新；否则 undefined。
   */
  valueIfCurrent(conversationId: ConversationId, frame: ConversationView): V | undefined {
    const mount = this.mount
    const state = this.stateRef
    if (this.disposedFlag || state === undefined || mount === undefined || mount.stale) {
      return undefined
    }
    if (mount.conversationId !== conversationId) return undefined
    if (
      mount.value !== frame &&
      !(
        mount.value.conversation.id === frame.conversation.id &&
        mount.value.entries.length === frame.entries.length &&
        mount.value.entries.at(-1)?.id === frame.entries.at(-1)?.id &&
        mount.value.docs['pi.live'] === frame.docs['pi.live'] &&
        mount.value.docs['pi.inbox'] === frame.docs['pi.inbox']
      )
    ) {
      return undefined
    }
    if (this.refreshScheduled) return undefined
    return state.value
  }

  /**
   * 一次性投影（P3-07 PIN-13）：给定对话的一帧快照，读它的显示侧车与 submission 落点（一个只读提交），
   * 投影一次。不挂旁路、不取 watch、不建状态 —— 只给从没挂载过的实例用，用完即弃。
   */
  protected async projectFrame(
    conversationId: ConversationId,
    frame: ConversationView
  ): Promise<V> {
    await this.readSidecars(conversationId, true)
    const ancestorEntries = await this.lookupRequests(conversationId, frame.entries)
    return this.project(
      { conversationId, value: frame, ancestorEntries },
      this.runStateOf(conversationId)
    )
  }

  /** 拆掉（幂等）：停 watch、摘旁路与各路订阅；状态保留最后的值 */
  dispose(): void {
    if (this.disposedFlag) return
    this.disposedFlag = true
    for (const unsubscribe of this.unsubscribers.splice(0)) {
      try {
        unsubscribe()
      } catch {
        /* 退订失败无所谓 */
      }
    }
    const mount = this.mount
    if (mount !== undefined) {
      mount.stale = true
      void mount.watch.stop().catch(() => undefined)
    }
    this.lifecycleListeners.clear()
    try {
      this.options.onDispose?.()
    } catch {
      /* 缓存清理不会失败 */
    }
  }

  // ─── 挂载 ─────────────────────────────────

  /** 先挂旁路（子类在调 `mountConversation` 之前调它），返回之后的发布都会被记下 */
  protected attachSideChannel(): void {
    const observation = this.host.harness.observeCommits({
      advance: (publication) => this.sideChannel(publication),
      end: () => {}
    })
    this.unsubscribers.push(() => observation.detach())
  }

  /** 登记一个退订函数（拆掉时调用） */
  protected own(unsubscribe: () => void): void {
    if (this.disposedFlag) {
      unsubscribe()
      return
    }
    this.unsubscribers.push(unsubscribe)
  }

  /**
   * 挂上一个对话：取 watch，再读它的 DisplayDoc、SourceDoc 与 submission 落点（一个只读提交），返回挂载（还没开始
   * 收帧）。旁路必须已经挂好。
   */
  protected async attachConversation(conversationId: ConversationId): Promise<ProjectorMount> {
    const harness = this.host.harness
    const conversation = await harness.conversation(conversationId, BG)
    if (conversation === undefined) throw new Error(`Conversation ${conversationId} does not exist`)
    const watch = await conversation.watch(BG, { min: 2000, max: 4000 })
    try {
      const value = watch.value
      // 旁路记下的更新（挂载途中的写入）优先
      await this.readSidecars(conversationId, false)
      const ancestorEntries = await this.lookupRequests(conversationId, value.entries)
      return { conversationId, watch, value, ancestorEntries, stale: false }
    } catch (error) {
      void watch.stop().catch(() => undefined)
      throw error
    }
  }

  /**
   * 读一个对话的两份侧车快照进表：`overwrite` = 快照覆盖表里已有的（一次性投影）；否则旁路先记下的优先
   * （挂载途中的写入比快照新）
   */
  private async readSidecars(conversationId: ConversationId, overwrite: boolean): Promise<void> {
    const harness = this.host.harness
    const displaySnapshot = await harness.snapshot(DisplayDoc, conversationId, BG)
    const sourceSnapshot = await harness.snapshot(SourceDoc, conversationId, BG)
    const display = this.displayOf(conversationId)
    for (const [requestId, item] of Object.entries(displaySnapshot?.items ?? {})) {
      const parsed = displayItemOf(item)
      if (parsed !== undefined && (overwrite || !display.has(requestId))) {
        display.set(requestId, parsed)
      }
    }
    this.mergeDismissedErrors(conversationId, displaySnapshot?.dismissedErrors, overwrite)
    const sources = this.sourcesOf(conversationId)
    for (const [requestId, item] of Object.entries(sourceSnapshot?.items ?? {})) {
      const parsed = inputOriginOf(item)
      if (parsed !== undefined && (overwrite || !sources.has(requestId))) {
        sources.set(requestId, parsed)
      }
    }
  }

  /**
   * 侧车的落点（PIN-22）：每份侧车（显示侧车与来源）在当前对话、以及活上下文里出现过 `pi.user` 的每个祖先
   * 对话里各按 requestId 找一次 submission —— 与 `resolveDisplayItems` 同一判据（祖先里的条目必须在活上下文里）。
   * 当前对话的结果进旁路的表（之后的 submission 变化接着更新），还排着队的记下 submission id。
   */
  private async lookupRequests(
    conversationId: ConversationId,
    entries: readonly EntryRecord[]
  ): Promise<Map<string, EntryId>> {
    const ancestors = new Map<ConversationId, Set<EntryId>>()
    for (const entry of entries) {
      if (entry.kind !== UserEntry.kind || entry.conversationId === conversationId) continue
      let ids = ancestors.get(entry.conversationId)
      if (ids === undefined) {
        ids = new Set()
        ancestors.set(entry.conversationId, ids)
      }
      ids.add(entry.id)
    }
    const ancestorEntries = new Map<string, EntryId>()
    const requestIds = [
      ...new Set([
        ...(this.displayDocs.get(conversationId)?.keys() ?? []),
        ...(this.sourceDocs.get(conversationId)?.keys() ?? [])
      ])
    ]
    if (requestIds.length === 0) return ancestorEntries
    const own = this.requestEntriesOf(conversationId)
    await this.host.harness.commit(async (tx) => {
      for (const requestId of requestIds) {
        const record = await tx.submissionByRequest(conversationId, requestId)
        if (record !== undefined) {
          if (record.entry !== undefined) own.set(requestId, record.entry)
          else if (record.type === 'input' && record.status === 'queued') {
            this.queuedRequests.set(record.id, requestId)
          }
          continue
        }
        for (const [owner, ids] of ancestors) {
          const found = await tx.submissionByRequest(owner, requestId)
          if (found?.entry !== undefined && ids.has(found.entry)) {
            ancestorEntries.set(requestId, found.entry)
            break
          }
        }
      }
    }, BG)
    return ancestorEntries
  }

  /** 挂载就绪：建状态（第一份值）并开始收帧 */
  protected startMount(mount: ProjectorMount): void {
    this.mount = mount
    this.rootRun = this.initialRun(mount)
    const next = this.project(mount, this.runStateOf(mount.conversationId))
    // chord 接管初值不拷贝（「不可变的所有权」）：它从不改动接管的值，投影也从不改动交出去过的对象，所以
    // memo 之后接着复用它们在契约之内（挂载不为 P4-09b 多付一次整份拷贝）
    const state = this.guardSubscribers(replicatedState(next))
    this.stateRef = state
    this.applied = { view: next, root: state.value }
    this.listen(mount)
  }

  /**
   * 换挂载（PIN-07）：新挂载的整份值以 `state.replace` 交出（一条 `["r"]`），条目 id 不变所以前缀的消息
   * 看起来没动。旧对话上发过 started、还没结束的运行转去旁路接着跟（成对，PIN-04）。
   */
  protected switchMount(mount: ProjectorMount): void {
    const previous = this.mount
    if (previous !== undefined) {
      previous.stale = true
      void previous.watch.stop().catch(() => undefined)
      const run = this.rootRun
      if (run?.emitted === true && previous.conversationId !== mount.conversationId) {
        this.otherRuns.set(previous.conversationId, run)
      }
    }
    this.mount = mount
    this.rootRun = this.initialRun(mount)
    const state = this.requireState()
    const next = this.project(mount, this.runStateOf(mount.conversationId))
    this.write(state, next, () => state.replace(BG, next))
    this.listen(mount)
  }

  private listen(mount: ProjectorMount): void {
    mount.watch.start(async (call) => {
      if (call.kind === 'value') this.onFrame(mount, call.value)
    })
  }

  /** 挂载时的运行：在跑的不补发；被中断的等继续之后补发 started（PIN-04） */
  private initialRun(mount: ProjectorMount): TrackedRun | undefined {
    const taskId = liveRunTask(mount.value.docs[LiveDoc.definition.kind])
    if (taskId === undefined) return undefined
    const state = this.runStateOf(mount.conversationId)
    return { taskId, emitted: false, resumable: state === 'interrupted' }
  }

  // ─── 帧与刷新 ───────────────────────────────

  private onFrame(mount: ProjectorMount, value: ConversationView): void {
    if (mount.stale || this.disposedFlag || mount !== this.mount) return
    try {
      const previous = mount.value
      mount.value = value
      const runState = this.runStateOf(mount.conversationId)
      this.revise(mount, runState)
      this.trackRootRun(mount, previous, value, runState)
    } catch (error) {
      this.host.logger.warn(
        `session ${this.host.sessionId}: ${ROOT_REVISION_FAILED}: ${errorText(error)}`
      )
    }
  }

  /** 重算一次（询问 / 运行状态变了，没有新的帧）：同步 */
  protected reviseNow(): void {
    const mount = this.mount
    if (mount === undefined || this.disposedFlag || this.stateRef === undefined) return
    try {
      this.revise(mount, this.runStateOf(mount.conversationId))
    } catch (error) {
      this.host.logger.warn(
        `session ${this.host.sessionId}: ${ROOT_REVISION_FAILED}: ${errorText(error)}`
      )
    }
  }

  /** 微任务里重算一次（同一时刻的多次请求合成一次） */
  protected scheduleRefresh(): void {
    if (this.refreshScheduled || this.disposedFlag) return
    this.refreshScheduled = true
    queueMicrotask(() => {
      this.refreshScheduled = false
      this.reviseNow()
    })
  }

  private revise(mount: ProjectorMount, runState: RunViewState): void {
    const state = this.requireState()
    const next = this.project(mount, runState)
    const prev = this.prevForState(state)
    this.write(state, next, () => state.change(BG, (draft) => reconcile(draft, next, prev)))
  }

  /**
   * 对齐可以拿来按引用跳过的上一份视图（P4-09b）：只有状态的根值还是上次写完时那一个才给 —— chord 每次
   * 生效的修订（change / replace）都换一个新的根值，所以任何别的写者动过状态，这里都会退回整棵比较。
   * 「上一份视图与状态深相等」于是不靠约定：根值没换 = 状态从那以后没被改过，而那一刻它与 `view` 深相等；
   * `view` 里的对象没人改动（memo 只沿用、不修改；chord 只做不可变的修订，赋值时按值拷贝）。
   */
  private prevForState(state: MutableReplicatedState<V>): V | undefined {
    const applied = this.applied
    return applied !== undefined && state.value === applied.root ? applied.view : undefined
  }

  /**
   * 一次写入（`guard` 语义）并记下写进去的视图：写入成功、或已经生效只是下游监听器抛错（根值换了）→ 状态
   * 与 `next` 深相等；对齐本身抛错时 chord 整个放弃（根值没换），上一次的记录仍然成立。
   */
  private write(state: MutableReplicatedState<V>, next: V, apply: () => void): void {
    const before = state.value
    let completed = false
    this.guard(() => {
      apply()
      completed = true
    })
    if (completed || state.value !== before) this.applied = { view: next, root: state.value }
  }

  /**
   * 投影状态的监听器抛错（同步抛或 Promise 拒绝）在这里接住、只记日志（PIN-03 / PIN-12）：chord 1.2 起可变
   * 状态不再把监听器的错误重抛给写入方，而是在微任务里重抛 —— 不接住，主进程里就是一个未捕获异常。
   * 换的是这份状态自己的 `subscribe`（不另包一层）：每个句柄交出的仍是同一个对象。
   */
  private guardSubscribers(state: MutableReplicatedState<V>): MutableReplicatedState<V> {
    const warn = (error: unknown): void =>
      this.host.logger.warn(
        `session ${this.host.sessionId}: projector listener failed: ${errorText(error)}`
      )
    const subscribe = state.subscribe.bind(state)
    const guarded = (
      listener: (value: V, context: Context, delivery: ReplicatedStateDelivery) => unknown
    ): (() => void) =>
      subscribe((value, context, delivery) => {
        try {
          const result = listener(value, context, delivery)
          if (result instanceof Promise) return result.then(undefined, warn)
        } catch (error) {
          warn(error)
        }
        return undefined
      })
    Object.defineProperty(state, 'subscribe', {
      value: guarded,
      configurable: true,
      writable: true
    })
    return state
  }

  /**
   * 状态写入：对齐本身抛错时 chord 整个放弃（根值没换），只记日志。下游监听器的错误由 `guardedState`
   * 接住（chord 1.2 起它们不再重抛给写入方）
   */
  private guard(write: () => void): void {
    try {
      write()
    } catch (error) {
      this.host.logger.warn(
        `session ${this.host.sessionId}: projector listener failed: ${errorText(error)}`
      )
    }
  }

  private requireState(): MutableReplicatedState<V> {
    if (this.stateRef === undefined) throw new Error('The projector is not mounted yet')
    return this.stateRef
  }

  // ─── 显示侧车（投影输入） ───────────────────────

  private displayOf(conversationId: ConversationId): Map<string, DisplayItem> {
    let display = this.displayDocs.get(conversationId)
    if (display === undefined) {
      display = new Map()
      this.displayDocs.set(conversationId, display)
    }
    return display
  }

  private mergeDismissedErrors(
    conversationId: ConversationId,
    raw: unknown,
    overwrite: boolean
  ): boolean {
    if (!isRecord(raw)) {
      if (overwrite && this.dismissedErrorDocs.has(conversationId)) {
        this.dismissedErrorDocs.delete(conversationId)
        return true
      }
      return false
    }
    const prev = overwrite ? undefined : this.dismissedErrorDocs.get(conversationId)
    let next: Set<string> | undefined
    for (const [entryId, flag] of Object.entries(raw)) {
      if (flag !== true) continue
      if (prev?.has(entryId)) continue
      if (next === undefined) next = new Set(prev)
      next.add(entryId)
    }
    if (next === undefined) return false
    this.dismissedErrorDocs.set(conversationId, next)
    return true
  }

  protected dismissedErrorsOf(mount: MountFrame): ReadonlySet<string> {
    return this.dismissedErrorDocs.get(mount.conversationId) ?? EMPTY_DISMISSED_ERRORS
  }

  private sourcesOf(conversationId: ConversationId): Map<string, InputOrigin> {
    let sources = this.sourceDocs.get(conversationId)
    if (sources === undefined) {
      sources = new Map()
      this.sourceDocs.set(conversationId, sources)
    }
    return sources
  }

  private requestEntriesOf(conversationId: ConversationId): Map<string, EntryId> {
    let entries = this.requestEntries.get(conversationId)
    if (entries === undefined) {
      entries = new Map()
      this.requestEntries.set(conversationId, entries)
    }
    return entries
  }

  /** 条目 id → 显示侧车（投影只看活上下文里的 `pi.user`，多出来的键无害） */
  protected displayByEntry(mount: MountFrame): Map<number, DisplayItem> {
    const resolved = new Map<number, DisplayItem>()
    const display = this.displayDocs.get(mount.conversationId)
    if (display === undefined) return resolved
    const own = this.requestEntries.get(mount.conversationId)
    for (const [requestId, item] of display) {
      const entry = own?.get(requestId) ?? mount.ancestorEntries.get(requestId)
      if (entry !== undefined) resolved.set(entry, item)
    }
    return resolved
  }

  /** 条目 id → 输入的来源（同 `displayByEntry`） */
  protected originByEntry(mount: MountFrame): Map<number, InputOrigin> {
    const resolved = new Map<number, InputOrigin>()
    const sources = this.sourceDocs.get(mount.conversationId)
    if (sources === undefined) return resolved
    const own = this.requestEntries.get(mount.conversationId)
    for (const [requestId, origin] of sources) {
      const entry = own?.get(requestId) ?? mount.ancestorEntries.get(requestId)
      if (entry !== undefined) resolved.set(entry, origin)
    }
    return resolved
  }

  /** 排队输入 → 显示侧车（PIN-17 / PIN-22） */
  protected queueDisplay(
    mount: MountFrame,
    inbox: InboxState | undefined
  ): Map<number, DisplayItem> {
    const queued = new Map<number, DisplayItem>()
    const display = this.displayDocs.get(mount.conversationId)
    if (display === undefined || !Array.isArray(inbox?.items)) return queued
    for (const item of inbox.items) {
      const requestId = this.queuedRequests.get(item.id)
      const found = requestId === undefined ? undefined : display.get(requestId)
      if (found !== undefined) queued.set(item.id, found)
    }
    return queued
  }

  // ─── 旁路 ─────────────────────────────────

  /** 同步，在 Session 串行线上：只记账，不调任何会话操作，不写状态（PIN-03） */
  private sideChannel(publication: CommitPublication): void {
    if (this.disposedFlag) return
    try {
      for (const change of publication.changes) {
        if (change.type === 'submission') {
          const record = change.value
          if (record.requestId !== undefined) {
            if (record.entry !== undefined) {
              this.requestEntriesOf(record.conversationId).set(record.requestId, record.entry)
            }
            if (record.type === 'input' && record.status === 'queued') {
              this.queuedRequests.set(record.id, record.requestId)
            } else {
              this.queuedRequests.delete(record.id)
            }
          }
        } else if (change.type === 'task') {
          const record = change.value
          if (record.abortRequested) this.abortedTasks.add(record.id)
        } else if (change.type === 'entry') {
          const entry = change.value
          if (entry.kind === AssistantEntry.kind && entry.byTaskId !== undefined) {
            const message = entry.model?.[0]
            if (message?.role === 'assistant')
              this.stopReasons.set(entry.byTaskId, message.stopReason)
          }
        } else if (change.type === 'document' && change.conversationId !== undefined) {
          if (change.record.key !== undefined) continue
          const kind = change.record.kind
          if (kind === DisplayDoc.definition.kind) {
            if (change.kind !== 'change') continue
            const display = this.displayOf(change.conversationId)
            const items = isRecord(change.value) ? change.value.items : undefined
            if (isRecord(items)) {
              for (const [requestId, item] of Object.entries(items)) {
                const parsed = displayItemOf(item)
                if (parsed !== undefined) display.set(requestId, parsed)
              }
            }
            const dismissed = isRecord(change.value) ? change.value.dismissedErrors : undefined
            if (
              this.mergeDismissedErrors(change.conversationId, dismissed, false) &&
              change.conversationId === this.mount?.conversationId
            ) {
              this.scheduleRefresh()
            }
          } else if (kind === SourceDoc.definition.kind) {
            if (change.kind !== 'change') continue
            const sources = this.sourcesOf(change.conversationId)
            const items = isRecord(change.value) ? change.value.items : undefined
            if (isRecord(items)) {
              for (const [requestId, item] of Object.entries(items)) {
                const parsed = inputOriginOf(item)
                if (parsed !== undefined) sources.set(requestId, parsed)
              }
            }
          } else if (kind === LiveDoc.definition.kind) {
            if (change.kind === 'change') {
              this.observeOtherLive(change.conversationId, change.value, change.ops)
            } else {
              this.observeOtherLive(change.conversationId, null, [])
            }
          }
        }
      }
      this.onPublication(publication)
    } catch (error) {
      this.host.logger.warn(
        `session ${this.host.sessionId}: projector side channel failed: ${errorText(error)}`
      )
    }
  }

  // ─── 运行生命周期 ─────────────────────────────

  /** 根对话（挂着的那个）：相邻两帧之间 `pi.live.run` 的出现 / 消失 */
  private trackRootRun(
    mount: ProjectorMount,
    previous: ConversationView,
    next: ConversationView,
    runState: RunViewState
  ): void {
    const before = liveRunTask(previous.docs[LiveDoc.definition.kind])
    const after = liveRunTask(next.docs[LiveDoc.definition.kind])
    const conversationId = mount.conversationId
    const run = this.rootRun
    if (after === undefined) {
      if (run === undefined) return
      this.rootRun = undefined
      if (run.emitted) this.emitEnded(conversationId, run)
      else if (
        run.resumable &&
        run.resumedBusy &&
        !this.abortedTasks.has(run.taskId) &&
        this.endReason(run.taskId) !== 'aborted'
      ) {
        // 继续之后一帧之内跑完的那一轮：补一对（见 noteResumed）
        this.emitStarted(conversationId, run.taskId, undefined)
        this.emitEnded(conversationId, run)
      }
      return
    }
    if (run === undefined) {
      // 出现：会话在跑 → started；否则（理论上不会）只跟着、不发
      const emitted = before === undefined && runState === 'busy'
      this.rootRun = { taskId: after, emitted, resumable: false }
      if (emitted) this.emitStarted(conversationId, after, undefined)
      return
    }
    // 交接：run 一直在，换了任务 → 什么都不发，跟着新任务
    run.taskId = after
    // 继续：被中断时挂上的那一轮，调度器开了且没被中止 → 补发 started（PIN-04）
    if (!run.emitted && run.resumable && runState === 'busy' && !this.abortedTasks.has(after)) {
      run.emitted = true
      run.resumable = false
      this.emitStarted(conversationId, after, undefined)
    }
  }

  /**
   * 根运行状态变成 busy 的那一刻（运行状态的旁路，P3-08-51）：挂载时被中断的那一轮若此刻被继续（`markResumed`
   * 没有发布），记下来。继续之后的那一轮可能在**一帧之内**跑完（实时文档节流，`live.run` 从头到尾没变过、只在
   * 最后一帧消失）—— 那样帧里的继续分支一次都没机会补发 started，消失时也就没有 ended。消失那一帧据这个记号
   * 补一对（被中止的不补：abort-then-send 里被中止的旧那轮也会先让运行状态变成 busy）。
   */
  protected noteResumed(): void {
    const run = this.rootRun
    const mount = this.mount
    if (run === undefined || mount === undefined || this.disposedFlag) return
    if (run.emitted || !run.resumable) return
    if (this.runStateOf(mount.conversationId) === 'busy') run.resumedBusy = true
  }

  /**
   * 别的对话的 `pi.live` 变化（旁路，同步）：派生 agent 的运行出现 / 消失；换挂载之后旧根上还没结束的那轮
   * 照样跟到结束。出现 = 这次变化把 `run` 设上（或文档整份出现时带着 run）—— 中途的更新不算，所以挂载
   * 之前就在跑的运行不会凭空发 started。
   */
  private observeOtherLive(
    conversationId: ConversationId,
    value: JsonObject | null,
    ops: readonly unknown[]
  ): void {
    if (this.mount?.conversationId === conversationId) return
    const taskId = liveRunTask(value)
    const tracked = this.otherRuns.get(conversationId)
    if (tracked !== undefined) {
      if (taskId === undefined) {
        this.otherRuns.delete(conversationId)
        if (tracked.emitted) this.emitEnded(conversationId, tracked)
      } else {
        tracked.taskId = taskId
      }
      return
    }
    if (!this.tracksOtherRuns || taskId === undefined) return
    const agentId = this.host.agentIdOf(conversationId)
    if (agentId === undefined) return
    const appeared =
      ops.length === 0 ||
      ops.some(
        (op) =>
          Array.isArray(op) &&
          (op[0] === 'r' ||
            (op[0] === 's' && Array.isArray(op[1]) && op[1].length === 1 && op[1][0] === 'run'))
      )
    if (!appeared) return
    const emitted = this.host.conversationRunState(conversationId) === 'busy'
    this.otherRuns.set(conversationId, { taskId, emitted, resumable: false, agentId })
    if (emitted) this.emitStarted(conversationId, taskId, agentId)
  }

  /** 结束原因（PIN-05）：任务带中止标记 → aborted；否则看它最后一条 assistant 的 stopReason */
  private endReason(taskId: TaskId): RunEndReason {
    if (this.abortedTasks.has(taskId)) return 'aborted'
    const stopReason = this.stopReasons.get(taskId)
    if (stopReason === 'error') return 'error'
    if (stopReason === 'aborted') return 'aborted'
    return 'ok'
  }

  private emitStarted(
    conversationId: ConversationId,
    taskId: TaskId,
    agentId: string | undefined
  ): void {
    this.deliver({
      kind: 'started',
      sessionId: this.host.sessionId,
      conversationId,
      taskId,
      ...(agentId === undefined ? {} : { agentId })
    })
  }

  private emitEnded(conversationId: ConversationId, run: TrackedRun): void {
    const reason = this.endReason(run.taskId)
    this.abortedTasks.delete(run.taskId)
    this.stopReasons.delete(run.taskId)
    this.deliver({
      kind: 'ended',
      sessionId: this.host.sessionId,
      conversationId,
      taskId: run.taskId,
      ...(run.agentId === undefined ? {} : { agentId: run.agentId }),
      reason
    })
  }

  /** 帧 / 发布之后的微任务里送出；监听器各自隔离（PIN-04） */
  private deliver(signal: RunLifecycleSignal): void {
    queueMicrotask(() => {
      if (this.host.closed) return
      for (const listener of [...this.lifecycleListeners]) {
        try {
          listener(signal)
        } catch (error) {
          this.host.logger.warn(
            `session ${this.host.sessionId}: run lifecycle listener failed: ${errorText(error)}`
          )
        }
      }
    })
  }
}

// ─────────────────────────── SessionProjector ───────────────────────────

export class SessionProjectorImpl extends ProjectorCore<SessionView> implements SessionProjector {
  readonly sessionId: string
  /** 换挂载在途（指针又变了就再来一次） */
  private remounting: Promise<void> | undefined
  private remountAgain = false
  /** 旁路最近看到的指针值（没看到过 = undefined） */
  private lastPointer: number | undefined

  constructor(host: ProjectorHost, options: ProjectorCoreOptions = {}) {
    super(host, options)
    this.sessionId = host.sessionId
  }

  protected override get tracksOtherRuns(): boolean {
    return true
  }

  /** 挂载（PIN-01）：旁路 → 询问 / 运行状态 → 当前对话 → watch → 侧车；全部就绪才落定 */
  async start(): Promise<void> {
    this.attachSideChannel()
    this.own(
      this.host.subscribeInputs({
        onRequest: () => this.reviseNow(),
        onResolved: () => this.reviseNow()
      })
    )
    this.own(
      this.host.onRunStateChange(() => {
        this.noteResumed()
        this.scheduleRefresh()
      })
    )
    const conversationId = await this.host.currentConversationId()
    const mount = await this.attachConversation(conversationId)
    if (this.disposed) {
      void mount.watch.stop().catch(() => undefined)
      throw new Error(`Session ${this.sessionId} closed while its projector was mounting`)
    }
    this.startMount(mount)
  }

  /**
   * 此刻的视图，前提是它跟上了 `frame`（`valueIfCurrent`），且根运行状态也已经修订进去（运行状态的变化
   * 在微任务里才重算）；否则 undefined（P3-07 PIN-14）。
   */
  snapshotIfCurrent(
    conversationId: ConversationId,
    frame: ConversationView
  ): SessionView | undefined {
    const value = this.valueIfCurrent(conversationId, frame)
    if (value === undefined || value.run.state !== this.host.runState) return undefined
    return value
  }

  /**
   * 一次性的视图（P3-07 PIN-13）：一个不挂载的实例按给定的一帧投影一次（`DurableSession.viewSnapshot` 在
   * 没有跟上的投影时用它）。
   */
  static snapshot(
    host: ProjectorHost,
    conversationId: ConversationId,
    frame: ConversationView
  ): Promise<SessionView> {
    return new SessionProjectorImpl(host).projectFrame(conversationId, frame)
  }

  protected project(mount: MountFrame, runState: RunViewState): SessionView {
    const { entries, docs } = mount.value
    const inbox = docs['pi.inbox'] as InboxState | undefined
    return projectSessionView(
      { sessionId: this.sessionId, conversationId: mount.conversationId },
      entries,
      docs[LiveDoc.definition.kind] as LiveState | undefined,
      inbox,
      this.displayByEntry(mount),
      this.host.pendingInputs(),
      runState,
      this.queueDisplay(mount, inbox),
      this.memo,
      this.originByEntry(mount),
      this.dismissedErrorsOf(mount)
    )
  }

  protected runStateOf(): RunViewState {
    return this.host.runState
  }

  /** 指针变了（回退 fork 之后）→ 微任务里换挂载 */
  protected override onPublication(publication: CommitPublication): void {
    for (const change of publication.changes) {
      if (
        change.type !== 'document' ||
        change.kind !== 'change' ||
        change.record.kind !== SessionStateDoc.definition.kind
      ) {
        continue
      }
      // 只在指针本身变了时才去换（锁、日期、driven 标记的写入也带着整份文档发布）
      const pointer = (change.value as SessionState).currentConversation ?? 1
      if (pointer === this.lastPointer) continue
      this.lastPointer = pointer
      if (pointer !== this.mount?.conversationId) this.requestRemount()
    }
  }

  private requestRemount(): void {
    if (this.disposed) return
    if (this.remounting !== undefined) {
      this.remountAgain = true
      return
    }
    this.remounting = (async () => {
      try {
        do {
          this.remountAgain = false
          await this.remountOnce()
        } while (this.remountAgain && !this.disposed)
      } catch (error) {
        if (!this.disposed && !this.host.closed) {
          this.host.logger.warn(
            `session ${this.sessionId}: projector remount failed: ${errorText(error)}`
          )
        }
      } finally {
        this.remounting = undefined
      }
    })()
  }

  private async remountOnce(): Promise<void> {
    if (this.disposed || this.host.closed) return
    // R11：指向不存在的对话 → 根（DurableSession 记警告）；与此刻挂着的相同就不换
    const conversationId = await this.host.currentConversationId()
    if (this.disposed || conversationId === this.mount?.conversationId) return
    const mount = await this.attachConversation(conversationId)
    if (this.disposed) {
      void mount.watch.stop().catch(() => undefined)
      return
    }
    this.switchMount(mount)
  }
}
