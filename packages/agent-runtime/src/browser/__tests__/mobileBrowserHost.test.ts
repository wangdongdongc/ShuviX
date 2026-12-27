/**
 * 跨端 MobileBrowserHost 与 ShuviXBrowserPlugin 契约单测（MBH-01..MBH-07）：
 *   - MBH-01：跨端插件契约常量（SHUVIX_BROWSER_PLUGIN_NAME / SHUVIX_BROWSER_CONTRACT_VERSION）
 *   - MBH-02：原生 3 事件（browserTabsChanged / browserNavigationCommitted / browserTitleChanged）桥接
 *   - MBH-03：dispose() 释放全部监听器 + 重置后可再 initialize() + 并发 dispose() 防泄漏
 *   - MBH-04：searchHost().createTab 桌面 UA 策略 + noteAgent
 *   - MBH-05：webViewHost().recoverTab 插件优先、回退 navigate('reload') 与非原生返回 false
 *   - MBH-06：联动真实 BrowserHistoryService + InMemoryBrowserHistoryDao（含 navigateUserTab('goto') 失败调 noteFailed）
 *   - MBH-07：与 createDomBrowserBackend 崩溃自动恢复联调
 */
import { InMemoryBrowserHistoryDao } from '@shuvix/app-storage'
import { describe, expect, it, vi } from 'vitest'
import { createDomBrowserBackend } from '../domBackend'
import type { DomSnapshotPayload } from '../domOps'
import { BrowserHistoryService } from '../historyService'
import { MobileBrowserHost } from '../mobileBrowserHost'
import {
  SHUVIX_BROWSER_CONTRACT_VERSION,
  SHUVIX_BROWSER_PLUGIN_NAME,
  type NativeBrowserEventMap,
  type NativeBrowserPluginListenerHandle,
  type NativeBrowserTabRecord,
  type ShuviXBrowserPluginApi
} from '../mobilePluginContract'

interface FakePluginBundle {
  plugin: ShuviXBrowserPluginApi
  tabs: NativeBrowserTabRecord[]
  emit<K extends keyof NativeBrowserEventMap>(event: K, payload: NativeBrowserEventMap[K]): void
  removeSpies: Array<ReturnType<typeof vi.fn>>
  configure: ReturnType<typeof vi.fn>
  listTabs: ReturnType<typeof vi.fn>
  createTab: ReturnType<typeof vi.fn>
  closeTab: ReturnType<typeof vi.fn>
  navigate: ReturnType<typeof vi.fn>
  recoverTab: ReturnType<typeof vi.fn>
  evaluate: ReturnType<typeof vi.fn>
  screenshot: ReturnType<typeof vi.fn>
  printToPdf: ReturnType<typeof vi.fn>
  presentTab: ReturnType<typeof vi.fn>
  dismissBrowser: ReturnType<typeof vi.fn>
  followRedirect: ReturnType<typeof vi.fn>
  listSiteData: ReturnType<typeof vi.fn>
  clearAllData: ReturnType<typeof vi.fn>
  addListener: ReturnType<typeof vi.fn>
}

