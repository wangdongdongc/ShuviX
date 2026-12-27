/**
 * 跨端共享的异步内置浏览器历史记录服务（iOS / Android 共用；逻辑与桌面 `services/browser/history.ts` 对齐）。
 *
 * - 每个 tab 维护最近操作者（用户或某个 Agent 会话）；
 * - 刷新与页内普通锚点跳转不重复记访问，用户从地址栏发起的 `typed` / `generated` 总是记；
 * - Agent 访问记进历史并带 `sessionId`，但地址栏 `suggest` 仅查 `visitCount > 0`（用户访问）；
 * - 自动按天节流清理 90 天前的过期记录。
 */
import {
  HISTORY_RETENTION_MS,
  historyQueryWords,
  historyUrlOf,
  inPageVisitCounts,
  rankHistory,
  type HistoryActorFilter,
  type HistoryItem,
  type HistoryListQuery,
  type HistoryListResult,
  type HistorySuggestion,
  type HistoryTransition,
  type HistoryUrlRecord
} from '@shuvix/chat-protocol/browserHistory'

export interface BrowserHistoryGroupRowPort {
  urlId: number
  url: string
  title: string
  favicon: string
  sessionId: string | null
  day: string
  lastAt: number
  lastId: number
  count: number
}

export interface BrowserHistoryStorePort {
  addVisit(visit: {
    url: string
    title: string
    visitedAt: number
    transition: HistoryTransition
    sessionId: string | null
  }): Promise<void>
  setTitle(url: string, title: string): Promise<void>
  setFavicon(url: string, favicon: string): Promise<void>
  candidates(words: string[], limit: number): Promise<HistoryUrlRecord[]>
  listGroups(query: {
    search: string
    actor: HistoryActorFilter
    before: number | null
    limit: number
  }): Promise<BrowserHistoryGroupRowPort[]>
  removeGroup(day: string, urlId: number, sessionId: string | null): Promise<void>
  removeUrl(url: string): Promise<void>
  clear(): Promise<void>
  pruneBefore(cutoff: number): Promise<void>
}

export interface BrowserHistoryServiceOptions {
  store: BrowserHistoryStorePort
  sessionTitleOf?: (sessionId: string) => string | undefined
  onWarn?: (message: string, err?: unknown) => void
  now?: () => number
}

type Actor = { kind: 'user' } | { kind: 'agent'; sessionId: string }

const PENDING_TTL_MS = 60_000
const PRUNE_EVERY_MS = 24 * 60 * 60 * 1000
const MAX_FAVICON_LENGTH = 16 * 1024
const MAX_TITLE_LENGTH = 1024
const ACTORS: readonly HistoryActorFilter[] = ['all', 'user', 'agent']
const DEFAULT_PAGE = 100
const MAX_PAGE = 500

export class BrowserHistoryService {
  private readonly store: BrowserHistoryStorePort
  private readonly sessionTitleOf: (sessionId: string) => string | undefined
  private readonly onWarn?: (message: string, err?: unknown) => void
  private readonly now: () => number

  private readonly actors = new Map<string, Actor>()
  private readonly pendingTransition = new Map<
    string,
    { transition: HistoryTransition; at: number }
  >()
  private readonly lastCommitted = new Map<string, string>()
  private readonly lastRecorded = new Map<string, string>()
  private lastPruneAt = 0

  constructor(options: BrowserHistoryServiceOptions) {
    this.store = options.store
    this.sessionTitleOf = options.sessionTitleOf ?? (() => undefined)
    this.onWarn = options.onWarn
    this.now = options.now ?? (() => Date.now())
  }

  noteAgent(tabId: string, sessionId: string): void {
    this.actors.set(tabId, { kind: 'agent', sessionId })
  }

  noteUser(tabId: string): void {
    this.actors.set(tabId, { kind: 'user' })
  }

  noteUserNavigation(tabId: string, transition: HistoryTransition, now = this.now()): void {
    this.noteUser(tabId)
    if (transition === 'link') this.pendingTransition.delete(tabId)
    else this.pendingTransition.set(tabId, { transition, at: now })
  }

  noteFailed(tabId: string): void {
    this.pendingTransition.delete(tabId)
  }

  forgetTab(tabId: string): void {
    this.actors.delete(tabId)
    this.pendingTransition.delete(tabId)
    this.lastCommitted.delete(tabId)
    this.lastRecorded.delete(tabId)
  }

