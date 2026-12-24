/**
 * knowledgeAgentManager —— 知识库管理员临时会话与任务队列的统筹管理器（主进程内单例）。
 *
 * 模型：`knowledge` 工具 `submit` 只做投递（本模块同步把任务放进该库队列，工具立即返回已提交）。
 * 每个库至多一条 `knowledge-writer` 档案的 **ephemeral 临时会话**（会话行、MemoryStorage 转写、ACL 全在内存，
 * 不进 `session.list`、不落 `shuvix.db`）；队列簿记也只活在本类的内存 Map 里，不做崩溃落盘。
 *
 * 串行与收尾：
 *  - 每个库一个 FIFO；同一时刻只向该库会话投一条 `durable.submitUser`（上一轮与宿主收尾都做完才投下一条）。
 *  - 上一轮 `submitUser` 落定后，先扫本轮的 `next` 结果（缺 `next` 时补发一次 `NEXT_NUDGE_TEXT`），再调 `job.finish` 做宿主收尾
 *    （盖 `generated`/`verified` 章、写文件夹描述、migrate 删源库条目），全部完成才取下一条。
 *  - 完成**不通知原提交会话**，只照常走知识库变更管线与 `knowledge.changed`。
 *
 * 会话上下文：`workingDirectory = 目标库目录`（相对路径与 workdir ACL 自动落在库目录），
 * `settings.knowledgeLibrarian` 让根档案解析为 `knowledge-writer`、`enabledTargets` 收窄为只有目标库。
 *
 * 生命周期：ephemeral 会话豁免 `SessionHost` 的 LRU，所以空闲回收由本类自己做（默认 30 分钟空闲且用户没在看的会话
 * 调 `sessionService.delete` 清理，之后从 `listLibrarians` 消失）。外部删除会话经 `sessionService.onDeleting` 同步清掉条目。
 *
 * 重依赖（sessionService / sessionHost / sessionRecords）一律在 `defaultDeps` 闭包里动态 import：本模块被
 * `tools/knowledge.ts` 与 `knowledgeHandlers.ts` 顶层 import 时不拖进 SQLite 初始化。
 */
import { randomUUID } from 'node:crypto'
import type { Cursor, EntryId } from '@earendil-works/pi-durable'
import {
  KNOWLEDGE_WRITER_PROFILE_NAME,
  NEXT_NUDGE_TEXT,
  backgroundContext,
  nextResultOf,
  type DurableSession,
  type KnowledgeAdminEnqueue,
  type KnowledgeAdminJob,
  type KnowledgeAdminJobDone,
  type KnowledgeAdminTicket
} from '@shuvix/agent-runtime'
import type {
  KnowledgeLibrarianBinding,
  KnowledgeLibrarianSummary
} from '@shuvix/chat-protocol/knowledge'
import { agentActorOf } from './toolAgent'
import { appEventBus } from '../utils/appEventBus'
import { createLogger } from '../logger'
import { t } from '../i18n'

const log = createLogger('KnowledgeAgent')

const IDLE_TIMEOUT_MS = 30 * 60 * 1000
const EVENT_DEBOUNCE_MS = 120
const MAX_READ_PAGES = 50

/** manager 投递的任务一律按无人值守来源跑（误触权限 ask 时当场取消而不是后台挂起询问卡） */
const LIBRARIAN_ORIGIN = {
  kind: 'trigger',
  trigger: 'knowledge-librarian',
  bot: 'knowledge-librarian'
} as const

interface QueuedItem {
  taskId: string
  job: KnowledgeAdminJob
  resolveDone: (done: KnowledgeAdminJobDone) => void
}

interface LibrarianEntry {
  key: string
  bundleDir: string
  baseAlias: string
  binding: KnowledgeLibrarianBinding
  /** 临时会话真正建出来之前是空串（条目已同步进 Map 防并发重复建会话，建好后填上） */
  sessionId: string
  title: string
  queue: QueuedItem[]
  pumping: boolean
  runningCurrent: boolean
  disposed: boolean
  idleTimer: ReturnType<typeof setTimeout> | null
  lastTouched: number
}

export interface KnowledgeAgentManagerDeps {
  createSession: (
    bundleDir: string,
    binding: KnowledgeLibrarianBinding,
    title: string
  ) => Promise<string>
  openSession: (sessionId: string) => Promise<DurableSession>
  sessionExists: (sessionId: string) => Promise<boolean> | boolean
  signalsReady: (sessionId: string) => Promise<void>
  isInFront: (sessionId: string) => Promise<boolean> | boolean
  deleteSession: (sessionId: string) => Promise<void>
  onExternalDelete: (listener: (sessionId: string) => void) => void
  publishChanged: () => void
  idleMs: number
  now: () => number
}

