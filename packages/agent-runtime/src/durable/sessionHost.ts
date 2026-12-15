/**
 * SessionHost —— 打开着的会话存储（Harness）的簿记：打开 / 窥视 / 关闭 / 全部关闭 / 删除，外加 LRU。
 *
 * 一条会话一个存储、一个 Harness，**同一时刻只能有一个**：两个 Harness 开着同一个存储 = 两条
 * 互不知情的提交线写同一份数据。所以打开与关停复用 `SessionManager` 的闸门（关停中的会话必须
 * 等它彻底关完才能再开；打开在途时关停先等它出生再关）。
 *
 * 几条规矩：
 *  - **打开从不 `resume()`**：上个进程留下的 run 停在原地（会话报 interrupted），等用户继续或发送。
 *  - **peek 从不创建**：存储不存在就是 undefined；存在则照常打开（只读用途同样要 Harness）。
 *  - **LRU**（旧运行时会话树缓存的算法）：只数「可回收」的会话 —— 不忙（后台压缩也算忙）、
 *    没钉住、不是临时会话、没有挂起的询问、没有进行中的调用；超过 `maxIdleOpen` 就关最久没用的。
 *    被中断的会话可以回收（什么都没在跑，一切都已落盘）。辅助工作（hook agent，不进运行状态）在跑
 *    时同样不可回收。修剪发生在打开之后、忙→闲之后，以及一个会话的进行中调用全部结束、或它最后
 *    一件在跑的工作结束时（发送要等它的 submission 落定才算结束，忙→闲那一刻它还算「进行中」；
 *    辅助工作跑完不改运行状态，PIN-07）；关之前在同一个同步段里再判一次（不会和刚起跑的一轮赛跑）。
 *  - **全部关闭之后封存**：退出路径上不再接受打开（拒绝并报清楚的错）。退出没走完、应用照常运行时
 *    `reopen()` 撤销封存（不撤销的话之后打开的会话都是空的）。
 *  - **删除**：先关（等在途的打开），再删存储；删除期间对同一会话的打开 / 窥视排在它后面。
 *  - **每会话一个注册表**（K1）：打开时 `createRegistry(sessionId)` 造一个、装上系统提示词的段落扩展
 *    （K21）与宿主派发的锚任务扩展 `shuvix.spawn`（P2-08），会话自己再装 `shuvix.builtin` 与按锁重建的
 *    `shuvix.agent.<对话>`（都是惰性的：空闲会话打开时什么都不装）；关闭 / 删除时随会话丢弃。
 *    根对话 id 在每个存储里都是 1，共享注册表会让两条会话的 `shuvix.agent.1` 互相覆盖。
 *  - **每会话一份进程内记录**（option A，`SessionProcessRecord`）：「根 agent 在本进程里初始化过」与「显式
 *    喊停过」。LRU 关了再开交回同一个对象（锁照旧重建、喊停照旧记得）；新的宿主（新进程）是空的 —— 存着的
 *    锁在打开时要么完整初始化（有可续的工作），要么清掉。删除时丢掉。
 *  - **driven 落定**（P2-09，`onDrivenSettled`）：每个进程每条 submission 至多报一次，记账在宿主（会话被
 *    LRU 关了再开也不重报；删除时清掉）。
 *  - **打开 / 关闭的宿主钩子**（P3-03 PIN-09）：`onSessionOpened` 在每次真正的打开（open 或 peek）接管完成、
 *    运行状态报过之后调用；`onSessionClosed` 在每次关闭（显式 / LRU / 全部关闭 = `remove`）的 `close` 落定
 *    之后调用；每次删除都报 `destroy`（会话没开着也报，P3-05 PIN-06），在关闭与删存储之后。SyncHub 据此替换
 *    视图。
 *  - **压缩余量按锁定模型的窗口算**（K14）：settings 的 getter 现读会话的锁、按 `models.getModel` 查
 *    上下文窗口（未锁 / 查不到 → 32768）。
 */