  async noteCommit(
    tabId: string,
    url: string,
    opts: { sameDocument?: boolean; title?: string } = {},
    now = this.now()
  ): Promise<void> {
    const stored = historyUrlOf(url)
    if (!stored) {
      this.lastCommitted.delete(tabId)
      this.lastRecorded.delete(tabId)
      return
    }
    const pending = this.pendingTransition.get(tabId)
    this.pendingTransition.delete(tabId)
    const typed = pending && now - pending.at <= PENDING_TTL_MS ? pending.transition : null
    const prev = this.lastCommitted.get(tabId)
    this.lastCommitted.set(tabId, stored)
    if (!typed) {
      if (prev === stored) return
      if (opts.sameDocument && prev && !inPageVisitCounts(prev, stored)) return
    }
    this.lastRecorded.set(tabId, stored)
    const actor = this.actors.get(tabId)
    const sessionId = !typed && actor?.kind === 'agent' ? actor.sessionId : null
    const title = (opts.title ?? '').trim().slice(0, MAX_TITLE_LENGTH)
    try {
      await this.store.addVisit({
        url: stored,
        title,
        visitedAt: now,
        transition: typed ?? 'link',
        sessionId
      })
      await this.maybePrune(now)
    } catch (err) {
      this.onWarn?.('recording a history visit failed', err)
    }
  }

  async noteTitle(tabId: string, title: string): Promise<void> {
    const url = this.lastRecorded.get(tabId)
    const text = title.trim().slice(0, MAX_TITLE_LENGTH)
    if (!url || !text) return
    try {
      await this.store.setTitle(url, text)
    } catch (err) {
      this.onWarn?.('recording a history title failed', err)
    }
  }

  async noteFavicon(tabId: string, favicon: string | undefined): Promise<void> {
    const url = this.lastRecorded.get(tabId)
    if (!url || !favicon || favicon.length > MAX_FAVICON_LENGTH) return
    try {
      await this.store.setFavicon(url, favicon)
    } catch (err) {
      this.onWarn?.('recording a history favicon failed', err)
    }
  }

  async suggest(text: string, limit = 12, now = this.now()): Promise<HistorySuggestion[]> {
    const words = historyQueryWords(text).slice(0, 6)
    if (words.length === 0) return []
    await this.maybePrune(now)
    const rows = await this.store.candidates(words, 400)
    return rankHistory(text, rows, now, limit)
  }

  async list(q: HistoryListQuery, now = this.now()): Promise<HistoryListResult> {
    await this.maybePrune(now)
    const asked = typeof q.limit === 'number' && Number.isFinite(q.limit) ? q.limit : DEFAULT_PAGE
    const limit = Math.min(MAX_PAGE, Math.max(1, Math.floor(asked)))
    const rows = await this.store.listGroups({
      search: (q.search ?? '').trim(),
      actor: q.actor && ACTORS.includes(q.actor) ? q.actor : 'all',
      before: typeof q.cursor === 'number' && Number.isFinite(q.cursor) ? q.cursor : null,
      limit: limit + 1
    })
    const page = rows.slice(0, limit)
    const items = page.map(
      (r): HistoryItem => ({
        key: `${r.day}|${r.urlId}|${r.sessionId ?? ''}`,
        day: r.day,
        url: r.url,
        title: r.title,
        favicon: r.favicon,
        lastAt: Number(r.lastAt),
        count: Number(r.count),
        ...(r.sessionId
          ? { sessionId: r.sessionId, sessionTitle: this.sessionTitleOf(r.sessionId) ?? '' }
          : {})
      })
    )
    return {
      items,
      next: rows.length > limit && page.length > 0 ? Number(page[page.length - 1].lastId) : null
    }
  }

  async removeItems(keys: unknown): Promise<void> {
    if (!Array.isArray(keys)) return
    for (const key of keys) {
      if (typeof key !== 'string') continue
      const m = /^(\d{4}-\d{2}-\d{2})\|(\d+)\|(.*)$/.exec(key)
      if (!m) continue
      await this.store.removeGroup(m[1], Number(m[2]), m[3] || null)
    }
  }

  async removeUrl(url: string): Promise<void> {
    await this.store.removeUrl(url)
  }

  async clear(): Promise<void> {
    await this.store.clear()
  }

  private async maybePrune(now: number): Promise<void> {
    if (now - this.lastPruneAt < PRUNE_EVERY_MS) return
    try {
      await this.store.pruneBefore(now - HISTORY_RETENTION_MS)
      this.lastPruneAt = now
    } catch (err) {
      this.onWarn?.('pruning browsing history failed', err)
    }
  }
}
