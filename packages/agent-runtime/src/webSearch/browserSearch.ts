/**
 * 跨端共享的浏览器搜索编排器（Desktop Electron / iOS WKWebView / Android WebView 共用）。
 *
 * 只依赖宿主的 5 个极简原语（`BrowserSearchHost`）：后台开 tab、执行只读脚本、查加载状态与 URL、关 tab、
 * 可选跟 3xx 跳转。不依赖 CDP，也不依赖 Electron。
 *
 * 完整保留「人机验证留页（`checkTab`）→ 模型提示用户去内置浏览器点一次 → 同分区 cookie 生效后续免验证」
 * 闭环与并发限流（最多 2 个并行搜索 tab）。
 */
import {
  SEARCH_ENGINES,
  searchUrl,
  type SearchEngineId
} from '@shuvix/chat-protocol/browserSearchEngines'
import {
  cleanResults,
  formatPageTextFallback,
  formatResults,
  isOpaqueRedirect,
  isVerificationPage,
  SEARCH_PAGE_SCRIPT,
  SEARCH_PAGE_TEXT_SCRIPT,
  type SearchPageState,
  type SearchResult
} from './searchResults'

const SEARCH_CONCURRENCY = 2
const POLL_MS = 300
const ASK_TIMEOUT_MS = 3_000
const LOAD_BUDGET_MS = 20_000
const SETTLE_MS = 600
const SETTLE_THIN_MS = 4_000
const ENOUGH_RESULTS = 3
const MIN_PAGE_TEXT = 200
const FOLLOW_BUDGET_MS = 4_000
export const BROWSER_SEARCH_MAX_RESULTS = 10

export interface BrowserSearchHost {
  /** 在用户持久浏览器分区中后台新建标签页（不抢焦点/不弹窗口） */
  createTab(
    url: string,
    opts: { openerSessionId: string; preferDesktopUserAgent?: boolean }
  ): Promise<string> | string
  /** 关闭标签页 */
  closeTab(tabId: string): Promise<void> | void
  /** 在标签页内执行只读脚本；标签页已销毁时返回 `{ alive: false }` */
  evalScript<T>(
    tabId: string,
    code: string
  ): Promise<{ alive: true; value: T | undefined } | { alive: false }>
  /** 查询主框架是否仍在加载 */
  isLoading(tabId: string): Promise<boolean> | boolean
  /** 查询标签页当前地址（已销毁返回 undefined） */
  getUrl(tabId: string): Promise<string | undefined> | string | undefined
  /** 记录该标签页正由某会话使用（可选，供 UI 显示占用提示） */
  noteAgentUse?(tabId: string, sessionId: string): void
  /** 用浏览器同分区 cookie 跟一次不透明跳转（如 Google `/goto`），可选 */
  followRedirect?(url: string): Promise<string | undefined>
  /** 日志回调 */
  onInfo?(message: string): void
}

export interface BrowserSearchOptions {
  query: string
  engine: SearchEngineId
  limit: number
  sessionId: string
  signal?: AbortSignal
  followRedirect?: (url: string) => Promise<string | undefined>
}

export interface BrowserSearchOutcome {
  engine: SearchEngineId
  text: string
  resultCount: number
}

/**
 * 搜索引擎要人机验证：这次搜索没有结果。消息是写给模型的 —— 让它告诉用户去哪儿点，并且自己先换个办法。
 */
export class SearchNeedsHumanCheck extends Error {
  constructor(readonly engineName: string) {
    super(
      `${engineName} is asking for a human check before it shows results, so this search returned nothing. ` +
        `The check page is open in a tab of ShuviX's browser. Tell the user that they can open ShuviX's browser and complete the check in that tab, and that searches will work again once it is passed. ` +
        `Do not wait for them and do not call web_search again in this turn: get what you need another way if you can (for example read a page whose address you already know), or carry on without it and say what you could not look up.`
    )
    this.name = 'SearchNeedsHumanCheck'
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms))
}

function sameHost(a: string, b: string): boolean {
  try {
    return new URL(a).hostname === new URL(b).hostname
  } catch {
    return false
  }
}

function dedupeByUrl(results: SearchResult[]): SearchResult[] {
  const seen = new Set<string>()
  return results.filter((r) => (seen.has(r.url) ? false : (seen.add(r.url), true)))
}