import {
  createRegistry,
  Harness,
  type Extension,
  type Registry,
  type ToolRegistration
} from '@earendil-works/pi-durable'
import { createCompactCodemodeExtension } from './codemodeExtension'
import { SessionManager } from '../sessionManager'
import type { RuntimeLogger } from '../types'
import { spawnExtension } from './anchor'
import { backgroundContext as BG, errorText } from './context'
import { seedConversationDocs } from './docs'
import { DurableSessionImpl, type DurableSession, type SessionCloseReason } from './durableSession'
import { newSessionProcessRecord, type SessionProcessRecord } from './processRecord'
import { createPromptExtensions, type PromptExtensions } from './prompt/sections'
import {
  DEFAULT_INTERRUPTED_SEND_POLICY,
  DEFAULT_MAX_IDLE_OPEN,
  DEFAULT_NOTICE_COALESCE_MS,
  type RunState,
  type SessionHostDeps
} from './seams'
import { createShuviXSettings } from './settings'
import { withCacheWarming } from './cacheWarmingModels'
import { withRedactionEgress } from './redactionModels'
import { withToolCallPartialJson } from './toolCallPartialJsonModels'

const noopLogger: RuntimeLogger = { info: () => {}, warn: () => {}, error: () => {} }

/** 宿主已封存（closeAll 之后，退出中）：不再打开任何会话 */
export class SessionHostSealedError extends Error {
  readonly code = 'sealed' as const
  constructor(readonly sessionId: string) {
    super(`Session host is closed; cannot open session ${sessionId}`)
    this.name = 'SessionHostSealedError'
  }
}

export interface SessionHost {
  /** 打开（必要时创建存储）；已打开 / 打开在途的复用同一个实例 */
  open(sessionId: string): Promise<DurableSession>
  /** 打开已存在的会话；存储不存在返回 undefined（从不创建）。封存后返回 undefined */
  peek(sessionId: string): Promise<DurableSession | undefined>
  /** 此刻已打开的实例（同步；不打开） */
  get(sessionId: string): DurableSession | undefined
  /** 关闭（未打开则无操作；等在途的打开出生再关） */
  close(sessionId: string): Promise<void>
  /** 关闭全部并封存（之后的 open 被拒绝）；并发调用共享同一次 */
  closeAll(): Promise<void>
  /**
   * 撤销 `closeAll` 的封存：退出没有走完、应用照常运行时用 —— 之后的打开 / 窥视照常，再一次 `closeAll`
   * 重新关一遍。不等在途的 `closeAll`：还在关停的会话由打开闸门挡着，关完才以新实例重开。未封存时无操作。
   */
  reopen(): void
  /** 关闭并删除存储 */
  delete(sessionId: string): Promise<void>
  /** 此刻打开着的会话 id */
  openSessionIds(): string[]
  /**
   * 会话 fork 沿用源会话的 agent：在 fork 的存储第一次被打开之前调，打开时按拷来的锁重建同一组工具（而不是
   * 清锁重新创建），提示词缓存不丢。见实现处的说明
   */
  adoptForkedAgent(sessionId: string): void
  /** 是否已封存 */
  readonly sealed: boolean
}

export function createSessionHost(deps: SessionHostDeps): SessionHost {
  return new SessionHostImpl(deps)
}

class SessionHostImpl implements SessionHost {
  private readonly logger: RuntimeLogger
  private readonly maxIdleOpen: number
  private readonly manager: SessionManager<DurableSessionImpl>
  /** LRU 新近度：单调计数（不用时钟，避免同毫秒并列） */
  private readonly recency = new Map<string, number>()
  private tick = 0
  /** 正在 create 的会话（closeAll 要连它们一起关） */
  private readonly opening = new Set<string>()
  private readonly deleting = new Map<string, Promise<void>>()
  private trimScheduled = false
  private sealedFlag = false
  private closingAll: Promise<void> | undefined
  /** 段落扩展：每个会话的注册表都装同一组对象（它们按 AgentStateDoc.rootSessionId 路由） */
  private readonly promptExtensions: PromptExtensions
  /** 本进程报过的 driven 落定（P2-09：每个进程至多一次；LRU 关了再开也不重报），按会话 */
  private readonly drivenEmitted = new Map<string, Set<number>>()
  /** 每条会话的 Prompt Cache 保活清理函数（会话关闭 / 驱逐 / 删除时调用） */
  private readonly cacheWarmingCleanups = new Map<string, () => void>()
  /**
   * 每条会话在本进程里的记录（option A：锁 = 「agent 在本进程里初始化过」；显式喊停）：LRU 关了再开交回
   * 同一个对象，宿主换了（新进程）就是空的；删除时丢掉
   */
  private readonly processRecords = new Map<string, SessionProcessRecord>()

