/**
 * 跨端共享历史服务单测（BHSvc-01..BHSvc-10）：
 *   - BHSvc-01：常规提交、URL 规范化剥离凭据、标题裁剪与不可记 URL 跳过
 *   - BHSvc-02：刷新与页内导航去重（普通锚点 vs hash 路由 vs 非同文档 vs about:blank 复位）
 *   - BHSvc-03：用户待提交 typed/generated 转移、一次性消费、不可记不消耗、TTL 60000ms 边界与清除
 *   - BHSvc-04：Tab 操作者追踪（默认用户 / noteAgent / 切换会话 / noteUser / forgetTab）
 *   - BHSvc-05：标题与图标更新、长度边界（1024 / 16384）、lastCommitted 与 lastRecorded 分离
 *   - BHSvc-06：90 天按天节流清理、首次触发入口（noteCommit / suggest / list）与出错隔离重试
 *   - BHSvc-07：suggest 契约（空输入短路、前 6 词、candidates(400)、rankHistory 与 limit、排除 Agent）
 *   - BHSvc-08：list 聚合翻页（limit+1、key、Agent 附带 sessionTitle、参数夹紧与容错）
 *   - BHSvc-09：removeItems（含 sessionId 带 `|` 与非法输入跳过）/ removeUrl / clear
 *   - BHSvc-10：错误降级与真实 InMemoryBrowserHistoryDao 全链路闭环
 */
import { InMemoryBrowserHistoryDao } from '@shuvix/app-storage'
import { HISTORY_RETENTION_MS, type HistoryUrlRecord } from '@shuvix/chat-protocol/browserHistory'
import { describe, expect, it, vi } from 'vitest'
import {
  BrowserHistoryService,
  type BrowserHistoryGroupRowPort,
  type BrowserHistoryStorePort
} from '../historyService'

interface MockStoreBundle {
  store: BrowserHistoryStorePort
  addVisit: ReturnType<typeof vi.fn>
  setTitle: ReturnType<typeof vi.fn>
  setFavicon: ReturnType<typeof vi.fn>
  candidates: ReturnType<typeof vi.fn>
  listGroups: ReturnType<typeof vi.fn>
  removeGroup: ReturnType<typeof vi.fn>
  removeUrl: ReturnType<typeof vi.fn>
  clear: ReturnType<typeof vi.fn>
  pruneBefore: ReturnType<typeof vi.fn>
}

function createMockStore(): MockStoreBundle {
  const addVisit = vi.fn(async () => undefined)
  const setTitle = vi.fn(async () => undefined)
  const setFavicon = vi.fn(async () => undefined)
  const candidates = vi.fn(async (): Promise<HistoryUrlRecord[]> => [])
  const listGroups = vi.fn(async (): Promise<BrowserHistoryGroupRowPort[]> => [])
  const removeGroup = vi.fn(async () => undefined)
  const removeUrl = vi.fn(async () => undefined)
  const clear = vi.fn(async () => undefined)
  const pruneBefore = vi.fn(async () => undefined)

  return {
    store: {
      addVisit,
      setTitle,
      setFavicon,
      candidates,
      listGroups,
      removeGroup,
      removeUrl,
      clear,
      pruneBefore
    },
    addVisit,
    setTitle,
    setFavicon,
    candidates,
    listGroups,
    removeGroup,
    removeUrl,
    clear,
    pruneBefore
  }
}

const DAY_MS = 24 * 60 * 60 * 1000
const BASE_NOW = new Date(2026, 8, 20, 12, 0, 0).getTime()