async function resolveOpaqueLinks(
  results: SearchResult[],
  follow: ((url: string) => Promise<string | undefined>) | undefined,
  signal?: AbortSignal
): Promise<SearchResult[]> {
  if (!follow) return results
  const started = Date.now()
  const out = [...results]
  for (let i = 0; i < out.length; i++) {
    if (!isOpaqueRedirect(out[i].url)) continue
    if (signal?.aborted || Date.now() - started >= FOLLOW_BUDGET_MS) break
    let target: string | undefined
    try {
      target = await follow(out[i].url)
    } catch {
      target = undefined
    }
    if (!target || !/^https?:\/\//i.test(target) || isOpaqueRedirect(target)) break
    out[i] = { ...out[i], url: target }
  }
  return out
}

const TAB_GONE = 'The search tab was closed before the results were read.'

export interface BrowserSearchRunner {
  run(opts: BrowserSearchOptions): Promise<BrowserSearchOutcome>
}

/**
 * 创建一个绑定到指定 `BrowserSearchHost` 的浏览器搜索运行器（持有并发池与 `checkTab` 状态）。
 */
export function createBrowserSearchRunner(host: BrowserSearchHost): BrowserSearchRunner {
  let running = 0
  const waiting: Array<() => void> = []
  let checkTab: { tabId: string; engine: SearchEngineId } | null = null

  function acquireSlot(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) return Promise.reject(signal.reason)
    if (running < SEARCH_CONCURRENCY) {
      running++
      return Promise.resolve()
    }
    return new Promise((resolve, reject) => {
      const grant = (): void => {
        signal?.removeEventListener('abort', onAbort)
        resolve()
      }
      const onAbort = (): void => {
        const idx = waiting.indexOf(grant)
        if (idx >= 0) waiting.splice(idx, 1)
        reject(signal?.reason)
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      waiting.push(grant)
    })
  }

  function releaseSlot(): void {
    const next = waiting.shift()
    if (next) next()
    else running--
  }

  async function askPage<T>(tabId: string, code: string): Promise<T | undefined> {
    const res = await Promise.race([
      host.evalScript<T>(tabId, code).catch(() => ({ alive: true as const, value: undefined })),
      sleep(ASK_TIMEOUT_MS).then(() => ({ alive: true as const, value: undefined }))
    ])
    if (!res.alive) throw new Error(TAB_GONE)
    return res.value
  }

  type Settled =
    | { kind: 'results' | 'thin'; state: SearchPageState }
    | { kind: 'verification'; state: SearchPageState }
    | { kind: 'timeout'; state: SearchPageState | undefined }

  async function waitForPage(
    tabId: string,
    budgetMs: number,
    signal?: AbortSignal
  ): Promise<Settled> {
    const started = Date.now()
    let last: SearchPageState | undefined
    let lastKey = ''
    let stableSince = started
    while (Date.now() - started < budgetMs) {
      await sleep(POLL_MS)
      if (signal?.aborted) throw signal.reason
      const state = await askPage<SearchPageState>(tabId, SEARCH_PAGE_SCRIPT)
      if (!state || typeof state.url !== 'string' || !Array.isArray(state.results)) continue
      last = state
      if (isVerificationPage(state)) return { kind: 'verification', state }
      const key = `${state.url}\u0000${state.results.length}\u0000${state.textLength}`
      if (key !== lastKey) {
        lastKey = key
        stableSince = Date.now()
        continue
      }
      if (await host.isLoading(tabId)) continue
      const enough = state.results.length >= ENOUGH_RESULTS
      if (!enough && state.results.length === 0 && state.textLength < MIN_PAGE_TEXT) continue
      if (Date.now() - stableSince >= (enough ? SETTLE_MS : SETTLE_THIN_MS)) {
        return { kind: enough ? 'results' : 'thin', state }
      }
    }
    return { kind: 'timeout', state: last }
  }

  async function checkTabState(tabId: string): Promise<'pending' | 'passed' | 'gone'> {
    let state: SearchPageState | undefined
    try {
      state = await askPage<SearchPageState>(tabId, SEARCH_PAGE_SCRIPT)
    } catch {
      return 'gone'
    }
    if (!state || typeof state.url !== 'string' || !Array.isArray(state.results)) return 'pending'
    return isVerificationPage(state) ? 'pending' : 'passed'
  }

  return {
    async run(opts: BrowserSearchOptions): Promise<BrowserSearchOutcome> {
      const { query, engine, sessionId, signal } = opts
      const engineName = SEARCH_ENGINES[engine].name
      const limit = Math.max(1, Math.min(BROWSER_SEARCH_MAX_RESULTS, Math.floor(opts.limit)))
      const url = searchUrl(query, engine)

      await acquireSlot(signal)
      let tabId: string | undefined
      let keepTab = false
      try {
        const left = checkTab
        if (left) {
          const state = await checkTabState(left.tabId)
          if (signal?.aborted) throw signal.reason
          if (state === 'pending' && left.engine === engine) {
            throw new SearchNeedsHumanCheck(engineName)
          }
          if (state !== 'pending' && checkTab === left) {
            checkTab = null
            const currentUrl = await host.getUrl(left.tabId)
            if (
              state === 'passed' &&
              currentUrl &&
              sameHost(currentUrl, searchUrl(query, left.engine))
            ) {
              await host.closeTab(left.tabId)
            }
          }
        }

        tabId = await host.createTab(url, {
          openerSessionId: sessionId,
          preferDesktopUserAgent: true
        })
        host.noteAgentUse?.(tabId, sessionId)

        const settled = await waitForPage(tabId, LOAD_BUDGET_MS, signal)
        if (settled.kind === 'verification') {
          host.onInfo?.(`${engineName} asked for a human check (tab ${tabId})`)
          if (!checkTab) {
            checkTab = { tabId, engine }
            keepTab = true
          }
          throw new SearchNeedsHumanCheck(engineName)
        }

        const cleaned = settled.state ? cleanResults(settled.state.results, limit) : []
        if (cleaned.length > 0) {
          const resolved = await resolveOpaqueLinks(
            cleaned,
            opts.followRedirect ?? host.followRedirect,
            signal
          )
          if (signal?.aborted) throw signal.reason
          const results = dedupeByUrl(resolved)
          return {
            engine,
            text: formatResults(query, engineName, results),
            resultCount: results.length
          }
        }
        const text = (await askPage<string>(tabId, SEARCH_PAGE_TEXT_SCRIPT)) ?? ''
        if (typeof text !== 'string' || text.trim().length === 0) {
          throw new Error(`${engineName} did not show a results page for this search.`)
        }
        return {
          engine,
          text: formatPageTextFallback(query, engineName, settled.state?.url ?? url, text),
          resultCount: 0
        }
      } finally {
        try {
          if (tabId && !keepTab) await host.closeTab(tabId)
        } finally {
          releaseSlot()
        }
      }
    }
  }
}