  constructor(private readonly deps: SessionHostDeps) {
    this.logger = deps.logger ?? noopLogger
    this.promptExtensions = createPromptExtensions(deps.promptHost ?? {}, {
      placeholders: deps.redaction !== undefined
    })
    const max = deps.maxIdleOpen ?? DEFAULT_MAX_IDLE_OPEN
    this.maxIdleOpen = Number.isFinite(max) && max >= 0 ? Math.floor(max) : DEFAULT_MAX_IDLE_OPEN
    this.manager = new SessionManager<DurableSessionImpl>({
      create: (sessionId) => this.create(sessionId),
      dispose: (sessionId, session, reason: SessionCloseReason) =>
        // 删除由 delete() 自己报（不论会话开没开着，P3-05 PIN-06）
        session.close(reason).finally(() => {
          if (reason !== 'destroy') this.notifyClosed(sessionId, reason)
        })
    })
  }

  get sealed(): boolean {
    return this.sealedFlag
  }

  async open(sessionId: string): Promise<DurableSession> {
    for (;;) {
      if (this.sealedFlag) throw new SessionHostSealedError(sessionId)
      const deleting = this.deleting.get(sessionId)
      if (deleting) {
        await deleting.catch(() => undefined)
        continue
      }
      // 闸门检查与 ensure 在同一个同步段：之后开始的删除一定看得见这次打开（并等它）
      const session = await this.manager.ensure(sessionId)
      if (session === undefined) throw new SessionHostSealedError(sessionId)
      this.touch(sessionId)
      this.scheduleTrim()
      return session
    }
  }

  async peek(sessionId: string): Promise<DurableSession | undefined> {
    for (;;) {
      if (this.sealedFlag) return undefined
      const deleting = this.deleting.get(sessionId)
      if (deleting) {
        await deleting.catch(() => undefined)
        continue
      }
      const existing = this.manager.get(sessionId)
      if (existing) {
        this.touch(sessionId)
        return existing
      }
      // 打开在途 / 关停中：共享它（关停中的会话之前打开过，存储必然存在）
      if (!this.manager.tracked(sessionId)) {
        if (!(await this.deps.storageExists(sessionId))) return undefined
        if (this.sealedFlag) return undefined
        if (this.deleting.has(sessionId)) continue
      }
      const session = await this.manager.ensure(sessionId)
      if (session === undefined) return undefined
      this.touch(sessionId)
      this.scheduleTrim()
      return session
    }
  }

  get(sessionId: string): DurableSession | undefined {
    return this.manager.get(sessionId)
  }

  openSessionIds(): string[] {
    return [...this.manager.entries()].map(([sessionId]) => sessionId)
  }

  close(sessionId: string): Promise<void> {
    return this.manager.remove(sessionId, 'remove')
  }

  closeAll(): Promise<void> {
    this.sealedFlag = true
    this.closingAll ??= (async () => {
      const ids = new Set([...this.manager.entries()].map(([sessionId]) => sessionId))
      for (const sessionId of this.opening) ids.add(sessionId)
      await Promise.all([...ids].map((sessionId) => this.manager.remove(sessionId, 'remove')))
      await Promise.all([...this.deleting.values()].map((p) => p.catch(() => undefined)))
    })()
    return this.closingAll
  }