function defaultDeps(): KnowledgeAgentManagerDeps {
  return {
    createSession: async (bundleDir, binding, title) => {
      const { sessionService } = await import('./sessionService')
      return sessionService.create(
        { projectId: null, title, runtimeEnvId: 'host' },
        { ephemeral: true, workingDirectory: bundleDir, knowledgeLibrarian: binding }
      ).id
    },
    openSession: async (sessionId) => {
      const { getSessionHost } = await import('./sessionHost')
      return getSessionHost().open(sessionId)
    },
    sessionExists: async (sessionId) => {
      const { sessionRecords } = await import('./sessionRecords')
      return (
        sessionRecords.isEphemeral(sessionId) && sessionRecords.findById(sessionId) !== undefined
      )
    },
    signalsReady: async (sessionId) => {
      const { sessionSignalsReady } = await import('./sessionSignalSeams')
      return sessionSignalsReady(sessionId)
    },
    isInFront: async (sessionId) => {
      const { isSessionInFront } = await import('./sessionPresence')
      return isSessionInFront(sessionId)
    },
    deleteSession: async (sessionId) => {
      const { sessionService } = await import('./sessionService')
      await sessionService.delete(sessionId)
    },
    onExternalDelete: (listener) => {
      void import('./sessionService')
        .then((m) => m.sessionService.onDeleting(listener))
        .catch((err: unknown) => log.warn(`onDeleting hook registration failed: ${errText(err)}`))
    },
    publishChanged: () => appEventBus.publish({ type: 'knowledge.librariansChanged' }),
    idleMs: IDLE_TIMEOUT_MS,
    now: () => Date.now()
  }
}

