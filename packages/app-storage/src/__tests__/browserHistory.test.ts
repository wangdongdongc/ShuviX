/**
 * 跨端共享浏览历史存储单测（BHS-01..BHS-10）：
 * 使用 `node:sqlite` + `migrateAppDatabase` 驱动 `AsyncBrowserHistorySqliteDao`，
 * 与 `InMemoryBrowserHistoryDao` 跑同一套对等契约循环。
 */
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import type { SqliteDatabase, SqliteExecutor, SqliteValue } from '@earendil-works/chord/sqlite'
import { describe, expect, it } from 'vitest'
import {
  AsyncBrowserHistorySqliteDao,
  InMemoryBrowserHistoryDao,
  migrateAppDatabase,
  type AsyncBrowserHistoryStore
} from '../index'

class NodeSqliteDb implements SqliteDatabase {
  constructor(private readonly raw: DatabaseSync) {}
  async exec(sql: string): Promise<void> {
    this.raw.exec(sql)
  }
  async run(sql: string, ...params: SqliteValue[]): Promise<void> {
    this.raw.prepare(sql).run(...(params as SQLInputValue[]))
  }
  async runCounted(sql: string, ...params: SqliteValue[]): Promise<number> {
    return Number(this.raw.prepare(sql).run(...(params as SQLInputValue[])).changes)
  }
  async get<T extends object>(sql: string, ...params: SqliteValue[]): Promise<T | undefined> {
    return this.raw.prepare(sql).get(...(params as SQLInputValue[])) as T | undefined
  }
  async all<T extends object>(sql: string, ...params: SqliteValue[]): Promise<T[]> {
    return this.raw.prepare(sql).all(...(params as SQLInputValue[])) as T[]
  }
  async transaction<T>(fn: (tx: SqliteExecutor) => Promise<T>): Promise<T> {
    return fn(this)
  }
  async close(): Promise<void> {
    if (this.raw.isOpen) this.raw.close()
  }
}

interface DaoFixture {
  label: string
  dao: AsyncBrowserHistoryStore
  raw?: DatabaseSync
}

async function createDaoFixtures(): Promise<{
  fixtures: DaoFixture[]
  closeAll: () => void
}> {
  const raw = new DatabaseSync(':memory:')
  const db = new NodeSqliteDb(raw)
  await migrateAppDatabase(db)
  const fixtures: DaoFixture[] = [
    {
      label: 'AsyncBrowserHistorySqliteDao',
      dao: new AsyncBrowserHistorySqliteDao(db),
      raw
    },
    {
      label: 'InMemoryBrowserHistoryDao',
      dao: new InMemoryBrowserHistoryDao()
    }
  ]
  return {
    fixtures,
    closeAll: () => {
      if (raw.isOpen) raw.close()
    }
  }
}

function localMs(year: number, month1: number, day: number, hour: number, minute = 0): number {
  return new Date(year, month1 - 1, day, hour, minute, 0, 0).getTime()
}