  reopen(): void {
    if (!this.sealedFlag) return
    this.sealedFlag = false
    // 下一次 closeAll 是新的一轮（在途的这一轮照常跑完：它关的是封存那一刻开着 / 在开的会话）
    this.closingAll = undefined
  }

  delete(sessionId: string): Promise<void> {
    const previous = this.deleting.get(sessionId)
    const run = (async () => {
      if (previous) await previous.catch(() => undefined)
      try {
        await this.manager.remove(sessionId, 'destroy')
        await this.deps.deleteStorage(sessionId)
        this.recency.delete(sessionId)
        // 同一 id 重建的会话 submission id 从头数起
        this.drivenEmitted.delete(sessionId)
        this.processRecords.delete(sessionId)
      } finally {
        // 每次删除都报（开着的先关掉；没开过的同样报，P3-05 PIN-06）—— 在关闭与删存储之后
        this.notifyClosed(sessionId, 'destroy')
      }
    })()
    const tracked: Promise<void> = run.finally(() => {
      if (this.deleting.get(sessionId) === tracked) this.deleting.delete(sessionId)
    })
    this.deleting.set(sessionId, tracked)
    return tracked
  }

  // ─── 打开 ───────────────────────────────────────

  private async create(sessionId: string): Promise<DurableSessionImpl | undefined> {
    if (this.sealedFlag) return undefined
    this.opening.add(sessionId)
    try {
      // SessionManager 的 ensure 在关停结束后会自己重建：删除那一侧此时可能还在删文件 ——
      // 等它删完再开（删除只等它调用 remove 那一刻在途的创建，所以这里不会互等）
      const deleting = this.deleting.get(sessionId)
      if (deleting) await deleting.catch(() => undefined)
      if (this.sealedFlag) return undefined
      const storage = await this.deps.openStorage(sessionId)
      let registry: Registry<ToolRegistration>
      let codemodeExt: Extension | undefined
      try {
        registry = (this.deps.createRegistry ?? (() => createRegistry()))(sessionId)
        for (const extension of this.promptExtensions.all) registry.install(extension)
        // 宿主派发的锚任务（P2-08）：重开时 durable 要按名解析存储里残留的锚
        registry.install(spawnExtension)
        if (this.deps.codemode !== undefined) {
          codemodeExt = createCompactCodemodeExtension({
            sandbox: this.deps.codemode.sandbox,
            models: this.deps.codemode.models ?? false,
            ...(this.deps.codemode.inlineBudget === undefined
              ? {}
              : { inlineBudget: this.deps.codemode.inlineBudget })
          })
          registry.install(codemodeExt)
        }
      } catch (error) {
        await storage.close(BG).catch(() => undefined)
        throw error
      }
      // 压缩窗口按锁定模型现查（K14）：会话出生之前（打开途中）没有锁 → 未知
      let lockedSession: DurableSessionImpl | undefined
      const settings = createShuviXSettings({
        contextWindow: () => {
          const model = lockedSession?.lock?.model
          return model === undefined
            ? undefined
            : this.deps.models.getModel(model.provider, model.modelId)?.contextWindow
        },
        // 在跑的派生 agent（pi-durable 1.6.1 modelOverrides）：每个模型各自按自己的窗口压缩，不拖累根会话
        liveModelContextWindows: () =>
          (lockedSession?.liveAgentModels() ?? []).map((model) => ({
            key: `${model.provider}/${model.modelId}`,
            contextWindow: this.deps.models.getModel(model.provider, model.modelId)?.contextWindow
          })),
        overrides: () => this.deps.settingsOverrides
      })
      let harness: Harness
      let disposeCacheWarming: (() => void) | undefined
      try {
        // Pi 1.6.1 兼容：从 toolcall_delta 恢复 partialJson 供投影层产出 live.argsText（文档协作虚影 / 流式参数预览）
        const partialJsonModels = withToolCallPartialJson(this.deps.models)
        // 自动脱敏的出口：这条会话的每个模型调用问一次策略（第一层拒发不发请求；判定留给写入时用；会话对象出生之后才有对照表）
        const egressModels =
          this.deps.redaction !== undefined && this.deps.redactionPolicy !== undefined
            ? withRedactionEgress(partialJsonModels, {
                sessionId,
                redaction: () => lockedSession?.redaction,
                policy: this.deps.redactionPolicy,
                logger: this.logger
              })
            : partialJsonModels
        let sessionModels = egressModels
        if (this.deps.cacheWarming !== undefined) {
          const warming = withCacheWarming(egressModels, {
            sessionId,
            isEnabled: this.deps.cacheWarming.isEnabled,
            logger: this.logger,
            ...(this.deps.now === undefined ? {} : { now: this.deps.now })
          })
          sessionModels = warming.models
          disposeCacheWarming = warming.dispose
        }
        harness = await Harness.open(
          storage,
          {
            models: sessionModels,
            registry,
            settings,
            ...(this.deps.env === undefined ? {} : { env: this.deps.env }),
            conversationCreated: async (tx, record) => {
              await seedConversationDocs(tx, record)
              await this.deps.conversationCreated?.(tx, record)
            },
            onReport: (report) => this.report(sessionId, report.error),
            ...(this.deps.now === undefined ? {} : { now: this.deps.now })
          },
          BG
        )
      } catch (error) {
        disposeCacheWarming?.()
        // Harness.open 失败时自己会关掉存储；构造之前就失败（如注册表缺内置任务）则由这里关
        await storage.close(BG).catch(() => undefined)
        throw error
      }
      try {
        // 根对话首次打开时创建（ShuviX 文档随创建提交补种）；只是一次提交，不开启调度器
        await harness.root(BG)
        const session = await DurableSessionImpl.attach({
          sessionId,
          harness,
          eventSink: this.deps.eventSink,
          interruptedSendPolicy: this.deps.interruptedSendPolicy ?? DEFAULT_INTERRUPTED_SEND_POLICY,
          autoResume: () => autoResumeAllowed(this.deps.autoResume?.(sessionId)),
          noticeCoalesceMs: this.deps.noticeCoalesceMs ?? DEFAULT_NOTICE_COALESCE_MS,
          beforeAbort: () => this.deps.beforeAbort?.(sessionId),
          onInputsReopened: () => this.deps.onInputsReopened?.(sessionId),
          onStateChange: (state, previous) => this.onStateChange(sessionId, state, previous),
          onUse: () => this.touch(sessionId),
          onSettled: () => this.scheduleTrim(),
          logger: this.logger,
          now: this.deps.now ?? Date.now,
          ...(this.deps.today === undefined ? {} : { today: this.deps.today }),
          ...(this.deps.runtimeEnv === undefined
            ? {}
            : { runtimeEnv: () => this.deps.runtimeEnv!(sessionId) }),
          registry,
          toolHost: this.deps.toolHost,
          resolveAgentConfig: this.deps.resolveAgentConfig,
          modelCatalog: this.deps.modelCatalog,
          promptExtensions: this.promptExtensions,
          promptBlocks: this.deps.promptBlocks ?? (() => ({})),
          ...(this.deps.onLockChange === undefined ? {} : { onLockChange: this.deps.onLockChange }),
          ...(this.deps.onDrivenSettled === undefined
            ? {}
            : {
                onDrivenSettled: this.deps.onDrivenSettled,
                claimDrivenEmission: (submissionId) => this.claimDriven(sessionId, submissionId)
              }),
          ...(this.deps.resolveProfileModel === undefined
            ? {}
            : { resolveProfileModel: this.deps.resolveProfileModel }),
          ...(this.deps.maxAgentDepth === undefined
            ? {}
            : { maxAgentDepth: this.deps.maxAgentDepth }),
          processRecord: this.processRecordOf(sessionId),
          ...(this.deps.redaction === undefined ? {} : { redaction: this.deps.redaction }),
          ...(this.deps.redactionPolicy === undefined
            ? {}
            : { redactionPolicy: this.deps.redactionPolicy }),
          ...(this.deps.imageProcessor === undefined
            ? {}
            : { imageProcessor: this.deps.imageProcessor }),
          ...(codemodeExt === undefined
            ? {}
            : {
                codemode: {
                  extension: codemodeExt,
                  isEnabled: this.deps.codemode?.isEnabled ?? (() => true),
                  ...(this.deps.codemode?.mcpToolsOnly === undefined
                    ? {}
                    : { mcpToolsOnly: this.deps.codemode.mcpToolsOnly }),
                  ...(this.deps.codemode?.defaultMcpServers === undefined
                    ? {}
                    : { defaultMcpServers: this.deps.codemode.defaultMcpServers })
                }
              }),
          settings
        })
        lockedSession = session
        if (this.sealedFlag) {
          disposeCacheWarming?.()
          await session.close('remove')
          return undefined
        }
        if (disposeCacheWarming !== undefined) {
          this.cacheWarmingCleanups.set(sessionId, disposeCacheWarming)
        }
        // 打开时总报一次此刻的运行状态（PIN-R，与锁镜像的 K11 同理）：崩溃可能把 DB 里的运行标记留在
        // busy（后台压缩中、最后一次提交与转闲的微任务之间），空闲重开若不报，那个标记永远好不了
        this.reportRunState(sessionId, session.runState)
        // 真正打开了一次（PIN-09）：在运行状态报过之后
        this.notifyOpened(session)
        // 存储报错会让 Harness 自己失败并关闭（pi-durable 1.2 起读也算）：把它从表里摘掉，免得被看着的会话
        // 一直钉在表里、每个调用都失败到重启为止；下一次使用照常重开，durable 从已提交的状态恢复
        void harness.closed.then((end) => {
          if (end.kind === 'failed') this.onSessionFailed(sessionId, session, end.error)
        })
        return session
      } catch (error) {
        this.cacheWarmingCleanups.delete(sessionId)
        disposeCacheWarming?.()
        await harness.close(BG).catch(() => undefined)
        throw error
      }
    } finally {
      this.opening.delete(sessionId)
    }
  }