function makeFakePlugin(opts: { withRecoverTab?: boolean } = {}): FakePluginBundle {
  const { withRecoverTab = true } = opts
  let seq = 0
  const tabs: NativeBrowserTabRecord[] = []
  const listeners = new Map<string, Set<(payload: unknown) => void>>()
  const removeSpies: Array<ReturnType<typeof vi.fn>> = []

  const configure = vi.fn(async () => ({ ok: true }))
  const listTabs = vi.fn(async () => ({ tabs: tabs.map((t) => ({ ...t })) }))
  const createTab = vi.fn(
    async (arg: {
      url?: string
      openerSessionId?: string
      foreground?: boolean
      userAgent?: 'default' | 'desktop'
    }) => {
      const tab: NativeBrowserTabRecord = {
        id: `tab-${++seq}`,
        url: arg.url ?? 'about:blank',
        title: `Title ${seq}`,
        loading: false,
        active: Boolean(arg.foreground),
        openerSessionId: arg.openerSessionId
      }
      tabs.push(tab)
      return { tab: { ...tab } }
    }
  )
  const closeTab = vi.fn(async ({ tabId }: { tabId: string }) => {
    const idx = tabs.findIndex((t) => t.id === tabId)
    if (idx >= 0) tabs.splice(idx, 1)
    return { ok: true }
  })
  const navigate = vi.fn(async () => ({ ok: true }))
  const recoverTab = vi.fn(async ({ tabId }: { tabId: string }) => {
    const tab = tabs.find((t) => t.id === tabId)
    if (tab) {
      tab.crashed = false
      tab.loading = false
    }
    return { recovered: Boolean(tab) }
  })
  const evaluate = vi.fn(async () => ({ json: 'null' }))
  const screenshot = vi.fn(async () => ({ data: 'BASE64', mimeType: 'image/png' }))
  const printToPdf = vi.fn(async () => ({ data: 'PDF64' }))
  const presentTab = vi.fn(async () => ({ ok: true }))
  const dismissBrowser = vi.fn(async () => ({ ok: true }))
  const followRedirect = vi.fn(async ({ url }: { url: string }) => ({ url }))
  const listSiteData = vi.fn(async () => ({ sites: [] }))
  const clearAllData = vi.fn(async () => ({ ok: true }))
  const addListener = vi.fn(
    async (
      eventName: string,
      cb: (payload: unknown) => void
    ): Promise<NativeBrowserPluginListenerHandle> => {
      let set = listeners.get(eventName)
      if (!set) {
        set = new Set()
        listeners.set(eventName, set)
      }
      set.add(cb)
      const remove = vi.fn(async () => {
        set?.delete(cb)
      })
      removeSpies.push(remove)
      return { remove }
    }
  )

  const plugin: ShuviXBrowserPluginApi = {
    configure,
    listTabs,
    createTab,
    closeTab,
    navigate,
    ...(withRecoverTab ? { recoverTab } : {}),
    evaluate,
    screenshot,
    printToPdf,
    presentTab,
    dismissBrowser,
    followRedirect,
    listSiteData,
    clearAllData,
    addListener: addListener as unknown as ShuviXBrowserPluginApi['addListener']
  }

  return {
    plugin,
    tabs,
    emit(event, payload) {
      for (const cb of listeners.get(event) ?? []) cb(payload)
    },
    removeSpies,
    configure,
    listTabs,
    createTab,
    closeTab,
    navigate,
    recoverTab,
    evaluate,
    screenshot,
    printToPdf,
    presentTab,
    dismissBrowser,
    followRedirect,
    listSiteData,
    clearAllData,
    addListener
  }
}

