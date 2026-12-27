/**
 * `web_search` 的桌面浏览器接线 —— 委托给 `@shuvix/agent-runtime` 的共享 `createBrowserSearchRunner`。
 *
 * 桌面仅注入 Electron `browserViewService` 的 5 个基础原语与 `net.request`（使用浏览器持久分区的 cookie）。
 */
import { net, session } from 'electron'
import {
  BROWSER_SEARCH_MAX_RESULTS,
  createBrowserSearchRunner,
  SearchNeedsHumanCheck,
  type BrowserSearchOptions,
  type BrowserSearchOutcome
} from '@shuvix/agent-runtime'
import {
  SEARCH_ENGINE_SETTING,
  searchEngineOf,
  type SearchEngineId
} from '../../../shared/browserSearchEngines'
import { settingsDao } from '../../dao/settingsDao'
import { createLogger } from '../../logger'
import {
  BROWSER_PARTITION,
  closeTab,
  createTab,
  getTabView,
  noteAgentUse
} from './browserViewService'

const log = createLogger('WebSearch')

const FOLLOW_TIMEOUT_MS = 3_000
export const WEB_SEARCH_MAX_RESULTS = BROWSER_SEARCH_MAX_RESULTS
export { SearchNeedsHumanCheck }
export type WebSearchOptions = BrowserSearchOptions
export type WebSearchOutcome = BrowserSearchOutcome

/** 设置里选的搜索引擎（与地址栏同一项设置） */
export function configuredSearchEngine(): SearchEngineId {
  return searchEngineOf(settingsDao.findByKey(SEARCH_ENGINE_SETTING))
}

/**
 * 跟一次跳转链接，只取它指向哪儿、不去加载那一页。用浏览器分区的网络栈（验证通过的 cookie 在那儿）。
 * 不是 3xx（Google 限速时回一张「等几秒」的页面）、出错、超时都回 undefined。
 */
function followInBrowserSession(url: string): Promise<string | undefined> {
  return new Promise((resolve) => {
    let settled = false
    const request = net.request({
      url,
      method: 'GET',
      redirect: 'manual',
      session: session.fromPartition(BROWSER_PARTITION)
    })
    const done = (target: string | undefined): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(target)
      try {
        request.abort()
      } catch {
        /* 已经结束 */
      }
    }
    const timer = setTimeout(() => done(undefined), FOLLOW_TIMEOUT_MS)
    request.on('redirect', (_status, _method, redirectUrl) => done(redirectUrl))
    request.on('response', () => done(undefined))
    request.on('error', () => done(undefined))
    request.end()
  })
}

const desktopRunner = createBrowserSearchRunner({
  createTab: (url, opts) => createTab(url, opts),
  closeTab: (tabId) => {
    closeTab(tabId)
  },
  evalScript: async <T>(tabId: string, code: string) => {
    const wc = getTabView(tabId)?.webContents
    if (!wc || wc.isDestroyed()) return { alive: false as const }
    const value = (await wc.executeJavaScript(code).catch(() => undefined)) as T | undefined
    return { alive: true as const, value }
  },
  isLoading: (tabId) => {
    const wc = getTabView(tabId)?.webContents
    return !!wc && !wc.isDestroyed() && wc.isLoadingMainFrame()
  },
  getUrl: (tabId) => {
    const wc = getTabView(tabId)?.webContents
    return wc && !wc.isDestroyed() ? wc.getURL() : undefined
  },
  noteAgentUse: (tabId, sessionId) => noteAgentUse(tabId, sessionId),
  followRedirect: followInBrowserSession,
  onInfo: (message) => log.info(message)
})

export function runWebSearch(opts: WebSearchOptions): Promise<WebSearchOutcome> {
  return desktopRunner.run(opts)
}