  // ─── 运行状态 / LRU ─────────────────────────────

  private onStateChange(sessionId: string, state: RunState, previous: RunState): void {
    this.reportRunState(sessionId, state)
    // 忙 → 闲：可回收的会话多了一个
    if (previous === 'busy' && state !== 'busy') this.scheduleTrim()
  }

  /** 会话失败（存储报错）：记日志、报一条错误、摘掉（还是表里这一份时）—— 关闭照常报 `remove` */
  private onSessionFailed(sessionId: string, session: DurableSessionImpl, error: unknown): void {
    this.logger.error(
      `session failed after a storage error session=${sessionId}: ${errorText(error)}`
    )
    try {
      this.deps.eventSink.broadcast({
        type: 'error',
        sessionId,
        error: `This conversation stopped after a storage error and will reopen on its next use: ${errorText(error)}`
      })
    } catch (broadcastError) {
      this.logger.warn(
        `failed-session notice failed session=${sessionId}: ${errorText(broadcastError)}`
      )
    }
    if (this.manager.get(sessionId) !== session) return
    this.manager.remove(sessionId, 'remove').catch((closeError: unknown) => {
      this.logger.warn(`closing failed session ${sessionId}: ${errorText(closeError)}`)
    })
  }

  /** `onSessionOpened`（PIN-09）：抛错只记日志 */
  private notifyOpened(session: DurableSessionImpl): void {
    try {
      this.deps.onSessionOpened?.(session)
    } catch (error) {
      this.logger.warn(`onSessionOpened failed session=${session.sessionId}: ${errorText(error)}`)
    }
  }