describe('MobileBrowserHost（MBH-01..MBH-07）', () => {
  it('MBH-01 契约常量校验：SHUVIX_BROWSER_PLUGIN_NAME 与 SHUVIX_BROWSER_CONTRACT_VERSION', () => {
    expect(SHUVIX_BROWSER_PLUGIN_NAME).toBe('ShuviXBrowser')
    expect(SHUVIX_BROWSER_CONTRACT_VERSION).toBe(1)
  })

  it('MBH-02 原生 3 事件桥接至 onTabsChanged 与 BrowserHistoryService', async () => {
    const fp = makeFakePlugin()
    const onTabsChanged = vi.fn()
    const noteCommit = vi.fn(async () => undefined)
    const noteTitle = vi.fn(async () => undefined)
    const fakeHistory = { noteCommit, noteTitle } as unknown as BrowserHistoryService

    const host = new MobileBrowserHost({
      plugin: fp.plugin,
      nativeAvailable: true,
      history: fakeHistory,
      onTabsChanged
    })
    await host.initialize()

    expect(fp.addListener.mock.calls.map((c) => c[0])).toEqual([
      'browserTabsChanged',
      'browserNavigationCommitted',
      'browserTitleChanged'
    ])

    fp.emit('browserTabsChanged', { count: 4 })
    expect(onTabsChanged).toHaveBeenCalledWith(4)

    fp.emit('browserNavigationCommitted', {
      tabId: 't1',
      url: 'https://shuvix.dev/a',
      title: 'Page A',
      sameDocument: true
    })
    expect(noteCommit).toHaveBeenCalledWith('t1', 'https://shuvix.dev/a', {
      sameDocument: true,
      title: 'Page A'
    })

    // 缺少 tabId 或 url 的畸形事件忽略
    fp.emit('browserNavigationCommitted', { tabId: '', url: 'https://shuvix.dev/b' })
    fp.emit('browserNavigationCommitted', { tabId: 't1', url: '' })
    expect(noteCommit).toHaveBeenCalledTimes(1)

    fp.emit('browserTitleChanged', { tabId: 't1', title: 'Updated Title' })
    expect(noteTitle).toHaveBeenCalledWith('t1', 'Updated Title')

    // 缺少 tabId 或 title 忽略
    fp.emit('browserTitleChanged', { tabId: '', title: 'X' })
    fp.emit('browserTitleChanged', { tabId: 't1', title: '' })
    expect(noteTitle).toHaveBeenCalledTimes(1)

    // 不传 history 时仅注册 browserTabsChanged
    const fpNoHist = makeFakePlugin()
    const hostNoHist = new MobileBrowserHost({
      plugin: fpNoHist.plugin,
      nativeAvailable: true
    })
    await hostNoHist.initialize()
    expect(fpNoHist.addListener.mock.calls.map((c) => c[0])).toEqual(['browserTabsChanged'])
  })

  it('MBH-03 dispose() 释放全部监听器、重置后可再 initialize() 且并发 dispose() 不泄漏句柄', async () => {
    const fp = makeFakePlugin()
    const history = new BrowserHistoryService({ store: new InMemoryBrowserHistoryDao() })
    const host = new MobileBrowserHost({
      plugin: fp.plugin,
      nativeAvailable: true,
      history
    })

    // 1. 常规初始化 → dispose 释放 3 个监听器 → 再次 initialize 成功重新注册
    await host.initialize()
    expect(fp.configure).toHaveBeenCalledTimes(1)
    expect(fp.removeSpies).toHaveLength(3)

    await host.dispose()
    for (const spy of fp.removeSpies) expect(spy).toHaveBeenCalledTimes(1)

    await host.initialize()
    expect(fp.configure).toHaveBeenCalledTimes(2)
    expect(fp.removeSpies).toHaveLength(6)
    await host.dispose()

    // 2. configure 挂起期间触发并发 dispose() → 后续不注册任何监听器
    let resolveConfigure!: (v: { ok: boolean }) => void
    const fpSlowCfg = makeFakePlugin()
    fpSlowCfg.configure.mockImplementationOnce(
      () => new Promise<{ ok: boolean }>((r) => (resolveConfigure = r))
    )
    const hostSlowCfg = new MobileBrowserHost({
      plugin: fpSlowCfg.plugin,
      nativeAvailable: true,
      history
    })
    const initSlowCfg = hostSlowCfg.initialize()
    await hostSlowCfg.dispose()
    resolveConfigure({ ok: true })
    await initSlowCfg
    expect(fpSlowCfg.addListener).not.toHaveBeenCalled()

    // 3. addListener 挂起期间触发并发 dispose() → 迟到的 handle 立即调用 remove() 防泄漏
    let resolveListener!: (h: NativeBrowserPluginListenerHandle) => void
    const lateRemove = vi.fn(async () => undefined)
    const fpSlowListen = makeFakePlugin()
    fpSlowListen.addListener.mockImplementationOnce(
      () => new Promise<NativeBrowserPluginListenerHandle>((r) => (resolveListener = r))
    )
    const hostSlowListen = new MobileBrowserHost({
      plugin: fpSlowListen.plugin,
      nativeAvailable: true,
      history
    })
    const initSlowListen = hostSlowListen.initialize()
    // 等 configure 完成进入第一个 addListener
    await Promise.resolve()
    await Promise.resolve()
    await hostSlowListen.dispose()
    resolveListener({ remove: lateRemove })
    await initSlowListen
    expect(lateRemove).toHaveBeenCalledTimes(1)
  })

  it('MBH-04 searchHost().createTab 桌面 UA 策略与 noteAgent 标记', async () => {
    const fp = makeFakePlugin()
    const noteAgent = vi.fn()
    const forgetTab = vi.fn()
    const host = new MobileBrowserHost({
      plugin: fp.plugin,
      nativeAvailable: true,
      history: { noteAgent, forgetTab } as unknown as BrowserHistoryService
    })
    const sh = host.searchHost()

    const idDesktop = await sh.createTab('https://www.google.com/search?q=a', {
      openerSessionId: 'sess-1',
      preferDesktopUserAgent: true
    })
    expect(idDesktop).toBe('tab-1')
    expect(fp.createTab).toHaveBeenLastCalledWith({
      url: 'https://www.google.com/search?q=a',
      openerSessionId: 'sess-1',
      foreground: false,
      userAgent: 'desktop'
    })
    expect(noteAgent).toHaveBeenLastCalledWith('tab-1', 'sess-1')

    const idDefault = await sh.createTab('https://www.bing.com/search?q=b', {
      openerSessionId: 'sess-2'
    })
    expect(idDefault).toBe('tab-2')
    const secondCallArg = fp.createTab.mock.calls[1]![0] as Record<string, unknown>
    expect(secondCallArg).toEqual({
      url: 'https://www.bing.com/search?q=b',
      openerSessionId: 'sess-2',
      foreground: false
    })
    expect('userAgent' in secondCallArg).toBe(false)
    expect(noteAgent).toHaveBeenLastCalledWith('tab-2', 'sess-2')
  })

  it('MBH-05 webViewHost().recoverTab：插件优先、缺省回退 navigate(reload) 与非原生返回 false', async () => {
    // 1. 插件实现 recoverTab 时优先委托且不调用 navigate
    const fpWith = makeFakePlugin({ withRecoverTab: true })
    fpWith.tabs.push({ id: 'tab-1', url: 'https://a.example', title: 'A', loading: false })
    const hostWith = new MobileBrowserHost({ plugin: fpWith.plugin, nativeAvailable: true })
    const wvWith = hostWith.webViewHost()

    fpWith.recoverTab.mockResolvedValueOnce({ recovered: true })
    expect(await wvWith.recoverTab!('tab-1')).toBe(true)
    expect(fpWith.recoverTab).toHaveBeenCalledWith({ tabId: 'tab-1' })
    expect(fpWith.navigate).not.toHaveBeenCalled()

    fpWith.recoverTab.mockResolvedValueOnce({ recovered: false })
    expect(await wvWith.recoverTab!('tab-1')).toBe(false)

    // 2. 插件未实现 recoverTab 时回退 navigate('reload') 并返回 true
    const fpWithout = makeFakePlugin({ withRecoverTab: false })
    const hostWithout = new MobileBrowserHost({ plugin: fpWithout.plugin, nativeAvailable: true })
    expect(await hostWithout.webViewHost().recoverTab!('tab-1')).toBe(true)
    expect(fpWithout.navigate).toHaveBeenCalledWith({ tabId: 'tab-1', nav: 'reload' })

    // 3. 非原生返回 false 且不触发插件调用
    const fpPreview = makeFakePlugin({ withRecoverTab: true })
    const hostPreview = new MobileBrowserHost({ plugin: fpPreview.plugin, nativeAvailable: false })
    expect(await hostPreview.webViewHost().recoverTab!('tab-1')).toBe(false)
    expect(fpPreview.recoverTab).not.toHaveBeenCalled()
    expect(fpPreview.navigate).not.toHaveBeenCalled()
  })

  it('MBH-06 联动真实 BrowserHistoryService + InMemoryBrowserHistoryDao（含 navigateUserTab("goto") 失败调 noteFailed）', async () => {
    const fp = makeFakePlugin()
    let now = new Date(2026, 9, 1, 10, 0, 0).getTime()
    const dao = new InMemoryBrowserHistoryDao()
    const history = new BrowserHistoryService({
      store: dao,
      sessionTitleOf: (sid) => (sid === 'sess-agent' ? 'Agent Research' : undefined),
      now: () => now
    })
    const host = new MobileBrowserHost({
      plugin: fp.plugin,
      nativeAvailable: true,
      history
    })
    await host.initialize()

    // 1. 用户创建 tab 并完成导航 + 标题变更 → 记为用户 typed 访问
    const userTabId = await host.createUserTab('https://shuvix.dev/home')
    fp.emit('browserNavigationCommitted', {
      tabId: userTabId,
      url: 'https://shuvix.dev/home',
      title: 'Home'
    })
    await Promise.resolve()
    fp.emit('browserTitleChanged', { tabId: userTabId, title: 'ShuviX Home' })
    await Promise.resolve()

    // 2. navigateUserTab('goto') 失败 → 调 noteFailed 清除挂起 typed 转移
    fp.navigate.mockRejectedValueOnce(new Error('invalid address'))
    await expect(host.navigateUserTab(userTabId, 'goto', 'https://broken.invalid')).rejects.toThrow(
      'invalid address'
    )

    // 若 noteFailed 生效，随后同一 URL 重提交不应被误当成 typed 强记，新页面也应以 link 记录（typedCount=0）
    now += 1_000
    fp.emit('browserNavigationCommitted', {
      tabId: userTabId,
      url: 'https://shuvix.dev/home'
    })
    await Promise.resolve()

    now += 1_000
    fp.emit('browserNavigationCommitted', {
      tabId: userTabId,
      url: 'https://shuvix.dev/link-after-fail',
      title: 'Link Page'
    })
    await Promise.resolve()

    const userCandidates = await dao.candidates([], 10)
    const homeRec = userCandidates.find((r) => r.url === 'https://shuvix.dev/home')
    const afterFailRec = userCandidates.find((r) => r.url === 'https://shuvix.dev/link-after-fail')
    expect(homeRec).toMatchObject({
      title: 'ShuviX Home',
      visitCount: 1,
      typedCount: 1
    })
    expect(afterFailRec).toMatchObject({
      visitCount: 1,
      typedCount: 0
    })

    // 3. Agent 创建 tab 并提交 → 进 list(agent) 且附带 sessionTitle，但不进 suggest
    now += 1_000
    const agentTab = await host
      .webViewHost()
      .createTab('https://agent.example/doc', { openerSessionId: 'sess-agent' })
    fp.emit('browserNavigationCommitted', {
      tabId: agentTab.id,
      url: 'https://agent.example/doc',
      title: 'Agent Doc'
    })
    await Promise.resolve()

    expect(await history.suggest('agent.example', 12, now)).toEqual([])
    const agentList = await history.list({ actor: 'agent' }, now)
    expect(agentList.items).toHaveLength(1)
    expect(agentList.items[0]).toMatchObject({
      url: 'https://agent.example/doc',
      sessionId: 'sess-agent',
      sessionTitle: 'Agent Research'
    })

    await host.closeUserTab(userTabId)
    await host.dispose()
  })

  it('MBH-07 与 createDomBrowserBackend 崩溃自动恢复联调', async () => {
    const fp = makeFakePlugin({ withRecoverTab: true })
    const host = new MobileBrowserHost({
      plugin: fp.plugin,
      nativeAvailable: true
    })
    const backend = createDomBrowserBackend({
      host: host.webViewHost(),
      sessionId: 'sess-dom'
    })

    await backend.openTab({ url: 'https://app.example/' })
    expect(fp.tabs).toHaveLength(1)

    // 标记 tab 崩溃，snapshot 通过 MobileBrowserHost.webViewHost().recoverTab 自动恢复并成功截快照
    fp.tabs[0]!.crashed = true
    const snapPayload: DomSnapshotPayload = {
      url: 'https://app.example/',
      title: 'Recovered App',
      lines: ['- uid=e1 button "Continue"'],
      elementCount: 1,
      truncated: false
    }
    fp.evaluate.mockResolvedValueOnce({ json: JSON.stringify(snapPayload) })

    const res = await backend.snapshot({ tabId: 't1' })
    expect(fp.recoverTab).toHaveBeenCalledTimes(1)
    expect(fp.recoverTab).toHaveBeenCalledWith({ tabId: 'tab-1' })
    expect(res.text).toContain('uid=e1 button "Continue"')

    // 再次崩溃且原生处于冷却期返回 { recovered: false } → 抛出明确崩溃错误
    fp.tabs[0]!.crashed = true
    fp.recoverTab.mockResolvedValueOnce({ recovered: false })
    await expect(backend.snapshot({ tabId: 't1' })).rejects.toThrow(
      'Browser tab "t1" crashed. Call navigate(nav="reload") or open a new tab.'
    )
  })
})
