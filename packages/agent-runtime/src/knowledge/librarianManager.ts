/**
 * KnowledgeAgentManager —— 知识库管理员临时会话与任务队列的统筹管理器（宿主无关，唯一一份）。
 *
 * 队列簿记全在内存里（不做崩溃落盘）；每库一条管理员临时会话、一个 FIFO；同一时刻只投一轮 `submitUser`，
 * 上一轮落定 + `job.finish` 宿主收尾（盖章/文件夹描述/迁移收尾）做完才投下一条。外部删除与 idle 回收
 * 也不与旧泵并发（同 `key` 串行链 `keyChains`）。完成不通知原会话。
 */
import type { Cursor, EntryId } from '@earendil-works/pi-durable'
import { NEXT_NUDGE_TEXT, nextResultOf } from '../subagent/nextTool'
import { backgroundContext } from '../durable/context'
import type { DurableSession } from '../durable/durableSession'
import type {
  KnowledgeAdminEnqueue,
  KnowledgeAdminJob,
  KnowledgeAdminJobDone,
  KnowledgeAdminTicket
} from './knowledgeTool'
import { KNOWLEDGE_WRITER_PROFILE_NAME } from './review'
import type {
  KnowledgeLibrarianBinding,
  KnowledgeLibrarianSummary
} from '@shuvix/chat-protocol/knowledge'

const IDLE_TIMEOUT_MS = 30 * 60 * 1000
const EVENT_DEBOUNCE_MS = 120
const MAX_READ_PAGES = 50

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
  /** 每个后台任务 `job.finish` 落定后调用一次（供宿主 flush 提交并尝试单次 push；异常被吞掉不影响任务结果） */
  afterTaskFinish?: (sessionId: string, bundleDir: string) => Promise<void>
  sessionExists: (sessionId: string) => Promise<boolean> | boolean
  signalsReady: (sessionId: string) => Promise<void>
  isInFront: (sessionId: string) => Promise<boolean> | boolean
  deleteSession: (sessionId: string) => Promise<void>
  onExternalDelete: (listener: (sessionId: string) => void) => void
  publishChanged: () => void
  idleMs: number
  now: () => number
  librarianTitle?: () => string
  log?: (level: 'info' | 'warn', message: string) => void
}