  /** `onSessionClosed`（PIN-09）：`destroy` = 删除，其余都算 `remove`；抛错只记日志 */
  private notifyClosed(sessionId: string, reason: SessionCloseReason): void {
    const disposeWarming = this.cacheWarmingCleanups.get(sessionId)
    if (disposeWarming !== undefined) {
      this.cacheWarmingCleanups.delete(sessionId)
      disposeWarming()
    }
    try {
      this.deps.onSessionClosed?.(sessionId, reason === 'destroy' ? 'destroy' : 'remove')
    } catch (error) {
      this.logger.warn(`onSessionClosed failed session=${sessionId}: ${errorText(error)}`)
    }
  }

  private reportRunState(sessionId: string, state: RunState): void {
    try {
      this.deps.onRunStateChange?.(sessionId, state)
    } catch (error) {
      this.logger.warn(`onRunStateChange failed session=${sessionId}: ${errorText(error)}`)
    }
  }

  private touch(sessionId: string): void {
    this.recency.set(sessionId, ++this.tick)
  }

  private scheduleTrim(): void {
    if (this.trimScheduled) return
    this.trimScheduled = true
    queueMicrotask(() => {
      this.trimScheduled = false
      this.trim()
    })
  }

  private trim(): void {
    if (this.sealedFlag) return
    const candidates: [string, DurableSessionImpl][] = []
    for (const entry of this.manager.entries()) {
      if (this.evictable(entry[0], entry[1])) candidates.push(entry)
    }
    candidates.sort(([a], [b]) => (this.recency.get(a) ?? 0) - (this.recency.get(b) ?? 0))
    const excess = candidates.length - this.maxIdleOpen
    for (let index = 0; index < excess; index++) {
      const [sessionId, session] = candidates[index]!
      // 关之前再判一次（同一同步段内 remove 立即摘牌，不会与刚起跑的调用赛跑）
      if (!this.evictable(sessionId, session)) continue
      this.logger.info(`session host: closing idle session ${sessionId} (LRU)`)
      void this.manager.remove(sessionId, 'remove')
    }
  }