describe('browserHistory storage parity (AsyncBrowserHistorySqliteDao vs InMemoryBrowserHistoryDao)', () => {
  it('BHS-01 用户访问统计：typed 递增 visitCount 与 typedCount，link/generated 仅增 visitCount，乱序不倒退 lastVisitAt', async () => {
    const { fixtures, closeAll } = await createDaoFixtures()
    try {
      for (const f of fixtures) {
        const url = 'https://docs.example/guide'
        await f.dao.addVisit({
          url,
          title: 'Guide',
          visitedAt: 2_000,
          transition: 'typed',
          sessionId: null
        })
        await f.dao.addVisit({
          url,
          title: 'Guide',
          visitedAt: 5_000,
          transition: 'link',
          sessionId: null
        })
        await f.dao.addVisit({
          url,
          title: 'Guide',
          visitedAt: 3_000, // 乱序较早时间戳，不应倒退 lastVisitAt
          transition: 'generated',
          sessionId: null
        })

        const rows = await f.dao.candidates([], 10)
        expect(rows, f.label).toEqual([
          {
            url,
            title: 'Guide',
            favicon: '',
            visitCount: 3,
            typedCount: 1,
            lastVisitAt: 5_000
          }
        ])
      }
    } finally {
      closeAll()
    }
  })

  it('BHS-02 Agent 访问隔离：纯 Agent 不进 candidates 且计数为 0，混合访问不影响用户计数', async () => {
    const { fixtures, closeAll } = await createDaoFixtures()
    try {
      for (const f of fixtures) {
        const agentOnlyUrl = 'https://agent-only.example/page'
        const mixedUrl = 'https://mixed.example/page'

        await f.dao.addVisit({
          url: agentOnlyUrl,
          title: 'Agent Page',
          visitedAt: localMs(2026, 5, 10, 10, 0),
          transition: 'typed',
          sessionId: 'sess-1'
        })

        expect(await f.dao.candidates([], 10), f.label).toEqual([])
        expect(
          await f.dao.listGroups({ search: '', actor: 'user', before: null, limit: 10 }),
          f.label
        ).toEqual([])

        const allGroups = await f.dao.listGroups({
          search: '',
          actor: 'all',
          before: null,
          limit: 10
        })
        const agentGroups = await f.dao.listGroups({
          search: '',
          actor: 'agent',
          before: null,
          limit: 10
        })
        expect(allGroups, f.label).toHaveLength(1)
        expect(agentGroups, f.label).toHaveLength(1)
        expect(agentGroups[0], f.label).toMatchObject({
          url: agentOnlyUrl,
          sessionId: 'sess-1',
          count: 1
        })

        if (f.raw) {
          const urlRow = f.raw
            .prepare(
              'SELECT visitCount, typedCount, lastVisitAt FROM browser_history_urls WHERE url = ?'
            )
            .get(agentOnlyUrl) as { visitCount: number; typedCount: number; lastVisitAt: number }
          expect(urlRow).toEqual({ visitCount: 0, typedCount: 0, lastVisitAt: 0 })
        }

        // 同 URL 用户与 Agent 混合访问
        const t1 = localMs(2026, 5, 10, 11, 0)
        const t2 = localMs(2026, 5, 10, 12, 0)
        const t3 = localMs(2026, 5, 10, 15, 0)
        await f.dao.addVisit({
          url: mixedUrl,
          title: 'Mixed',
          visitedAt: t1,
          transition: 'typed',
          sessionId: null
        })
        await f.dao.addVisit({
          url: mixedUrl,
          title: 'Mixed',
          visitedAt: t3,
          transition: 'typed',
          sessionId: 'sess-2'
        })
        await f.dao.addVisit({
          url: mixedUrl,
          title: 'Mixed',
          visitedAt: t2,
          transition: 'link',
          sessionId: null
        })

        const candidates = await f.dao.candidates([], 10)
        expect(candidates, f.label).toEqual([
          {
            url: mixedUrl,
            title: 'Mixed',
            favicon: '',
            visitCount: 2,
            typedCount: 1,
            lastVisitAt: t2
          }
        ])
      }
    } finally {
      closeAll()
    }
  })

  it('BHS-03 标题与图标更新：非空标题写入、空标题不抹掉已有标题；setTitle/setFavicon 不对未知 URL 建行', async () => {
    const { fixtures, closeAll } = await createDaoFixtures()
    try {
      for (const f of fixtures) {
        const url = 'https://title.example/'
        await f.dao.addVisit({
          url,
          title: 'First Title',
          visitedAt: 1_000,
          transition: 'link',
          sessionId: null
        })
        await f.dao.addVisit({
          url,
          title: '',
          visitedAt: 2_000,
          transition: 'link',
          sessionId: null
        })
        expect((await f.dao.candidates([], 10))[0]?.title, f.label).toBe('First Title')

        await f.dao.addVisit({
          url,
          title: 'Second Title',
          visitedAt: 3_000,
          transition: 'link',
          sessionId: null
        })
        expect((await f.dao.candidates([], 10))[0]?.title, f.label).toBe('Second Title')

        await f.dao.setTitle(url, 'Explicit Title')
        await f.dao.setFavicon(url, 'https://title.example/favicon.ico')
        expect((await f.dao.candidates([], 10))[0], f.label).toMatchObject({
          title: 'Explicit Title',
          favicon: 'https://title.example/favicon.ico'
        })

        // 不存在的 URL 不新建行
        await f.dao.setTitle('https://ghost.example/', 'Ghost')
        await f.dao.setFavicon('https://ghost.example/', 'https://ghost.example/fav.ico')
        expect(await f.dao.candidates([], 10), f.label).toHaveLength(1)
        if (f.raw) {
          const countRow = f.raw
            .prepare('SELECT COUNT(*) AS c FROM browser_history_urls')
            .get() as { c: number }
          expect(countRow.c).toBe(1)
        }
      }
    } finally {
      closeAll()
    }
  })

  it('BHS-04 candidates 匹配与边界：多词 AND / URL或title OR / 大小写不敏感 / LIKE 转义 / 非 ASCII 编码 / 孤立代理对 / 排序截断', async () => {
    const { fixtures, closeAll } = await createDaoFixtures()
    try {
      for (const f of fixtures) {
        await f.dao.addVisit({
          url: 'https://GitHub.com/ShuviX/Docs',
          title: 'API Reference Guide',
          visitedAt: 1_000,
          transition: 'link',
          sessionId: null
        })
        await f.dao.addVisit({
          url: 'https://special.example/100%25/foo_bar',
          title: '100% done foo_bar path\\seg',
          visitedAt: 2_000,
          transition: 'link',
          sessionId: null
        })
        await f.dao.addVisit({
          url: 'https://special.example/1000/fooxbar',
          title: '1000 done fooxbar pathseg',
          visitedAt: 3_000,
          transition: 'link',
          sessionId: null
        })
        await f.dao.addVisit({
          url: `https://zh.example/${encodeURIComponent('中文文档')}`,
          title: 'Encoded Page',
          visitedAt: 4_000,
          transition: 'link',
          sessionId: null
        })
        // 纯 Agent 访问不进 candidates
        await f.dao.addVisit({
          url: 'https://GitHub.com/agent-secret',
          title: 'API Agent',
          visitedAt: 9_000,
          transition: 'link',
          sessionId: 'sess-agent'
        })

        // 多词 AND + URL/title OR + ASCII 大小写不敏感
        const multi = await f.dao.candidates(['github', 'GUIDE'], 10)
        expect(
          multi.map((r) => r.url),
          f.label
        ).toEqual(['https://GitHub.com/ShuviX/Docs'])
        expect(await f.dao.candidates(['github', 'nonexistent'], 10), f.label).toEqual([])

        // LIKE 特殊字符字面转义：%、_、\
        expect(
          (await f.dao.candidates(['100%'], 10)).map((r) => r.url),
          f.label
        ).toEqual(['https://special.example/100%25/foo_bar'])
        expect(
          (await f.dao.candidates(['foo_bar'], 10)).map((r) => r.url),
          f.label
        ).toEqual(['https://special.example/100%25/foo_bar'])
        expect(
          (await f.dao.candidates(['path\\seg'], 10)).map((r) => r.url),
          f.label
        ).toEqual(['https://special.example/100%25/foo_bar'])

        // 非 ASCII 词按 encodeURIComponent 匹配 URL
        expect(
          (await f.dao.candidates(['中文文档'], 10)).map((r) => r.url),
          f.label
        ).toEqual([`https://zh.example/${encodeURIComponent('中文文档')}`])

        // 孤立代理对不抛错
        await expect(f.dao.candidates(['\uD800'], 10)).resolves.toEqual([])

        // words = [] 返回全部用户记录，按 lastVisitAt 降序并按 limit 截断
        const all = await f.dao.candidates([], 10)
        expect(
          all.map((r) => r.lastVisitAt),
          f.label
        ).toEqual([4_000, 3_000, 2_000, 1_000])
        const top2 = await f.dao.candidates([], 2)
        expect(
          top2.map((r) => r.lastVisitAt),
          f.label
        ).toEqual([4_000, 3_000])
      }
    } finally {
      closeAll()
    }
  })

  it('BHS-05 listGroups 聚合与排序：同天同 URL 同访问者合并、本地日界拆分、区分 null 与 ""、同组新增排最前', async () => {
    const { fixtures, closeAll } = await createDaoFixtures()
    try {
      for (const f of fixtures) {
        const urlA = 'https://a.example/'
        const urlB = 'https://b.example/'
        const day1Early = localMs(2026, 5, 10, 10, 0)
        const day1Late = localMs(2026, 5, 10, 23, 30)
        const day2Early = localMs(2026, 5, 11, 0, 30)

        // 同天同 URL 同用户（null）两次访问：先插后又穿插 urlB，最后补一次使 urlA 排到最前
        await f.dao.addVisit({
          url: urlA,
          title: 'A',
          visitedAt: day1Early,
          transition: 'link',
          sessionId: null
        })
        await f.dao.addVisit({
          url: urlB,
          title: 'B',
          visitedAt: day1Early + 1000,
          transition: 'link',
          sessionId: null
        })
        // 本地日界次日 00:30 拆分为新组
        await f.dao.addVisit({
          url: urlA,
          title: 'A',
          visitedAt: day2Early,
          transition: 'link',
          sessionId: null
        })
        // 同天同 URL 不同 sessionId（含 '' 与 'sess-1'，与 null 均独立成组）
        await f.dao.addVisit({
          url: urlA,
          title: 'A',
          visitedAt: day1Early + 2000,
          transition: 'link',
          sessionId: ''
        })
        await f.dao.addVisit({
          url: urlA,
          title: 'A',
          visitedAt: day1Early + 3000,
          transition: 'link',
          sessionId: 'sess-1'
        })
        // 给 day1 + urlA + null 组再补一条访问，使其 count=2、lastAt=day1Late、lastId 最大并排最前
        await f.dao.addVisit({
          url: urlA,
          title: 'A',
          visitedAt: day1Late,
          transition: 'link',
          sessionId: null
        })

        const groups = await f.dao.listGroups({ search: '', actor: 'all', before: null, limit: 20 })
        expect(groups, f.label).toHaveLength(5)

        // 第一条必为刚新增访问的 day1 + urlA + null 组
        expect(groups[0], f.label).toMatchObject({
          url: urlA,
          day: '2026-05-10',
          sessionId: null,
          count: 2,
          lastAt: day1Late
        })
        // 严格按 lastId 降序
        for (let i = 1; i < groups.length; i++) {
          expect(groups[i - 1]!.lastId, f.label).toBeGreaterThan(groups[i]!.lastId)
        }
        // null 与 '' 与 'sess-1' 各自独立成组
        const day1UrlAGroups = groups.filter((g) => g.url === urlA && g.day === '2026-05-10')
        expect(day1UrlAGroups, f.label).toHaveLength(3)
        expect(new Set(day1UrlAGroups.map((g) => g.sessionId)), f.label).toEqual(
          new Set([null, '', 'sess-1'])
        )
        // 次日 00:30 独立在 2026-05-11
        expect(
          groups.find((g) => g.url === urlA && g.day === '2026-05-11'),
          f.label
        ).toMatchObject({
          sessionId: null,
          count: 1,
          lastAt: day2Early
        })
      }
    } finally {
      closeAll()
    }
  })

  it('BHS-06 listGroups 过滤与游标分页：actor / search（含 LIKE 转义）/ before 连续翻页不重不漏', async () => {
    const { fixtures, closeAll } = await createDaoFixtures()
    try {
      for (const f of fixtures) {
        const base = localMs(2026, 6, 1, 9, 0)
        const entries: Array<{ url: string; title: string; sessionId: string | null }> = [
          { url: 'https://p1.example/a', title: '50% off', sessionId: null },
          { url: 'https://p2.example/b', title: '500 items', sessionId: null },
          { url: 'https://p3.example/c', title: 'foo_bar doc', sessionId: 's1' },
          { url: 'https://p4.example/d', title: 'fooxbar doc', sessionId: 's2' },
          { url: 'https://p5.example/e', title: 'Fifth', sessionId: null },
          { url: 'https://p6.example/f', title: 'Sixth', sessionId: 's1' },
          { url: 'https://p7.example/g', title: 'Seventh', sessionId: null }
        ]
        for (let i = 0; i < entries.length; i++) {
          await f.dao.addVisit({
            ...entries[i]!,
            visitedAt: base + i * 1000,
            transition: 'link'
          })
        }

        // actor 过滤
        const users = await f.dao.listGroups({ search: '', actor: 'user', before: null, limit: 20 })
        expect(users, f.label).toHaveLength(4)
        expect(
          users.every((g) => g.sessionId === null),
          f.label
        ).toBe(true)

        const agents = await f.dao.listGroups({
          search: '',
          actor: 'agent',
          before: null,
          limit: 20
        })
        expect(agents, f.label).toHaveLength(3)
        expect(
          agents.every((g) => g.sessionId !== null),
          f.label
        ).toBe(true)

        // search 匹配 URL/title 并字面转义 % 与 _
        expect(
          (await f.dao.listGroups({ search: '50%', actor: 'all', before: null, limit: 20 })).map(
            (g) => g.url
          ),
          f.label
        ).toEqual(['https://p1.example/a'])
        expect(
          (
            await f.dao.listGroups({ search: 'foo_bar', actor: 'all', before: null, limit: 20 })
          ).map((g) => g.url),
          f.label
        ).toEqual(['https://p3.example/c'])
        expect(
          (
            await f.dao.listGroups({ search: 'p5.example', actor: 'all', before: null, limit: 20 })
          ).map((g) => g.url),
          f.label
        ).toEqual(['https://p5.example/e'])

        // before 游标连续翻页（每页 3 条：3 + 3 + 1 + 0）
        const collected: string[] = []
        const pageSizes: number[] = []
        let before: number | null = null
        for (;;) {
          const page = await f.dao.listGroups({ search: '', actor: 'all', before, limit: 3 })
          pageSizes.push(page.length)
          if (page.length === 0) break
          for (const g of page) collected.push(g.url)
          before = page[page.length - 1]!.lastId
        }
        expect(pageSizes, f.label).toEqual([3, 3, 1, 0])
        expect(collected, f.label).toEqual([
          'https://p7.example/g',
          'https://p6.example/f',
          'https://p5.example/e',
          'https://p4.example/d',
          'https://p3.example/c',
          'https://p2.example/b',
          'https://p1.example/a'
        ])
      }
    } finally {
      closeAll()
    }
  })

  it('BHS-07 removeGroup 删单组与统计重算：保留其他天/访问者，仅剩 Agent 时用户三计数归 0，删尽清孤儿 URL', async () => {
    const { fixtures, closeAll } = await createDaoFixtures()
    try {
      for (const f of fixtures) {
        const url = 'https://recompute.example/'
        const d1a = localMs(2026, 7, 1, 10, 0)
        const d1b = localMs(2026, 7, 1, 12, 0)
        const d2u = localMs(2026, 7, 2, 10, 0)
        const d2a = localMs(2026, 7, 2, 14, 0)

        await f.dao.addVisit({
          url,
          title: 'R',
          visitedAt: d1a,
          transition: 'typed',
          sessionId: null
        })
        await f.dao.addVisit({
          url,
          title: 'R',
          visitedAt: d1b,
          transition: 'link',
          sessionId: null
        })
        await f.dao.addVisit({
          url,
          title: 'R',
          visitedAt: d2u,
          transition: 'typed',
          sessionId: null
        })
        await f.dao.addVisit({
          url,
          title: 'R',
          visitedAt: d2a,
          transition: 'link',
          sessionId: 'sess-x'
        })

        const initialGroups = await f.dao.listGroups({
          search: '',
          actor: 'all',
          before: null,
          limit: 10
        })
        expect(initialGroups, f.label).toHaveLength(3)
        const urlId = initialGroups[0]!.urlId

        // 1. 删除 Day 2 用户组 → 保留 Day 1 用户组与 Day 2 Agent 组，重算用户统计
        await f.dao.removeGroup('2026-07-02', urlId, null)
        expect(await f.dao.candidates([], 10), f.label).toEqual([
          {
            url,
            title: 'R',
            favicon: '',
            visitCount: 2,
            typedCount: 1,
            lastVisitAt: d1b
          }
        ])
        expect(
          await f.dao.listGroups({ search: '', actor: 'all', before: null, limit: 10 }),
          f.label
        ).toHaveLength(2)

        // 2. 删除 Day 1 用户组 → 仅剩 Agent 访问，三计数归 0 且退出 candidates
        await f.dao.removeGroup('2026-07-01', urlId, null)
        expect(await f.dao.candidates([], 10), f.label).toEqual([])
        const remaining = await f.dao.listGroups({
          search: '',
          actor: 'all',
          before: null,
          limit: 10
        })
        expect(remaining, f.label).toHaveLength(1)
        expect(remaining[0]!.sessionId, f.label).toBe('sess-x')
        if (f.raw) {
          const stats = f.raw
            .prepare(
              'SELECT visitCount, typedCount, lastVisitAt FROM browser_history_urls WHERE id = ?'
            )
            .get(urlId) as { visitCount: number; typedCount: number; lastVisitAt: number }
          expect(stats).toEqual({ visitCount: 0, typedCount: 0, lastVisitAt: 0 })
        }

        // 3. 删除最后一条 Agent 访问 → 清理 browser_history_urls 孤儿行
        await f.dao.removeGroup('2026-07-02', urlId, 'sess-x')
        expect(
          await f.dao.listGroups({ search: '', actor: 'all', before: null, limit: 10 }),
          f.label
        ).toEqual([])
        if (f.raw) {
          const urlsLeft = f.raw
            .prepare('SELECT COUNT(*) AS c FROM browser_history_urls')
            .get() as { c: number }
          expect(urlsLeft.c).toBe(0)
        }
      }
    } finally {
      closeAll()
    }
  })

  it('BHS-08 removeUrl 与 clear：removeUrl 精准删除目标 URL 及全部 visits，未知 URL 静默；clear 清空两张表', async () => {
    const { fixtures, closeAll } = await createDaoFixtures()
    try {
      for (const f of fixtures) {
        const keepUrl = 'https://keep.example/'
        const dropUrl = 'https://drop.example/'
        await f.dao.addVisit({
          url: keepUrl,
          title: 'Keep',
          visitedAt: 1_000,
          transition: 'typed',
          sessionId: null
        })
        await f.dao.addVisit({
          url: dropUrl,
          title: 'Drop',
          visitedAt: 2_000,
          transition: 'typed',
          sessionId: null
        })
        await f.dao.addVisit({
          url: dropUrl,
          title: 'Drop',
          visitedAt: 3_000,
          transition: 'link',
          sessionId: 'sess-1'
        })

        // 未知 URL 静默无操作
        await expect(f.dao.removeUrl('https://unknown.example/')).resolves.toBeUndefined()

        // 删除目标 URL 不影响其他 URL
        await f.dao.removeUrl(dropUrl)
        expect(
          (await f.dao.candidates([], 10)).map((r) => r.url),
          f.label
        ).toEqual([keepUrl])
        expect(
          (await f.dao.listGroups({ search: '', actor: 'all', before: null, limit: 10 })).map(
            (g) => g.url
          ),
          f.label
        ).toEqual([keepUrl])

        // clear 清空两张表
        await f.dao.clear()
        expect(await f.dao.candidates([], 10), f.label).toEqual([])
        expect(
          await f.dao.listGroups({ search: '', actor: 'all', before: null, limit: 10 }),
          f.label
        ).toEqual([])
        if (f.raw) {
          expect(
            (f.raw.prepare('SELECT COUNT(*) AS c FROM browser_history_urls').get() as { c: number })
              .c
          ).toBe(0)
          expect(
            (
              f.raw.prepare('SELECT COUNT(*) AS c FROM browser_history_visits').get() as {
                c: number
              }
            ).c
          ).toBe(0)
        }
      }
    } finally {
      closeAll()
    }
  })

  it('BHS-09 pruneBefore(cutoff) 修剪：删除 < cutoff（保留 === cutoff）、重算统计、清孤儿 URL、无可删时幂等', async () => {
    const { fixtures, closeAll } = await createDaoFixtures()
    try {
      for (const f of fixtures) {
        const cutoff = localMs(2026, 8, 15, 0, 0)
        const orphanUrl = 'https://old-only.example/'
        const exactUrl = 'https://exact-cutoff.example/'
        const agentRemainUrl = 'https://agent-remain.example/'

        // 全部过期 → 成为孤儿 URL 应被清掉
        await f.dao.addVisit({
          url: orphanUrl,
          title: 'Old',
          visitedAt: cutoff - 1,
          transition: 'typed',
          sessionId: null
        })

        // 旧 typed + 恰好等于 cutoff 的 link → 保留 cutoff，重算 typedCount=0, visitCount=1, lastVisitAt=cutoff
        await f.dao.addVisit({
          url: exactUrl,
          title: 'Exact',
          visitedAt: cutoff - 10_000,
          transition: 'typed',
          sessionId: null
        })
        await f.dao.addVisit({
          url: exactUrl,
          title: 'Exact',
          visitedAt: cutoff,
          transition: 'link',
          sessionId: null
        })

        // 旧用户访问 + 新 Agent 访问 → 仅剩 Agent，用户统计归 0 且退出 candidates
        await f.dao.addVisit({
          url: agentRemainUrl,
          title: 'AgentRemain',
          visitedAt: cutoff - 5_000,
          transition: 'typed',
          sessionId: null
        })
        await f.dao.addVisit({
          url: agentRemainUrl,
          title: 'AgentRemain',
          visitedAt: cutoff + 5_000,
          transition: 'link',
          sessionId: 'sess-keep'
        })

        // 无可删记录时幂等无副作用
        await f.dao.pruneBefore(cutoff - 100_000)
        expect(await f.dao.candidates([], 10), f.label).toHaveLength(3)

        // 执行真正修剪
        await f.dao.pruneBefore(cutoff)

        expect(await f.dao.candidates([], 10), f.label).toEqual([
          {
            url: exactUrl,
            title: 'Exact',
            favicon: '',
            visitCount: 1,
            typedCount: 0,
            lastVisitAt: cutoff
          }
        ])

        const groups = await f.dao.listGroups({ search: '', actor: 'all', before: null, limit: 10 })
        expect(groups.map((g) => g.url).sort(), f.label).toEqual([agentRemainUrl, exactUrl])

        if (f.raw) {
          const urls = (
            f.raw.prepare('SELECT url FROM browser_history_urls ORDER BY url').all() as Array<{
              url: string
            }>
          ).map((r) => r.url)
          expect(urls).toEqual([agentRemainUrl, exactUrl])
        }
      }
    } finally {
      closeAll()
    }
  })

  it('BHS-10 边界与 v44 基线校验：candidates([], 0) 与空库 listGroups 返回 []，表与索引完整', async () => {
    const { fixtures, closeAll } = await createDaoFixtures()
    try {
      for (const f of fixtures) {
        expect(
          await f.dao.listGroups({ search: '', actor: 'all', before: null, limit: 10 }),
          f.label
        ).toEqual([])

        await f.dao.addVisit({
          url: 'https://edge.example/',
          title: 'Edge',
          visitedAt: 1_000,
          transition: 'link',
          sessionId: null
        })
        expect(await f.dao.candidates([], 0), f.label).toEqual([])

        if (f.raw) {
          const urlCols = (
            f.raw.prepare('PRAGMA table_info(browser_history_urls)').all() as Array<{
              name: string
            }>
          ).map((c) => c.name)
          expect(urlCols).toEqual([
            'id',
            'url',
            'title',
            'favicon',
            'visitCount',
            'typedCount',
            'lastVisitAt'
          ])

          const visitCols = (
            f.raw.prepare('PRAGMA table_info(browser_history_visits)').all() as Array<{
              name: string
            }>
          ).map((c) => c.name)
          expect(visitCols).toEqual(['id', 'urlId', 'visitedAt', 'transition', 'sessionId'])

          const indexes = (
            f.raw.prepare('PRAGMA index_list(browser_history_visits)').all() as Array<{
              name: string
            }>
          ).map((i) => i.name)
          expect(indexes).toContain('idx_browser_history_visits_urlId')
          expect(indexes).toContain('idx_browser_history_visits_visitedAt')
        }
      }
    } finally {
      closeAll()
    }
  })
})