function uuid(): string {
  if (typeof globalThis.crypto?.randomUUID === 'function') return globalThis.crypto.randomUUID()
  return `kb-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}

function actorToken(value: string | undefined, fallback: string): string {
  const cleaned = (value ?? '').trim().replace(/\s+/g, '-')
  return cleaned || fallback
}

function librarianActor(
  identity: { getModelConfig?: () => { model?: string } } | undefined
): string {
  let model: string | undefined
  try {
    model = identity?.getModelConfig?.()?.model
  } catch {
    model = undefined
  }
  return `shuvix-${KNOWLEDGE_WRITER_PROFILE_NAME}/${actorToken(model, 'unknown')}`
}

function errText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function pureFallbackDeps(): KnowledgeAgentManagerDeps {
  return {
    createSession: async () => {
      throw new Error('librarian session factory not configured')
    },
    openSession: async () => {
      throw new Error('librarian session opener not configured')
    },
    sessionExists: () => false,
    signalsReady: async () => undefined,
    isInFront: () => false,
    deleteSession: async () => undefined,
    onExternalDelete: () => undefined,
    publishChanged: () => undefined,
    idleMs: IDLE_TIMEOUT_MS,
    now: () => Date.now()
  }
}

export class KnowledgeAgentManager {
  private readonly deps: KnowledgeAgentManagerDeps
  private readonly entries = new Map<string, LibrarianEntry>()
  private readonly sessionCreation = new Map<string, Promise<string>>()
  private readonly keyChains = new Map<string, Promise<void>>()
  private eventTimer: ReturnType<typeof setTimeout> | null = null
  private disposed = false
  private externalDeleteWatched = false

  constructor(overrides: Partial<KnowledgeAgentManagerDeps> = {}) {
    this.deps = { ...pureFallbackDeps(), ...overrides }
  }

  private log(level: 'info' | 'warn', message: string): void {
    this.deps.log?.(level, message)
  }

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

  readonly enqueue: KnowledgeAdminEnqueue = (job): KnowledgeAdminTicket => {
    const key = job.target.dir.replace(/[/\\]+$/, '')
    if (this.disposed || !key || !job.target.dir) {
      return {
        taskId: uuid(),
        position: 0,
        done: Promise.resolve({ error: 'the knowledge librarian manager is shutting down' })
      }
    }

    let entry = this.entries.get(key)
    if (entry && entry.disposed) entry = undefined
    if (!entry) {
      const title = this.deps.librarianTitle?.() ?? 'Knowledge librarian'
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
    const taskId = uuid()
    entry.queue.push({ taskId, job, resolveDone })
    this.scheduleEvent()
    void this.pump(entry)
    return { taskId, position: ahead, done }
  }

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
    const inflight = this.sessionCreation.get(entry.key)
    if (inflight) {
      const sid = await inflight
      if (entry.disposed) {
        await this.deps.deleteSession(sid).catch(() => undefined)
        return ''
      }
      entry.sessionId = sid
      return sid
    }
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
    // 直接对原始 createSession Promise 挂旁路清理，不包 finally 子 Promise，避免正常路径多出微任务跳数
    const rawP = this.deps.createSession(entry.bundleDir, entry.binding, entry.title)
    this.sessionCreation.set(entry.key, rawP)
    const cleanup = (): void => {
      if (this.sessionCreation.get(entry.key) === rawP) this.sessionCreation.delete(entry.key)
    }
    void rawP.then(cleanup, cleanup)
    const sessionId = await rawP
    if (entry.disposed) {
      await this.deps.deleteSession(sessionId).catch(() => undefined)
      return ''
    }
    entry.sessionId = sessionId
    return sessionId
  }

  /**
   * 侧栏右键「知识库管理员」手动打开 / 新建该库的临时管理员会话（不进 session.list）：
   * 同库复用同一个内存 entry 与同一个临时会话（并发双击共享一次建会话），并立即刷新侧栏管理员行摘要。
   */
  async openOrCreateLibrarianSession(target: {
    dir: string
    bundle: string
    baseAlias: string
    label: string
    folderDescriptions?: boolean
  }): Promise<string> {
    if (this.disposed) throw new Error('the knowledge librarian manager is shutting down')
    const key = target.dir.replace(/[/\\]+$/, '')
    if (!key || !target.dir) throw new Error('librarian target directory is required')
    let entry = this.entries.get(key)
    if (entry && entry.disposed) entry = undefined
    if (!entry) {
      entry = {
        key,
        bundleDir: target.dir,
        baseAlias: target.baseAlias,
        binding: {
          bundle: target.bundle,
          baseAlias: target.baseAlias,
          label: target.label,
          ...(target.folderDescriptions ? { folderDescriptions: true } : {})
        },
        sessionId: '',
        title: this.deps.librarianTitle?.() ?? 'Knowledge librarian',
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
    const sessionId = await this.ensureSession(entry)
    if (!sessionId) throw new Error('librarian session could not be created')
    if (!entry.pumping && entry.queue.length === 0) this.scheduleIdle(entry)
    this.publishNow()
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
              this.log('warn', `knowledge librarian task ${item.taskId} failed: ${done.error}`)
            }
            if (this.deps.afterTaskFinish && entry.sessionId) {
              try {
                await this.deps.afterTaskFinish(entry.sessionId, entry.bundleDir)
              } catch (err) {
                this.log('info', `librarian afterTaskFinish hook failed silently: ${errText(err)}`)
              }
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
      this.log('warn', `knowledge librarian pump failed: ${errText(err)}`)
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
    const adminActor = librarianActor(identity ?? undefined)
    try {
      const done = await item.job.finish({
        ...(structured ? { structured } : {}),
        ...(error ? { error } : {}),
        adminActor
      })
      if (!done.error && (error || !structured)) {
        return { ...done, error: error ?? 'the knowledge librarian finished without a result' }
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
          this.log('warn', `deleting idle librarian session ${sessionId} failed: ${errText(err)}`)
        })
        this.publishNow()
      })().catch((err: unknown) => this.log('warn', `idle cleanup failed: ${errText(err)}`))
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