  private evictable(sessionId: string, session: DurableSessionImpl): boolean {
    if (this.deps.isEphemeral?.(sessionId)) return false
    let pinned: boolean
    try {
      pinned = this.deps.isPinned?.(sessionId) ?? false
    } catch {
      pinned = true
    }
    return !pinned && session.evictable
  }

  /**
   * 会话 fork 沿用源会话的 agent（2026-11-06）：拷来的存储留着源会话的锁，fork 第一次打开时就按锁重建同一组
   * 工具（与 LRU 关了再开同一条路，不读配置、不连服务器、不写 `pi.agent`），而不是清锁、按设置重新创建 ——
   * 系统提示与工具表逐字节不变，fork 的第一次请求读得到源会话的提示词缓存。只在 fork 的存储第一次被打开之前
   * 调；源会话的锁一定是本进程初始化过的（拷贝发生在源会话打开着、空闲的时候）。进程内的记录：fork 还没打开
   * 就重启了，打开时照常清锁（人设照样沿用，见 `persona.ts`）。
   */
  adoptForkedAgent(sessionId: string): void {
    this.processRecordOf(sessionId).agentInitialized = true
  }

  /** 一条会话在本进程里的记录（第一次用到时建） */
  private processRecordOf(sessionId: string): SessionProcessRecord {
    let record = this.processRecords.get(sessionId)
    if (record === undefined) {
      record = newSessionProcessRecord()
      this.processRecords.set(sessionId, record)
    }
    return record
  }

  /** driven 落定的进程内记账：第一次返回 true */
  private claimDriven(sessionId: string, submissionId: number): boolean {
    let emitted = this.drivenEmitted.get(sessionId)
    if (emitted === undefined) {
      emitted = new Set()
      this.drivenEmitted.set(sessionId, emitted)
    }
    if (emitted.has(submissionId)) return false
    emitted.add(submissionId)
    return true
  }

  private report(sessionId: string, error: unknown): void {
    try {
      if (this.deps.onReport) this.deps.onReport(sessionId, error)
      else this.logger.warn(`durable report session=${sessionId}: ${errorText(error)}`)
    } catch {
      /* onReport must not throw */
    }
  }
}

/** 自动续跑开关的口径：只有修剪后字面量 'false'（或布尔 false）才关；缺省 / 写坏都按开 */
export function autoResumeAllowed(raw: unknown): boolean {
  if (raw === false) return false
  if (typeof raw === 'string' && raw.trim() === 'false') return false
  return true
}