describe('BrowserHistoryService（BHSvc-01..BHSvc-10）', () => {
  it('BHSvc-01 常规提交剥离凭据、裁剪标题至 1024；不可记 URL 不写库且不触发修剪', async () => {
    const m = createMockStore()
    const svc = new BrowserHistoryService({ store: m.store, now: () => BASE_NOW })

    // 不可记 URL 一律跳过且不触发 pruneBefore
    for (const bad of [
      'about:blank',
      'data:text/html,<h1>hi</h1>',
      'blob:https://example.com/123',
      'shuvix://settings/browser',
      'javascript:alert(1)'
    ]) {
      await svc.noteCommit('t1', bad, { title: 'Ignored' })
    }
    expect(m.addVisit).not.toHaveBeenCalled()
    expect(m.pruneBefore).not.toHaveBeenCalled()

    // 剥离 user:pass@ 与 user@，标题 trim + slice(0, 1024)
    const longTitle = `  ${'A'.repeat(1100)}  `
    await svc.noteCommit('t1', 'https://alice:secret@example.com/path?q=1', { title: longTitle })
    expect(m.addVisit).toHaveBeenNthCalledWith(1, {
      url: 'https://example.com/path?q=1',
      title: 'A'.repeat(1024),
      visitedAt: BASE_NOW,
      transition: 'link',
      sessionId: null
    })

    await svc.noteCommit('t1', 'https://bob@example.com/other', { title: '  Clean  ' })
    expect(m.addVisit).toHaveBeenNthCalledWith(2, {
      url: 'https://example.com/other',
      title: 'Clean',
      visitedAt: BASE_NOW,
      transition: 'link',
      sessionId: null
    })
  })

  it('BHSvc-02 刷新与页内导航去重：同 tab 同 URL 不记、异 tab 照记、普通锚点不记、hash 路由与 path/query 变更照记、about:blank 后算新访问', async () => {
    const m = createMockStore()
    const svc = new BrowserHistoryService({ store: m.store, now: () => BASE_NOW })

    await svc.noteCommit('t1', 'https://docs.example/page')
    // 同 tab 同 URL 刷新 → 不记
    await svc.noteCommit('t1', 'https://docs.example/page')
    expect(m.addVisit).toHaveBeenCalledTimes(1)

    // 异 tab 同 URL → 照记
    await svc.noteCommit('t2', 'https://docs.example/page')
    expect(m.addVisit).toHaveBeenCalledTimes(2)

    // sameDocument 仅改普通锚点 → 不记
    await svc.noteCommit('t1', 'https://docs.example/page#install', { sameDocument: true })
    expect(m.addVisit).toHaveBeenCalledTimes(2)

    // sameDocument hash 路由（#/... 与 #!/...）→ 照记
    await svc.noteCommit('t1', 'https://docs.example/page#/section/1', { sameDocument: true })
    await svc.noteCommit('t1', 'https://docs.example/page#!/section/2', { sameDocument: true })
    expect(m.addVisit).toHaveBeenCalledTimes(4)

    // sameDocument path / query 变更 → 照记
    await svc.noteCommit('t1', 'https://docs.example/page2#!/section/2', { sameDocument: true })
    await svc.noteCommit('t1', 'https://docs.example/page2?tab=2#!/section/2', {
      sameDocument: true
    })
    expect(m.addVisit).toHaveBeenCalledTimes(6)

    // 非同文档带普通锚点导航 → 照记
    await svc.noteCommit('t1', 'https://docs.example/page2?tab=2#top', { sameDocument: false })
    expect(m.addVisit).toHaveBeenCalledTimes(7)

    // 中间插入 about:blank 后重访原 URL → 算新访问
    await svc.noteCommit('t1', 'about:blank')
    await svc.noteCommit('t1', 'https://docs.example/page2?tab=2#top')
    expect(m.addVisit).toHaveBeenCalledTimes(8)
  })

  it('BHSvc-03 用户待提交 typed/generated 转移：覆盖 Agent、允许同 URL/锚点重记、仅消费一次、不可记不消耗、TTL 60000ms 边界与清除', async () => {
    const m = createMockStore()
    let now = BASE_NOW
    const svc = new BrowserHistoryService({ store: m.store, now: () => now })

    // Agent 占着 tab，用户发起 typed → 归属用户且允许同 URL 重记
    svc.noteAgent('t1', 'sess-agent')
    await svc.noteCommit('t1', 'https://site.example/a')
    expect(m.addVisit).toHaveBeenLastCalledWith(
      expect.objectContaining({ url: 'https://site.example/a', sessionId: 'sess-agent' })
    )

    svc.noteUserNavigation('t1', 'typed', now)
    // 中间不可记提交不消耗挂起转移
    await svc.noteCommit('t1', 'about:blank', {}, now + 100)
    await svc.noteCommit('t1', 'https://site.example/a', {}, now + 200)
    expect(m.addVisit).toHaveBeenLastCalledWith(
      expect.objectContaining({
        url: 'https://site.example/a',
        transition: 'typed',
        sessionId: null
      })
    )

    // 仅消费一次：紧接着同 URL 提交不再记
    const countAfterTyped = m.addVisit.mock.calls.length
    await svc.noteCommit('t1', 'https://site.example/a', {}, now + 300)
    expect(m.addVisit).toHaveBeenCalledTimes(countAfterTyped)

    // generated 转移也允许同文档普通锚点重记
    svc.noteUserNavigation('t1', 'generated', now + 1000)
    await svc.noteCommit('t1', 'https://site.example/a#anchor', { sameDocument: true }, now + 1500)
    expect(m.addVisit).toHaveBeenLastCalledWith(
      expect.objectContaining({
        url: 'https://site.example/a#anchor',
        transition: 'generated',
        sessionId: null
      })
    )

    // TTL 边界：恰好 60000ms 有效
    now += 10_000
    svc.noteUserNavigation('t1', 'typed', now)
    await svc.noteCommit('t1', 'https://site.example/ttl-ok', {}, now + 60_000)
    expect(m.addVisit).toHaveBeenLastCalledWith(
      expect.objectContaining({ url: 'https://site.example/ttl-ok', transition: 'typed' })
    )

    // TTL 边界：60001ms 失效，退化为 link
    now += 70_000
    svc.noteUserNavigation('t1', 'typed', now)
    await svc.noteCommit('t1', 'https://site.example/ttl-expired', {}, now + 60_001)
    expect(m.addVisit).toHaveBeenLastCalledWith(
      expect.objectContaining({ url: 'https://site.example/ttl-expired', transition: 'link' })
    )

    // noteFailed 清除挂起转移
    now += 70_000
    svc.noteUserNavigation('t1', 'typed', now)
    svc.noteFailed('t1')
    await svc.noteCommit('t1', 'https://site.example/after-fail', {}, now + 100)
    expect(m.addVisit).toHaveBeenLastCalledWith(
      expect.objectContaining({ url: 'https://site.example/after-fail', transition: 'link' })
    )

    // noteUserNavigation(tab, 'link') 清除先前挂起的 typed 转移
    svc.noteUserNavigation('t1', 'typed', now + 200)
    svc.noteUserNavigation('t1', 'link', now + 300)
    await svc.noteCommit('t1', 'https://site.example/after-link-clear', {}, now + 400)
    expect(m.addVisit).toHaveBeenLastCalledWith(
      expect.objectContaining({ url: 'https://site.example/after-link-clear', transition: 'link' })
    )
  })

  it('BHSvc-04 Tab 操作者追踪与清理：未登记默认用户、noteAgent/切换会话/noteUser/forgetTab', async () => {
    const m = createMockStore()
    const svc = new BrowserHistoryService({ store: m.store, now: () => BASE_NOW })

    // 未登记 tab 默认用户
    await svc.noteCommit('t1', 'https://a.example/1')
    expect(m.addVisit).toHaveBeenLastCalledWith(expect.objectContaining({ sessionId: null }))

    // 登记 Agent 并切换会话
    svc.noteAgent('t1', 'sess-1')
    await svc.noteCommit('t1', 'https://a.example/2')
    expect(m.addVisit).toHaveBeenLastCalledWith(expect.objectContaining({ sessionId: 'sess-1' }))

    svc.noteAgent('t1', 'sess-2')
    await svc.noteCommit('t1', 'https://a.example/3')
    expect(m.addVisit).toHaveBeenLastCalledWith(expect.objectContaining({ sessionId: 'sess-2' }))

    // 切回用户
    svc.noteUser('t1')
    await svc.noteCommit('t1', 'https://a.example/4')
    expect(m.addVisit).toHaveBeenLastCalledWith(expect.objectContaining({ sessionId: null }))

    // forgetTab 清空 actor / pendingTransition / lastCommitted / lastRecorded
    svc.noteAgent('t1', 'sess-3')
    svc.noteUserNavigation('t1', 'typed', BASE_NOW)
    svc.forgetTab('t1')

    await svc.noteTitle('t1', 'Should Not Write')
    expect(m.setTitle).not.toHaveBeenCalled()

    // 同一 URL https://a.example/4 可重新记录，且以普通用户 link 写入（pending 与 actor 均已清空）
    await svc.noteCommit('t1', 'https://a.example/4')
    expect(m.addVisit).toHaveBeenLastCalledWith(
      expect.objectContaining({
        url: 'https://a.example/4',
        transition: 'link',
        sessionId: null
      })
    )
  })

  it('BHSvc-05 标题与图标更新：trim/1024、favicon 16384 边界、lastCommitted 与 lastRecorded 分离、无记录或 about:blank 后不写', async () => {
    const m = createMockStore()
    const svc = new BrowserHistoryService({ store: m.store, now: () => BASE_NOW })

    // 无记录时不写
    await svc.noteTitle('t1', 'Before Commit')
    await svc.noteFavicon('t1', 'https://a.example/fav.ico')
    expect(m.setTitle).not.toHaveBeenCalled()
    expect(m.setFavicon).not.toHaveBeenCalled()

    // 提交后 sameDocument 普通锚点仅推进 lastCommitted，不推进 lastRecorded
    await svc.noteCommit('t1', 'https://a.example/doc')
    await svc.noteCommit('t1', 'https://a.example/doc#part-2', { sameDocument: true })

    // 空白标题跳过
    await svc.noteTitle('t1', '   \t\n  ')
    expect(m.setTitle).not.toHaveBeenCalled()

    // 标题写至 lastRecorded（不含 #part-2）并裁剪 1024
    await svc.noteTitle('t1', `  ${'T'.repeat(1200)}  `)
    expect(m.setTitle).toHaveBeenCalledWith('https://a.example/doc', 'T'.repeat(1024))

    // favicon 边界：16384 写入，16385 / 空 / undefined 跳过
    const exactFavicon = 'f'.repeat(16 * 1024)
    await svc.noteFavicon('t1', exactFavicon)
    expect(m.setFavicon).toHaveBeenCalledTimes(1)
    expect(m.setFavicon).toHaveBeenCalledWith('https://a.example/doc', exactFavicon)

    await svc.noteFavicon('t1', 'f'.repeat(16 * 1024 + 1))
    await svc.noteFavicon('t1', '')
    await svc.noteFavicon('t1', undefined)
    expect(m.setFavicon).toHaveBeenCalledTimes(1)

    // about:blank 清空 lastRecorded 后不写
    await svc.noteCommit('t1', 'about:blank')
    await svc.noteTitle('t1', 'After Blank')
    await svc.noteFavicon('t1', 'https://a.example/fav.ico')
    expect(m.setTitle).toHaveBeenCalledTimes(1)
    expect(m.setFavicon).toHaveBeenCalledTimes(1)
  })

  it('BHSvc-06 90 天按天节流清理与容错：三入口首次触发、24h 节流边界、pruneBefore 抛错不中断且下次重试', async () => {
    // 1. noteCommit 入口 + 24h 节流边界
    const m1 = createMockStore()
    let t = BASE_NOW
    const svc1 = new BrowserHistoryService({ store: m1.store, now: () => t })
    await svc1.noteCommit('t1', 'https://p.example/1')
    expect(m1.pruneBefore).toHaveBeenCalledTimes(1)
    expect(m1.pruneBefore).toHaveBeenCalledWith(t - HISTORY_RETENTION_MS)

    // 24h - 1ms 内不重复修剪
    t += DAY_MS - 1
    await svc1.noteCommit('t1', 'https://p.example/2')
    expect(m1.pruneBefore).toHaveBeenCalledTimes(1)

    // 满 24h 再次修剪
    t += 1
    await svc1.noteCommit('t1', 'https://p.example/3')
    expect(m1.pruneBefore).toHaveBeenCalledTimes(2)
    expect(m1.pruneBefore).toHaveBeenLastCalledWith(t - HISTORY_RETENTION_MS)

    // 2. suggest 入口首次触发 + pruneBefore 抛错不中断且不锁 24h，下次可重试
    const m2 = createMockStore()
    const onWarn2 = vi.fn()
    m2.pruneBefore.mockRejectedValueOnce(new Error('disk busy'))
    m2.candidates.mockResolvedValue([
      {
        url: 'https://ok.example/',
        title: 'OK',
        favicon: '',
        visitCount: 2,
        typedCount: 1,
        lastVisitAt: BASE_NOW
      }
    ])
    const svc2 = new BrowserHistoryService({
      store: m2.store,
      onWarn: onWarn2,
      now: () => BASE_NOW
    })
    const res1 = await svc2.suggest('ok')
    expect(res1).toHaveLength(1)
    expect(onWarn2).toHaveBeenCalledWith('pruning browsing history failed', expect.any(Error))
    expect(m2.pruneBefore).toHaveBeenCalledTimes(1)

    // 下次立即调用仍会重试 pruneBefore（失败后未更新 lastPruneAt）
    const res2 = await svc2.suggest('ok', 12, BASE_NOW + 1_000)
    expect(res2).toHaveLength(1)
    expect(m2.pruneBefore).toHaveBeenCalledTimes(2)

    // 3. list 入口首次触发 + pruneBefore 抛错不中断
    const m3 = createMockStore()
    const onWarn3 = vi.fn()
    m3.pruneBefore.mockRejectedValueOnce(new Error('locked'))
    m3.listGroups.mockResolvedValue([])
    const svc3 = new BrowserHistoryService({
      store: m3.store,
      onWarn: onWarn3,
      now: () => BASE_NOW
    })
    expect(await svc3.list({})).toEqual({ items: [], next: null })
    expect(onWarn3).toHaveBeenCalledWith('pruning browsing history failed', expect.any(Error))
    expect(m3.pruneBefore).toHaveBeenCalledTimes(1)
    await svc3.list({}, BASE_NOW + 500)
    expect(m3.pruneBefore).toHaveBeenCalledTimes(2)
  })

  it('BHSvc-07 suggest 契约：空/空白短路不碰 store、取前 6 小写词、candidates(400)、rankHistory 排序截断、排除 visitCount===0', async () => {
    const m = createMockStore()
    const svc = new BrowserHistoryService({ store: m.store, now: () => BASE_NOW })

    expect(await svc.suggest('')).toEqual([])
    expect(await svc.suggest('   \t\n ')).toEqual([])
    expect(m.candidates).not.toHaveBeenCalled()
    expect(m.pruneBefore).not.toHaveBeenCalled()

    // 返回 15 条候选（含 1 条 visitCount === 0 的纯 Agent 行）
    const rows: HistoryUrlRecord[] = [
      {
        url: 'https://agent-zero.example/one/two/three/four/five/six/seven/eight',
        title: 'One Two Three Four Five Six Seven Eight',
        favicon: '',
        visitCount: 0,
        typedCount: 0,
        lastVisitAt: BASE_NOW
      },
      ...Array.from({ length: 14 }, (_, i) => ({
        url: `https://sub${i}.example/one/two/three/four/five/six/seven/eight`,
        title: `One Two Three Four Five Six Seven Eight #${i}`,
        favicon: '',
        visitCount: i + 1,
        typedCount: i === 13 ? 5 : 0,
        lastVisitAt: BASE_NOW - i * 1000
      }))
    ]
    m.candidates.mockResolvedValue(rows)

    const result = await svc.suggest('  ONE   Two  THREE four FIVE six SEVEN eight  ')
    expect(m.candidates).toHaveBeenCalledWith(['one', 'two', 'three', 'four', 'five', 'six'], 400)
    // 默认截断 12 条，排除 visitCount === 0，高分排最前
    expect(result).toHaveLength(12)
    expect(result.every((r) => r.visitCount > 0)).toBe(true)
    expect(result[0]!.url).toBe('https://sub13.example/one/two/three/four/five/six/seven/eight')

    // 自定义 limit=3
    const top3 = await svc.suggest('one two three four five six', 3)
    expect(top3).toHaveLength(3)
  })

  it('BHSvc-08 list 聚合查询与翻页：limit+1 算 next、key、仅 Agent 附 sessionId/sessionTitle、参数夹紧与容错', async () => {
    const m = createMockStore()
    const svc = new BrowserHistoryService({
      store: m.store,
      sessionTitleOf: (sid) => (sid === 'sess-1' ? 'Research' : undefined),
      now: () => BASE_NOW
    })

    m.listGroups.mockResolvedValueOnce([
      {
        urlId: 10,
        url: 'https://user.example/',
        title: 'User',
        favicon: 'ico-u',
        sessionId: null,
        day: '2026-09-20',
        lastAt: BASE_NOW,
        lastId: 100,
        count: 3
      },
      {
        urlId: 11,
        url: 'https://agent.example/',
        title: 'Agent Known',
        favicon: '',
        sessionId: 'sess-1',
        day: '2026-09-20',
        lastAt: BASE_NOW - 100,
        lastId: 99,
        count: 1
      },
      {
        urlId: 12,
        url: 'https://agent2.example/',
        title: 'Agent Unknown',
        favicon: '',
        sessionId: 'sess-deleted',
        day: '2026-09-20',
        lastAt: BASE_NOW - 200,
        lastId: 98,
        count: 2
      }
    ])

    const page = await svc.list({
      search: '  query  ',
      actor: 'bogus' as never,
      cursor: Number.NaN,
      limit: 2
    })
    expect(m.listGroups).toHaveBeenLastCalledWith({
      search: 'query',
      actor: 'all',
      before: null,
      limit: 3
    })
    expect(page.next).toBe(99)
    expect(page.items).toEqual([
      {
        key: '2026-09-20|10|',
        day: '2026-09-20',
        url: 'https://user.example/',
        title: 'User',
        favicon: 'ico-u',
        lastAt: BASE_NOW,
        count: 3
      },
      {
        key: '2026-09-20|11|sess-1',
        day: '2026-09-20',
        url: 'https://agent.example/',
        title: 'Agent Known',
        favicon: '',
        lastAt: BASE_NOW - 100,
        count: 1,
        sessionId: 'sess-1',
        sessionTitle: 'Research'
      }
    ])
    expect('sessionId' in page.items[0]!).toBe(false)
    expect('sessionTitle' in page.items[0]!).toBe(false)

    // 查不到标题的 Agent 行 sessionTitle 为空串，且不足 limit+1 时 next 为 null
    m.listGroups.mockResolvedValueOnce([
      {
        urlId: 12,
        url: 'https://agent2.example/',
        title: 'Agent Unknown',
        favicon: '',
        sessionId: 'sess-deleted',
        day: '2026-09-20',
        lastAt: BASE_NOW - 200,
        lastId: 98,
        count: 2
      }
    ])
    const page2 = await svc.list({ actor: 'agent', cursor: 99, limit: 2 })
    expect(m.listGroups).toHaveBeenLastCalledWith({
      search: '',
      actor: 'agent',
      before: 99,
      limit: 3
    })
    expect(page2.next).toBeNull()
    expect(page2.items[0]).toMatchObject({ sessionId: 'sess-deleted', sessionTitle: '' })

    // limit 夹紧 [1, 500] 与缺省 100、Infinity cursor 归 null
    m.listGroups.mockResolvedValue([])
    await svc.list({ limit: 0, cursor: Infinity })
    expect(m.listGroups).toHaveBeenLastCalledWith(
      expect.objectContaining({ limit: 2, before: null })
    )
    await svc.list({ limit: 9999 })
    expect(m.listGroups).toHaveBeenLastCalledWith(expect.objectContaining({ limit: 501 }))
    await svc.list({})
    expect(m.listGroups).toHaveBeenLastCalledWith(expect.objectContaining({ limit: 101 }))
  })

  it('BHSvc-09 removeItems（含 sessionId 含 "|" 与非法输入跳过）/ removeUrl / clear', async () => {
    const m = createMockStore()
    const svc = new BrowserHistoryService({ store: m.store, now: () => BASE_NOW })

    await svc.removeItems('not-an-array')
    expect(m.removeGroup).not.toHaveBeenCalled()

    await svc.removeItems([
      '2026-09-20|42|',
      '2026-09-20|7|sess|with|pipes',
      'invalid-format',
      '2026-9-20|1|bad-date',
      '2026-09-20|abc|non-numeric',
      123,
      null
    ])
    expect(m.removeGroup).toHaveBeenCalledTimes(2)
    expect(m.removeGroup).toHaveBeenNthCalledWith(1, '2026-09-20', 42, null)
    expect(m.removeGroup).toHaveBeenNthCalledWith(2, '2026-09-20', 7, 'sess|with|pipes')

    await svc.removeUrl('https://drop.example/')
    expect(m.removeUrl).toHaveBeenCalledWith('https://drop.example/')

    await svc.clear()
    expect(m.clear).toHaveBeenCalledTimes(1)
  })

  it('BHSvc-10 错误降级与真实 InMemoryBrowserHistoryDao 闭环验证', async () => {
    // 1. 写操作抛错降级并记录 onWarn
    const m = createMockStore()
    const onWarn = vi.fn()
    m.addVisit.mockRejectedValueOnce(new Error('add fail'))
    m.setTitle.mockRejectedValueOnce(new Error('title fail'))
    m.setFavicon.mockRejectedValueOnce(new Error('fav fail'))
    const failingSvc = new BrowserHistoryService({ store: m.store, onWarn, now: () => BASE_NOW })

    await expect(failingSvc.noteCommit('t1', 'https://err.example/')).resolves.toBeUndefined()
    await expect(failingSvc.noteTitle('t1', 'Title')).resolves.toBeUndefined()
    await expect(failingSvc.noteFavicon('t1', 'https://err.example/ico')).resolves.toBeUndefined()
    expect(onWarn).toHaveBeenCalledTimes(3)

    // 2. 真实 InMemoryBrowserHistoryDao 完整闭环
    const dao = new InMemoryBrowserHistoryDao()
    const svc = new BrowserHistoryService({
      store: dao,
      sessionTitleOf: (sid) => (sid === 's-bot' ? 'Bot Session' : undefined),
      now: () => BASE_NOW
    })

    svc.noteUserNavigation('tab-u', 'typed', BASE_NOW)
    await svc.noteCommit('tab-u', 'https://shuvix.dev/docs', { title: 'ShuviX Docs' }, BASE_NOW)
    await svc.noteTitle('tab-u', 'ShuviX Documentation')
    await svc.noteFavicon('tab-u', 'https://shuvix.dev/favicon.ico')

    svc.noteAgent('tab-a', 's-bot')
    await svc.noteCommit(
      'tab-a',
      'https://agent-secret.dev/internal',
      { title: 'Agent Internal' },
      BASE_NOW + 1000
    )

    // 地址栏建议仅含用户访问，不含 Agent 访问
    const suggestions = await svc.suggest('shuvix', 12, BASE_NOW + 2000)
    expect(suggestions).toHaveLength(1)
    expect(suggestions[0]).toMatchObject({
      url: 'https://shuvix.dev/docs',
      title: 'ShuviX Documentation',
      favicon: 'https://shuvix.dev/favicon.ico',
      visitCount: 1,
      typedCount: 1
    })
    expect(await svc.suggest('agent-secret', 12, BASE_NOW + 2000)).toEqual([])

    // 列表含用户与 Agent 两条，Agent 附带 sessionTitle
    const listed = await svc.list({ actor: 'all' }, BASE_NOW + 2000)
    expect(listed.items).toHaveLength(2)
    expect(listed.items[0]).toMatchObject({
      url: 'https://agent-secret.dev/internal',
      sessionId: 's-bot',
      sessionTitle: 'Bot Session'
    })

    // 按 key 删除用户项后仅剩 Agent 项
    await svc.removeItems([listed.items[1]!.key])
    expect(await svc.suggest('shuvix', 12, BASE_NOW + 3000)).toEqual([])
    expect((await svc.list({}, BASE_NOW + 3000)).items).toHaveLength(1)

    await svc.clear()
    expect((await svc.list({}, BASE_NOW + 4000)).items).toEqual([])
  })
})