function errText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export class KnowledgeAgentManager {
  private readonly deps: KnowledgeAgentManagerDeps
  private readonly entries = new Map<string, LibrarianEntry>()
  /** 同一库目录的泵串行链：外部删除后新建的条目也要等旧泵（含旧任务的 finish 收尾）完全退出才开跑 */
  private readonly keyChains = new Map<string, Promise<void>>()
  private eventTimer: ReturnType<typeof setTimeout> | null = null
  private disposed = false
  private externalDeleteWatched = false

  constructor(overrides: Partial<KnowledgeAgentManagerDeps> = {}) {
    this.deps = { ...defaultDeps(), ...overrides }
  }

  /** 侧栏的独立查询口：只读内存表，不去 sessionRecords.findAll / session.list。 */
  async listLibrarians(): Promise<KnowledgeLibrarianSummary[]> {
    const out: KnowledgeLibrarianSummary[] = []
    for (const entry of this.entries.values()) {
      if (entry.disposed || !entry.sessionId || !(await this.deps.sessionExists(entry.sessionId))) {
        continue
      }
      out.push({
        bundle: entry.binding.bundle,
        sessionId: entry.sessionId,
        title: entry.title,
        busy: entry.runningCurrent,
        queued: entry.queue.length,
        updatedAt: entry.lastTouched
      })
    }
    return out.sort((a, b) => a.bundle.localeCompare(b.bundle))
  }

  /** `KnowledgeToolDeps.enqueueAdmin`：同步入队并异步启动泵；绝不阻塞工具调用、绝不建出重复会话。 */
  readonly enqueue: KnowledgeAdminEnqueue = (job): KnowledgeAdminTicket => {
    const key = job.target.dir.replace(/[/\\]+$/, '')
    if (this.disposed || !key || !job.target.dir) {
      return {
        taskId: randomUUID(),
        position: 0,
        done: Promise.resolve({ error: 'the knowledge librarian manager is shutting down' })
      }
    }

    let entry = this.entries.get(key)
    if (entry && entry.disposed) entry = undefined
    if (!entry) {
      const title = t('knowledge.librarianTitle')
      const binding: KnowledgeLibrarianBinding = {
        bundle: job.target.bundle ?? job.submission.base,
        baseAlias: job.baseAlias,
        label: job.target.label,
        ...(job.target.folderDescriptions ? { folderDescriptions: true } : {})
      }
      entry = {
        key,
        bundleDir: job.target.dir,
        baseAlias: job.baseAlias,
        binding,
        sessionId: '',
        title,
        queue: [],
        pumping: false,
        runningCurrent: false,
        disposed: false,
        idleTimer: null,
        lastTouched: this.deps.now()
      }
      this.entries.set(key, entry)
    }

    entry.lastTouched = this.deps.now()
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer)
      entry.idleTimer = null
    }
    const ahead = entry.queue.length + (entry.runningCurrent ? 1 : 0)
    let resolveDone!: (done: KnowledgeAdminJobDone) => void
    const done = new Promise<KnowledgeAdminJobDone>((resolve) => {
      resolveDone = resolve
    })
    const taskId = randomUUID()
    entry.queue.push({ taskId, job, resolveDone })
    this.scheduleEvent()
    void this.pump(entry)
    return { taskId, position: ahead, done }
  }

  /** 退出路径：不再接新任务、不再投递队列里剩余的任务；会话由全局 SessionHost 关停流程统一关闭。 */
  dispose(): void {
    this.disposed = true
    if (this.eventTimer) {
      clearTimeout(this.eventTimer)
      this.eventTimer = null
    }
    for (const entry of [...this.entries.values()]) {
      entry.disposed = true
      if (entry.idleTimer) clearTimeout(entry.idleTimer)
      for (const item of entry.queue.splice(0)) {
        item.resolveDone({ error: 'the knowledge librarian manager shut down' })
      }
    }
    this.entries.clear()
  }

  private dropEntry(entry: LibrarianEntry): void {
    if (entry.disposed) return
    entry.disposed = true
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer)
      entry.idleTimer = null
    }
    if (this.entries.get(entry.key) === entry) this.entries.delete(entry.key)
    for (const item of entry.queue.splice(0)) {
      item.resolveDone({ error: 'the knowledge librarian session was closed' })
    }
  }

  private async ensureSession(entry: LibrarianEntry): Promise<string> {
    if (entry.sessionId && (await this.deps.sessionExists(entry.sessionId))) return entry.sessionId
    if (!this.externalDeleteWatched) {
      this.externalDeleteWatched = true
      this.deps.onExternalDelete((sessionId) => {
        let removed = false
        for (const e of [...this.entries.values()]) {
          if (e.sessionId && e.sessionId === sessionId) {
            this.dropEntry(e)
            removed = true
          }
        }
        if (removed) this.publishNow()
      })
    }
    const sessionId = await this.deps.createSession(entry.bundleDir, entry.binding, entry.title)
    if (entry.disposed) {
      // 建会话期间被外部停掉 / dispose：别留着孤儿会话
      await this.deps.deleteSession(sessionId).catch(() => undefined)
      return ''
    }
    entry.sessionId = sessionId
    return sessionId
  }

  private pump(entry: LibrarianEntry): Promise<void> {
    if (entry.pumping || entry.disposed) return Promise.resolve()
    entry.pumping = true
    const prev = this.keyChains.get(entry.key) ?? Promise.resolve()
    const run = prev
      .catch(() => undefined)
      .then(async () => {
        try {
          while (!entry.disposed && entry.queue.length > 0) {
            const item = entry.queue.shift()!
            entry.runningCurrent = true
            this.scheduleEvent()
            let done: KnowledgeAdminJobDone
            try {
              done = await this.runOne(entry, item)
            } catch (err) {
              done = { error: errText(err) }
              log.warn(`knowledge librarian task ${item.taskId} failed: ${done.error}`)
            }
            item.resolveDone(done)
            entry.runningCurrent = false
            entry.lastTouched = this.deps.now()
            this.scheduleEvent()
          }
        } finally {
          entry.pumping = false
          entry.runningCurrent = false
          if (!entry.disposed && entry.queue.length === 0) this.scheduleIdle(entry)
          this.scheduleEvent()
        }
      })
    const settled = run.catch((err: unknown) => {
      entry.pumping = false
      entry.runningCurrent = false
      log.warn(`knowledge librarian pump failed: ${errText(err)}`)
    })
    this.keyChains.set(entry.key, settled)
    void settled.then(() => {
      if (this.keyChains.get(entry.key) === settled) this.keyChains.delete(entry.key)
    })
    return settled
  }

  private async runOne(entry: LibrarianEntry, item: QueuedItem): Promise<KnowledgeAdminJobDone> {
    const sessionId = await this.ensureSession(entry)
    if (!sessionId || entry.disposed)
      return { error: 'the knowledge librarian session is unavailable' }
    const durable = await this.deps.openSession(sessionId)
    await this.deps.signalsReady(sessionId)
    if (entry.disposed || durable.closed)
      return { error: 'the knowledge librarian session was closed' }

    const prompt = await item.job.prepare()
    let startEntryId: number | undefined
    const settled = await durable.submitUser(prompt, {
      requestId: `kb-librarian:${item.taskId}`,
      source: LIBRARIAN_ORIGIN,
      onAdmitted: (info) => {
        if (typeof info.entryId === 'number') startEntryId = info.entryId
      }
    })

    let structured =
      startEntryId !== undefined ? await this.readNextSince(durable, startEntryId) : undefined
    let error = settled.error

    // 正常结束但没调 next：补一次现成的 nudge（同 SpawnCoordinator 缺省 nudges = 1 的口径）
    if (!structured && !settled.error && !settled.cutShort && !durable.closed) {
      let nudgeFrom: number | undefined
      const nudge = await durable.submitUser(NEXT_NUDGE_TEXT, {
        requestId: `kb-librarian:${item.taskId}:nudge`,
        source: LIBRARIAN_ORIGIN,
        onAdmitted: (info) => {
          if (typeof info.entryId === 'number') nudgeFrom = info.entryId
        }
      })
      if (nudgeFrom !== undefined) structured = await this.readNextSince(durable, nudgeFrom)
      if (!structured) error = error ?? nudge.error ?? 'the knowledge librarian did not call next'
    }
    if (!structured && !error && settled.cutShort) {
      error = `the knowledge librarian turn was cut short (${settled.cutShort})`
    }

    const conversation = await durable.currentConversation()
    const identity = durable.agentIdentity(conversation.id)
    const adminActor = agentActorOf({
      agent: identity ?? { profileName: KNOWLEDGE_WRITER_PROFILE_NAME, kind: 'root' }
    })
    try {
      const done = await item.job.finish({
        ...(structured ? { structured } : {}),
        ...(error ? { error } : {}),
        adminActor
      })
      // manager 侧兜底：本轮报错或没拿到 next 结果时，done 绝不伪装成成功（finish 闭包本就先拦）
      if (!done.error && (error || !structured)) {
        return {
          ...done,
          error: error ?? 'the knowledge librarian finished without a result'
        }
      }
      return done
    } catch (err) {
      return { error: errText(err) }
    }
  }

  private async readNextSince(
    durable: DurableSession,
    fromEntryId: number
  ): Promise<Record<string, unknown> | undefined> {
    const conversation = await durable.currentConversation()
    let cursor: Cursor | undefined
    let best: { id: number; value: Record<string, unknown> } | undefined
    for (let pageNo = 0; pageNo < MAX_READ_PAGES; pageNo++) {
      const page = await conversation.entries(
        { minEntryId: fromEntryId as EntryId },
        256,
        cursor,
        backgroundContext
      )
      for (const entry of page.items) {
        const value = nextResultOf(entry)
        if (value !== undefined && (best === undefined || entry.id < best.id)) {
          best = { id: entry.id, value }
        }
      }
      if (page.next === undefined) break
      cursor = page.next
    }
    return best?.value
  }

  private scheduleIdle(entry: LibrarianEntry): void {
    if (entry.disposed || this.disposed) return
    entry.idleTimer = setTimeout(() => {
      void (async () => {
        if (entry.disposed || entry.pumping || entry.queue.length > 0) return
        if (!entry.sessionId) return
        if (await this.deps.isInFront(entry.sessionId)) {
          if (!entry.disposed) this.scheduleIdle(entry)
          return
        }
        if (!(await this.deps.sessionExists(entry.sessionId))) {
          this.dropEntry(entry)
          this.publishNow()
          return
        }
        const sessionId = entry.sessionId
        this.dropEntry(entry)
        await this.deps.deleteSession(sessionId).catch((err: unknown) => {
          log.warn(`deleting idle librarian session ${sessionId} failed: ${errText(err)}`)
        })
        this.publishNow()
      })().catch((err: unknown) => log.warn(`idle cleanup failed: ${errText(err)}`))
    }, this.deps.idleMs)
    entry.idleTimer.unref?.()
  }

  private scheduleEvent(): void {
    if (this.eventTimer) return
    this.eventTimer = setTimeout(() => {
      this.eventTimer = null
      this.deps.publishChanged()
    }, EVENT_DEBOUNCE_MS)
    this.eventTimer.unref?.()
  }

  private publishNow(): void {
    if (this.eventTimer) {
      clearTimeout(this.eventTimer)
      this.eventTimer = null
    }
    this.deps.publishChanged()
  }
}

/** 桌面主进程唯一的管理器实例（`tools/knowledge.ts` 的入队口与 IPC `knowledge:listLibrarians` 共用）。 */
export const knowledgeAgentManager = new KnowledgeAgentManager()
