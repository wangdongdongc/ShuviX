/**
 * 跨端共享浏览器搜索编排器单测（BS-01..BS-06, BS-08..BS-10）：
 *   - BS-01：正常搜索闭环（createTab 含 preferDesktopUserAgent/noteAgentUse/600ms 稳定/解包+/goto 跟踪/去重/finally 关 tab）
 *   - BS-02：thin 结果 4000ms 稳定、isLoading/内容变化重置计时、0 结果且 textLength<200 等到 20000ms 超时
 *   - BS-03：选择器无结果降级读取 SEARCH_PAGE_TEXT_SCRIPT（resultCount: 0）；正文为空抛错并关 tab
 *   - BS-04：limit 夹紧 [1, 10]、opts.followRedirect 覆盖 host.followRedirect、非 http(s)//goto/抛错/4s 预算停止后续跟踪
 *   - BS-05：并发上限 SEARCH_CONCURRENCY=2；host.closeTab 抛错时不泄漏槽位、后续不死锁
 *   - BS-06：人机验证状态机全链路（留页/同引擎短路/异引擎不阻断/过验同域自动关旧页/切异域不清用户页/手动关闭恢复/双路并发只留一页）
 *   - BS-08：AbortSignal 全阶段中止（预中止/排队中止/轮询中止）
 *   - BS-09：evalScript 返回 { alive: false } 立即抛错释放槽位；单次挂起超 3000ms 视为本轮无结果继续轮询
 *   - BS-10：4 家搜索引擎后台搜索均向 host.createTab 传递 preferDesktopUserAgent: true
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  createBrowserSearchRunner,
  SearchNeedsHumanCheck,
  type BrowserSearchHost
} from '../browserSearch'
import {
  SEARCH_PAGE_SCRIPT,
  SEARCH_PAGE_TEXT_SCRIPT,
  type SearchPageState,
  type SearchResult
} from '../searchResults'

function makeResults(count: number, prefix = 'https://example.com/r'): SearchResult[] {
  return Array.from({ length: count }, (_, i) => ({
    title: `Result ${i + 1}`,
    url: `${prefix}${i + 1}`,
    snippet: `Snippet ${i + 1}`
  }))
}

function makeState(over: Partial<SearchPageState> = {}): SearchPageState {
  return {
    url: 'https://www.google.com/search?q=test',
    title: 'test - Google Search',
    textLength: 500,
    head: 'Results for test',
    results: makeResults(3),
    ...over
  }
}

interface FakeHostBundle {
  host: BrowserSearchHost
  createTab: ReturnType<typeof vi.fn>
  closeTab: ReturnType<typeof vi.fn>
  evalScript: ReturnType<typeof vi.fn>
  isLoading: ReturnType<typeof vi.fn>
  getUrl: ReturnType<typeof vi.fn>
  noteAgentUse: ReturnType<typeof vi.fn>
  followRedirect: ReturnType<typeof vi.fn>
  onInfo: ReturnType<typeof vi.fn>
}

function createFakeHost(): FakeHostBundle {
  let seq = 0
  const urls = new Map<string, string>()

  const createTab = vi.fn(async (url: string) => {
    const id = `tab-${++seq}`
    urls.set(id, url)
    return id
  })
  const closeTab = vi.fn(async (tabId: string) => {
    urls.delete(tabId)
  })
  const evalScript = vi.fn(async (_tabId: string, _code: string) => ({
    alive: true as const,
    value: makeState() as unknown
  }))
  const isLoading = vi.fn(async () => false)
  const getUrl = vi.fn(async (tabId: string) => urls.get(tabId))
  const noteAgentUse = vi.fn()
  const followRedirect = vi.fn(async (_url: string): Promise<string | undefined> => undefined)
  const onInfo = vi.fn()

  const host: BrowserSearchHost = {
    createTab,
    closeTab,
    evalScript: evalScript as BrowserSearchHost['evalScript'],
    isLoading,
    getUrl,
    noteAgentUse,
    followRedirect,
    onInfo
  }

  return {
    host,
    createTab,
    closeTab,
    evalScript,
    isLoading,
    getUrl,
    noteAgentUse,
    followRedirect,
    onInfo
  }
}

beforeEach(() => {
  vi.useFakeTimers()
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('createBrowserSearchRunner · 搜索编排闭环（BS-01..04）', () => {
  it('BS-01 正常闭环：createTab/noteAgentUse/稳定 600ms/解包 + /goto 跟踪 + 去重/finally 关 tab', async () => {
    const h = createFakeHost()
    const rawResults: SearchResult[] = [
      {
        title: 'Wrapped Google',
        url: 'https://www.google.com/url?q=https%3A%2F%2Ftarget.example%2Fa',
        snippet: 'First'
      },
      {
        title: 'Opaque Goto',
        url: 'https://www.google.com/goto?url=opaque-token-1',
        snippet: 'Second'
      },
      {
        title: 'Duplicate Of Goto',
        url: 'https://target.example/b',
        snippet: 'Third (duplicate after followRedirect)'
      }
    ]
    h.evalScript.mockImplementation(async (_tabId, code) => {
      if (code === SEARCH_PAGE_SCRIPT) {
        return { alive: true as const, value: makeState({ results: rawResults }) }
      }
      return { alive: true as const, value: '' }
    })
    h.followRedirect.mockResolvedValueOnce('https://target.example/b')

    const runner = createBrowserSearchRunner(h.host)
    const promise = runner.run({
      query: 'shuvix browser',
      engine: 'google',
      limit: 5,
      sessionId: 'sess-1'
    })

    // 300ms 第一次取到状态（设 stableSince）；600ms 差 300ms；900ms 满 600ms 稳定落定
    await vi.advanceTimersByTimeAsync(900)
    const outcome = await promise

    expect(h.createTab).toHaveBeenCalledTimes(1)
    expect(h.createTab).toHaveBeenCalledWith(expect.stringContaining('google.com/search'), {
      openerSessionId: 'sess-1',
      preferDesktopUserAgent: true
    })
    expect(h.noteAgentUse).toHaveBeenCalledWith('tab-1', 'sess-1')
    expect(h.followRedirect).toHaveBeenCalledWith('https://www.google.com/goto?url=opaque-token-1')
    expect(h.closeTab).toHaveBeenCalledWith('tab-1')
    expect(outcome.engine).toBe('google')
    expect(outcome.resultCount).toBe(2)
    expect(outcome.text).toContain('https://target.example/a')
    expect(outcome.text).toContain('https://target.example/b')
    expect(outcome.text).not.toContain('Duplicate Of Goto')
  })

  it('BS-02 thin 结果需稳定 4000ms；isLoading 或内容变化重置计时；0 结果且 textLength<200 等到 20000ms 超时', async () => {
    // 1. thin 结果（2 条）：isLoading 与内容变化都会推迟稳定，稳定满 4000ms 后返回
    const h = createFakeHost()
    let loading = true
    let textLen = 300
    h.isLoading.mockImplementation(async () => loading)
    h.evalScript.mockImplementation(async () => ({
      alive: true as const,
      value: makeState({ results: makeResults(2), textLength: textLen })
    }))

    const runner = createBrowserSearchRunner(h.host)
    let resolved = false
    const thinPromise = runner
      .run({ query: 'thin', engine: 'bing', limit: 5, sessionId: 's1' })
      .then((res) => {
        resolved = true
        return res
      })

    // 正在 loading，即便过了 5000ms 也不应落定
    await vi.advanceTimersByTimeAsync(5000)
    expect(resolved).toBe(false)

    // loading 结束但 textLength 发生变动，重置 stableSince
    loading = false
    textLen = 450
    await vi.advanceTimersByTimeAsync(300) // 本轮发现 key 变动，重置 stableSince
    await vi.advanceTimersByTimeAsync(3600) // 距重置仅 3600ms < 4000ms
    expect(resolved).toBe(false)

    // 再过 600ms（累计 4200ms >= 4000ms）落定
    await vi.advanceTimersByTimeAsync(600)
    const thinOutcome = await thinPromise
    expect(resolved).toBe(true)
    expect(thinOutcome.resultCount).toBe(2)

    // 2. 0 结果且 textLength < 200：一直等到 20000ms 超时，随后降级读取正文
    const h2 = createFakeHost()
    h2.evalScript.mockImplementation(async (_tabId, code) => {
      if (code === SEARCH_PAGE_SCRIPT) {
        return { alive: true as const, value: makeState({ results: [], textLength: 50 }) }
      }
      if (code === SEARCH_PAGE_TEXT_SCRIPT) {
        return { alive: true as const, value: 'Fallback text after timeout' }
      }
      return { alive: true as const, value: undefined }
    })

    const runner2 = createBrowserSearchRunner(h2.host)
    let done2 = false
    const timeoutPromise = runner2
      .run({ query: 'sparse', engine: 'bing', limit: 5, sessionId: 's2' })
      .then((r) => {
        done2 = true
        return r
      })

    await vi.advanceTimersByTimeAsync(19_500)
    expect(done2).toBe(false)

    await vi.advanceTimersByTimeAsync(1_000)
    const out2 = await timeoutPromise
    expect(out2.resultCount).toBe(0)
    expect(out2.text).toContain('Fallback text after timeout')
  })

  it('BS-03 选择器无结果降级调用 SEARCH_PAGE_TEXT_SCRIPT 返回 resultCount: 0；正文为空则抛错并关 tab', async () => {
    const h = createFakeHost()
    h.evalScript.mockImplementation(async (_tabId, code) => {
      if (code === SEARCH_PAGE_SCRIPT) {
        return {
          alive: true as const,
          value: makeState({
            url: 'https://duckduckgo.com/?q=fallback',
            results: [],
            textLength: 500
          })
        }
      }
      return { alive: true as const, value: 'Rendered page body without matching selectors' }
    })

    const runner = createBrowserSearchRunner(h.host)
    const p1 = runner.run({ query: 'fallback', engine: 'duckduckgo', limit: 5, sessionId: 's1' })
    await vi.advanceTimersByTimeAsync(4500)
    const out1 = await p1
    expect(out1.resultCount).toBe(0)
    expect(out1.text).toContain('could not be split into results')
    expect(out1.text).toContain('Rendered page body without matching selectors')
    expect(h.closeTab).toHaveBeenCalledWith('tab-1')

    // 正文为空/全空白 → 抛错并关闭 tab
    h.evalScript.mockImplementation(async (_tabId, code) => {
      if (code === SEARCH_PAGE_SCRIPT) {
        return { alive: true as const, value: makeState({ results: [], textLength: 500 }) }
      }
      return { alive: true as const, value: '   \n\t  ' }
    })
    const p2 = runner.run({ query: 'empty', engine: 'duckduckgo', limit: 5, sessionId: 's1' })
    const assert2 = expect(p2).rejects.toThrow(
      'DuckDuckGo did not show a results page for this search.'
    )
    await vi.advanceTimersByTimeAsync(4500)
    await assert2
    expect(h.closeTab).toHaveBeenCalledWith('tab-2')
  })

  it('BS-04 limit 夹紧 [1, 10]；opts.followRedirect 优先于 host.followRedirect；非 http(s)//goto/抛错/超 4s 预算停止后续跟踪', async () => {
    const h = createFakeHost()
    const many = makeResults(15)
    h.evalScript.mockImplementation(async () => ({
      alive: true as const,
      value: makeState({ results: many })
    }))

    const runner = createBrowserSearchRunner(h.host)

    // limit=0 夹紧为 1
    const pLow = runner.run({ query: 'q', engine: 'google', limit: 0, sessionId: 's1' })
    await vi.advanceTimersByTimeAsync(900)
    expect((await pLow).resultCount).toBe(1)

    // limit=99 夹紧为 10
    const pHigh = runner.run({ query: 'q', engine: 'google', limit: 99, sessionId: 's1' })
    await vi.advanceTimersByTimeAsync(900)
    expect((await pHigh).resultCount).toBe(10)

    // opts.followRedirect 优先于 host.followRedirect
    const opaqueResults: SearchResult[] = [
      { title: 'G1', url: 'https://www.google.com/goto?url=tok1', snippet: '' },
      { title: 'G2', url: 'https://www.google.com/goto?url=tok2', snippet: '' },
      { title: 'G3', url: 'https://www.google.com/goto?url=tok3', snippet: '' }
    ]
    h.evalScript.mockImplementation(async () => ({
      alive: true as const,
      value: makeState({ results: opaqueResults })
    }))

    const optsFollow = vi
      .fn<(url: string) => Promise<string | undefined>>()
      .mockResolvedValueOnce('https://resolved.example/1')
      .mockResolvedValueOnce('javascript:evil()') // 非 http(s) 停止后续跟踪
    const pOpt = runner.run({
      query: 'opt',
      engine: 'google',
      limit: 5,
      sessionId: 's1',
      followRedirect: optsFollow
    })
    await vi.advanceTimersByTimeAsync(900)
    const outOpt = await pOpt
    expect(h.followRedirect).not.toHaveBeenCalled()
    expect(optsFollow).toHaveBeenCalledTimes(2)
    expect(outOpt.text).toContain('https://resolved.example/1')
    expect(outOpt.text).toContain('https://www.google.com/goto?url=tok2')
    expect(outOpt.text).toContain('https://www.google.com/goto?url=tok3')

    // 仍为 /goto → 停止并保留原链接
    const stillGotoFollow = vi
      .fn<(url: string) => Promise<string | undefined>>()
      .mockResolvedValueOnce('https://www.google.com/goto?url=still-opaque')
    const pGoto = runner.run({
      query: 'goto',
      engine: 'google',
      limit: 5,
      sessionId: 's1',
      followRedirect: stillGotoFollow
    })
    await vi.advanceTimersByTimeAsync(900)
    const outGoto = await pGoto
    expect(stillGotoFollow).toHaveBeenCalledTimes(1)
    expect(outGoto.text).toContain('https://www.google.com/goto?url=tok1')

    // 抛错 → 停止后续跟踪并保留原链接
    const throwFollow = vi
      .fn<(url: string) => Promise<string | undefined>>()
      .mockRejectedValueOnce(new Error('network fail'))
    const pErr = runner.run({
      query: 'err',
      engine: 'google',
      limit: 5,
      sessionId: 's1',
      followRedirect: throwFollow
    })
    await vi.advanceTimersByTimeAsync(900)
    const outErr = await pErr
    expect(throwFollow).toHaveBeenCalledTimes(1)
    expect(outErr.text).toContain('https://www.google.com/goto?url=tok1')

    // 超 4s 预算 → 第一条耗 4500ms 后停止跟踪后续链接
    const slowFollow = vi.fn(async (url: string) => {
      await new Promise((r) => setTimeout(r, 4500))
      return url.includes('tok1') ? 'https://resolved.example/slow-1' : 'https://should-not-run'
    })
    const pBudget = runner.run({
      query: 'budget',
      engine: 'google',
      limit: 5,
      sessionId: 's1',
      followRedirect: slowFollow
    })
    await vi.advanceTimersByTimeAsync(900 + 4500)
    const outBudget = await pBudget
    expect(slowFollow).toHaveBeenCalledTimes(1)
    expect(outBudget.text).toContain('https://resolved.example/slow-1')
    expect(outBudget.text).toContain('https://www.google.com/goto?url=tok2')
  })
})

describe('createBrowserSearchRunner · 并发、验证状态机、中止与韧性（BS-05, BS-06, BS-08, BS-09）', () => {
  it('BS-05 并发上限 SEARCH_CONCURRENCY=2；host.closeTab 抛错时不泄漏槽位且后续不死锁', async () => {
    const h = createFakeHost()
    let failCloseOnce = true
    h.closeTab.mockImplementation(async () => {
      if (failCloseOnce) {
        failCloseOnce = false
        throw new Error('closeTab exploded')
      }
    })

    const runner = createBrowserSearchRunner(h.host)
    const p1 = runner.run({ query: 'q1', engine: 'google', limit: 3, sessionId: 's1' })
    const p2 = runner.run({ query: 'q2', engine: 'google', limit: 3, sessionId: 's1' })
    const p3 = runner.run({ query: 'q3', engine: 'google', limit: 3, sessionId: 's1' })

    // 立即断言：仅前 2 路创建了 tab，第 3 路处于排队状态
    await Promise.resolve()
    expect(h.createTab).toHaveBeenCalledTimes(2)

    // 捕获 p1 因 closeTab 抛错而拒绝
    const p1Assert = expect(p1).rejects.toThrow('closeTab exploded')

    await vi.advanceTimersByTimeAsync(900)
    await p1Assert
    const r2 = await p2
    expect(r2.resultCount).toBe(3)

    // p1 即使 closeTab 抛错也释放了槽位，p3 应当已经拿到槽位并开 tab
    expect(h.createTab).toHaveBeenCalledTimes(3)
    await vi.advanceTimersByTimeAsync(900)
    const r3 = await p3
    expect(r3.resultCount).toBe(3)

    // 后续再来第 4 路也能正常跑通（确认无槽位泄漏）
    const p4 = runner.run({ query: 'q4', engine: 'google', limit: 3, sessionId: 's1' })
    await vi.advanceTimersByTimeAsync(900)
    expect((await p4).resultCount).toBe(3)
  })

  it('BS-06 人机验证状态机全链路：留页、同引擎短路、过验同域关闭旧页、切异域不误关、手动关闭恢复、并发双路只留一页', async () => {
    const h = createFakeHost()
    const tabStates = new Map<string, { alive: boolean; state: SearchPageState; url: string }>()
    let seq = 0

    h.createTab.mockImplementation(async (url: string) => {
      const id = `tab-${++seq}`
      tabStates.set(id, {
        alive: true,
        url,
        state: makeState({
          url: 'https://www.google.com/sorry/index',
          head: 'Our systems have detected unusual traffic',
          textLength: 120,
          results: []
        })
      })
      return id
    })
    h.closeTab.mockImplementation(async (tabId: string) => {
      const entry = tabStates.get(tabId)
      if (entry) entry.alive = false
    })
    h.getUrl.mockImplementation(async (tabId: string) => tabStates.get(tabId)?.url)
    h.evalScript.mockImplementation(async (tabId: string) => {
      const entry = tabStates.get(tabId)
      if (!entry || !entry.alive) return { alive: false as const }
      return { alive: true as const, value: entry.state }
    })

    const runner = createBrowserSearchRunner(h.host)

    // 1. 并发两路同时撞人机验证 → 只留第一张 checkTab，第二张自动关闭
    const c1 = runner.run({ query: 'a', engine: 'google', limit: 3, sessionId: 's1' })
    const c2 = runner.run({ query: 'b', engine: 'google', limit: 3, sessionId: 's1' })
    const assertC1 = expect(c1).rejects.toBeInstanceOf(SearchNeedsHumanCheck)
    const assertC2 = expect(c2).rejects.toBeInstanceOf(SearchNeedsHumanCheck)
    await vi.advanceTimersByTimeAsync(350)
    await assertC1
    await assertC2
    expect(h.closeTab).toHaveBeenCalledTimes(1)
    expect(h.closeTab).toHaveBeenCalledWith('tab-2')
    expect(tabStates.get('tab-1')!.alive).toBe(true)

    // 2. 同引擎再次搜索且仍在验证页 → 短路，不新开 tab
    const createCountBefore = h.createTab.mock.calls.length
    await expect(
      runner.run({ query: 'c', engine: 'google', limit: 3, sessionId: 's1' })
    ).rejects.toBeInstanceOf(SearchNeedsHumanCheck)
    expect(h.createTab).toHaveBeenCalledTimes(createCountBefore)

    // 3. 用户在 tab-1 通过验证且留在 google.com 同域 → 下次搜索关闭旧 tab-1 并开新 tab 成功
    tabStates.set('tab-1', {
      alive: true,
      url: 'https://www.google.com/search?q=a',
      state: makeState({ url: 'https://www.google.com/search?q=a', results: makeResults(3) })
    })
    h.createTab.mockImplementationOnce(async (url: string) => {
      const id = `tab-${++seq}`
      tabStates.set(id, {
        alive: true,
        url,
        state: makeState({ url, results: makeResults(3) })
      })
      return id
    })
    const pPass = runner.run({ query: 'passed', engine: 'google', limit: 3, sessionId: 's1' })
    await vi.advanceTimersByTimeAsync(900)
    expect((await pPass).resultCount).toBe(3)
    expect(h.closeTab).toHaveBeenCalledWith('tab-1')

    // 4. 再次撞验证得到 tab-4，用户把 tab-4 切到其他域名 → 清状态但不误关 tab-4
    const pVerify2 = runner.run({ query: 'v2', engine: 'google', limit: 3, sessionId: 's1' })
    const assertV2 = expect(pVerify2).rejects.toBeInstanceOf(SearchNeedsHumanCheck)
    await vi.advanceTimersByTimeAsync(350)
    await assertV2
    expect(tabStates.get('tab-4')!.alive).toBe(true)

    tabStates.set('tab-4', {
      alive: true,
      url: 'https://news.ycombinator.com/',
      state: makeState({ url: 'https://news.ycombinator.com/', results: makeResults(3) })
    })
    h.createTab.mockImplementationOnce(async (url: string) => {
      const id = `tab-${++seq}`
      tabStates.set(id, {
        alive: true,
        url,
        state: makeState({ url, results: makeResults(3) })
      })
      return id
    })
    const closeCallsBeforeOtherHost = h.closeTab.mock.calls.map((c) => c[0])
    const pOtherHost = runner.run({ query: 'ok2', engine: 'google', limit: 3, sessionId: 's1' })
    await vi.advanceTimersByTimeAsync(900)
    expect((await pOtherHost).resultCount).toBe(3)
    expect(
      h.closeTab.mock.calls.map((c) => c[0]).slice(closeCallsBeforeOtherHost.length)
    ).not.toContain('tab-4')
    expect(tabStates.get('tab-4')!.alive).toBe(true)

    // 5. 再次撞验证得到 tab-6，用户手动关掉（alive: false）→ 清状态并恢复
    const pVerify3 = runner.run({ query: 'v3', engine: 'google', limit: 3, sessionId: 's1' })
    const assertV3 = expect(pVerify3).rejects.toBeInstanceOf(SearchNeedsHumanCheck)
    await vi.advanceTimersByTimeAsync(350)
    await assertV3
    tabStates.get('tab-6')!.alive = false

    h.createTab.mockImplementationOnce(async (url: string) => {
      const id = `tab-${++seq}`
      tabStates.set(id, {
        alive: true,
        url,
        state: makeState({ url, results: makeResults(3) })
      })
      return id
    })
    const pRecovered = runner.run({
      query: 'recovered',
      engine: 'google',
      limit: 3,
      sessionId: 's1'
    })
    await vi.advanceTimersByTimeAsync(900)
    expect((await pRecovered).resultCount).toBe(3)
  })

  it('BS-08 AbortSignal 全阶段中止：预中止不 createTab、排队中止移出队列、轮询中中止关闭 tab 并释放槽位', async () => {
    const h = createFakeHost()
    const runner = createBrowserSearchRunner(h.host)

    // 1. 预中止：不调用 createTab
    const preAc = new AbortController()
    preAc.abort(new Error('pre-aborted'))
    await expect(
      runner.run({
        query: 'pre',
        engine: 'google',
        limit: 3,
        sessionId: 's1',
        signal: preAc.signal
      })
    ).rejects.toThrow('pre-aborted')
    expect(h.createTab).not.toHaveBeenCalled()

    // 2. 占满 2 路槽位，第 3 路排队时中止，第 1 路轮询中中止
    const pollAc = new AbortController()
    const queueAc = new AbortController()

    const p1 = runner.run({
      query: 'r1',
      engine: 'google',
      limit: 3,
      sessionId: 's1',
      signal: pollAc.signal
    })
    const p2 = runner.run({ query: 'r2', engine: 'google', limit: 3, sessionId: 's1' })
    const p3 = runner.run({
      query: 'r3',
      engine: 'google',
      limit: 3,
      sessionId: 's1',
      signal: queueAc.signal
    })

    const assertP1 = expect(p1).rejects.toThrow('poll-aborted')
    const assertP3 = expect(p3).rejects.toThrow('queue-aborted')

    await Promise.resolve()
    expect(h.createTab).toHaveBeenCalledTimes(2)

    // 排队中的第 3 路先中止 → 立即拒绝且不会 createTab
    queueAc.abort(new Error('queue-aborted'))
    await assertP3

    // 轮询中的第 1 路在 300ms 前中止 → 关掉 tab-1 并释放槽位
    pollAc.abort(new Error('poll-aborted'))
    await vi.advanceTimersByTimeAsync(300)
    await assertP1
    expect(h.closeTab).toHaveBeenCalledWith('tab-1')

    // 第 2 路正常完成，且期间未为已中止的 p3 开过 tab
    await vi.advanceTimersByTimeAsync(600)
    expect((await p2).resultCount).toBe(3)
    expect(h.createTab).toHaveBeenCalledTimes(2)

    // 验证槽位完全恢复：新搜索可以立刻执行
    const p4 = runner.run({ query: 'r4', engine: 'google', limit: 3, sessionId: 's1' })
    await vi.advanceTimersByTimeAsync(900)
    expect((await p4).resultCount).toBe(3)
  })

  it('BS-09 evalScript 返回 { alive: false } 立抛并释放槽位；单次挂起超 3000ms 视为本轮无结果继续轮询', async () => {
    const h = createFakeHost()
    h.evalScript.mockResolvedValueOnce({ alive: false as const })

    const runner = createBrowserSearchRunner(h.host)
    const pGone = runner.run({ query: 'gone', engine: 'google', limit: 3, sessionId: 's1' })
    const assertGone = expect(pGone).rejects.toThrow(
      'The search tab was closed before the results were read.'
    )
    await vi.advanceTimersByTimeAsync(350)
    await assertGone

    // 单次挂起超 3000ms（永不 resolve 的 promise），下一轮正常返回
    let callIdx = 0
    h.evalScript.mockImplementation(async () => {
      callIdx++
      if (callIdx === 1) {
        return await new Promise<never>(() => {})
      }
      return { alive: true as const, value: makeState() }
    })

    const pHang = runner.run({ query: 'hang', engine: 'google', limit: 3, sessionId: 's1' })
    // 300ms 发第 1 轮挂起 → 3000ms ASK_TIMEOUT_MS 后放弃本轮 → 后续 3 轮 (900ms) 稳定返回
    await vi.advanceTimersByTimeAsync(300 + 3000 + 900)
    const outHang = await pHang
    expect(outHang.resultCount).toBe(3)
    expect(callIdx).toBeGreaterThanOrEqual(4)
  })

  it('BS-10 4 家引擎搜索均向 host.createTab 传递 { openerSessionId, preferDesktopUserAgent: true }', async () => {
    const h = createFakeHost()
    const runner = createBrowserSearchRunner(h.host)
    const engines = [
      { engine: 'google' as const, urlPart: 'google.com/search' },
      { engine: 'bing' as const, urlPart: 'bing.com/search' },
      { engine: 'baidu' as const, urlPart: 'baidu.com/s' },
      { engine: 'duckduckgo' as const, urlPart: 'duckduckgo.com/?q=' }
    ]

    for (const { engine, urlPart } of engines) {
      h.createTab.mockClear()
      const promise = runner.run({
        query: 'shuvix',
        engine,
        limit: 3,
        sessionId: `sess-${engine}`
      })
      await vi.advanceTimersByTimeAsync(900)
      const out = await promise
      expect(out.engine).toBe(engine)
      expect(h.createTab).toHaveBeenCalledTimes(1)
      expect(h.createTab).toHaveBeenCalledWith(expect.stringContaining(urlPart), {
        openerSessionId: `sess-${engine}`,
        preferDesktopUserAgent: true
      })
    }
  })
})
