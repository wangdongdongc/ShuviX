/**
 * 跨端共享的内置浏览器历史记录存储（`browser_history_urls` + `browser_history_visits`）。
 *
 * 与桌面 `BrowserHistoryDao` 共用完全一致的表结构与口径（v44 共享基线）：
 * - 用户自己的访问（`sessionId = null`）计入 `visitCount` / `typedCount` / `lastVisitAt`；
 * - Agent 访问照常写入 `browser_history_visits` 并标注 `sessionId`，但不进地址栏建议。
 */
import type { SqliteDatabase, SqliteValue } from '@earendil-works/chord/sqlite'
import type {
  HistoryActorFilter,
  HistoryTransition,
  HistoryUrlRecord
} from '@shuvix/chat-protocol/browserHistory'

export interface BrowserHistoryGroupRow {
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

export interface BrowserHistoryVisitInput {
  url: string
  title: string
  visitedAt: number
  transition: HistoryTransition
  sessionId: string | null
}

export interface BrowserHistoryGroupQuery {
  search: string
  actor: HistoryActorFilter
  before: number | null
  limit: number
}

export interface AsyncBrowserHistoryStore {
  addVisit(visit: BrowserHistoryVisitInput): Promise<void>
  setTitle(url: string, title: string): Promise<void>
  setFavicon(url: string, favicon: string): Promise<void>
  candidates(words: string[], limit: number): Promise<HistoryUrlRecord[]>
  listGroups(query: BrowserHistoryGroupQuery): Promise<BrowserHistoryGroupRow[]>
  removeGroup(day: string, urlId: number, sessionId: string | null): Promise<void>
  removeUrl(url: string): Promise<void>
  clear(): Promise<void>
  pruneBefore(cutoff: number): Promise<void>
}

const DAY_SQL = "date(v.visitedAt / 1000, 'unixepoch', 'localtime')"

function likeEscape(text: string): string {
  return text.replace(/[\\%_]/g, (c) => `\\${c}`)
}

function localDayString(ms: number): string {
  const d = new Date(ms)
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

export class AsyncBrowserHistorySqliteDao implements AsyncBrowserHistoryStore {
  constructor(private readonly db: SqliteDatabase) {}

  async addVisit(visit: BrowserHistoryVisitInput): Promise<void> {
    await this.db.run(
      'INSERT INTO browser_history_urls (url, title) VALUES (?, ?) ON CONFLICT(url) DO NOTHING',
      visit.url,
      visit.title
    )
    const row = await this.db.get<{ id: number }>(
      'SELECT id FROM browser_history_urls WHERE url = ?',
      visit.url
    )
    if (!row) return
    await this.db.run(
      'INSERT INTO browser_history_visits (urlId, visitedAt, transition, sessionId) VALUES (?, ?, ?, ?)',
      row.id,
      visit.visitedAt,
      visit.transition,
      visit.sessionId
    )
    if (visit.sessionId === null) {
      await this.db.run(
        `UPDATE browser_history_urls SET visitCount = visitCount + 1, typedCount = typedCount + ?,
           lastVisitAt = MAX(lastVisitAt, ?) WHERE id = ?`,
        visit.transition === 'typed' ? 1 : 0,
        visit.visitedAt,
        row.id
      )
    }
    if (visit.title) await this.setTitle(visit.url, visit.title)
  }

  async setTitle(url: string, title: string): Promise<void> {
    await this.db.run('UPDATE browser_history_urls SET title = ? WHERE url = ?', title, url)
  }

  async setFavicon(url: string, favicon: string): Promise<void> {
    await this.db.run('UPDATE browser_history_urls SET favicon = ? WHERE url = ?', favicon, url)
  }

  async candidates(words: string[], limit: number): Promise<HistoryUrlRecord[]> {
    const where = words.map(
      () => "(url LIKE ? ESCAPE '\\' OR url LIKE ? ESCAPE '\\' OR title LIKE ? ESCAPE '\\')"
    )
    const params: SqliteValue[] = words.flatMap((w) => {
      const like = `%${likeEscape(w)}%`
      let encoded = like
      try {
        encoded = `%${likeEscape(encodeURIComponent(w))}%`
      } catch {
        // lone surrogate: fallback to raw like
      }
      return [like, encoded, like]
    })
    const rows = await this.db.all<HistoryUrlRecord>(
      `SELECT url, title, favicon, visitCount, typedCount, lastVisitAt FROM browser_history_urls
       WHERE visitCount > 0${where.length ? ` AND ${where.join(' AND ')}` : ''}
       ORDER BY lastVisitAt DESC LIMIT ?`,
      ...params,
      limit
    )
    return rows.map((r) => ({
      url: String(r.url),
      title: String(r.title ?? ''),
      favicon: String(r.favicon ?? ''),
      visitCount: Number(r.visitCount ?? 0),
      typedCount: Number(r.typedCount ?? 0),
      lastVisitAt: Number(r.lastVisitAt ?? 0)
    }))
  }

  async listGroups(q: BrowserHistoryGroupQuery): Promise<BrowserHistoryGroupRow[]> {
    const where: string[] = []
    const params: SqliteValue[] = []
    if (q.actor === 'user') where.push('v.sessionId IS NULL')
    else if (q.actor === 'agent') where.push('v.sessionId IS NOT NULL')
    if (q.search) {
      const like = `%${likeEscape(q.search)}%`
      where.push("(u.url LIKE ? ESCAPE '\\' OR u.title LIKE ? ESCAPE '\\')")
      params.push(like, like)
    }
    const having = q.before !== null ? 'HAVING MAX(v.id) < ?' : ''
    if (q.before !== null) params.push(q.before)
    const rows = await this.db.all<BrowserHistoryGroupRow>(
      `SELECT v.urlId AS urlId, u.url AS url, u.title AS title, u.favicon AS favicon,
         v.sessionId AS sessionId, ${DAY_SQL} AS day,
         MAX(v.visitedAt) AS lastAt, MAX(v.id) AS lastId, COUNT(*) AS count
       FROM browser_history_visits v JOIN browser_history_urls u ON u.id = v.urlId
       ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
       GROUP BY day, v.urlId, v.sessionId
       ${having}
       ORDER BY lastId DESC
       LIMIT ?`,
      ...params,
      q.limit
    )
    return rows.map((r) => ({
      urlId: Number(r.urlId),
      url: String(r.url),
      title: String(r.title ?? ''),
      favicon: String(r.favicon ?? ''),
      sessionId: r.sessionId ?? null,
      day: String(r.day),
      lastAt: Number(r.lastAt),
      lastId: Number(r.lastId),
      count: Number(r.count)
    }))
  }

  async removeGroup(day: string, urlId: number, sessionId: string | null): Promise<void> {
    await this.db.run(
      `DELETE FROM browser_history_visits WHERE urlId = ?
         AND date(visitedAt / 1000, 'unixepoch', 'localtime') = ? AND sessionId IS ?`,
      urlId,
      day,
      sessionId
    )
    await this.recompute(urlId)
  }

  async removeUrl(url: string): Promise<void> {
    const row = await this.db.get<{ id: number }>(
      'SELECT id FROM browser_history_urls WHERE url = ?',
      url
    )
    if (!row) return
    await this.db.run('DELETE FROM browser_history_visits WHERE urlId = ?', row.id)
    await this.db.run('DELETE FROM browser_history_urls WHERE id = ?', row.id)
  }

  async clear(): Promise<void> {
    await this.db.run('DELETE FROM browser_history_visits')
    await this.db.run('DELETE FROM browser_history_urls')
  }

  async pruneBefore(cutoff: number): Promise<void> {
    const expired = await this.db.get<{ one: number }>(
      'SELECT 1 AS one FROM browser_history_visits WHERE visitedAt < ? LIMIT 1',
      cutoff
    )
    if (!expired) return
    await this.db.run('DELETE FROM browser_history_visits WHERE visitedAt < ?', cutoff)
    await this.db.run(
      `UPDATE browser_history_urls SET
         visitCount = (SELECT COUNT(*) FROM browser_history_visits v
                       WHERE v.urlId = browser_history_urls.id AND v.sessionId IS NULL),
         typedCount = (SELECT COUNT(*) FROM browser_history_visits v
                       WHERE v.urlId = browser_history_urls.id AND v.sessionId IS NULL AND v.transition = 'typed'),
         lastVisitAt = COALESCE((SELECT MAX(v.visitedAt) FROM browser_history_visits v
                       WHERE v.urlId = browser_history_urls.id AND v.sessionId IS NULL), 0)`
    )
    await this.db.run(
      `DELETE FROM browser_history_urls WHERE NOT EXISTS
         (SELECT 1 FROM browser_history_visits v WHERE v.urlId = browser_history_urls.id)`
    )
  }

  private async recompute(urlId: number): Promise<void> {
    const stats = await this.db.get<{
      total: number
      visits: number | null
      typed: number | null
      last: number | null
    }>(
      `SELECT COUNT(*) AS total,
         SUM(CASE WHEN sessionId IS NULL THEN 1 ELSE 0 END) AS visits,
         SUM(CASE WHEN sessionId IS NULL AND transition = 'typed' THEN 1 ELSE 0 END) AS typed,
         MAX(CASE WHEN sessionId IS NULL THEN visitedAt END) AS last
       FROM browser_history_visits WHERE urlId = ?`,
      urlId
    )
    if (!stats || Number(stats.total) === 0) {
      await this.db.run('DELETE FROM browser_history_urls WHERE id = ?', urlId)
      return
    }
    await this.db.run(
      'UPDATE browser_history_urls SET visitCount = ?, typedCount = ?, lastVisitAt = ? WHERE id = ?',
      Number(stats.visits ?? 0),
      Number(stats.typed ?? 0),
      Number(stats.last ?? 0),
      urlId
    )
  }
}

interface MemUrlEntry extends HistoryUrlRecord {
  id: number
}

interface MemVisitEntry {
  id: number
  urlId: number
  visitedAt: number
  transition: HistoryTransition
  sessionId: string | null
}

/** 预览与单测用的内存实现，语义与 `AsyncBrowserHistorySqliteDao` 对齐 */
export class InMemoryBrowserHistoryDao implements AsyncBrowserHistoryStore {
  private urlSeq = 0
  private visitSeq = 0
  private readonly urlsById = new Map<number, MemUrlEntry>()
  private readonly urlIdByUrl = new Map<string, number>()
  private visits: MemVisitEntry[] = []

  async addVisit(visit: BrowserHistoryVisitInput): Promise<void> {
    let urlId = this.urlIdByUrl.get(visit.url)
    let entry: MemUrlEntry
    if (urlId === undefined) {
      urlId = ++this.urlSeq
      entry = {
        id: urlId,
        url: visit.url,
        title: visit.title,
        favicon: '',
        visitCount: 0,
        typedCount: 0,
        lastVisitAt: 0
      }
      this.urlsById.set(urlId, entry)
      this.urlIdByUrl.set(visit.url, urlId)
    } else {
      entry = this.urlsById.get(urlId)!
    }
    this.visits.push({
      id: ++this.visitSeq,
      urlId,
      visitedAt: visit.visitedAt,
      transition: visit.transition,
      sessionId: visit.sessionId
    })
    if (visit.sessionId === null) {
      entry.visitCount += 1
      if (visit.transition === 'typed') entry.typedCount += 1
      if (visit.visitedAt > entry.lastVisitAt) entry.lastVisitAt = visit.visitedAt
    }
    if (visit.title) entry.title = visit.title
  }

  async setTitle(url: string, title: string): Promise<void> {
    const id = this.urlIdByUrl.get(url)
    if (id !== undefined) {
      const entry = this.urlsById.get(id)
      if (entry) entry.title = title
    }
  }

  async setFavicon(url: string, favicon: string): Promise<void> {
    const id = this.urlIdByUrl.get(url)
    if (id !== undefined) {
      const entry = this.urlsById.get(id)
      if (entry) entry.favicon = favicon
    }
  }

  async candidates(words: string[], limit: number): Promise<HistoryUrlRecord[]> {
    const lowerWords = words.map((w) => {
      const lower = w.toLowerCase()
      let encoded = lower
      try {
        encoded = encodeURIComponent(w).toLowerCase()
      } catch {
        // ignore
      }
      return { lower, encoded }
    })
    return [...this.urlsById.values()]
      .filter((u) => {
        if (u.visitCount <= 0) return false
        const lu = u.url.toLowerCase()
        const lt = u.title.toLowerCase()
        return lowerWords.every(
          ({ lower, encoded }) => lu.includes(lower) || lu.includes(encoded) || lt.includes(lower)
        )
      })
      .sort((a, b) => b.lastVisitAt - a.lastVisitAt)
      .slice(0, limit)
      .map(({ id: _id, ...rest }) => ({ ...rest }))
  }

  async listGroups(q: BrowserHistoryGroupQuery): Promise<BrowserHistoryGroupRow[]> {
    const search = q.search.toLowerCase()
    const groups = new Map<string, BrowserHistoryGroupRow>()
    for (const v of this.visits) {
      if (q.actor === 'user' && v.sessionId !== null) continue
      if (q.actor === 'agent' && v.sessionId === null) continue
      const u = this.urlsById.get(v.urlId)
      if (!u) continue
      if (
        search &&
        !u.url.toLowerCase().includes(search) &&
        !u.title.toLowerCase().includes(search)
      ) {
        continue
      }
      const day = localDayString(v.visitedAt)
      const actorKey = v.sessionId === null ? '\u0000' : `s:${v.sessionId}`
      const key = `${day}|${v.urlId}|${actorKey}`
      const cur = groups.get(key)
      if (!cur) {
        groups.set(key, {
          urlId: v.urlId,
          url: u.url,
          title: u.title,
          favicon: u.favicon,
          sessionId: v.sessionId,
          day,
          lastAt: v.visitedAt,
          lastId: v.id,
          count: 1
        })
      } else {
        if (v.visitedAt > cur.lastAt) cur.lastAt = v.visitedAt
        if (v.id > cur.lastId) cur.lastId = v.id
        cur.count += 1
      }
    }
    return [...groups.values()]
      .filter((g) => q.before === null || g.lastId < q.before)
      .sort((a, b) => b.lastId - a.lastId)
      .slice(0, q.limit)
  }

  async removeGroup(day: string, urlId: number, sessionId: string | null): Promise<void> {
    this.visits = this.visits.filter(
      (v) =>
        !(v.urlId === urlId && localDayString(v.visitedAt) === day && v.sessionId === sessionId)
    )
    this.recompute(urlId)
  }

  async removeUrl(url: string): Promise<void> {
    const id = this.urlIdByUrl.get(url)
    if (id === undefined) return
    this.visits = this.visits.filter((v) => v.urlId !== id)
    this.urlsById.delete(id)
    this.urlIdByUrl.delete(url)
  }

  async clear(): Promise<void> {
    this.visits = []
    this.urlsById.clear()
    this.urlIdByUrl.clear()
  }

  async pruneBefore(cutoff: number): Promise<void> {
    const before = this.visits.length
    this.visits = this.visits.filter((v) => v.visitedAt >= cutoff)
    if (this.visits.length === before) return
    for (const id of [...this.urlsById.keys()]) {
      this.recompute(id)
    }
  }

  private recompute(urlId: number): void {
    const remaining = this.visits.filter((v) => v.urlId === urlId)
    const entry = this.urlsById.get(urlId)
    if (!entry) return
    if (remaining.length === 0) {
      this.urlsById.delete(urlId)
      this.urlIdByUrl.delete(entry.url)
      return
    }
    let visitCount = 0
    let typedCount = 0
    let lastVisitAt = 0
    for (const v of remaining) {
      if (v.sessionId === null) {
        visitCount += 1
        if (v.transition === 'typed') typedCount += 1
        if (v.visitedAt > lastVisitAt) lastVisitAt = v.visitedAt
      }
    }
    entry.visitCount = visitCount
    entry.typedCount = typedCount
    entry.lastVisitAt = lastVisitAt
  }
}
